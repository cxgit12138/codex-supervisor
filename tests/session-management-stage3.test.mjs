import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { legacyBindingFile } from "../lib/session-management.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const codexVersion = "0.171.0-alpha.13.2";

function findCodex() {
  const candidates = [process.env.CODEX_SESSION_E2E_BIN, process.env.CODEX_BIN, "codex"];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const bin = path.join(process.env.LOCALAPPDATA, "OpenAI", "Codex", "bin");
    if (fs.existsSync(bin)) {
      for (const entry of fs.readdirSync(bin, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.push(path.join(bin, entry.name, "codex.exe"));
      }
    }
  }
  return candidates.filter(Boolean).find(bin => {
    const result = spawnSync(bin, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 2500 });
    return result.status === 0 && result.stdout.trim().endsWith(` ${codexVersion}`);
  });
}

function findBrowser() {
  const platformPaths = process.platform === "win32" ? [
    path.join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
    path.join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
  ] : process.platform === "darwin" ? [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ] : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge"];
  return [process.env.CODEX_SESSION_E2E_BROWSER, ...platformPaths].find(file => file && fs.existsSync(file));
}

async function waitFor(description, probe, timeoutMs = 12_000) {
  const stopAt = Date.now() + timeoutMs;
  let lastError;
  do {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) { lastError = error; }
    await delay(60);
  } while (Date.now() < stopAt);
  throw new Error(`Timed out waiting for ${description}`, { cause: lastError });
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function watchProcess(file, args, options) {
  const child = spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...options });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
  const exited = once(child, "exit");
  const ready = Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error(stderr || "Process exited before ready"); })]);
  ready.catch(() => {});
  return { child, exited, ready, diagnostic: () => stderr };
}

async function stopProcess(proc) {
  if (!proc) return;
  if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill();
  await proc.exited;
}

async function startSidecar(env, token, owner = "") {
  const portProbe = http.createServer();
  const port = await listen(portProbe);
  await new Promise(resolve => portProbe.close(resolve));
  const proc = watchProcess(process.execPath, [path.join(repo, "sidecars/codex_panel/main.mjs")], { cwd: repo, env: {
    ...env, ANTIGRAVITY_SIDECAR_WEB_PORT: String(port), ANTIGRAVITY_SIDECAR_UI_TOKEN: token, ANTIGRAVITY_CONVERSATION_ID: owner,
  } });
  try { await proc.ready; }
  catch (error) { await stopProcess(proc); throw error; }
  return { ...proc, url: `http://127.0.0.1:${port}` };
}

async function jsonPost(url, body, headers = {}) {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(26_000) });
  return { status: response.status, data: await response.json() };
}

function modelFixture() {
  let requestCount = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* Drain the real Codex request. */ }
    if (req.method !== "POST" || req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
    requestCount++;
    const usage = { input_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 8 };
    const response = { id: `resp_stage3_${requestCount}`, object: "response", created_at: 1770000000,
      status: "completed", model: "stage3-fixture", output: [], usage };
    const answer = "Isolated Codex completed the turn.";
    const message = { id: `msg_stage3_${requestCount}`, type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: answer, annotations: [] }] };
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress", usage: null } },
      { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: answer },
      { type: "response.output_text.done", item_id: message.id, output_index: 0, content_index: 0, text: answer },
      { type: "response.output_item.done", output_index: 0, item: message },
      { type: "response.completed", response: { ...response, output: [message] } },
    ];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  return { server, observedRequests: () => requestCount };
}

function rpcPeer(executable, cwd, env) {
  const proc = watchProcess(executable, ["app-server", "--listen", "stdio://"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let nextId = 0;
  const pending = new Map();
  const completed = new Set();
  const reader = createInterface({ input: proc.child.stdout });
  reader.on("line", line => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    if (message.method === "turn/completed" && message.params.turn.status === "completed") completed.add(message.params.threadId);
  });
  async function request(method, params) {
    const id = ++nextId;
    try {
      const value = await Promise.race([new Promise(resolve => {
        pending.set(id, resolve);
        proc.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      }), delay(7500, null, { ref: false })]);
      assert.ok(value, `${method}: ${proc.diagnostic()}`);
      assert.equal(value.error, undefined, JSON.stringify(value));
      return value.result;
    } finally { pending.delete(id); }
  }
  return { proc, request, completed: threadId => completed.has(threadId), initialized: () => proc.child.stdin.write('{"method":"initialized"}\n') };
}

function codexEnv(root, codex) {
  const home = path.join(root, "codex");
  return { ...process.env, CODEX_BIN: codex, CODEX_HOME: home, CODEX_SQLITE_HOME: home, CODEX_STATE_DB: "",
    CODEX_BRIDGE_STATE_DIR: path.join(root, "bridge"), AGY_CONFIG_DIR: path.join(root, "agy"), OPENAI_API_KEY: "", CODEX_API_KEY: "" };
}

function configureModel(home, port) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), `model = "stage3-fixture"\nmodel_provider = "fixture"\nweb_search = "disabled"\n
[model_providers.fixture]\nname = "Local model fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`);
}

async function startDesktop(codex, cwd, env) {
  const desktop = rpcPeer(codex, cwd, env);
  try {
    const init = await desktop.request("initialize", { clientInfo: { name: "isolated-desktop", version: "1" }, capabilities: { experimentalApi: true } });
    assert.equal(init.codexHome, env.CODEX_HOME);
    desktop.initialized();
    return desktop;
  } catch (error) { await stopProcess(desktop.proc); throw error; }
}

