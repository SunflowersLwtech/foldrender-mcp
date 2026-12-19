# Install foldrender-mcp (for agents / Cline self-install)

FoldRender MCP gives your agent four tools: `publish` (HTML page → shareable link), `read` (page → Markdown
with Notes/Answers), `answers` (the human's tap-choices as JSON), `ls` (your pages).

## Option 1: Hosted Streamable HTTP with Browser OAuth 2.1 (recommended)

For clients that support Streamable HTTP MCP (Claude Code, Cursor, Cline), connect directly to:

- URL: `https://foldrender.dev/artifacts/api/mcp`

No manual token copy-paste is needed:
- Reading public pages or valid `?k=` links works immediately without signing in.
- Calling `publish`, `ls`, `answers`, or a private `read` triggers browser OAuth 2.1 (PKCE `S256` + Dynamic Client Registration via `/.well-known/oauth-protected-resource`) and mints a revocable token in *Account & CLI tokens*.
- You can also send `Authorization: Bearer <token>` directly if preferred.

## Option 2: Local stdio bridge

1. Requires Node ≥18. No build, no dependencies.
2. Add this server to the client's MCP settings (Cline: MCP Servers → configure; or the client's
   `mcp_settings.json` / `.mcp.json`):

```json
{
  "mcpServers": {
    "foldrender": {
      "command": "npx",
      "args": ["-y", "github:SunflowersLwtech/foldrender-mcp"]
    }
  }
}
```

3. Auth is automatic:
   - Reading public pages works with no token.
   - If the user has run `foldrender login`, `foldrender-mcp` automatically discovers the active CLI token from `$XDG_CONFIG_HOME/foldrender/active` → `accounts/<login>` (or `FOLDRENDER_ACCOUNT`, or legacy `token`).
   - If a tool call returns HTTP 401, the user can run `foldrender login` and retry immediately without restarting the MCP client.
   - Alternatively, pass `"env": { "FOLDRENDER_TOKEN": "<FOLDRENDER_API_TOKEN>" }` using a token from https://foldrender.dev/artifacts/account (Account & CLI tokens). Never invent or commit tokens.
4. Restart / reload the MCP client. The `foldrender` server should list tools: `publish`, `read`, `answers`, `ls`.

## Verify

Call `read` on a public page (works without signing in) or `ls` (uses your `foldrender login` token or triggers OAuth). A tool refusal comes back as a tool result with `isError`.
