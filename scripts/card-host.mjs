#!/usr/bin/env node
// A preview host for the confirmation card (docs/DESIGN.md, D10). It starts
// the built server as a client that draws MCP Apps views and shows no form,
// and serves a page that plays the host: it draws the card with the MCP Apps
// SDK's own AppBridge, under the content security policy the spec sets for a
// view that declares none. The page also plays the model, so a tool call that
// Bytebase stops to confirm leads to the card, as in Claude Desktop.
//
//   BYTEBASE_URL=http://localhost:8080 node scripts/card-host.mjs
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";

const root = path.join(import.meta.dirname, "..");
const port = Number(process.env.CARD_HOST_PORT ?? 6280);
const origin = `http://127.0.0.1:${port}`;
const ALLOWED = new Set(["tools/list", "tools/call", "resources/read"]);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist", "index.js")],
  env: { ...process.env, BYTEBASE_MCP_CARD: "1" },
  stderr: "inherit",
});
const client = new Client(
  { name: "bytebase-card-host", title: "Card preview", version: "1" },
  { capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } },
);
await client.connect(transport);

const script = (
  await build({ entryPoints: [path.join(root, "scripts", "card-host", "host.ts")], bundle: true, format: "iife", platform: "browser", target: "es2022", write: false, legalComments: "none" })
).outputFiles[0].text;
const page = fs.readFileSync(path.join(root, "scripts", "card-host", "host.html"), "utf8");

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
  } else if (req.method === "GET" && req.url === "/host.js") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(script);
  } else if (req.method === "POST" && req.url === "/mcp") {
    // The server behind this page is signed in, so only this page may drive it: a request from
    // another site carries another Origin, and one sent as a form carries another content type.
    if (req.headers.origin !== origin || req.headers.host !== new URL(origin).host || req.headers["content-type"] !== "application/json") {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const { method, params } = JSON.parse(body);
      if (!ALLOWED.has(method)) throw new Error(`the preview host does not send ${method}`);
      const result = await client.request({ method, params }, ResultSchema, { timeout: 15 * 60 * 1000 });
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ result }));
    } catch (err) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  } else {
    res.writeHead(404).end();
  }
});
server.listen(port, "127.0.0.1", () => {
  process.stderr.write(`[card-host] instructions the client got:\n${client.getInstructions() ?? "(none)"}\n`);
  process.stderr.write(`[card-host] open ${origin}\n`);
});
const stop = () => {
  server.close();
  void client.close().finally(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
