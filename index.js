#!/usr/bin/env node
// foldrender-mcp — a stdio MCP server that bridges to FoldRender's hosted
// streamable-HTTP MCP endpoint (https://foldrender.dev/artifacts/api/mcp).
//
// Why: marketplaces and editors (Cline, Zed, Kilo, Gemini CLI, Claude Code
// templates) install MCP servers as a local stdio command, but FoldRender's
// MCP is hosted. This zero-dependency bridge speaks MCP over stdin/stdout and
// forwards each JSON-RPC message to the hosted endpoint, so any stdio-only
// client gets the same tools (publish / read / answers / ls).
//
// Auth: set FOLDRENDER_TOKEN to a FoldRender account API token (the one
// `foldrender login` saves, or Account & CLI tokens on the account page).
// Reading a public page needs no token; publishing does.
//
// Install / run (no npm publish needed):
//   npx -y github:SunflowersLwtech/foldrender-mcp
// or clone and: node index.js
//
// MCP config example (.mcp.json / claude_desktop_config.json):
//   { "mcpServers": { "foldrender": {
//       "command": "npx", "args": ["-y", "github:SunflowersLwtech/foldrender-mcp"],
//       "env": { "FOLDRENDER_TOKEN": "<your API token>" } } } }
"use strict";
const https = require("node:https");
const readline = require("node:readline");

const ENDPOINT = process.env.FOLDRENDER_MCP_URL || "https://foldrender.dev/artifacts/api/mcp";
const TOKEN = process.env.FOLDRENDER_TOKEN || process.env.FOLDRENDER_API_TOKEN || "";
const u = new URL(ENDPOINT);
let sessionId = null;

function post(message) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Content-Length": Buffer.byteLength(body),
    };
    if (TOKEN) headers.Authorization = "Bearer " + TOKEN;
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    const req = https.request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: "POST", headers },
      (res) => {
        const sid = res.headers["mcp-session-id"];
        if (sid) sessionId = sid;
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const ctype = String(res.headers["content-type"] || "");
          if (res.statusCode === 202 || !text.trim()) return resolve(null); // notification ack
          if (res.statusCode >= 400) {
            let detail = text.slice(0, 200);
            try { const j = JSON.parse(text); detail = j.error || j.message || detail; } catch {}
            return resolve({ __httpError: true, status: res.statusCode, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
          }
          if (ctype.includes("text/event-stream")) {
            // SSE: collect data: lines, return the last JSON-RPC message with an id
            let last = null;
            for (const line of text.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue;
              const payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") continue;
              try { const m = JSON.parse(payload); if (m.id !== undefined || m.result || m.error) last = m; } catch {}
            }
            return resolve(last);
          }
          try { resolve(JSON.parse(text)); } catch { resolve({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "bad upstream response" } }); }
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(60000, () => req.destroy(new Error("upstream timeout")));
    req.write(body);
    req.end();
  });
}

function send(msg) { process.stdout.write(JSON.stringify(msg) + "\n"); }

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", async (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const isRequest = msg.id !== undefined && msg.id !== null;
  try {
    const reply = await post(msg);
    if (isRequest) {
      if (reply && reply.__httpError) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "upstream HTTP " + reply.status + ": " + reply.detail } });
      } else if (reply && reply.jsonrpc === "2.0" && (reply.result !== undefined || reply.error !== undefined)) {
        send(reply);
      } else if (reply && (reply.result !== undefined || reply.error !== undefined)) {
        send({ jsonrpc: "2.0", id: msg.id, result: reply.result, error: reply.error });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    }
  } catch (e) {
    if (isRequest) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(e && e.message || e) } });
  }
});
rl.on("close", () => process.exit(0));