async function chromiumSession(proc, directory, token) {
  const port = await waitFor("browser debugging endpoint", () => {
    const file = path.join(directory, "DevToolsActivePort");
    return fs.existsSync(file) && Number(fs.readFileSync(file, "utf8").split(/\r?\n/)[0]);
  });
  const target = await waitFor("browser page", async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return list.find(item => item.type === "page");
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, "open");
  const pending = new Map();
  const intercepted = new Map();
  const panelReads = new Set();
  let sequence = 0;
  let bindingGen, suppressPanelReads = false;
  function send(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${method}`)); }, 8000);
      pending.set(id, message => {
        clearTimeout(timer);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  socket.addEventListener("message", async event => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    if (message.method === "Network.requestWillBeSent") {
      const { requestId, request } = message.params;
      if (request.url.endsWith("/api/tool") && request.postData && JSON.parse(request.postData).name === "read_panel") panelReads.add(requestId);
      return;
    }
    if (message.method === "Network.loadingFinished" && panelReads.delete(message.params.requestId)) {
      try {
        const response = await send("Network.getResponseBody", { requestId: message.params.requestId });
        const next = JSON.parse(response.body).result?.home?.bindingGen;
        if (Number.isInteger(next)) bindingGen = next;
      } catch { /* Cancelled or intercepted browser reads may have no body. */ }
      return;
    }
    if (message.method !== "Fetch.requestPaused") return;
    const { requestId, request } = message.params;
    const input = request.postData && JSON.parse(request.postData);
    let response;
    if (input?.name === "check_updates") response = { body: { result: { release: null } } };
    if (input?.name === "read_panel" && suppressPanelReads) response = { body: { result: { unchanged: true } } };
    const interception = intercepted.get(input?.name);
    if (interception) {
      intercepted.delete(input.name);
      interception.seen.resolve(input.args);
      if (interception.hold) await interception.hold.promise;
      response = interception.respond(input.args);
    }
    try {
      if (response) await send("Fetch.fulfillRequest", { requestId, responseCode: response.status || 200,
        responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from(JSON.stringify(response.body)).toString("base64") });
      else await send("Fetch.continueRequest", { requestId });
    } catch (error) { if (proc.child.exitCode === null) socket.close(1000, error.message.slice(0, 110)); }
  });
  await send("Network.enable");
  await send("Network.setExtraHTTPHeaders", { headers: { "X-Sidecar-Token": token } });
  await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/tool", requestStage: "Request" }] });
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
    return result.result.value;
  };
  function intercept(tool, respond, hold = false) {
    const seen = Promise.withResolvers();
    const gate = hold ? Promise.withResolvers() : null;
    intercepted.set(tool, { seen, hold: gate, respond });
    return { seen: seen.promise, release: () => gate?.resolve() };
  }
  return { send, evaluate, close: () => socket.close(), intercept, bindingGeneration: () => bindingGen,
    suppressPanelReads: blocked => { suppressPanelReads = blocked; } };
}

test("native Sidecar preserves the operation ID when an admitted write loses its reply", { timeout: 25_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-stage3-transport-"));
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    const json = (status, payload) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
    if (req.url === "/health") return json(200, { ok: true, capabilities: { sessionManagement: true } });
    assert.equal(req.url, "/manage/shared");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    received.push(body.opId);
    if (body.opId === "truncated-write") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.flushHeaders();
      return res.end('{"outcome":');
    }
    if (body.opId === "malformed-success") return json(200, { opId: body.opId });
    if (body.opId === "gateway-timeout") return json(504, { error: "Unexpected upstream timeout" });
    return json(403, { error: "The actor has no permission" });
  });
  let sidecar;
  try {
    fs.writeFileSync(path.join(root, "daemon.json"), JSON.stringify({ port: await listen(upstream), token: "fixture" }));
    sidecar = await startSidecar({ ...process.env, CODEX_BRIDGE_STATE_DIR: root, AGY_CONFIG_DIR: path.join(root, "agy") }, "transport-test");
    const call = opId => jsonPost(`${sidecar.url}/api/tool`, { name: "rename_session", args: { threadId: "fixture-root", name: "New name", opId } },
      { "X-Sidecar-Token": "transport-test" });
    for (const opId of ["truncated-write", "malformed-success", "gateway-timeout"]) {
      const result = await call(opId);
      assert.equal(result.status, opId === "gateway-timeout" ? 504 : 502);
      assert.equal(result.data.opId, opId);
      assert.equal(result.data.outcome, "unknown");
      assert.equal(result.data.stillBlocking, true);
    }
    const forbidden = await call("auth-rejected");
    assert.equal(forbidden.status, 403);
    assert.notEqual(forbidden.data.outcome, "unknown");
    assert.deepEqual(received, ["truncated-write", "malformed-success", "gateway-timeout", "auth-rejected"]);
  } finally {
    await stopProcess(sidecar);
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    if (path.dirname(path.resolve(root)) === path.resolve(os.tmpdir())) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("real Codex Store upgrades archived history and follows online, offline and crossed Desktop changes", { timeout: 150_000 }, async t => {
  const codex = findCodex();
  if (!codex) {
    if (process.env.CODEX_SESSION_E2E_REQUIRED === "1") assert.fail(`Codex ${codexVersion} executable unavailable`);
    return t.skip(`Codex ${codexVersion} executable unavailable`);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-stage3-upgrade-"));
  const env = codexEnv(root, codex);
  const state = env.CODEX_BRIDGE_STATE_DIR;
  const model = modelFixture();
  const owner = "upgrade-owner";
  const token = "upgrade-sidecar-token";
  const binding = legacyBindingFile(state, owner);
  let bridge, sidecar, desktop, bridgeCall, convToken;
  let bridgeStarts = 0;
  const dbPath = path.join(env.CODEX_HOME, "state_5.sqlite");
  const mgmtPath = path.join(state, "session-mgmt.sqlite");
  const discoveryFile = path.join(state, "daemon.json");

  function sql(file, read) {
    const db = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
    try { return read(db); } finally { db.close(); }
  }
  const row = id => sql(dbPath, db => db.prepare("SELECT history_mode, name, title, archived FROM threads WHERE id=?").get(id));
  function connectBridge() {
    const daemon = JSON.parse(fs.readFileSync(discoveryFile, "utf8"));
    bridgeCall = (route, args, auth = `Bearer ${daemon.token}`) =>
      jsonPost(`http://127.0.0.1:${daemon.port}${route}`, args, { Authorization: auth });
    return daemon;
  }
  async function startBridge() {
    bridgeStarts++;
    bridge = watchProcess(process.execPath, [path.join(repo, "skills/codex-supervisor/scripts/bridge-daemon.mjs")], { cwd: root, env });
    try { await bridge.ready; }
    catch (error) {
      const logFile = path.join(state, "daemon.log");
      const lastLog = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split(/\r?\n/).slice(-15).join("\n") : "";
      throw new Error(`Bridge start ${bridgeStarts} failed (${bridge.child.exitCode})\n${lastLog}`, { cause: error });
    }
    connectBridge();
  }
  async function stopBridge() {
    if (!bridge) {
      if (fs.existsSync(discoveryFile)) {
        connectBridge();
        await bridgeCall("/stop", {});
        await waitFor("detached Bridge shutdown", () => !fs.existsSync(discoveryFile));
      }
    } else if (bridge.child.exitCode === null && bridgeCall) {
      try { await bridgeCall("/stop", {}); } catch { bridge.child.kill(); }
      await bridge.exited;
    } else await stopProcess(bridge);
    bridge = null;
    bridgeCall = null;
  }
  const sidecarResult = (name, args = {}) => jsonPost(`${sidecar.url}/api/tool`, { name, args, conversationId: owner, convToken }, { "X-Sidecar-Token": token });
  async function tool(name, args) {
    const response = await sidecarResult(name, args);
    assert.equal(response.status, 200, `${name} ${JSON.stringify(args)} ${JSON.stringify(response)}`);
    return response.data.result;
  }
  function historyLogs(threadId, tokens, daysAgo) {
    const ts = new Date(Date.now() - daysAgo * 86400_000).toISOString();
    const usage = { totalTokens: tokens, inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
    const entries = [
      { ts, kind: "thread_meta", threadId, action: "start", name: "Stale pre-upgrade label", cwd: root, sourceVerified: true },
      { ts, kind: "token_usage", threadId, turnId: `old-${tokens}`, tokenUsage: { total: usage, last: usage } },
    ];
    fs.writeFileSync(path.join(state, "logs", `${threadId}.jsonl`), entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    fs.writeFileSync(path.join(state, "thread-owners", `${threadId}.json`), JSON.stringify({ ownerConversationId: owner }));
  }
  async function desktopThread(historyMode) {
    const started = await desktop.request("thread/start", { cwd: root, historyMode });
    assert.equal(started.thread.historyMode, historyMode);
    const id = started.thread.id;
    await desktop.request("turn/start", { threadId: id, input: [{ type: "text", text: "Persist the upgrade fixture.", text_elements: [] }] });
    await waitFor("old Desktop rollout", () => desktop.completed(id) && row(id));
    return id;
  }
  const session = (panel, id) => panel.sessions.find(item => item.threadId === id);
  async function assertPlacement(threadId, archived, title) {
    const active = await tool("read_panel", { threadId });
    const history = await tool("read_panel", { archived: true, threadId });
    const visible = archived ? history : active;
    assert.equal(session(visible, threadId)?.name, title);
    assert.equal(session(archived ? active : history, threadId), undefined);
    for (const panel of [active, history]) {
      assert.equal(panel.active?.meta?.name, title, JSON.stringify(panel.active?.meta));
      assert.equal(panel.active?.meta?.archived, archived);
      assert.equal(Boolean(panel.home.recent.find(item => item.threadId === threadId)), !archived && panel.home.currentThreadId !== threadId);
    }
    return visible;
  }
  async function renameInDesktop(threadId, name, column) {
    await desktop.request("thread/name/set", { threadId, name });
    assert.equal(row(threadId)[column], name);
  }
  try {
    configureModel(env.CODEX_HOME, await listen(model.server));
    for (const dir of ["logs", "bindings", "thread-owners"]) fs.mkdirSync(path.join(state, dir), { recursive: true });
    desktop = await startDesktop(codex, root, env);
    const paginated = await desktopThread("paginated");
    const legacy = await desktopThread("legacy");
    assert.equal(model.observedRequests(), 2);
    await stopProcess(desktop.proc);
    desktop = null;
    assert.equal(row(paginated).history_mode, "paginated");
    assert.equal(row(legacy).history_mode, "legacy");
    desktop = await startDesktop(codex, root, env);
    await renameInDesktop(paginated, "Pre-upgrade paginated name", "name");
    await renameInDesktop(legacy, "Pre-upgrade legacy title", "title");
    await desktop.request("thread/archive", { threadId: paginated });
    assert.equal(row(paginated).archived, 1);
    historyLogs(paginated, 13, 120);
    historyLogs(legacy, 7, 20);
    fs.writeFileSync(binding, JSON.stringify(paginated));
    assert.equal(fs.existsSync(mgmtPath), false);

    sidecar = await startSidecar(env, token);
    const html = await (await fetch(`${sidecar.url}/?conversationId=${owner}`, { headers: { "X-Sidecar-Token": token } })).text();
    convToken = html.match(/name="cs-conv-token" content="([^"]+)"/)?.[1];
    assert.ok(convToken);
    const beforeDatabase = await assertPlacement(paginated, true, "Pre-upgrade paginated name");
    assert.equal(beforeDatabase.sessionManagement.bridgeOffline, true);
    assert.equal(beforeDatabase.sessionManagement.canAutoStartBridge, true);
    assert.equal(beforeDatabase.home.currentThreadId, null);
    await assertPlacement(legacy, false, "Pre-upgrade legacy title");
    const beforeDatabaseUsage = await tool("read_usage");
    assert.equal(beforeDatabaseUsage.periods[3].totalTokens, 20);
    const queryAuth = await jsonPost(`${sidecar.url}/api/tool?token=${token}`, { name: "read_panel", args: { archived: true }, conversationId: owner, convToken });
    const readOnly = queryAuth.data.result?.sessionManagement;
    assert.equal(queryAuth.status, 200, JSON.stringify(queryAuth));
    assert.equal(readOnly.owned, false);
    assert.equal(readOnly.history, false);
    assert.equal(readOnly.canAutoStartBridge, false);
    const preview = await startSidecar(env, "", owner);
    try {
      const view = await jsonPost(`${preview.url}/api/tool`, { name: "read_panel", args: { archived: true } });
      assert.equal(view.data.result.sessionManagement.canAutoStartBridge, false);
      const rejected = await jsonPost(`${preview.url}/api/tool`, { name: "unarchive_session", args: { threadId: paginated } },
        { "X-Sidecar-Token": token });
      assert.equal(rejected.status, 403, JSON.stringify(rejected));
    } finally { await stopProcess(preview); }
    assert.equal((await tool("model_catalog")).offline, true);
    assert.equal(fs.existsSync(mgmtPath), false);
    assert.equal(fs.existsSync(discoveryFile), false);

    await startBridge();
    assert.equal((await tool("connect_panel")).threadId, null);
    const firstArchived = await assertPlacement(paginated, true, "Pre-upgrade paginated name");
    assert.equal(firstArchived.home.currentThreadId, null);
    assert.equal(firstArchived.home.bindingGen, 1);
    assert.equal(fs.existsSync(binding), false);
    const initialLocal = sql(mgmtPath, db => ({
      bindings: db.prepare("SELECT status, invalidatedThreadId, projectionDirty FROM bindings_v2").all().map(record => ({ ...record })),
      owners: db.prepare("SELECT count(*) AS n FROM thread_owners_v2").get().n,
      lineage: db.prepare("SELECT threadId FROM verified_lineage WHERE revokedAt IS NULL").all().map(record => record.threadId),
    }));
    assert.deepEqual(initialLocal.bindings, [{ status: "invalidated", invalidatedThreadId: paginated, projectionDirty: 0 }]);
    assert.equal(initialLocal.owners, 0);
    assert.deepEqual(new Set(initialLocal.lineage), new Set([paginated, legacy]));
    await assertPlacement(legacy, false, "Pre-upgrade legacy title");
    const usageBefore = await tool("read_usage");
    assert.deepEqual(usageBefore, beforeDatabaseUsage);
    assert.equal(usageBefore.periods[3].totalTokens, 20);
    assert.ok(Object.values(usageBefore.days).some(day => day.totalTokens === 13));

    await desktop.request("thread/unarchive", { threadId: paginated });
    assert.equal((await assertPlacement(paginated, false, "Pre-upgrade paginated name")).home.currentThreadId, null);
    assert.equal((await tool("archive_session", { threadId: paginated, history: true })).outcome, "synced");
    await assertPlacement(paginated, true, "Pre-upgrade paginated name");
    await desktop.request("thread/unarchive", { threadId: paginated });
    await assertPlacement(paginated, false, "Pre-upgrade paginated name");
    await desktop.request("thread/archive", { threadId: paginated });
    await assertPlacement(paginated, true, "Pre-upgrade paginated name");
    assert.equal((await tool("unarchive_session", { threadId: paginated, history: true })).outcome, "synced");
    await assertPlacement(paginated, false, "Pre-upgrade paginated name");

    for (const [threadId, column] of [[legacy, "title"], [paginated, "name"]]) {
      const renamed = await tool("rename_session", { threadId, name: `Sidecar ${column}`, history: true });
      assert.equal(renamed.outcome, "synced", JSON.stringify(renamed));
      assert.equal(row(threadId)[column], `Sidecar ${column}`);
      const panel = await assertPlacement(threadId, false, `Sidecar ${column}`);
      await renameInDesktop(threadId, `Desktop replaces ${column}`, column);
      assert.equal((await tool("read_panel", { threadId, etag: panel.etag })).unchanged, undefined);
      await assertPlacement(threadId, false, `Desktop replaces ${column}`);
    }

    assert.equal((await bridgeCall("/resume", { threadId: paginated, ownerConversationId: owner, claimOwner: true })).status, 200);
    const beforeOffline = await assertPlacement(paginated, false, "Desktop replaces name");
    assert.equal(beforeOffline.home.currentThreadId, paginated);
    const readTicket = (await bridgeCall("/panel/grant", { ownerConversationId: owner, threadId: paginated })).data.ticket;
    await stopBridge();
    const offlineBound = await assertPlacement(paginated, false, "Desktop replaces name");
    assert.equal(offlineBound.home.current?.threadId, paginated);
    assert.equal(offlineBound.home.bindingGen, beforeOffline.home.bindingGen);
    await desktop.request("thread/archive", { threadId: paginated });
    await renameInDesktop(legacy, "Offline legacy rename", "title");
    const readOfflineArchive = await assertPlacement(paginated, true, "Desktop replaces name");
    assert.equal(readOfflineArchive.sessionManagement.bridgeOffline, true);
    assert.equal(readOfflineArchive.home.currentThreadId, null);
    assert.equal(readOfflineArchive.home.current, null);
    assert.equal((await sidecarResult("save_session", { threadId: paginated, patch: {} })).status, 403);
    assert.deepEqual((await tool("save_session", { threadId: null, patch: {} })).selection, {});
    await assertPlacement(legacy, false, "Offline legacy rename");
    assert.deepEqual(await tool("read_usage"), usageBefore);
    await startBridge();
    const offlineArchive = await assertPlacement(paginated, true, "Desktop replaces name");
    assert.equal(offlineArchive.home.currentThreadId, null);
    assert.ok(offlineArchive.home.bindingGen > beforeOffline.home.bindingGen);
    assert.equal(fs.existsSync(binding), false);
    await assertPlacement(legacy, false, "Offline legacy rename");

    await stopBridge();
    await desktop.request("thread/unarchive", { threadId: paginated });
    await renameInDesktop(paginated, "Offline paginated rename", "name");
    await startBridge();
    const offlineRestore = await assertPlacement(paginated, false, "Offline paginated rename");
    assert.equal(offlineRestore.home.currentThreadId, null);
    assert.equal(offlineRestore.home.bindingGen, offlineArchive.home.bindingGen);

    assert.equal((await bridgeCall("/resume", { threadId: paginated, ownerConversationId: owner })).status, 200);
    await stopBridge();
    await startBridge();
    const rebound = await assertPlacement(paginated, false, "Offline paginated rename");
    assert.equal(rebound.home.currentThreadId, paginated);
    await desktop.request("thread/archive", { threadId: paginated });
    const onlineArchive = await waitFor("online bound archive observation", () => assertPlacement(paginated, true, "Offline paginated rename"));
    assert.equal(onlineArchive.home.currentThreadId, null);
    assert.ok(onlineArchive.home.bindingGen > rebound.home.bindingGen);
    await desktop.request("thread/unarchive", { threadId: paginated });
    assert.equal((await assertPlacement(paginated, false, "Offline paginated rename")).home.currentThreadId, null);
    assert.deepEqual(await tool("read_usage"), usageBefore);

    await stopBridge();
    const useWrite = { threadId: paginated, name: "Renamed by offline Sidecar", history: true };
    for (const [name, args] of [
      ["rename_session", useWrite], ["archive_session", { threadId: paginated }],
      ["unarchive_session", { threadId: paginated }], ["unbind_session", { threadId: paginated, bindingGen: 1 }],
    ]) {
      const withoutHeader = await jsonPost(`${sidecar.url}/api/tool?token=${token}`, { name, args });
      assert.equal(withoutHeader.status, 403, JSON.stringify(withoutHeader));
    }
    assert.equal((await sidecarResult("rename_session", { ...useWrite, ticket: readTicket })).status, 403);
    assert.equal((await sidecarResult("archive_session", { threadId: "../invalid" })).status, 400);
    assert.equal((await sidecarResult("rename_session", { ...useWrite, name: " " })).status, 400);
    assert.equal(fs.existsSync(discoveryFile), false);
    const beforeStarts = sql(mgmtPath, db => db.prepare("SELECT count(*) AS n FROM upstream_connections").get().n);
    const renamedOffline = await Promise.all([
      tool("rename_session", useWrite),
      tool("rename_session", { ...useWrite, threadId: legacy, name: "Renamed offline legacy title" }),
    ]);
    assert.deepEqual(renamedOffline.map(result => result.outcome), ["synced", "synced"]);
    assert.equal(sql(mgmtPath, db => db.prepare("SELECT count(*) AS n FROM upstream_connections").get().n), beforeStarts + 1);
    assert.equal(row(paginated).name, useWrite.name);
    assert.equal(row(legacy).title, "Renamed offline legacy title");
    const renameDaemon = connectBridge().instanceId;
    assert.equal((await bridgeCall("/resume", { threadId: paginated, ownerConversationId: owner })).status, 200);
    const beforeAutoArchive = await assertPlacement(paginated, false, useWrite.name);
    await stopBridge();
    assert.equal((await tool("archive_session", { threadId: paginated })).outcome, "synced");
    const archiveDaemon = connectBridge().instanceId;
    assert.notEqual(archiveDaemon, renameDaemon);
    assert.equal(row(paginated).archived, 1);
    const afterAutoArchive = await assertPlacement(paginated, true, useWrite.name);
    assert.equal(afterAutoArchive.home.currentThreadId, null);
    assert.ok(afterAutoArchive.home.bindingGen > beforeAutoArchive.home.bindingGen);
    assert.equal(fs.existsSync(binding), false);
    await stopBridge();
    assert.equal((await tool("unarchive_session", { threadId: paginated, history: true })).outcome, "synced");
    const restoreDaemon = connectBridge().instanceId;
    assert.notEqual(restoreDaemon, archiveDaemon);
    assert.equal(row(paginated).archived, 0);
    assert.equal((await bridgeCall("/resume", { threadId: paginated, ownerConversationId: owner })).status, 200);
    const beforeAutoUnbind = await assertPlacement(paginated, false, useWrite.name);
    await stopBridge();
    assert.equal((await tool("unbind_session", { threadId: paginated, bindingGen: beforeAutoUnbind.home.bindingGen })).changed, true);
    assert.notEqual(connectBridge().instanceId, restoreDaemon);
    const afterAutoUnbind = await assertPlacement(paginated, false, useWrite.name);
    assert.equal(afterAutoUnbind.home.currentThreadId, null);
    assert.ok(afterAutoUnbind.home.bindingGen > beforeAutoUnbind.home.bindingGen);
    assert.equal(fs.existsSync(binding), false);
    assert.deepEqual(await tool("read_usage"), usageBefore);

    const residue = sql(mgmtPath, db => db.prepare(`SELECT
      (SELECT count(*) FROM local_archives) AS localArchives,
      (SELECT count(*) FROM pending_ops WHERE phase NOT IN ('settled', 'settled_unproven')) AS blockingOps,
      (SELECT count(*) FROM bindings_v2 WHERE projectionDirty=1) AS dirtyBindings,
      (SELECT count(*) FROM local_renames WHERE projectionDirty=1) AS dirtyRenames`).get());
    assert.deepEqual({ ...residue }, { localArchives: 0, blockingOps: 0, dirtyBindings: 0, dirtyRenames: 0 });

    assert.equal((await bridgeCall("/resume", { threadId: paginated, ownerConversationId: owner })).status, 200);
    await stopBridge();
    fs.unlinkSync(path.join(state, "thread-owners", `${paginated}.json`));
    await startBridge();
    const historicalTicket = await bridgeCall("/panel/grant", { threadId: legacy, ownerConversationId: owner });
    assert.equal(historicalTicket.status, 200, JSON.stringify(historicalTicket));
    const historicalScope = await bridgeCall("/panel/scope", {}, `Panel ${historicalTicket.data.ticket}`);
    assert.equal(historicalScope.status, 200, JSON.stringify(historicalScope));
    assert.equal(historicalScope.data.threadId, legacy);
    assert.ok(!historicalScope.data.threadIds.includes(paginated));
    assert.equal(historicalScope.data.currentThreadId, null);
    const historicalPanel = await tool("read_panel", { ticket: historicalTicket.data.ticket, threadId: legacy });
    assert.equal(historicalPanel.activeThreadId, legacy);
    assert.equal(historicalPanel.home.currentThreadId, null);
  } finally {
    await stopProcess(sidecar);
    await stopBridge();
    if (desktop) await stopProcess(desktop.proc);
    model.server.closeAllConnections();
    await new Promise(resolve => model.server.close(resolve));
    if (path.dirname(path.resolve(root)) === path.resolve(os.tmpdir())) fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
  }
});

