// A fake Bytebase for tests: the protected-resource document,
// an OAuth server (registration, a browser leg that redirects at once, single-use
// refresh tokens) and an MCP endpoint that requires its tokens. It records what
// the proxy sent.
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ElicitResultSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomUUID } from "node:crypto";

/** The tools the fake's MCP endpoint serves. */
export const FAKE_TOOLS = {
  tools: [
    { name: "query_database", description: "Run a query.", inputSchema: { type: "object", properties: {} } },
    { name: "get_schema", description: "Read a schema.", inputSchema: { type: "object", properties: {} } },
  ],
};

/**
 * The forms Bytebase sends, by shape: query_database's choice with a default
 * and the statement under it (askToRun in tool_query_confirm.go), and the
 * database choice (tool_resolve.go). confirm_change sends the third, a form
 * with no fields.
 */
export const FAKE_FORMS = {
  run_statement: {
    message: 'Run in environment "prod" on database "hr_prod",\ninstance "prod-pg", schema "public":\nThe request is under the choice (57 characters).\nRun now runs it at once, with no issue or approval.',
    requestedSchema: {
      type: "object",
      properties: {
        choice: {
          type: "string",
          title: "Run this request?",
          description: "UPDATE employee SET salary = salary * 1.10\nWHERE dept_name = 'Research';",
          oneOf: [
            { const: "run", title: "Run now" },
            { const: "issue", title: 'Create an issue titled "Give Research a 10% raise"' },
            { const: "change", title: "Change it in chat" },
          ],
          default: "run",
        },
      },
      required: ["choice"],
    },
  },
  pick_database: {
    message: "Multiple databases match. Which one do you want to query?",
    requestedSchema: {
      type: "object",
      properties: { database: { type: "string", enum: ["hr_prod (prod-pg, POSTGRES)", "hr_test (test-pg, POSTGRES)"], description: "Select the target database" } },
      required: ["database"],
    },
  },
};

/** What the fake's MCP endpoint says at initialize, as Bytebase does: an account line first. */
export const SESSION_INSTRUCTIONS = "In workspaces/ws-fake, this session acts as the Bytebase account dev@example.com.\n\nFake session instructions.";

/**
 * Starts the fake. Without `resourceMetadata` it answers like a server that is
 * not Bytebase. `pageSize` makes tools/list page; `port` fixes the port.
 */
