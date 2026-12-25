import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFile, execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPanelAccess, matchesPanelOwner } from "../skills/codex-supervisor/scripts/panel-access.mjs";
import { modelServiceTiers, normalizeServiceTierForModel, extractUpstreamServiceTier, isValidServiceTierString,
  validateSelection } from "../lib/service-tier.mjs";
import { readUsage } from "../lib/usage.mjs";
import { threadOwnerFile } from "../lib/thread-ownership.mjs";
import { createUpdateChecker, pluginVersion, repositoryUrl } from "../lib/update.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-panel-test-"));
const stateDir = path.join(temp, "state");
const configDir = path.join(temp, "config");
const settingsFile = path.join(configDir, "codex-supervisor", "settings.json");
const rpcLog = path.join(temp, "rpc.jsonl");
process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
process.env.CODEX_HOME = path.join(temp, "codex");
process.env.CODEX_SQLITE_HOME = process.env.CODEX_HOME;
process.env.CODEX_STATE_DB = "";
process.env.AGY_CONFIG_DIR = configDir;
const nativeFetch = globalThis.fetch;
let latestTag = "v1.5.9";
globalThis.fetch = (url, options) => String(url).startsWith("https://api.github.com/") ?
  Promise.resolve(Response.json([{ tag_name: latestTag }])) : nativeFetch(url, options);
const { ALLOWED_SIDECAR_TOOLS, handleSidecarTool, renderSidecarHtml, resetSidecarStateForTest } = await import("../sidecars/codex_panel/main.mjs");
async function callSidecar(owner, name, args = {}) {
  try {
    const structuredContent = await handleSidecarTool({ name, args, conversationId: owner || "" });
    return { content: [], structuredContent };
  } catch (err) {
    return {
      content: [{ type: "text", text: err?.message || "面板请求失败。" }],
      isError: true,
      ...(err?.code ? { _meta: { code: err.code } } : {}),
    };
  }
}
const tool = (name, args = {}) => callSidecar("", name, args);
const paneTool = (owner, name, args = {}) => callSidecar(owner, name, args);
async function result(name, args) {
  const output = await tool(name, args);
  assert.equal(output.isError, undefined, output.content[0]?.text);
  return output.structuredContent;
}
const rpcCalls = method => fs.readFileSync(rpcLog, "utf8").trim().split("\n").map(line => JSON.parse(line))
  .filter(call => call.method === method).map(call => call.params);
after(() => {
  globalThis.fetch = nativeFetch;
  fs.rmSync(temp, { recursive: true, force: true });
});

test("panel ticket is limited to one owner and its anchor generation", () => {
  const owners = new Map([
    ["thread-a", { ownerConversationId: "a", ownerGen: 1 }],
    ["thread-b", { ownerConversationId: "b", ownerGen: 2 }],
  ]);
  const identities = new Map(Array.from(owners.keys(), id => [id, { kind: "managed_root" }]));
  let now = 100;
  const access = createPanelAccess(owners, identities, () => now);
  const ticket = access.issue("a", "thread-a");
  assert.deepEqual(access.scope(ticket).threadIds, ["thread-a"]);
  assert.throws(() => access.issue("b", "thread-a"), { statusCode: 403 });
  assert.throws(() => access.scope(ticket, "thread-b"), { statusCode: 403 });
  identities.set("thread-b", { kind: "managed_root", sourceVerified: false });
  assert.throws(() => access.issue("b", "thread-b"), { statusCode: 403 });
  owners.set("thread-a", { ownerConversationId: "a", ownerGen: 3 });
  assert.throws(() => access.scope(ticket), { statusCode: 403 });
  const fresh = access.issue("a", "thread-a");
  now += 8 * 60 * 60 * 1000;
  assert.throws(() => access.scope(fresh), { statusCode: 403 });
});

test("sidecar advertises one local panel and an anonymous open does not disclose a thread", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "sidecars", "codex_panel", "sidecar.json"), "utf8"));
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.ui_config.views.filter(v => v.entrypoint === "SIDECAR_UI_ENTRYPOINT_AUX_PANE").length, 1);
  assert.equal(manifest.ui_config.views[0].show_in_toolbar, true);
  assert.deepEqual((await result("connect_panel", {})), { ticket: null, threadId: null });
  assert.equal((await tool("connect_panel", { conversationId: "a" })).isError, true);
  assert.equal((await tool("read_panel")).isError, true);
  const html = renderSidecarHtml();
  assert.match(html, /src="\/preload\.js"/);
  assert.match(html, /src="\/transport\.js"/);
  assert.doesNotMatch(html, /ext-apps|usercontent\.goog/i);
  assert.equal(fs.existsSync(path.join(root, "sidecars", "codex_panel", "sidecar.json")), true);
  assert.equal(fs.existsSync(path.join(root, "mcp_config.json")), false);
  assert.equal(fs.existsSync(path.join(root, "mcp")), false);
});

test("an old response cannot render after a view reset", async () => {
  const elements = new Map();
  const document = {
    hidden: false, addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    },
  };
  const seen = [], pending = [], connections = [];
  const context = vm.createContext({
    document, window: { addEventListener() {} }, AbortController,
    chatRenderer: () => state => seen.push(state.activeThreadId),
    panelControls: () => ({ update() {}, loadModels() {}, reset() {} }),
    setTimeout: () => 1, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/view.js"), "utf8"), context);
  const panel = context.startPanel((name, args, signal) => {
    if (name === "connect_panel") {
      connections.push(args);
      return Promise.resolve(args.ticket ? { ticket: args.ticket } : { ticket: "host-grant", threadId: "bound" });
    }
    return new Promise(resolve => pending.push({ args, signal, resolve }));
  });
  panel.reset("old");
  await new Promise(setImmediate);
  document.getElementById("usage-periods").textContent = "Old usage";
  panel.reset("new");
  await new Promise(setImmediate);
  assert.equal(document.getElementById("usage-periods").textContent, "");
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].args.threadId, null);
  assert.equal(pending[1].args.etag, undefined);
  pending[0].resolve({ activeThreadId: "old-thread", home: {} });
  pending[1].resolve({ activeThreadId: "new-thread", home: {} });
  await new Promise(setImmediate);
  assert.ok(!seen.includes("old-thread"));
  assert.equal(seen.at(-1), "new-thread");
  panel.reset();
  await new Promise(setImmediate);
  assert.deepEqual(Object.keys(connections.at(-1)), []);
  assert.equal(pending.at(-1).args.ticket, "host-grant");
  assert.equal(pending.at(-1).args.threadId, "bound");
  pending.at(-1).resolve({ activeThreadId: "bound", home: {} });
  await new Promise(setImmediate);
  assert.equal(seen.at(-1), "bound");
});

