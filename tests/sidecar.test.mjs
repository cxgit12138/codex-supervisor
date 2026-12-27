import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import http from "node:http";
import { createPanelAccess } from "../skills/codex-supervisor/scripts/panel-access.mjs";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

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
process.env.CODEX_SQLITE_HOME = codexHome;
process.env.CODEX_STATE_DB = "";
process.env.CODEX_BIN = process.execPath;

const {
  createApiToolHandler,
  createConvSigner,
  handleSidecarTool,
  renderSidecarHtml,
  resetSidecarStateForTest,
} = await import("../sidecars/codex_panel/main.mjs");
const { resetCachesForTest, buildPanelState } = await import("../sidecars/codex_panel/panel-state.mjs");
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

async function withMockBridge(run, extraEnv = {}) {
  const env = {
    ...process.env,
    CODEX_BRIDGE_STATE_DIR: stateDir,
    AGY_CONFIG_DIR: configDir,
    CODEX_HOME: codexHome,
    CODEX_BIN: process.execPath,
    ...extraEnv,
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
  assert.match(html, /id="session-config"[^]*?<select id="session-service-tier"[^]*?<\/div>/);
  assert.match(html, /id="global-config"[^]*?<select id="service-tier-select"[^]*?<\/div>/);
  for (const name of ["app", "controls"]) assert.ok(html.indexOf('src="/service-tier-ui.js"') >= 0 && html.indexOf('src="/service-tier-ui.js"') < html.indexOf('src="/' + name + '.js"'));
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

test("offline Home, history, usage and settings work with a cached catalog without starting Bridge", async t => {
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
  assert.deepEqual([cachedCatalog.configuredServiceTier, cachedCatalog.serviceTiersKnown, cachedCatalog.models[0].serviceTiersKnown],
    ["", false, false]);
  await new Promise(setImmediate);
  assert.equal(cachedCatalog.models[0].id, "gpt-5.4");
  assert.equal(fs.existsSync(discoveryFile), false);

  const usage = await handleSidecarTool({ name: "read_usage", args: { ticket: conn.ticket }, conversationId: "conv-offline" });
  const totalTokens = Object.values(usage.days || {}).reduce((acc, d) => acc + (d.totalTokens || 0), 0);
  assert.equal(totalTokens, 250);

  await assert.rejects(
    () => handleSidecarTool({ name: "save_settings", args: { ticket: conn.ticket, patch: { model: "gpt-5.4", effort: "xhigh" } }, conversationId: "conv-offline" }),
    /不支持该思考强度/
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

test("offline history reads titles and archive state from a Codex database without history_mode", async t => {
  const file = path.join(codexHome, "state_5.sqlite");
  const log = path.join(stateDir, "logs", "old-store-root.jsonl");
  fs.writeFileSync(log, JSON.stringify({ kind: "thread_meta", action: "start", threadId: "old-store-root", name: "Old log title" }) + "\n");
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    fs.unlinkSync(file);
    fs.unlinkSync(log);
  });
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, archived INTEGER, source TEXT)");
  db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run("old-store-root", "Latest SQLite title", 1, "cli");
  const request = archived => handleSidecarTool({ name: "read_panel", args: { archived }, conversationId: "legacy-owner" });
  const placement = await request(true);
  assert.equal(placement.sessions.find(row => row.threadId === "old-store-root")?.name, "Latest SQLite title");
  assert.ok(!(await request(false)).sessions.some(row => row.threadId === "old-store-root"));
  assert.ok(!placement.home.recent.some(row => row.threadId === "old-store-root"));
  db.exec("BEGIN EXCLUSIVE");
  assert.equal((await request(false)).sessions.find(row => row.threadId === "old-store-root")?.name, "Old log title");
  db.exec("ROLLBACK");
  assert.equal(fs.existsSync(discoveryFile), false);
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
    assert.equal(liveCatalog.daemonInstanceId, liveState.daemonInstanceId);
    assert.equal(liveCatalog.bridgeSupportsServiceTier, true);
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
    assert.equal(afterStop.daemonInstanceId, null);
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
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/service-tier-ui.js"), "utf8"), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/controls.js"), "utf8"), ctx);
  let requests = 0;
  let receiveCatalog;
  const controls = ctx.panelControls(() => {
    requests++;
    return new Promise(resolve => { receiveCatalog = resolve; });
  });
  controls.update({ defaults: { model: "", effort: "" }, selection: {}, recent: [] });

  const loading = controls.loadModels();
  const selects = ["session-model", "session-effort", "session-service-tier", "model-select", "effort-select", "service-tier-select"].map(id => els.get(id));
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
  assert.ok(["session-model", "session-effort", "model-select", "effort-select"].every(id => !els.get(id).disabled));
  for (const id of ["session-service-tier", "service-tier-select"]) {
    assert.equal(els.get(id).disabled, true);
    assert.match(els.get(id).options[0].text, /连接 Bridge 后加载/);
  }
  assert.equal(els.get("session-model").options[1].value, "cached-model");
  assert.equal(els.get("effort-select").options[1].value, "medium");

  receiveCatalog({ models: [{ ...definition, id: "live-model", supportedReasoningEfforts: ["high"] }], fromCache: false });
  await new Promise(setImmediate);
  assert.equal(controls.needsOnlineRefresh(), false);
  assert.equal(els.get("model-select").options[1].value, "live-model");
  assert.equal(els.get("session-effort").options[1].value, "high");
});

// Drive the view and renderer together with controllable layout, frames, and panel responses.
async function bubblePanel({ reducedMotion = true, connect = { ticket: "ticket", threadId: "t" }, innerWidth = 400 } = {}) {
  const elements = new Map(), frames = new Map();
  let onResize, selectThread, frameId = 0, nextRead, nextConnect = connect;
  const layout = { width: innerWidth, height: 300, bodyHeight: 600, contentHeight: 1800, hasLayout: true };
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
  const winListeners = new Map();
  const win = {
    innerWidth,
    addEventListener(type, fn) { winListeners.set(type, fn); },
    emit(type, ev = {}) { return winListeners.get(type)?.(ev); },
    matchMedia: () => ({ matches: reducedMotion }),
  };
  const ctx = vm.createContext({
    document, HTMLElement: Element, window: win,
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
      return { update() {}, reset() {}, loadModels() {}, draft() {} };
    },
  });
  for (const file of ["service-tier-ui.js", "app.js", "view.js"]) {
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
    if (name === "connect_panel") return typeof nextConnect === "function" ? nextConnect() : nextConnect;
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
    get, list, document, win, layout, flushFrames, frames,
    resize(width, height) {
      Object.assign(layout, { width, height });
      win.innerWidth = width;
      onResize([{ contentRect: { width, height } }]);
    },
    poll(result) {
      nextRead = result;
      return get("refresh-btn").emit("click");
    },
    reset(result, connectResult) {
      nextRead = result;
      if (connectResult !== undefined) nextConnect = connectResult;
      panel.reset();
    },
    showError(message) { panel.showError(message); },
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
  const refreshedInstances = [];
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
      loadModels(force, target) { loadModelArgs.push(Boolean(force)); if (target) refreshedInstances.push(target); },
      needsOnlineRefresh(target) { return target !== refreshedInstances.at(-1); },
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
        return { unchanged: true, etag: "e3", daemonInstanceId: "new-instance", pageToken: "snap-p1-refreshed" };
      }
      if (phase === 6) return { unchanged: true, etag: "e3", daemonInstanceId: "new-instance" };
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
  await scheduled.at(-1).fn();
  assert.deepEqual(refreshedInstances, ["new-instance"]);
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

const sidecar = (name, args = {}) => handleSidecarTool({ conversationId: "tier-test", name, args });
const discover = (instanceId, port) => fs.writeFileSync(discoveryFile, JSON.stringify({ instanceId, port, pid: process.pid, token: "test" }));
const modelList = [
  { id: "A", isDefault: true, serviceTiersKnown: true, serviceTiers: [{ id: "priority", name: "Fast", description: "Twice normal speed" }] },
  { id: "B", serviceTiersKnown: true, serviceTiers: [] },
  { id: "C", serviceTiersKnown: true, serviceTiers: [{ id: "priority", name: "Fast" }] },
];
const newCatalog = { models: modelList, schemaVersion: 2, configuredModel: "A", configuredServiceTier: "default",
  catalogComplete: true, serviceTiersKnown: true, bridgeSupportsServiceTier: true };

test("an empty offline model catalog stays read-only and refreshes when Bridge comes online", async t => {
  resetSidecarStateForTest();
  fs.rmSync(catalogFile, { force: true });
  t.after(() => fs.rmSync(discoveryFile, { force: true }));
  const invokeCatalog = () => sidecar("model_catalog");
  const offline = await Promise.all([invokeCatalog(), invokeCatalog()]);
  assert.ok(offline.every(catalog => catalog.offline && !catalog.loading && catalog.models.length === 0));
  assert.equal(fs.existsSync(discoveryFile), false);
  assert.equal(fs.existsSync(catalogFile), false);
  discover("healthy", 40001);
  t.mock.method(globalThis, "fetch", async url => {
    switch (new URL(url).pathname) {
      case "/panel/grant": return Response.json({ ticket: "test" });
      case "/panel/models": return Response.json({ ...newCatalog, daemonInstanceId: "healthy" });
      case "/health": return Response.json({ instanceId: "healthy", capabilities: { serviceTier: true } });
      default: assert.fail(String(url));
    }
  });
  const catalog = await sidecar("model_catalog");
  assert.deepEqual([catalog.daemonInstanceId, catalog.fromCache], ["healthy", false]);
});

