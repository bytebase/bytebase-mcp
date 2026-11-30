// The confirmation card (docs/DESIGN.md, D10), driven over stdio against a
// fake Bytebase. The test plays the host: it declares MCP Apps views, reads
// the card as a host does, and sends the answers the card's page would.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { completeSignIn, startFakeBytebase, FAKE_FORMS, FAKE_TOOLS } from "./fake-upstream.mjs";

const entry = path.join(import.meta.dirname, "..", "dist", "index.js");
const VIEWS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };
const FORM_SENTENCE = "This client cannot show Bytebase's confirmation form";
let nextPort = 52700 + Math.floor(Math.random() * 200);

/** Starts a proxy for a client with these capabilities, and signs it in with its first call. */
async function connect(t, bytebase, { capabilities = VIEWS, card = true, onForm } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("BYTEBASE_"))),
      BYTEBASE_URL: bytebase.url,
      BYTEBASE_MCP_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "bytebase-mcp-card-")),
      BYTEBASE_MCP_CALLBACK_PORT: String(nextPort++),
      BYTEBASE_MCP_NO_BROWSER: "1",
      ...(card ? { BYTEBASE_MCP_CARD: "1" } : {}),
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "card-client", version: "1.0.0" }, { capabilities });
  if (onForm) client.setRequestHandler(ElicitRequestSchema, (request) => onForm(request.params));
  let log = "";
  const signIn = new Promise((resolve) => {
    transport.stderr.setEncoding("utf8");
    transport.stderr.on("data", (text) => {
      log += text;
      const match = log.match(/https?:\/\/\S+\/authorize\?\S+/);
      if (match) resolve(match[0]);
    });
  });
  await client.connect(transport);
  t.after(() => client.close());
  const signedOutInstructions = client.getInstructions();
  const first = client.callTool({ name: "get_schema", arguments: {} });
  await completeSignIn(await signIn);
  await first;
  return { client, signedOutInstructions, log: () => log };
}

const text = (result) => result.content.map((block) => block.text).join("\n");
const cardTools = (list) => list.tools.map((tool) => tool.name).filter((name) => name.endsWith("_confirmation_card"));

/** Calls a tool that asks, and returns the id its result tells the model to show. */
async function park(client, name, args = {}) {
  const parked = await client.callTool({ name, arguments: args });
  const id = text(parked).match(/show_confirmation_card with id "([^"]+)"/)?.[1];
  assert.ok(id, `the result names the card to show: ${text(parked)}`);
  assert.ok(!parked.isError);
  return { id, parked };
}

/** Reads the card as a host does and returns the key its page answers with. */
async function readCard(client) {
  const tools = (await client.listTools()).tools;
  const uri = tools.find((tool) => tool.name === "show_confirmation_card")._meta.ui.resourceUri;
  const read = await client.readResource({ uri });
  const key = read.contents[0].text.match(/window\.BYTEBASE_CARD_KEY = "([^"]+)"/)[1];
  return { uri, read, key };
}