test("sidecar transport boots immediately, syncs theme changes, and propagates structured errors", async () => {
  let themeColor = "rgb(248, 250, 252)";
  let observerCb;
  const resets = [];
  const docEl = { dataset: {}, appendChild() {} };
  let capturedCall;
  const context = vm.createContext({
    URLSearchParams,
    document: {
      documentElement: docEl,
      createElement() { return { style: {}, remove() {} }; },
    },
    getComputedStyle: () => ({ getPropertyValue: () => themeColor, color: themeColor }),
    MutationObserver: class {
      constructor(cb) { observerCb = cb; }
      observe() {}
    },
    window: {
      location: { search: "?conversationId=conv-a" },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      sidecar: {
        conversationId: "conv-a",
        fetch: async () => ({ ok: false, status: 403, json: async () => ({ isError: true, error: "invalid ticket" }) }),
      },
    },
    startPanel: (call) => {
      capturedCall = call;
      return { reset: ticket => resets.push(ticket) };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/transport.js"), "utf8"), context);
  assert.equal(resets.length, 1);
  assert.equal(resets[0], undefined);
  assert.equal(docEl.dataset.theme, "light");
  themeColor = "rgb(15, 23, 42)";
  observerCb();
  assert.equal(docEl.dataset.theme, "dark");
  await assert.rejects(() => capturedCall("read_panel", {}), /invalid ticket/);
});

test("home controls follow the bound model and clear previous conversation data", async () => {
  const elements = new Map();
  const element = () => ({
    textContent: "", children: [], dataset: {}, classList: { add() {}, remove() {} },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.textContent = ""; this.children = items; },
  });
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const context = vm.createContext({
    document: { getElementById, createElement: element }, Option: class {}, clearTimeout, setTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/service-tier-ui.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/controls.js"), "utf8"), context);
  const models = [
    { id: "gpt-6.2-sol", supportedReasoningEfforts: ["max"] },
    { id: "gpt-6.2-astra", supportedReasoningEfforts: ["ultra"] },
  ];
  let saved;
  const controls = context.panelControls(async (tool, args) => {
    if (tool === "model_catalog") return { models, configuredModel: "gpt-6.2-sol" };
    assert.equal(tool, "save_session");
    saved = args;
    return { selection: {} };
  }, () => {}, () => {});
  const session = { threadId: "th-a", name: "owner a", cwd: "/old/work", model: "gpt-6.2-astra", effort: "ultra" };
  controls.update({ current: session, recent: [session], defaults: { model: "gpt-6.2-sol", effort: "" },
    selection: { model: "gpt-6.2-sol", effort: "max" } });
  assert.equal(getElementById("current-name").textContent, "owner a");
  assert.equal(getElementById("recent").children.length, 1);
  await controls.loadModels();
  const picker = getElementById("session-model");
  picker.value = "";
  await picker.onchange({ target: picker });
  assert.equal(saved.threadId, "th-a");
  assert.equal(saved.patch.model, "");
  assert.equal(saved.patch.effort, "");
  controls.reset();
  assert.equal(getElementById("current-name").textContent, "");
  assert.equal(getElementById("current-meta").textContent, "");
  assert.equal(getElementById("recent").children.length, 0);
  controls.draft();
  assert.equal(getElementById("binding-badge").textContent, "草稿");
  assert.equal(getElementById("session-model").disabled, true);
  assert.equal(getElementById("session-hint").hidden, true);
  controls.update({ current: session, recent: [], defaults: {}, selection: {} });
  assert.equal(getElementById("binding-badge").textContent, "已绑定");
  assert.equal(getElementById("session-hint").hidden, false);
});

async function withBridge(run, options = {}) {
  for (const dir of [stateDir, configDir, process.env.CODEX_HOME, rpcLog]) fs.rmSync(dir, { recursive: true, force: true });
  const env = { ...process.env, CODEX_BIN: process.execPath, MOCK_PANEL_RPC_LOG: rpcLog, ...options };
  const scripts = path.join(root, "skills/codex-supervisor/scripts");
  let child, done;
  async function start(extraEnv) {
    child = spawn(process.execPath, [path.join(scripts, "bridge-daemon.mjs")], {
      env: { ...env, ...extraEnv }, cwd: path.join(root, "tests/fixtures"), stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
    });
    done = once(child, "exit");
    await Promise.race([once(child.stdout, "data"), done.then(() => { throw new Error("Bridge exited before ready"); })]);
  }
  function cli(owner, ...args) {
    return JSON.parse(execFileSync(process.execPath, [path.join(scripts, "codex-ctl.mjs"), ...args], {
      env: { ...env, ANTIGRAVITY_CONVERSATION_ID: owner }, encoding: "utf8", windowsHide: true, timeout: 15000,
    }));
  }
  async function stop() {
    const discovery = path.join(stateDir, "daemon.json");
    if (child.exitCode === null && fs.existsSync(discovery)) {
      assert.equal(JSON.parse(fs.readFileSync(discovery)).pid, child.pid);
      cli("", "stop");
    } else if (child.exitCode === null) child.kill();
    await done;
  }
  async function restart(afterStop = () => {}, extraEnv) {
    await stop();
    afterStop();
    await start(extraEnv);
  }
  try {
    await start();
    await run(cli, restart);
  } finally {
    await stop();
  }
}

const tierScenarioFile = path.join(temp, "tier-scenario.json");
function withTierBridge(run) {
  fs.writeFileSync(tierScenarioFile, "[]");
  return withBridge(run, { MOCK_TIER_SCENARIO: tierScenarioFile });
}
function scriptRpc(...steps) { fs.writeFileSync(tierScenarioFile, JSON.stringify(steps)); }
async function bridgeRequest(route, body, ticket) {
  const { token, port } = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json")));
  const response = await fetch("http://127.0.0.1:" + port + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: ticket ? "Panel " + ticket : "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}
async function preferencesTicket(ownerConversationId, threadId) {
  const response = await bridgeRequest("/panel/grant", { ownerConversationId, threadId, cap: "preferences" });
  assert.equal(response.status, 200, JSON.stringify(response));
  return response.data.ticket;
}
function threadLog(tid) {
  return fs.readFileSync(path.join(stateDir, "logs", tid + ".jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}
async function assertReplayedTurn(id, result) {
  const { buildPanelState, parseThreadLogDisk } = await import("../sidecars/codex_panel/panel-state.mjs");
  const rows = threadLog(id);
  const file = path.join(temp, "replay-comparison.jsonl");
  // Add a displayable event to this copy so the actual JSONL can be checked at bubble scope.
  fs.writeFileSync(file, [...rows, { kind: "agentMessage_full", turnId: result.turnId, text: "reply" }].map(r => JSON.stringify(r)).join("\n"));
  const parsed = parseThreadLogDisk(file, fs.statSync(file), id);
  const bubble = parsed.messages.at(-1);
  const { model, effort, serviceTier } = result.turnEffective;
  assert.equal(bubble.serviceTier, serviceTier);
  const label = serviceTier && serviceTier !== "default" ? (serviceTier === "priority" ? "Fast" : serviceTier) : null;
  assert.equal(bubble.sub, [model, effort && "effort:" + effort, label].filter(Boolean).join(" · ") || null);
  const cold = await buildPanelState({ threadId: id });
  assert.deepEqual([cold.active.meta.model, cold.active.meta.effort, cold.active.meta.serviceTier],
    [result.effective.model, result.effective.effort, result.effective.serviceTier]);
}

function settingsNotice(threadId, threadSettings, turnId) {
  return { method: "thread/settings/updated", params: { threadId, threadSettings, turnId } };
}
function turnNotice(threadId, id, started) {
  return { method: started ? "turn/started" : "turn/completed", params: { threadId, turn: { id, status: started ? "inProgress" : "completed" } } };
}

test("service tier validation distinguishes incomplete catalogs, unknown capabilities, collisions and clears", () => {
  const modern = modelServiceTiers({ serviceTiers: [
    { id: "fast" }, { id: "priority" }, { id: "Express_X" }, { id: "Express_X" }, { id: "Standard" }, { id: "" },
  ] });
  assert.deepEqual(modern.serviceTiers.map(t => t.id), ["fast", "priority", "Express_X"]);
  assert.equal(normalizeServiceTierForModel("fast", modern), "fast");
  assert.equal(normalizeServiceTierForModel("priority", modern), "priority");
  assert.equal(normalizeServiceTierForModel("priority", modelServiceTiers({ additionalSpeedTiers: ["fast"] })), "fast");
  for (const raw of ["fast", "Fast", "FAST"]) {
    assert.equal(normalizeServiceTierForModel(raw, modelServiceTiers({ serviceTiers: [{ id: "Priority" }] })), "Priority");
  }
  assert.equal(normalizeServiceTierForModel("PRIORITY", modern), "priority");
  assert.equal(normalizeServiceTierForModel("FAST", modern), "fast");
  assert.equal(normalizeServiceTierForModel("express_x", modern), "express_x");
  assert.deepEqual(extractUpstreamServiceTier({}), { present: false, value: undefined });
  assert.deepEqual(extractUpstreamServiceTier({ serviceTier: null }), { present: true, value: null });
  for (const bad of [null, " fast", "fast ", "x\u0000y", "z\u007f", "x".repeat(257)]) assert.equal(isValidServiceTierString(bad), false);
  const models = [
    { id: "empty", ...modelServiceTiers({ serviceTiers: [], additionalSpeedTiers: ["fast"] }) },
    { id: "old", ...modelServiceTiers({}) }, { id: "both", ...modern },
  ];
  for (const catalogComplete of [false, true]) {
    const cat = { models, catalogComplete, configuredModel: "both" };
    for (const id of ["empty", "old", "missing"]) {
      const validate = (tier, scope) => validateSelection(cat, { serviceTier: tier, model: id }, { changedKeys: ["serviceTier"], scope });
      assert.equal(validate("standard", "global").serviceTier, "default");
      assert.equal(validate("", "session").serviceTier, "");
      assert.throws(() => validate("priority", "global"), { statusCode: !catalogComplete && id === "missing" ? 503 : 400 });
      if (id === "empty") assert.throws(() => validate("priority", "dispatch"));
      else assert.equal(validate("priority", "dispatch").serviceTier, "priority");
    }
    assert.throws(() => validateSelection(cat, { model: "empty", effort: "", serviceTier: "bad" },
      { changedKeys: ["effort", "serviceTier"], scope: "global" }));
    assert.equal(validateSelection(cat, { serviceTier: "Express_X" }, { changedKeys: ["serviceTier"], scope: "global" }).serviceTier, "Express_X");
  }
});

test("service tier preferences, dispatch precedence, wire omissions, and session isolation", () => withTierBridge(async cli => {
  const health = cli("", "health");
  assert.equal(health.capabilities.serviceTier, true);
  assert.equal(cli("", "models", "--limit", "2").models.length, 2);
  const ticket = await preferencesTicket("a");
  const panel = (route, body) => bridgeRequest("/panel/" + route, body, ticket);
  const catalog = (await panel("models", {})).data;
  assert.equal(catalog.daemonInstanceId, health.instanceId);
  assert.equal(catalog.catalogComplete, true);
  assert.equal(catalog.serviceTiersKnown, true);
  assert.equal(catalog.configuredServiceTier, "default");
  assert.equal(catalog.models.find(m => m.id === "gpt-6.2-astra").serviceTiers[1].name, "Express");
  const settings = patch => panel("settings", { patch });
  assert.equal((await settings({ model: "gpt-6.2-astra", serviceTier: "Fast" })).data.serviceTier, "priority");
  assert.equal(JSON.parse(fs.readFileSync(settingsFile)).serviceTier, "priority");
  assert.equal((await settings({ serviceTier: "" })).data.serviceTier, "");
  await panel("session-settings", { threadId: null, patch: { serviceTier: "FAST" } });
  assert.deepEqual((await panel("session-settings", { threadId: null, patch: { serviceTier: "" } })).data.selection, {});
  assert.equal((await settings({ serviceTier: "turbo_x" })).status, 200);
  assert.equal((await settings({ effort: "", serviceTier: "bad" })).status, 400);
  assert.equal((await panel("session-settings", { threadId: null, patch: { model: "mock-model" } })).status, 200);
  const a = cli("a", "start");
  assert.equal(a.effective.serviceTier, "default");
  assert.equal(Object.hasOwn(rpcCalls("thread/start").at(-1), "serviceTier"), false);
  const b = cli("b", "start");
  assert.equal(b.effective.serviceTier, "turbo_x");
  const mutations = () => ["thread/start", "thread/resume", "thread/fork", "turn/start", "turn/steer"].map(method => rpcCalls(method).length);
  const baseline = mutations();
  for (const action of ["start", "resume", "fork", "send", "steer"]) {
    const invalid = await bridgeRequest("/" + action, { threadId: b.threadId, ownerConversationId: "b",
      prompt: "must not dispatch", fallbackSend: true, serviceTier: "" });
    assert.equal(invalid.status, 400, action);
    assert.match(invalid.data.error, /Invalid serviceTier/);
  }
  assert.deepEqual(mutations(), baseline);
  const before = rpcCalls("thread/start").length;
  assert.throws(() => cli("a", "start", "--model", "mock-model", "--service-tier", "priority"));
  assert.equal(rpcCalls("thread/start").length, before);
  const tid = b.threadId;
  assert.equal(cli("b", "send", tid, "--prompt", "inherit").effective.serviceTier, "turbo_x");
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "serviceTier"), false);
  const downgrade = cli("b", "send", tid, "--model", "mock-model", "--prompt", "switch");
  assert.equal(rpcCalls("turn/start").at(-1).serviceTier, "default");
  assert.equal(downgrade.serviceTierUnconfirmed, true);
  assert.equal(downgrade.effective.serviceTier, null);
  const req = cli("b", "send", tid, "--mode", "plan", "--service-tier", "standard", "--prompt", "change");
  assert.equal(req.requested.serviceTier, "default");
  const params = rpcCalls("turn/start").at(-1);
  assert.equal(params.serviceTier, "default");
  assert.equal(Object.hasOwn(params.collaborationMode.settings, "serviceTier"), false);
  assert.equal(fs.readFileSync(rpcLog, "utf8").includes("serviceTierSource"), false);
  const ticketB = cli("b", "panel", tid).ticket;
  assert.equal((await bridgeRequest("/panel/scope", {}, ticketB)).data.currentServiceTier, null);
  assert.equal(cli("", "status", tid).summary.serviceTier, null);
  assert.equal(threadLog(tid).filter(r => r.kind === "supervisor_prompt").at(-1).serviceTierConfirmed, false);
  fs.writeFileSync(settingsFile, JSON.stringify({ model: "mock-model", serviceTier: "obsolete" }));
  assert.equal((await settings({ openDesktop: false })).status, 200);
}));

test("service tier constraint failures preserve the binding and report recoverable CLI errors", () => withTierBridge(async cli => {
  const original = cli("a", "start", "--model", "gpt-6.2-sol", "--service-tier", "default");
  const { ticket } = cli("a", "panel", original.threadId);
  const prior = await preferencesTicket("b");
  await bridgeRequest("/panel/session-settings", { threadId: null, patch: { model: "gpt-6.2-astra", serviceTier: "fast" } }, prior);
  function cliError(...args) {
    try { cli(...args); } catch (err) { return JSON.parse(err.stderr.toString().trim()); }
    assert.fail("expected CLI error");
  }
  const startCount = rpcCalls("turn/start").length;
  scriptRpc({ method: "thread/start", result: { thread: { id: "recover" }, model: "gpt-6.2-astra" } });
  const failure = cliError("b", "start", "--prompt", "never sent");
  assert.deepEqual([failure.code, failure.stage, failure.threadId, failure.bound, failure.requested.serviceTier, failure.effective.serviceTier],
    ["CONSTRAINT_MISMATCH", "constraint_check", "recover", false, "priority", null]);
  assert.equal(rpcCalls("turn/start").length, startCount);
  const unbound = (await bridgeRequest("/panel/scope", {}, prior)).data;
  assert.equal(unbound.currentThreadId, null);
  assert.equal(unbound.selection.serviceTier, "priority");
  assert.equal(cli("b", "send", failure.threadId, "--prompt", "recover").committed, true);
  const id = original.threadId;
  scriptRpc({ method: "turn/start", result: { turn: { id: "keep-active" } } });
  cli("a", "send", id, "--prompt", "active");
  for (const [requested, reported, effectiveTier, responseModel] of [
    ["default", { serviceTier: "priority" }, "priority", "gpt-6.2-sol"],
    ["default", { serviceTier: null }, null, "gpt-6.2-sol"],
    ["priority", {}, null, "gpt-6.2-sol"],
    ["priority", { serviceTier: "fast" }, "fast", "tier-collision"],
  ]) {
    scriptRpc({ method: "thread/resume", result: { thread: { id, source: "cli" }, model: responseModel, ...reported } });
    const denied = cliError("a", "resume", id, "--service-tier", requested);
    assert.equal(denied.stage, "constraint_check");
    const scope = (await bridgeRequest("/panel/scope", {}, ticket)).data;
    assert.deepEqual([scope.currentThreadId, scope.currentModel, scope.currentServiceTier], [id, responseModel, effectiveTier]);
    const active = scope.liveStatus.threads.find(t => t.threadId === id);
    assert.deepEqual([active.activeTurnId, active.activeTurnModel, active.activeTurnServiceTier], ["keep-active", "gpt-6.2-sol", "default"]);
    const observed = threadLog(id).at(-1);
    const { buildPanelState } = await import("../sidecars/codex_panel/panel-state.mjs");
    const replay = await buildPanelState({ threadId: id });
    assert.deepEqual([replay.active.meta.model, replay.active.meta.serviceTier], [responseModel, effectiveTier]);
    assert.deepEqual([observed.action, observed.serviceTier, observed.scopedSettingsFormat], ["resume_observed", effectiveTier, 2]);
    assert.equal(Object.keys(observed).some(k => k.startsWith("turn")), false);
  }
  // A newer notification while resume is in flight owns the whole observed tuple on a rejected claim.
  scriptRpc({ method: "thread/resume", notifications: [settingsNotice(id, { serviceTier: "priority" })],
    result: { thread: { id, source: "cli" }, model: "gpt-6.2-sol", serviceTier: null } });
  assert.equal(cliError("a", "resume", id, "--service-tier", "default").stage, "constraint_check");
  const newer = (await bridgeRequest("/panel/scope", {}, ticket)).data;
  assert.deepEqual([newer.currentModel, newer.currentServiceTier], ["tier-collision", "priority"]);
  const foreign = await bridgeRequest("/resume", { ownerConversationId: "b", threadId: id, serviceTier: "default" });
  assert.equal(foreign.status, 403);
  scriptRpc({ method: "thread/fork", result: { thread: { id: "fork-refused" }, model: "mock-model", serviceTier: "priority" } });
  const fork = cliError("a", "fork", id, "--model", "mock-model");
  assert.equal(fork.requested.serviceTier, "default");
  assert.equal(cli("", "status", "fork-refused").found, false);
  assert.equal(fs.existsSync(path.join(stateDir, "logs", "fork-refused.jsonl")), false);
  scriptRpc({ method: "thread/fork", result: { thread: { id: "fork-unknown" }, model: "tier-collision" } });
  assert.equal(cli("a", "fork", id).effective.serviceTier, null);
  scriptRpc({ method: "turn/start", error: { code: -32602, message: "unsupported tier" } });
  const turnError = cliError("a", "start", "--model", "gpt-6.2-astra", "--service-tier", "priority", "--prompt", "rejected");
  assert.equal(turnError.stage, "turn_start");
  assert.equal(cli("", "status", turnError.threadId).summary.serviceTier, "priority");
}));

test("service tier notifications keep orthogonal thread and turn fields across reroutes, append and completion", () => withTierBridge(async cli => {
  const a = "gpt-6.2-astra", b = "gpt-6.2-sol";
  const { threadId: id } = cli("a", "start", "--model", a, "--effort", "high", "--service-tier", "priority");
  const { ticket } = cli("a", "panel", id);
  const send = async (turn, notifications, body = {}) => {
    scriptRpc({ method: "turn/start", notifications, result: { turn: { id: turn } } });
    const response = await bridgeRequest("/send", { ownerConversationId: "a", threadId: id, prompt: turn, ...body });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    await assertReplayedTurn(id, response.data);
    return response.data;
  };
  const first = await send("T", [turnNotice(id, "T", true), settingsNotice(id, { model: b, effort: "low" })]);
  assert.deepEqual(first.turnEffective, { model: a, effort: "high", serviceTier: "priority" });
  assert.deepEqual(first.effective, { model: b, effort: "low", serviceTier: null });
  const second = await send("T", [settingsNotice(id, { model: b }, "T")]);
  assert.deepEqual(second.turnEffective, { model: b, effort: null, serviceTier: null });
  assert.deepEqual(second.effective, { model: b, effort: "low", serviceTier: null });
  const row = threadLog(id).filter(r => r.kind === "thread_settings").at(-1);
  assert.deepEqual([row.turnModel, row.turnEffort, row.turnServiceTier, row.scopedSettingsFormat], [b, null, null, 2]);
  assert.ok(["model", "effort", "serviceTier"].every(k => !Object.hasOwn(row, k)));
  await send("T", [settingsNotice(id, { model: a, effort: "high", serviceTier: "default" }, "T")]);
  const cleared = await send("T", [settingsNotice(id, { model: b, effort: "low" }, "T")]);
  assert.deepEqual(cleared.turnEffective, { model: b, effort: "low", serviceTier: null });
  assert.deepEqual(cleared.turnEffective, cleared.effective);
  await send("T", [settingsNotice(id, { serviceTier: "priority" }, "T")]);
  const reroute = await send("T", [{ method: "model/rerouted", params: { threadId: id, turnId: "T", toModel: a } }]);
  assert.equal(reroute.effective.serviceTier, "priority");
  assert.equal(reroute.turnEffective.serviceTier, null);
  assert.equal(threadLog(id).find(r => r.kind === "model_rerouted").serviceTierInvalidated, true);
  const fresh = await send("T2", [turnNotice(id, "T", false), turnNotice(id, "T2", true),
    settingsNotice(id, { effort: "high" }, "T2"), turnNotice(id, "T2", false)], { serviceTier: "default" });
  assert.equal(fresh.turnEffective.effort, "high");
  assert.equal(fresh.turnEffective.serviceTier, null);
  assert.equal(fresh.effective.serviceTier, null);
  assert.equal(threadLog(id).at(-1).turnConfigApplied, true);
  const scope = (await bridgeRequest("/panel/scope", {}, ticket)).data;
  assert.equal(Object.hasOwn(scope.liveStatus.threads[0], "activeTurnServiceTier"), false);
  const unknown = "pre-existing";
  scriptRpc({ method: "thread/resume", result: { thread: { id: unknown, source: "cli", status: { type: "active" } },
    model: a, serviceTier: "priority" } });
  cli("a", "resume", unknown);
  scriptRpc({ method: "turn/start", result: { turn: { id: "T-existing" } } });
  const appended = cli("a", "send", unknown, "--prompt", "append");
  assert.equal(appended.effective.serviceTier, "priority");
  assert.equal(appended.turnEffective.serviceTier, null);
  await assertReplayedTurn(unknown, appended);
  assert.equal(threadLog(unknown).at(-1).turnConfigApplied, false);
}));

test("service tier races replan send and both fallback routes against the latest owner and idle epoch", () => withTierBridge(async cli => {
  const { threadId: id } = cli("a", "start", "--model", "gpt-6.2-astra", "--service-tier", "priority");
  const ticket = await preferencesTicket("a", id);
  const selection = patch => bridgeRequest("/panel/session-settings", { threadId: id, patch }, ticket);
  const dispatch = (route, extra) => bridgeRequest("/" + route, { threadId: id, ownerConversationId: "a", prompt: "test", ...extra });
  const catalogStep = (...notifications) => ({ method: "config/read", notifications });
  const set = (tier) => settingsNotice(id, { serviceTier: tier });
  await selection({ model: "mock-model" });
  const count = rpcCalls("turn/start").length;
  scriptRpc(catalogStep(set("default")), catalogStep(set("priority")));
  let out = await dispatch("send");
  assert.deepEqual([out.status, out.data.code], [409, "THREAD_SETTINGS_CHANGED"]);
  assert.equal(rpcCalls("turn/start").length, count);
  assert.equal((await bridgeRequest("/panel/scope", {}, ticket)).data.selection.model, "mock-model");
  // The first plan would downgrade priority; a catalog-time notification has already selected standard.
  scriptRpc(catalogStep(set("default")));
  out = await dispatch("send");
  assert.equal(out.status, 200);
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "serviceTier"), false);
  await delay(60);
  await selection({ serviceTier: "default" });
  scriptRpc(catalogStep(turnNotice(id, "external", true)));
  assert.equal((await dispatch("steer", { fallbackSend: true })).status, 409);
  assert.equal(rpcCalls("turn/start").length, count + 1);
  assert.equal((await dispatch("steer", { fallbackSend: true })).data.mode, "steered");
  assert.equal((await bridgeRequest("/panel/scope", {}, ticket)).data.selection.serviceTier, "default");
  const gone = { method: "turn/steer", notifications: [turnNotice(id, "external", false)],
    error: { code: -32000, message: "No active turn" } };
  scriptRpc(gone, catalogStep(set("default")), catalogStep(set("priority")));
  out = await dispatch("steer", { fallbackSend: true });
  assert.deepEqual([out.status, out.data.code], [409, "THREAD_SETTINGS_CHANGED"]);
  scriptRpc(catalogStep(settingsNotice(id, { model: "gpt-6.2-astra" })));
  out = await dispatch("steer", { fallbackSend: true });
  assert.deepEqual([out.status, out.data.mode, out.data.requested.serviceTier], [200, "fallback_send", "default"]);
  await delay(60);
  assert.deepEqual((await bridgeRequest("/panel/scope", {}, ticket)).data.selection, {});
  await selection({ serviceTier: "priority" });
  const absent = await dispatch("send", { ownerConversationId: "another" });
  assert.equal(absent.status, 200);
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "serviceTier"), false);
  assert.equal((await bridgeRequest("/panel/scope", {}, ticket)).data.selection.serviceTier, "priority");
}));

test("service tier disk fallback distinguishes legacy missing keys from explicit null after restart", () => withTierBridge(async (cli, restart) => {
  const id = "legacy-selection";
  const resume = { method: "thread/resume", result: { model: "gpt-6.2-sol", thread: { id, source: "cli" } } };
  scriptRpc(resume);
  cli("a", "resume", id);
  const { ticket } = cli("a", "panel", id);
  const scope = async t => (await bridgeRequest("/panel/scope", {}, t)).data;
  const legacy = await scope(ticket);
  assert.equal(Object.hasOwn(legacy.liveStatus.threads[0], "serviceTier"), false);
  fs.appendFileSync(path.join(stateDir, "logs", id + ".jsonl"), JSON.stringify({
    kind: "thread_settings", model: "gpt-6.2-sol", serviceTier: "priority", scopedSettingsFormat: 2,
  }) + "\n");
  const checkHome = async (ticket, expected) => {
    const panel = await result("read_panel", { ticket, threadId: id });
    assert.deepEqual([panel.home.currentServiceTier, panel.home.current.serviceTier, panel.active.meta.serviceTier],
      [expected, expected, expected]);
  };
  assert.equal((await scope(ticket)).currentServiceTier, "priority");
  await checkHome(ticket, "priority");
  const inherited = cli("a", "send", id, "--prompt", "inherit the recorded tier");
  assert.equal(inherited.effective.serviceTier, "priority");
  assert.equal(inherited.turnEffective.serviceTier, "priority");
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "serviceTier"), false);
  scriptRpc({ ...resume, result: { ...resume.result, serviceTier: null } });
  cli("a", "resume", id);
  let home = await scope(ticket);
  assert.equal(home.liveStatus.threads[0].serviceTier, null);
  await checkHome(ticket, null);
  assert.equal(home.currentServiceTier, null);
  await restart();
  assert.equal(cli("", "status", id).found, false);
  const coldTicket = cli("a", "panel").ticket;
  await checkHome(coldTicket, null);
  home = await scope(coldTicket);
  assert.deepEqual([home.currentThreadId, home.currentServiceTier], [id, null]);
  assert.equal(home.liveStatus.threads.length, 0);
}));

test("legacy tier evidence drives cross-model send and both fallback paths until explicitly invalidated", () => withTierBridge(async cli => {
  for (const action of ["send", "idle-fallback", "finished-fallback", "invalidated"]) {
    const id = "legacy-" + action;
    const thread = { id, source: "cli" };
    const model = "gpt-6.2-sol";
    scriptRpc({ method: "thread/resume", result: { model, thread } });
    cli("a", "resume", id);
    fs.appendFileSync(path.join(stateDir, "logs", id + ".jsonl"), JSON.stringify({
      kind: "thread_settings", scopedSettingsFormat: 2, model, serviceTier: "priority", serviceTierName: "Fast",
    }) + "\n");
    if (action === "invalidated") {
      scriptRpc({ method: "thread/resume", result: { model, thread, serviceTier: null } });
      cli("a", "resume", id);
    }
    if (action === "finished-fallback") {
      scriptRpc({ method: "model/list", notifications: [turnNotice(id, "old", true)] });
      cli("", "models");
      scriptRpc({ method: "turn/steer", notifications: [turnNotice(id, "old", false)], error: { code: -32000, message: "No active turn" } });
    }
    const fallback = action.endsWith("fallback");
    const response = await bridgeRequest(fallback ? "/steer" : "/send",
      { ownerConversationId: "a", threadId: id, model: "mock-model", fallbackSend: fallback, prompt: "switch" });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    const params = rpcCalls("turn/start").at(-1);
    if (action === "invalidated") assert.equal(Object.hasOwn(params, "serviceTier"), false);
    else assert.equal(params.serviceTier, "default", action);
    assert.equal(response.data.effective.serviceTier, null);
  }
}));

test("service tier timeouts invalidate only the thread, preserve pending sends, and never retry mutations", () => withTierBridge(async cli => {
  const source = cli("a", "start", "--model", "gpt-6.2-sol", "--service-tier", "priority");
  const resume = cli("b", "start", "--model", "gpt-6.2-astra", "--service-tier", "priority");
  const ticket = await preferencesTicket("a");
  const cTicket = await preferencesTicket("c");
  await bridgeRequest("/panel/session-settings", { threadId: source.threadId, patch: { serviceTier: "default" } }, ticket);
  await bridgeRequest("/panel/session-settings", { threadId: null, patch: { model: "gpt-6.2-sol", serviceTier: "priority" } }, cTicket);
  const fallbacks = [];
  for (const owner of ["idle-fallback", "ended-fallback"]) {
    const { threadId } = cli(owner, "start", "--model", "gpt-6.2-sol", "--service-tier", "priority");
    const ticket = await preferencesTicket(owner);
    await bridgeRequest("/panel/session-settings", { threadId, patch: { serviceTier: "default" } }, ticket);
    if (owner === "ended-fallback") {
      scriptRpc({ method: "turn/start", result: { turn: { id: "active" } } });
      cli(owner, "send", threadId, "--prompt", "active");
      await bridgeRequest("/panel/session-settings", { threadId, patch: { serviceTier: "default" } }, ticket);
    }
    fallbacks.push({ owner, threadId, ticket });
  }
  const before = rpcCalls("turn/start").length;
  // Wait for each real RPC to reach the fixture before starting the next timeout in parallel.
  async function dropped(method, route, body, prefix = [], notifications = []) {
    scriptRpc(...prefix, { method, drop: true, notifications });
    const pending = bridgeRequest(route, body);
    const deadline = performance.now() + 5000;
    while (fs.readFileSync(tierScenarioFile, "utf8") !== "[]") {
      assert.ok(performance.now() < deadline, method + " did not reach app-server");
      await delay(10);
    }
    return { pending };
  }
  const a = await dropped("turn/start", "/send", { threadId: source.threadId, ownerConversationId: "a", prompt: "lost" },
    [], [settingsNotice(source.threadId, { model: "gpt-6.2-sol" })]);
  const b = await dropped("thread/resume", "/resume", { threadId: resume.threadId, ownerConversationId: "b", serviceTier: "default" });
  const c = await dropped("turn/start", "/start", { ownerConversationId: "c", prompt: "lost first prompt" });
  for (const f of fallbacks) {
    const prefix = f.owner === "ended-fallback" ? [{ method: "turn/steer", notifications: [turnNotice(f.threadId, "active", false)],
      error: { code: -32000, message: "No active turn" } }] : [];
    const lost = await dropped("turn/start", "/steer", { threadId: f.threadId, ownerConversationId: f.owner, prompt: "lost", fallbackSend: true }, prefix);
    f.pending = lost.pending;
  }
  const [sendErr, resumeErr, startErr] = await Promise.all([a.pending, b.pending, c.pending]);
  for (const f of fallbacks) {
    assert.match((await f.pending).data.error, /RPC timeout/);
    assert.equal((await bridgeRequest("/panel/scope", {}, f.ticket)).data.selection.serviceTier, "default");
  }
  for (const response of [sendErr, resumeErr, startErr]) assert.match(response.data.error, /RPC timeout/);
  assert.equal(startErr.data.stage, "turn_start");
  assert.equal(rpcCalls("turn/start").length, before + 4);
  for (const id of [source.threadId, resume.threadId, startErr.data.threadId]) {
    assert.equal(cli("", "status", id).summary.serviceTier, null);
    const rows = threadLog(id);
    assert.equal(rows.some(r => r.kind === "supervisor_prompt"), false);
    const last = rows.at(-1);
    assert.deepEqual([last.action, last.scopedSettingsFormat, last.serviceTier, last.serviceTierName], ["rpc_outcome_unknown", 2, null, null]);
    assert.equal(Object.hasOwn(last, "turnServiceTier"), false);
    const { buildPanelState } = await import("../sidecars/codex_panel/panel-state.mjs");
    assert.equal((await buildPanelState({ threadId: id })).active.meta.serviceTier, null);
  }
  assert.equal((await bridgeRequest("/panel/scope", {}, ticket)).data.selection.serviceTier, "default");
  assert.equal((await bridgeRequest("/panel/scope", {}, cTicket)).data.currentThreadId, startErr.data.threadId);
  // Re-open the pending slot on disk: the successful binding consumed its pre-start snapshot.
  const pendingFiles = fs.readdirSync(path.join(stateDir, "session-settings")).map(f => JSON.parse(fs.readFileSync(path.join(stateDir, "session-settings", f))));
  assert.equal(pendingFiles.some(p => p.serviceTier === "priority"), false);
}));

test("service tier CLI validates before spawn and checks the connected Bridge before any business POST", async () => {
  const dir = fs.mkdtempSync(path.join(temp, "tier-cli-"));
  const flags = args => promisify(execFile)(process.execPath, [path.join(root, "skills/codex-supervisor/scripts/codex-ctl.mjs"), ...args],
    { env: { ...process.env, CODEX_BRIDGE_STATE_DIR: dir }, windowsHide: true });
  await assert.rejects(flags(["start", "--service-tier", " bad"]), /Invalid --service-tier/);
  await assert.rejects(flags(["start", "--service-tier", ""]), /Invalid --service-tier/);
  await assert.rejects(flags(["start", "--service-tier="]), /Invalid --service-tier/);
  const { stdout: help } = await flags(["--help"]);
  for (const cmd of ["start", "resume", "fork", "send", "steer"]) {
    assert.ok(help.split("\n").find(line => line.startsWith("  " + cmd + " "))?.includes("[--service-tier ID]"), cmd);
  }
  await assert.rejects(flags(["steer", "tid", "--service-tier", "fast", "--prompt", "p"]), /requires --fallback-send/);
  assert.equal(fs.existsSync(path.join(dir, "daemon.json")), false);
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push([req.method, req.url]);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, instanceId: "old", capabilities: {} }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    fs.writeFileSync(path.join(dir, "daemon.json"), JSON.stringify({ port: server.address().port, pid: process.pid, instanceId: "old", token: "test" }));
    for (const args of [["start"], ["resume", "tid"], ["fork", "tid"], ["send", "tid", "--prompt", "p"],
      ["steer", "tid", "--prompt", "p", "--fallback-send"]]) {
      await assert.rejects(flags([...args, "--service-tier", "default"]), /codex-ctl\.mjs stop/);
    }
    assert.ok(calls.length >= 5 && calls.every(([method, url]) => method === "GET" && url === "/health"));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("service tier start reports a binding warning, honors committed false, and caps catalog pagination", () => withTierBridge(async cli => {
  const ticket = await preferencesTicket("a");
  const set = await bridgeRequest("/panel/session-settings", { threadId: null,
    patch: { model: "gpt-6.2-astra", serviceTier: "turbo_x" } }, ticket);
  assert.equal(set.status, 200);
  // Substitute a regular file for this isolated daemon's empty binding directory.
  const bindingDir = path.join(stateDir, "bindings");
  fs.rmdirSync(bindingDir);
  fs.writeFileSync(bindingDir, "");
  const out = cli("a", "start");
  assert.ok(out.bindingWarning);
  assert.equal(out.effective.serviceTier, "turbo_x");
  fs.unlinkSync(bindingDir);
  fs.mkdirSync(bindingDir);
  assert.equal((await bridgeRequest("/panel/scope", {}, ticket)).data.selection.serviceTier, "turbo_x");
  const id = "uncommitted-start";
  scriptRpc({ method: "thread/start", result: { thread: { id }, model: "gpt-6.2-astra", serviceTier: "turbo_x" } },
    { method: "turn/start", result: { turn: {} } });
  const uncommitted = cli("a", "start", "--prompt", "missing turn");
  assert.equal(uncommitted.committed, false);
  assert.equal(uncommitted.turnEffective, null);
  assert.equal(threadLog(id).at(-1).committed, false);
  const row = { id: "page-model", serviceTiers: [], supportedReasoningEfforts: [] };
  scriptRpc(...Array.from({ length: 5 }, (_, index) => ({ method: "model/list", result: { data: [row], nextCursor: "p" + index } })));
  const cat = (await bridgeRequest("/panel/models", {}, ticket)).data;
  assert.equal(cat.catalogComplete, false);
  assert.equal(cat.models.length, 5);
  assert.equal(cat.serviceTiersKnown, true);
}));

test("service tier pending turn survives the previous completion and only a matching report confirms it", () => withTierBridge(async cli => {
  const { threadId: id } = cli("a", "start", "--model", "gpt-6.2-astra", "--service-tier", "priority");
  const { ticket } = cli("a", "panel", id);
  scriptRpc({ method: "turn/start", result: { turn: { id: "one" } } });
  cli("a", "send", id, "--prompt", "running");
  scriptRpc({ method: "turn/start", notifications: [turnNotice(id, "one", false), turnNotice(id, "two", true),
    settingsNotice(id, { model: "gpt-6.2-astra" })],
    result: { turn: { id: "two" } }, delayMs: 600 });
  const pending = bridgeRequest("/send", { threadId: id, ownerConversationId: "a", prompt: "switch", serviceTier: "default" });
  let live;
  const deadline = performance.now() + 3000;
  do {
    live = (await bridgeRequest("/panel/scope", {}, ticket)).data.liveStatus.threads[0];
    assert.ok(performance.now() < deadline, "new turn is not visible");
    if (live.activeTurnId !== "two") await delay(10);
  } while (live.activeTurnId !== "two");
  assert.equal(live.serviceTier, "priority");
  assert.equal(live.activeTurnServiceTier, null);
  const switched = (await pending).data;
  assert.equal(switched.effective.serviceTier, null);
  assert.equal(switched.turnEffective.serviceTier, null);
  scriptRpc({ method: "turn/start", notifications: [settingsNotice(id, { serviceTier: "fast" }, "two")], result: { turn: { id: "two" } } });
  const same = cli("a", "send", id, "--prompt", "same");
  assert.equal(same.turnEffective.serviceTier, "priority");
  scriptRpc({ method: "turn/start", result: { turn: { id: "two" } } });
  const append = cli("a", "send", id, "--service-tier", "default", "--prompt", "future setting only");
  assert.equal(append.effective.serviceTier, null);
  assert.equal(append.turnEffective.serviceTier, "priority");
  await assertReplayedTurn(id, append);
  assert.equal(threadLog(id).at(-1).turnConfigApplied, false);
  // The thread has already moved to B. A notification can also change just the thread while the turn is ahead.
  scriptRpc({ method: "turn/start", notifications: [
    { method: "model/rerouted", params: { threadId: id, turnId: "two", toModel: "gpt-6.2-sol" } },
    settingsNotice(id, { effort: "low", serviceTier: "priority" }, "two"),
    settingsNotice(id, { model: "gpt-6.2-sol" }, "two"),
  ], result: { turn: { id: "two" } } });
  const split = cli("a", "send", id, "--prompt", "scope split");
  assert.deepEqual(split.turnEffective, { model: "gpt-6.2-sol", effort: "low", serviceTier: "priority" });
  await assertReplayedTurn(id, split);
  assert.deepEqual(split.effective, { model: "gpt-6.2-sol", effort: null, serviceTier: null });
  const row = threadLog(id).filter(r => r.kind === "thread_settings").at(-1);
  assert.deepEqual([row.effort, row.serviceTier], [null, null]);
  assert.ok(["turnModel", "turnEffort", "turnServiceTier"].every(k => !Object.hasOwn(row, k)));
}));

test("in-flight tier aliases follow the independently confirmed thread and turn models", () => withTierBridge(async cli => {
  const a = "gpt-6.2-sol", b = "tier-collision";
  for (const scenario of ["matched", "thread-only", "append", "unknown-active", "model-echo"]) {
    const oldTurn = scenario === "append" || scenario === "unknown-active";
    let id;
    if (scenario === "unknown-active") {
      id = "unknown-alias";
      scriptRpc({ method: "thread/resume", result: { thread: { id, source: "cli", status: { type: "active" } }, model: a, serviceTier: "priority" } });
      cli("a", "resume", id);
    } else {
      id = cli("a", "start", "--model", a, "--service-tier", "priority").threadId;
    }
    if (scenario === "append") {
      scriptRpc({ method: "turn/start", result: { turn: { id: "T" } } });
      cli("a", "send", id, "--prompt", "already active");
    }
    const fields = scenario === "model-echo" ? { model: a } : { serviceTier: "fast" };
    const notifications = [turnNotice(id, "T", true), settingsNotice(id, fields, scenario === "thread-only" ? undefined : "T")];
    if (scenario === "matched") notifications.push(turnNotice(id, "T", false));
    scriptRpc({ method: "turn/start", notifications, result: { turn: { id: "T" } } });
    const out = cli("a", "send", id, "--model", b, "--service-tier", "priority", "--prompt", scenario);
    if (scenario === "model-echo") {
      assert.deepEqual([out.effective.model, out.effective.serviceTier, out.turnEffective.model, out.turnEffective.serviceTier], [a, null, a, null]);
      continue;
    }
    assert.deepEqual([out.effective.model, out.effective.serviceTier], [b, "fast"], scenario);
    assert.equal(out.serviceTierUnconfirmed, true);
    assert.equal(out.turnEffective.model, oldTurn ? a : b, scenario);
    const turnTier = oldTurn ? "priority" : scenario === "thread-only" ? null : "fast";
    assert.equal(out.turnEffective.serviceTier, turnTier, scenario);
    const log = threadLog(id);
    const corrected = log.filter(r => r.kind === "thread_settings").at(-1);
    assert.deepEqual([corrected.scopedSettingsFormat, corrected.model, corrected.serviceTier], [2, b, "fast"]);
    assert.equal(Object.hasOwn(corrected, "turnServiceTier"), scenario === "matched");
    if (scenario === "matched") assert.deepEqual([corrected.turnId, corrected.turnModel, corrected.turnServiceTier], ["T", b, "fast"]);
    assert.deepEqual(log.at(-1).turnEffective, out.turnEffective);
  }
}));

test("a finishing turn cannot confirm an in-flight override for its successor", () => withTierBridge(async (cli, restart) => {
  const source = "gpt-6.2-sol", collision = "tier-collision";
  const cases = [
    { owner: "same-model", target: source, expected: null },
    { owner: "cross-model", target: collision, expected: null },
    { owner: "thread-evidence", target: collision, threadReport: "default", expected: "default" },
    { owner: "new-turn-evidence", target: collision, newTurnReport: "fast", expected: "fast" },
  ];
  for (const { owner, target, threadReport, newTurnReport, expected } of cases) {
    const { threadId: id } = cli(owner, "start", "--model", source, "--service-tier", "default");
    scriptRpc({ method: "turn/start", result: { turn: { id: "T1" } } });
    cli(owner, "send", id, "--prompt", "first");
    const notifications = [];
    if (threadReport) notifications.push(settingsNotice(id, { serviceTier: threadReport }));
    notifications.push(settingsNotice(id, { model: source, serviceTier: "fast" }, "T1"),
      turnNotice(id, "T1", false), turnNotice(id, "T2", true));
    if (newTurnReport) notifications.push(settingsNotice(id, { serviceTier: newTurnReport }, "T2"));
    notifications.push(turnNotice(id, "T2", false));
    scriptRpc({ method: "turn/start", notifications, result: { turn: { id: "T2" } } });
    const next = cli(owner, "send", id, "--model", target, "--service-tier", "default", "--prompt", "second");
    assert.deepEqual([next.effective.model, next.effective.serviceTier], [target, expected], owner);
    assert.deepEqual([next.turnEffective.model, next.turnEffective.serviceTier], [target, newTurnReport ?? null], owner);
    const log = threadLog(id);
    assert.equal(log.find(r => r.kind === "thread_settings" && r.turnId === "T1").turnServiceTier, "priority");
    assert.equal(log.at(-1).serviceTier, expected);
    assert.equal(log.at(-1).turnConfigApplied, true);
    const third = cli(owner, "send", id, "--prompt", "inherit");
    assert.equal(third.turnEffective.serviceTier, expected);
  }
  await restart();
  for (const { owner, expected } of cases) {
    const { ticket } = cli(owner, "panel");
    assert.equal((await bridgeRequest("/panel/scope", {}, ticket)).data.currentServiceTier, expected, owner);
  }
}));

test("service tier auto-downgrade and response-model normalization fence admissions", () => withTierBridge(async cli => {
  const model = "gpt-6.2-sol", collision = "tier-collision";
  const { threadId: id } = cli("a", "start", "--model", model, "--service-tier", "priority");
  const { ticket } = cli("a", "panel");
  scriptRpc({ method: "config/read", notifications: [settingsNotice(id, { serviceTier: "default" })] },
    { method: "thread/fork", result: { thread: { id: "independent-fork" }, model } });
  const independent = cli("b", "fork", id);
  assert.equal(independent.effective.serviceTier, null);
  assert.equal(Object.hasOwn(rpcCalls("thread/fork").at(-1), "serviceTier"), false);
  scriptRpc({ method: "model/list", notifications: [settingsNotice(id, { serviceTier: "priority" })] });
  cli("", "models");
  scriptRpc({ method: "thread/resume", result: { thread: { id, source: "cli" }, model: "mock-model" } });
  const noDowngrade = await bridgeRequest("/resume", { threadId: id, ownerConversationId: "a", model: "mock-model" });
  assert.equal(noDowngrade.status, 409);
  assert.equal(rpcCalls("thread/resume").at(-1).serviceTier, "default");
  assert.deepEqual([noDowngrade.data.requested.serviceTier, (await bridgeRequest("/panel/scope", {}, ticket)).data.currentServiceTier], ["default", null]);

  for (const [route, newId] of [["/start", "collision-start"], ["/fork", "collision-fork"], ["/resume", "cold-root"]]) {
    scriptRpc({ method: "thread" + route, result: { thread: { id: newId, source: "cli" }, model: collision, serviceTier: "fast" } });
    const result = await bridgeRequest(route, { ownerConversationId: "a", model, serviceTier: "fast",
      ...(route !== "/start" && { threadId: route === "/fork" ? id : newId }) });
    assert.equal(result.status, 409);
    assert.deepEqual([result.data.requested.serviceTier, result.data.effective.serviceTier], ["priority", "fast"]);
    assert.equal(cli("", "status", newId).found, route === "/start");
  }
  const source = cli("a", "start", "--model", model, "--service-tier", "priority");
  const moved = cli("a", "send", source.threadId, "--model", "gpt-6.2-astra", "--prompt", "cross-compatible");
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "serviceTier"), false);
  assert.equal(moved.effective.serviceTier, null);
}));