export async function startFakeBytebase({ resourceMetadata = true, pageSize = 0, port = 0, streamed = false, reauthorizeTool = false, forms = false } = {}) {
  streamed ||= forms;
  // Each call's arguments by request ID: a tool registered without an input schema is not handed them.
  const callArguments = new Map();
  const sessions = new Map();
  const eventStreams = new Set();
  const requests = [];
  const state = { resourceMetadata, refreshDelayMs: 0, listDelayMs: 0, callDelayMs: 0, revokeStalls: false, withdrawFormAfterMs: 0, resultAfterWithdrawMs: 200, gatewayStatus: 0, gatewayPath: "" };
  const registrations = [];
  const initializes = [];
  const toolCalls = [];
  const toolLists = [];
  const revocations = [];
  let refreshes = 0;
  let counter = 0;
  const codes = new Map();
  const accessTokens = new Set();
  const refreshTokens = new Set();

  const issue = () => {
    const access = `at-${++counter}`;
    const refresh = `rt-${counter}`;
    accessTokens.add(access);
    refreshTokens.add(refresh);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 };
  };
  const json = (res, status, body) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  const readBody = (req) =>
    new Promise((resolve) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => resolve(data));
    });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method} ${url.pathname}`);
    if (state.gatewayStatus && url.pathname.startsWith(state.gatewayPath)) {
      res.writeHead(state.gatewayStatus, { "Content-Type": "text/html" }).end("<html><body>Bad Gateway</body></html>");
      return;
    }

    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp" && state.resourceMetadata) {
      json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        revocation_endpoint: `${base}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/register") {
      const body = JSON.parse(await readBody(req));
      registrations.push(body);
      json(res, 201, { ...body, client_id: `client-${registrations.length}` });
      return;
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      const code = `code-${++counter}`;
      codes.set(code, url.searchParams.get("code_challenge"));
      const redirect = new URL(url.searchParams.get("redirect_uri"));
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { Location: redirect.toString() }).end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/revoke" && state.revokeStalls) {
      return; // accepts the connection and never answers
    }
    if (req.method === "POST" && url.pathname === "/revoke") {
      const form = new URLSearchParams(await readBody(req));
      revocations.push({ token: form.get("token"), clientId: form.get("client_id") });
      refreshTokens.delete(form.get("token"));
      res.writeHead(200).end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = new URLSearchParams(await readBody(req));
      if (form.get("grant_type") === "authorization_code" && codes.has(form.get("code"))) {
        // PKCE, as Bytebase checks it: the verifier must hash to the challenge sent at authorize.
        const challenge = codes.get(form.get("code"));
        codes.delete(form.get("code"));
        const verifier = form.get("code_verifier") ?? "";
        if (createHash("sha256").update(verifier).digest("base64url") !== challenge) {
          json(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          return;
        }
        json(res, 200, issue());
      } else if (form.get("grant_type") === "refresh_token") {
        refreshes++;
        if (state.refreshDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.refreshDelayMs));
        if (refreshTokens.delete(form.get("refresh_token"))) json(res, 200, issue());
        else json(res, 400, { error: "invalid_grant", error_description: "refresh token reused" });
      } else {
        json(res, 400, { error: "invalid_grant" });
      }
      return;
    }
    if (url.pathname === "/mcp") {
      const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!accessTokens.has(bearer)) {
        res
          .writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` })
          .end();
        return;
      }
      const raw = req.method === "POST" ? await readBody(req) : "";
      const body = raw ? JSON.parse(raw) : undefined;
      for (const message of Array.isArray(body) ? body : body ? [body] : []) {
        if (message.method === "initialize") initializes.push(message.params);
        if (message.method === "tools/call") {
          toolCalls.push(message.params);
          callArguments.set(message.id, message.params?.arguments ?? {});
          if (state.callDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.callDelayMs));
          // Bytebase's Go SDK refuses a tool it does not serve with this JSON-RPC error (server.go).
          const served = [...FAKE_TOOLS.tools.map((tool) => tool.name), ...(reauthorizeTool ? ["reauthorize"] : []), ...(streamed ? ["confirm_change"] : []), ...(forms ? [...Object.keys(FAKE_FORMS), "ask_twice", "abandon_form"] : [])];
          if (!served.includes(message.params?.name)) {
            json(res, 200, { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unknown tool "${message.params?.name}"` } });
            return;
          }
        }
        if (message.method === "tools/list") {
          toolLists.push(message.params);
          if (state.listDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.listDelayMs));
        }
      }
      const sessionId = req.headers["mcp-session-id"];
      if (sessionId) {
        const transport = sessions.get(sessionId);
        if (!transport) {
          json(res, 404, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } });
          return;
        }
        if (req.method === "GET") {
          eventStreams.add(res);
          res.on("close", () => eventStreams.delete(res));
        }
        await transport.handleRequest(req, res, body);
        return;
      }
      const mcp = new McpServer({ name: "fake-bytebase", version: "0.0.0" }, { instructions: SESSION_INSTRUCTIONS });
      // Bytebase's Go SDK numbers its requests from 1 (jsonrpc2 conn.go); this SDK starts at 0.
      mcp.server._requestMessageId = 1;
      for (const tool of FAKE_TOOLS.tools) {
        mcp.registerTool(tool.name, { description: tool.description }, async () => ({ content: [{ type: "text", text: `ran ${tool.name}` }] }));
      }
      // Asks for confirmation with a form, as Bytebase's decide_issue does, and
      // waits up to Bytebase's confirmationLifetime (10 minutes) for the answer.
      // Bytebase's account-switch tool: revokes the grant and says to retry or reconnect.
      if (reauthorizeTool) mcp.registerTool("reauthorize", { description: "Log out the current MCP OAuth connection." }, async () => {
        accessTokens.clear();
        refreshTokens.clear();
        return { content: [{ type: "text", text: "OAuth refresh grant revoked. Retry or reconnect this MCP server to run OAuth again." }] };
      });
      if (streamed) mcp.registerTool("confirm_change", { description: "Asks the user to confirm." }, async (extra) => {
        const withdraw = new AbortController();
        if (state.withdrawFormAfterMs > 0) setTimeout(() => withdraw.abort(), state.withdrawFormAfterMs);
        try {
          // Sent within the call, so the form and its withdrawal travel on the call's stream.
          const answer = await extra.sendRequest(
            { method: "elicitation/create", params: { mode: "form", message: "Approve the change?", requestedSchema: { type: "object", properties: {} } } },
            ElicitResultSchema,
            { timeout: 10 * 60 * 1000, signal: withdraw.signal },
          );
          return { content: [{ type: "text", text: `form ${answer.action}` }] };
        } catch (err) {
          // The SDK sends the cancellation without waiting; let it leave before the result
          // closes the call's stream, as Bytebase's arrives on a stream of its own.
          await new Promise((resolve) => setTimeout(resolve, state.resultAfterWithdrawMs));
          return { content: [{ type: "text", text: `form withdrawn (${err.message})` }] };
        }
      });
      if (forms) {
        // Sends one form and returns its answer. `tag` in the call's arguments marks the form and the result.
        const ask = async (extra, name, timeout = 10 * 60 * 1000) => {
          const tag = callArguments.get(extra.requestId)?.tag;
          const marked = tag ? ` [${tag}]` : "";
          const withdraw = new AbortController();
          if (state.withdrawFormAfterMs > 0) setTimeout(() => withdraw.abort(), state.withdrawFormAfterMs);
          const form = FAKE_FORMS[name];
          const answer = await extra.sendRequest(
            { method: "elicitation/create", params: { mode: "form", message: `${form.message}${marked}`, requestedSchema: form.requestedSchema } },
            ElicitResultSchema,
            { timeout, signal: withdraw.signal },
          );
          return `${name}${marked}: ${answer.action} ${JSON.stringify(answer.content ?? {})}`;
        };
        const answered = async (asking) => {
          try {
            return { content: [{ type: "text", text: await asking }] };
          } catch (err) {
            await new Promise((resolve) => setTimeout(resolve, state.resultAfterWithdrawMs));
            return { content: [{ type: "text", text: `form withdrawn (${err.message})` }] };
          }
        };
        for (const name of Object.keys(FAKE_FORMS)) {
          mcp.registerTool(name, { description: "Asks the user with one of Bytebase's forms." }, (extra) => answered(ask(extra, name)));
        }
        mcp.registerTool("ask_twice", { description: "Asks which database, then asks to run." }, (extra) =>
          answered(ask(extra, "pick_database").then(async (first) => `${first}; ${await ask(extra, "run_statement")}`)),
        );
        // Returns with its form still up: the call ends, and for five seconds more the form is
        // neither answered nor withdrawn.
        mcp.registerTool("abandon_form", { description: "Asks, then returns without the answer." }, async (extra) => {
          ask(extra, "run_statement", 5000).catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 300));
          return { content: [{ type: "text", text: "gave up waiting" }] };
        });
      }
      if (pageSize > 0) {
        // Pages the list like a server with a small page size; the cursor is an offset.
        mcp.server.setRequestHandler(ListToolsRequestSchema, async (request) => {
          const offset = Number(request.params?.cursor ?? 0);
          const tools = FAKE_TOOLS.tools.slice(offset, offset + pageSize).map((tool) => ({ ...tool }));
          const next = offset + pageSize;
          return next < FAKE_TOOLS.tools.length ? { tools, nextCursor: String(next) } : { tools };
        });
      }
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        // A form is a request sent to the client during a call, so form tests stream responses.
        enableJsonResponse: !streamed,
        onsessioninitialized: (id) => sessions.set(id, transport),
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: base,
    requests,
    registrations,
    initializes,
    toolCalls,
    toolLists,
    revocations,
    get refreshes() {
      return refreshes;
    },
    /** Revokes every access token, so the next MCP request needs a refresh. */
    expireAccessTokens() {
      accessTokens.clear();
    },
    /** Stops listening, like an outage: connections are refused; tokens survive. */
    goDown() {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
    /** Listens again on the same port after goDown. */
    comeBack() {
      return new Promise((resolve) => server.listen(Number(new URL(base).port), "127.0.0.1", resolve));
    },
    /** Forgets every MCP session, as Bytebase does after an hour idle. */
    expireSessions() {
      sessions.clear();
    },
    /** Revokes every token, so the next MCP request needs a new sign-in. */
    revokeAllTokens() {
      accessTokens.clear();
      refreshTokens.clear();
      // Open event streams end, as they would on a revoked grant, so clients reconnect them.
      for (const res of eventStreams) res.end();
    },
    /** Delays answers to tools/call, as a long-running tool would. */
    set callDelayMs(ms) {
      state.callDelayMs = ms;
    },
    /** Withdraws each confirmation form this long after sending it, as Bytebase can. */
    set withdrawFormAfterMs(ms) {
      state.withdrawFormAfterMs = ms;
    },
    /** How long a call goes on after its form is withdrawn before it returns its result. */
    set resultAfterWithdrawMs(ms) {
      state.resultAfterWithdrawMs = ms;
    },
    /** Answers every request with this status, as a reverse proxy does while Bytebase is down; 0 stops. */
    set gatewayStatus(status) {
      state.gatewayStatus = status;
    },
    /** Limits gatewayStatus to paths starting with this prefix; "" means every path. */
    set gatewayPath(prefix) {
      state.gatewayPath = prefix;
    },
    /** Makes the revocation endpoint accept requests and never answer. */
    set revokeStalls(value) {
      state.revokeStalls = value;
    },
    /** Delays answers to tools/list, as a slow instance would. */
    set listDelayMs(ms) {
      state.listDelayMs = ms;
    },
    /** Delays answers to refresh requests, as a slow instance would. */
    set refreshDelayMs(ms) {
      state.refreshDelayMs = ms;
    },
    close: () => {
      // Ends each session's pending requests too: a form a failed test left up would otherwise
      // hold the test process open until the form's ten-minute timeout.
      for (const transport of [...sessions.values()]) void transport.close().catch(() => undefined);
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Plays the browser: follows a sign-in URL to the proxy's loopback callback. */
export async function completeSignIn(authorizationUrl) {
  const first = await fetch(authorizationUrl, { redirect: "manual" });
  const callback = first.headers.get("location");
  if (!callback) throw new Error(`authorize did not redirect (HTTP ${first.status})`);
  const done = await fetch(callback);
  if (!done.ok) throw new Error(`callback answered HTTP ${done.status}`);
}
