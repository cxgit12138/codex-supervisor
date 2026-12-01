import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPanelAccess } from "../skills/codex-supervisor/scripts/panel-access.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-panel-test-"));
const stateDir = path.join(temp, "state");
const configDir = path.join(temp, "config");
const settingsFile = path.join(configDir, "codex-supervisor", "settings.json");
const rpcLog = path.join(temp, "rpc.jsonl");
process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
process.env.CODEX_HOME = path.join(temp, "codex");
process.env.AGY_CONFIG_DIR = configDir;
const { handle } = await import("../mcp/server.mjs");
const tool = (name, args = {}) => handle("tools/call", { name, arguments: args });
async function result(name, args) {
  const output = await tool(name, args);
  assert.equal(output.isError, undefined, output.content[0]?.text);
  return output.structuredContent;
}
const rpcCalls = method => fs.readFileSync(rpcLog, "utf8").trim().split("\n").map(line => JSON.parse(line))
  .filter(call => call.method === method).map(call => call.params);
after(() => fs.rmSync(temp, { recursive: true, force: true }));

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

test("MCP advertises one panel and an anonymous open does not disclose a thread", async () => {
  const { tools } = await handle("tools/list");
  assert.equal(tools.filter(item => item._meta?.["com.google.antigravity/ui"]).length, 1);
  assert.equal((await tool("open_thread")).structuredContent, undefined);
  for (const args of [{ conversationId: "a" }, { threadId: "thread-a" }, { callId: "123" }]) {
    assert.equal((await tool("open_thread", args)).isError, true);
  }
  assert.equal((await tool("read_panel")).isError, true);
  const { contents } = await handle("resources/read", { uri: "ui://codex-supervisor/thread.html" });
  assert.match(contents[0].text, /COLLAPSE_TRIGGER_PX = COLLAPSE_MAX_PX \+ 56/);
  assert.match(contents[0].text, /app\.connect\(/);
  assert.equal(fs.existsSync(path.join(root, "sidecars", "codex_panel", "sidecar.json")), false);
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
  const seen = [], pending = [];
  const context = vm.createContext({
    document, window: { addEventListener() {} }, AbortController,
    chatRenderer: () => state => seen.push(state.activeThreadId),
    panelControls: () => ({ update() {}, loadModels() {}, reset() {} }),
    setTimeout: () => 1, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "mcp/panel/view.js"), "utf8"), context);
  const panel = context.startPanel((_, args, signal) => new Promise(resolve => pending.push({ args, signal, resolve })));
  panel.reset("old");
  panel.reset("new");
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].args.threadId, undefined);
  assert.equal(pending[1].args.etag, undefined);
  pending[0].resolve({ activeThreadId: "old-thread", home: {} });
  pending[1].resolve({ activeThreadId: "new-thread", home: {} });
  await new Promise(setImmediate);
  assert.ok(!seen.includes("old-thread"));
  assert.equal(seen.at(-1), "new-thread");
});

test("changing host conversation discards a pending panel grant", async () => {
  let app;
  const resets = [];
  const context = vm.createContext({
    document: { documentElement: { dataset: {} } }, matchMedia: () => ({ matches: false }),
    startPanel: () => ({ reset: ticket => resets.push(ticket) }),
    SupervisorSDK: { App: class {
      constructor() { app = this; }
      connect() { return Promise.resolve(); }
      getHostContext() { return { conversationId: "a" }; }
    } },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "mcp/transport.js"), "utf8"), context);
  await Promise.resolve();
  app.ontoolinput({ arguments: { ticket: "a-ticket" } });
  app.onhostcontextchanged({ theme: "dark" });
  assert.equal(resets.at(-1), "a-ticket");
  app.onhostcontextchanged({ conversationId: "b" });
  assert.equal(resets.at(-1), undefined);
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
  vm.runInContext(fs.readFileSync(path.join(root, "mcp/panel/controls.js"), "utf8"), context);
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
});