test("service tier disconnect invalidates sent mutations but a newer authoritative notification wins", () => withTierBridge(async (cli, restart) => {
  const a = cli("a", "start", "--model", "gpt-6.2-sol", "--service-tier", "priority");
  const b = cli("b", "start", "--model", "gpt-6.2-astra", "--service-tier", "priority");
  scriptRpc({ method: "turn/start", drop: true, notifications: [settingsNotice(a.threadId, { serviceTier: "default" })] });
  const pending = bridgeRequest("/send", { threadId: a.threadId, ownerConversationId: "a", serviceTier: "default", prompt: "no reply" });
  const deadline = performance.now() + 4000;
  while (!threadLog(a.threadId).some(r => r.kind === "thread_settings" && r.serviceTier === "default")) {
    assert.ok(performance.now() < deadline);
    await delay(10);
  }
  scriptRpc({ method: "thread/resume", disconnect: true });
  const lost = await bridgeRequest("/resume", { threadId: b.threadId, ownerConversationId: "b", serviceTier: "default" });
  assert.notEqual(lost.status, 200);
  assert.notEqual((await pending).status, 200);
  assert.equal(threadLog(a.threadId).some(r => r.action === "rpc_outcome_unknown"), false);
  assert.equal(threadLog(b.threadId).at(-1).action, "rpc_outcome_unknown");
  await delay(400);
  await restart();
  for (const [owner, expected] of [["a", "default"], ["b", null]]) {
    const { ticket } = cli(owner, "panel");
    assert.equal((await bridgeRequest("/panel/scope", {}, ticket)).data.currentServiceTier, expected);
  }
}));

