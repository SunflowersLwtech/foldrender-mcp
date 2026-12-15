# Install foldrender-mcp (for agents / Cline self-install)

FoldRender MCP gives your agent four tools: `publish` (HTML page → shareable link), `read` (page → Markdown
with Notes/Answers), `answers` (the human's tap-choices as JSON), `ls` (your pages).

## Steps

1. Requires Node ≥18. No build, no dependencies.
2. Add this server to the client's MCP settings (Cline: MCP Servers → configure; or the client's
   `mcp_settings.json` / `.mcp.json`):

```json
{
  "mcpServers": {
    "foldrender": {
      "command": "npx",
      "args": ["-y", "github:SunflowersLwtech/foldrender-mcp"],
      "env": { "FOLDRENDER_TOKEN": "<FOLDRENDER_API_TOKEN>" }
    }
  }
}
```

3. Replace `<FOLDRENDER_API_TOKEN>` with a FoldRender account API token from
   https://foldrender.dev/artifacts/account (Account & CLI tokens), or the token `foldrender login` saved.
   Ask the user for it; do not invent or commit it. Reading public pages works without a token.
4. Restart / reload the MCP client. The `foldrender` server should list tools: publish, read, answers, ls.

## Verify

Call `ls` (or `read` on a public page). A refusal comes back as a tool result with isError.

## Alternative (hosted, no local command)

Streamable-HTTP MCP: POST https://foldrender.dev/artifacts/api/mcp with
`Authorization: Bearer <token>`. Same tools.