async function withBridge(run) {
  for (const dir of [stateDir, configDir, process.env.CODEX_HOME, rpcLog]) fs.rmSync(dir, { recursive: true, force: true });
  const env = { ...process.env, CODEX_BIN: process.execPath, MOCK_PANEL_RPC_LOG: rpcLog };
  const scripts = path.join(root, "skills/codex-supervisor/scripts");
  const child = spawn(process.execPath, [path.join(scripts, "bridge-daemon.mjs")], {
    env, cwd: path.join(root, "tests/fixtures"), stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  const done = once(child, "exit");
  function cli(owner, ...args) {
    return JSON.parse(execFileSync(process.execPath, [path.join(scripts, "codex-ctl.mjs"), ...args], {
      env: { ...env, ANTIGRAVITY_CONVERSATION_ID: owner }, encoding: "utf8", windowsHide: true, timeout: 15000,
    }));
  }
  try {
    await Promise.race([once(child.stdout, "data"), done.then(() => { throw new Error("Bridge exited before ready"); })]);
    await run(cli);
  } finally {
    if (child.exitCode === null && fs.existsSync(path.join(stateDir, "daemon.json"))) cli("", "stop");
    else if (child.exitCode === null) child.kill();
    await done;
  }
}

test("the MCP panel and scoped Bridge endpoint reject cross-conversation access", () => withBridge(async cli => {
  const first = cli("a", "start", "--name", "Conversation A");
  const second = cli("b", "start", "--name", "Conversation B");
  const ownFork = cli("a", "fork", first.threadId);
  const { ticket } = cli("a", "panel", first.threadId);
  const other = cli("b", "panel", second.threadId).ticket;
  assert.equal((await tool("open_thread", { ticket })).isError, undefined);
  const scope = (await tool("read_panel", { ticket })).structuredContent;
  assert.equal(scope.activeThreadId, first.threadId);
  assert.deepEqual(new Set(scope.sessions.map(thread => thread.threadId)), new Set([first.threadId, ownFork.threadId]));
  assert.equal((await tool("read_panel", { ticket, threadId: ownFork.threadId })).structuredContent.activeThreadId, ownFork.threadId);
  assert.equal((await tool("read_panel", { ticket, threadId: second.threadId })).isError, true);
  assert.equal((await tool("read_panel", { ticket: other, threadId: first.threadId })).isError, true);
  const { port } = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json")));
  const response = await fetch("http://127.0.0.1:" + port + "/panel/scope", {
    method: "POST", headers: { Authorization: "Panel " + ticket, "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: second.threadId }),
  });
  assert.equal(response.status, 403);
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
  assert.equal((await tool("read_panel", { ticket, threadId: second.threadId + "-child" })).isError, true);
  const historicalId = "historical-child";
  fs.writeFileSync(path.join(stateDir, "logs", historicalId + ".jsonl"), JSON.stringify({
    kind: "thread_meta", classification: "subagent", isSubagent: true,
    parentThreadId: first.threadId, rootParentThreadId: first.threadId,
  }) + "\n");
  assert.equal((await tool("read_panel", { ticket, threadId: historicalId })).structuredContent.activeThreadId, historicalId);
  assert.equal((await tool("read_panel", { ticket: other, threadId: historicalId })).isError, true);
  const { DatabaseSync } = await import("node:sqlite");
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  const db = new DatabaseSync(path.join(process.env.CODEX_HOME, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT);");
  db.prepare("INSERT INTO threads VALUES (?, ?)").run(second.threadId, JSON.stringify({
    subAgent: { thread_spawn: { parent_thread_id: first.threadId } },
  }));
  db.close();
  assert.equal((await tool("read_panel", { ticket, threadId: second.threadId })).isError, true);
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

test("pending session choices and global defaults apply to a new thread, and home excludes current", () => withBridge(async cli => {
  const { ticket } = cli("a", "panel");
  const unbound = await result("read_panel", { ticket });
  assert.equal(unbound.home.current, null);
  assert.deepEqual(unbound.home.recent, []);
  assert.equal(unbound.home.defaults.openDesktop, false);
  const catalog = await result("model_catalog", { ticket });
  assert.deepEqual(catalog.models[0].supportedReasoningEfforts, ["low", "medium", "high"]);
  assert.equal(catalog.configuredEffort, "medium");
  await result("save_settings", { ticket, patch: { model: "default-model", effort: "low" } });
  await result("save_session", { ticket, threadId: null, patch: { model: "second-model", effort: "high" } });
  assert.equal((await result("read_settings", { ticket })).model, "default-model");

  const first = cli("a", "start", "--name", "当前会话");
  const started = await result("read_panel", { ticket });
  assert.equal(started.home.current.threadId, first.threadId);
  assert.equal(started.home.current.model, "second-model");
  assert.equal(started.home.current.effort, "high");
  assert.deepEqual(started.home.selection, {});
  assert.equal((await tool("save_session", { ticket, threadId: null, patch: { effort: "low" } })).isError, true);

  const history = Array.from({ length: 6 }, () => cli("a", "fork", first.threadId).threadId);
  const latest = await result("read_panel", { ticket, threadId: first.threadId });
  assert.equal(latest.activeThreadId, first.threadId);
  assert.equal(latest.home.current.threadId, history.at(-1));
  assert.equal(latest.home.recent.length, 5);
  assert.ok(!latest.home.recent.some(thread => thread.threadId === latest.home.current.threadId));
  const third = cli("b", "start");
  cli("a", "resume", third.threadId, "--claim");
  const claimed = await result("read_panel", { ticket });
  assert.equal(claimed.home.current.threadId, third.threadId);
}));

test("implicit send inherits; session choices are owner-scoped and explicit send wins", () => withBridge(async cli => {
  const { threadId } = cli("a", "start", "--model", "original", "--effort", "high");
  const { ticket } = cli("a", "panel", threadId);
  const other = cli("b", "start");
  const otherTicket = cli("b", "panel", other.threadId).ticket;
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
  const { ticket } = cli("a", "panel");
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
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { model: "first", effort: "high", openDesktop: false });

    const crash = path.join(dir, "crash");
    const dead = writer({ model: "not-written" }, crash);
    assert.equal(await dead.firstMessage, "locked");
    const next = writer({ openDesktop: true });
    assert.equal(await next.firstMessage, "busy");
    dead.child.kill("SIGKILL");
    await dead.exit;
    assert.deepEqual(await next.exit, [0, null]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { model: "first", effort: "high", openDesktop: true });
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
  const { ticket } = cli("a", "panel");
  await Promise.all([
    result("save_settings", { ticket, patch: { model: "global" } }),
    result("save_settings", { ticket, patch: { effort: "low" } }),
  ]);
  fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(settingsFile)), previousOption: "old" }));
  assert.deepEqual((await result("read_settings", { ticket })), { model: "global", effort: "low", openDesktop: false });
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
  const { ticket } = cli("a", "panel", threadId);
  const selectionDir = path.join(stateDir, "session-settings");
  const outside = fs.mkdtempSync(path.join(temp, "outside-"));
  fs.renameSync(selectionDir, selectionDir + "-backup");
  fs.symlinkSync(outside, selectionDir, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await tool("save_session", { ticket, threadId, patch: { model: "denied" } })).isError, true);
  assert.deepEqual(fs.readdirSync(outside), []);
}));
