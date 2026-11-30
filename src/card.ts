import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { CallToolResult, ClientCapabilities, ElicitRequest, ElicitResult, ReadResourceResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { log } from "./log.js";

/** The MCP Apps extension (SEP-1865) and the one content type it defines. */
export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const CARD_MIME_TYPE = "text/html;profile=mcp-app";

/** The tool the model calls to draw the card, and the tool only the card calls to answer it. */
export const SHOW_TOOL = "show_confirmation_card";
export const ANSWER_TOOL = "answer_confirmation_card";

/** Where a result carries a form for the card. An instance's own results never use this key. */
const FORM_KEY = "bytebaseForm";
const KEY_PLACEHOLDER = "__BYTEBASE_CARD_KEY__";

/** Whether the client declared that it draws MCP Apps views. */
export function drawsCards(capabilities: ClientCapabilities | undefined): boolean {
  const ui = capabilities?.extensions?.[UI_EXTENSION] as { mimeTypes?: unknown } | undefined;
  return Array.isArray(ui?.mimeTypes) && ui.mimeTypes.includes(CARD_MIME_TYPE);
}

type Step = { kind: "result"; result: CallToolResult } | { kind: "asked"; confirmation: Confirmation };

/** One forwarded tool call, which Bytebase may interrupt with forms. */
class ForwardedCall {
  private readonly asked: Confirmation[] = [];
  private waiter?: (confirmation: Confirmation) => void;

  result!: Promise<CallToolResult>;

  ask(confirmation: Confirmation): void {
    if (this.waiter) {
      this.waiter(confirmation);
      this.waiter = undefined;
    } else {
      this.asked.push(confirmation);
    }
  }

  /** The call's result, or the form Bytebase sent before it. */
  next(): Promise<Step> {
    const queued = this.asked.shift();
    if (queued) return Promise.resolve({ kind: "asked", confirmation: queued });
    const asked = new Promise<Step>((resolve) => {
      this.waiter = (confirmation) => resolve({ kind: "asked", confirmation });
    });
    return Promise.race([this.result.then((result): Step => ({ kind: "result", result })), asked]);
  }
}

interface Confirmation {
  id: string;
  form: ElicitRequest["params"];
  call: ForwardedCall;
  /** Why it can no longer be answered; undefined while open. */
  closed?: string;
  answer: (result: ElicitResult) => void;
}

/**
 * Shows Bytebase's confirmation forms as a card, for a client that draws MCP
 * Apps views and shows no form (docs/DESIGN.md, D10). A form parks its call:
 * the client's call ends with a result that names show_confirmation_card, the
 * card answers through answer_confirmation_card, and that answer's result is
 * the parked call's own.
 */
export class Cards {
  /**
   * Served only inside the card's HTML, and required of every answer. Hiding
   * the answer tool from the model is the host's job, so this is what stops a
   * model that can call it from confirming its own request.
   */
  private readonly key = randomBytes(24).toString("base64url");
  /** Unique per process, because hosts cache a view by its URI and the HTML carries the key. */
  readonly uri = `ui://bytebase/confirmation-card-${randomBytes(6).toString("hex")}.html`;
  private readonly inCall = new AsyncLocalStorage<ForwardedCall>();
  private readonly confirmations = new Map<string, Confirmation>();

  /** The two tools this package adds to the instance's list. */
  tools(): Tool[] {
    return [
      {
        name: SHOW_TOOL,
        title: "Show Bytebase's confirmation",
        description: `Show the user a Bytebase confirmation as a card. Call it only when another Bytebase tool's result tells you to, with the id from that result. The user answers in the card; you cannot answer for them.`,
        inputSchema: { type: "object", properties: { id: { type: "string", description: "The confirmation's id, from the result that asked for it." } }, required: ["id"] },
        annotations: { readOnlyHint: true, openWorldHint: false },
        // Both spellings: hosts differ in which one they read.
        _meta: { ui: { resourceUri: this.uri, visibility: ["model"] }, "ui/resourceUri": this.uri },
      },
      {
        name: ANSWER_TOOL,
        title: "Answer Bytebase's confirmation",
        description: "Called by Bytebase's confirmation card when the user answers it. Not for the model.",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string" },
            key: { type: "string" },
            action: { type: "string", enum: ["accept", "decline"] },
            content: { type: "object" },
          },
          required: ["id", "key", "action"],
        },
        _meta: { ui: { visibility: ["app"] } },
      },
    ];
  }

  /** Whether uri names the card. An earlier process's URI does too: hosts keep tool declarations. */
  serves(uri: string): boolean {
    return /^ui:\/\/bytebase\/confirmation-card(-[0-9a-f]+)?\.html$/.test(uri);
  }

  read(uri: string): ReadResourceResult {
    const html = fs.readFileSync(new URL("./card.html", import.meta.url), "utf8").replace(KEY_PLACEHOLDER, this.key);
    log(`the client read the confirmation card (${uri})`);
    return {
      contents: [{ uri, mimeType: CARD_MIME_TYPE, text: html, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } } }],
    };
  }

  /**
   * Runs a forwarded call and returns its first step. Forms Bytebase sends
   * while `forward` runs belong to this call.
   */
  async start(forward: () => Promise<CallToolResult>): Promise<CallToolResult> {
    const call = new ForwardedCall();
    call.result = this.inCall.run(call, forward);
    call.result
      .catch(() => undefined)
      .finally(() => {
        for (const confirmation of this.confirmations.values()) {
          if (confirmation.call === call) confirmation.closed ??= "the request it asked about has ended";
        }
      });
    return this.step(call, false);
  }

  /** A form from Bytebase: parks it until the card answers or Bytebase withdraws it. */
  onElicit(form: ElicitRequest["params"], signal: AbortSignal): Promise<ElicitResult> {
    // Bytebase sends a form on the stream of the call it interrupts (checked against Bytebase's Go
    // server), so the form arrives inside that call's forwarding.
    const call = this.inCall.getStore();
    if (!call) {
      log("a confirmation form arrived outside any call, so it is cancelled and nothing runs");
      return Promise.resolve({ action: "cancel" });
    }
    return new Promise<ElicitResult>((resolve, reject) => {
      // Random, so the id of a card drawn before a restart never names a confirmation of this
      // process: that card reloads with this process's key.
      const confirmation: Confirmation = { id: `c${randomBytes(4).toString("hex")}`, form, call, answer: resolve };
      this.confirmations.set(confirmation.id, confirmation);
      signal.addEventListener(
        "abort",
        () => {
          confirmation.closed ??= "Bytebase withdrew it";
          reject(signal.reason);
        },
        { once: true },
      );
      log(`confirmation ${confirmation.id} waits for the card`);
      call.ask(confirmation);
    });
  }

  /** show_confirmation_card: the result the host draws the card for. */
  show(args: Record<string, unknown> | undefined): CallToolResult {
    const id = typeof args?.id === "string" ? args.id : "";
    const confirmation = this.confirmations.get(id);
    const meta = { ui: { resourceUri: this.uri }, "ui/resourceUri": this.uri };
    if (!confirmation) {
      return { isError: true, content: [{ type: "text", text: `Bytebase MCP: no confirmation has the id "${id}". Use the id from the result that asked for the card.` }], _meta: meta };
    }
    if (confirmation.closed) {
      return { isError: true, content: [{ type: "text", text: closedText(confirmation) }], _meta: meta };
    }
    log(`confirmation ${id} is shown`);
    return {
      content: [
        {
          type: "text",
          text: "Bytebase's confirmation is showing as a card. The user answers in the card; you cannot answer for them. Nothing has run. End your turn and wait: the user's next message says what they chose.",
        },
      ],
      structuredContent: { [FORM_KEY]: formOf(confirmation) },
      _meta: meta,
    };
  }

  /** answer_confirmation_card: passes the card's answer to Bytebase and returns the parked call's next step. */
  async answer(args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    if (args?.key !== this.key) {
      log(`${ANSWER_TOOL} was called without the card's key, so it was refused: something other than the card called it`);
      return { isError: true, content: [{ type: "text", text: `Bytebase MCP: only Bytebase's confirmation card can answer a confirmation. Nothing ran. To show the card, call ${SHOW_TOOL}.` }] };
    }
    const confirmation = this.confirmations.get(typeof args.id === "string" ? args.id : "");
    if (!confirmation) return { isError: true, content: [{ type: "text", text: "This confirmation is no longer open. Nothing ran from this card." }] };
    if (confirmation.closed) return { isError: true, content: [{ type: "text", text: closedText(confirmation) }] };
    const action = args.action === "accept" ? "accept" : "decline";
    const content = action === "accept" && isRecord(args.content) ? (args.content as ElicitResult["content"]) : undefined;
    confirmation.closed = "it was already answered";
    log(`confirmation ${confirmation.id} answered: ${action}`);
    confirmation.answer(content ? { action, content } : { action });
    try {
      return await this.step(confirmation.call, true);
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: `Bytebase MCP: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  }

  /**
   * The call's result, or what tells the receiver that Bytebase asks. The
   * model is told to show the card. The card, which is already showing, gets
   * the form itself.
   */
  private async step(call: ForwardedCall, forCard: boolean): Promise<CallToolResult> {
    const step = await call.next();
    if (step.kind === "result") return step.result;
    if (forCard) {
      return { content: [{ type: "text", text: "Bytebase asks one more question." }], structuredContent: { [FORM_KEY]: formOf(step.confirmation) } };
    }
    return {
      content: [
        {
          type: "text",
          text: `Bytebase needs the user to confirm this request, so it has not run. Call ${SHOW_TOOL} with id "${step.confirmation.id}" now: it shows the user Bytebase's confirmation as a card. Do not ask the user in chat, and do not call this tool again for the same request.`,
        },
      ],
    };
  }
}

function formOf(confirmation: Confirmation): Record<string, unknown> {
  const form = confirmation.form as { message?: string; requestedSchema?: unknown };
  return { id: confirmation.id, message: form.message ?? "", requestedSchema: form.requestedSchema ?? { type: "object", properties: {} } };
}

function closedText(confirmation: Confirmation): string {
  return `This confirmation is closed: ${confirmation.closed}. Nothing ran from this card.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
