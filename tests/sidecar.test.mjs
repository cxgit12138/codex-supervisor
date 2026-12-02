import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-sidecar-test-"));
const stateDir = path.join(temp, "state");
const configDir = path.join(temp, "config");
const codexHome = path.join(temp, "codex");
const scriptsDir = path.join(root, "skills/codex-supervisor/scripts");
const fixturesDir = path.join(root, "tests/fixtures");

fs.mkdirSync(path.join(stateDir, "logs"), { recursive: true });
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(codexHome, { recursive: true });

process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
process.env.AGY_CONFIG_DIR = configDir;
process.env.CODEX_HOME = codexHome;
process.env.CODEX_BIN = process.execPath;

const {
  createApiToolHandler,
  createConvSigner,
  handleSidecarTool,
  renderSidecarHtml,
  resetSidecarStateForTest,
} = await import("../sidecars/codex_panel/main.mjs");
const { resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");
const catalogFile = path.join(stateDir, "model-catalog-cache.json");
const discoveryFile = path.join(stateDir, "daemon.json");

function mockCli(owner, ...args) {
  return JSON.parse(execFileSync(process.execPath, [path.join(scriptsDir, "codex-ctl.mjs"), ...args], {
    env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: owner },
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
  }));
}

function trackCatalogBootstrap(t, options) {
  const execFile = childProcess.execFile;
  const tracked = t.mock.method(childProcess, "execFile", (file, args, launchOptions, callback) =>
    execFile(file, args, { ...launchOptions, ...options }, callback));
  syncBuiltinESMExports();
  t.after(() => {
    tracked.mock.restore();
    syncBuiltinESMExports();
  });
  return tracked.mock;
}