test("D10: a client that draws views and shows no form answers Bytebase's form in a card", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const { client, signedOutInstructions } = await connect(t, bytebase);

  assert.ok(!signedOutInstructions.includes(FORM_SENTENCE), "the card is the form, so the model is not told to ask in chat");
  assert.deepEqual(bytebase.initializes.at(-1).capabilities.elicitation, { form: {} }, "the instance is told the client shows forms");
  assert.ok(client.getServerCapabilities().resources);
  assert.ok(client.getServerCapabilities().extensions["io.modelcontextprotocol/ui"]);

  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map((tool) => tool.name).slice(0, FAKE_TOOLS.tools.length), FAKE_TOOLS.tools.map((tool) => tool.name), "the instance's tools come first");
  const show = tools.find((tool) => tool.name === "show_confirmation_card");
  const answerTool = tools.find((tool) => tool.name === "answer_confirmation_card");
  assert.match(show._meta.ui.resourceUri, /^ui:\/\/bytebase\/confirmation-card-[0-9a-f]{12}\.html$/);
  assert.equal(show._meta["ui/resourceUri"], show._meta.ui.resourceUri);
  assert.deepEqual(answerTool._meta.ui.visibility, ["app"], "only the card may call the answer tool");

  const { id, parked } = await park(client, "run_statement");
  assert.equal(parked.structuredContent, undefined, "the call's own tool may declare an output schema, so its result carries no other structure");
  assert.equal(bytebase.toolCalls.filter((call) => call.name === "run_statement").length, 1);

  const shown = await client.callTool({ name: "show_confirmation_card", arguments: { id } });
  assert.deepEqual(shown.structuredContent.bytebaseForm, { id, ...FAKE_FORMS.run_statement }, "the form reaches the card as Bytebase sent it");
  assert.equal(shown._meta.ui.resourceUri, show._meta.ui.resourceUri);

  const { uri, read, key } = await readCard(client);
  assert.equal(read.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.equal(read.contents[0].uri, uri);
  assert.deepEqual(read.contents[0]._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  assert.ok(!read.contents[0].text.includes("__BYTEBASE_CARD_KEY__"));
  assert.deepEqual((await client.listResources()).resources, [], "the card is not offered as something to attach");

  const done = await client.callTool({ name: "answer_confirmation_card", arguments: { id, key, action: "accept", content: { choice: "run" } } });
  assert.equal(text(done), 'run_statement: accept {"choice":"run"}', "the answer's result is the parked call's own");

  const again = await client.callTool({ name: "answer_confirmation_card", arguments: { id, key, action: "accept", content: { choice: "run" } } });
  assert.ok(again.isError);
  assert.match(text(again), /closed: it was already answered/);
  const reshown = await client.callTool({ name: "show_confirmation_card", arguments: { id } });
  assert.ok(reshown.isError);
  assert.equal(bytebase.toolCalls.filter((call) => call.name === "run_statement").length, 1, "the instance saw one call");
});

test("D10: a decline, and a form with no fields, reach Bytebase as they are", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const { client } = await connect(t, bytebase);
  const { key } = await readCard(client);

  const declined = await park(client, "run_statement");
  const result = await client.callTool({ name: "answer_confirmation_card", arguments: { id: declined.id, key, action: "decline", content: { choice: "run" } } });
  assert.equal(text(result), "run_statement: decline {}", "a decline carries no content");

  const empty = await park(client, "confirm_change");
  const shown = await client.callTool({ name: "show_confirmation_card", arguments: { id: empty.id } });
  assert.deepEqual(shown.structuredContent.bytebaseForm, { id: empty.id, message: "Approve the change?", requestedSchema: { type: "object", properties: {} } });
  const accepted = await client.callTool({ name: "answer_confirmation_card", arguments: { id: empty.id, key, action: "accept", content: {} } });
  assert.equal(text(accepted), "form accept");
});

