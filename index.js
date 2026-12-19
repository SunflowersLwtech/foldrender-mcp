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
// Auth: automatically reads the active CLI token saved by `foldrender login`
// under $XDG_CONFIG_HOME/foldrender (default ~/.config/foldrender). Set
// FOLDRENDER_ACCOUNT to pick a saved account, or FOLDRENDER_TOKEN /
// FOLDRENDER_API_TOKEN to override. Reading a public page needs no token;
// publishing does.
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
const AUTH_RECOVERY =
  "Run `foldrender login` or set FOLDRENDER_TOKEN to a FoldRender account API token (https://foldrender.dev/artifacts/account).";
const LOGIN_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const u = new URL(ENDPOINT);
let sessionId = null;

function validLogin(login) {
  return typeof login === "string" && LOGIN_RE.test(login);
}

function configDir(env = process.env) {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "foldrender");
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readFirstLineToken(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return "";
    const content = fs.readFileSync(filePath, "utf8");
    const firstLine = content.split(/\r?\n/, 1)[0] || "";
    return firstLine.replace(/[ \t\r\n]/g, "");
  } catch {
    return "";
  }
}

function resolveToken(env = process.env) {
  const envToken = (env.FOLDRENDER_TOKEN || "").trim() || (env.FOLDRENDER_API_TOKEN || "").trim();
  if (envToken) return envToken;

  const dir = configDir(env);
  const accountsDir = path.join(dir, "accounts");

  const accountEnv = (env.FOLDRENDER_ACCOUNT || "").trim();
  if (accountEnv) {
    const login = accountEnv.toLowerCase();
    if (!validLogin(login)) return "";
    const accountFile = path.join(accountsDir, login);
    return isRegularFile(accountFile) ? readFirstLineToken(accountFile) : "";
  }

  const activeLogin = readFirstLineToken(path.join(dir, "active"));
  if (validLogin(activeLogin)) {
    const activeFile = path.join(accountsDir, activeLogin);
    if (isRegularFile(activeFile)) return readFirstLineToken(activeFile);
  }

  const legacyFile = path.join(dir, "token");
  if (isRegularFile(legacyFile)) return readFirstLineToken(legacyFile);

  try {
    const entries = fs
      .readdirSync(accountsDir)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      if (name.includes(".") || !validLogin(name)) continue;
      const candidate = path.join(accountsDir, name);
      if (isRegularFile(candidate)) return readFirstLineToken(candidate);
    }
  } catch {}

  return "";
}

function formatHttpError(status, detail) {
  const base = `upstream HTTP ${status}: ${detail}`;
  if ((status === 401 || status === 403) && !(detail.includes("foldrender login") && detail.includes("FOLDRENDER_TOKEN"))) {
    return `${base}. ${AUTH_RECOVERY}`;
  }
  return base;
}

function post(message) {
  return new Promise((resolve, reject) => {
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return reject(new Error("unsupported FOLDRENDER_MCP_URL protocol: " + u.protocol));
    }
    const isHttp = u.protocol === "http:";
    const transport = isHttp ? http : https;
    const body = JSON.stringify(message);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Content-Length": Buffer.byteLength(body),
    };
    const token = resolveToken();
    if (token) headers.Authorization = "Bearer " + token;
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    const req = transport.request(
      { hostname: u.hostname, port: u.port || (isHttp ? 80 : 443), path: u.pathname + u.search, method: "POST", headers },
      (res) => {
        const sid = res.headers["mcp-session-id"];
        if (sid) sessionId = sid;
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const ctype = String(res.headers["content-type"] || "");
          if (res.statusCode === 202 || !text.trim()) return resolve(null); // notification ack or empty reply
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

function start() {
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
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: formatHttpError(reply.status, reply.detail) } });
        } else if (reply && reply.jsonrpc === "2.0" && (reply.result !== undefined || reply.error !== undefined)) {
          send(reply);
        } else if (reply && (reply.result !== undefined || reply.error !== undefined)) {
          send({ jsonrpc: "2.0", id: msg.id, result: reply.result, error: reply.error });
        } else {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "upstream returned an empty or malformed JSON-RPC response" } });
        }
      }
    } catch (e) {
      if (isRequest) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(e && e.message || e) } });
    }
  });
  rl.on("close", () => process.exit(0));
}

if (require.main === module) {
  start();
}

module.exports = { validLogin, resolveToken, formatHttpError };