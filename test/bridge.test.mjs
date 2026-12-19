import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.resolve(__dirname, "..", "index.js");

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try { json = JSON.parse(raw); } catch {}
      await handler(req, res, json, raw);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/api/mcp`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function runBridge(url, messages, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE], {
      env: {
        ...process.env,
        FOLDRENDER_MCP_URL: url,
        FOLDRENDER_TOKEN: "frat_test_token",
        FOLDRENDER_MCP_RETRY_BASE_MS: "10",
        FOLDRENDER_MCP_MAX_RETRIES: "3",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      const replies = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve({ code, replies, stderr });
    });
    for (const m of messages) {
      child.stdin.write(JSON.stringify(m) + "\n");
    }
    child.stdin.end();
  });
}

test("connects cleanly to local http://127.0.0.1 endpoint without TLS errors", async () => {
  const srv = await startMockServer((req, res, msg) => {
    assert.equal(req.headers.authorization, "Bearer frat_test_token");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
  });
  try {
    const { code, replies, stderr } = await runBridge(srv.url, [
      { jsonrpc: "2.0", id: 1, method: "ping" },
    ]);
    assert.equal(code, 0, stderr);
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0], { jsonrpc: "2.0", id: 1, result: { ok: true } });
  } finally {
    await srv.close();
  }
});

test("retries transient 503 during publish with the same Idempotency-Key and creates only one page", async () => {
  const seenKeys = [];
  const createdByKey = new Map();
  let attempts = 0;

  const srv = await startMockServer((req, res, msg) => {
    attempts++;
    const key = req.headers["idempotency-key"];
    seenKeys.push(key);
    if (attempts === 1) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "temporary upstream outage" }));
      return;
    }
    if (!createdByKey.has(key)) {
      createdByKey.set(key, `page-${createdByKey.size + 1}`);
    }
    const id = createdByKey.get(key);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: `published ${id}` }] },
    }));
  });

  try {
    const { code, replies } = await runBridge(srv.url, [
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "publish", arguments: { content: "<html><body>hi</body></html>" } },
      },
    ]);
    assert.equal(code, 0);
    assert.equal(attempts, 2);
    assert.equal(seenKeys.length, 2);
    assert.ok(seenKeys[0] && seenKeys[0].startsWith("mcp-"), `expected generated Idempotency-Key, got ${seenKeys[0]}`);
    assert.equal(seenKeys[0], seenKeys[1], "retry must reuse exact same Idempotency-Key");
    assert.equal(createdByKey.size, 1, "must create only one page");
    assert.equal(replies[0].result.content[0].text, "published page-1");
  } finally {
    await srv.close();
  }
});

test("retries transient network socket drop on read-only tools", async () => {
  let attempts = 0;
  const srv = await startMockServer((req, res, msg) => {
    attempts++;
    if (attempts === 1) {
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "[]" }] } }));
  });
  try {
    const { code, replies } = await runBridge(srv.url, [
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ls", arguments: {} } },
    ]);
    assert.equal(code, 0);
    assert.equal(attempts, 2);
    assert.equal(replies[0].result.content[0].text, "[]");
  } finally {
    await srv.close();
  }
});

test("does not retry non-idempotent mutating tool calls (edit/share/rm) on 503", async () => {
  let attempts = 0;
  const srv = await startMockServer((req, res) => {
    attempts++;
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "service unavailable" }));
  });
  try {
    const { code, replies } = await runBridge(srv.url, [
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "edit", arguments: { page: "demo", edits: [{ old: "a", new: "b" }] } },
      },
    ]);
    assert.equal(code, 0);
    assert.equal(attempts, 1, "edit must not be retried on 503");
    assert.equal(replies[0].error.data.status, 503);
  } finally {
    await srv.close();
  }
});

test("maps HTTP 401, 403, and 429 to actionable structured MCP errors", async () => {
  const responses = [
    { status: 401, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ error: "invalid token" }) },
    { status: 403, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ error: "not owner" }) },
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "42" }, body: JSON.stringify({ error: "too many requests" }) },
  ];
  let idx = 0;
  const srv = await startMockServer((req, res) => {
    const r = responses[idx++];
    res.writeHead(r.status, r.headers);
    res.end(r.body);
  });

  try {
    const { code, replies } = await runBridge(srv.url, [
      { jsonrpc: "2.0", id: 10, method: "ping" },
      { jsonrpc: "2.0", id: 11, method: "ping" },
      { jsonrpc: "2.0", id: 12, method: "ping" },
    ]);
    assert.equal(code, 0);
    assert.equal(replies.length, 3);

    const byId = new Map(replies.map((r) => [r.id, r]));

    const e401 = byId.get(10).error;
    assert.equal(e401.data.status, 401);
    assert.match(e401.message, /FOLDRENDER_TOKEN/);
    assert.match(e401.message, /foldrender login/);

    const e403 = byId.get(11).error;
    assert.equal(e403.data.status, 403);
    assert.match(e403.message, /permissions/i);
    assert.match(e403.message, /FOLDRENDER_TOKEN/);

    const e429 = byId.get(12).error;
    assert.equal(e429.data.status, 429);
    assert.equal(e429.data.retryAfter, "42");
    assert.match(e429.message, /Retry-After/i);
    assert.match(e429.message, /42/);
  } finally {
    await srv.close();
  }
});