test("cold panels restore owned messages and history without loading Codex threads", () => withBridge(async (cli, restart) => {
  const cwd = path.join(root, "tests/fixtures");
  const old = cli("a", "start", "--name", "A history", "--model", "gpt-6.2-sol", "--effort", "high", "--cwd", cwd);
  cli("a", "send", old.threadId, "--prompt", "mock_panel_child");
  const current = cli("a", "fork", old.threadId, "--name", "A current", "--prompt", "mock_usage");
  const other = cli("b", "start", "--name", "B current");
  const oldTicket = cli("a", "panel", current.threadId).ticket;
  const rpcCount = () => ["thread/read", "thread/resume", "turn/start"].map(method => rpcCalls(method).length);
  const callsBefore = rpcCount();

  await restart();
  assert.equal((await tool("read_panel", { ticket: oldTicket })).isError, true);
  const opened = (await paneTool("a", "connect_panel")).structuredContent;
  assert.equal(opened.threadId, current.threadId);
  const panel = (await paneTool("a", "read_panel", opened)).structuredContent;
  assert.equal(panel.home.current.threadId, current.threadId);
  assert.equal(panel.home.currentThreadId, current.threadId);
  assert.deepEqual(new Set(panel.home.recent.map(thread => thread.threadId)), new Set([old.threadId, other.threadId]));
  assert.ok(panel.active.messages.some(message => message.text.includes("用量已记录")));
  assert.equal(panel.active.meta.model, "gpt-6.2-sol");
  assert.equal(panel.active.meta.effort, "high");
  assert.equal(panel.active.meta.cwd, cwd);
  const childId = old.threadId + "-child";
  assert.ok(panel.sessions.some(thread => thread.threadId === childId && thread.rootParentThreadId === old.threadId));
  const child = (await paneTool("a", "read_panel", { ticket: opened.ticket, threadId: childId })).structuredContent;
  assert.ok(child.active.messages.some(message => message.text === "Child timeline for " + old.threadId));
  assert.equal((await paneTool("b", "read_panel", opened)).isError, true);
  assert.equal((await paneTool("a", "read_panel", { ticket: opened.ticket, threadId: other.threadId })).structuredContent.activeThreadId, other.threadId);
  assert.equal((await paneTool("a", "save_session", { ticket: opened.ticket, threadId: other.threadId, patch: { effort: "low" } })).isError, true);
  const choice = await paneTool("a", "save_session", { ...opened, patch: { effort: "max" } });
  assert.equal(choice.structuredContent.selection.effort, "max");
  assert.throws(() => cli("a", "send", current.threadId, "--prompt", "read-only history"), /not managed/);
  assert.throws(() => cli("b", "resume", current.threadId, "--prompt", "not the owner"), /owning conversation/);
  assert.deepEqual(rpcCount(), callsBefore);

  const anchored = cli("a", "panel", current.threadId).ticket;
  const ownerFile = threadOwnerFile(stateDir, current.threadId);
  fs.renameSync(ownerFile, ownerFile + ".saved");
  fs.mkdirSync(ownerFile);
  try {
    assert.throws(() => cli("b", "resume", current.threadId, "--claim"), /rename/);
    assert.equal((await paneTool("a", "read_panel", { ticket: anchored })).structuredContent.activeThreadId, current.threadId);
  } finally {
    fs.rmdirSync(ownerFile);
    fs.renameSync(ownerFile + ".saved", ownerFile);
  }

  let scopes = 0;
  const fetchBeforeClaim = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    const auth = String(options?.headers?.Authorization || "");
    if (String(url).endsWith("/panel/scope") && auth.startsWith("Panel ") && matchesPanelOwner(auth.slice(6), "a") && ++scopes === 2) {
      cli("b", "resume", current.threadId, "--claim");
    }
    return fetchBeforeClaim(url, options);
  };
  try {
    const rebuilt = (await paneTool("a", "read_panel", opened)).structuredContent;
    assert.equal(rebuilt.home.current, null);
    assert.equal(rebuilt.home.currentThreadId, null);
    assert.deepEqual(rebuilt.home.selection, {});
  } finally {
    globalThis.fetch = fetchBeforeClaim;
  }
  assert.equal(scopes, 3);
  assert.equal((await paneTool("a", "read_panel", { ticket: anchored })).isError, true);
  assert.equal((await paneTool("b", "connect_panel")).structuredContent.threadId, current.threadId);
  cli("b", "resume", other.threadId);
  await restart();
  const previous = (await paneTool("a", "connect_panel")).structuredContent;
  assert.equal(previous.threadId, null);
  const previousPanel = (await paneTool("a", "read_panel", { ticket: previous.ticket })).structuredContent;
  assert.equal(previousPanel.activeThreadId, null);
  assert.equal(previousPanel.home.current, null);
  assert.deepEqual(new Set(previousPanel.home.recent.map(thread => thread.threadId)), new Set([old.threadId, current.threadId, other.threadId]));
  assert.equal((await paneTool("a", "read_panel", { ticket: previous.ticket, threadId: current.threadId })).structuredContent.activeThreadId, current.threadId);
  const newOwner = (await paneTool("b", "connect_panel")).structuredContent;
  const newPanel = (await paneTool("b", "read_panel", newOwner)).structuredContent;
  assert.equal(newPanel.home.current.threadId, other.threadId);
  assert.deepEqual(new Set(newPanel.home.recent.map(thread => thread.threadId)), new Set([current.threadId, old.threadId]));
}));

test("a resume without source cannot hide previously verified history", () => withBridge(async (cli, restart) => {
  const { threadId, logPath } = cli("a", "start", "--name", "Restored root");
  await restart(undefined, { MOCK_PANEL_SOURCELESS_RESUME: threadId });
  const { ticket } = cli("a", "panel", threadId);
  const stored = fs.readFileSync(logPath, "utf8");
  assert.throws(() => cli("a", "resume", threadId), /Cannot verify the source/);
  assert.deepEqual(rpcCalls("thread/read").map(call => call.threadId), [threadId]);
  assert.equal(fs.readFileSync(logPath, "utf8"), stored);
  assert.equal((await paneTool("a", "read_panel", { ticket })).structuredContent.activeThreadId, threadId);
  await restart();
  assert.equal((await paneTool("a", "connect_panel")).structuredContent.threadId, threadId);
}));

test("legacy logs need confirmed ownership and empty logs leave other history readable", () => withBridge(async (cli, restart) => {
  const legacy = cli("legacy", "start", "--name", "Legacy");
  const moved = cli("old-owner", "start");
  const elsewhere = cli("new-owner", "start");
  cli("new-owner", "resume", moved.threadId, "--claim");
  cli("new-owner", "resume", elsewhere.threadId);
  const older = cli("handoff", "start");
  const current = cli("handoff", "start");
  await restart(() => {
    for (const thread of [legacy, moved]) fs.unlinkSync(threadOwnerFile(stateDir, thread.threadId));
    fs.truncateSync(current.logPath, 0);
  });
  assert.equal((await paneTool("legacy", "connect_panel")).structuredContent.threadId, null);
  assert.equal((await paneTool("old-owner", "connect_panel")).structuredContent.threadId, null);
  assert.throws(() => cli("old-owner", "resume", moved.threadId), /verify the previous owner/);
  cli("legacy", "resume", legacy.threadId, "--claim");
  await restart();
  assert.equal((await paneTool("legacy", "connect_panel")).structuredContent.threadId, legacy.threadId);
  const opened = (await paneTool("handoff", "connect_panel")).structuredContent;
  assert.equal(opened.threadId, null);
  const panel = (await paneTool("handoff", "read_panel", { ticket: opened.ticket })).structuredContent;
  assert.equal(panel.activeThreadId, null);
  assert.equal(panel.home.current, null);
  assert.ok(panel.home.recent.some(thread => thread.threadId === older.threadId));
  assert.ok(panel.home.recent.some(thread => thread.threadId === legacy.threadId));
  assert.ok(!panel.home.recent.some(thread => thread.threadId === current.threadId));
}));

test("the MCP panel enforces strict ticket and write isolation while allowing local read-only browsing", () => withBridge(async cli => {
  const first = cli("a", "start", "--name", "Conversation A");
  const second = cli("b", "start", "--name", "Conversation B");
  const ownFork = cli("a", "fork", first.threadId);
  const { ticket } = cli("a", "panel", first.threadId);
  const other = cli("b", "panel", second.threadId).ticket;
  const manual = (await paneTool("a", "connect_panel")).structuredContent;
  assert.equal(manual.threadId, ownFork.threadId);
  // Explicit connect_panel({ ticket }) strictly rejects forged or foreign tickets (never silently re-issues)
  const oldBridgeTicket = other.split(".")[0] + "." + "A".repeat(43);
  assert.equal((await paneTool("b", "connect_panel", { ticket: oldBridgeTicket })).isError, true);
  assert.equal((await paneTool("b", "read_panel", { ticket: manual.ticket })).isError, true);
  assert.equal((await paneTool("b", "connect_panel", { ticket })).isError, true);
  const switched = (await paneTool("b", "connect_panel")).structuredContent;
  assert.equal(switched.threadId, second.threadId);
  assert.equal((await paneTool("b", "read_panel", { ticket: switched.ticket, threadId: first.threadId })).structuredContent.activeThreadId, first.threadId);
  assert.equal((await paneTool("b", "save_session", { ticket: switched.ticket, threadId: first.threadId, patch: { model: "denied" } })).isError, true);
  const targeted = (await paneTool("a", "connect_panel", { ticket })).structuredContent;
  assert.deepEqual(targeted, { ticket, threadId: first.threadId });
  assert.equal((await tool("connect_panel", { ticket: "invalid" })).isError, true);
  const scope = (await tool("read_panel", { ticket })).structuredContent;
  assert.equal(scope.activeThreadId, first.threadId);
  assert.deepEqual(new Set(scope.sessions.map(thread => thread.threadId)), new Set([first.threadId, ownFork.threadId, second.threadId]));
  assert.equal((await tool("read_panel", { ticket, threadId: ownFork.threadId })).structuredContent.activeThreadId, ownFork.threadId);
  assert.equal((await tool("read_panel", { ticket, threadId: second.threadId })).structuredContent.activeThreadId, second.threadId);
  assert.equal((await tool("read_panel", { ticket: other, threadId: first.threadId })).structuredContent.activeThreadId, first.threadId);
  const { port } = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json")));
  const response = await fetch("http://127.0.0.1:" + port + "/panel/scope", {
    method: "POST", headers: { Authorization: "Panel " + ticket, "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: second.threadId }),
  });
  assert.equal(response.status, 403);
  // Whitelist summary check: /panel/scope must NOT leak ownerConversationId, ownerGen, unackedNotificationsCount, logPath, or raw pendingRequests
  const scopeRaw = await fetch("http://127.0.0.1:" + port + "/panel/scope", {
    method: "POST", headers: { Authorization: "Panel " + ticket, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  }).then(r => r.json());
  assert.equal(scopeRaw.globalReadSupported, true);
  assert.equal(Number.isInteger(scopeRaw.catalogRevision), true);
  assert.equal(scopeRaw.liveStatus.pendingRequests, undefined);
  assert.equal(typeof scopeRaw.liveStatus.pendingRequestCounts, "object");
  for (const t of scopeRaw.liveStatus.threads) {
    assert.equal(Object.hasOwn(t, "ownerConversationId"), false);
    assert.equal(Object.hasOwn(t, "ownerGen"), false);
    assert.equal(Object.hasOwn(t, "unackedNotificationsCount"), false);
    assert.equal(Object.hasOwn(t, "logPath"), false);
  }
  const unrestricted = await fetch("http://127.0.0.1:" + port + "/status", {
    headers: { Authorization: "Panel " + ticket },
  });
  assert.equal(unrestricted.status, 401);
  cli("a", "send", ownFork.threadId, "--prompt", "mock_panel_child");
  cli("b", "send", second.threadId, "--prompt", "mock_panel_child");
  const ownChild = ownFork.threadId + "-child";
  const readChild = (await tool("read_panel", { ticket, threadId: ownChild })).structuredContent;
  assert.equal(readChild.activeThreadId, ownChild);
  assert.equal(readChild.active.meta.rootParentThreadId, ownFork.threadId);
  assert.ok(readChild.active.messages.some(message => message.text === "Child timeline for " + ownFork.threadId));
  assert.equal((await tool("save_session", { ticket, threadId: ownChild, patch: { model: "denied" } })).isError, true);
  assert.equal((await tool("read_panel", { ticket, threadId: second.threadId + "-child" })).structuredContent.activeThreadId, second.threadId + "-child");
  const historicalId = "historical-child";
  fs.writeFileSync(path.join(stateDir, "logs", historicalId + ".jsonl"), JSON.stringify({
    kind: "thread_meta", classification: "subagent", isSubagent: true,
    parentThreadId: first.threadId, rootParentThreadId: first.threadId,
  }) + "\n");
  assert.equal((await tool("read_panel", { ticket, threadId: historicalId })).structuredContent.activeThreadId, historicalId);
  // Live Bridge verified root beats stale SQLite subagent_spawn conflict
  const { DatabaseSync } = await import("node:sqlite");
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  const db = new DatabaseSync(path.join(process.env.CODEX_HOME, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT);");
  db.prepare("INSERT INTO threads VALUES (?, ?)").run(second.threadId, JSON.stringify({
    subAgent: { thread_spawn: { parent_thread_id: first.threadId } },
  }));
  db.close();
  const afterConflict = (await tool("read_panel", { ticket, threadId: second.threadId })).structuredContent;
  assert.equal(afterConflict.activeThreadId, second.threadId);
  assert.equal(afterConflict.active.meta.isSubagent, false);
  const { token } = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json")));
  const childControl = await fetch("http://127.0.0.1:" + port + "/send", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: ownChild, prompt: "must be rejected", ownerConversationId: "a" }),
  });
  assert.equal(childControl.status, 409);
  cli("b", "resume", first.threadId, "--claim");
  assert.equal((await tool("read_panel", { ticket })).isError, true);
  assert.equal((await tool("read_panel", { ticket: other, threadId: historicalId })).structuredContent.activeThreadId, historicalId);
}));

