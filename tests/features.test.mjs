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
process.env.AGY_CONFIG_DIR = configDir;
const nativeFetch = globalThis.fetch;
let latestTag = "v1.5.9";
globalThis.fetch = (url, options) => String(url).startsWith("https://api.github.com/") ?
  Promise.resolve(Response.json([{ tag_name: latestTag }])) : nativeFetch(url, options);
const { handle } = await import("../mcp/server.mjs");
const tool = (name, args = {}) => handle("tools/call", { name, arguments: args });
const paneTool = (owner, name, args = {}) => handle("tools/call", {
  name, arguments: args, _meta: { "antigravity.google/conversation_id": owner },
});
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

test("MCP advertises one panel and an anonymous open does not disclose a thread", async () => {
  const { tools } = await handle("tools/list");
  assert.equal(tools.filter(item => item._meta?.["com.google.antigravity/ui"]).length, 1);
  assert.equal((await tool("open_thread")).structuredContent, undefined);
  assert.equal((await tool("open_thread"))._meta, undefined);
  assert.deepEqual(tools.find(item => item.name === "connect_panel")._meta.ui.visibility, ["app"]);
  assert.deepEqual((await result("connect_panel", {})), { ticket: null, threadId: null });
  assert.equal((await tool("connect_panel", { conversationId: "a" })).isError, true);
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
  const seen = [], pending = [], connections = [];
  const context = vm.createContext({
    document, window: { addEventListener() {} }, AbortController,
    chatRenderer: () => state => seen.push(state.activeThreadId),
    panelControls: () => ({ update() {}, loadModels() {}, reset() {} }),
    setTimeout: () => 1, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "mcp/panel/view.js"), "utf8"), context);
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
  assert.equal(pending[1].args.threadId, undefined);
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

test("a tool result can open the panel and changing conversations clears the grant", async () => {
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
  app.ontoolinput({ arguments: {} });
  app.ontoolresult({ content: [], _meta: { ticket: "first-ticket" } });
  await Promise.resolve();
  assert.equal(resets.at(-1), "first-ticket");
  app.ontoolinput({ arguments: {} });
  app.ontoolresult({ content: [] });
  assert.equal(resets.at(-1), undefined);
  app.ontoolresult({ isError: true, _meta: { ticket: "invalid" } });
  assert.equal(resets.at(-1), undefined);
  app.ontoolinput({ arguments: { ticket: "a-ticket" } });
  const afterInput = resets.length;
  app.ontoolresult({ content: [], _meta: { ticket: "a-ticket" } });
  assert.equal(resets.length, afterInput);
  app.ontoolinput({ arguments: { ticket: "a-ticket" } });
  assert.equal(resets.length, afterInput + 1);
  assert.equal(resets.at(-1), "a-ticket");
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
  controls.draft();
  assert.equal(getElementById("binding-badge").textContent, "草稿");
  assert.equal(getElementById("session-model").disabled, true);
  assert.equal(getElementById("session-hint").hidden, true);
  controls.update({ current: session, recent: [], defaults: {}, selection: {} });
  assert.equal(getElementById("binding-badge").textContent, "已绑定");
  assert.equal(getElementById("session-hint").hidden, false);
});

async function withBridge(run) {
  for (const dir of [stateDir, configDir, process.env.CODEX_HOME, rpcLog]) fs.rmSync(dir, { recursive: true, force: true });
  const env = { ...process.env, CODEX_BIN: process.execPath, MOCK_PANEL_RPC_LOG: rpcLog };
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
  assert.deepEqual(panel.home.recent.map(thread => thread.threadId), [old.threadId]);
  assert.ok(panel.active.messages.some(message => message.text.includes("用量已记录")));
  assert.equal(panel.active.meta.model, "gpt-6.2-sol");
  assert.equal(panel.active.meta.effort, "high");
  assert.equal(panel.active.meta.cwd, cwd);
  const childId = old.threadId + "-child";
  assert.ok(panel.sessions.some(thread => thread.threadId === childId && thread.rootParentThreadId === old.threadId));
  const child = (await paneTool("a", "read_panel", { ticket: opened.ticket, threadId: childId })).structuredContent;
  assert.ok(child.active.messages.some(message => message.text === "Child timeline for " + old.threadId));
  assert.equal((await paneTool("b", "read_panel", opened)).isError, true);
  assert.equal((await paneTool("a", "read_panel", { ticket: opened.ticket, threadId: other.threadId })).isError, true);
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
    if (String(url).endsWith("/panel/scope") && options.headers.Authorization === "Panel " + opened.ticket && ++scopes === 2) {
      cli("b", "resume", current.threadId, "--claim");
    }
    return fetchBeforeClaim(url, options);
  };
  try {
    assert.equal((await paneTool("a", "read_panel", opened)).isError, true);
  } finally {
    globalThis.fetch = fetchBeforeClaim;
  }
  assert.equal(scopes, 2);
  assert.equal((await paneTool("b", "connect_panel")).structuredContent.threadId, current.threadId);
  cli("b", "resume", other.threadId);
  await restart();
  const previous = (await paneTool("a", "connect_panel")).structuredContent;
  assert.equal(previous.threadId, null);
  const previousPanel = (await paneTool("a", "read_panel", { ticket: previous.ticket })).structuredContent;
  assert.deepEqual(previousPanel.home.recent.map(thread => thread.threadId), [old.threadId]);
  assert.equal((await paneTool("a", "read_panel", { ticket: previous.ticket, threadId: current.threadId })).isError, true);
  const newOwner = (await paneTool("b", "connect_panel")).structuredContent;
  const newPanel = (await paneTool("b", "read_panel", newOwner)).structuredContent;
  assert.equal(newPanel.home.current.threadId, other.threadId);
  assert.deepEqual(newPanel.home.recent.map(thread => thread.threadId), [current.threadId]);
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
  assert.deepEqual(panel.home.recent.map(thread => thread.threadId), [older.threadId]);
}));

