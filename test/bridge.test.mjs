// End-to-end tests for foldrender-mcp stdio bridge:
// - Token resolution precedence: FOLDRENDER_TOKEN > FOLDRENDER_API_TOKEN >
//   FOLDRENDER_ACCOUNT (accounts/<login>) > active (accounts/<login>) > legacy token
// - Unauthenticated initialize, tools/list, and public read (omits Authorization)
// - Live reload of CLI token on HTTP 401 without restarting the stdio process
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";

let fails = 0;
function check(name, ok, detail = "") {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
}

const VALID_TOKENS = new Set(["tok-env", "tok-api", "tok-pinned", "tok-active", "tok-legacy", "tok-fresh"]);
const seenAuthHeaders = [];

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const auth = req.headers.authorization || null;
    seenAuthHeaders.push(auth);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const token = auth && auth.startsWith("Bearer ") ? auth.slice(7) : null;
    if (token && !VALID_TOKENS.has(token)) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer resource_metadata="https://foldrender.dev/.well-known/oauth-protected-resource"',
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (msg.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }));
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "read" }, { name: "ls" }, { name: "publish" }] } }));
      return;
    }
    if (msg.method === "tools/call" && msg.params?.name === "read" && msg.params?.arguments?.page === "public-page") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "# Public Page" }] } }));
      return;
    }
    if (msg.method === "tools/call" && (msg.params?.name === "ls" || msg.params?.name === "publish")) {
      if (!token) {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": 'Bearer resource_metadata="https://foldrender.dev/.well-known/oauth-protected-resource"',
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `ok:${token}` }] } }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const endpoint = `http://127.0.0.1:${port}/artifacts/api/mcp`;

function startBridge(extraEnv) {
  const env = { ...process.env };
  delete env.FOLDRENDER_TOKEN;
  delete env.FOLDRENDER_API_TOKEN;
  delete env.FOLDRENDER_ACCOUNT;
  delete env.XDG_CONFIG_HOME;
  Object.assign(env, { FOLDRENDER_MCP_URL: endpoint }, extraEnv);
  const child = spawn(process.execPath, [path.resolve("index.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
  const rl = readline.createInterface({ input: child.stdout });
  const queue = [];
  const waiters = [];
  rl.on("line", (line) => {
    const parsed = JSON.parse(line);
    if (waiters.length) waiters.shift()(parsed);
    else queue.push(parsed);
  });
  let id = 0;
  const rpc = (method, params) => {
    const reqId = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }) + "\n");
    return new Promise((resolve) => {
      if (queue.length) resolve(queue.shift());
      else waiters.push(resolve);
    });
  };
  const close = () => new Promise((resolve) => {
    child.on("close", resolve);
    child.stdin.end();
  });
  return { rpc, close };
}

const tmp = mkdtempSync(path.join(tmpdir(), "foldrender-mcp-test-"));
const cfg = path.join(tmp, "foldrender");
const accounts = path.join(cfg, "accounts");
mkdirSync(accounts, { recursive: true });

try {
  // B1: Zero-config (no env vars, no token files): initialize, tools/list, and public read succeed without Authorization
  {
    seenAuthHeaders.length = 0;
    const b = startBridge({ XDG_CONFIG_HOME: tmp });
    const init = await b.rpc("initialize", { protocolVersion: "2025-06-18" });
    const list = await b.rpc("tools/list", {});
    const read = await b.rpc("tools/call", { name: "read", arguments: { page: "public-page" } });
    check("B1a zero-config initialize, tools/list, and public read succeed without a token",
      init.result?.protocolVersion === "2025-06-18" &&
        list.result?.tools?.length === 3 &&
        read.result?.content?.[0]?.text === "# Public Page" &&
        seenAuthHeaders.every((h) => h === null),
      JSON.stringify({ init, read, seenAuthHeaders }));

    // B2: Unauthenticated ls fails with 401; then simulate `foldrender login` while bridge is still running!
    const lsBefore = await b.rpc("tools/call", { name: "ls", arguments: {} });
    check("B2a unauthenticated ls returns HTTP 401 error before login",
      Boolean(lsBefore.error && lsBefore.error.message.includes("401")),
      JSON.stringify(lsBefore));

    // Simulate `foldrender login` writing accounts/alice and active
    writeFileSync(path.join(accounts, "alice"), "tok-fresh\n");
    writeFileSync(path.join(cfg, "active"), "alice\n");

    const lsAfter = await b.rpc("tools/call", { name: "ls", arguments: {} });
    check("B2b after foldrender login while running, next tool call reloads token on 401 and succeeds without restart",
      lsAfter.result?.content?.[0]?.text === "ok:tok-fresh",
      JSON.stringify(lsAfter));
    await b.close();
  }

  // B3: Token resolution precedence
  // Setup all 3 file sources: legacy token, active -> alice, pinned -> bob
  writeFileSync(path.join(cfg, "token"), "tok-legacy\n");
  writeFileSync(path.join(accounts, "alice"), "tok-active\n");
  writeFileSync(path.join(accounts, "bob"), "tok-pinned\n");
  writeFileSync(path.join(cfg, "active"), "alice\n");

  const cases = [
    ["B3a FOLDRENDER_TOKEN wins over everything", { XDG_CONFIG_HOME: tmp, FOLDRENDER_TOKEN: "tok-env", FOLDRENDER_API_TOKEN: "tok-api", FOLDRENDER_ACCOUNT: "bob" }, "ok:tok-env"],
    ["B3b FOLDRENDER_API_TOKEN wins over CLI files", { XDG_CONFIG_HOME: tmp, FOLDRENDER_API_TOKEN: "tok-api", FOLDRENDER_ACCOUNT: "bob" }, "ok:tok-api"],
    ["B3c FOLDRENDER_ACCOUNT wins over active account", { XDG_CONFIG_HOME: tmp, FOLDRENDER_ACCOUNT: "bob" }, "ok:tok-pinned"],
    ["B3d active account wins over legacy token", { XDG_CONFIG_HOME: tmp }, "ok:tok-active"],
  ];
  for (const [name, env, want] of cases) {
    const b = startBridge(env);
    const r = await b.rpc("tools/call", { name: "ls", arguments: {} });
    check(name, r.result?.content?.[0]?.text === want, JSON.stringify(r));
    await b.close();
  }

  // B3e: Legacy token fallback when no active file exists
  rmSync(path.join(cfg, "active"));
  {
    const b = startBridge({ XDG_CONFIG_HOME: tmp });
    const r = await b.rpc("tools/call", { name: "ls", arguments: {} });
    check("B3e legacy $XDG_CONFIG_HOME/foldrender/token used when no active account exists",
      r.result?.content?.[0]?.text === "ok:tok-legacy",
      JSON.stringify(r));
    await b.close();
  }

  // B4: Stale/revoked token triggers reload on 401 when CLI token file is updated
  writeFileSync(path.join(accounts, "alice"), "tok-revoked\n");
  writeFileSync(path.join(cfg, "active"), "alice\n");
  {
    const b = startBridge({ XDG_CONFIG_HOME: tmp });
    // Now user runs foldrender login to replace the revoked token
    writeFileSync(path.join(accounts, "alice"), "tok-fresh\n");
    const r = await b.rpc("tools/call", { name: "publish", arguments: {} });
    check("B4 revoked cached token reloads updated CLI token on 401 and succeeds",
      r.result?.content?.[0]?.text === "ok:tok-fresh",
      JSON.stringify(r));
    await b.close();
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
  server.close();
}

console.log(fails ? `${fails} failed` : "foldrender-mcp bridge tests: all passed");
process.exit(fails ? 1 : 0);