test("a mounted sidecar pane survives transient retryable state and connects when a draft gains an owner", async () => {
  let retryable = false, hasOwner = false, poll, draftShown = false;
  const elements = new Map(), rendered = [], calls = [];
  const docEl = { dataset: {}, appendChild() {} };
  const document = {
    documentElement: docEl, addEventListener() {},
    createElement() { return { style: {}, remove() {} }; },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    },
  };
  const context = vm.createContext({
    URLSearchParams,
    document,
    getComputedStyle: () => ({ color: "rgb(15, 23, 42)" }),
    window: {
      location: { search: "" },
      addEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      sidecar: {
        conversationId: "",
        async fetch(_url, init) {
          const { name } = JSON.parse(init.body);
          calls.push(name);
          if (retryable) {
            return { ok: false, status: 409, json: async () => ({ isError: true, error: "busy", code: "PANEL_RETRYABLE" }) };
          }
          if (name === "connect_panel") return { ok: true, status: 200, json: async () => ({ result: { ticket: hasOwner ? "grant" : null, threadId: hasOwner ? "bound" : null } }) };
          if (name === "read_settings") return { ok: true, status: 200, json: async () => ({ result: { model: "", effort: "", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" } }) };
          if (name === "read_draft") return { ok: true, status: 200, json: async () => ({ result: { supported: false, selection: {}, expiresAt: null, daemonOnline: false, daemonInstanceId: null } }) };
          if (name === "read_panel") return { ok: true, status: 200, json: async () => ({ result: { activeThreadId: "bound", home: { defaults: {} } } }) };
          return { ok: true, status: 200, json: async () => ({ result: {} }) };
        },
      },
    },
    AbortController,
    setTimeout(fn) { poll = fn; return 1; }, clearTimeout() {},
    chatRenderer: () => state => rendered.push(state.activeThreadId),
    panelControls: () => ({ reset() {}, draft() { draftShown = true; }, update() {}, loadModels() {} }),
  });
  for (const file of ["sidecars/codex_panel/view.js", "sidecars/codex_panel/transport.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  }
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(draftShown, true);
  assert.equal(document.getElementById("home").hidden, false);
  assert.equal(calls.includes("read_panel"), false);
  hasOwner = true;
  await poll();
  assert.equal(rendered.at(-1), "bound");
  retryable = true;
  await poll();
  assert.equal(document.getElementById("thread").hidden, false);
  assert.equal(document.getElementById("panel-notice").hidden, true);
  retryable = false;
  await poll();
  assert.equal(rendered.at(-1), "bound");
  assert.equal(calls.at(-1), "read_panel");
});

test("pending session choices and global defaults apply to a new thread, and home excludes current", () => withBridge(async cli => {
  const ownResult = async (name, args) => {
    const out = await paneTool("a", name, args);
    assert.equal(out.isError, undefined, out.content[0]?.text);
    return out.structuredContent;
  };
  const { ticket, threadId } = (await paneTool("a", "connect_panel")).structuredContent;
  assert.equal(threadId, null);
  const unbound = await ownResult("read_panel", { ticket });
  assert.equal(unbound.home.current, null);
  assert.deepEqual(unbound.home.recent, []);
  assert.equal(unbound.home.defaults.openDesktop, false);
  const catalog = await ownResult("model_catalog", { ticket });
  assert.deepEqual(catalog.models[0].supportedReasoningEfforts, ["low", "medium", "high"]);
  assert.equal(catalog.configuredEffort, "medium");
  await ownResult("save_settings", { ticket, patch: { model: "default-model", effort: "low" } });
  await ownResult("save_session", { ticket, threadId: null, patch: { model: "second-model", effort: "high" } });
  assert.equal((await ownResult("read_settings", { ticket })).model, "default-model");

  const first = cli("a", "start", "--name", "当前会话");
  const started = await ownResult("read_panel", { ticket });
  assert.equal(started.home.current.threadId, first.threadId);
  assert.equal(started.home.current.model, "second-model");
  assert.equal(started.home.current.effort, "high");
  assert.deepEqual(started.home.selection, {});
  assert.equal((await paneTool("a", "save_session", { ticket, threadId: null, patch: { effort: "low" } })).isError, true);

  const history = Array.from({ length: 9 }, () => cli("a", "fork", first.threadId).threadId);
  const latest = await ownResult("read_panel", { ticket, threadId: first.threadId });
  assert.equal(latest.activeThreadId, first.threadId);
  assert.equal(latest.home.current.threadId, history.at(-1));
  assert.equal(latest.home.recent.length, 8);
  assert.ok(!latest.home.recent.some(thread => thread.threadId === latest.home.current.threadId));
  const third = cli("b", "start");
  cli("a", "resume", third.threadId, "--claim");
  const claimed = await ownResult("read_panel", { ticket });
  assert.equal(claimed.home.current.threadId, third.threadId);
}));

test("implicit send inherits; session choices are owner-scoped and explicit send wins", () => withBridge(async cli => {
  const { threadId } = cli("a", "start", "--model", "original", "--effort", "high");
  const ticket = await preferencesTicket("a", threadId);
  const other = cli("b", "start");
  const otherTicket = await preferencesTicket("b", other.threadId);
  await result("save_settings", { ticket, patch: { model: "global", effort: "low" } });
  cli("a", "send", threadId, "--prompt", "inherit original");
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "model"), false);
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "effort"), false);
  assert.equal((await result("read_panel", { ticket })).home.current.model, "original");
  assert.equal((await result("read_panel", { ticket })).home.current.effort, "high");

  assert.equal((await tool("save_session", { ticket: otherTicket, threadId, patch: { model: "denied" } })).isError, true);
  await result("save_session", { ticket, threadId, patch: { model: "second-model", effort: "medium" } });
  cli("a", "send", threadId, "--prompt", "manual choice");
  const sent = rpcCalls("turn/start").at(-1);
  assert.deepEqual([sent.model, sent.effort], ["second-model", "medium"]);
  const changed = await result("read_panel", { ticket });
  assert.deepEqual([changed.home.current.model, changed.home.current.effort], ["second-model", "medium"]);
  assert.deepEqual(changed.home.selection, {});
  assert.equal((await result("read_panel", { ticket: otherTicket })).home.current.model, "mock-model");

  await result("save_session", { ticket, threadId, patch: { model: "original", effort: "high" } });
  cli("a", "send", threadId, "--model", "explicit", "--effort", "low", "--prompt", "explicit choice");
  const explicit = await result("read_panel", { ticket });
  assert.deepEqual([explicit.home.current.model, explicit.home.current.effort], ["explicit", "low"]);
  assert.equal(explicit.home.defaults.model, "global");
  assert.equal(explicit.home.defaults.effort, "low");
}));

test("claim denial cannot send configuration to an active foreign thread", () => withBridge(async cli => {
  const { threadId } = cli("a", "start", "--prompt", "plan_then_stay:working");
  assert.throws(() => cli("b", "resume", threadId, "--claim", "--model", "denied", "--effort", "high"));
  assert.deepEqual(rpcCalls("thread/read"), [{ threadId, includeTurns: false }]);
  assert.deepEqual(rpcCalls("thread/resume"), []);
  const { ticket } = cli("a", "panel", threadId);
  assert.equal((await result("read_panel", { ticket })).home.current.model, "mock-model");
}));

test("cold resume checks source and applies overrides on its first load", () => withBridge(async cli => {
  const cwd = fs.mkdtempSync(path.join(temp, "cold-cwd-"));
  const overrides = ["--model", "gpt-6.2-astra", "--effort", "max", "--cwd", cwd];
  assert.throws(() => cli("a", "resume", "cold-child", ...overrides), /confirmed top-level/);
  assert.deepEqual(rpcCalls("thread/resume"), []);

  const restored = cli("a", "resume", "cold-root", ...overrides);
  assert.equal(restored.ownerConversationId, "a");
  assert.deepEqual([restored.effective.model, restored.effective.effort, restored.effective.cwd], ["gpt-6.2-astra", "max", cwd]);
  assert.deepEqual(rpcCalls("thread/read").map(call => call.threadId), ["cold-child", "cold-root"]);
  assert.deepEqual(rpcCalls("thread/resume"), [{
    threadId: "cold-root", excludeTurns: true, model: "gpt-6.2-astra", cwd,
    config: { model_reasoning_effort: "max" },
  }]);
}));

test("a claim with rejected overrides keeps the previous owner and ticket", () => withBridge(async cli => {
  const { threadId } = cli("a", "start", "--model", "mock-model", "--effort", "low");
  const { ticket } = cli("a", "panel", threadId);
  const cwd = fs.mkdtempSync(path.join(temp, "other-cwd-"));
  assert.throws(() => cli("b", "resume", threadId, "--claim", "--cwd", cwd), /constraint mismatch.*cwd/);
  assert.throws(() => cli("b", "resume", threadId, "--claim", "--model", "second-model", "--effort", "high"), /constraint mismatch.*model.*effort/);
  assert.equal((await result("read_panel", { ticket })).activeThreadId, threadId);
  const { port, token } = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json")));
  const denied = await fetch("http://127.0.0.1:" + port + "/panel/grant", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ ownerConversationId: "b", threadId }),
  });
  assert.equal(denied.status, 403);
  cli("b", "resume", threadId, "--claim");
  assert.equal((await tool("read_panel", { ticket })).isError, true);
}));

test("global and session effort saves use the selected model's catalog", () => withBridge(async cli => {
  const { ticket: readTicket } = cli("a", "panel");
  assert.equal((await tool("save_settings", { ticket: readTicket, patch: { effort: "max" } })).isError, true);
  const ticket = await preferencesTicket("a");
  assert.equal((await tool("save_settings", { ticket, patch: { effort: "max" } })).isError, true);
  const settings = await result("save_settings", { ticket, patch: { model: "gpt-6.2-astra", effort: "ultra" } });
  assert.equal(settings.effort, "ultra");
  assert.equal((await result("read_settings", { ticket })).effort, "ultra");
  assert.equal((await tool("save_settings", { ticket, patch: { effort: "max" } })).isError, true);
  assert.equal((await tool("save_settings", { ticket, patch: { model: "gpt-6.2-sol" } })).isError, true);
  const { threadId } = cli("a", "start", "--model", "gpt-6.2-sol");
  assert.equal((await result("save_session", { ticket, threadId, patch: { effort: "max" } })).selection.effort, "max");
  assert.equal((await tool("save_session", { ticket, threadId, patch: { effort: "ultra" } })).isError, true);
  assert.equal((await tool("save_session", { ticket, threadId, patch: { model: "gpt-6.2-astra" } })).isError, true);
  assert.equal((await result("read_panel", { ticket })).home.selection.effort, "max");
  const catalogReads = rpcCalls("model/list").length;
  assert.equal((await result("save_session", { ticket, threadId, patch: { effort: "" } })).selection.effort, undefined);
  assert.equal((await result("save_settings", { ticket, patch: { effort: "" } })).effort, "");
  assert.equal(rpcCalls("model/list").length, catalogReads);
}));

test("settings writers in separate processes wait and recover when a writer exits", async () => {
  const dir = fs.mkdtempSync(path.join(temp, "settings-processes-"));
  const preferenceDir = path.join(dir, "config", "codex-supervisor");
  fs.mkdirSync(preferenceDir, { recursive: true });
  fs.writeFileSync(path.join(preferenceDir, "settings.lock"), "");
  const children = [];
  function writer(patch, hold = "") {
    const child = fork(path.join(root, "tests/fixtures/settings-writer.mjs"), [dir, JSON.stringify(patch), hold], {
      env: { ...process.env, AGY_CONFIG_DIR: path.dirname(preferenceDir) }, windowsHide: true,
    });
    const exit = once(child, "exit");
    children.push({ child, exit });
    const firstMessage = Promise.race([
      once(child, "message").then(([message]) => message),
      exit.then(() => { throw new Error("Writer exited before reporting lock state"); }),
    ]);
    return { child, exit, firstMessage };
  }
  try {
    const release = path.join(dir, "release");
    const first = writer({ model: "first" }, release);
    assert.equal(await first.firstMessage, "locked");
    const second = writer({ effort: "high" });
    assert.equal(await second.firstMessage, "busy");
    fs.writeFileSync(release, "");
    assert.deepEqual(await first.exit, [0, null]);
    assert.deepEqual(await second.exit, [0, null]);
    const file = path.join(preferenceDir, "settings.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { model: "first", effort: "high", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" });

    const crash = path.join(dir, "crash");
    const dead = writer({ model: "not-written" }, crash);
    assert.equal(await dead.firstMessage, "locked");
    const next = writer({ openDesktop: true });
    assert.equal(await next.firstMessage, "busy");
    dead.child.kill("SIGKILL");
    await dead.exit;
    assert.deepEqual(await next.exit, [0, null]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { model: "first", effort: "high", serviceTier: "", openDesktop: true, ignoredUpdateVersion: "" });
  } finally {
    for (const { child, exit } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exit;
    }
  }
});

test("thread settings notifications do not rewrite an active turn without its ID", () => withBridge(async cli => {
  const { threadId } = cli("a", "start", "--model", "selected", "--effort", "high");
  cli("a", "send", threadId, "--prompt", "mock_transfer_settings");
  const { ticket } = cli("a", "panel", threadId);
  const state = await result("read_panel", { ticket });
  assert.equal(state.home.current.model, "next-choice");
  assert.equal(state.home.current.effort, "low");
  assert.equal(state.active.meta.lastModelSub, "actual-reroute · effort:high");
  const { port } = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json")));
  const scope = await fetch("http://127.0.0.1:" + port + "/panel/scope", {
    method: "POST", headers: { Authorization: "Panel " + ticket, "Content-Type": "application/json" },
    body: "{}",
  }).then(response => response.json());
  assert.deepEqual(scope.liveStatus.threads.map(t => [t.model, t.effort, t.activeTurnModel, t.activeTurnEffort]), [
    ["next-choice", "low", "actual-reroute", "high"],
  ]);
}));

test("global settings survive concurrent patches and corrupt settings do not block dispatch", () => withBridge(async cli => {
  const ticket = await preferencesTicket("a");
  await Promise.all([
    result("save_settings", { ticket, patch: { model: "global" } }),
    result("save_settings", { ticket, patch: { effort: "low" } }),
  ]);
  fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(settingsFile)), previousOption: "old" }));
  assert.deepEqual((await result("read_settings", { ticket })), { model: "global", effort: "low", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" });
  fs.writeFileSync(settingsFile, "{malformed");
  const started = cli("a", "start", "--prompt", "plan_then_stay:working");
  cli("a", "steer", started.threadId, "--turn-id", started.turnId, "--prompt", "__complete_now__");
  await delay(50);
  cli("a", "send", started.threadId, "--prompt", "still working");
  assert.equal((await result("read_settings", { ticket })).model, "");
  assert.match(fs.readFileSync(path.join(stateDir, "daemon.log"), "utf8"), /settings\.json.*使用默认值/);
  assert.equal((await result("save_settings", { ticket, patch: { effort: "high" } })).model, "");
}));

