# foldrender-mcp

A **stdio MCP server** that bridges to [FoldRender](https://foldrender.dev)'s hosted MCP endpoint, so any
MCP client that installs servers as a local command (Cline, Zed, Kilo Code, Gemini CLI, Claude Code, …) gets
FoldRender's tools:

- `publish` — package a self-contained HTML or Markdown page as a link openable on any device (retried safely with a per-call `Idempotency-Key`)
- `edit` — apply 1–64 targeted `{old, new}` HTML replacements with optional `base` revision check
- `share` — inspect or update visibility (`private`/`link`/`public`/`shared`), `reset_link`, `collab`, `copy`, and collaborator/team grants
- `rm` / `unrm` — soft-delete a page to the recycle bin or restore a binned page
- `read` — read a published page back as clean Markdown (facts, `## Notes`, `## Answers`)
- `answers` — the page's tap-choices / decisions as JSON (what the human picked)
- `ls` — list your pages with optional `query`, `access`, `folder`, `limit`, and `include_shared` filters

The human marks up the page (pen, tap-choices, sidebar chat); the agent reads every answer straight back into
context. Zero dependencies; Node ≥18. Supports both `https://` and local `http://` endpoints via `FOLDRENDER_MCP_URL`,
bounded exponential backoff retries on transient network/5xx errors, and actionable remediation messages for HTTP 401, 403, and 429 responses.

## Install / run

No npm publish required — run straight from GitHub:

```sh
npx -y github:SunflowersLwtech/foldrender-mcp
```

or clone and `node index.js`.

## Auth

Set `FOLDRENDER_TOKEN` to a FoldRender **account API token** — the one `foldrender login` saves, or one you
create under *Account & CLI tokens* at <https://foldrender.dev/artifacts/account>. Reading a public page needs
no token; publishing does. Never put the token in a page or a committed file.

## Client config

`.mcp.json` / `claude_desktop_config.json` / Cline / Kilo:

```json
{ "mcpServers": { "foldrender": {
    "command": "npx", "args": ["-y", "github:SunflowersLwtech/foldrender-mcp"],
    "env": { "FOLDRENDER_TOKEN": "<your API token>" } } } }
```

Claude Code: `claude mcp add foldrender -- npx -y github:SunflowersLwtech/foldrender-mcp`

**Hosted (no bridge):** clients that speak streamable-HTTP MCP can connect directly to
`https://foldrender.dev/artifacts/api/mcp` with `Authorization: Bearer <token>` — same tools, same limits.

## Prefer the CLI when you can run it

The `foldrender` CLI (`curl -fsSL https://foldrender.dev/install.sh | sh`) retries safely, keeps the slug map,
and covers canvases, sheets and the desk, which the MCP tools do not yet. See
[foldrender-kit](https://github.com/SunflowersLwtech/foldrender-kit) for the skill + Claude Code marketplace.

## License

MIT. FoldRender is a product of DUOCODE / SunflowersLwtech.