test("catalog instance changes invalidate identical panels, including unchanged polling and retry cooldown", async t => {
  resetSidecarStateForTest();
  t.after(() => fs.rmSync(discoveryFile, { force: true }));
  let id = "old", failures = 0, switchBeforeWrite = false;
  const ticket = createPanelAccess(new Map(), new Map()).issue("tier-test");
  t.mock.method(globalThis, "fetch", async url => {
    const route = new URL(url).pathname;
    if (route === "/panel/grant") return Response.json({ ticket });
    if (route === "/panel/scope") return Response.json({ threadIds: [], liveStatus: { threads: [] },
      globalReadSupported: true, catalogRevision: 0, ...(id === "old" ? {} : { daemonInstanceId: id }) });
    if (route === "/panel/models" && id === "old") { failures++; return Response.json({}, { status: 500 }); }
    if (route === "/panel/models") return Response.json({ ...newCatalog, daemonInstanceId: id });
    if (route === "/health") {
      if (switchBeforeWrite) discover("replacement", 40101);
      return Response.json({ instanceId: id, capabilities: { serviceTier: true } });
    }
    assert.fail(route);
  });
  discover(id, 40001);
  const a = await sidecar("read_panel", { threadId: null });
  assert.equal(a.daemonInstanceId, "old:40001");
  await assert.rejects(sidecar("model_catalog"));
  await assert.rejects(sidecar("model_catalog"));
  assert.equal(failures, 1);
  id = "new";
  discover(id, 40002);
  const b = await sidecar("read_panel", { threadId: null, etag: a.etag });
  assert.equal(b.unchanged, undefined);
  assert.equal(b.daemonInstanceId, "new");
  const next = await sidecar("read_panel", { threadId: null, etag: b.etag });
  assert.deepEqual([next.unchanged, next.daemonInstanceId], [true, "new"]);
  assert.equal((await sidecar("model_catalog")).bridgeSupportsServiceTier, true);
  id = "transient";
  discover(id, 40100);
  switchBeforeWrite = true;
  await assert.rejects(sidecar("model_catalog"), { code: "PANEL_RETRYABLE" });
  assert.equal(JSON.parse(fs.readFileSync(catalogFile)).daemonInstanceId, "new", "discovery changed before the replacement catalog arrived");
});

test("offline global writer rechecks discovery under SQLite lock and releases it before online retry", async t => {
  resetSidecarStateForTest();
  t.after(() => fs.rmSync(discoveryFile, { force: true }));
  fs.writeFileSync(catalogFile, JSON.stringify(newCatalog));
  const settings = await sidecar("save_settings", { patch: { model: "A", effort: "", serviceTier: "fast" } });
  const settingsDir = path.join(configDir, "codex-supervisor");
  const stored = () => JSON.parse(fs.readFileSync(path.join(settingsDir, "settings.json")));
  assert.equal(settings.serviceTier, "priority");
  assert.equal(stored().serviceTier, "priority");
  assert.equal((await sidecar("save_session", { threadId: null, patch: { model: "A", serviceTier: "fast" } })).selection.serviceTier, "priority");
  await assert.rejects(sidecar("save_settings", { patch: { effort: "", serviceTier: "bad" } }), /速度档位/);
  const lock = new DatabaseSync(path.join(settingsDir, "settings-writer.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  t.after(() => lock.close());
  let observedBusy;
  const busy = new Promise(resolve => { observedBusy = resolve; });
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function(sql) {
    try { return exec.call(this, sql); } catch (err) {
      if (err.errcode === 5) observedBusy();
      throw err;
    }
  });
  let posts = 0, modern = false;
  t.mock.method(globalThis, "fetch", async url => {
    // Acquiring the very same lock proves both grant and capability check run after release.
    lock.exec("BEGIN IMMEDIATE");
    lock.exec("ROLLBACK");
    switch (new URL(url).pathname) {
      case "/panel/grant": return Response.json({ ticket: "test-ticket" });
      case "/health": return Response.json({ capabilities: { serviceTier: modern } });
      case "/panel/settings": posts++; throw new Error("ambiguous timeout");
      default: assert.fail(String(url));
    }
  });
  const pending = sidecar("save_settings", { patch: { serviceTier: "default" } });
  await busy;
  discover("old", 40003);
  lock.exec("ROLLBACK");
  await assert.rejects(pending, /重启升级/);
  await assert.rejects(sidecar("save_session", { threadId: null, patch: { serviceTier: "default" } }), /重启升级/);
  assert.equal(posts, 0);
  modern = true;
  await assert.rejects(sidecar("save_settings", { patch: { serviceTier: "default" } }), /超时/);
  assert.equal(posts, 1);
  assert.equal(stored().serviceTier, "priority");
});

test("scope recheck distinguishes absent from null and detects replacement of an empty legacy scope", async t => {
  resetSidecarStateForTest();
  t.after(() => fs.rmSync(discoveryFile, { force: true }));
  const ticket = createPanelAccess(new Map(), new Map()).issue("tier-test");
  const legacy = stamp => fs.writeFileSync(discoveryFile, JSON.stringify({ port: 40010, pid: process.pid, startedAt: stamp, token: "test" }));
  let reads = 0, modern = true;
  t.mock.method(globalThis, "fetch", async url => {
    const route = new URL(url).pathname;
    if (route === "/panel/grant") return Response.json({ ticket });
    assert.equal(route, "/panel/scope");
    reads++;
    if (!modern && reads === 1) legacy("after");
    return Response.json({ threadIds: [], liveStatus: { threads: [] },
      ...(modern ? { daemonInstanceId: "modern", globalReadSupported: true, catalogRevision: 1 } : {}),
      ...(reads > 1 ? { currentServiceTier: null } : {}) });
  });
  discover("modern", 40010);
  const result = await sidecar("read_panel", { threadId: null });
  assert.equal(result.home.currentServiceTier, null);
  assert.equal(reads, 3);
  modern = false;
  reads = 0;
  legacy("before");
  await assert.rejects(sidecar("read_panel", { threadId: null }), { code: "PANEL_RETRYABLE" });
});

test("catalog reauthorization and cache failures keep the connected instance's capabilities usable", async t => {
  resetSidecarStateForTest();
  t.after(() => fs.rmSync(discoveryFile, { force: true }));
  const ticket = createPanelAccess(new Map(), new Map()).issue("tier-test");
  const warnings = t.mock.method(console, "warn", () => {});
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function(sql) {
    if (sql === "BEGIN IMMEDIATE") throw new Error("cache is read-only");
    return exec.call(this, sql);
  });
  discover("A", 40010);
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    const { pathname, port } = new URL(url);
    if (pathname === "/panel/grant") return Response.json({ ticket });
    if (pathname === "/health") return Response.json({ instanceId: "B", capabilities: { serviceTier: true } });
    assert.equal(pathname, "/panel/models");
    requests.push(port);
    if (port === "40010") {
      discover("B", 40011);
      return Response.json({}, { status: 401 });
    }
    return Response.json({ ...newCatalog, daemonInstanceId: "B" });
  });
  await assert.rejects(sidecar("model_catalog"), { code: "PANEL_RETRYABLE" });
  const catalog = await sidecar("model_catalog");
  assert.deepEqual([catalog.daemonInstanceId, catalog.fromCache, catalog.bridgeSupportsServiceTier], ["B", false, true]);
  assert.deepEqual(requests, ["40010", "40011"]);
  assert.equal(warnings.mock.callCount(), 1);
});

