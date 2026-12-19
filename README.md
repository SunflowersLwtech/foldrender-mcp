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

## Hosted Streamable HTTP (Browser OAuth 2.1)

Clients that speak Streamable HTTP MCP (Claude Code, Cursor, Cline, …) can connect directly to:

```
https://foldrender.dev/artifacts/api/mcp
```

No manual API key setup is required:
- `initialize`, `ping`, `tools/list`, and `read` on public pages or valid `?k=` links work immediately without signing in.
- Calling `publish`, `ls`, `answers`, or reading a private page returns HTTP 401 with an RFC 9728 `WWW-Authenticate` challenge pointing to `/.well-known/oauth-protected-resource`.
- Compatible MCP clients automatically discover `/.well-known/oauth-authorization-server`, register via Dynamic Client Registration, open your browser for GitHub sign-in and consent with PKCE (`S256`), and mint a revocable `frat_` token labeled with the client name under *Account & CLI tokens* at <https://foldrender.dev/artifacts/account>.
- Manual `Authorization: Bearer <token>` headers continue to work as before.

## Local stdio bridge

No npm publish required — run straight from GitHub:

```sh
npx -y github:SunflowersLwtech/foldrender-mcp
```

or clone and `node index.js`.

## Auth (stdio bridge)

Reading a public page or `?k=` link needs no token. For `publish`, `ls`, `answers`, and private reads,
`foldrender-mcp` automatically discovers your token in order:

1. `FOLDRENDER_TOKEN` environment variable
2. `FOLDRENDER_API_TOKEN` environment variable
3. `FOLDRENDER_ACCOUNT` environment variable → `$XDG_CONFIG_HOME/foldrender/accounts/<login>`
4. Active CLI account from `foldrender login` (`$XDG_CONFIG_HOME/foldrender/active` → `accounts/<login>`)
5. Legacy `$XDG_CONFIG_HOME/foldrender/token`

If an upstream call returns HTTP 401 (for example, before you have signed in or after revoking a token),
`foldrender-mcp` reloads the CLI token file and retries automatically — run `foldrender login` in another
terminal without restarting your MCP client. Never put tokens in a page or a committed file.

## Client config

Zero-config `.mcp.json` / `claude_desktop_config.json` / Cline / Kilo (uses `foldrender login` automatically,
or reads public pages with no token):

```json
{ "mcpServers": { "foldrender": {
    "command": "npx", "args": ["-y", "github:SunflowersLwtech/foldrender-mcp"] } } }
```

Optional explicit token override:

```json
{ "mcpServers": { "foldrender": {
    "command": "npx", "args": ["-y", "github:SunflowersLwtech/foldrender-mcp"],
    "env": { "FOLDRENDER_TOKEN": "<your API token>" } } } }
```

Claude Code (hosted OAuth 2.1): `claude mcp add --transport http foldrender https://foldrender.dev/artifacts/api/mcp`

Claude Code (stdio bridge): `claude mcp add foldrender -- npx -y github:SunflowersLwtech/foldrender-mcp`

## Prefer the CLI when you can run it

The `foldrender` CLI (`curl -fsSL https://foldrender.dev/install.sh | sh`) retries safely, keeps the slug map,
and covers canvases, sheets and the desk, which the MCP tools do not yet. See
[foldrender-kit](https://github.com/SunflowersLwtech/foldrender-kit) for the skill + Claude Code marketplace.

## License

MIT. FoldRender is a product of DUOCODE / SunflowersLwtech.
