#!/usr/bin/env node
// foldrender-mcp — a stdio MCP server that bridges to FoldRender's hosted
// streamable-HTTP MCP endpoint (https://foldrender.dev/artifacts/api/mcp).
//
// Why: marketplaces and editors (Cline, Zed, Kilo, Gemini CLI, Claude Code
// templates) install MCP servers as a local stdio command, but FoldRender's
// MCP is hosted. This zero-dependency bridge speaks MCP over stdin/stdout and
// forwards each JSON-RPC message to the hosted endpoint, so any stdio-only
// client gets the same tools (publish / read / answers / ls / edit / share / rm / unrm).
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
const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");
const readline = require("node:readline");

const ENDPOINT = process.env.FOLDRENDER_MCP_URL || "https://foldrender.dev/artifacts/api/mcp";
const TOKEN = process.env.FOLDRENDER_TOKEN || process.env.FOLDRENDER_API_TOKEN || "";
const u = new URL(ENDPOINT);
if (u.protocol !== "http:" && u.protocol !== "https:") {
  throw new Error(`Unsupported FOLDRENDER_MCP_URL protocol: ${u.protocol} (expected http: or https:)`);
}
const transport = u.protocol === "http:" ? http : https;
const defaultPort = u.protocol === "http:" ? 80 : 443;

function parseBoundedInt(raw, fallback, min, max) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

const MAX_RETRIES = parseBoundedInt(process.env.FOLDRENDER_MCP_MAX_RETRIES, 3, 0, 10);
const RETRY_BASE_MS = parseBoundedInt(process.env.FOLDRENDER_MCP_RETRY_BASE_MS, 500, 1, 30000);
const RETRY_MAX_MS = 5000;
const TIMEOUT_MS = parseBoundedInt(process.env.FOLDRENDER_MCP_TIMEOUT_MS, 60000, 100, 300000);

const READ_ONLY_TOOLS = new Set(["read", "answers", "ls"]);
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const CPU_LIMIT_RE = /error code:\s*1102|error 1102|exceeded resource limits/i;

let sessionId = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function newIdempotencyKey() {
  return "mcp-" + crypto.randomBytes(12).toString("hex");
}

function callPolicy(message) {
  if (!message || message.method !== "tools/call") {
    return { retryable: true, idempotencyKey: null };
  }
  const toolName = message.params && typeof message.params.name === "string" ? message.params.name : "";
  const args = message.params && message.params.arguments && typeof message.params.arguments === "object"
    ? message.params.arguments
    : {};
  const explicitKey = typeof args.idempotency_key === "string" && args.idempotency_key.trim()
    ? args.idempotency_key.trim()
    : null;

  if (READ_ONLY_TOOLS.has(toolName)) {
    return { retryable: true, idempotencyKey: null };
  }
  if (toolName === "publish") {
    return { retryable: true, idempotencyKey: explicitKey || newIdempotencyKey() };
  }
  // Mutating tools (edit, share, rm, unrm, etc.): do not retry on 5xx/network
  // errors unless an Idempotency-Key is explicitly attached.
  if (explicitKey) {
    return { retryable: true, idempotencyKey: explicitKey };
  }
  return { retryable: false, idempotencyKey: null };
}

function postOnce(message, idempotencyKey) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(message);
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Content-Length": Buffer.byteLength(body),
    };
    if (TOKEN) headers.Authorization = "Bearer " + TOKEN;
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

    const req = transport.request(
      {
        hostname: u.hostname,
        port: u.port || defaultPort,
        path: u.pathname + u.search,
        method: "POST",
        headers,
      },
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
            let detail = text.slice(0, 300);
            try {
              const j = JSON.parse(text);
              detail = j.error || j.message || detail;
            } catch {}
            const retryAfterRaw = res.headers["retry-after"];
            const retryAfter = retryAfterRaw !== undefined ? String(retryAfterRaw).trim() : null;
            return resolve({
              __httpError: true,
              status: res.statusCode,
              detail: typeof detail === "string" ? detail : JSON.stringify(detail),
              retryAfter: retryAfter || null,
            });
          }
          if (ctype.includes("text/event-stream")) {
            // SSE: collect data: lines, return the last JSON-RPC message with an id
            let last = null;
            for (const line of text.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue;
              const payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") continue;
              try {
                const m = JSON.parse(payload);
                if (m.id !== undefined || m.result || m.error) last = m;
              } catch {}
            }
            return resolve(last);
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "bad upstream response" } });
          }
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("upstream timeout")));
    req.write(body);
    req.end();
  });
}