test("session settings cannot be redirected outside the private state directory", () => withBridge(async cli => {
  const { threadId } = cli("a", "start");
  const ticket = await preferencesTicket("a", threadId);
  const selectionDir = path.join(stateDir, "session-settings");
  const outside = fs.mkdtempSync(path.join(temp, "outside-"));
  fs.renameSync(selectionDir, selectionDir + "-backup");
  fs.symlinkSync(outside, selectionDir, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await tool("save_session", { ticket, threadId, patch: { model: "denied" } })).isError, true);
  assert.deepEqual(fs.readdirSync(outside), []);
}));

test("usage keeps its baseline through resume and uses last after totals decrease", async () => {
  const day = new Date(2026, 10, 28, 12);
  const yesterday = new Date(2026, 10, 27, 12);
  const count = (inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens) =>
    ({ inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens: inputTokens + outputTokens });
  const record = (turnId, total, last, ts = day) => ({ kind: "token_usage", turnId, tokenUsage: { total, last }, ts });
  const completed = row => ({ kind: "event:turn_completed", turnId: row.turnId, ts: row.ts, data: { tokenUsage: { tokenUsage: row.tokenUsage } } });
  const first = count(80, 60, 20, 5);
  const second = count(240, 120, 60, 12);
  const initial = record("turn-a", first, first, yesterday);
  const later = record("turn-a", second, count(8, 2, 2, 1));
  const restarted = record("turn-a", second, count(8, 4, 2, 1));
  const oldFormat = completed(record("turn-b", count(280, 140, 70, 13), count(8, 1, 2, 1)));
  const regressed = record("turn-c", count(20, 2, 5, 0), count(4, 1, 1, 0));
  const firstFile = path.join(temp, "usage-deltas.jsonl");
  fs.writeFileSync(firstFile, [
    { kind: "thread_meta", action: "start" }, initial, later,
    { kind: "thread_meta", action: "subagent_update" }, completed(later), initial,
    { kind: "thread_meta", action: "resume" }, restarted, oldFormat, regressed, regressed,
  ].map(row => JSON.stringify(row)).join("\n") + '\n{"tokenUsage":');
  const stats = await readUsage([firstFile], day);
  assert.equal(stats.periods[0].totalTokens, 255);
  assert.equal(stats.periods[1].totalTokens, 355);
  assert.equal(stats.periods[3].totalTokens, 355);
  assert.equal(stats.periods[3].inputTokens, 284);
  assert.equal(stats.periods[3].cachedInputTokens, 141);
  assert.equal(stats.periods[3].outputTokens, 71);
  assert.equal(stats.periods[3].reasoningOutputTokens, 13);
  assert.equal(stats.periods[3].hitRate, 141 / 284);
  assert.equal(stats.periods[3].partial, 1);
  assert.deepEqual(Object.keys(stats.days).sort(), ["2026-11-27", "2026-11-28"]);
  assert.equal((await readUsage([], day)).periods[0].hitRate, null);
});

test("the MCP usage tool includes live and completed snapshots once and only for the granted threads", () => withBridge(async cli => {
  const record = cli("a", "start", "--prompt", "mock_usage");
  const { ticket } = cli("a", "panel", record.threadId);
  const other = cli("b", "start", "--prompt", "mock_usage");
  for (const [owner, rootId] of [["a", record.threadId], ["b", other.threadId]]) {
    cli(owner, "send", rootId, "--prompt", "mock_panel_child");
    const sample = { inputTokens: 100, cachedInputTokens: 65, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 };
    fs.appendFileSync(path.join(stateDir, "logs", rootId + "-child.jsonl"), JSON.stringify({
      ts: new Date(), kind: "token_usage", turnId: "child-sample", tokenUsage: { total: sample, last: sample },
    }) + "\n");
  }
  const stats = await result("read_usage", { ticket });
  assert.equal(stats.periods[0].totalTokens, 5_500_240);
  assert.equal(stats.periods[0].hitRate, 0.65);
  assert.equal(stats.periods[0].reasoningOutputTokens, 300_010);
  const types = fs.readFileSync(record.logPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).kind);
  assert.equal(types.filter(type => type === "token_usage").length, 2);
  assert.ok(types.includes("event:turn_completed"));
  assert.equal((await tool("read_usage", { ticket, threadId: "th-2" })).isError, true);
  assert.equal((await tool("read_usage", {})).isError, true);
}));

test("resuming an active turn does not count its identical completion snapshot again", () => withBridge(async cli => {
  const { threadId, turnId, logPath } = cli("a", "start", "--prompt", "mock_usage_until_steer");
  const { ticket } = cli("a", "panel", threadId);
  async function waitForLog(kind) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const rows = fs.readFileSync(logPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
      if (rows.some(row => row.kind === kind)) return rows;
      await delay(40);
    }
    assert.fail("Missing log record: " + kind);
  }
  await waitForLog("token_usage");
  assert.equal((await result("read_usage", { ticket })).periods[0].totalTokens, 100);
  cli("a", "resume", threadId);
  cli("a", "steer", threadId, "--turn-id", turnId, "--prompt", "__complete_now__");
  const rows = await waitForLog("event:turn_completed");
  const sample = rows.findIndex(row => row.kind === "token_usage");
  const resume = rows.findIndex(row => row.kind === "thread_meta" && row.action === "resume");
  const completion = rows.findIndex(row => row.kind === "event:turn_completed");
  assert.ok(sample >= 0 && sample < resume && resume < completion);
  assert.equal(rows[sample].turnId, turnId);
  assert.equal(rows[completion].turnId, turnId);
  assert.deepEqual(rows[completion].data.tokenUsage.tokenUsage, rows[sample].tokenUsage);
  assert.equal((await result("read_usage", { ticket })).periods[0].totalTokens, 100);
}));

test("update checks select the highest stable semantic version across pages and cache the result", async () => {
  let now = 0;
  let requests = 0;
  const check = createUpdateChecker(async (url, options) => {
    requests++;
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.redirect, "error");
    const location = new URL(url);
    assert.equal(location.hostname, "api.github.com");
    const markedNext = { headers: { link: '<https://invalid.example/>; rel="next"' } };
    if (location.searchParams.get("page") === "1") return Response.json([
      { tag_name: "latest" }, { tag_name: "2.0.0" }, { tag_name: "v9.0.0", draft: true },
      { tag_name: "v8.0.0", prerelease: true }, { tag_name: "v6.0.0-rc.1" },
      { tag_name: "v01.999.0" }, { tag_name: "v1.9.0" },
    ], markedNext);
    return Response.json([
      { tag_name: "v1.10.0", html_url: "https://invalid.example/",
        assets: [{ name: "codex-supervisor.zip", browser_download_url: "https://invalid.example/" }] },
      { tag_name: "v1.5.0" },
    ]);
  }, () => now);
  const first = await check();
  assert.equal(first.current, pluginVersion);
  assert.deepEqual(first.next, {
    version: "1.10.0", notesUrl: repositoryUrl + "/releases/tag/v1.10.0",
    zipUrl: repositoryUrl + "/releases/download/v1.10.0/codex-supervisor.zip",
  });
  assert.deepEqual(await check({ ignoredVersion: "1.10.0" }), { current: pluginVersion, next: null, ignored: true });
  assert.deepEqual(await check({ force: true, ignoredVersion: "1.10.0" }), {
    current: pluginVersion,
    next: {
      version: "1.10.0", notesUrl: repositoryUrl + "/releases/tag/v1.10.0",
      zipUrl: repositoryUrl + "/releases/download/v1.10.0/codex-supervisor.zip",
    },
    ignored: true,
  });
  assert.equal((await check({ ignoredVersion: "1.9.0" })).next.version, "1.10.0");
  assert.equal(requests, 4);
  now += 16 * 60 * 1000;
  await Promise.all([check(), check({ force: true })]);
  assert.equal(requests, 6);
});

test("update checks recover from API failure and hide non-upgrades", async () => {
  let requests = 0;
  const check = createUpdateChecker(async () => ++requests === 1 ?
    new Response(null, { status: 503 }) : Response.json([{ tag_name: "v" + pluginVersion }, { tag_name: "v1.0.0" }]));
  await assert.rejects(check(), /HTTP 503/);
  assert.deepEqual(await check(), { current: pluginVersion, next: null, ignored: false });
});

test("sidecar ignores only the selected version and exposes no install tool", () => withBridge(async () => {
  const ticket = await preferencesTicket("a");
  const release = await result("check_updates", { ticket });
  assert.equal(release.next.version, "1.5.9");
  await result("save_settings", { ticket, patch: { ignoredUpdateVersion: release.next.version } });
  assert.equal((await result("check_updates", { ticket })).ignored, true);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile)).ignoredUpdateVersion, "1.5.9");
  latestTag = "v1.6.0";
  assert.equal((await result("check_updates", { ticket, force: true })).next.version, "1.6.0");
  assert.equal((await tool("check_updates", {})).isError, true);
  assert.ok(!ALLOWED_SIDECAR_TOOLS.some(name => /install|replace/.test(name)));
  assert.equal((await tool("install_update", { ticket })).isError, true);
}));

test("cross-model session selection drops incompatible global default effort on start", () => withBridge(async cli => {
  const ticket = await preferencesTicket("a");
  await result("save_settings", { ticket, patch: { model: "gpt-6.2-sol", effort: "max" } });
  await result("save_session", { ticket, threadId: null, patch: { model: "gpt-6.2-astra" } });
  cli("a", "start", "--prompt", "cross model start");
  const started = rpcCalls("thread/start").at(-1);
  assert.equal(started.model, "gpt-6.2-astra");
  assert.equal(started.config, undefined);
}));

test("saveSettings propagates non-ENOENT read errors instead of overwriting preferences", async () => {
  const dir = fs.mkdtempSync(path.join(temp, "settings-eacces-"));
  const cfgDir = path.join(dir, "codex-supervisor");
  fs.mkdirSync(cfgDir, { recursive: true });
  const target = path.join(cfgDir, "settings.json");
  const original = { model: "gpt-6.2-sol", effort: "high", openDesktop: false, ignoredUpdateVersion: "" };
  fs.writeFileSync(target, JSON.stringify(original));
  const { createPreferences } = await import("../lib/preferences.mjs");
  const prevRead = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (path.resolve(String(file)) === path.resolve(settingsFile)) {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return prevRead.call(fs, file, ...rest);
  };
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(original));
  try {
    const prefs = createPreferences(dir, d => fs.mkdirSync(d, { recursive: true }), (f, v) => fs.writeFileSync(f, JSON.stringify(v)), () => {});
    await assert.rejects(() => prefs.saveSettings({ openDesktop: true }, () => {}), { code: "EACCES" });
  } finally {
    fs.readFileSync = prevRead;
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), original);
});

test("connect_panel does not respawn a stopped bridge daemon and returns offline fast-path", async () => {
  const daemonJson = path.join(stateDir, "daemon.json");
  fs.rmSync(daemonJson, { force: true });
  resetSidecarStateForTest();
  const res = await paneTool("conv-passive-stopped", "connect_panel", { passive: true });
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent.offline, true);
  assert.equal(fs.existsSync(daemonJson), false);
});

