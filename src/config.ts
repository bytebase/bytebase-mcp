import os from "node:os";
import path from "node:path";

export interface Config {
  /** Base URL of the Bytebase instance, or undefined when none is configured. */
  url?: URL;
  /** Directory holding the OAuth token files. */
  home: string;
  /** Loopback port that receives the OAuth redirect. */
  callbackPort: number;
  /** Whether to open the sign-in URL in a browser (otherwise print it). */
  openBrowser: boolean;
  /** Whether a client that draws MCP Apps views and shows no form gets Bytebase's forms as a card (docs/DESIGN.md, D10). */
  card: boolean;
}

export const DEFAULT_CALLBACK_PORT = 51789;

/**
 * Where sign-ins live. They are credentials, not configuration, so not under
 * ~/.config, which people often sync or keep in dotfile repositories.
 */
export function defaultHome(): string {
  return path.join(os.homedir(), ".bytebase-mcp");
}

/** Normalizes a user-supplied Bytebase URL: trims, drops a trailing slash and a trailing /mcp. */
export function parseBytebaseUrl(raw: string): URL {
  let text = raw.trim();
  if (!/^https?:\/\//i.test(text)) {
    text = `https://${text}`;
  }
  const url = new URL(text);
  url.hash = "";
  url.search = "";
  let pathname = url.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/mcp")) {
    pathname = pathname.slice(0, -"/mcp".length);
  }
  url.pathname = pathname;
  return url;
}

/** The MCP endpoint of an instance: its external URL followed by /mcp. */
export function mcpEndpoint(url: URL): URL {
  const endpoint = new URL(url.toString());
  endpoint.pathname = `${url.pathname.replace(/\/+$/, "")}/mcp`;
  return endpoint;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, urlOverride?: string): Config {
  const raw = urlOverride ?? env.BYTEBASE_URL;
  const url = raw && raw.trim().length > 0 ? parseBytebaseUrl(raw) : undefined;
  const home = env.BYTEBASE_MCP_HOME && env.BYTEBASE_MCP_HOME.length > 0 ? env.BYTEBASE_MCP_HOME : defaultHome();
  const portText = env.BYTEBASE_MCP_CALLBACK_PORT;
  let callbackPort = DEFAULT_CALLBACK_PORT;
  if (portText && portText.length > 0) {
    const parsed = Number.parseInt(portText, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error(`BYTEBASE_MCP_CALLBACK_PORT must be a port number, got "${portText}"`);
    }
    callbackPort = parsed;
  }
  const noBrowser = env.BYTEBASE_MCP_NO_BROWSER;
  const openBrowser = !isSet(noBrowser);
  return { url, home, callbackPort, openBrowser, card: isSet(env.BYTEBASE_MCP_CARD) };
}

/** Whether an on/off environment variable is on: set, and neither "0" nor "false". */
function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}
