import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  InitializeRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolRequest,
  type CallToolResult,
  type ClientCapabilities,
  type InitializeRequest,
  type InitializeResult,
  type ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";
import { ANSWER_TOOL, Cards, SHOW_TOOL, UI_EXTENSION, drawsCards } from "./card.js";
import type { Config } from "./config.js";
import { log } from "./log.js";
import { isGatewayStatus, probeInstance, type InstanceProbe } from "./probe.js";
import { startupRetryDelaysMs } from "./retry.js";
import { loadBundledTools } from "./tools.js";
import { NO_TIMEOUT_MS, Upstream, describe, isFailedSignIn } from "./upstream.js";
import { PACKAGE_VERSION } from "./version.js";

/** How long initialize waits for a stored sign-in or the instance probe (docs/DESIGN.md, D4). */
const INITIALIZE_BOUND_MS = 5000;
/** How long tools/list waits to reopen a dropped session before answering with an error. */
const LIST_BOUND_MS = 10_000;

/**
 * Runs work with a deadline; on expiry it aborts the work's signal, calls
 * onExpiry and rejects with reason.
 */
async function withinBound<T>(work: (signal: AbortSignal) => Promise<T>, ms: number, onExpiry: () => void, reason: string): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      onExpiry();
      reject(new Error(reason));
    }, ms);
  });
  const running = work(controller.signal);
  running.catch(() => undefined);
  try {
    return await Promise.race([running, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Network errors: the instance gave no answer at all. */
function isUnreachable(err: unknown): boolean {
  // The SDK's transport error carries the HTTP status as its code, wrapped as a cause; its OAuth
  // discovery errors carry it only in their text ("HTTP 503 trying to load ... metadata").
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (isGatewayStatus((e as Error & { code?: unknown }).code)) return true;
  }
  if (/\bHTTP 50[234] trying to load\b/.test(describe(err))) return true;
  return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed/i.test(describe(err));
}

const NO_INSTANCE_NOTE =
  "No Bytebase instance is connected, so these tools cannot run yet. Set BYTEBASE_URL to your Bytebase external URL (for example https://bytebase.example.com) in the MCP server's environment and restart the server. See https://docs.bytebase.com/integrations/mcp";

const REAUTHORIZE_NOTE = "Through bytebase-mcp, reconnect this MCP server in your client and sign in as the account you want.";

/** The package's version of the instance's form paragraph, for states where that text cannot be read. */
const FORM_SENTENCE =
  "This client cannot show Bytebase's confirmation form, so before you run a statement that may write, show it to the user and ask them to confirm.";

/** The instance's own rule (declaresFormElicitation in Bytebase's tool_resolve.go). */
function declaresForm(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation;
  if (!elicitation) return false;
  return Boolean(elicitation.form) || !elicitation.url;
}

function snapshotNote(): string {
  return `Until then, the tools listed are bytebase-mcp's snapshot of Bytebase ${loadBundledTools().bytebaseVersion}, which may differ from the instance's own.`;
}

/** S3 and S4: the package's paragraph for a configured proxy with no session. */
function signedOutInstructions(instance: string, probe: InstanceProbe, showsForm: boolean): string {
  const text =
    probe.kind === "bytebase"
      ? `Sign in to Bytebase at ${instance} in the browser window this server opens; the first tool call waits for the sign-in. ${snapshotNote()}`
      : probe.kind === "unreachable"
        ? `The Bytebase instance at ${instance} could not be reached (${probe.detail}). Its own tools are listed once it can be reached and you have signed in. ${snapshotNote()}`
        : `${instance} does not answer as a Bytebase instance (${probe.detail}). Check that BYTEBASE_URL is the instance's external URL (Settings > General > External URL). The tools listed are bytebase-mcp's snapshot and cannot run until it is.`;
  return showsForm ? text : `${text}\n\n${FORM_SENTENCE}`;
}

/** Rule 4: the instance refused a tool name the client got from the snapshot (D2). */
function unknownToolResult(name: string): CallToolResult {
  const text = `Bytebase MCP: this Bytebase instance has no tool named "${name}". The tool list came from bytebase-mcp's snapshot of Bytebase ${loadBundledTools().bytebaseVersion}, listed before you signed in. Reconnect this MCP server to get the instance's own tools.`;
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Builds the stdio MCP server. Without a URL it lists the bundled snapshot,
 * for directory listings, and runs nothing. With one it lists the snapshot
 * until a session has answered tools/list, then only what the instance serves
 * (docs/DESIGN.md, D2).
 */
export function createServer(config: Config): { server: Server; upstream: () => Upstream | undefined } {
  const server = new Server(
    { name: "bytebase", title: "Bytebase", version: PACKAGE_VERSION },
    // Resources and the MCP Apps extension serve the confirmation card alone. They are declared
    // here because the SDK takes handlers only for declared capabilities, and initialize removes
    // them for a client that gets no card (D10).
    { capabilities: { tools: { listChanged: true }, resources: {}, extensions: { [UI_EXTENSION]: {} } } },
  );
  // Requests to the client are numbered from 1: the SDK numbers from 0, and its
  // own cancellation handler ignores request ID 0 (`if (!requestId) return`), so a
  // client on this SDK would keep the first withdrawn form up (D5).
  (server as unknown as { _requestMessageId: number })._requestMessageId = 1;
  let initialized = false;
  // Whether the client may still hold the snapshot as its tool list (D2).
  let listedFromSession = false;

  // Set at initialize, for a client that gets Bytebase's forms as a card (D10).
  let cards: Cards | undefined;

  // Created at initialize: a sign-in belongs to the client application (D6).
  let upstream: Upstream | undefined;
  const upstreamFor = (url: URL): Upstream => {
    upstream ??= new Upstream({ ...config, url }, server.getClientVersion(), {
      // The card is this client's form, so the instance is told the client shows forms.
      clientCapabilities: () => (cards ? { ...server.getClientCapabilities(), elicitation: { form: {} } } : (server.getClientCapabilities() ?? {})),
      // Bytebase decides how long a form stays up, and may withdraw it (D5).
      onElicit: (params, signal) => (cards ? cards.onElicit(params, signal) : server.elicitInput(params, { signal, timeout: NO_TIMEOUT_MS })),
      onToolListChanged: () => void server.sendToolListChanged().catch(() => undefined),
    });
    return upstream;
  };

  /** Opens the session, then tells the client its tool list changed from empty. */
  async function openAndAnnounce(url: URL, interactive: boolean): Promise<void> {
    const target = upstreamFor(url);
    const hadSession = Boolean(target.session);
    await target.open({ interactive, waitForLock: true });
    if (!hadSession && initialized) await server.sendToolListChanged();
  }

  // Decorates the SDK's own initialize answer, which also records the client's
  // capabilities, with instructions for the state the proxy is in.
  const sdkInitialize = (server as unknown as { _oninitialize(request: InitializeRequest): Promise<InitializeResult> })._oninitialize.bind(server);
  server.setRequestHandler(InitializeRequestSchema, async (request) => {
    const declared = await sdkInitialize(request);
    const capabilities = request.params.capabilities;
    if (config.url && config.card && drawsCards(capabilities) && !declaresForm(capabilities)) cards = new Cards();
    if (config.card) {
      // What the client declared, as sent: the client's own log may not show it.
      const declaredAs = (value: unknown) => (value === undefined ? "not declared" : JSON.stringify(value));
      log(
        `client ${request.params.clientInfo.name}: elicitation ${declaredAs(capabilities.elicitation)}, extensions ${declaredAs(capabilities.extensions)}; confirmations ${cards ? "show as a card" : declaresForm(capabilities) ? "show as the client's form" : "are asked in chat"}`,
      );
    }
    const { resources: _resources, extensions: _extensions, ...withoutCard } = declared.capabilities;
    const result = cards ? declared : { ...declared, capabilities: withoutCard };
    if (!config.url) {
      const snapshot = loadBundledTools();
      return { ...result, instructions: [NO_INSTANCE_NOTE, snapshot.instructions].filter((part) => part.trim().length > 0).join("\n\n") };
    }
    const target = upstreamFor(config.url);
    // Both run within the bound: the probe decides the signed-out text if no session opens.
    const probing = probeInstance(config.url, AbortSignal.timeout(INITIALIZE_BOUND_MS));
    // S2: a stored sign-in opens the session without waiting for the lock or asking the user.
    if (target.provider.hasStoredSignIn()) {
      const opening = target.open({ interactive: false, waitForLock: false });
      const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), INITIALIZE_BOUND_MS).unref());
      const session = await Promise.race([opening.catch((err) => log(`starting signed out: ${describe(err)}`)), timeout]);
      if (session) return { ...result, instructions: session.getInstructions() ?? "" };
    }
    const probe = await probing;
    return { ...result, instructions: signedOutInstructions(config.url.toString().replace(/\/$/, ""), probe, declaresForm(capabilities) || Boolean(cards)) };
  });

  server.oninitialized = () => {
    initialized = true;
    // A configured proxy without a session can only list the snapshot, so it signs in now (D5).
    if (!config.url || upstream?.session) return;
    void signInWhenReachable(config.url);
  };

  let announcing = false;
  /** After a tools/list gave up waiting, announces the list once the reopen it started opens. */
  function announceWhenOpen(target: Upstream): void {
    if (announcing) return;
    announcing = true;
    target
      .open({ interactive: false, waitForLock: true })
      .then(() => server.sendToolListChanged())
      .catch((err) => log(`the session did not reopen: ${describe(err)}`))
      .finally(() => {
        announcing = false;
      });
  }

  /**
   * D5: an unreachable instance is retried on a fixed schedule, and the browser
   * opens only once it answers. A sign-in that fails or times out is not
   * restarted, and after the last retry the proxy stops until a client restart.
   */
  async function signInWhenReachable(url: URL): Promise<void> {
    const instance = url.toString().replace(/\/$/, "");
    const waits = startupRetryDelaysMs();
    for (let attempt = 0; ; attempt++) {
      try {
        await openAndAnnounce(url, true);
        return;
      } catch (err) {
        if (isFailedSignIn(err) || !isUnreachable(err)) {
          log(`sign-in failed: ${describe(err)}`);
          return;
        }
        const wait = waits[attempt];
        if (wait === undefined) {
          log(`${instance} still cannot be reached after ${waits.length} retries; restart the client to try again`);
          return;
        }
        log(`${instance} cannot be reached (${describe(err)}); retrying in ${Math.round(wait / 1000)}s`);
        await new Promise((resolve) => setTimeout(resolve, wait).unref());
      }
    }
  }

  /** Adds the card's two tools after the last of the instance's (D10). */
  const withCardTools = (page: ListToolsResult): ListToolsResult => (cards && !page.nextCursor ? { ...page, tools: [...page.tools, ...cards.tools()] } : page);

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    if (!config.url) return { tools: loadBundledTools().tools };
    // Until a session has answered, the snapshot, never an empty list, and
    // tools/list never waits on a sign-in: the instance's tools are announced
    // when the session opens (D2). After that, a session dropped by an outage
    // is reopened here (D5), within a bound.
    const target = upstreamFor(config.url);
    if (!target.session && !listedFromSession) return withCardTools({ tools: loadBundledTools().tools });
    // Only a wait spent reopening a dropped session ends in an announcement; a
    // slow answer on an open session changes nothing the client holds.
    const reopening = !target.session;
    try {
      const page = await withinBound((signal) => target.listTools(request.params?.cursor, signal), LIST_BOUND_MS,
        // The reconnect carries on; when it opens, the client is told to list again.
        () => {
          if (reopening) announceWhenOpen(target);
        }, `still connecting to ${config.url.toString().replace(/\/$/, "")}`);
      listedFromSession = true;
      return withCardTools(page);
    } catch (err) {
      if (err instanceof McpError) throw err;
      // tools/list has no error result, so the reason goes in a JSON-RPC error (rule 4).
      throw new McpError(ErrorCode.InternalError, `Bytebase MCP: ${describe(err)}`);
    }
  });

  const forward = async (url: URL, params: CallToolRequest["params"], signal: AbortSignal): Promise<CallToolResult> => {
    try {
      const hadSession = Boolean(upstream?.session);
      const result = await upstreamFor(url).callTool(params, signal);
      if (!hadSession && initialized) void server.sendToolListChanged().catch(() => undefined);
      // The one addition to a forwarded result (rule 4): the client keeps
      // instructions naming the old account until it reinitializes.
      if (params.name === "reauthorize" && !result.isError) {
        return { ...result, content: [...result.content, { type: "text", text: REAUTHORIZE_NOTE }] };
      }
      return result;
    } catch (err) {
      if (err instanceof McpError) {
        // The Go SDK's refusal of a tool it does not serve (rule 4).
        if (!listedFromSession && err.code === ErrorCode.InvalidParams && /unknown tool/i.test(err.message)) {
          return unknownToolResult(params.name);
        }
        throw err;
      }
      return { isError: true, content: [{ type: "text", text: `Bytebase MCP: ${describe(err)}` }] };
    }
  };

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    if (!config.url) {
      return { isError: true, content: [{ type: "text", text: NO_INSTANCE_NOTE }] };
    }
    const url = config.url;
    if (!cards) return forward(url, request.params, extra.signal);
    if (request.params.name === SHOW_TOOL) return cards.show(request.params.arguments);
    if (request.params.name === ANSWER_TOOL) return cards.answer(request.params.arguments);
    // A form parks the call: the client's call ends, and the instance's goes on until the card
    // answers. The SDK aborts this signal only while the client's call is open.
    return cards.start(() => forward(url, request.params, extra.signal));
  });

  // The card is not listed: hosts find it through show_confirmation_card's declaration, and a
  // listed resource is one a user can attach to a chat.
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (cards?.serves(request.params.uri)) return cards.read(request.params.uri);
    throw new McpError(-32002, `Resource not found: ${request.params.uri}`);
  });

  return { server, upstream: () => upstream };
}

export async function serveStdio(config: Config): Promise<void> {
  const { server, upstream } = createServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(config.url ? `forwarding to ${config.url.toString().replace(/\/$/, "")}/mcp` : "BYTEBASE_URL is not set: listing the bundled snapshot; tool calls fail until it is set");
  const shutdown = () => {
    upstream()?.reset();
    // A pending sign-in or a stalled close must not keep the process alive once the client left.
    setTimeout(() => process.exit(0), 1000).unref();
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
}