test("V7: persisted exclusions block log-less negative ancestors, offline unattached_subagent, and provisional roots from usage/tree", async () => {
  const { buildPanelState, resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");
  const isoDir = fs.mkdtempSync(path.join(temp, "v7-excl-"));
  const logsDir = path.join(isoDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const prevStateDir = process.env.CODEX_BRIDGE_STATE_DIR;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_BRIDGE_STATE_DIR = isoDir;
  process.env.CODEX_HOME = path.join(isoDir, "codex-home");
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  resetCachesForTest();
  try {
    const todayIso = new Date().toISOString();
    // 1. Valid v1.4.2 legacy root with event:turn_completed usage snapshot (no thread-owners)
    fs.writeFileSync(path.join(logsDir, "legacy-v142-ok.jsonl"), [
      { ts: todayIso, kind: "thread_meta", action: "start", name: "Legacy 1.4.2 Root", model: "gpt-6.2-sol", cwd: root },
      { ts: todayIso, kind: "event:turn_completed", turnId: "t1", data: { lastMessage: "done", tokenUsage: { tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 }, last: { inputTokens: 100, cachedInputTokens: 50, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 } } } } },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    // 2. v1.4.2 failed-turn legacy log without tokenUsage snapshot
    fs.writeFileSync(path.join(logsDir, "legacy-v142-fail.jsonl"), [
      { ts: todayIso, kind: "thread_meta", action: "start", name: "Legacy Failed Turn", model: "gpt-6.2-sol", cwd: root },
      { ts: todayIso, kind: "event:turn_error", turnId: "t-err", data: { error: "upstream failed" } },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    // 3. Log-less excluded parent ("ghost-ignored-parent") persisted in excluded-threads.json, with a descendant log carrying stale rootParentThreadId
    fs.writeFileSync(path.join(isoDir, "excluded-threads.json"), JSON.stringify({
      "ghost-ignored-parent": { kind: "ignored", ts: todayIso },
    }));
    fs.writeFileSync(path.join(logsDir, "descendant-of-ghost.jsonl"), [
      { ts: todayIso, kind: "thread_meta", action: "subagent_spawn", classification: "subagent", isSubagent: true, parentThreadId: "ghost-ignored-parent", rootParentThreadId: "legacy-v142-ok", name: "Descendant of ghost" },
      { ts: todayIso, kind: "token_usage", turnId: "t-ghost", tokenUsage: { total: { inputTokens: 500, outputTokens: 100, totalTokens: 600 }, last: { inputTokens: 500, outputTokens: 100, totalTokens: 600 } } },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    // 4. Offline unattached_subagent revocation log must NOT resurrect via stale parentThreadId
    fs.writeFileSync(path.join(logsDir, "revoked-unattached.jsonl"), [
      { ts: todayIso, kind: "thread_meta", action: "subagent_spawn", classification: "subagent", isSubagent: true, parentThreadId: "legacy-v142-ok", rootParentThreadId: "legacy-v142-ok", name: "Revoked sub" },
      { ts: todayIso, kind: "thread_meta", action: "revoke_provisional_root", classification: "unattached_subagent", isSubagent: true, parentThreadId: "legacy-v142-ok" },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    // 5. Offline provisional_root log must NOT be upgraded by stale SQLite top_level
    fs.writeFileSync(path.join(logsDir, "offline-provisional.jsonl"), [
      { ts: todayIso, kind: "thread_meta", action: "resume", classification: "provisional_root", sourceVerified: false, name: "Offline Prov" },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");
    // 6. Live provisional root (sourceVerified: false) can display standalone, MUST NOT enter usagePaths
    fs.writeFileSync(path.join(logsDir, "live-provisional.jsonl"), [
      { ts: todayIso, kind: "thread_meta", action: "resume", classification: "provisional_root", sourceVerified: false, name: "Live Prov" },
      { ts: todayIso, kind: "token_usage", turnId: "t-prov", tokenUsage: { total: { inputTokens: 900, outputTokens: 100, totalTokens: 1000 }, last: { inputTokens: 900, outputTokens: 100, totalTokens: 1000 } } },
    ].map(r => JSON.stringify(r)).join("\n") + "\n");

    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(process.env.CODEX_HOME, "state_5.sqlite"));
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT);");
    db.prepare("INSERT INTO threads VALUES (?, ?)").run("offline-provisional", JSON.stringify("cli"));
    db.close();

    const liveStatus = {
      threads: [{ threadId: "live-provisional", isSubagent: false, sourceVerified: false, status: "idle", updatedAt: todayIso }],
      classifications: {
        "ghost-ignored-parent": { kind: "ignored", sourceVerified: true },
        "live-provisional": { kind: "managed_root", sourceVerified: false },
      },
      pendingRequestCounts: {},
    };
    const st = await buildPanelState({ threadId: null }, { liveStatusOverride: liveStatus, home: { currentThreadId: null, selection: {}, defaults: {} } });
    const ids = new Set(st.sessions.map(s => s.threadId));
    assert.equal(st.activeThreadId, null);
    assert.ok(ids.has("legacy-v142-ok"));
    assert.ok(ids.has("legacy-v142-fail"));
    assert.ok(ids.has("live-provisional"));
    assert.equal(ids.has("descendant-of-ghost"), false);
    assert.equal(ids.has("revoked-unattached"), false);
    assert.equal(ids.has("offline-provisional"), false);

    // Offline cold read (no liveStatusOverride) still respects excluded-threads.json
    const cold = await buildPanelState({ threadId: null }, { home: { currentThreadId: null, selection: {}, defaults: {} } });
    const coldIds = new Set(cold.sessions.map(s => s.threadId));
    assert.equal(coldIds.has("descendant-of-ghost"), false);
    assert.equal(coldIds.has("revoked-unattached"), false);
    assert.equal(coldIds.has("offline-provisional"), false);

    // Usage excludes live provisional root, ghost descendant, and revoked subagent; recovers v1.4.2 completed snapshot cleanly
    const usageFiles = await buildPanelState({}, { liveStatusOverride: liveStatus, usagePaths: true });
    assert.ok(usageFiles.some(f => f.endsWith("legacy-v142-ok.jsonl")));
    assert.ok(!usageFiles.some(f => f.endsWith("live-provisional.jsonl")));
    assert.ok(!usageFiles.some(f => f.endsWith("descendant-of-ghost.jsonl")));
    assert.ok(!usageFiles.some(f => f.endsWith("revoked-unattached.jsonl")));
    const usage = await readUsage(usageFiles);
    assert.equal(usage.periods[0].totalTokens, 120);
  } finally {
    process.env.CODEX_BRIDGE_STATE_DIR = prevStateDir;
    process.env.CODEX_HOME = prevCodexHome;
    resetCachesForTest();
  }
});

test("V7: snapshot offset pagination reaches root #2001, survives deletion/reordering, and resets on expired token", async () => {
  const { buildPanelState, resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");
  const isoDir = fs.mkdtempSync(path.join(temp, "v7-page-"));
  const logsDir = path.join(isoDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const prevStateDir = process.env.CODEX_BRIDGE_STATE_DIR;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_BRIDGE_STATE_DIR = isoDir;
  process.env.CODEX_HOME = path.join(isoDir, "codex-home");
  resetCachesForTest();
  try {
    // Use liveStatusOverride with 2,005 synthetic roots + 1 subagent on root-2001 (fast in-memory!)
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    const threads = [];
    for (let i = 1; i <= 2005; i++) {
      const id = "r-" + String(i).padStart(4, "0");
      threads.push({
        threadId: id, isSubagent: false, status: "idle", name: "Session " + id,
        updatedAt: new Date(baseMs - i * 1000).toISOString(),
      });
    }
    threads.push({
      threadId: "sub-2001", isSubagent: true, parentThreadId: "r-2001", rootParentThreadId: "r-2001",
      agentPath: "/root/audit_2001", status: "idle", updatedAt: new Date(baseMs - 2001 * 1000).toISOString(),
    });
    const liveStatus = { threads, classifications: {}, pendingRequestCounts: {} };
    const homeOpt = { currentThreadId: null, selection: {}, defaults: {} };

    // Page 1 (limit 100)
    const p1 = await buildPanelState({ threadId: null, limit: 100, offset: 0 }, { liveStatusOverride: liveStatus, home: homeOpt });
    assert.equal(p1.totalRoots, 2005);
    assert.equal(p1.hasPrevRoots, false);
    assert.equal(p1.hasMoreRoots, true);
    assert.equal(p1.currentPage, 1);
    assert.equal(p1.totalPages, 21);
    assert.equal(p1.sessions.filter(s => !s.isSubagent).length, 100);

    // Between page 1 and page 2: delete r-0001 (already viewed) AND make r-0101 active (would move to index 0 on live re-sort!)
    const mutatedThreads = threads
      .filter(t => t.threadId !== "r-0001")
      .map(t => t.threadId === "r-0101" ? { ...t, status: "running" } : t);
    const liveMutated = { threads: mutatedThreads, classifications: {}, pendingRequestCounts: {} };
    const p2 = await buildPanelState({ threadId: null, limit: 100, offset: p1.nextOffset, pageToken: p1.pageToken }, { liveStatusOverride: liveMutated, home: homeOpt });
    const p2RootIds = p2.sessions.filter(s => !s.isSubagent).map(s => s.threadId);
    assert.equal(p2RootIds[0], "r-0101", "must not skip r-0101 even after r-0001 deletion and r-0101 activation");
    assert.ok(!p2RootIds.includes("r-0100"), "must not duplicate page-1 row r-0100");
    assert.equal(p2.totalRoots, 2004);

    // Jump straight to offset 2000 with same valid token -> opens root #2001 and its subagent
    const pLast = await buildPanelState({ threadId: "sub-2001", limit: 100, offset: 2000, pageToken: p1.pageToken }, { liveStatusOverride: liveStatus, home: homeOpt });
    assert.equal(pLast.activeThreadId, "sub-2001");
    assert.ok(pLast.sessions.some(s => s.threadId === "r-2001"));
    assert.ok(pLast.sessions.some(s => s.threadId === "sub-2001"));
    assert.equal(pLast.hasMoreRoots, false);

    // Expired/unknown pageToken on non-first page resets cleanly to page 1
    const resetPage = await buildPanelState({ threadId: null, limit: 100, offset: 100, pageToken: "expired-token" }, { liveStatusOverride: liveStatus, home: homeOpt });
    assert.equal(resetPage.pageReset, true);
    assert.equal(resetPage.offset, 0);
    assert.equal(resetPage.currentPage, 1);

    // Search by threadId finds r-2001 and sub-2001 across full index
    const search = await buildPanelState({ threadId: null, query: "r-2001" }, { liveStatusOverride: liveStatus, home: homeOpt });
    assert.equal(search.totalRoots, 1);
    assert.ok(search.sessions.some(s => s.threadId === "r-2001"));
    assert.ok(search.sessions.some(s => s.threadId === "sub-2001"));
  } finally {
    process.env.CODEX_BRIDGE_STATE_DIR = prevStateDir;
    process.env.CODEX_HOME = prevCodexHome;
    resetCachesForTest();
  }
});

test("V7: mixed-version legacy Bridge fallback keeps single-conversation isolation, and PANEL_RETRYABLE preserves view state", async () => {
  // 1. Verify view.js keeps current thread/page/query on PANEL_RETRYABLE instead of calling clear()
  const elements = new Map();
  const document = {
    hidden: false, addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    },
  };
  let retryDelay = 0;
  let cleared = 0;
  let readCount = 0;
  const context = vm.createContext({
    document, window: { addEventListener() {} }, AbortController,
    chatRenderer: () => (state, reset) => { if (reset) cleared++; },
    panelControls: () => ({ update() {}, loadModels() {}, reset() {} }),
    setTimeout(fn, ms) { retryDelay = ms; return 1; }, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/view.js"), "utf8"), context);
  const panel = context.startPanel((name) => {
    if (name === "connect_panel") return Promise.resolve({ ticket: "tok", threadId: "th-hist" });
    readCount++;
    if (readCount === 1) return Promise.resolve({ activeThreadId: "th-hist", sessions: [], home: { currentThreadId: null, defaults: {}, selection: {}, recent: [] }, etag: "e1" });
    return Promise.reject(Object.assign(new Error("retrying"), { code: "PANEL_RETRYABLE" }));
  });
  panel.reset();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  const clearedAfterInitial = cleared;
  // Trigger next poll via visibilitychange -> hits PANEL_RETRYABLE
  await panel.showError; // verify exported
  document.hidden = false;
  // Trigger refresh via back? No, invoke refresh via registered visibilitychange handler:
  let visCb;
  const doc2 = {
    hidden: false,
    addEventListener(ev, cb) { if (ev === "visibilitychange") visCb = cb; },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    },
  };
  let r2 = 0, cleared2 = 0, delay2 = 0;
  const ctx2 = vm.createContext({
    document: doc2, window: { addEventListener() {} }, AbortController,
    chatRenderer: () => (state, reset) => { if (reset) cleared2++; },
    panelControls: () => ({ update() {}, loadModels() {}, reset() {} }),
    setTimeout(fn, ms) { delay2 = ms; return 1; }, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/view.js"), "utf8"), ctx2);
  const p2 = ctx2.startPanel((name) => {
    if (name === "connect_panel") return Promise.resolve({ ticket: "tok", threadId: "th-hist" });
    r2++;
    if (r2 === 1) return Promise.resolve({ activeThreadId: "th-hist", sessions: [], home: { currentThreadId: null, defaults: {}, selection: {}, recent: [] }, etag: "e1" });
    return Promise.reject(Object.assign(new Error("busy"), { code: "PANEL_RETRYABLE" }));
  });
  p2.reset();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  const baseClears = cleared2;
  visCb();
  await new Promise(setImmediate);
  assert.equal(cleared2, baseClears, "PANEL_RETRYABLE must not call clear()");
  assert.equal(delay2, 1000, "PANEL_RETRYABLE schedules 1s retry");
  assert.equal(doc2.getElementById("thread").hidden, false);
});

test("V7: defaults change mid-read triggers automatic rebuild and legacy Bridge fallback strips globalReadSupported", () => withBridge(async cli => {
  const first = cli("a", "start", "--name", "Conv A");
  const second = cli("b", "start", "--name", "Conv B");
  const { ticket: tA } = (await paneTool("a", "connect_panel")).structuredContent;
  const { ticket: tB } = (await paneTool("b", "connect_panel")).structuredContent;
  // 1. Mid-read global defaults change forces rebuild with latest defaults
  let scopeCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const auth = String(options?.headers?.Authorization || "");
    if (String(url).endsWith("/panel/scope") && auth.startsWith("Panel ") && matchesPanelOwner(auth.slice(6), "b") && ++scopeCalls === 2) {
      await paneTool("a", "save_settings", { ticket: tA, patch: { model: "gpt-6.2-astra" } });
    }
    return origFetch(url, options);
  };
  try {
    const res = (await paneTool("b", "read_panel", { ticket: tB, threadId: null })).structuredContent;
    assert.equal(res.home.defaults.model, "gpt-6.2-astra");
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(scopeCalls, 3);

  // 2. Simulated legacy Bridge (no globalReadSupported / no catalogRevision) safely falls back to single-conversation isolation
  globalThis.fetch = async (url, options) => {
    const resp = await origFetch(url, options);
    if (!String(url).endsWith("/panel/scope")) return resp;
    const data = await resp.json();
    delete data.globalReadSupported;
    delete data.catalogRevision;
    return Response.json(data, { status: resp.status });
  };
  try {
    assert.equal((await paneTool("b", "read_panel", { ticket: tB, threadId: first.threadId })).isError, true);
    assert.equal((await paneTool("b", "read_panel", { ticket: tB, threadId: second.threadId })).structuredContent.activeThreadId, second.threadId);
  } finally {
    globalThis.fetch = origFetch;
  }
}));

test("V7 R2 regressions: real-Bridge exclusion->provisional->verify_root->restart, 42-root legacy fallback, pageToken ETag, usage retry, early error & controls", async () => {
  // 1. Real-Bridge E2E: exclusion -> provisional observation stays hidden -> late thread/started verify_root clears exclusion -> survives restart
  await withBridge(async (cli, restart) => {
    const targetId = "cold-excl-verify";
    // Step A: Resume fails with 409 when upstream reports internal_ignored -> daemon persists excluded-threads.json (log-less thread!)
    await restart(undefined, { MOCK_PANEL_INTERNAL_RESUME: targetId });
    assert.throws(() => cli("a", "resume", targetId), /Cannot resume subagent or internal/);
    const exclPath = path.join(stateDir, "excluded-threads.json");
    assert.equal(JSON.parse(fs.readFileSync(exclPath, "utf8"))[targetId]?.kind, "ignored");

    // Step B: Restart with sourceless resume -> provisional root (sourceVerified: false) MUST stay hidden while in persistedExclusions
    await restart(undefined, { MOCK_PANEL_SOURCELESS_RESUME: targetId, MOCK_PANEL_LATE_VERIFY_THREAD: targetId });
    cli("a", "resume", targetId);
    const { ticket: tProv } = (await paneTool("a", "connect_panel")).structuredContent;
    const pProv = (await paneTool("a", "read_panel", { ticket: tProv, threadId: null })).structuredContent;
    assert.equal(pProv.sessions.some(s => s.threadId === targetId), false, "provisional root must not override persistedExclusions");
    assert.equal(JSON.parse(fs.readFileSync(exclPath, "utf8"))[targetId]?.kind, "ignored");

    // Step C: Trigger deterministic late thread/started (source: "cli") -> verify_root clears persistedExclusions
    cli("a", "models");
    for (let attempt = 0; attempt < 40; attempt++) {
      const excl = JSON.parse(fs.readFileSync(exclPath, "utf8"));
      if (!excl[targetId]) break;
      await delay(25);
    }
    assert.equal(JSON.parse(fs.readFileSync(exclPath, "utf8"))[targetId], undefined, "late verify_root must clear persisted exclusion");

    // Step D: Restart again with zero new events -> thread stays visible and verified
    await restart();
    const { ticket: tFinal } = (await paneTool("a", "connect_panel")).structuredContent;
    const pFinal = (await paneTool("a", "read_panel", { ticket: tFinal, threadId: targetId })).structuredContent;
    assert.equal(pFinal.activeThreadId, targetId);
  });

  // 2. Legacy allowedRoots fallback with 42 roots: requesting #41 while #42 is bound must NOT evict #41
  const { buildPanelState, resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");
  const isoDir = fs.mkdtempSync(path.join(temp, "v7-r2-"));
  fs.mkdirSync(path.join(isoDir, "logs"), { recursive: true });
  const prevState = process.env.CODEX_BRIDGE_STATE_DIR;
  const prevHome = process.env.CODEX_HOME;
  process.env.CODEX_BRIDGE_STATE_DIR = isoDir;
  process.env.CODEX_HOME = path.join(isoDir, "codex-home");
  resetCachesForTest();
  try {
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    const threads = [];
    const rootIds = [];
    for (let i = 1; i <= 42; i++) {
      const id = "leg-" + String(i).padStart(2, "0");
      rootIds.push(id);
      threads.push({
        threadId: id, isSubagent: false, status: "idle",
        name: i === 1 ? "Blue" : ("Session " + id),
        cwd: i === 1 ? path.join(isoDir, "Red") : isoDir,
        updatedAt: new Date(baseMs - i * 1000).toISOString(),
      });
    }
    const liveStatus = { threads, classifications: {}, pendingRequestCounts: {} };
    const legSt = await buildPanelState(
      { threadId: "leg-41" },
      { rootIds, liveStatusOverride: liveStatus, home: { currentThreadId: "leg-42", selection: {}, defaults: {} } }
    );
    assert.equal(legSt.activeThreadId, "leg-41");
    assert.ok(legSt.sessions.some(s => s.threadId === "leg-41"));

    // 3. Per-field query matching (projectName "Red" + name "Blue" must NOT match cross-field "red blue")
    const crossField = await buildPanelState({ threadId: null, query: "red blue" }, { liveStatusOverride: liveStatus, home: { currentThreadId: null, selection: {}, defaults: {} } });
    assert.equal(crossField.totalRoots, 0);

    // 4. Expired pageToken changes ETag (never returns unchanged:true with stale token) + currentPage stays 2 after page-1 deletion
    const p1 = await buildPanelState({ threadId: null, limit: 2, offset: 0 }, { liveStatusOverride: liveStatus, home: { currentThreadId: null, selection: {}, defaults: {} }, nowMs: 1000 });
    const p1Expired = await buildPanelState({ threadId: null, limit: 2, offset: 0, pageToken: p1.pageToken, etag: p1.etag }, { liveStatusOverride: liveStatus, home: { currentThreadId: null, selection: {}, defaults: {} }, nowMs: 1000 + 6 * 60 * 1000 });
    assert.notEqual(p1Expired.unchanged, true);
    assert.notEqual(p1Expired.pageToken, p1.pageToken);

    const afterDel = { threads: threads.filter(t => t.threadId !== "leg-01"), classifications: {}, pendingRequestCounts: {} };
    const p2 = await buildPanelState({ threadId: null, limit: 2, offset: p1Expired.nextOffset, pageToken: p1Expired.pageToken }, { liveStatusOverride: afterDel, home: { currentThreadId: null, selection: {}, defaults: {} }, nowMs: 1000 + 6 * 60 * 1000 + 10 });
    assert.equal(p2.hasPrevRoots, true);
    assert.equal(p2.currentPage, 2);
  } finally {
    process.env.CODEX_BRIDGE_STATE_DIR = prevState;
    process.env.CODEX_HOME = prevHome;
    resetCachesForTest();
  }

  // 5. Non-JSON HTTP 502 error from sidecar transport surfaces readable error message
  let badCall;
  const badCtx = vm.createContext({
    URLSearchParams,
    setTimeout: fn => { queueMicrotask(fn); return 1; },
    document: { documentElement: { dataset: {}, appendChild() {} }, createElement() { return { style: {}, remove() {} }; } },
    getComputedStyle: () => ({ getPropertyValue: () => "", color: "rgb(255, 255, 255)" }),
    window: {
      location: { search: "" },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      sidecar: {
        conversationId: "a",
        fetch: async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("bad json"); } }),
      },
    },
    startPanel: (call) => { badCall = call; return { reset() {} }; },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/transport.js"), "utf8"), badCtx);
  await assert.rejects(() => badCall("read_panel", {}), /HTTP 502/);

  // 6. Usage page retries on PANEL_RETRYABLE after 1000ms
  const uEls = new Map();
  const uDoc = {
    hidden: false, addEventListener() {},
    getElementById(id) {
      if (!uEls.has(id)) uEls.set(id, { textContent: "", hidden: false, replaceChildren() {} });
      return uEls.get(id);
    },
  };
  let usageCalls = 0, usageRetryCb = null, usageRetryMs = 0;
  const uCtx = vm.createContext({
    document: uDoc, window: { addEventListener() {} }, AbortController,
    chatRenderer: () => () => {},
    panelControls: () => ({ update() {}, loadModels() {}, reset() {} }),
    renderUsage: () => { uEls.get("usage-status").textContent = "rendered"; },
    setTimeout(fn, ms) { if (ms === 1000) { usageRetryCb = fn; usageRetryMs = ms; } return 1; },
    clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/view.js"), "utf8"), uCtx);
  const uPanel = uCtx.startPanel((name) => {
    if (name === "connect_panel") return Promise.resolve({ ticket: "tok", threadId: null });
    if (name === "read_panel") return Promise.resolve({ activeThreadId: null, sessions: [], home: { currentThreadId: null, defaults: {}, selection: {}, recent: [] }, etag: "u1" });
    if (name === "read_usage") {
      usageCalls++;
      if (usageCalls === 1) return Promise.reject(Object.assign(new Error("busy"), { code: "PANEL_RETRYABLE" }));
      return Promise.resolve({ today: "2026-12-01", start: "2025-12-02", periods: [{}, {}, {}, {}], days: {} });
    }
    return Promise.resolve({});
  });
  uPanel.reset();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  uDoc.getElementById("usage-nav").onclick();
  await new Promise(setImmediate);
  assert.equal(usageCalls, 1);
  assert.equal(usageRetryMs, 1000);
  await usageRetryCb();
  assert.equal(usageCalls, 2);
  assert.equal(uDoc.getElementById("usage-data").hidden, false);
});

test("V7 R3 regressions: exclusion cap/SQLite-indirect cold start, legacy Bridge MCP pagination & selection fallback, and PANEL_RETRYABLE 409 propagation", async () => {
  const { DatabaseSync } = await import("node:sqlite");

  // 1a & 1b. Real-Bridge cold-start tests for persistedExclusions retention (>2000 referenced ancestors + SQLite indirect parent chain)
  await withBridge(async (cli, restart) => {
    const logsDir = path.join(stateDir, "logs");
    const exclPath = path.join(stateDir, "excluded-threads.json");
    const dbPath = path.join(stateDir, "r3-state.sqlite");
    fs.mkdirSync(logsDir, { recursive: true });
    const prevDbEnv = process.env.CODEX_STATE_DB;
    process.env.CODEX_STATE_DB = dbPath;
    try {

    // Create SQLite DB with intermediate subagent node pointing to log-less negative ancestor
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, source TEXT)");
    db.prepare("INSERT INTO threads (id, cwd, model, source) VALUES (?, ?, ?, ?)").run(
      "mid-sqlite-node",
      root,
      "gpt-5.4",
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: "neg-sqlite-anc", depth: 1 } } })
    );
    db.close();

    // Write valid root + descendant log referencing mid-sqlite-node (with stale rootParentThreadId pointing to good-root)
    const todayIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(logsDir, "good-root.jsonl"),
      JSON.stringify({ kind: "thread_meta", action: "start", threadId: "good-root", classification: "managed_root", sourceVerified: true, cwd: root }) + "\n" +
      JSON.stringify({ kind: "token_usage", turnId: "t1", ts: todayIso, tokenUsage: { total: { totalTokens: 100, inputTokens: 80, cachedInputTokens: 40, outputTokens: 20 }, last: { totalTokens: 100, inputTokens: 80, cachedInputTokens: 40, outputTokens: 20 } } }) + "\n"
    );
    fs.writeFileSync(
      path.join(logsDir, "desc-via-sqlite.jsonl"),
      JSON.stringify({ kind: "thread_meta", action: "start", threadId: "desc-via-sqlite", classification: "managed_subagent", isSubagent: true, parentThreadId: "mid-sqlite-node", rootParentThreadId: "good-root", cwd: root }) + "\n" +
      JSON.stringify({ kind: "token_usage", turnId: "t1", ts: todayIso, tokenUsage: { total: { totalTokens: 999, inputTokens: 800, cachedInputTokens: 0, outputTokens: 199 }, last: { totalTokens: 999, inputTokens: 800, cachedInputTokens: 0, outputTokens: 199 } } }) + "\n"
    );

    // Case 1a: Pre-seed 2,000 log-less referenced ancestors + 1 SQLite-indirect ancestor, then record 2,002nd negative exclusion
    const allAnc = {};
    const lines = [];
    for (let i = 1; i <= 2000; i++) {
      const aid = "anc-ref-" + i;
      allAnc[aid] = { kind: "ignored", ts: "2026-12-01T00:00:00.000Z" };
      lines.push(JSON.stringify({ kind: "thread_meta", threadId: "bulk-refs", parentThreadId: aid }));
    }
    allAnc["neg-sqlite-anc"] = { kind: "ignored", ts: "2026-12-01T00:00:00.000Z" };
    fs.writeFileSync(path.join(logsDir, "bulk-refs.jsonl"), lines.join("\n") + "\n");
    fs.writeFileSync(exclPath, JSON.stringify(allAnc));

    // Restart Bridge with CODEX_STATE_DB pointing to our test DB and trigger a new exclusion (#2002)
    await restart(undefined, { CODEX_STATE_DB: dbPath, MOCK_PANEL_INTERNAL_RESUME: "neg-extra-2002" });
    assert.throws(() => cli("a", "resume", "neg-extra-2002"), /Cannot resume subagent or internal/);
    const afterWrite = JSON.parse(fs.readFileSync(exclPath, "utf8"));
    assert.equal(afterWrite["anc-ref-1"]?.kind, "ignored", "referenced ancestor #1 must survive write");
    assert.equal(afterWrite["neg-sqlite-anc"]?.kind, "ignored", "SQLite-indirect negative ancestor must survive write");
    assert.equal(afterWrite["neg-extra-2002"]?.kind, "ignored", "2002nd negative exclusion must survive write");

    // Cold-restart Bridge and verify loadPersistedExclusions preserves ALL 2,002 entries
    await restart(undefined, { CODEX_STATE_DB: dbPath });
    const { ticket } = (await paneTool("a", "connect_panel")).structuredContent;
    const panelRes = (await paneTool("a", "read_panel", { ticket, threadId: null })).structuredContent;
    assert.equal(panelRes.sessions.some(s => s.threadId === "desc-via-sqlite"), false, "descendant via SQLite-indirect negative ancestor must stay hidden");

    // Trigger one more unreferenced exclusion after cold restart to confirm loadPersistedExclusions did not truncate at 2000
    await restart(undefined, { CODEX_STATE_DB: dbPath, MOCK_PANEL_INTERNAL_RESUME: "neg-extra-2003" });
    assert.throws(() => cli("a", "resume", "neg-extra-2003"), /Cannot resume subagent or internal/);
    const afterReload = JSON.parse(fs.readFileSync(exclPath, "utf8"));
    assert.equal(afterReload["neg-extra-2002"]?.kind, "ignored", "2002nd entry must survive cold restart load");
    assert.equal(afterReload["neg-sqlite-anc"]?.kind, "ignored", "SQLite-indirect ancestor must survive cold restart load");

    // Case 1b: 2,000 unreferenced exclusions + neg-sqlite-anc at oldest slot -> adding 2,001st unreferenced evicts oldest unreferenced, NEVER neg-sqlite-anc
    fs.unlinkSync(path.join(logsDir, "bulk-refs.jsonl"));
    const unref = { "neg-sqlite-anc": { kind: "ignored", ts: "2026-12-01T00:00:00.000Z" } };
    for (let i = 1; i <= 2000; i++) unref["unref-old-" + i] = { kind: "ignored", ts: "2026-12-01T00:00:00.000Z" };
    fs.writeFileSync(exclPath, JSON.stringify(unref));
    await restart(undefined, { CODEX_STATE_DB: dbPath, MOCK_PANEL_INTERNAL_RESUME: "unref-new-2001" });
    assert.throws(() => cli("a", "resume", "unref-new-2001"), /Cannot resume subagent or internal/);
    const afterEvict = JSON.parse(fs.readFileSync(exclPath, "utf8"));
    assert.equal(afterEvict["neg-sqlite-anc"]?.kind, "ignored", "SQLite-indirect ancestor must never be evicted");
    assert.equal(afterEvict["unref-old-1"], undefined, "oldest unreferenced exclusion should be evicted");
    assert.equal(afterEvict["unref-new-2001"]?.kind, "ignored");

    // Confirm usage excludes desc-via-sqlite (only 100 tokens from good-root, not 999 from desc-via-sqlite)
    const { ticket: tUsage } = (await paneTool("a", "connect_panel")).structuredContent;
    const usage = (await paneTool("a", "read_usage", { ticket: tUsage })).structuredContent;
    const allDayTokens = Object.values(usage.days || {}).reduce((acc, d) => acc + (d.totalTokens || 0), 0);
    assert.equal(allDayTokens, 100, "descendant of SQLite-indirect negative ancestor must not leak into usage");

    // Case 1c: Transient EBUSY while reading a descendant log must fail closed and skip eviction
    const ebusyLog = path.join(logsDir, "desc-ebusy.jsonl");
    fs.writeFileSync(
      ebusyLog,
      JSON.stringify({ kind: "thread_meta", threadId: "desc-ebusy", parentThreadId: "ebusy-neg-anc", rootParentThreadId: "good-root" }) + "\n"
    );
    const preloadPath = path.join(stateDir, "ebusy-preload.mjs");
    fs.writeFileSync(
      preloadPath,
      'import fs from "node:fs"; const orig = fs.readFileSync; fs.readFileSync = function(p, ...a) { if (String(p).endsWith("desc-ebusy.jsonl")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return orig.call(this, p, ...a); };\n'
    );
    const ebusyExcl = { "ebusy-neg-anc": { kind: "ignored", ts: "2026-12-01T00:00:00.000Z" } };
    for (let i = 1; i <= 2000; i++) ebusyExcl["ebusy-fill-" + i] = { kind: "ignored", ts: "2026-12-01T00:00:00.000Z" };
    fs.writeFileSync(exclPath, JSON.stringify(ebusyExcl));
    const preloadUrl = new URL("file:///" + preloadPath.replace(/\\/g, "/")).href;
    await restart(undefined, {
      CODEX_STATE_DB: dbPath,
      NODE_OPTIONS: "--import=" + preloadUrl,
      MOCK_PANEL_INTERNAL_RESUME: "ebusy-new-2001",
    });
    assert.throws(() => cli("a", "resume", "ebusy-new-2001"), /Cannot resume subagent or internal/);
    const afterEbusy = JSON.parse(fs.readFileSync(exclPath, "utf8"));
    assert.equal(afterEbusy["ebusy-neg-anc"]?.kind, "ignored", "EBUSY during log scan must skip eviction and preserve earliest negative ancestor");
    assert.equal(afterEbusy["ebusy-new-2001"]?.kind, "ignored");
    } finally {
      if (prevDbEnv === undefined) delete process.env.CODEX_STATE_DB;
      else process.env.CODEX_STATE_DB = prevDbEnv;
    }
  });

  // 2. Legacy Bridge selection fallback (controls.js + buildPanelState) vs new Bridge explicit null
  const { buildPanelState, resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");
  const isoDir = fs.mkdtempSync(path.join(temp, "v7-r3-"));
  fs.mkdirSync(path.join(isoDir, "logs"), { recursive: true });
  const prevState = process.env.CODEX_BRIDGE_STATE_DIR;
  const prevHome = process.env.CODEX_HOME;
  process.env.CODEX_BRIDGE_STATE_DIR = isoDir;
  process.env.CODEX_HOME = path.join(isoDir, "codex-home");
  resetCachesForTest();
  try {
    const liveBound = {
      threads: [{ threadId: "t-leg-sel", isSubagent: false, status: "idle", model: "gpt-5.4", effort: "high", name: "Bound", cwd: isoDir, updatedAt: "2026-12-01T00:00:00.000Z" }],
      classifications: {},
      pendingRequestCounts: {},
    };
    const legacyState = await buildPanelState(
      { threadId: null },
      { rootIds: ["t-leg-sel"], liveStatusOverride: liveBound, home: { currentThreadId: "t-leg-sel", selection: {}, defaults: { openDesktop: false } } }
    );
    assert.equal(Object.prototype.hasOwnProperty.call(legacyState.home, "currentModel"), false, "legacy Bridge home must omit currentModel");
    const newNullState = await buildPanelState(
      { threadId: null },
      { liveStatusOverride: liveBound, home: { currentThreadId: "t-leg-sel", currentModel: null, currentEffort: null, selection: {}, defaults: { openDesktop: false } } }
    );
    assert.equal(newNullState.home.currentModel, null, "new Bridge explicit null currentModel must be preserved");

    const makeCtrlDoc = () => {
      const els = new Map();
      const mk = () => ({ value: "", disabled: false, checked: false, hidden: false, textContent: "", dataset: {}, className: "", classList: { add() {}, remove() {}, toggle() {} }, options: [], add(o) { this.options.push(o); }, replaceChildren(...kids) { this.options = kids; } });
      return {
        getElementById(id) { if (!els.has(id)) els.set(id, mk()); return els.get(id); },
        createElement() { return mk(); },
      };
    };
    const runControls = async (homePayload) => {
      const doc = makeCtrlDoc();
      const ctx = vm.createContext({
        document: doc,
        Option: class { constructor(text, value) { this.text = text; this.value = value; } },
        setTimeout, clearTimeout,
      });
      vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/service-tier-ui.js"), "utf8"), ctx);
      vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/controls.js"), "utf8"), ctx);
      const ctrl = ctx.panelControls(() => Promise.resolve({
        configuredModel: "gpt-5.4", configuredEffort: "medium",
        models: [{ id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true, supportedReasoningEfforts: ["low", "medium", "high"] }],
      }));
      ctrl.update(homePayload);
      await ctrl.loadModels();
      return doc;
    };
    const legacyDoc = await runControls(legacyState.home);
    assert.equal(legacyDoc.getElementById("session-effort").disabled, false, "legacy Bridge fallback must keep sessionEffort enabled using current.model");
    const newNullDoc = await runControls(newNullState.home);
    assert.equal(newNullDoc.getElementById("session-effort").disabled, true, "new Bridge explicit currentModel:null must keep sessionEffort disabled");
  } finally {
    process.env.CODEX_BRIDGE_STATE_DIR = prevState;
    process.env.CODEX_HOME = prevHome;
    resetCachesForTest();
  }

  // 3. Legacy Bridge 42-root pagination/search AND HTTP 409 PANEL_RETRYABLE through actual sidecar main.mjs path
  const origFetch = globalThis.fetch;
  const legacyTok = createPanelAccess(new Map(), new Map()).issue("a");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "daemon.json"), JSON.stringify({ port: 43210, token: "mock-tok" }));
  const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
  const legacy42Threads = [];
  const legacy42Ids = [];
  for (let i = 1; i <= 42; i++) {
    const id = "mcp-leg-" + String(i).padStart(2, "0");
    legacy42Ids.push(id);
    legacy42Threads.push({
      threadId: id, isSubagent: false, status: "idle",
      name: i === 42 ? "NeedleTarget" : ("Legacy " + id),
      cwd: root,
      updatedAt: new Date(baseMs - i * 1000).toISOString(),
    });
  }
  let returnRetryable409 = false;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/panel/scope")) {
      if (returnRetryable409) {
        return { ok: false, status: 409, json: async () => ({ error: "面板状态正在更新，请稍候重试。", code: "PANEL_RETRYABLE" }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          threadId: "mcp-leg-42",
          threadIds: legacy42Ids,
          currentThreadId: "mcp-leg-42",
          selection: {},
          defaults: { openDesktop: false },
          liveStatus: { threads: legacy42Threads, pendingRequests: [] },
        }),
      };
    }
    throw new Error("unexpected fetch " + url);
  };
  try {
    const p1 = (await paneTool("a", "read_panel", { ticket: legacyTok, threadId: null })).structuredContent;
    assert.equal(p1.totalRoots, 42);
    assert.equal(p1.hasMoreRoots, true);
    assert.equal(p1.offset, 0);
    assert.equal(p1.nextOffset, 40);
    assert.ok(p1.sessions.some(s => s.threadId === "mcp-leg-40"), "pinned bound root must NOT evict page-1 item #40");
    assert.ok(p1.sessions.some(s => s.threadId === "mcp-leg-42"), "pinned bound root #42 must still be present");

    const p2 = (await paneTool("a", "read_panel", { ticket: legacyTok, threadId: null, offset: p1.nextOffset, pageToken: p1.pageToken })).structuredContent;
    assert.equal(p2.offset, 40);
    assert.deepEqual(p2.sessions.map(s => s.threadId), ["mcp-leg-41", "mcp-leg-42"]);
    const seenAcrossPages = new Set([...p1.sessions, ...p2.sessions].map(s => s.threadId));
    assert.equal(seenAcrossPages.size, 42, "all 42 roots must be reachable across page 1 + page 2");

    const qRes = (await paneTool("a", "read_panel", { ticket: legacyTok, threadId: null, query: "needletarget" })).structuredContent;
    assert.equal(qRes.totalRoots, 1);
    assert.deepEqual(qRes.sessions.map(s => s.threadId), ["mcp-leg-42"]);

    returnRetryable409 = true;
    const retryRes = await paneTool("a", "read_panel", { ticket: legacyTok, threadId: null });
    assert.equal(retryRes.isError, true);
    assert.equal(retryRes._meta?.code, "PANEL_RETRYABLE");
  } finally {
    globalThis.fetch = origFetch;
  }
});