async function post(message) {
  const policy = callPolicy(message);
  const maxAttempts = policy.retryable ? MAX_RETRIES + 1 : 1;
  let lastErr = null;
  let lastReply = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const reply = await postOnce(message, policy.idempotencyKey);
      lastReply = reply;
      if (
        reply &&
        reply.__httpError &&
        RETRYABLE_STATUS.has(reply.status) &&
        !(reply.status === 503 && CPU_LIMIT_RE.test(reply.detail)) &&
        attempt + 1 < maxAttempts
      ) {
        const delay = Math.min(RETRY_BASE_MS * Math.pow(2, attempt), RETRY_MAX_MS);
        await sleep(delay);
        continue;
      }
      return reply;
    } catch (err) {
      lastErr = err;
      if (attempt + 1 < maxAttempts) {
        const delay = Math.min(RETRY_BASE_MS * Math.pow(2, attempt), RETRY_MAX_MS);
        await sleep(delay);
        continue;
      }
      throw lastErr;
    }
  }
  return lastReply;
}

function formatHttpError(reply) {
  const status = reply.status;
  const detail = reply.detail || "request failed";
  if (status === 401) {
    const remediation = "Run `foldrender login` or create an account API token at https://foldrender.dev/artifacts/account and set FOLDRENDER_TOKEN.";
    return {
      code: -32001,
      message: `Authentication failed (HTTP 401): ${detail}. ${remediation}`,
      data: { status, code: "unauthorized", detail, remediation },
    };
  }
  if (status === 403) {
    const remediation = "Check your account permissions or page ownership, and verify FOLDRENDER_TOKEN (or run `foldrender login` to refresh credentials).";
    return {
      code: -32003,
      message: `Access denied (HTTP 403): ${detail}. ${remediation}`,
      data: { status, code: "forbidden", detail, remediation },
    };
  }
  if (status === 429) {
    const ra = reply.retryAfter;
    const waitHint = ra
      ? `Retry after ${ra}${/^\d+$/.test(ra) ? "s" : ""} (Retry-After: ${ra}).`
      : "Wait briefly before retrying and respect Retry-After guidance.";
    return {
      code: -32029,
      message: `Rate limit exceeded (HTTP 429): ${detail}. ${waitHint}`,
      data: {
        status,
        code: "rate_limited",
        detail,
        ...(ra ? { retryAfter: ra } : {}),
        remediation: waitHint,
      },
    };
  }
  return {
    code: -32603,
    message: `upstream HTTP ${status}: ${detail}`,
    data: { status, detail },
  };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function startStdio() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  let inFlight = 0;
  let stdinClosed = false;

  function maybeExit() {
    if (stdinClosed && inFlight === 0) process.exit(0);
  }

  rl.on("line", async (line) => {
    line = line.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const isRequest = msg.id !== undefined && msg.id !== null;
    inFlight++;
    try {
      const reply = await post(msg);
      if (isRequest) {
        if (reply && reply.__httpError) {
          send({ jsonrpc: "2.0", id: msg.id, error: formatHttpError(reply) });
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
    } finally {
      inFlight--;
      maybeExit();
    }
  });

  rl.on("close", () => {
    stdinClosed = true;
    maybeExit();
  });
}

if (require.main === module) {
  startStdio();
}

module.exports = { callPolicy, formatHttpError, post };