test("D10: only the card's key answers, and the key is in the card's page alone", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const { client, log } = await connect(t, bytebase);

  const { id, parked } = await park(client, "run_statement");
  const shown = await client.callTool({ name: "show_confirmation_card", arguments: { id } });
  const tools = await client.listTools();
  const { key } = await readCard(client);
  for (const [what, value] of Object.entries({ "the tool list": tools, "the parked result": parked, "the shown result": shown, "the instructions": client.getInstructions() })) {
    assert.ok(!JSON.stringify(value).includes(key), `${what} must not carry the key: a model reads it`);
  }

  for (const args of [{ id, action: "accept" }, { id, key: "guess", action: "accept" }, { id, key: `${key}x`, action: "accept" }]) {
    const refused = await client.callTool({ name: "answer_confirmation_card", arguments: { ...args, content: { choice: "run" } } });
    assert.ok(refused.isError);
    assert.match(text(refused), /only Bytebase's confirmation card can answer/);
  }
  assert.match(log(), /answer_confirmation_card was called without the card's key/);
  assert.match(log(), /client card-client: elicitation not declared, extensions \{"io\.modelcontextprotocol\/ui":\{"mimeTypes":\["text\/html;profile=mcp-app"\]\}\}; confirmations show as a card/);

  const done = await client.callTool({ name: "answer_confirmation_card", arguments: { id, key, action: "accept", content: { choice: "issue" } } });
  assert.equal(text(done), 'run_statement: accept {"choice":"issue"}', "a refused answer left the form open and unanswered");

  const unknown = await client.callTool({ name: "answer_confirmation_card", arguments: { id: "c99", key, action: "accept" } });
  assert.ok(unknown.isError);
  const noSuch = await client.callTool({ name: "show_confirmation_card", arguments: { id: "c99" } });
  assert.ok(noSuch.isError);
});

test("D10: each form belongs to the call that caused it", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const { client } = await connect(t, bytebase);
  const { key } = await readCard(client);

  const [a, b] = await Promise.all([park(client, "run_statement", { tag: "A" }), park(client, "run_statement", { tag: "B" })]);
  assert.notEqual(a.id, b.id);
  const shownA = await client.callTool({ name: "show_confirmation_card", arguments: { id: a.id } });
  assert.ok(shownA.structuredContent.bytebaseForm.message.endsWith("[A]"), "the first call's id shows the first call's form");

  const doneB = await client.callTool({ name: "answer_confirmation_card", arguments: { id: b.id, key, action: "accept", content: { choice: "run" } } });
  assert.equal(text(doneB), 'run_statement [B]: accept {"choice":"run"}');
  const doneA = await client.callTool({ name: "answer_confirmation_card", arguments: { id: a.id, key, action: "decline" } });
  assert.equal(text(doneA), "run_statement [A]: decline {}");
});

test("D10: a card drawn by an earlier process cannot answer for this one", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const earlier = await connect(t, bytebase);
  const later = await connect(t, bytebase);

  const old = await park(earlier.client, "run_statement");
  const current = await park(later.client, "run_statement");
  assert.notEqual(old.id, current.id, "an id names one confirmation of one process");

  // The earlier process's card reloads its page from the later process, and so holds its key.
  const earlierUri = (await earlier.client.listTools()).tools.find((tool) => tool.name === "show_confirmation_card")._meta.ui.resourceUri;
  const reloaded = await later.client.readResource({ uri: earlierUri });
  const key = reloaded.contents[0].text.match(/window\.BYTEBASE_CARD_KEY = "([^"]+)"/)[1];
  const stale = await later.client.callTool({ name: "answer_confirmation_card", arguments: { id: old.id, key, action: "accept", content: { choice: "run" } } });
  assert.ok(stale.isError);
  assert.equal(text(stale), "This confirmation is no longer open. Nothing ran from this card.");

  const done = await later.client.callTool({ name: "answer_confirmation_card", arguments: { id: current.id, key, action: "decline" } });
  assert.equal(text(done), "run_statement: decline {}", "the later process's own confirmation was left open");
  const { key: earlierKey } = await readCard(earlier.client);
  await earlier.client.callTool({ name: "answer_confirmation_card", arguments: { id: old.id, key: earlierKey, action: "decline" } });
});

test("D10: a call that asks twice hands the card its second form", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const { client } = await connect(t, bytebase);
  const { key } = await readCard(client);

  const first = await park(client, "ask_twice");
  const database = FAKE_FORMS.pick_database.requestedSchema.properties.database.enum[1];
  const second = await client.callTool({ name: "answer_confirmation_card", arguments: { id: first.id, key, action: "accept", content: { database } } });
  const form = second.structuredContent.bytebaseForm;
  assert.notEqual(form.id, first.id);
  assert.deepEqual(form.requestedSchema, FAKE_FORMS.run_statement.requestedSchema);
  const done = await client.callTool({ name: "answer_confirmation_card", arguments: { id: form.id, key, action: "accept", content: { choice: "run" } } });
  assert.equal(text(done), `pick_database: accept ${JSON.stringify({ database })}; run_statement: accept {"choice":"run"}`);
});

