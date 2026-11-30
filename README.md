# Bytebase MCP

[![npm](https://img.shields.io/npm/v/@bytebase/bytebase-mcp)](https://www.npmjs.com/package/@bytebase/bytebase-mcp)
[![Bytebase MCP server](https://glama.ai/mcp/servers/bytebase/bytebase-mcp/badges/score.svg)](https://glama.ai/mcp/servers/bytebase/bytebase-mcp)

**Let AI assistants work with your databases under the same review, access control and audit as your team.**

[Docs](https://docs.bytebase.com/integrations/mcp) · [npm](https://www.npmjs.com/package/@bytebase/bytebase-mcp) · [Bytebase](https://github.com/bytebase/bytebase) · [Install Bytebase](https://docs.bytebase.com/get-started/self-host-vs-cloud)

> [!NOTE]
> Bytebase MCP needs a running [Bytebase](https://github.com/bytebase/bytebase) instance, either Bytebase Cloud or self-hosted. It does nothing without one. If you want a standalone database MCP server that connects straight to a database, see [DBHub](https://github.com/bytebase/dbhub).

The official npm package for the MCP server built into [Bytebase](https://github.com/bytebase/bytebase), the open-source database governance platform. AI assistants query data, inspect schemas and propose database changes through your Bytebase instance, under its approvals, access control, data masking and audit logging.

![Two ways into the MCP server built into Bytebase: a client connects straight to it or runs this package locally, and Bytebase applies approval, access control, masking and audit in front of your databases](https://raw.githubusercontent.com/bytebase/bytebase-mcp/main/docs/images/architecture.svg)

The package contains no Bytebase logic. Once you sign in, it lists your instance's own tools and forwards every call to the instance, where permissions, the workspace MCP access policy, approvals and audit apply exactly as in the console. Nothing is stored locally except the OAuth token.

## When to use this package

Bytebase serves MCP over HTTP at `<your Bytebase URL>/mcp`, and a client that can connect to it directly needs nothing installed. See the [MCP integration docs](https://docs.bytebase.com/integrations/mcp). This package is for the other cases:

- Your client only starts MCP servers as local commands.
- Your client connects from the cloud and your instance is private. Claude Desktop and claude.ai reach remote servers [from Anthropic's cloud](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp), so they cannot reach an instance on `localhost` or behind a VPN.
- You are installing from an MCP directory.

## What you can do

- **Query and explore**: read schemas and run queries. Columns your project masks come back masked.
- **Change databases**: propose a change in the chat. It becomes a plan and an issue under the project's approval policy.
- **Get just-in-time access**: request a time-boxed grant to run one read statement. It starts once approved and ends on its own.
- **Review and administer**: approve issues, manage masking exemptions and rules, set approval rules. You confirm each one in your client first.

An admin sets the ceiling for the workspace, Read-only or Read-write, and the assistant can do only what your own account can. Everything it does is recorded in Bytebase's audit log.

These are examples, not the full list. The tools your instance serves are under [Tools](#tools).

## Requirements

- A running [Bytebase](https://github.com/bytebase/bytebase) instance, 3.22 or later, on Bytebase Cloud or self-hosted. No instance yet? See [self-host or cloud](https://docs.bytebase.com/get-started/self-host-vs-cloud) to start one. The instance needs its [external URL](https://docs.bytebase.com/get-started/self-host/external-url) configured and the workspace MCP access policy not set to **Disabled**.
- Node.js 20 or later, on macOS or Linux. Windows has not been tested yet. If your browser does not open at sign-in there, find the sign-in URL in the server's output (your client's MCP log) and open it yourself.
- A Bytebase account. The package signs you in through Bytebase's own OAuth; it never sees your password.

## Setup

Add the server to your MCP client with your instance's external URL:

```json
{
  "mcpServers": {
    "bytebase": {
      "command": "npx",
      "args": ["-y", "@bytebase/bytebase-mcp"],
      "env": {
        "BYTEBASE_URL": "https://bytebase.example.com"
      }
    }
  }
}
```

When the server first starts, it opens your browser on Bytebase's authorization page. Sign in, review what the session may do, and click **Allow**. Bytebase shows your AI client by name there, and each client application signs in once per instance. The token is stored under `~/.bytebase-mcp/` with owner-only permissions and refreshed automatically; several sessions share it safely. Set `BYTEBASE_MCP_NO_BROWSER=1` to print the sign-in URL instead of opening a browser.

### Claude Desktop

1. In Claude Desktop, click your name in the lower-left corner, then **Settings > Desktop app > Extensions > Edit config**. A folder opens.
2. From that folder, open `claude_desktop_config.json` in a text editor, add the entry above, and save it.
3. Quit and reopen Claude Desktop. In the browser window that opens, sign in to Bytebase and click **Allow**.

Claude Desktop's chat cannot show Bytebase's confirmation form. So Bytebase tells Claude to ask you in chat before a statement that may write, and the statement then runs without a form. The tools that need the form, such as approving an issue, give you a link to the Bytebase console instead.

**Experimental: confirm in a card.** Add `"BYTEBASE_MCP_CARD": "1"` to the entry's `env`, then quit and reopen Claude Desktop. Bytebase's confirmation then shows as a card in the chat:

1. Claude calls a Bytebase tool, and Bytebase stops to ask you. Nothing has run.
2. Claude calls `show_confirmation_card`, and the card appears under that call. Claude Desktop may first ask whether Bytebase may show it; choose **Always allow**.
3. You choose in the card, for example **Run now**, or you click **Decline**. The card shows Bytebase's result and tells Claude what you chose.

You can answer a card for 10 minutes. After that, or once it is answered, a click on it changes nothing.

This depends on Claude Desktop drawing a card from a server it starts with a command, which it may not do yet. If no card appears, nothing runs: the request waits, and Bytebase ends it after 11 minutes. Remove `BYTEBASE_MCP_CARD` to go back. The server's log shows how far Claude Desktop got (on macOS, `~/Library/Logs/Claude/mcp-server-bytebase.log`):

| Log line | Meaning |
| --- | --- |
| `client claude-ai: elicitation not declared, extensions not declared; confirmations are asked in chat` | Claude Desktop did not offer to draw cards, so nothing changed. The line prints what it declared, as sent |
| `client claude-ai: ... extensions {"io.modelcontextprotocol/ui":{"mimeTypes":["text/html;profile=mcp-app"]}}; confirmations show as a card` | The card is on |
| `confirmation c3f9a1b2 waits for the card` | Bytebase asked, and Claude was told to show the card |
| `the client read the confirmation card` | Claude Desktop fetched the card to draw it |
| `confirmation c3f9a1b2 answered: accept` | Your answer reached Bytebase |

### Commands

| Command | What it does |
| --- | --- |
| `bytebase-mcp` | Serve MCP over stdio (what your client runs) |
| `bytebase-mcp status` | Show the instance and the stored sign-ins, without signing in |
| `bytebase-mcp logout` | Revoke and forget every sign-in stored for the instance (does not sign you out of the console). To switch accounts: log out, reconnect the server in your client, sign in as the other account |

Every command takes `--url <bytebase-url>` in place of `BYTEBASE_URL`.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `BYTEBASE_URL` | – | External URL of the instance. Required to call tools. |
| `BYTEBASE_MCP_HOME` | `~/.bytebase-mcp` | Where sign-ins live, one per instance and client app |
| `BYTEBASE_MCP_CALLBACK_PORT` | `51789` | Loopback port that receives the OAuth redirect |
| `BYTEBASE_MCP_NO_BROWSER` | unset | Set to `1` to print the sign-in URL instead of opening a browser |
| `BYTEBASE_MCP_CARD` | unset | Experimental. Set to `1` to show Bytebase's confirmations as a card, in a client that draws MCP Apps views and shows no form. See [Claude Desktop](#claude-desktop) |

## Tools

Once you sign in, the tools are the ones your instance serves, so an older or newer Bytebase shows its own. The table below is the bundled snapshot. MCP directories show it when no instance is configured, and your client shows it until you sign in:

<!-- tools:start -->
Generated from Bytebase 3.25.0.

| Tool | Purpose |
| --- | --- |
| `administer_workspace` | Make a workspace administration change that the user confirms in this client first. |
| `call_api` | Execute a Bytebase API endpoint. |
| `decide_issue` | Approve or reject a Bytebase issue at its current approval step. |
| `get_gitops_workflow` | Return the workflow files that set up GitOps for a project. |
| `get_schema` | Inspect a Bytebase database's schema. |
| `grant_masking_exemption` | Exempt one member from data masking in a Bytebase project, for one database (optionally one schema, table, or columns of one table) or for every database in the project. |
| `propose_database_change` | Run DDL/DML changes (ALTER TABLE, CREATE TABLE, INSERT, UPDATE, migrations) against a Bytebase database. |
| `query_database` | Execute a SQL query against a Bytebase database. |
| `reauthorize` | Log out the current MCP OAuth connection so the client can run OAuth again. |
| `request_access_grant` | Request an access grant: time-boxed permission to run one read-only statement on one Bytebase database, optionally with results unmasked or exported. |
| `revoke_masking_exemption` | Remove one member's masking exemption in a Bytebase project. |
| `search_api` | Discover Bytebase API endpoints. |
| `set_just_in_time_access` | Turn just-in-time access on or off for one Bytebase project. |
<!-- tools:end -->

## How it works

1. With `BYTEBASE_URL` set, the server answers `initialize` at once. If you have signed in before, it opens a session first and passes on your instance's own instructions and tools. Otherwise it lists the bundled snapshot and starts the browser sign-in. A tool call made before then waits for the sign-in, or starts one. Once you have signed in, it announces your instance's own tools with `tools/list_changed`.
2. It connects to `<BYTEBASE_URL>/mcp` over Streamable HTTP. With no valid token it runs the OAuth authorization-code flow with PKCE: discovery through `/.well-known/oauth-protected-resource/mcp`, dynamic client registration, browser sign-in, loopback redirect.
3. Tool lists, tool calls, results and confirmation forms pass through unchanged, paging included. With `BYTEBASE_MCP_CARD=1`, a client that draws MCP Apps views and shows no form gets each form as a card, and the server adds the card's two tools to the list.
4. Without `BYTEBASE_URL`, the server lists the bundled snapshot so MCP directories can show Bytebase's tools, and every tool call says to set `BYTEBASE_URL`. A configured server lists the snapshot only until your session opens.

The design, with every state the server can be in, is in [docs/DESIGN.md](docs/DESIGN.md).

## Development

Building, testing (against a local Bytebase and in a real client), keeping the tool snapshot current and releasing are covered in [CONTRIBUTING.md](CONTRIBUTING.md). The design is in [docs/DESIGN.md](docs/DESIGN.md).

## License

MIT. Bytebase itself is licensed separately; see [bytebase/bytebase](https://github.com/bytebase/bytebase).
