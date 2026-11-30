// The preview host's page: draws a view with the MCP Apps SDK's AppBridge.
import { AppBridge, PostMessageTransport, getToolUiResourceUri, isToolVisibilityAppOnly } from "@modelcontextprotocol/ext-apps/app-bridge";

// The policy the spec sets for a view whose resource declares no domains.
const DEFAULT_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'";

const transcript = document.getElementById("transcript")!;
let tools: any[] = [];

async function mcp(method: string, params: unknown): Promise<any> {
  const answer = await (await fetch("/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method, params }) })).json();
  if (answer.error) throw new Error(answer.error);
  return answer.result;
}

function entry(who: string, text: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "entry";
  node.dataset.who = who;
  const label = document.createElement("div");
  label.className = "who";
  label.textContent = who;
  const body = document.createElement("pre");
  body.textContent = text;
  node.append(label, body);
  transcript.append(node);
  return node;
}

const textOf = (result: any): string => (result.content ?? []).map((block: any) => block.text ?? "").join("\n");

async function draw(tool: any, args: unknown, result: any, into: HTMLElement): Promise<void> {
  const read = await mcp("resources/read", { uri: getToolUiResourceUri(tool) });
  const html = String(read.contents[0].text).replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${DEFAULT_CSP}">`);
  const frame = document.createElement("iframe");
  frame.dataset.testid = "card";
  // A sandbox without allow-same-origin gives the view an origin of its own.
  frame.sandbox.add("allow-scripts", "allow-forms");
  into.append(frame);
  const bridge = new AppBridge(
    null,
    { name: "bytebase-card-host", version: "1" },
    { serverTools: {}, message: { text: {} }, updateModelContext: { text: {} } },
    { hostContext: { theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" } },
  );
  bridge.oncalltool = async (params) => {
    const called = tools.find((candidate) => candidate.name === params.name);
    // The spec: a host rejects a view's call to a tool whose visibility lacks "app".
    if (!called || called._meta?.ui?.visibility?.includes("app") !== true) throw new Error(`the view may not call ${params.name}`);
    return mcp("tools/call", params);
  };
  bridge.onmessage = async (params) => {
    entry("The card's message to the model", textOf(params));
    return {};
  };
  bridge.onupdatemodelcontext = async (params) => {
    entry("The card's update to the model's context", textOf(params));
    return {};
  };
  bridge.onsizechange = ({ height }) => {
    if (height) frame.style.height = `${height}px`;
  };
  bridge.oninitialized = () => {
    frame.dataset.status = "ready";
    void bridge.sendToolInput({ arguments: args as Record<string, unknown> }).then(() => bridge.sendToolResult(result));
  };
  // The transport listens before the view loads, so the view's first request is not missed.
  await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
  frame.srcdoc = html;
}

async function call(name: string, args: Record<string, unknown>, who: string): Promise<void> {
  const tool = tools.find((candidate) => candidate.name === name);
  let result: any;
  try {
    result = await mcp("tools/call", { name, arguments: args });
  } catch (err) {
    entry(`${who}: ${name} failed`, String(err));
    return;
  }
  const shown = entry(`${who}: ${name}${result.isError ? " (error result)" : ""}`, textOf(result));
  if (tool && getToolUiResourceUri(tool)) await draw(tool, args, result, shown);
  // The model's part: a result that names the card to show is followed.
  const id = textOf(result).match(/show_confirmation_card with id "([^"]+)"/)?.[1];
  if (id) await call("show_confirmation_card", { id }, "The model, as told");
}

async function main(): Promise<void> {
  tools = (await mcp("tools/list", {})).tools;
  const select = document.getElementById("tool") as HTMLSelectElement;
  for (const tool of tools.filter((candidate) => !isToolVisibilityAppOnly(candidate))) select.add(new Option(tool.name));
  const hidden = tools.filter((candidate) => isToolVisibilityAppOnly(candidate)).map((tool) => tool.name);
  entry("Tools hidden from the model", hidden.join(", ") || "(none)");
  document.getElementById("call")!.addEventListener("submit", (event) => {
    event.preventDefault();
    let args: Record<string, unknown>;
    try {
      args = JSON.parse((document.getElementById("args") as HTMLTextAreaElement).value || "{}");
    } catch (err) {
      entry("Arguments are not JSON", String(err));
      return;
    }
    void call(select.value, args, "The model");
  });
}

void main();