async function waitUntil(predicate, message) {
  const deadline = performance.now() + 15000;
  while (!await predicate()) {
    assert.ok(performance.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function withMockBridge(run) {
  const env = {
    ...process.env,
    CODEX_BRIDGE_STATE_DIR: stateDir,
    AGY_CONFIG_DIR: configDir,
    CODEX_HOME: codexHome,
    CODEX_BIN: process.execPath,
  };
  let child = null;
  let done = null;
  async function start() {
    child = spawn(process.execPath, [path.join(scriptsDir, "bridge-daemon.mjs")], {
      env,
      cwd: fixturesDir,
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    done = once(child, "exit");
    await Promise.race([
      once(child.stdout, "data"),
      done.then(() => { throw new Error("Mock bridge exited before ready"); }),
    ]);
  }
  async function stop() {
    if (child && child.exitCode === null && fs.existsSync(discoveryFile)) {
      mockCli("", "stop");
    } else if (child && child.exitCode === null) {
      child.kill();
    }
    if (done) await done;
    child = null;
    done = null;
  }
  async function restart() {
    await stop();
    await start();
  }
  await start();
  try {
    return await run(mockCli, restart, stop);
  } finally {
    await stop();
  }
}

test.after(() => {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
});

test("sidecar HTML serves local assets without ext-apps or remote shim references", () => {
  const html = renderSidecarHtml();
  assert.match(html, /<link rel="stylesheet" href="\/styles\.css">/);
  assert.match(html, /<script src="\/preload\.js"><\/script>/);
  assert.match(html, /<script src="\/vendor\/markdown-it\.js"><\/script>/);
  assert.match(html, /<script src="\/reply\.js"><\/script>/);
  assert.match(html, /<script src="\/app\.js"><\/script>/);
  assert.match(html, /<script src="\/controls\.js"><\/script>/);
  assert.match(html, /<script src="\/view\.js"><\/script>/);
  assert.match(html, /<script src="\/transport\.js"><\/script>/);
  assert.equal(html.includes("ext-apps"), false);
  assert.equal(html.includes("usercontent.goog"), false);
  assert.equal(fs.existsSync(path.join(root, "sidecars/codex_panel/sidecar.json")), true);
  assert.equal(fs.existsSync(path.join(root, "mcp_config.json")), false);
  assert.equal(fs.existsSync(path.join(root, "mcp")), false);
});

test("API tool handler enforces trusted conversationId, strict args validation, and required fields", async () => {
  resetSidecarStateForTest();
  const scoped = createApiToolHandler({ trustedConversationId: "conv-trusted" });
  const mismatch = await scoped({ name: "connect_panel", args: {}, conversationId: "conv-other" });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.body.isError, true);

  const ok = await scoped({ name: "connect_panel", args: {}, conversationId: "conv-trusted" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.result.ticket, "sidecar:conv-trusted");

  const signer = createConvSigner();
  const tokA = signer.sign("conv-a");
  const shared = createApiToolHandler({ trustedConversationId: "", verifyConvToken: signer.verify });
  // Shared sidecar MUST reject valid-format foreign conversationId without matching convToken
  const forgedOther = await shared({ name: "connect_panel", args: {}, conversationId: "conv-b", convToken: tokA });
  assert.equal(forgedOther.status, 403);
  const noTok = await shared({ name: "connect_panel", args: {}, conversationId: "conv-b" });
  assert.equal(noTok.status, 200, "missing convToken falls back to host-gateway UI token with format validation");
  const validShared = await shared({ name: "connect_panel", args: {}, conversationId: "conv-a", convToken: tokA });
  assert.equal(validShared.status, 200);
  assert.equal(validShared.body.result.ticket, "sidecar:conv-a");
  // Reject non-object args (array, string, null) without coercing to {}
  for (const badArgs of [[], "str", null, 123]) {
    const r = await shared({ name: "connect_panel", args: badArgs, conversationId: "conv-a", convToken: tokA });
    assert.equal(r.status, 400);
    assert.equal(r.body.isError, true);
  }
  // Reject invalid conversationId format
  const badConv = await shared({ name: "connect_panel", args: {}, conversationId: "../bad/id", convToken: tokA });
  assert.equal(badConv.status, 400);
  // Reject missing required patch / threadId on save endpoints
  const noPatch = await shared({ name: "save_settings", args: {}, conversationId: "conv-a", convToken: tokA });
  assert.equal(noPatch.status, 400);
  const noSessionArgs = await shared({ name: "save_session", args: { patch: {} }, conversationId: "conv-a", convToken: tokA });
  assert.equal(noSessionArgs.status, 400);
  // renderSidecarHtml embeds cs-conv-token meta when provided
  assert.match(renderSidecarHtml({ convToken: tokA }), /<meta name="cs-conv-token" content="/);
});

test("offline Home, history, usage and settings work with a cached catalog without starting Bridge", async () => {
  resetSidecarStateForTest();
  resetCachesForTest();
  const logsDir = path.join(stateDir, "logs");
  const todayIso = new Date().toISOString();

  fs.writeFileSync(
    path.join(logsDir, "legacy-offline-1.jsonl"),
    [
      JSON.stringify({ kind: "thread_meta", action: "start", threadId: "legacy-offline-1", name: "Offline Legacy", cwd: root, model: "gpt-5.4", effort: "high" }),
      JSON.stringify({ kind: "supervisor_prompt", turnId: "t1", ts: todayIso, prompt: "Inspect repo" }),
      JSON.stringify({ kind: "agentMessage_full", turnId: "t1", itemId: "m1", ts: todayIso, phase: "final_answer", text: "All good" }),
      JSON.stringify({ kind: "token_usage", turnId: "t1", ts: todayIso, tokenUsage: { total: { totalTokens: 250, inputTokens: 200, cachedInputTokens: 100, outputTokens: 50 }, last: { totalTokens: 250, inputTokens: 200, cachedInputTokens: 100, outputTokens: 50 } } }),
    ].join("\n") + "\n"
  );
  fs.writeFileSync(
    path.join(logsDir, "excluded-offline-1.jsonl"),
    JSON.stringify({ kind: "thread_meta", action: "start", threadId: "excluded-offline-1", name: "Excluded", cwd: root }) + "\n"
  );
  fs.writeFileSync(
    path.join(stateDir, "excluded-threads.json"),
    JSON.stringify({ "excluded-offline-1": { kind: "ignored", ts: todayIso } })
  );

  const t0 = performance.now();
  const conn = await handleSidecarTool({ name: "connect_panel", args: {}, conversationId: "conv-offline" });
  const panel = await handleSidecarTool({ name: "read_panel", args: { ticket: conn.ticket, threadId: null }, conversationId: "conv-offline" });
  const elapsedMs = performance.now() - t0;

  assert.equal(conn.offline, true);
  assert.equal(conn.ticket, "sidecar:conv-offline");
  assert.ok(elapsedMs < 1500, `cold offline open took too long: ${Math.round(elapsedMs)}ms`);
  assert.equal(panel.activeThreadId, null);
  assert.ok(panel.sessions.some(s => s.threadId === "legacy-offline-1"));
  assert.equal(panel.sessions.some(s => s.threadId === "excluded-offline-1"), false);

  // Seed cache and verify offline validation & usage
  fs.writeFileSync(
    catalogFile,
    JSON.stringify({
      configuredModel: "gpt-5.4",
      configuredEffort: "medium",
      models: [{ id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true, supportedReasoningEfforts: ["low", "medium", "high"] }],
    })
  );
  const cachedCatalog = await handleSidecarTool({ name: "model_catalog", args: { ticket: conn.ticket }, conversationId: "conv-offline" });
  assert.equal(cachedCatalog.fromCache, true);
  assert.equal(cachedCatalog.models[0].id, "gpt-5.4");
  assert.equal(fs.existsSync(discoveryFile), false);

  const usage = await handleSidecarTool({ name: "read_usage", args: { ticket: conn.ticket }, conversationId: "conv-offline" });
  const totalTokens = Object.values(usage.days || {}).reduce((acc, d) => acc + (d.totalTokens || 0), 0);
  assert.equal(totalTokens, 250);

  await assert.rejects(
    () => handleSidecarTool({ name: "save_settings", args: { ticket: conn.ticket, patch: { model: "gpt-5.4", effort: "xhigh" } }, conversationId: "conv-offline" }),
    /不支持思考强度/
  );
  const saved = await handleSidecarTool({ name: "save_settings", args: { ticket: conn.ticket, patch: { model: "gpt-5.4", effort: "high" } }, conversationId: "conv-offline" });
  assert.equal(saved.model, "gpt-5.4");
  assert.equal(saved.effort, "high");

  const sessSaved = await handleSidecarTool({ name: "save_session", args: { ticket: conn.ticket, threadId: null, patch: { effort: "low" } }, conversationId: "conv-offline" });
  assert.equal(sessSaved.selection.effort, "low");
  await assert.rejects(
    () => handleSidecarTool({ name: "save_session", args: { ticket: conn.ticket, threadId: "wrong-thread", patch: { effort: "low" } }, conversationId: "conv-offline" }),
    /当前会话已切换/
  );

  // Live Bridge 403 rejection followed by daemon exit OR ambiguous write timeout must NEVER fall back to offline write
  const origFetch = globalThis.fetch;
  const daemonFile = path.join(stateDir, "daemon.json");
  fs.writeFileSync(daemonFile, JSON.stringify({ port: 43211, token: "tok", instanceId: "inst-403" }));
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/panel/grant")) return { ok: true, status: 200, json: async () => ({ ticket: "mock-live-ticket" }) };
    if (String(url).endsWith("/panel/session-settings")) {
      fs.rmSync(daemonFile, { force: true });
      return { ok: false, status: 403, json: async () => ({ error: "当前会话已切换，请刷新后重试。" }) };
    }
    throw new Error("unexpected " + url);
  };
  try {
    await assert.rejects(
      () => handleSidecarTool({ name: "save_session", args: { ticket: conn.ticket, threadId: null, patch: { effort: "high" } }, conversationId: "conv-offline" }),
      /当前会话已切换/
    );
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(daemonFile, { force: true });
    resetSidecarStateForTest();
  }

  // Ambiguous mid-flight timeout (non-ECONNREFUSED) on write must NOT fall back to offline write
  fs.writeFileSync(daemonFile, JSON.stringify({ port: 43212, token: "tok", instanceId: "inst-to" }));
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/panel/grant")) return { ok: true, status: 200, json: async () => ({ ticket: "mock-live-ticket" }) };
    if (String(url).endsWith("/panel/session-settings")) {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }
    throw new Error("unexpected " + url);
  };
  try {
    await assert.rejects(
      () => handleSidecarTool({ name: "save_session", args: { ticket: conn.ticket, threadId: null, patch: { effort: "high" } }, conversationId: "conv-offline" }),
      /响应超时/
    );
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(daemonFile, { force: true });
    resetSidecarStateForTest();
  }
});

test("empty-cache catalog returns loading immediately and concurrent reads bootstrap one mock Bridge", async t => {
  resetSidecarStateForTest();
  fs.rmSync(catalogFile, { force: true });
  const rpcLog = path.join(temp, "catalog-rpc.jsonl");
  const launches = trackCatalogBootstrap(t, {
    cwd: fixturesDir,
    env: { ...process.env, CODEX_BIN: process.execPath, MOCK_PANEL_RPC_LOG: rpcLog },
  });
  const request = (owner = "conv-cold") => handleSidecarTool({
    name: "model_catalog", args: { ticket: `sidecar:${owner}` }, conversationId: owner,
  });
  try {
    const t0 = performance.now();
    const results = await Promise.all([request(), request(), request("conv-cold-other")]);
    const elapsedMs = performance.now() - t0;
    for (const catalog of results) {
      assert.equal(catalog.loading, true);
      assert.equal(catalog.offline, true);
      assert.deepEqual(catalog.models, []);
    }
    assert.ok(elapsedMs < 1500, `empty catalog took too long: ${Math.round(elapsedMs)}ms`);
    assert.equal(launches.callCount(), 0, "cold responses must precede the background launch");
    assert.equal(fs.existsSync(discoveryFile), false);

    await waitUntil(() => launches.callCount() > 0, "Sidecar did not start the bootstrap process");
    await Promise.all([request(), request("conv-cold-other")]);
    await waitUntil(() => fs.existsSync(catalogFile), "background bootstrap did not write the model cache");
    assert.equal(launches.callCount(), 1);
    const cached = JSON.parse(fs.readFileSync(catalogFile, "utf8"));
    assert.equal(cached.models[0].id, "mock-model");
    assert.deepEqual(cached.models[0].supportedReasoningEfforts, ["low", "medium", "high"]);
    assert.equal(cached.configuredEffort, "medium");
    const rpcMethods = fs.readFileSync(rpcLog, "utf8").trim().split("\n").map(line => JSON.parse(line).method);
    assert.equal(rpcMethods.filter(method => method === "initialize").length, 1);

    const panel = await handleSidecarTool({ name: "read_panel", args: { threadId: null }, conversationId: "conv-cold" });
    assert.equal(panel.daemonOnline, true);
    const catalog = await request();
    assert.equal(catalog.fromCache, false);
    assert.deepEqual(catalog.models, cached.models);
  } finally {
    await new Promise(setImmediate);
    const child = launches.calls[0]?.result;
    if (child && child.exitCode === null && child.signalCode === null) await once(child, "close");
    if (fs.existsSync(discoveryFile)) {
      mockCli("", "stop");
      await waitUntil(() => !fs.existsSync(path.join(stateDir, "daemon.lock")), "mock Bridge did not stop");
    }
  }
});

test("catalog bootstrap throttles failed spawns and allows a retry after the cooldown", async t => {
  resetSidecarStateForTest();
  fs.rmSync(catalogFile, { force: true });
  const launches = trackCatalogBootstrap(t, { cwd: path.join(temp, "missing-cwd") });
  const warn = t.mock.method(console, "warn", () => {}).mock;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const request = () => handleSidecarTool({ name: "model_catalog", args: {}, conversationId: "conv-retry" });

  assert.equal((await request()).loading, true);
  await waitUntil(async () => !(await request()).loading, "failed spawn did not end loading");
  const results = await Promise.all([request(), request(), request()]);
  assert.ok(results.every(catalog => catalog.offline && !catalog.loading));
  assert.equal(launches.callCount(), 1);
  assert.equal(warn.callCount(), 1);
  assert.equal(fs.existsSync(catalogFile), false);
  assert.equal(fs.existsSync(discoveryFile), false);

  now += 30_000;
  assert.equal((await request()).loading, true);
  await waitUntil(async () => !(await request()).loading, "retried spawn did not end loading");
  assert.equal(launches.callCount(), 2);
  assert.equal(warn.callCount(), 2);
});

test("sidecar seamlessly upgrades across mock Bridge start, restart (reusing same handle), and stop", async () => {
  resetSidecarStateForTest();
  resetCachesForTest();
  // Prepare standalone historical log for this test
  fs.writeFileSync(
    path.join(stateDir, "logs", "self-contained-hist.jsonl"),
    JSON.stringify({ kind: "thread_meta", action: "start", threadId: "self-contained-hist", name: "Self Contained", cwd: root }) + "\n"
  );

  await withMockBridge(async (cli, restart, stop) => {
    const started = cli("conv-live", "start", "--cwd", root, "--name", "Live Sidecar Root", "--prompt", "hello live");
    assert.ok(started.threadId);

    const conn = await handleSidecarTool({ name: "connect_panel", args: {}, conversationId: "conv-live" });
    assert.equal(conn.offline, undefined);
    assert.equal(conn.ticket, "sidecar:conv-live");
    assert.equal(conn.threadId, started.threadId);

    const liveState = await handleSidecarTool({
      name: "read_panel",
      args: { ticket: conn.ticket, threadId: started.threadId },
      conversationId: "conv-live",
    });
    assert.equal(liveState.daemonOnline, true);
    assert.equal(liveState.activeThreadId, started.threadId);
    assert.equal(liveState.home.currentThreadId, started.threadId);
    assert.ok(liveState.sessions.some(s => s.threadId === "self-contained-hist"));

    // Conversation B sees global history read-only while keeping its own binding isolated
    const convBState = await handleSidecarTool({
      name: "read_panel",
      args: { ticket: "sidecar:conv-other", threadId: null },
      conversationId: "conv-other",
    });
    assert.equal(convBState.home.currentThreadId, null);
    assert.ok(convBState.sessions.some(s => s.threadId === started.threadId));

    // Live model_catalog updates cache with fromCache: false
    const liveCatalog = await handleSidecarTool({ name: "model_catalog", args: { ticket: conn.ticket }, conversationId: "conv-live" });
    assert.equal(liveCatalog.fromCache, false);
    assert.ok(liveCatalog.models.length > 0);

    // Restart Bridge (new port + new auth token + new ticket signing key) -> REUSE the SAME `conn.ticket`!
    await restart();
    const afterRestart = await handleSidecarTool({
      name: "read_panel",
      args: { ticket: conn.ticket, threadId: started.threadId },
      conversationId: "conv-live",
    });
    assert.equal(afterRestart.daemonOnline, true, "managed sidecar handle must auto-renew across Bridge restart");
    assert.equal(afterRestart.activeThreadId, started.threadId);

    // Stop Bridge -> graceful fallback to offline disk mode using the same handle
    await stop();
    const afterStop = await handleSidecarTool({
      name: "read_panel",
      args: { ticket: conn.ticket, threadId: started.threadId },
      conversationId: "conv-live",
    });
    assert.equal(afterStop.daemonOnline, false);
    assert.equal(afterStop.activeThreadId, started.threadId);
  });
});

test("model controls show loading, enable cached choices and apply a forced refresh queued during loading", async () => {
  const els = new Map();
  const ctx = vm.createContext({
    document: {
      getElementById(id) {
        if (!els.has(id)) els.set(id, {
          dataset: {},
          replaceChildren(...options) { this.options = options; },
        });
        return els.get(id);
      },
    },
    Option: class {
      constructor(text, value) { Object.assign(this, { text, value }); }
    },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/controls.js"), "utf8"), ctx);
  let requests = 0;
  let receiveCatalog;
  const controls = ctx.panelControls(() => {
    requests++;
    return new Promise(resolve => { receiveCatalog = resolve; });
  });
  controls.update({ defaults: { model: "", effort: "" }, selection: {}, recent: [] });

  const loading = controls.loadModels();
  const selects = ["session-model", "session-effort", "model-select", "effort-select"].map(id => els.get(id));
  assert.ok(selects.every(select => select.disabled && select.options[0].text === "正在加载模型列表…"));
  receiveCatalog({ models: [], fromCache: true, offline: true, loading: true });
  await loading;
  assert.equal(controls.needsOfflineRefresh(), true);
  assert.ok(selects.every(select => select.disabled && select.options[0].text === "正在加载模型列表…"));

  const pending = controls.loadModels(true);
  await controls.loadModels(true);
  assert.equal(requests, 2);
  const definition = { id: "cached-model", displayName: "Cached", supportedReasoningEfforts: ["medium"], isDefault: true };
  receiveCatalog({ models: [definition], fromCache: true });
  await pending;
  assert.equal(requests, 3);
  assert.equal(controls.needsOfflineRefresh(), false);
  assert.equal(controls.needsOnlineRefresh(), true);
  assert.ok(selects.every(select => !select.disabled));
  assert.equal(els.get("session-model").options[1].value, "cached-model");
  assert.equal(els.get("effort-select").options[1].value, "medium");

  receiveCatalog({ models: [{ ...definition, id: "live-model", supportedReasoningEfforts: ["high"] }], fromCache: false });
  await new Promise(setImmediate);
  assert.equal(controls.needsOnlineRefresh(), false);
  assert.equal(els.get("model-select").options[1].value, "live-model");
  assert.equal(els.get("session-effort").options[1].value, "high");
});

// Drive the view and renderer together with controllable layout, frames, and panel responses.
async function bubblePanel({ reducedMotion = true } = {}) {
  const elements = new Map(), frames = new Map();
  let onResize, selectThread, frameId = 0, nextRead;
  const layout = { width: 400, height: 300, bodyHeight: 600, contentHeight: 1800, hasLayout: true };
  class Element {
    constructor(classes = "", text = "") {
      const names = new Set(classes.split(/\s+/));
      this.classList = {
        contains: name => names.has(name), add: name => names.add(name), remove: name => names.delete(name),
        toggle: (name, on) => on ? names.add(name) : names.delete(name),
      };
      this.textContent = text;
      this.children = [];
      this.dataset = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.scrollTop = 0;
      this.style = {};
    }
    matches(selector) {
      if (selector === '.bubble[data-collapsible="1"]') return this.dataset.collapsible === "1";
      return selector.startsWith(".") && this.classList.contains(selector.slice(1));
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector); }
    append(...children) {
      this.children.push(...children);
      for (const child of children) child.parent = this;
    }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    removeEventListener(type, fn) { if (this.listeners.get(type) === fn) this.listeners.delete(type); }
    emit(type, target = this, fields = {}) { return this.listeners.get(type)?.({ target, ...fields }); }
    setAttribute(name, value) { this.attributes.set(name, value); }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    focus() { document.activeElement = this; }
    get clientWidth() { return layout.hasLayout ? layout.width : 0; }
    get clientHeight() { return layout.hasLayout ? layout.height : 0; }
    get scrollHeight() {
      if (document.hidden || get("thread").hidden || !layout.width) return 0;
      return this.classList.contains("bubble-body") ? layout.bodyHeight : layout.contentHeight;
    }
    getBoundingClientRect() { return { top: 0, bottom: this.clientHeight, height: this.scrollHeight }; }
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }
  const document = Object.assign(new Element(), {
    getElementById: get, documentElement: { getClientRects: () => layout.hasLayout ? [{}] : [] },
  });
  const ctx = vm.createContext({
    document, HTMLElement: Element, window: { addEventListener() {}, matchMedia: () => ({ matches: reducedMotion }) },
    AbortController, performance, clearTimeout() {}, setTimeout: () => 1,
    requestAnimationFrame(fn) { frames.set(++frameId, fn); return frameId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    ResizeObserver: class {
      constructor(fn) { onResize = fn; }
      observe(el) { assert.equal(el, get("chat-scroll")); }
    },
    replyElement: (_tag, classes, text) => new Element(classes, text),
    renderReply: text => new Element("", text),
    renderUsage() {},
    panelControls(_invoke, select) {
      selectThread = select;
      return { update() {}, reset() {}, loadModels() {} };
    },
  });
  for (const file of ["app.js", "view.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel", file), "utf8"), ctx);
  }
  function messages(...ids) {
    return {
      activeThreadId: "t", sessions: [], home: { currentThreadId: "t" }, etag: "e",
      active: {
        meta: { threadId: "t" }, contentVersion: ids.join(","),
        messages: ids.map(id => ({ id, side: "codex", text: id })),
      },
    };
  }
  nextRead = messages("first");
  const panel = ctx.startPanel(async name => {
    if (name === "connect_panel") return { ticket: "ticket", threadId: "t" };
    if (name !== "read_panel") return {};
    const result = nextRead;
    nextRead = { unchanged: true };
    return result;
  });
  panel.reset();
  await new Promise(setImmediate);
  function flushFrames() {
    for (const [id, fn] of [...frames]) {
      if (frames.delete(id)) fn(performance.now());
    }
  }
  flushFrames();
  const list = get("chat-list");
  return {
    get, list, document, layout, flushFrames, frames,
    resize(width, height) {
      Object.assign(layout, { width, height });
      onResize([{ contentRect: { width, height } }]);
    },
    poll(result) {
      nextRead = result;
      return get("refresh-btn").emit("click");
    },
    reset(result) {
      nextRead = result;
      panel.reset();
    },
    messages,
    showThread: () => selectThread("t"),
    button: index => list.children[index].querySelector(".bubble-expand-btn"),
    wrap: index => list.children[index].querySelector(".bubble-body-wrap"),
  };
}

function assertBubble(panel, index, expanded) {
  assert.equal(panel.wrap(index).classList.contains("is-collapsed"), !expanded);
  const button = panel.button(index);
  assert.equal(button.classList.contains("hidden"), false);
  assert.equal(button.attributes.get("aria-expanded"), String(expanded));
  assert.equal(button.querySelector(".expand-label").textContent, expanded ? "收起" : "显示更多");
}

test("bubble collapse survives a zero-size append and a resize back to identical dimensions", async () => {
  const p = await bubblePanel();
  p.resize(400, 300);
  p.flushFrames();
  p.list.emit("click", p.button(0));
  assertBubble(p, 0, true);
  const scroller = p.get("chat-scroll");
  scroller.scrollTop = 120;
  scroller.emit("scroll");
  p.resize(0, 0);
  scroller.emit("scroll");
  await p.poll(p.messages("first", "second"));
  assertBubble(p, 0, true);
  assert.equal(p.button(1).classList.contains("hidden"), true);
  p.resize(400, 300);
  p.flushFrames();
  assertBubble(p, 0, true);
  assertBubble(p, 1, false);
  assert.equal(scroller.scrollTop, 120);

  // A height-only notification before the queued frame must retain the width change.
  p.button(1).focus();
  p.layout.bodyHeight = 80;
  p.resize(800, 300);
  p.resize(800, 310);
  p.flushFrames();
  assert.equal(p.button(1).classList.contains("hidden"), true);
  assert.equal(p.document.activeElement.dataset.bubbleId, "second");
});

test("bubble collapse remeasures on visibilitychange before an unchanged poll completes", async () => {
  const p = await bubblePanel();
  let resolveRead;
  const pending = p.poll(new Promise(resolve => { resolveRead = resolve; }));
  p.document.hidden = true;
  resolveRead(p.messages("replacement"));
  await pending;
  assert.equal(p.button(0).classList.contains("hidden"), true);
  p.document.hidden = false;
  p.layout.contentHeight += 600;
  const refresh = p.document.emit("visibilitychange");
  assertBubble(p, 0, false);
  assert.equal(p.get("chat-scroll").scrollTop, p.layout.contentHeight);
  await refresh;
  assertBubble(p, 0, false);
});

test("bubble collapse can use a mocked body height without a scrollable viewport", async () => {
  const p = await bubblePanel();
  p.layout.hasLayout = false;
  p.layout.contentHeight = 0;
  const scroller = p.get("chat-scroll");
  const before = scroller.scrollTop;
  await p.poll(p.messages("first", "second"));
  p.flushFrames();
  assertBubble(p, 1, false);
  assert.equal(scroller.scrollTop, before);
});

test("bubble collapse defers all scrolling when the host hides the entire iframe", async () => {
  const p = await bubblePanel({ reducedMotion: false });
  const scroller = p.get("chat-scroll");
  const writes = [];
  let top = 500;
  Object.defineProperty(scroller, "scrollTop", {
    get: () => top,
    set(value) { top = value; writes.push(value); },
  });
  // Leave a collapse transition and a smooth scroll in flight as the iframe loses its box.
  const wrap = p.wrap(0);
  wrap.parent.isConnected = true;
  p.list.emit("click", p.button(0));
  p.list.emit("click", p.button(0));
  p.get("scroll-bottom-btn").emit("click");
  p.layout.hasLayout = false;
  p.layout.width = 0;
  p.document.hidden = false;
  wrap.parent.getBoundingClientRect = () => assert.fail("hidden collapse must not try to anchor the bubble");
  wrap.emit("transitionend", wrap, { propertyName: "max-height" });
  assert.equal(wrap.classList.contains("is-animating"), false);
  await p.poll(p.messages("first", "second"));
  assert.equal(p.frames.size, 1, "hidden render must not enqueue a scroll alongside the in-flight frame");
  p.flushFrames();
  await p.poll({ unchanged: true });
  assert.deepEqual(writes, []);
  assert.equal(p.frames.size, 0);
  assertBubble(p, 0, false);
  assert.equal(p.button(1).classList.contains("hidden"), true);

  p.layout.hasLayout = true;
  p.resize(400, 300);
  p.flushFrames();
  assertBubble(p, 1, false);
  assert.equal(top, p.layout.contentHeight);
});

test("bubble collapse reset cancels the old resize frame before rendering the next conversation", async () => {
  const p = await bubblePanel();
  p.list.emit("click", p.button(0));
  const scroller = p.get("chat-scroll");
  scroller.scrollTop = 120;
  scroller.emit("scroll");
  p.resize(450, 300);
  assert.equal(p.frames.size, 1);
  p.reset(p.messages("first"));
  assert.equal(p.frames.size, 0);
  await new Promise(setImmediate);
  p.flushFrames();
  assertBubble(p, 0, false);
  assert.equal(scroller.scrollTop, p.layout.contentHeight);
});

test("bubble collapse preserves a focused toggle if the host hides before the resize frame", async () => {
  const p = await bubblePanel();
  const button = p.button(0);
  button.focus();
  p.resize(450, 300);
  // The host hides the panel before the frame, without delivering another observer entry yet.
  p.layout.width = 0;
  p.flushFrames();
  assertBubble(p, 0, false);
  assert.equal(p.document.activeElement, button);

  await p.poll(p.messages("first", "second"));
  p.layout.width = 450;
  await p.poll({ unchanged: true });
  assertBubble(p, 1, false);
});

test("bubble collapse remeasures on thread page entry with unchanged content and no resize", async () => {
  for (const nav of ["back", "prefs-nav", "usage-nav"]) {
    const p = await bubblePanel();
    p.get(nav).onclick();
    const original = p.wrap(0);
    await p.poll(p.messages("first", "second"));
    assert.equal(p.button(1).classList.contains("hidden"), true);
    p.showThread();
    assertBubble(p, 1, false);
    await new Promise(setImmediate);
    assert.equal(p.wrap(0), original);
    assertBubble(p, 0, false);
  }
});

test("view.js polls the loading catalog offline, refreshes when Bridge comes online, follows bindings and reconnects", async () => {
  const els = new Map();
  const doc = {
    hidden: false,
    addEventListener() {},
    getElementById(id) {
      if (!els.has(id)) els.set(id, { textContent: "", hidden: false, disabled: false, replaceChildren() {} });
      return els.get(id);
    },
  };
  const readCalls = [];
  const loadModelArgs = [];
  const scheduled = [];
  const renderedThreads = [];
  let phase = 0;

  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {} },
    AbortController,
    setTimeout(fn, ms) { scheduled.push({ fn, ms }); return scheduled.length; },
    clearTimeout() {},
    chatRenderer: () => (state) => { if (state?.activeThreadId !== undefined) renderedThreads.push(state.activeThreadId); },
    panelControls: () => ({
      update() {},
      loadModels(force) { loadModelArgs.push(Boolean(force)); },
      needsOfflineRefresh() { return true; },
      reset() {},
      draft() {},
    }),
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/view.js"), "utf8"), ctx);

  const panel = ctx.startPanel(async (name, args) => {
    if (name === "connect_panel") return { ticket: "sidecar:a", threadId: "th-1" };
    if (name === "read_panel") {
      readCalls.push(args);
      phase += 1;
      if (phase === 1) {
        return {
          daemonOnline: false, activeThreadId: "th-1", pageToken: "snap-p1", nextOffset: 40, etag: "e1",
          sessions: [{ threadId: "th-1" }],
          home: { currentThreadId: "th-1", defaults: {}, selection: {}, recent: [] },
        };
      }
      if (phase === 2) {
        return { unchanged: true, etag: "e1" };
      }
      if (phase === 3) {
        // Daemon comes online, old th-1 becomes invisible (activeThreadId:null), AND new th-2 is bound!
        // Auto-follow MUST jump straight to th-2 instead of dropping back to Home!
        return {
          daemonOnline: true, activeThreadId: null, pageToken: "snap-p1-v2", nextOffset: 40, etag: "e2",
          sessions: [{ threadId: "th-2" }],
          home: { currentThreadId: "th-2", defaults: {}, selection: {}, recent: [] },
        };
      }
      if (phase === 4) {
        return {
          daemonOnline: true, activeThreadId: "th-2", pageToken: "snap-p1-v2", nextOffset: 40, etag: "e3",
          sessions: [{ threadId: "th-2" }],
          home: { currentThreadId: "th-2", defaults: {}, selection: {}, recent: [] },
        };
      }
      if (phase === 5) {
        // Unchanged poll after snapshot TTL carries fresh pageToken -> clicking next page uses refreshed token!
        return { unchanged: true, etag: "e3", pageToken: "snap-p1-refreshed" };
      }
      throw new Error("fatal test error");
    }
    return {};
  });

  panel.reset();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(readCalls[0].pageToken, undefined);

  // An unchanged offline snapshot still polls the loading catalog.
  await scheduled.at(-1).fn();
  assert.deepEqual(loadModelArgs, [false, true]);

  // Page 1 omits its snapshot token. The Bridge transition refreshes models and follows th-2.
  await scheduled.at(-1).fn();
  await new Promise(setImmediate);
  assert.equal(readCalls[2].pageToken, undefined, "page 1 poll must not send frozen pageToken");
  assert.deepEqual(loadModelArgs, [false, true, true]);
  assert.equal(readCalls[3].threadId, "th-2", "watching bound thread th-1 must auto-follow newly dispatched th-2");

  // An unchanged snapshot refreshes the page token, then a fatal error schedules a single reconnect.
  await scheduled.at(-1).fn();
  const beforeErrCount = scheduled.length;
  await scheduled.at(-1).fn();
  const afterErr = scheduled.slice(beforeErrCount);
  assert.equal(afterErr.length, 1, "fatal error after clear() must schedule exactly one reconnect timer");
  assert.equal(afterErr[0].ms, 5000);
});

test("sidecar transport.js respects standalone browser dark fallback, copies file paths standalone, and never auto-retries writes", async () => {
  let capturedCall, capturedOpenLink, capturedOpenFile;
  const fetchCalls = [];
  const auxPaneCalls = [];
  const openedUrls = [];
  const docEl = { dataset: {}, appendChild() {} };
  const fakeParent = {};

  // 1. Standalone window (no host --background, window.parent === window): uses prefers-color-scheme:dark & returns false on openFile
  const standaloneWin = {
    location: { search: "" },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    sidecar: {
      conversationId: "conv-standalone",
      fetch: async () => { throw new TypeError("fetch failed"); },
      ui: { toggleAuxPane: () => { throw new Error("must not call in standalone"); } },
    },
  };
  standaloneWin.parent = standaloneWin;
  let standaloneCall, standaloneOpenFile;
  const standaloneDoc = { dataset: {}, appendChild() {} };
  const standaloneCtx = vm.createContext({
    URLSearchParams,
    setTimeout: fn => { queueMicrotask(fn); return 1; },
    document: { documentElement: standaloneDoc, createElement() { return { style: {}, remove() {} }; } },
    getComputedStyle: () => ({ getPropertyValue: () => "", color: "rgb(247, 247, 248)" }),
    window: standaloneWin,
    startPanel(call, _openLink, openFile) {
      standaloneCall = call;
      standaloneOpenFile = openFile;
      return { reset() {} };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/transport.js"), "utf8"), standaloneCtx);
  assert.equal(standaloneDoc.dataset.theme, "dark", "standalone dark preference must not be overridden by fallback color");
  assert.equal(await standaloneOpenFile("file:///d:/repo/a.js"), false, "standalone window must return false so reply.js copies path");

  // Write tool must NEVER auto-retry (only 1 attempt, no PANEL_RETRYABLE)
  let writeAttempts = 0;
  standaloneWin.sidecar.fetch = async () => { writeAttempts += 1; throw new TypeError("fetch failed"); };
  await assert.rejects(
    () => standaloneCall("save_settings", { patch: { openDesktop: true } }),
    err => err.code === undefined && /中断/.test(err.message)
  );
  assert.equal(writeAttempts, 1, "write tools must not be auto-retried");

  // 2. Hosted iframe (window.parent !== window, host --background set)
  const hostedWin = {
    parent: fakeParent,
    location: { search: "?conversationId=conv-qs" },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    open: (url) => { openedUrls.push(url); return {}; },
    sidecar: {
      conversationId: "conv-sidecar-1",
      fetch: async (url, init) => {
        fetchCalls.push({ url, body: JSON.parse(init.body) });
        if (JSON.parse(init.body).name === "read_panel" && fetchCalls.length === 1) {
          return { ok: false, status: 503, json: async () => ({ isError: true, error: "restarting" }) };
        }
        return { ok: true, status: 200, json: async () => ({ result: { ok: true } }) };
      },
      ui: { toggleAuxPane: (req) => auxPaneCalls.push(req) },
    },
  };
  const hostedCtx = vm.createContext({
    URLSearchParams,
    setTimeout: fn => { queueMicrotask(fn); return 1; },
    document: { documentElement: docEl, createElement() { return { style: {}, remove() {} }; } },
    getComputedStyle: () => ({ getPropertyValue: () => "#18181b", color: "rgb(24, 24, 27)" }),
    window: hostedWin,
    startPanel(call, openLink, openFile) {
      capturedCall = call;
      capturedOpenLink = openLink;
      capturedOpenFile = openFile;
      return { reset() {} };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/transport.js"), "utf8"), hostedCtx);
  assert.equal(docEl.dataset.theme, "dark");

  // Read tool retries once on HTTP 503 and succeeds
  const okRes = await capturedCall("read_panel", { threadId: null });
  assert.deepEqual(okRes, { ok: true });
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].body.conversationId, "conv-sidecar-1");

  assert.equal(await capturedOpenFile("file:///d:/repo/a.js"), true);
  assert.deepEqual(JSON.parse(JSON.stringify(auxPaneCalls)), [{ tabType: "fileView", uri: "file:///d:/repo/a.js" }]);

  const linkRes = await capturedOpenLink("https://github.com/cxgit12138/codex-supervisor");
  assert.equal(linkRes.isError, false);
  assert.deepEqual(openedUrls, ["https://github.com/cxgit12138/codex-supervisor"]);
});