test("two Sidecar processes serialize catalog writes and discard a delayed old instance under the disk lock", async t => {
  let arrived, resume;
  const delayed = new Promise(r => { arrived = r; });
  const resumeOld = new Promise(r => { resume = r; });
  const server = http.createServer(async (req, res) => {
    const old = req.headers.authorization?.includes("Panel A");
    if (req.url === "/panel/models" && old) { arrived(); await resumeOld; }
    const body = req.url === "/health" ? { capabilities: { serviceTier: true } } :
      req.url === "/panel/grant" ? { ticket: JSON.parse(fs.readFileSync(discoveryFile)).instanceId } :
      { ...newCatalog, daemonInstanceId: old ? "A" : "B", configuredModel: old ? "A" : "B" };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const children = [];
  t.after(() => { resume(); server.closeAllConnections(); server.close();
    for (const p of children) if (p.exitCode === null) p.kill();
    fs.rmSync(discoveryFile, { force: true });
  });
  function writer(stale = false) {
    const code = `
      import { DatabaseSync } from "node:sqlite";
      import { handleSidecarTool } from "./sidecars/codex_panel/main.mjs";
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === "BEGIN IMMEDIATE") process.send("locking");
        return exec.call(this, sql);
      };
      import assert from "node:assert/strict";
      const request = handleSidecarTool({ name: "model_catalog", conversationId: "race" });
      if (${stale}) await assert.rejects(request, { code: "PANEL_RETRYABLE" });
      else await request;
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      cwd: root, windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    children.push(child);
    return { locking: once(child, "message"), done: once(child, "exit") };
  }
  discover("A", port);
  const a = writer(true);
  await delayed;
  discover("B", port);
  const b = writer();
  assert.deepEqual(await b.done, [0, null]);
  const lock = new DatabaseSync(path.join(stateDir, "catalog-writer.sqlite"));
  try {
    lock.exec("BEGIN IMMEDIATE");
    resume();
    assert.equal((await a.locking)[0], "locking");
    // Even a stale discovery record cannot authorize replacing the catalog B committed during A's request.
    discover("A", port);
    assert.equal(JSON.parse(fs.readFileSync(catalogFile)).daemonInstanceId, "B");
  } finally { lock.close(); }
  assert.deepEqual(await a.done, [0, null]);
  const cached = JSON.parse(fs.readFileSync(catalogFile));
  assert.deepEqual([cached.daemonInstanceId, cached.configuredModel], ["B", "B"]);
});

test("catalog name changes refresh light rows and cached bubbles while live null dominates a lagging disk", async () => {
  const id = "tier-names";
  const file = path.join(stateDir, "logs", id + ".jsonl");
  fs.writeFileSync(file, [
    { kind: "thread_meta", model: "A", serviceTier: "fast" },
    { kind: "supervisor_prompt", turnId: "T", prompt: "one" },
    { kind: "agentMessage_full", phase: "commentary", turnId: "T", text: "reply" },
  ].map(r => JSON.stringify(r)).join("\n"));
  const opts = { models: modelList, home: { currentThreadId: id } };
  const active = () => buildPanelState({ threadId: id }, opts);
  const light = async () => (await buildPanelState({ threadId: null }, opts)).sessions.find(s => s.threadId === id);
  assert.equal((await light()).serviceTierName, "Fast");
  const first = await active();
  assert.equal(first.active.messages.at(-1).tier, "narration");
  assert.equal(first.active.messages.at(-1).serviceTier, "fast");
  assert.equal(Object.hasOwn(first.home, "currentServiceTier"), false);
  opts.models = [{ id: "A", serviceTiers: [{ id: "priority", name: "Updated" }] }];
  assert.equal((await light()).serviceTierName, "Updated");
  const renamed = await active();
  assert.notEqual(first.etag, renamed.etag);
  assert.match(renamed.active.messages.at(-1).sub, /Updated/);
  opts.models[0].serviceTiers.push({ id: "fast", name: "Separate fast" });
  assert.equal((await light()).serviceTierName, "Separate fast");
  opts.models[0].serviceTiers.pop();
  const thread = { threadId: id, status: "running", activeTurnId: "T", activeTurnModel: "C", activeTurnEffort: "low",
    activeTurnServiceTier: null, model: "A" };
  opts.liveStatusOverride = { threads: [thread] };
  assert.equal((await active()).home.current.serviceTier, "fast");
  thread.serviceTier = null;
  opts.home.currentServiceTier = null;
  const live = await active();
  assert.deepEqual([live.home.currentServiceTier, live.home.current.serviceTier, live.active.meta.serviceTierName], [null, null, null]);
  assert.equal(live.active.meta.lastModelSub, "C · effort:low");
  assert.match(live.active.messages.at(-1).sub, /Updated/);
});

function speedControls(invoke, clock = Date) {
  const html = renderSidecarHtml();
  const elements = new Map();
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) elements.set(match[1], {
    dataset: {}, classList: { add() {}, remove() {} }, options: [], add(o) { this.options.push(o); },
    replaceChildren(...options) { this.options = options; },
  });
  const get = id => { assert.ok(elements.has(id), "missing element " + id); return elements.get(id); };
  const ctx = vm.createContext({
    document: { getElementById: get }, Date: clock, setTimeout: () => 1, clearTimeout() {},
    Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
  });
  for (const name of ["service-tier-ui", "controls"]) {
    vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel", name + ".js"), "utf8"), ctx);
  }
  return { controls: ctx.panelControls(invoke, () => {}, () => {}), get };
}

test("six real Home and Settings selects preserve follow, explicit standard and thread ownership across saves", async () => {
  const writes = [];
  let selection = { serviceTier: "priority" }, delayed, finish;
  const { controls, get } = speedControls(async (name, args) => {
    if (name === "model_catalog") return newCatalog;
    writes.push(JSON.parse(JSON.stringify(args)));
    if (delayed) await new Promise(r => { finish = r; });
    selection = { ...selection, ...args.patch };
    return { selection };
  });
  const home = { currentThreadId: "T", currentModel: "A", currentServiceTier: "priority",
    current: { threadId: "T", model: "A", serviceTier: "priority" }, recent: [],
    defaults: { model: "A", serviceTier: "priority" }, selection };
  controls.update(home);
  await controls.loadModels();
  const ids = ["session-model", "session-effort", "session-service-tier", "model-select", "effort-select", "service-tier-select"];
  assert.ok(ids.every(id => get(id).onchange && !get(id).disabled));
  const change = (id, value) => { const input = get(id); input.value = value; return input.onchange({ target: input }); };
  const tier = get("session-service-tier");
  assert.equal(get("service-tier-select").options[0].text, "跟随 Codex（标准）");
  assert.equal(tier.options.find(o => o.value === "priority").title, "Twice normal speed");
  assert.equal(tier.options[0].text, "跟随当前（Fast）");
  await change("session-model", "B");
  assert.deepEqual(writes.at(-1), { threadId: "T", patch: { model: "B", serviceTier: "" } });
  assert.equal(tier.value, "");
  assert.equal(tier.options[0].text, "跟随切换（将自动降为标准）");
  await change("session-model", "A");
  assert.deepEqual(writes.at(-1).patch, { model: "A" });
  assert.equal(tier.options[0].text, "跟随当前（Fast）");
  await change("session-service-tier", "default");
  assert.deepEqual(writes.at(-1).patch, { serviceTier: "default" });
  const historical = '<unlisted "tier">';
  controls.update({ ...home, selection: { serviceTier: historical }, currentModel: null, currentServiceTier: null });
  assert.equal(tier.value, historical);
  assert.equal(tier.options.at(-1).text, `未知档位（${historical}） · 等待读取当前线程模型`);
  assert.equal(tier.title, "等待读取当前线程模型");
  assert.equal(tier.disabled, true);
  assert.equal(get("sync-badge").textContent, "已切换同步");
  controls.update(home);
  delayed = true;
  const saving = change("session-service-tier", "priority");
  assert.ok(ids.every(id => get(id).disabled));
  controls.update({ ...home, current: null, currentThreadId: "new", selection: {} });
  finish();
  await saving;
  assert.equal(tier.value, "");
  controls.reset();
  controls.draft();
  assert.ok(ids.every(id => get(id).disabled && get(id).options[0].text === "对话开始后可选"));
});

test("catalog requests coalesce by target, discard stale results and bypass another instance's cooldown", async () => {
  const pending = [];
  const { controls, get } = speedControls(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
  controls.update({ defaults: {}, selection: {}, recent: [] });
  const a = controls.loadModels(true, "old");
  await controls.loadModels(true, "new");
  await controls.loadModels(true, "new");
  pending[0].resolve({ ...newCatalog, daemonInstanceId: "old", bridgeSupportsServiceTier: false });
  await a;
  assert.equal(pending.length, 2);
  assert.equal(get("session-service-tier").disabled, true);
  pending[1].reject(new Error("catalog failed"));
  await new Promise(setImmediate);
  await controls.loadModels(true, "new");
  assert.equal(pending.length, 2);
  const next = controls.loadModels(true, "next");
  pending[2].resolve({ ...newCatalog, daemonInstanceId: "next" });
  await next;
  assert.equal(get("session-service-tier").disabled, false);
  assert.equal(controls.needsOnlineRefresh("next"), false);
  const failed = controls.loadModels(true, "failed");
  pending[3].reject(new Error("unreachable"));
  await failed;
  assert.equal(get("session-service-tier").disabled, true);
  assert.equal(controls.needsOnlineRefresh("next"), true);
  await controls.loadModels(true, "next");
  assert.equal(get("session-service-tier").disabled, false, "returning to the cached live instance unlocks its controls");
  const stale = controls.loadModels(true, "stale");
  controls.reset();
  pending[4].resolve({ ...newCatalog, daemonInstanceId: "stale" });
  await stale;
  assert.equal(controls.needsOnlineRefresh("stale"), true);
});

test("legacy, cached and live catalogs explain tier availability and render aliases without rewriting preferences", async () => {
  let catalog = { ...newCatalog, fromCache: true, serviceTiersKnown: false };
  const home = { currentThreadId: "T", currentModel: "A", currentServiceTier: null,
    defaults: { serviceTier: "fast" }, selection: { serviceTier: "fast" }, recent: [] };
  const { controls, get } = speedControls(async name => { assert.equal(name, "model_catalog"); return catalog; });
  controls.update(home);
  const fields = [get("session-service-tier"), get("service-tier-select")];
  await controls.loadModels();
  for (const el of fields) {
    assert.ok(el.disabled);
    assert.match(el.title, /连接 Bridge 后加载/);
  }
  catalog = { ...newCatalog, daemonInstanceId: "old", bridgeSupportsServiceTier: false };
  await controls.loadModels(true, "old");
  for (const el of fields) {
    assert.ok(el.disabled);
    assert.match(el.options.at(-1).text, /重启 Bridge 升级/);
    assert.match(el.title, /重启 Bridge 升级/);
  }
  catalog = { ...newCatalog, daemonInstanceId: "modern" };
  await controls.loadModels(true, "modern");
  for (const el of fields) {
    assert.ok(!el.disabled);
    assert.equal(el.value, "priority");
    assert.equal(el.options.filter(o => ["priority", "fast"].includes(o.value)).length, 1);
    assert.equal(el.title, "");
  }
  assert.deepEqual([home.selection.serviceTier, home.defaults.serviceTier], ["fast", "fast"]);
  assert.equal(fields[0].options[0].text, "跟随当前（未确认）");
  catalog = { ...newCatalog, daemonInstanceId: "collision", models: [{ ...modelList[0],
    serviceTiers: [...modelList[0].serviceTiers, { id: "fast", name: "Separate fast" }] }] };
  await controls.loadModels(true, "collision");
  assert.ok(fields.every(el => el.value === "fast"));
  controls.update({ ...home, selection: { serviceTier: "<legacy>" } });
  assert.equal(fields[0].options.at(-1).text, "未知档位（<legacy>）");
  assert.equal(fields[0].value, "<legacy>");
  controls.update({ ...home, currentThreadId: null, currentModel: null, selection: { model: "B" } });
  assert.equal(fields[0].value, "");
  assert.equal(fields[0].options[0].text, "跟随 Codex（所选模型未声明全局档位）");
});

test("unchanged polls renew the failed instance catalog after cooldown while model and effort stay editable", async () => {
  let now = 10000, reads = 0;
  const writes = [];
  const { controls, get } = speedControls(async (name, args) => {
    if (name === "model_catalog") {
      reads++;
      if (reads === 2) throw new Error("new instance unavailable");
      return { ...newCatalog, daemonInstanceId: reads === 1 ? "A" : "B" };
    }
    writes.push(JSON.parse(JSON.stringify(args.patch)));
    return { selection: args.patch };
  }, { now: () => now });
  controls.update({ currentThreadId: "T", currentModel: "A", defaults: {}, selection: { effort: "high", serviceTier: "priority" }, recent: [] });
  await controls.loadModels(true, "A");
  const poll = async () => { if (controls.needsOnlineRefresh("B")) await controls.loadModels(true, "B"); };
  await poll();
  for (const id of ["session-model", "session-effort", "model-select", "effort-select"]) assert.ok(!get(id).disabled);
  for (const id of ["session-service-tier", "service-tier-select"]) {
    assert.ok(get(id).disabled);
    assert.match(get(id).title, /自动重试/);
  }
  const picker = get("session-model");
  picker.value = "B";
  await picker.onchange({ target: picker });
  assert.deepEqual(writes, [{ model: "B" }], "never clear another setting using the old instance's catalog");
  now += 29999;
  await poll();
  assert.equal(reads, 2);
  now++;
  await poll();
  assert.equal(reads, 3);
  assert.ok(!get("session-service-tier").disabled);
  await poll();
  assert.equal(reads, 3);
});

test("delayed session and global saves cannot overwrite a replacement Bridge's Home for the same thread", async () => {
  for (const id of ["session-service-tier", "service-tier-select"]) {
    let instance = "A", finish;
    const { controls, get } = speedControls(async name => {
      if (name === "model_catalog") return { ...newCatalog, daemonInstanceId: instance };
      return new Promise(r => { finish = r; });
    });
    const home = { currentThreadId: "T", currentModel: "A", defaults: {}, selection: {}, recent: [] };
    controls.update(home);
    await controls.loadModels(true, instance);
    const input = get(id);
    input.value = "priority";
    const saving = input.onchange({ target: input });
    instance = "B";
    await controls.loadModels(true, instance);
    controls.update({ ...home, defaults: { serviceTier: "default" }, selection: { serviceTier: "default" } });
    finish({ serviceTier: "priority", selection: { serviceTier: "priority" } });
    await saving;
    assert.equal(input.value, "default");
    assert.ok(!input.disabled);
  }
});

test("thread chip escapes catalog labels, limits long names and hides standard or unknown speed", async () => {
  const panel = await bubblePanel();
  const label = 'x"><img src=x>' + "long".repeat(80);
  for (const id of ["turbo_x", "default", null]) {
    const data = panel.messages("reply");
    Object.assign(data.active.meta, { serviceTier: id, serviceTierName: label });
    await panel.poll(data);
    const chips = panel.get("meta-chips").innerHTML;
    if (id === "turbo_x") {
      assert.match(chips, /class="chip chip-speed" title="线程速度档位：x&quot;&gt;&lt;img/);
      assert.match(chips, /&lt;img/);
      assert.ok(!chips.includes("<img"));
    } else assert.ok(!chips.includes("chip-speed"));
  }
  const css = fs.readFileSync(path.join(root, "sidecars/codex_panel/styles.css"), "utf8");
  assert.match(css, /\.chip-speed\s*\{[^}]*max-width:[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.chip-speed\s*\{[^}]*color:\s*var\(--cs-primary\)/);
});

test("native Sidecar serves every referenced local stylesheet and script over HTTP", async t => {
  const socket = http.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise(r => socket.close(r));
  const child = spawn(process.execPath, [path.join(root, "sidecars/codex_panel/main.mjs")], {
    windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, ANTIGRAVITY_SIDECAR_WEB_PORT: String(port) },
  });
  const exit = once(child, "exit");
  t.after(async () => { if (child.exitCode === null) child.kill(); await exit; });
  await Promise.race([once(child.stdout, "data"), exit.then(() => { throw Error("Sidecar exited before listening"); })]);
  const base = "http://127.0.0.1:" + port;
  const html = await (await fetch(base)).text();
  const urls = [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map(m => m[1]);
  assert.ok(urls.includes("/service-tier-ui.js"));
  for (const url of urls) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
    if (url === "/service-tier-ui.js") assert.match(await res.text(), /globalThis\.codexServiceTier/);
  }
});

test("a previewed downgrade does not leak into a dispatch whose CLI model supports Fast", async () => {
  const rpcLog = path.join(temp, "preview-rpc.jsonl");
  await withMockBridge(async cli => {
    const owner = "tier-preview";
    const invoke = (name, args) => handleSidecarTool({ conversationId: owner, name, args });
    await invoke("save_settings", { patch: { model: "gpt-6.2-sol", effort: "", serviceTier: "fast" } });
    const { threadId } = cli(owner, "start");
    const panel = await invoke("read_panel", { threadId });
    const { controls, get } = speedControls(invoke);
    controls.update({ ...panel.home, recent: [] });
    await controls.loadModels();
    const picker = get("session-model");
    picker.value = "mock-model";
    await picker.onchange({ target: picker });
    const next = await invoke("read_panel", { threadId });
    assert.deepEqual(next.home.selection, { model: "mock-model" });
    assert.equal(get("session-service-tier").options[0].text, "跟随切换（将自动降为标准）");
    const sent = cli(owner, "send", threadId, "--model", "gpt-6.2-astra", "--prompt", "continue");
    assert.equal(sent.committed, true);
    const rpc = fs.readFileSync(rpcLog, "utf8").trim().split("\n").map(JSON.parse).filter(r => r.method === "turn/start").at(-1);
    assert.equal(rpc.params.model, "gpt-6.2-astra");
    assert.ok(!Object.hasOwn(rpc.params, "serviceTier"), "only the final target controls automatic downgrade");
  }, { MOCK_PANEL_RPC_LOG: rpcLog });
});

test("per-field prompt commits override legacy aggregate flags without relabeling same-turn history", async () => {
  const id = "tier-prompt-flags";
  const file = path.join(stateDir, "logs", id + ".jsonl");
  const rows = [
    { kind: "thread_meta", model: "A", effort: "high", serviceTier: "priority" },
    { kind: "supervisor_prompt", turnId: "T", prompt: "first" },
    { kind: "agentMessage_full", turnId: "T", text: "original" },
    { kind: "supervisor_prompt", turnId: "T", prompt: "append", model: "B", effort: "low",
      serviceTier: "priority", serviceTierConfirmed: false, threadConfigApplied: false,
      appliedThreadFields: { serviceTier: true }, turnConfigApplied: false },
    { kind: "supervisor_prompt", prompt: "rejected", committed: false, model: "C", serviceTier: "fast" },
    { kind: "supervisor_prompt", prompt: "unchanged", turnConfigApplied: false, threadConfigApplied: true,
      model: "C", serviceTier: "default", appliedThreadFields: {} },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n"));
  const opts = { models: modelList, home: { currentThreadId: id } };
  const light = await buildPanelState({ threadId: null }, opts);
  const cold = await buildPanelState({ threadId: id }, opts);
  for (const meta of [light.home.current, cold.active.meta]) {
    assert.deepEqual([meta.model, meta.effort, meta.serviceTier], ["A", "high", null]);
  }
  const oldTurn = cold.active.messages.find(m => m.text === "original");
  assert.deepEqual([oldTurn.tier, oldTurn.serviceTier, oldTurn.sub], ["core", "priority", "A · effort:high · Fast"]);
  assert.ok(cold.active.messages.some(m => m.text === "rejected"));
  const partial = [
    { kind: "thread_settings", scopedSettingsFormat: 2, turnId: "existing", turnEffort: "medium" },
    { kind: "supervisor_prompt", turnId: "existing", turnConfigApplied: false, appliedThreadFields: {},
      turnEffective: { model: "B", effort: "medium", serviceTier: null } },
    { kind: "agentMessage_full", turnId: "existing", text: "next" },
  ];
  fs.appendFileSync(file, "\n" + partial.map(r => JSON.stringify(r)).join("\n"));
  const appended = await buildPanelState({ threadId: id }, opts);
  assert.equal(appended.active.meta.lastModelSub, "B · effort:medium");
  assert.equal(appended.active.messages.at(-1).serviceTier, null);
});

test("compact two-row header states, modal isolation, and prototype-safe sandbox chips", async () => {
  const html = fs.readFileSync(path.join(root, "sidecars/codex_panel/index.html"), "utf8");
  const headerMatch = html.match(/<header id="panel-header" class="panel-header">([\s\S]*?)<\/header>/);
  const topbarMatch = html.match(/<header class="topbar">([\s\S]*?)<\/header>/);
  assert.ok(headerMatch && topbarMatch);
  assert.match(headerMatch[1], /class="panel-brand"/);
  assert.match(headerMatch[1], /class="session-row"/);
  assert.match(headerMatch[1], /id="back"[^>]*aria-label="主页"[^>]*title="主页"/);
  assert.match(headerMatch[1], /class="back-label">主页<\/span>/);
  assert.match(topbarMatch[1], /id="meta-chips"[^>]*tabindex="0"/);
  assert.ok(!topbarMatch[1].includes("session-row"), "session-row must live in panel-header so thread view stays two rows");

  const panel = await bubblePanel({ innerWidth: 420 });
  assert.equal(panel.get("panel").dataset.page, "thread");
  assert.equal(panel.get("panel-nav").hidden, false);
  assert.equal(panel.get("back").hidden, false);

  // Known aliases, prototype-property names, and special characters in sandbox chips
  for (const [raw, expectedTitle, expectedText] of [
    ["danger-full-access", "danger-full-access", "full-access"],
    ["workspace-write", "workspace-write", "workspace"],
    ["read-only", "read-only", "read-only"],
    ["constructor", "constructor", "constructor"],
    ["__proto__", "__proto__", "__proto__"],
    ["toString", "toString", "toString"],
    ['custom"x&<b>', "custom&quot;x&amp;&lt;b&gt;", "custom&quot;x&amp;&lt;b&gt;"],
  ]) {
    const data = panel.messages("ok");
    data.active.meta.sandbox = raw;
    await panel.poll(data);
    const chips = panel.get("meta-chips").innerHTML;
    assert.ok(
      chips.includes(`class="chip chip-sandbox" title="沙箱：${expectedTitle}"><span class="chip-text">${expectedText}</span></span>`),
      `unexpected sandbox chip HTML for ${raw}: ${chips}`
    );
  }

  // Modal drawer must isolate panel-header, chat-column, and panel-footer, and focus drawer BEFORE background aria-hidden
  const order = [];
  const headerEl = panel.get("panel-header");
  const origSetAttr = headerEl.setAttribute.bind(headerEl);
  headerEl.setAttribute = (name, value) => {
    if (name === "aria-hidden" && value === "true") order.push("header-aria-hidden");
    return origSetAttr(name, value);
  };
  const closeBtn = panel.get("drawer-close-btn");
  const origCloseFocus = closeBtn.focus.bind(closeBtn);
  closeBtn.focus = () => {
    order.push("drawer-focus");
    return origCloseFocus();
  };
  const trigger = panel.get("session-trigger");
  trigger.focus();
  panel.get("drawer-toggle-btn").emit("click");
  assert.deepEqual(order, ["drawer-focus", "header-aria-hidden"], "focus must enter drawer before panel-header gets aria-hidden");
  assert.equal(headerEl.inert, true);
  assert.equal(headerEl.attributes.get("aria-hidden"), "true");
  assert.equal(panel.get("chat-column").inert, true);
  assert.equal(panel.get("panel-footer").inert, true);

  // Leaving thread page programmatically clears transient unpinned drawer and releases isolation
  panel.get("prefs-nav").onclick();
  assert.equal(panel.get("panel").dataset.page, "prefs");
  assert.equal(headerEl.inert, false);
  assert.equal(headerEl.hasAttribute("aria-hidden"), false);
  assert.equal(panel.get("session-drawer").classList.contains("is-open"), false);

  // Check remaining page & lifecycle states: usage, home, connecting, error, draft
  panel.get("usage-nav").onclick();
  assert.equal(panel.get("panel").dataset.page, "usage");
  assert.equal(panel.get("back").hidden, false);
  assert.equal(panel.get("panel-nav").hidden, false);

  panel.get("back").onclick();
  assert.equal(panel.get("panel").dataset.page, "home");
  assert.equal(panel.get("back").hidden, true);
  assert.equal(panel.get("panel-nav").hidden, false);

  // Returning to thread must not resurrect stale modal drawer
  panel.showThread();
  assert.equal(panel.get("panel").dataset.page, "thread");
  assert.equal(panel.get("session-drawer").classList.contains("is-open"), false);

  // Error state & reset while focus is inside drawer must move focus to #panel-notice BEFORE drawer gets aria-hidden
  const drawerEl = panel.get("session-drawer");
  drawerEl.append(closeBtn);
  const noticeEl = panel.get("panel-notice");
  const origDrawerSetAttr = drawerEl.setAttribute.bind(drawerEl);
  const origNoticeFocus = noticeEl.focus.bind(noticeEl);
  let exitOrder = [];
  drawerEl.setAttribute = (name, value) => {
    if (name === "aria-hidden" && value === "true") exitOrder.push("drawer-aria-hidden");
    return origDrawerSetAttr(name, value);
  };
  noticeEl.focus = () => {
    exitOrder.push("notice-focus");
    return origNoticeFocus();
  };

  // Case A: showError() while modal drawer is open & focused
  panel.get("drawer-toggle-btn").emit("click");
  assert.equal(drawerEl.contains(panel.document.activeElement), true);
  exitOrder = [];
  panel.showError("bridge down");
  assert.deepEqual(exitOrder, ["notice-focus", "drawer-aria-hidden"], "showError must focus #panel-notice before hiding drawer");
  assert.equal(panel.document.activeElement, noticeEl);
  assert.equal(panel.get("panel").dataset.page, "");
  assert.equal(panel.get("panel-nav").hidden, true);
  assert.equal(panel.get("back").hidden, true);
  assert.equal(headerEl.inert, false);
  assert.equal(headerEl.hasAttribute("aria-hidden"), false);

  // Case B: reset() while modal drawer is open & focused
  panel.showThread();
  await panel.poll(panel.messages("again"));
  panel.get("drawer-toggle-btn").emit("click");
  assert.equal(drawerEl.contains(panel.document.activeElement), true);
  exitOrder = [];
  let resolveConnect;
  panel.reset(panel.messages("next"), () => new Promise(resolve => { resolveConnect = resolve; }));
  assert.deepEqual(exitOrder, ["notice-focus", "drawer-aria-hidden"], "reset must focus #panel-notice before hiding drawer");
  assert.equal(panel.document.activeElement, noticeEl);
  assert.equal(panel.get("panel").dataset.page, "");
  assert.equal(panel.get("panel-nav").hidden, true);
  assert.equal(panel.get("back").hidden, true);
  // Draft state (!grant.ticket) switches to home, reveals nav with prefs only (usage hidden)
  resolveConnect({ ticket: null });
  await new Promise(setImmediate);
  assert.equal(panel.get("panel").dataset.page, "home");
  assert.equal(panel.get("panel-nav").hidden, false);
  assert.equal(panel.get("usage-nav").hidden, true);
  assert.equal(panel.get("back").hidden, true);
});

function findHeadlessBrowser() {
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/microsoft-edge"];
  return candidates.find(p => fs.existsSync(p)) || null;
}

test("real Chromium DOM & computed styles for 2-row header, drawer isolation, and 719/720px pinned boundary", async t => {
  const browserBin = findHeadlessBrowser();
  if (!browserBin || typeof WebSocket !== "function") {
    t.skip("no local headless Chromium/Edge binary available");
    return;
  }

  const panelDir = path.join(root, "sidecars/codex_panel");
  const rawHtml = fs.readFileSync(path.join(panelDir, "index.html"), "utf8");
  const harnessScript = `
    window.__testMockState = {
      activeThreadId: "sub-1",
      etag: "e1",
      home: {
        currentThreadId: "sub-1",
        current: { threadId: "sub-1", name: "Very Long Subagent Thread Title That Must Ellipsize Cleanly At Narrow Widths", status: "running" },
        recent: [],
        defaults: { model: "gpt-6.2-sol", effort: "xhigh", serviceTier: "priority", openDesktop: false },
        selection: { model: null, effort: null, serviceTier: null },
      },
      sessions: [
        { threadId: "root-1", name: "Main Supervisor Thread", status: "idle", projectKey: "codex-supervisor", cwd: "D:/Desktop/pythonProject/codex-supervisor", isSubagent: false, updatedAt: new Date().toISOString() },
        { threadId: "sub-1", name: "Very Long Subagent Thread Title That Must Ellipsize Cleanly At Narrow Widths", status: "running", projectKey: "codex-supervisor", cwd: "D:/Desktop/pythonProject/very-long-workspace-folder-name", isSubagent: true, parentThreadId: "root-1", rootParentThreadId: "root-1", updatedAt: new Date().toISOString() },
      ],
      active: {
        meta: {
          threadId: "sub-1",
          name: "Very Long Subagent Thread Title That Must Ellipsize Cleanly At Narrow Widths",
          status: "running",
          cwd: "D:/Desktop/pythonProject/very-long-workspace-folder-name",
          model: "gpt-6.2-sol-preview-2026",
          serviceTier: "priority",
          serviceTierName: "Fast",
          sandbox: "danger-full-access",
          isSubagent: true,
          parentThreadId: "root-1",
          rootParentThreadId: "root-1",
        },
        contentVersion: "v1",
        messages: [{ id: "m1", side: "codex", text: "hello from real browser test" }],
      },
    };
    const panelApi = startPanel(async (name, args) => {
      if (name === "connect_panel") return { ticket: "t1", threadId: "sub-1" };
      if (name === "read_panel") return structuredClone(window.__testMockState);
      if (name === "model_catalog") return { models: [], configuredModel: "", configuredEffort: "", configuredServiceTier: "", serviceTiersKnown: false, catalogComplete: false };
      if (name === "read_usage") return { days: {}, periods: {} };
      if (name === "check_updates") {
        const rel = window.__testUpdateRelease || null;
        const ignored = Boolean(rel && rel.version === window.__testIgnoredVersion);
        if (window.__testCheckDelay) return window.__testCheckDelay;
        return { current: "1.5.0", next: (!ignored || args?.force) ? rel : null, ignored, release: rel };
      }
      if (name === "save_settings") {
        window.__testIgnoredVersion = args?.patch?.ignoredUpdateVersion || "";
        window.__testMockState.home.defaults.ignoredUpdateVersion = window.__testIgnoredVersion;
        return { ignoredUpdateVersion: window.__testIgnoredVersion };
      }
      return {};
    });
    window.__panelApi = panelApi;
    panelApi.reset();
  `;
  const testHtml = rawHtml
    .replace("<style><!-- STYLES --></style>", '<link rel="stylesheet" href="/styles.css">')
    .replaceAll("<!-- VERSION -->", "v1.5.1")
    .replace("<!-- REPOSITORY -->", "https://example.invalid")
    .replace("<script><!-- SCRIPTS --></script>", [
      '<script src="/vendor/markdown-it.js"></script>',
      '<script src="/reply.js"></script>',
      '<script src="/service-tier-ui.js"></script>',
      '<script src="/app.js"></script>',
      '<script src="/controls.js"></script>',
      '<script src="/view.js"></script>',
      `<script>${harnessScript}</script>`,
    ].join("\n"));

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    if (pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(testHtml);
      return;
    }
    if (pathname === "/vendor/markdown-it.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(gunzipSync(fs.readFileSync(path.join(panelDir, "vendor/markdown-it-15.0.3.js.gz"))));
      return;
    }
    if (pathname === "/mascot.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(fs.readFileSync(path.join(root, "assets/mascot.png")));
      return;
    }
    const rel = pathname.replace(/^\/+/, "");
    const target = path.resolve(panelDir, rel);
    if (!target.startsWith(panelDir + path.sep) || !fs.existsSync(target)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const ct = target.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8";
    res.writeHead(200, { "Content-Type": ct });
    res.end(fs.readFileSync(target));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const profileDir = fs.mkdtempSync(path.join(temp, "cdp-profile-"));
  const proc = spawn(browserBin, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--force-device-scale-factor=1",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let ws;
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => reject(new Error("timed out waiting for CDP endpoint: " + stderr)), 15_000);
      proc.stderr.on("data", chunk => {
        stderr += chunk.toString("utf8");
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      proc.once("exit", code => { clearTimeout(timer); reject(new Error(`browser exited (${code}): ${stderr}`)); });
    });

    const cdpPort = new URL(wsUrl).port;
    const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json());
    const pageTarget = targets.find(x => x.type === "page");
    assert.ok(pageTarget?.webSocketDebuggerUrl, "page target websocket URL missing");

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    let seq = 0;
    const pending = new Map();
    const events = new Map();
    let wsClosedError = null;
    const failAll = (reason) => {
      const err = reason instanceof Error ? reason : new Error(String(reason));
      wsClosedError = err;
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      pending.clear();
      for (const waiters of events.values()) {
        for (const w of waiters) {
          clearTimeout(w.timer);
          w.reject(err);
        }
        waiters.clear();
      }
      events.clear();
    };
    ws.addEventListener("close", () => failAll(new Error("CDP WebSocket closed unexpectedly")));
    ws.addEventListener("error", () => failAll(new Error("CDP WebSocket errored")));
    ws.addEventListener("message", ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method && events.has(msg.method)) {
        for (const w of [...events.get(msg.method)]) {
          clearTimeout(w.timer);
          events.get(msg.method).delete(w);
          w.resolve(msg.params);
        }
      }
    });
    const waitEvent = (method, timeoutMs = 10_000) => new Promise((resolve, reject) => {
      if (wsClosedError) return reject(wsClosedError);
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        events.get(method)?.delete(entry);
        reject(new Error(`timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      if (!events.has(method)) events.set(method, new Set());
      events.get(method).add(entry);
    });
    const send = (method, params = {}, timeoutMs = 10_000) => new Promise((resolve, reject) => {
      if (wsClosedError) return reject(wsClosedError);
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
    const evalJs = async (expression) => {
      const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || "Runtime.evaluate exception");
      return res.result?.value;
    };
    const setViewport = (width, height = 600) => send("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile: false,
    });

    await send("Page.enable");
    await setViewport(320, 600);
    await Promise.all([
      waitEvent("Page.loadEventFired"),
      send("Page.navigate", { url: `http://127.0.0.1:${port}/` }),
    ]);

    // Wait until thread view & chips have rendered
    await evalJs(`new Promise((resolve, reject) => {
      const start = Date.now();
      (function check() {
        const panel = document.getElementById("panel");
        const chips = document.querySelectorAll("#meta-chips .chip");
        if (panel?.dataset.page === "thread" && chips.length >= 4) return resolve(true);
        if (Date.now() - start > 8000) return reject(new Error("panel did not finish rendering"));
        setTimeout(check, 40);
      })();
    })`);

    // 1. 320px subagent long title, 2-row compact layout, unclipped back button focus, scrollable chips & specificity
    const narrow = await evalJs(`(() => {
      const header = document.getElementById("panel-header");
      const topbar = document.querySelector(".topbar");
      const brand = document.querySelector(".panel-brand");
      const row = document.querySelector(".session-row");
      const backBtn = document.getElementById("back");
      const backLabel = backBtn.querySelector(".back-label");
      const metaLeft = document.querySelector(".meta-left");
      const parentBtn = document.getElementById("parent-back-btn");
      const metaChips = document.getElementById("meta-chips");
      const wsChip = metaChips.querySelector(".chip-ws");
      const modelChip = metaChips.querySelector('.chip[title="模型"]');
      const wsText = wsChip.querySelector(".chip-text");
      const triggerTitle = document.getElementById("session-trigger-title");

      parentBtn.focus();
      const parentFocused = document.activeElement === parentBtn;
      const beforeLeft = parentBtn.getBoundingClientRect().left;
      metaChips.scrollLeft = 80;
      const afterLeft = parentBtn.getBoundingClientRect().left;

      const headerRect = header.getBoundingClientRect();
      const topbarRect = topbar.getBoundingClientRect();
      return {
        brandDisplay: getComputedStyle(brand).display,
        rowDisplay: getComputedStyle(row).display,
        backLabelDisplay: getComputedStyle(backLabel).display,
        backWidth: Math.round(backBtn.getBoundingClientRect().width),
        backHeight: Math.round(backBtn.getBoundingClientRect().height),
        headerHeight: Math.round(headerRect.height),
        topbarHeight: Math.round(topbarRect.height),
        headerOverflowX: header.scrollWidth > header.clientWidth,
        titleTruncated: triggerTitle.scrollWidth > triggerTitle.clientWidth,
        metaLeftOverflowX: getComputedStyle(metaLeft).overflowX,
        metaChipsOverflowX: getComputedStyle(metaChips).overflowX,
        metaChipsTabIndex: metaChips.getAttribute("tabindex"),
        metaChipsScrollable: metaChips.scrollWidth > metaChips.clientWidth,
        parentFocused,
        parentMovedOnScroll: beforeLeft !== afterLeft,
        parentVisible: parentBtn.getBoundingClientRect().width > 20,
        wsChipMaxWidth: getComputedStyle(wsChip).maxWidth,
        modelChipMaxWidth: getComputedStyle(modelChip).maxWidth,
        wsChipFlexShrink: getComputedStyle(wsChip).flexShrink,
        wsTextEllipsis: getComputedStyle(wsText).textOverflow,
      };
    })()`);

    assert.equal(narrow.brandDisplay, "none");
    assert.equal(narrow.rowDisplay, "flex");
    assert.equal(narrow.backLabelDisplay, "none");
    assert.equal(narrow.backWidth, 28);
    assert.equal(narrow.backHeight, 28);
    assert.ok(narrow.headerHeight <= 42 && narrow.topbarHeight <= 36, `expected compact 2-row header, got ${narrow.headerHeight}+${narrow.topbarHeight}`);
    assert.equal(narrow.headerOverflowX, false, "row 1 must not overflow horizontally at 320px");
    assert.equal(narrow.titleTruncated, true, "long subagent title should ellipsize cleanly");
    assert.equal(narrow.metaLeftOverflowX, "visible", "meta-left must not clip parent-back-btn focus ring");
    assert.equal(narrow.metaChipsOverflowX, "auto", "only meta-chips should scroll horizontally");
    assert.equal(narrow.metaChipsTabIndex, "0", "meta-chips scroll area must be keyboard reachable");
    assert.equal(narrow.metaChipsScrollable, true);
    assert.equal(narrow.parentFocused, true);
    assert.equal(narrow.parentMovedOnScroll, false, "parent-back-btn must stay fixed while chips scroll");
    assert.equal(narrow.parentVisible, true);
    assert.equal(narrow.wsChipMaxWidth, "96px", ".chip.chip-ws 96px cap must override .chip 112px cap at <=480px");
    assert.equal(narrow.modelChipMaxWidth, "112px");
    assert.equal(narrow.wsChipFlexShrink, "0", "chips must not shrink into unreadable slivers");
    assert.equal(narrow.wsTextEllipsis, "ellipsis");

    // 2. Narrow viewport (<720px): modal isolation & Escape focus restoration for BOTH openers
    await setViewport(420, 600);
    const modalCheck = await evalJs(`(() => {
      const header = document.getElementById("panel-header");
      const chatCol = document.getElementById("chat-column");
      const footer = document.getElementById("panel-footer");
      const drawer = document.getElementById("session-drawer");
      const trigger = document.getElementById("session-trigger");
      const toggle = document.getElementById("drawer-toggle-btn");

      trigger.focus();
      trigger.click();
      const openFromTrigger = {
        headerInert: header.inert,
        headerAriaHidden: header.getAttribute("aria-hidden"),
        chatInert: chatCol.inert,
        footerInert: footer.inert,
        focusInDrawer: drawer.contains(document.activeElement),
      };
      drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const afterEscTrigger = {
        activeId: document.activeElement?.id,
        headerInert: header.inert,
        headerAriaHidden: header.getAttribute("aria-hidden"),
      };

      toggle.focus();
      toggle.click();
      const openFromToggle = { focusInDrawer: drawer.contains(document.activeElement) };
      drawer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const afterEscToggle = { activeId: document.activeElement?.id };
      return { openFromTrigger, afterEscTrigger, openFromToggle, afterEscToggle };
    })()`);

    assert.equal(modalCheck.openFromTrigger.headerInert, true);
    assert.equal(modalCheck.openFromTrigger.headerAriaHidden, "true");
    assert.equal(modalCheck.openFromTrigger.chatInert, true);
    assert.equal(modalCheck.openFromTrigger.footerInert, true);
    assert.equal(modalCheck.openFromTrigger.focusInDrawer, true);
    assert.equal(modalCheck.afterEscTrigger.activeId, "session-trigger");
    assert.equal(modalCheck.afterEscTrigger.headerInert, false);
    assert.equal(modalCheck.afterEscTrigger.headerAriaHidden, null);
    assert.equal(modalCheck.openFromToggle.focusInDrawer, true);
    assert.equal(modalCheck.afterEscToggle.activeId, "drawer-toggle-btn");

    // 3. 720px pinned boundary (light & dark borders + header stays interactive) -> shrink to 719px
    await setViewport(720, 600);
    await evalJs(`window.dispatchEvent(new Event("resize"))`);
    const pinned720 = await evalJs(`(() => {
      const shell = document.getElementById("panel-shell");
      const header = document.getElementById("panel-header");
      const drawer = document.getElementById("session-drawer");
      document.getElementById("drawer-toggle-btn").click();
      document.getElementById("drawer-pin-btn").click();

      document.documentElement.removeAttribute("data-theme");
      const lightStyle = getComputedStyle(drawer);
      const lightBorder = { w: lightStyle.borderTopWidth, s: lightStyle.borderTopStyle, c: lightStyle.borderTopColor };

      document.documentElement.setAttribute("data-theme", "dark");
      const darkStyle = getComputedStyle(drawer);
      const darkBorder = { w: darkStyle.borderTopWidth, s: darkStyle.borderTopStyle, c: darkStyle.borderTopColor };

      return {
        isPinned: shell.classList.contains("is-pinned"),
        headerInert: header.inert,
        headerAriaHidden: header.getAttribute("aria-hidden"),
        lightBorder,
        darkBorder,
      };
    })()`);

    assert.equal(pinned720.isPinned, true);
    assert.equal(pinned720.headerInert, false, "pinned mode must keep top bar interactive");
    assert.equal(pinned720.headerAriaHidden, null);
    assert.equal(pinned720.lightBorder.w, "1px");
    assert.equal(pinned720.lightBorder.s, "solid");
    assert.equal(pinned720.darkBorder.w, "1px");
    assert.equal(pinned720.darkBorder.s, "solid");
    assert.notEqual(pinned720.lightBorder.c, pinned720.darkBorder.c, "light and dark pinned drawer top border colors should follow theme tokens");

    await setViewport(719, 600);
    await evalJs(`window.dispatchEvent(new Event("resize"))`);
    const unpinned719 = await evalJs(`(() => ({
      isPinned: document.getElementById("panel-shell").classList.contains("is-pinned"),
      isOpen: document.getElementById("session-drawer").classList.contains("is-open"),
      drawerInert: document.getElementById("session-drawer").inert,
      headerInert: document.getElementById("panel-header").inert,
    }))()`);
    assert.equal(unpinned719.isPinned, false);
    assert.equal(unpinned719.isOpen, false);
    assert.equal(unpinned719.drawerInert, true);
    assert.equal(unpinned719.headerInert, false);

    // 4. Real native <dialog> update UX in Settings: manual check opens dialog, #open-update visible & focusable,
    //    real Escape closes & restores focus to #check-update, ignore + direct reopen disables ignore button, clear()/reset() closes open dialog & drops in-flight check
    const updateOpen = await evalJs(`(async () => {
      document.getElementById("prefs-nav").click();
      const checkBtn = document.getElementById("check-update");
      const openBtn = document.getElementById("open-update");
      const dialog = document.getElementById("update-dialog");
      const hiddenInitially = openBtn.hidden && getComputedStyle(openBtn).display === "none";

      window.__testUpdateRelease = {
        version: "1.5.1",
        notesUrl: "https://github.com/cxgit12138/codex-supervisor/releases/tag/v1.5.1",
        zipUrl: "https://github.com/cxgit12138/codex-supervisor/releases/download/v1.5.1/codex-supervisor.zip",
      };
      // Delay manual check across multiple render frames so Chromium runs disabled-element focus fixup
      window.__testCheckDelay = new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          window.__testCheckDelay = null;
          resolve({ current: "1.5.0", next: window.__testUpdateRelease, ignored: false, release: window.__testUpdateRelease });
        }));
      });
      checkBtn.focus();
      await checkBtn.onclick();
      return {
        hiddenInitially,
        openedOnCheck: dialog.open,
        openBtnVisible: !openBtn.hidden && getComputedStyle(openBtn).display !== "none" && openBtn.tabIndex >= 0,
      };
    })()`);
    assert.equal(updateOpen.hiddenInitially, true);
    assert.equal(updateOpen.openedOnCheck, true);
    assert.equal(updateOpen.openBtnVisible, true);

    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    // Chromium queues the native close event after Escape. Wait for its focus handler before inspecting it.
    await evalJs(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 2000;
      (function check() {
        if (!document.getElementById("update-dialog").open && document.activeElement === document.getElementById("check-update")) return resolve(true);
        if (Date.now() >= deadline) return reject(new Error("update dialog did not restore focus"));
        setTimeout(check, 20);
      })();
    })`);

    const updateUx = await evalJs(`(async () => {
      const checkBtn = document.getElementById("check-update");
      const openBtn = document.getElementById("open-update");
      const footerBtn = document.getElementById("update-button");
      const dialog = document.getElementById("update-dialog");
      const ignoreBtn = document.getElementById("ignore-update");

      const closedOnEsc = !dialog.open;
      const focusReturnedToCheck = document.activeElement === checkBtn;

      openBtn.focus();
      const openBtnFocused = document.activeElement === openBtn;
      openBtn.click();
      const reopened = dialog.open;

      // Ignore version, then immediately reopen via #open-update
      await ignoreBtn.onclick();
      const afterIgnoreClosed = !dialog.open;
      const footerHiddenAfterIgnore = footerBtn.hidden;
      openBtn.click();
      const reopenedAfterIgnore = dialog.open;
      const ignoreDisabledAfterReopen = ignoreBtn.disabled && ignoreBtn.textContent === "已忽略本版本";

      // Trigger an in-flight manual check while dialog is open, then reset() (clear())
      let resolvePending;
      window.__testCheckDelay = new Promise(r => { resolvePending = r; });
      const pendingManual = checkBtn.onclick();
      window.__panelApi.reset();
      const closedOnReset = !dialog.open && openBtn.hidden;
      resolvePending({ current: "1.5.0", next: window.__testUpdateRelease, ignored: false });
      await pendingManual;
      const stayedClosedAfterStale = !dialog.open;

      return {
        closedOnEsc, focusReturnedToCheck, openBtnFocused, reopened,
        afterIgnoreClosed, footerHiddenAfterIgnore, reopenedAfterIgnore, ignoreDisabledAfterReopen,
        closedOnReset, stayedClosedAfterStale,
      };
    })()`);

    assert.equal(updateUx.closedOnEsc, true);
    assert.equal(updateUx.focusReturnedToCheck, true);
    assert.equal(updateUx.openBtnFocused, true);
    assert.equal(updateUx.reopened, true);
    assert.equal(updateUx.afterIgnoreClosed, true);
    assert.equal(updateUx.footerHiddenAfterIgnore, true);
    assert.equal(updateUx.reopenedAfterIgnore, true);
    assert.equal(updateUx.ignoreDisabledAfterReopen, true);
    assert.equal(updateUx.closedOnReset, true);
    assert.equal(updateUx.stayedClosedAfterStale, true);
  } finally {
    try { ws?.close(); } catch {}
    try {
      const exited = proc.exitCode !== null ? Promise.resolve() : once(proc, "exit");
      proc.kill();
      await Promise.race([exited, new Promise(r => setTimeout(r, 2000))]);
    } catch {}
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
  }
});

test("manual update check races, visit tokens, cross-conversation sync, and save guards", async () => {
  const html = fs.readFileSync(path.join(root, "sidecars/codex_panel/index.html"), "utf8");
  assert.match(html, /id="check-update"[^>]*>检查更新<\/button><button id="open-update" type="button" hidden>查看更新<\/button>/);

  const elements = new Map();
  const dialogCloseListeners = [];
  let modalShows = 0;
  let deferCloseEvents = false;
  const queuedCloseEvents = [];
  function flushCloseEvents() {
    while (queuedCloseEvents.length) queuedCloseEvents.shift()();
  }
  function get(id) {
    if (!elements.has(id)) {
      const listeners = new Map();
      const el = {
        id, hidden: false, disabled: false, open: false, textContent: "", href: "", dataset: {},
        style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        contains: () => false,
        addEventListener(type, fn) {
          listeners.set(type, fn);
          if (id === "update-dialog" && type === "close") dialogCloseListeners.push(fn);
        },
        setAttribute() {}, removeAttribute() {},
        focus() { documentMock.activeElement = this; },
        showModal() { if (this.open) throw new Error("already open"); this.open = true; modalShows++; },
        close() {
          if (!this.open) return;
          this.open = false;
          const fire = () => listeners.get("close")?.();
          if (id === "update-dialog" && deferCloseEvents) queuedCloseEvents.push(fire);
          else fire();
        },
      };
      elements.set(id, el);
    }
    return elements.get(id);
  }
  const documentMock = { getElementById: get, hidden: false, activeElement: null, addEventListener() {} };
  get("version").textContent = "v1.5.0";
  get("update-button").hidden = true;
  get("open-update").hidden = true;

  const relA = {
    version: "1.5.1",
    notesUrl: "https://github.com/cxgit12138/codex-supervisor/releases/tag/v1.5.1",
    zipUrl: "https://github.com/cxgit12138/codex-supervisor/releases/download/v1.5.1/codex-supervisor.zip",
  };
  const relB = {
    version: "1.5.2",
    notesUrl: "https://github.com/cxgit12138/codex-supervisor/releases/tag/v1.5.2",
    zipUrl: "https://github.com/cxgit12138/codex-supervisor/releases/download/v1.5.2/codex-supervisor.zip",
  };
  let savedIgnored = "";
  let checkHandler;
  let saveHandler;
  let readHandler;
  let refreshFn;
  let scheduledTimers = [];
  const checkCalls = [];
  const saveCalls = [];
  const readEtags = [];
  const ctx = vm.createContext({
    document: documentMock,
    window: { addEventListener() {} },
    AbortController,
    clearTimeout(id) { scheduledTimers = scheduledTimers.filter(t => t.id !== id); },
    setTimeout(fn) {
      const id = scheduledTimers.length + 1;
      scheduledTimers.push({ id, fn });
      return id;
    },
    chatRenderer: (_select, refresh) => {
      refreshFn = refresh;
      return Object.assign(() => {}, { refreshLayout() {}, closeTransientDrawer() {} });
    },
    panelControls: () => ({ update() {}, reset() {}, loadModels() {}, draft() {} }),
    renderUsage() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/view.js"), "utf8"), ctx);

  const panel = ctx.startPanel(async (name, args = {}) => {
    if (name === "connect_panel") return { ticket: "t1", threadId: null };
    if (name === "read_panel") {
      readEtags.push(args.etag ?? null);
      if (readHandler) return readHandler(args);
      const currentEtag = "etag-" + savedIgnored;
      if (args.etag && args.etag === currentEtag) return { unchanged: true };
      return {
        activeThreadId: null, etag: currentEtag, sessions: [], active: null,
        home: { currentThreadId: null, defaults: { ignoredUpdateVersion: savedIgnored } },
      };
    }
    if (name === "save_settings") {
      saveCalls.push(args.patch?.ignoredUpdateVersion);
      if (saveHandler) return saveHandler(args);
      savedIgnored = args.patch?.ignoredUpdateVersion || "";
      return { ignoredUpdateVersion: savedIgnored };
    }
    if (name === "check_updates") {
      checkCalls.push(Boolean(args.force));
      if (checkHandler) return checkHandler(args);
      const ignored = savedIgnored === relA.version;
      return { current: "1.5.0", next: (!ignored || args.force) ? relA : null, ignored, release: relA };
    }
    return {};
  });

  // 0a. P1: Freshly opened panel with ignored version -> background response arrives FIRST, then cross-conv un-ignores -> silently reveals buttons
  savedIgnored = "1.5.1";
  checkHandler = () => Promise.resolve({ current: "1.5.0", next: null, ignored: true, release: relA });
  panel.reset();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(modalShows, 0);
  assert.equal(get("update-button").hidden, true);
  assert.equal(get("open-update").hidden, false);
  assert.equal(get("update-status").textContent, "已忽略 v1.5.1");
  savedIgnored = "";
  await refreshFn();
  assert.equal(modalShows, 0, "cross-conversation un-ignore must remain silent");
  assert.equal(get("update-button").hidden, false);
  assert.equal(get("open-update").hidden, false);
  assert.equal(get("update-status").textContent, "发现 v1.5.1");

  // 0b. P1: Freshly opened panel with ignored version -> cross-conv un-ignore poll arrives BEFORE delayed background check resolves
  let resolveBgIgnored;
  savedIgnored = "1.5.1";
  checkHandler = () => new Promise(r => { resolveBgIgnored = r; });
  panel.reset();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  savedIgnored = "";
  await refreshFn();
  resolveBgIgnored({ current: "1.5.0", next: null, ignored: true, release: relA });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(modalShows, 0, "delayed background check + reconcile must stay silent");
  assert.equal(get("update-button").hidden, false);
  assert.equal(get("open-update").hidden, false);
  assert.equal(get("update-status").textContent, "发现 v1.5.1");

  // 1. In-flight startup background check must NOT block manual check, and late background response must NOT overwrite manual result
  let resolveBg;
  checkCalls.length = 0;
  savedIgnored = "";
  checkHandler = (args) => {
    if (!args.force) return new Promise(r => { resolveBg = r; });
    return Promise.resolve({ current: "1.5.0", next: relA, ignored: false, release: relA });
  };
  panel.reset();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.deepEqual(checkCalls, [false]);
  assert.equal(get("check-update").disabled, false, "background check must not disable manual button");
  get("prefs-nav").onclick();
  await get("check-update").onclick();
  assert.deepEqual(checkCalls, [false, true]);
  assert.equal(modalShows, 1);
  assert.equal(get("update-dialog").open, true);
  // Delayed background response saying no update arrives late -> must be discarded
  resolveBg({ current: "1.5.0", next: null, ignored: false, release: null });
  await new Promise(setImmediate);
  assert.equal(get("update-button").hidden, false);
  assert.equal(get("open-update").hidden, false);
  assert.equal(get("update-status").textContent, "发现 v1.5.1");
  get("update-dialog").close();
  assert.equal(documentMock.activeElement, get("check-update"), "closing modal opened by manual check returns focus to #check-update");

  // 2. Leaving Settings and returning before old manual check finishes must NOT pop dialog on second visit
  let resolveVisit1;
  checkHandler = () => new Promise(r => { resolveVisit1 = r; });
  const visit1Check = get("check-update").onclick();
  get("back").onclick(); // leave prefs -> home
  get("prefs-nav").onclick(); // return to prefs (visit #2)
  resolveVisit1({ current: "1.5.0", next: relA, ignored: false, release: relA });
  await visit1Check;
  assert.equal(modalShows, 1, "stale manual check from previous Settings visit must not auto-open modal");
  assert.equal(get("open-update").hidden, false);

  // 3. ABA transition (ignored A -> un-ignored A between polls during manual check) reconciles via etag-free refresh
  savedIgnored = "";
  await refreshFn();
  readEtags.length = 0;
  checkHandler = () => Promise.resolve({ current: "1.5.0", next: relA, ignored: true, release: relA });
  await get("check-update").onclick();
  await new Promise(setImmediate);
  assert.equal(readEtags.includes(null), true, "mismatch between check_updates and local ignoredVersion must trigger etag-free reconcile");
  assert.equal(get("update-button").hidden, false, "authoritative un-ignored server state must win after ABA check");
  assert.equal(get("update-status").textContent, "发现 v1.5.1");
  assert.equal(get("ignore-update").disabled, false);
  get("update-dialog").close();

  // 4. Late save_settings(A) ACK after poll already synced ignored=B must NOT revert ignoredVersion to A or get stuck on unchanged:true
  let resolveSaveA;
  saveCalls.length = 0;
  saveHandler = () => new Promise(r => { resolveSaveA = r; });
  get("open-update").onclick();
  const savingA = get("ignore-update").onclick();
  assert.equal(get("ignore-update").disabled, true);
  // Close & reopen A while save is in-flight
  get("update-dialog").close();
  get("open-update").onclick();
  assert.equal(get("ignore-update").disabled, true, "reopening dialog during in-flight save must stay disabled");
  await get("ignore-update").onclick();
  assert.equal(saveCalls.length, 1, "duplicate click during in-flight save must be ignored");
  // Manual check discovers and opens B while A's save is still in-flight; meanwhile server has ignored B
  get("update-dialog").close();
  checkHandler = () => Promise.resolve({ current: "1.5.0", next: relB, ignored: false, release: relB });
  await get("check-update").onclick();
  assert.equal(get("update-dialog").open, true);
  assert.equal(get("latest-version").textContent, "v1.5.2");
  savedIgnored = "1.5.2";
  await refreshFn();
  assert.equal(get("update-dialog").open, false, "syncing ignore for B closes B dialog");
  assert.equal(get("update-button").hidden, true);
  // Now late A save ACK arrives -> server STILL has 1.5.2; must NOT revert to 1.5.1 and re-show B!
  readEtags.length = 0;
  resolveSaveA({ ignoredUpdateVersion: "1.5.1" });
  await savingA;
  await new Promise(setImmediate);
  assert.equal(readEtags.includes(null), true, "save completion must trigger etag-free reconcile");
  assert.equal(get("update-button").hidden, true, "late A save must not clobber authoritative ignored B and resurface B button");
  assert.equal(get("update-status").textContent, "已忽略 v1.5.2");

  // 5. Reverse ABA (ignored A -> un-ignored -> ignored A while manual check gets intermediate ignored:false):
  //    reconcile BEFORE showModal keeps dialog open with disabled ignore button
  savedIgnored = "1.5.1";
  await refreshFn();
  checkHandler = () => Promise.resolve({ current: "1.5.0", next: relA, ignored: false, release: relA });
  await get("check-update").onclick();
  assert.equal(get("update-dialog").open, true, "reverse ABA must keep newly opened dialog open after reconciling");
  assert.equal(get("ignore-update").disabled, true);
  assert.equal(get("ignore-update").textContent, "已忽略本版本");
  get("update-dialog").close();

  // 6. Manual check in-flight while user switches to usage and opens dialog from footer ->
  //    when check returns ignored:true, already-open dialog's ignore button must disable immediately
  savedIgnored = "";
  await refreshFn();
  checkHandler = () => Promise.resolve({ current: "1.5.0", next: relA, ignored: false, release: relA });
  await get("check-update").onclick();
  get("update-dialog").close();
  let resolveUsageRace;
  checkHandler = () => new Promise(r => { resolveUsageRace = r; });
  const usageRaceCheck = get("check-update").onclick();
  get("usage-nav").onclick();
  get("update-button").onclick();
  assert.equal(get("update-dialog").open, true);
  assert.equal(get("ignore-update").disabled, false);
  savedIgnored = "1.5.1";
  resolveUsageRace({ current: "1.5.0", next: relA, ignored: true, release: relA });
  await usageRaceCheck;
  assert.equal(get("update-dialog").open, false, "authoritative cross-conversation ignore closes dialog opened from un-ignored footer");
  assert.equal(get("update-button").hidden, true);
  get("open-update").onclick();
  assert.equal(get("update-dialog").open, true);
  assert.equal(get("ignore-update").disabled, true, "reopening dialog reflects authoritative ignored state");
  assert.equal(get("ignore-update").textContent, "已忽略本版本");
  get("update-dialog").close();

  // 7. Deferred async close event from A firing AFTER B already opened must NOT clobber B's focus return target
  savedIgnored = "";
  await refreshFn();
  get("prefs-nav").onclick();
  deferCloseEvents = true;
  get("open-update").onclick();
  get("update-dialog").close(); // queues async close event for A
  checkHandler = () => Promise.resolve({ current: "1.5.0", next: relB, ignored: false, release: relB });
  await get("check-update").onclick(); // opens B with returnTarget = #check-update BEFORE A's close fires
  flushCloseEvents(); // fires stale A close while B is open -> must be skipped!
  assert.equal(get("update-dialog").open, true);
  deferCloseEvents = false;
  get("update-dialog").close(); // closes B -> must return focus to #check-update (not #open-update!)
  assert.equal(documentMock.activeElement, get("check-update"));

  // 8. Calibration refresh superseded by manual "立即刷新" must wait for the successor snapshot before opening dialog
  savedIgnored = "1.5.1";
  await refreshFn();
  let readAttempt = 0;
  let resolveFirstRead, resolveSecondRead;
  readHandler = () => {
    readAttempt++;
    if (readAttempt === 1) return new Promise(r => { resolveFirstRead = r; });
    return new Promise(r => { resolveSecondRead = r; });
  };
  checkHandler = () => Promise.resolve({ current: "1.5.0", next: relA, ignored: false, release: relA });
  const supersededCheck = get("check-update").onclick();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(readAttempt, 1);
  assert.equal(get("update-dialog").open, false, "dialog must wait for authoritative reconcile before opening");
  // Supersede calibration read with a manual refresh
  const manualRefresh = refreshFn();
  resolveFirstRead({
    activeThreadId: null, etag: "etag-stale", sessions: [], active: null,
    home: { currentThreadId: null, defaults: { ignoredUpdateVersion: "" } },
  });
  await new Promise(setImmediate);
  assert.equal(get("update-dialog").open, false, "superseded refresh must not prematurely open dialog");
  resolveSecondRead({
    activeThreadId: null, etag: "etag-1.5.1", sessions: [], active: null,
    home: { currentThreadId: null, defaults: { ignoredUpdateVersion: "1.5.1" } },
  });
  await Promise.all([manualRefresh, supersededCheck]);
  assert.equal(get("update-dialog").open, true);
  assert.equal(get("ignore-update").disabled, true);
  assert.equal(get("ignore-update").textContent, "已忽略本版本");
  get("update-dialog").close();

  // 9. Calibration refresh encountering PANEL_RETRYABLE must wait for retry before opening dialog
  readHandler = null;
  savedIgnored = "1.5.1";
  await refreshFn();
  let retryCount = 0;
  scheduledTimers = [];
  readHandler = () => {
    retryCount++;
    if (retryCount === 1) return Promise.reject(Object.assign(new Error("busy"), { code: "PANEL_RETRYABLE" }));
    return Promise.resolve({
      activeThreadId: null, etag: "etag-1.5.1", sessions: [], active: null,
      home: { currentThreadId: null, defaults: { ignoredUpdateVersion: "1.5.1" } },
    });
  };
  const retryCheck = get("check-update").onclick();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(retryCount, 1);
  assert.equal(get("update-dialog").open, false, "PANEL_RETRYABLE must delay auto-open until retry lands");
  assert.ok(scheduledTimers.length > 0, "retry timer must be scheduled");
  const retryTimer = scheduledTimers.pop();
  await retryTimer.fn();
  await retryCheck;
  assert.equal(get("update-dialog").open, true);
  assert.equal(get("ignore-update").disabled, true);
  assert.equal(get("ignore-update").textContent, "已忽略本版本");
  get("update-dialog").close();
});

test("plugin logo asset is valid PNG and mascot binary asset is served cleanly by real sidecar server", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
  assert.equal(manifest.logo, "assets/logo.png");
  const expectedLogo = fs.readFileSync(path.join(root, manifest.logo));
  assert.deepEqual([...expectedLogo.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "assets/logo.png must have valid PNG header");
  const expectedMascot = fs.readFileSync(path.join(root, "assets/mascot.png"));
  const expectedVer = "v" + manifest.version;

  const rendered = renderSidecarHtml();
  assert.ok(!rendered.includes("<!-- VERSION -->"), "all <!-- VERSION --> placeholders must be substituted");
  assert.match(rendered, new RegExp(`class="about-version">${expectedVer.replace(/\./g, "\\.")}<\\/span>`));
  assert.match(rendered, new RegExp(`id="version">${expectedVer.replace(/\./g, "\\.")}<\\/span>`));
  assert.match(rendered, /<b class="panel-brand">Codex Supervisor<\/b>/);
  assert.match(rendered, /class="about-mascot"[^>]*src="\/mascot\.png"/);

  // Boot real sidecar HTTP server on an ephemeral port in an isolated temp state dir
  const probe = http.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(r => probe.close(r));

  const isolatedState = fs.mkdtempSync(path.join(os.tmpdir(), "cs-asset-test-"));
  const env = {
    ...process.env,
    ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
    ANTIGRAVITY_SIDECAR_UI_TOKEN: "test-ui-token",
    CODEX_BRIDGE_STATE_DIR: isolatedState,
    CODEX_SUPERVISOR_STATE_DIR: isolatedState,
  };
  delete env.ANTIGRAVITY_CONVERSATION_ID;

  const child = spawn(process.execPath, [path.join(root, "sidecars/codex_panel/main.mjs")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.on("data", () => {});
  child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });

  try {
    let ready = false;
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`sidecar exited early (code=${child.exitCode}, signal=${child.signalCode}): ${stderr}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        if (res.status === 200) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, `sidecar server did not start in time: ${stderr}`);

    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(!htmlText.includes("<!-- VERSION -->"), "served HTML must substitute every VERSION placeholder");
    assert.match(htmlText, new RegExp(`class="about-version">${expectedVer.replace(/\./g, "\\.")}<\\/span>`));
    assert.match(htmlText, new RegExp(`id="version">${expectedVer.replace(/\./g, "\\.")}<\\/span>`));

    const mascotRes = await fetch(`http://127.0.0.1:${port}/mascot.png`);
    assert.equal(mascotRes.status, 200);
    assert.equal(mascotRes.headers.get("content-type"), "image/png");
    const mascotBuf = Buffer.from(await mascotRes.arrayBuffer());
    assert.deepEqual([...mascotBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "/mascot.png must preserve valid PNG binary header");
    assert.ok(mascotBuf.equals(expectedMascot), "/mascot.png response must match assets/mascot.png byte-for-byte");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit").catch(() => {});
    }
    fs.rmSync(isolatedState, { recursive: true, force: true });
  }
});