test("real Codex app-server and Chromium verify the session management lifecycle", { timeout: 110_000 }, async t => {
  const codex = findCodex();
  const browser = findBrowser();
  if (!codex || !browser) {
    const missing = `${!codex ? `Codex ${codexVersion}` : "Chromium/Edge"} executable unavailable`;
    if (process.env.CODEX_SESSION_E2E_REQUIRED === "1") assert.fail(missing);
    t.skip(missing);
    return;
  }
  t.diagnostic(`Codex ${codexVersion}, ${path.basename(browser)}`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-stage3-"));
  const home = path.join(root, "codex");
  const state = path.join(root, "bridge");
  const profile = path.join(root, "browser");
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  const model = modelFixture();
  let bridge, sidecar, browserProc, browserPage, desktop, bridgeCall;
  const owner = "stage3-owner";
  const sidecarToken = "stage3-isolated-host-token";
  try {
    configureModel(home, await listen(model.server));
    const env = codexEnv(root, codex);
    bridge = watchProcess(process.execPath, [path.join(repo, "skills/codex-supervisor/scripts/bridge-daemon.mjs")], { cwd, env });
    await bridge.ready;
    const daemon = JSON.parse(fs.readFileSync(path.join(state, "daemon.json"), "utf8"));
    const bridgeUrl = `http://127.0.0.1:${daemon.port}`;
    bridgeCall = (route, payload, authorization = `Bearer ${daemon.token}`) => jsonPost(bridgeUrl + route, payload, { Authorization: authorization });
    const started = await bridgeCall("/start", { ownerConversationId: owner, cwd, prompt: "Complete the isolated fixture turn." });
    assert.equal(started.status, 200, JSON.stringify(started));
    const { threadId } = started.data;
    const dbPath = path.join(home, "state_5.sqlite");
    function persisted() {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try { return db.prepare("SELECT id, name, title, history_mode, archived FROM threads WHERE id=?").get(threadId); }
      finally { db.close(); }
    }
    await waitFor("real turn completion and usage", () => {
      const log = fs.readFileSync(path.join(state, "logs", `${threadId}.jsonl`), "utf8");
      return persisted() && log.includes('"kind":"token_usage"') && log.includes('"kind":"event:turn_completed"');
    });
    assert.equal(model.observedRequests(), 1);
    const readTicket = (await bridgeCall("/panel/grant", { ownerConversationId: owner, threadId })).data.ticket;
    const beforeBinding = (await bridgeCall("/panel/scope", {}, `Panel ${readTicket}`)).data.bindingGen;
    assert.ok(beforeBinding > 0);

    sidecar = await startSidecar(env, sidecarToken);
    const sidecarUrl = sidecar.url;
    const panelUrl = `${sidecarUrl}/?conversationId=${owner}`;
    const html = await (await fetch(panelUrl, { headers: { "X-Sidecar-Token": sidecarToken } })).text();
    const convToken = html.match(/name="cs-conv-token" content="([^"]+)"/)?.[1];
    assert.ok(convToken);
    async function sidecarTool(name, args = {}) {
      const result = await jsonPost(`${sidecarUrl}/api/tool`, { name, args, conversationId: owner, convToken }, { "X-Sidecar-Token": sidecarToken });
      assert.equal(result.status, 200, JSON.stringify(result));
      return result.data.result;
    }
    const readUsage = () => sidecarTool("read_usage");
    const usageBefore = await readUsage();
    assert.equal(usageBefore.periods[3].totalTokens, 8);
    browserProc = watchProcess(browser, ["--headless=new", "--no-sandbox", "--no-first-run", "--disable-background-networking",
      "--disable-gpu", "--window-size=680,780", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { cwd: root });
    browserPage = await chromiumSession(browserProc, profile, sidecarToken);
    const { send, evaluate } = browserPage;
    const el = id => `document.getElementById(${JSON.stringify(id)})`;
    const click = id => evaluate(`${el(id)}.click()`);
    const dom = (description, predicate) => waitFor(description, () => evaluate(predicate));
    const rootRow = `document.querySelector(${JSON.stringify(`.tree-root-select[data-thread-id="${threadId}"]`)})`;
    const key = async (name, code, modifiers = 0) => {
      const params = { key: name, code: name, modifiers, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...params });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
    };
    await send("Page.navigate", { url: panelUrl });
    await dom("panel binding", `${el("panel")}.dataset.page === "thread"`);
    await click("drawer-toggle-btn");
    await dom("tree root and overlay", `${rootRow} && ${el("session-drawer")}.getAttribute("aria-modal") === "true"`);
    assert.equal(await evaluate(`${el("session-action-bar")}.parentElement === ${el("session-tree")}.parentElement`), true);
    assert.equal(await evaluate(`document.querySelector('[data-row-action="rename"]').tabIndex`), -1);
    assert.equal(await evaluate(`document.querySelector('[data-row-action="archive"]').getAttribute("aria-disabled")`), "false");
    await evaluate(`${rootRow}.focus()`);
    await key("Tab", 9);
    assert.equal(await evaluate("document.activeElement.id"), "tree-rename-action");
    await evaluate(`${rootRow}.focus()`);
    await key("F2", 113);
    await dom("F2 rename dialog and focus", `${el("rename-dialog")}.open && document.activeElement.id === "rename-name"`);
    assert.equal(await evaluate(`${el("rename-dialog")}.parentElement === ${el("update-dialog")}.parentElement`), true);
    assert.equal(await evaluate(`${el("panel-header")}.inert`), true);
    await evaluate(`${el("rename-name")}.value = "invalid\\nline"`);
    await click("rename-submit");
    await dom("invalid input announced inside the dialog", `${el("rename-dialog")}.open && ${el("rename-alert")}.textContent.includes("控制字符")`);
    const pendingRename = browserPage.intercept("rename_session", args => {
      browserPage.intercept("read_panel", () => ({ status: 403, body: { isError: true, error: "Transient reader authorization failure" } }));
      return { body: { result: { opId: args.opId, outcome: "unknown", stillBlocking: true } } };
    });
    await evaluate(`${el("rename-name")}.value = "Needs confirmation"`);
    await click("rename-submit");
    const { opId: pendingId } = await pendingRename.seen;
    await dom("unknown result announced inside the dialog", `${el("rename-dialog")}.open && ${el("rename-alert")}.textContent.includes(${JSON.stringify(pendingId)})`);
    assert.equal(await evaluate(`${el("rename-alert")}.getAttribute("role")`), "alert");
    browserPage.intercept("reconcile_session", () => ({ status: 403, body: { isError: true, error: "Reconcile denied" } }));
    await click("rename-reconcile");
    await dom("reconcile failure preserves the unresolved operation", `${el("rename-alert")}.textContent.includes("核对未完成") && ${el("rename-alert")}.textContent.includes(${JSON.stringify(pendingId)}) && ${el("rename-submit")}.disabled`);
    browserPage.intercept("reconcile_session", () => ({ status: 409, body: { isError: true,
      opId: "different-operation", outcome: "failed", error: "A different operation failed" } }));
    await click("rename-reconcile");
    await dom("a mismatched reply preserves the original operation", `${el("rename-alert")}.textContent.includes("A different operation failed") && ${el("rename-alert")}.textContent.includes(${JSON.stringify(pendingId)}) && ${el("rename-submit")}.disabled`);
    browserPage.intercept("reconcile_session", args => ({ status: 409, body: { isError: true,
      opId: args.opId, outcome: "failed", error: "Original writer rejected without side effects" } }));
    await click("rename-reconcile");
    await dom("confirmed HTTP 409 failure unlocks rename", `${el("rename-alert")}.textContent.includes("Original writer rejected") && !${el("rename-submit")}.disabled && ${el("rename-reconcile")}.hidden`);
    await key("Escape", 27);
    await dom("semantic root focus after closing", `!${el("rename-dialog")}.open && document.activeElement === ${rootRow}`);
    assert.equal(await evaluate(`${el("chat-column")}.inert`), true);

    await key("F2", 113);
    const finalName = 'Stage 3 <真实> "重命名"';
    await evaluate(`${el("rename-name")}.value = ${JSON.stringify(`  ${finalName}  `)}`);
    await click("rename-submit");
    await dom("renamed DOM and toast", `!${el("rename-dialog")}.open && ${rootRow}.textContent.includes(${JSON.stringify(finalName)}) && ${el("panel-toast")}.textContent.includes(${JSON.stringify(finalName)})`);
    await dom("new root node regained focus", `document.activeElement === ${rootRow}`);
    assert.equal(persisted().history_mode, "paginated");
    assert.equal(persisted().name, finalName);
    assert.equal(await evaluate(`document.querySelector('[data-row-action="rename"]').getAttribute("aria-label")`), `重命名 ${finalName}`);
    assert.deepEqual(await readUsage(), usageBefore);

    const unknownArchive = browserPage.intercept("archive_session", args => {
      browserPage.intercept("read_panel", () => ({ status: 403, body: { isError: true, error: "Archive follow-up read unavailable" } }));
      return { body: { result: { opId: args.opId, outcome: "unknown", stillBlocking: true } } };
    });
    await click("tree-archive-action");
    const { opId: archiveId } = await unknownArchive.seen;
    await dom("a failed follow-up read preserves the unknown archive report", `${el("panel-toast")}.textContent.includes(${JSON.stringify(archiveId)})`);

    browserPage.intercept("archive_session", args => ({ body: { result: { opId: args.opId, outcome: "partial",
      observedState: { runtimeUnloaded: true, archived: false } } } }));
    await click("tree-archive-action");
    await dom("partial archive reports unload and unchanged archive state", `${el("panel-toast")}.textContent.includes("已卸载运行态，持久状态仍未归档")`);
    assert.equal(persisted().archived, 0);

    const lateArchive = browserPage.intercept("archive_session", args => ({ body: { result: { opId: args.opId, outcome: "synced",
      observedState: { archived: true, runtimeUnloaded: true } } } }), true);
    await click("tree-archive-action");
    await lateArchive.seen;
    browserPage.suppressPanelReads(true);
    assert.equal((await sidecarTool("unbind_session", { threadId, bindingGen: beforeBinding })).changed, true);
    const rebindBeforeLateReply = await bridgeCall("/resume", { threadId, ownerConversationId: owner });
    assert.equal(rebindBeforeLateReply.status, 200, JSON.stringify(rebindBeforeLateReply));
    const afterRebind = (await bridgeCall("/panel/scope", {}, `Panel ${readTicket}`)).data.bindingGen;
    assert.ok(afterRebind > beforeBinding);
    browserPage.suppressPanelReads(false);
    await waitFor("browser reads the newer binding", () => browserPage.bindingGeneration() === afterRebind);
    lateArchive.release();
    await dom("late archive cannot navigate away from the replacement binding", `${el("panel-toast")}.textContent.includes("已重新绑定") && ${el("panel")}.dataset.page === "thread"`);
    assert.equal(persisted().archived, 0);

    await click("tree-archive-action");
    await dom("archive tombstone returns the panel to Home", `${el("panel")}.dataset.page === "home" && ${el("panel-toast")}.textContent.includes("已归档")`);
    assert.equal(persisted().archived, 1);
    assert.equal(await evaluate(`${el("current-card")}.hidden`), true);
    assert.equal(await evaluate(`${el("recent")}.textContent.includes(${JSON.stringify(finalName)})`), false);
    assert.deepEqual(await readUsage(), usageBefore);
    await click("session-history");
    await dom("archived view accessible from Home", `${rootRow} && ${el("tree-archive-view")}.getAttribute("aria-pressed") === "true" && ${el("session-drawer")}.getAttribute("aria-modal") === "true"`);
    await evaluate(`${rootRow}.focus()`);
    assert.equal(await evaluate(`${el("tree-rename-action")}.getAttribute("aria-disabled")`), "true");
    assert.match(await evaluate(`${el("tree-rename-reason")}.textContent`), /无法重命名/);
    assert.equal(await evaluate(`document.querySelector('[data-row-action="unarchive"]').getAttribute("aria-disabled")`), "false");
    await click("tree-archive-action");
    await dom("restored root and active view", `${rootRow} && ${el("tree-active-view")}.getAttribute("aria-pressed") === "true" && ${el("panel-toast")}.textContent.includes("已取消归档")`);
    assert.equal(persisted().archived, 0);
    assert.deepEqual(await readUsage(), usageBefore);

    desktop = await startDesktop(codex, cwd, env);
    await desktop.request("thread/name/set", { threadId, name: "Desktop wrote the name" });
    await dom("external rename without Bridge notification", `${rootRow}.textContent.includes("Desktop wrote the name")`);
    assert.equal(persisted().name, "Desktop wrote the name");
    await evaluate(`${rootRow}.click()`);
    await dom("selected details reflect the external name", `${el("session-trigger-title")}.textContent === "Desktop wrote the name"`);
    await click("drawer-toggle-btn");
    await desktop.request("thread/archive", { threadId });
    await dom("external archive updates active details and removes the active row", `!${rootRow} && ${el("meta-chips")}.textContent.includes("已归档") && ${el("session-trigger-title")}.textContent === "Desktop wrote the name"`);
    await click("tree-archive-view");
    await dom("the same root now appears in Archived", `${rootRow} && ${el("tree-archive-view")}.getAttribute("aria-pressed") === "true"`);
    await desktop.request("thread/unarchive", { threadId });
    await dom("external restore removes the archived row and clears the detail badge", `!${rootRow} && !${el("meta-chips")}.textContent.includes("已归档")`);
    await click("tree-active-view");
    await dom("the restored root returns to the active tree", `${rootRow} && ${el("tree-active-view")}.getAttribute("aria-pressed") === "true"`);
    await stopProcess(desktop.proc);
    desktop = null;

    const rebound = await bridgeCall("/resume", { threadId, ownerConversationId: owner });
    assert.equal(rebound.status, 200, JSON.stringify(rebound));
    const newBinding = (await bridgeCall("/panel/scope", {}, `Panel ${readTicket}`)).data.bindingGen;
    assert.ok(newBinding > beforeBinding);
    await waitFor("browser observes the binding before the external unbind", () => browserPage.bindingGeneration() === newBinding);
    await send("Emulation.setDeviceMetricsOverride", { width: 900, height: 780, deviceScaleFactor: 1, mobile: false });
    await dom("wide drawer can be pinned", `!${el("drawer-pin-btn")}.classList.contains("hidden")`);
    await click("drawer-pin-btn");
    await evaluate(`${rootRow}.click()`);
    await dom("pinned thread is selected", `${el("panel-shell")}.classList.contains("is-pinned") && ${rootRow}.getAttribute("aria-selected") === "true"`);
    await evaluate(`${rootRow}.focus()`);
    await key("F2", 113);
    await dom("rename overlay on the pinned drawer", `${el("rename-dialog")}.open`);
    assert.equal((await sidecarTool("unbind_session", { threadId, bindingGen: newBinding })).changed, true);
    await dom("external unbind hides the pinned drawer behind the modal", `${el("rename-dialog")}.open && ${el("thread")}.hidden`);
    await key("Escape", 27);
    await dom("closed dialog restores visible Home focus", `document.activeElement.id === "session-history"`);
    assert.equal((await bridgeCall("/resume", { threadId, ownerConversationId: owner })).status, 200);
    await dom("rebound thread is followed", `${el("panel")}.dataset.page === "thread"`);
    await click("back");
    await dom("explicit unbind available for the rebound thread", `!${el("unbind-session")}.hidden`);
    await click("unbind-session");
    await dom("explicit unbind updates Home and announces", `${el("current-card")}.hidden && ${el("panel-toast")}.textContent.includes("已解除")`);
    assert.deepEqual(await readUsage(), usageBefore);
  } finally {
    browserPage?.close();
    if (desktop) await stopProcess(desktop.proc);
    await stopProcess(browserProc);
    await stopProcess(sidecar);
    if (bridge?.child.exitCode === null && bridgeCall) {
      try { await bridgeCall("/stop", {}); } catch { bridge.child.kill(); }
      await bridge.exited;
    } else await stopProcess(bridge);
    model.server.closeAllConnections();
    await new Promise(resolve => model.server.close(resolve));
    if (path.dirname(path.resolve(root)) === path.resolve(os.tmpdir())) fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
  }
});
