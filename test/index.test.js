"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { validLogin, resolveToken, formatHttpError } = require("../index.js");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "foldrender-mcp-test-"));
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        handler(req, res, bodyText);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/artifacts/api/mcp`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function spawnBridge(env) {
  const child = spawn(process.execPath, [path.join(__dirname, "..", "index.js")], {
    env: {
      PATH: process.env.PATH,
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const lines = [];
  const waiters = [];
  let buf = "";
  let stderr = "";

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      if (waiters.length > 0) {
        waiters.shift()(JSON.parse(line));
      } else {
        lines.push(JSON.parse(line));
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  return {
    send(msg) {
      child.stdin.write(JSON.stringify(msg) + "\n");
    },
    nextMessage(timeoutMs = 5000) {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for stdout message")), timeoutMs);
        waiters.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    },
    bufferedCount() {
      return lines.length;
    },
    stderr() {
      return stderr;
    },
    close() {
      return new Promise((resolve) => {
        child.once("exit", () => resolve());
        child.stdin.end();
      });
    },
  };
}

test("validLogin enforces GitHub login rules and blocks path traversal", () => {
  assert.equal(validLogin("alice"), true);
  assert.equal(validLogin("alice-123"), true);
  assert.equal(validLogin("a".repeat(39)), true);
  assert.equal(validLogin("a".repeat(40)), false);
  assert.equal(validLogin(""), false);
  assert.equal(validLogin("-alice"), false);
  assert.equal(validLogin("Alice"), false);
  assert.equal(validLogin("../secret"), false);
  assert.equal(validLogin("alice/bob"), false);
  assert.equal(validLogin("alice.slugs"), false);
});

test("resolveToken follows select_account precedence and XDG_CONFIG_HOME override", () => {
  const tmp = makeTempDir();
  try {
    const xdg = path.join(tmp, "xdg");
    const cfg = path.join(xdg, "foldrender");
    writeFile(path.join(cfg, "active"), "bob\n");
    writeFile(path.join(cfg, "accounts", "alice"), "tok-alice\n");
    writeFile(path.join(cfg, "accounts", "bob"), "tok-bob \r\nsecond-line\n");
    writeFile(path.join(cfg, "accounts", "bob.slugs"), "not-a-token\n");
    writeFile(path.join(cfg, "token"), "tok-legacy\n");

    // 1. FOLDRENDER_TOKEN wins over everything
    assert.equal(
      resolveToken({
        XDG_CONFIG_HOME: xdg,
        FOLDRENDER_TOKEN: "tok-env",
        FOLDRENDER_API_TOKEN: "tok-api",
        FOLDRENDER_ACCOUNT: "alice",
      }),
      "tok-env"
    );

    // 2. FOLDRENDER_API_TOKEN wins over CLI files and FOLDRENDER_ACCOUNT
    assert.equal(
      resolveToken({
        XDG_CONFIG_HOME: xdg,
        FOLDRENDER_API_TOKEN: "tok-api",
        FOLDRENDER_ACCOUNT: "alice",
      }),
      "tok-api"
    );

    // 3. FOLDRENDER_ACCOUNT selects that saved account (case-insensitive)
    assert.equal(
      resolveToken({
        XDG_CONFIG_HOME: xdg,
        FOLDRENDER_ACCOUNT: "Alice",
      }),
      "tok-alice"
    );

    // 3b. Invalid or missing FOLDRENDER_ACCOUNT returns empty string (no fallback, no path traversal)
    assert.equal(
      resolveToken({
        XDG_CONFIG_HOME: xdg,
        FOLDRENDER_ACCOUNT: "../token",
      }),
      ""
    );
    assert.equal(
      resolveToken({
        XDG_CONFIG_HOME: xdg,
        FOLDRENDER_ACCOUNT: "missing-user",
      }),
      ""
    );

    // 4. active file selects accounts/<active>
    assert.equal(resolveToken({ XDG_CONFIG_HOME: xdg }), "tok-bob");

    // 5. legacy token is used when active is absent
    fs.unlinkSync(path.join(cfg, "active"));
    assert.equal(resolveToken({ XDG_CONFIG_HOME: xdg }), "tok-legacy");

    // 6. first valid account file is used when both active and legacy token are absent
    fs.unlinkSync(path.join(cfg, "token"));
    writeFile(path.join(cfg, "accounts", "00.slugs"), "skip-dotted\n");
    writeFile(path.join(cfg, "accounts", "-bad"), "skip-invalid\n");
    assert.equal(resolveToken({ XDG_CONFIG_HOME: xdg }), "tok-alice");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("formatHttpError adds actionable auth guidance on 401 and 403 without duplicating", () => {
  const m401 = formatHttpError(401, "unauthorized");
  assert.match(m401, /foldrender login/);
  assert.match(m401, /FOLDRENDER_TOKEN/);

  const m403 = formatHttpError(403, "forbidden");
  assert.match(m403, /foldrender login/);
  assert.match(m403, /FOLDRENDER_TOKEN/);

  const already = formatHttpError(401, "unauthorized — Run `foldrender login` or set FOLDRENDER_TOKEN");
  assert.equal(already.split("FOLDRENDER_TOKEN").length - 1, 1);

  const m500 = formatHttpError(500, "boom");
  assert.doesNotMatch(m500, /foldrender login/);
});

test("bridge uses http:// without TLS errors, re-reads CLI token live, and never leaks tokens", async () => {
  const tmp = makeTempDir();
  const seenAuth = [];
  const server = await startMockServer((req, res, bodyText) => {
    const auth = req.headers.authorization || "";
    seenAuth.push(auth);
    const msg = JSON.parse(bodyText);
    if (auth !== "Bearer tok-live-secret") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
  });

  const bridge = spawnBridge({
    HOME: tmp,
    XDG_CONFIG_HOME: path.join(tmp, "xdg"),
    FOLDRENDER_MCP_URL: server.url,
  });

  try {
    // Request 1: no token yet -> 401 with actionable recovery message
    bridge.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ls", arguments: {} } });
    const r1 = await bridge.nextMessage();
    assert.equal(r1.id, 1);
    assert.equal(r1.error.code, -32603);
    assert.match(r1.error.message, /foldrender login/);
    assert.match(r1.error.message, /FOLDRENDER_TOKEN/);
    assert.equal(seenAuth[0], "");

    // Simulate `foldrender login` while bridge is still running
    const cfg = path.join(tmp, "xdg", "foldrender");
    writeFile(path.join(cfg, "active"), "alice\n");
    writeFile(path.join(cfg, "accounts", "alice"), "tok-live-secret\n");

    // Request 2: succeeds immediately without restarting bridge
    bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ls", arguments: {} } });
    const r2 = await bridge.nextMessage();
    assert.deepEqual(r2, { jsonrpc: "2.0", id: 2, result: { ok: true } });
    assert.equal(seenAuth[1], "Bearer tok-live-secret");
    assert.doesNotMatch(bridge.stderr(), /tok-live-secret/);
  } finally {
    await bridge.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bridge reads ~/.config/foldrender by default when XDG_CONFIG_HOME is unset", async () => {
  const tmp = makeTempDir();
  writeFile(path.join(tmp, ".config", "foldrender", "active"), "carol\n");
  writeFile(path.join(tmp, ".config", "foldrender", "accounts", "carol"), "tok-home-default\n");

  let receivedAuth = null;
  const server = await startMockServer((req, res, bodyText) => {
    receivedAuth = req.headers.authorization || "";
    const msg = JSON.parse(bodyText);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
  });

  const bridge = spawnBridge({
    HOME: tmp,
    FOLDRENDER_MCP_URL: server.url,
  });

  try {
    bridge.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    const reply = await bridge.nextMessage();
    assert.deepEqual(reply, { jsonrpc: "2.0", id: 1, result: { ok: true } });
    assert.equal(receivedAuth, "Bearer tok-home-default");
  } finally {
    await bridge.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bridge returns -32603 on empty or malformed upstream replies and stays silent on 202 notifications", async () => {
  const tmp = makeTempDir();
  let mode = "empty";
  const server = await startMockServer((req, res) => {
    if (mode === "202") {
      res.writeHead(202);
      res.end();
    } else if (mode === "empty") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("");
    } else if (mode === "invalid-json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{not valid json");
    } else if (mode === "null-json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("null");
    } else if (mode === "ok") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 99, result: { pong: true } }));
    }
  });

  const bridge = spawnBridge({
    HOME: tmp,
    XDG_CONFIG_HOME: path.join(tmp, "xdg"),
    FOLDRENDER_MCP_URL: server.url,
  });

  try {
    // Empty 200 body for a request -> -32603 error (not { result: {} })
    mode = "empty";
    bridge.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    const r1 = await bridge.nextMessage();
    assert.equal(r1.id, 1);
    assert.equal(r1.result, undefined);
    assert.equal(r1.error.code, -32603);

    // Invalid JSON 200 body for a request -> -32603 error
    mode = "invalid-json";
    bridge.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    const r2 = await bridge.nextMessage();
    assert.equal(r2.id, 2);
    assert.equal(r2.result, undefined);
    assert.equal(r2.error.code, -32603);

    // JSON null 200 body for a request -> -32603 error
    mode = "null-json";
    bridge.send({ jsonrpc: "2.0", id: 3, method: "ping" });
    const r3 = await bridge.nextMessage();
    assert.equal(r3.id, 3);
    assert.equal(r3.result, undefined);
    assert.equal(r3.error.code, -32603);

    // Notification returning HTTP 202 -> no stdout message
    mode = "202";
    bridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(bridge.bufferedCount(), 0);

    // Follow-up request still works cleanly
    mode = "ok";
    bridge.send({ jsonrpc: "2.0", id: 99, method: "ping" });
    const r99 = await bridge.nextMessage();
    assert.deepEqual(r99, { jsonrpc: "2.0", id: 99, result: { pong: true } });
  } finally {
    await bridge.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
