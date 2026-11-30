// The confirmation card: an MCP Apps view that shows one Bytebase form and
// sends the user's answer to answer_confirmation_card (docs/DESIGN.md, D10).
import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const ANSWER_TOOL = "answer_confirmation_card";
const FORM_KEY = "bytebaseForm";
/** Lines of a result the card shows; the model gets all of it. */
const RESULT_LINES = 12;

interface Form {
  id: string;
  message: string;
  requestedSchema: { properties?: Record<string, Property>; required?: string[] };
}

interface Property {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  enumNames?: string[];
  oneOf?: { const: unknown; title?: string }[];
}

interface Field {
  name: string;
  title: string;
  description: string;
  kind: "choice" | "boolean" | "number" | "text" | "unsupported";
  options: { value: string; label: string }[];
  value: () => unknown;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const app = new App({ name: "bytebase-confirmation-card", version: "1" });
let current: Form | undefined;
let fields: Field[] = [];
let required: string[] = [];

function applyContext(context: McpUiHostContext | undefined): void {
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
}

function formIn(result: CallToolResult): Form | undefined {
  const form = (result.structuredContent as Record<string, unknown> | undefined)?.[FORM_KEY] as Form | undefined;
  return form && typeof form.id === "string" ? form : undefined;
}

function textOf(result: CallToolResult): string {
  return (result.content ?? [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function buildField(name: string, property: Property, index: number): { field: Field; node: HTMLElement } {
  const title = property.title ?? name;
  const description = property.description ?? "";
  const options = property.oneOf
    ? property.oneOf.map((option) => ({ value: String(option.const), label: option.title ?? String(option.const) }))
    : property.enum
      ? property.enum.map((value, i) => ({ value: String(value), label: property.enumNames?.[i] ?? String(value) }))
      : [];
  if (options.length > 0 && (property.type ?? "string") === "string") {
    const node = el("fieldset");
    node.append(el("legend", undefined, title));
    const group = `field-${index}`;
    options.forEach((option) => {
      const label = el("label", "option");
      const input = el("input");
      input.type = "radio";
      input.name = group;
      input.value = option.value;
      // Only Bytebase's own default is chosen for the user.
      input.checked = property.default !== undefined && String(property.default) === option.value;
      label.append(input, el("span", undefined, option.label));
      node.append(label);
    });
    appendDescription(node, description);
    const value = () => node.querySelector<HTMLInputElement>(`input[name="${group}"]:checked`)?.value;
    return { field: { name, title, description, kind: "choice", options, value }, node };
  }
  const node = el("div", "field");
  if (property.type === "boolean") {
    const label = el("label", "option");
    const input = el("input");
    input.type = "checkbox";
    input.checked = property.default === true;
    label.append(input, el("span", undefined, title));
    node.append(label);
    appendDescription(node, description);
    return { field: { name, title, description, kind: "boolean", options, value: () => input.checked }, node };
  }
  if (property.type === "string" || property.type === "number" || property.type === "integer") {
    const numeric = property.type !== "string";
    const input = el("input");
    input.type = numeric ? "number" : "text";
    if (property.default !== undefined) input.value = String(property.default);
    const label = el("label", undefined, title);
    node.append(label, input);
    appendDescription(node, description);
    const value = () => (input.value === "" ? undefined : numeric ? Number(input.value) : input.value);
    return { field: { name, title, description, kind: numeric ? "number" : "text", options, value }, node };
  }
  node.append(el("p", "description", `The card cannot show the field "${title}". Decline, and answer this request in the Bytebase console.`));
  return { field: { name, title, description, kind: "unsupported", options, value: () => undefined }, node };
}

/** A description of several lines is a statement or a list, so it keeps its line breaks in a code block. */
function appendDescription(node: HTMLElement, description: string): void {
  if (description) node.append(el("p", description.includes("\n") ? "description code" : "description", description));
}

/** With one choice and nothing else, the button says what accepting does. */
function acceptLabel(): string {
  if (fields.length === 1 && fields[0].kind === "choice") {
    const picked = fields[0].value();
    return fields[0].options.find((option) => option.value === picked)?.label ?? "Accept";
  }
  return "Accept";
}

/** Whether the form can be accepted: the card shows every field, and each required one has a value. */
function canAccept(): boolean {
  return fields.every((field) => field.kind !== "unsupported" && (!required.includes(field.name) || field.value() !== undefined));
}

function refreshAccept(): void {
  const accept = $<HTMLButtonElement>("accept");
  accept.disabled = !canAccept();
  accept.textContent = acceptLabel();
}

function showForm(form: Form): void {
  current = form;
  $("waiting").hidden = true;
  $("outcome").hidden = true;
  $("message").textContent = form.message;
  const holder = $("fields");
  holder.replaceChildren();
  fields = Object.entries(form.requestedSchema.properties ?? {}).map(([name, property], index) => {
    const built = buildField(name, property, index);
    holder.append(built.node);
    return built.field;
  });
  required = form.requestedSchema.required ?? [];
  refreshAccept();
  $<HTMLButtonElement>("decline").disabled = false;
  $("form").hidden = false;
}

function showOutcome(line: string, text: string, bad: boolean, note?: string): void {
  $("waiting").hidden = true;
  $("form").hidden = true;
  const outcome = $("outcome");
  outcome.className = bad ? "outcome bad" : "outcome";
  $("outcome-line").textContent = line;
  const lines = text.split("\n");
  const shown = lines.length > RESULT_LINES ? [...lines.slice(0, RESULT_LINES), `… ${lines.length - RESULT_LINES} more lines; Claude has all of it.`] : lines;
  $("outcome-text").textContent = shown.join("\n");
  $("outcome-text").hidden = text.length === 0;
  $("outcome-note").textContent = note ?? "";
  $("outcome-note").hidden = !note;
  outcome.hidden = false;
}

/** Gives the model the outcome, then starts its turn with what the user chose. */
async function tellModel(chose: string, outcome: string): Promise<string | undefined> {
  const host = app.getHostCapabilities();
  try {
    let line = chose;
    if (outcome) {
      if (host?.updateModelContext) {
        await app.updateModelContext({ content: [{ type: "text", text: `Bytebase's result for the confirmation the user answered in the card:\n${outcome}` }] });
      } else {
        line = `${chose}\n\nBytebase's result:\n${outcome}`;
      }
    }
    if (!host?.message) return "This client does not let the card message Claude. Tell Claude what you chose.";
    const sent = await app.sendMessage({ role: "user", content: [{ type: "text", text: line }] });
    return sent.isError ? "Claude was not told. Tell Claude what you chose." : undefined;
  } catch {
    return "Claude was not told. Tell Claude what you chose.";
  }
}

async function answer(action: "accept" | "decline"): Promise<void> {
  const form = current;
  if (!form || (action === "accept" && !canAccept())) return;
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const value = field.value();
    if (value !== undefined) content[field.name] = value;
  }
  const label = action === "accept" ? acceptLabel() : "Decline";
  $<HTMLButtonElement>("accept").disabled = true;
  $<HTMLButtonElement>("decline").disabled = true;
  let result: CallToolResult;
  try {
    result = await app.callServerTool({
      name: ANSWER_TOOL,
      arguments: { id: form.id, key: (window as unknown as { BYTEBASE_CARD_KEY: string }).BYTEBASE_CARD_KEY, action, ...(action === "accept" ? { content } : {}) },
    });
  } catch (err) {
    showOutcome("The answer did not reach Bytebase, so nothing ran from this card.", err instanceof Error ? err.message : String(err), true);
    return;
  }
  const next = formIn(result);
  if (next) {
    showForm(next);
    return;
  }
  current = undefined;
  const text = textOf(result);
  const chose = action === "accept" ? `I answered Bytebase's confirmation card: ${label}.` : "I declined Bytebase's confirmation card.";
  showOutcome(action === "accept" ? `You chose: ${label}` : "You declined.", text, Boolean(result.isError));
  const note = await tellModel(chose, text);
  if (note) {
    $("outcome-note").textContent = note;
    $("outcome-note").hidden = false;
  }
}

app.ontoolresult = (result) => {
  const form = formIn(result as CallToolResult);
  if (form) showForm(form);
  else showOutcome("There is nothing to confirm here.", textOf(result as CallToolResult), true);
};
app.onhostcontextchanged = (context) => applyContext(context);
app.onteardown = async () => ({});

$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  void answer("accept");
});
$("decline").addEventListener("click", () => void answer("decline"));
$("fields").addEventListener("input", refreshAccept);

app
  .connect()
  .then(() => applyContext(app.getHostContext()))
  .catch((err) => showOutcome("The card could not connect to this client.", err instanceof Error ? err.message : String(err), true));