test("the MCP panel and scoped Bridge endpoint reject cross-conversation access", () => withBridge(async cli => {
  const first = cli("a", "start", "--name", "Conversation A");
  const second = cli("b", "start", "--name", "Conversation B");
  const ownFork = cli("a", "fork", first.threadId);
  const { ticket } = cli("a", "panel", first.threadId);
  const other = cli("b", "panel", second.threadId).ticket;
  const manual = (await paneTool("a", "connect_panel")).structuredContent;
  assert.equal(manual.threadId, ownFork.threadId);
  const oldBridgeTicket = other.split(".")[0] + "." + "A".repeat(43);
  const restored = (await paneTool("b", "connect_panel", { ticket: oldBridgeTicket })).structuredContent;
  assert.equal(restored.threadId, second.threadId);
  assert.equal((await paneTool("b", "read_panel", { ticket: manual.ticket })).isError, true);
  const switched = (await paneTool("b", "connect_panel", { ticket })).structuredContent;
  assert.equal(switched.threadId, second.threadId);
  assert.equal((await paneTool("b", "read_panel", { ticket: switched.ticket, threadId: first.threadId })).isError, true);
  const targeted = (await paneTool("a", "connect_panel", { ticket })).structuredContent;
  assert.deepEqual(targeted, { ticket, threadId: first.threadId });
  assert.equal((await paneTool("b", "open_thread", { ticket })).isError, true);
  const opened = await tool("open_thread", { ticket });
  assert.equal(opened.isError, undefined);
  assert.deepEqual(opened._meta, { ticket });
  assert.equal(opened.structuredContent, undefined);
  assert.ok(opened.content.every(block => !block.text.includes(ticket)));
  const rejected = await tool("open_thread", { ticket: "invalid" });
  assert.equal(rejected.isError, true);
  assert.equal(rejected._meta, undefined);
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

test("a mounted pane survives MCP re-registration and connects when a draft gains an owner", async () => {
  let registered = false, hasOwner = false, poll, draftShown = false, misses = 0;
  const elements = new Map(), rendered = [], calls = [];
  const document = {
    documentElement: { dataset: {} }, addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    },
  };
  const context = vm.createContext({
    document, window: { addEventListener() {} }, matchMedia: () => ({ matches: false }), AbortController,
    setTimeout(fn, ms) { if (ms === 800) queueMicrotask(fn); else poll = fn; return 1; }, clearTimeout() {},
    chatRenderer: () => state => rendered.push(state.activeThreadId),
    panelControls: () => ({ reset() {}, draft() { draftShown = true; }, update() {}, loadModels() {} }),
    SupervisorSDK: { App: class {
      async connect() {
        this.ontoolinput({ arguments: {} });
        this.ontoolresult({ content: [{ type: "text", text: "old launch" }] });
      }
      getHostContext() { return { theme: "dark" }; }
      async callServerTool({ name }) {
        calls.push(name);
        if (!registered) {
          const status = ++misses % 2 ? "not found" : "is not ready (status MCP_SERVER_STATUS_PENDING)";
          throw new Error('[permission_denied] permission_denied: mcp server "codex-supervisor_panel" ' + status);
        }
        if (name === "connect_panel") return { structuredContent: { ticket: hasOwner ? "grant" : null, threadId: hasOwner ? "bound" : null } };
        if (name === "read_panel") return { structuredContent: { activeThreadId: "bound", home: { defaults: {} } } };
        return { structuredContent: {} };
      }
    } },
  });
  for (const file of ["mcp/panel/view.js", "mcp/transport.js"]) vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  await new Promise(setImmediate);
  assert.equal(document.getElementById("panel-notice").textContent, "正在重新连接监管服务…");
  registered = true;
  await poll();
  assert.equal(draftShown, true);
  assert.equal(document.getElementById("home").hidden, false);
  assert.equal(calls.includes("read_panel"), false);
  hasOwner = true;
  await poll();
  assert.equal(rendered.at(-1), "bound");
  registered = false;
  await poll();
  assert.equal(document.getElementById("thread").hidden, false);
  assert.equal(document.getElementById("panel-notice").hidden, true);
  registered = true;
  await poll();
  assert.equal(rendered.at(-1), "bound");
  assert.equal(calls.at(-1), "read_panel");
});

test("pending session choices and global defaults apply to a new thread, and home excludes current", () => withBridge(async cli => {
  const { ticket, threadId } = (await paneTool("a", "connect_panel")).structuredContent;
  assert.equal(threadId, null);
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
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { model: "first", effort: "high", openDesktop: false, ignoredUpdateVersion: "" });

    const crash = path.join(dir, "crash");
    const dead = writer({ model: "not-written" }, crash);
    assert.equal(await dead.firstMessage, "locked");
    const next = writer({ openDesktop: true });
    assert.equal(await next.firstMessage, "busy");
    dead.child.kill("SIGKILL");
    await dead.exit;
    assert.deepEqual(await next.exit, [0, null]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { model: "first", effort: "high", openDesktop: true, ignoredUpdateVersion: "" });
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
  assert.deepEqual((await result("read_settings", { ticket })), { model: "global", effort: "low", openDesktop: false, ignoredUpdateVersion: "" });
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
  assert.equal(stats.periods[0].totalTokens, 2_750_120);
  assert.equal(stats.periods[0].hitRate, 0.65);
  assert.equal(stats.periods[0].reasoningOutputTokens, 150_005);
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
  assert.equal((await check({ ignoredVersion: "1.9.0" })).next.version, "1.10.0");
  assert.equal(requests, 2);
  now += 16 * 60 * 1000;
  await Promise.all([check(), check({ force: true })]);
  assert.equal(requests, 4);
});

test("update checks recover from API failure and hide non-upgrades", async () => {
  let requests = 0;
  const check = createUpdateChecker(async () => ++requests === 1 ?
    new Response(null, { status: 503 }) : Response.json([{ tag_name: "v" + pluginVersion }, { tag_name: "v1.0.0" }]));
  await assert.rejects(check(), /HTTP 503/);
  assert.deepEqual(await check(), { current: pluginVersion, next: null, ignored: false });
});

test("MCP ignores only the selected version and exposes no install tool", () => withBridge(async cli => {
  const { ticket } = cli("a", "panel");
  const release = await result("check_updates", { ticket });
  assert.equal(release.next.version, "1.5.9");
  await result("save_settings", { ticket, patch: { ignoredUpdateVersion: release.next.version } });
  assert.equal((await result("check_updates", { ticket })).ignored, true);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile)).ignoredUpdateVersion, "1.5.9");
  latestTag = "v1.6.0";
  assert.equal((await result("check_updates", { ticket, force: true })).next.version, "1.6.0");
  assert.equal((await tool("check_updates", {})).isError, true);
  const { tools } = await handle("tools/list");
  assert.ok(!tools.some(({ name }) => /install|replace/.test(name)));
}));

test("cross-model session selection drops incompatible global default effort on start", () => withBridge(async cli => {
  const { ticket } = cli("a", "panel");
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

test("passive connect_panel does not respawn a stopped bridge daemon", async () => {
  const daemonJson = path.join(stateDir, "daemon.json");
  fs.rmSync(daemonJson, { force: true });
  const res = await handle("tools/call", {
    name: "connect_panel",
    arguments: { passive: true },
    _meta: { "antigravity.google/conversation_id": "conv-passive-stopped" },
  });
  assert.equal(res.isError, true);
  assert.equal(fs.existsSync(daemonJson), false);
});
