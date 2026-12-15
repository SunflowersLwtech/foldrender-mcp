# foldrender-mcp

A **stdio MCP server** that bridges to [FoldRender](https://foldrender.dev)'s hosted MCP endpoint, so any
MCP client that installs servers as a local command (Cline, Zed, Kilo Code, Gemini CLI, Claude Code, …) gets
FoldRender's tools:

- `publish` — package a self-contained HTML page (plan / diagram / RFC / report) as a link openable on any device
- `read` — read a published page back as clean Markdown (facts, `## Notes`, `## Answers`)
- `answers` — the page's tap-choices / decisions as JSON (what the human picked)
- `ls` — list your pages

The human marks up the page (pen, tap-choices, sidebar chat); the agent reads every answer straight back into
context. Zero dependencies; Node ≥18.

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