test("D10: a form Bytebase withdraws closes its card, while its call still runs and after", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const { client } = await connect(t, bytebase);
  const { key } = await readCard(client);

  bytebase.withdrawFormAfterMs = 300;
  bytebase.resultAfterWithdrawMs = 2500;
  const { id } = await park(client, "run_statement");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const late = await client.callTool({ name: "answer_confirmation_card", arguments: { id, key, action: "accept", content: { choice: "run" } } });
  assert.ok(late.isError, "the call has not returned yet, and its result must not read as this answer's");
  assert.equal(text(late), "This confirmation is closed: Bytebase withdrew it. Nothing ran from this card.");

  await new Promise((resolve) => setTimeout(resolve, 2000));
  const shown = await client.callTool({ name: "show_confirmation_card", arguments: { id } });
  assert.ok(shown.isError);
});

test("D10: a call that ends with its form still up closes the card", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const { client } = await connect(t, bytebase);
  const { key } = await readCard(client);

  const { id } = await park(client, "abandon_form");
  await new Promise((resolve) => setTimeout(resolve, 800));
  const late = await client.callTool({ name: "answer_confirmation_card", arguments: { id, key, action: "accept", content: { choice: "run" } } });
  assert.ok(late.isError, "the ended call's result must not read as this answer's");
  assert.equal(text(late), "This confirmation is closed: the request it asked about has ended. Nothing ran from this card.");
});

test("D10: the card's tools follow the last page of the instance's list", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true, pageSize: 1 });
  t.after(() => bytebase.close());
  const { client } = await connect(t, bytebase);

  const first = await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema);
  assert.deepEqual(first.tools.map((tool) => tool.name), [FAKE_TOOLS.tools[0].name]);
  const last = await client.request({ method: "tools/list", params: { cursor: first.nextCursor } }, ListToolsResultSchema);
  assert.deepEqual(last.tools.map((tool) => tool.name), [FAKE_TOOLS.tools[1].name, "show_confirmation_card", "answer_confirmation_card"]);
});

test("D10: without BYTEBASE_MCP_CARD, a client that draws views gets what 0.1.1 gave it", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());
  const { client, signedOutInstructions } = await connect(t, bytebase, { card: false });

  assert.deepEqual(client.getServerCapabilities(), { tools: { listChanged: true } });
  assert.ok(signedOutInstructions.includes(FORM_SENTENCE));
  assert.equal(bytebase.initializes.at(-1).capabilities.elicitation, undefined);
  assert.deepEqual(cardTools(await client.listTools()), []);
  await assert.rejects(client.readResource({ uri: "ui://bytebase/confirmation-card.html" }), /Resource not found/);
});

test("D10: a client that shows forms keeps its form, and one that draws no views gets no card", async (t) => {
  const bytebase = await startFakeBytebase({ forms: true });
  t.after(() => bytebase.close());

  const forms = [];
  const both = await connect(t, bytebase, {
    capabilities: { ...VIEWS, elicitation: { form: {} } },
    onForm: (params) => {
      forms.push(params);
      return { action: "accept", content: { choice: "run" } };
    },
  });
  assert.deepEqual(both.client.getServerCapabilities(), { tools: { listChanged: true } });
  assert.deepEqual(cardTools(await both.client.listTools()), []);
  const result = await both.client.callTool({ name: "run_statement", arguments: {} });
  assert.equal(text(result), 'run_statement: accept {"choice":"run"}');
  assert.equal(forms.length, 1, "the form went to the client");

  const neither = await connect(t, bytebase, { capabilities: {} });
  assert.deepEqual(neither.client.getServerCapabilities(), { tools: { listChanged: true } });
  assert.ok(neither.signedOutInstructions.includes(FORM_SENTENCE));
  assert.equal(bytebase.initializes.at(-1).capabilities.elicitation, undefined);
  assert.deepEqual(cardTools(await neither.client.listTools()), []);
});
