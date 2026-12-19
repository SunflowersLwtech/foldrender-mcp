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
// Auth: resolves tokens automatically in order:
//   1. FOLDRENDER_TOKEN
//   2. FOLDRENDER_API_TOKEN
//   3. FOLDRENDER_ACCOUNT -> $XDG_CONFIG_HOME/foldrender/accounts/<login>
//   4. $XDG_CONFIG_HOME/foldrender/active -> accounts/<login>
//   5. Legacy $XDG_CONFIG_HOME/foldrender/token
// Reading a public page or ?k= link needs no token; publishing, ls, answers,
// and private reads do. If an upstream request returns HTTP 401, the bridge
// reloads the CLI token file and retries once so `foldrender login` works
// without restarting the MCP client.
//
// Install / run (no npm publish needed):
//   npx -y github:SunflowersLwtech/foldrender-mcp
// or clone and: node index.js
//
// MCP config example (.mcp.json / claude_desktop_config.json):
//   { "mcpServers": { "foldrender": {
//       "command": "npx", "args": ["-y", "github:SunflowersLwtech/foldrender-mcp"] } } }
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const ENDPOINT = process.env.FOLDRENDER_MCP_URL || "https://foldrender.dev/artifacts/api/mcp";
const LOGIN_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const u = new URL(ENDPOINT);
const transport = u.protocol === "http:" ? http : https;
let sessionId = null;

function configDir() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "foldrender");
}

function readTrimmed(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function readAccountToken(dir, rawLogin) {
  const login = String(rawLogin || "").trim().toLowerCase();
  if (!LOGIN_RE.test(login)) return "";
  return readTrimmed(path.join(dir, "accounts", login));
}

function resolveToken() {
  const envTok = (process.env.FOLDRENDER_TOKEN || "").trim();
  if (envTok) return envTok;
  const apiTok = (process.env.FOLDRENDER_API_TOKEN || "").trim();
  if (apiTok) return apiTok;

  const dir = configDir();
  const pinnedAccount = (process.env.FOLDRENDER_ACCOUNT || "").trim();
  if (pinnedAccount) {
    const pinnedTok = readAccountToken(dir, pinnedAccount);
    if (pinnedTok) return pinnedTok;
  }

  const activeLogin = readTrimmed(path.join(dir, "active"));
  if (activeLogin) {
    const activeTok = readAccountToken(dir, activeLogin);
    if (activeTok) return activeTok;
  }

  const legacyTok = readTrimmed(path.join(dir, "token"));
  if (legacyTok) return legacyTok;

  return "";
}

let currentToken = resolveToken();

function postOnce(message, token) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Content-Length": Buffer.byteLength(body),
    };
    if (token) headers.Authorization = "Bearer " + token;
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    const defaultPort = u.protocol === "http:" ? 80 : 443;
    const req = transport.request(
      { hostname: u.hostname, port: u.port || defaultPort, path: u.pathname + u.search, method: "POST", headers },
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

async function post(message) {
  const sentToken = currentToken;
  const reply = await postOnce(message, sentToken);
  if (reply && reply.__httpError && reply.status === 401) {
    const freshToken = resolveToken();
    if (freshToken && freshToken !== sentToken) {
      currentToken = freshToken;
      return postOnce(message, currentToken);
    }
  }
  return reply;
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
