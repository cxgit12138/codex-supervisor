import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import childProcess, { spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createThreadLocks } from "../lib/thread-lock.mjs";
import { readConsistentPanel } from "../lib/session-management.mjs";
import { readUsage } from "../lib/usage.mjs";
import { createApiToolHandler } from "../sidecars/codex_panel/main.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));

test("a retryable scope recheck shares the five-tuple's two-attempt budget", async () => {
  const version = { daemonInstanceId: "daemon", catalogRevision: 1, storeInstanceId: "store", codexMetaVersion: "meta", localMgmtVersion: 1 };
  let reads = 0, rechecks = 0;
  const read = () => ({ version, value: ++reads });
  const recheck = () => {
    if (++rechecks === 1) throw Object.assign(new Error("Scope changed"), { code: "PANEL_RETRYABLE" });
    return version;
  };
  assert.equal(await readConsistentPanel(read, snapshot => snapshot.value, recheck), 2);
  rechecks = 0;
  await assert.rejects(readConsistentPanel(read, snapshot => snapshot.value, recheck, { attempts: 1 }), { code: "PANEL_RETRYABLE" });
  assert.equal(rechecks, 1);
});

function socketPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function spawnReady(script, options) {
  const child = spawn(process.execPath, [path.join(repo, script)], { ...options, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  const ready = Promise.race([once(child.stdout, "data"), exit.then(() => { throw new Error(stderr || "process exited before ready"); })]);
  return { child, exit, ready };
}

async function jsonPost(url, body, headers = {}) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(28_000) });
  return { status: res.status, data: await res.json() };
}

test("thread lock removes expired and cancelled work before it can dispatch", async () => {
  const queue = createThreadLocks();
  let release;
  const first = queue.run("thread", () => new Promise(resolve => { release = resolve; }));
  const controller = new AbortController();
  const stale = queue.run("thread", () => assert.fail("expired item ran"), { deadlineMs: Date.now() + 40, opId: "expired" });
  const cancelled = queue.run("thread", () => assert.fail("cancelled item ran"), { signal: controller.signal, opId: "aborted" });
  const rejects = assert.rejects(cancelled, { statusCode: 503, outcome: "not_dispatched", opId: "aborted" });
  controller.abort();
  await rejects;
  await assert.rejects(stale, { statusCode: 408, outcome: "not_dispatched", opId: "expired" });
  release();
  await first;
  assert.equal(await queue.run("thread", () => 42), 42);
  assert.equal(queue.size, 0);
});

test("Sidecar rejects every management write before dispatch without per-request credentials", async () => {
  for (const trustedConversationId of ["", "fixed-owner"]) {
    const handle = createApiToolHandler({ trustedConversationId, enforceHttpAuthorization: true });
    for (const name of ["save_settings", "save_session", "archive_session", "unarchive_session", "rename_session", "reconcile_session", "unbind_session", "session_lease"]) {
      assert.equal((await handle({ name, args: { ticket: "raw-ticket" }, conversationId: trustedConversationId }, { readAuthorized: true })).status, 403);
    }
  }
});

test("Sidecar keeps a detached Bridge startup in flight after the requesting tab disconnects", async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "sidecar-startup-"));
  const previous = process.env.CODEX_BRIDGE_STATE_DIR;
  const tokenKey = "ANTIGRAVITY_SIDECAR_UI_TOKEN";
  const previousTokenKey = Object.keys(process.env).find(key => key.toUpperCase() === tokenKey);
  const previousToken = previousTokenKey && process.env[previousTokenKey];
  if (previousTokenKey) delete process.env[previousTokenKey];
  const fixtureTokenKey = process.platform === "win32" ? tokenKey.toLowerCase() : tokenKey;
  process.env[fixtureTokenKey] = "host-only-fixture-token";
  process.env.CODEX_BRIDGE_STATE_DIR = state;
  let notifySpawn;
  const spawned = new Promise(resolve => { notifySpawn = resolve; });
  let unrefs = 0;
  const launch = t.mock.method(childProcess, "spawn", (file, args, options) => {
    assert.equal(file, process.execPath);
    assert.equal(path.basename(args[0]), "bridge-daemon.mjs");
    assert.deepEqual([options.detached, options.stdio, options.windowsHide, options.env.CODEX_BRIDGE_STATE_DIR],
      [true, "ignore", true, state]);
    assert.ok(Object.keys(options.env).every(key => key.toUpperCase() !== tokenKey));
    const child = new EventEmitter();
    child.unref = () => { unrefs++; notifySpawn(); };
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.CODEX_BRIDGE_STATE_DIR;
    else process.env.CODEX_BRIDGE_STATE_DIR = previous;
    delete process.env[fixtureTokenKey];
    if (previousTokenKey) process.env[previousTokenKey] = previousToken;
    if (path.dirname(path.resolve(state)) === path.resolve(os.tmpdir())) fs.rmSync(state, { recursive: true, force: true });
  });
  const received = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    switch (new URL(url).pathname) {
      case "/health": return Response.json({ ok: true, capabilities: { sessionManagement: true } });
      case "/manage/shared": {
        const { opId } = JSON.parse(options.body);
        received.push(opId);
        return Response.json({ outcome: "synced", opId });
      }
      default: assert.fail(String(url));
    }
  });
  const handle = createApiToolHandler({ enforceHttpAuthorization: true });
  const request = (opId, signal) => handle({ name: "archive_session", args: { threadId: "main", opId } }, { writeAuthorized: true, signal });
  const controller = new AbortController();
  const first = request("cancelled-tab", controller.signal);
  await spawned;
  controller.abort();
  const cancelled = await first;
  assert.equal(cancelled.status, 503);
  assert.equal(cancelled.body.code, "OP_CANCELLED");
  assert.equal(cancelled.body.outcome, "not_dispatched");
  const second = request("replacement-tab");
  await new Promise(setImmediate);
  fs.writeFileSync(path.join(state, "daemon.json"), JSON.stringify({ token: "fixture", port: 49152 }));
  assert.equal((await second).body.result?.outcome, "synced");
  assert.deepEqual(received, ["replacement-tab"]);
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(unrefs, 1);
});

test("Bridge and native Sidecar enforce management eligibility, fork fences, fresh names and usage preservation", { timeout: 90_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stage2-management-"));
  const home = path.join(root, "codex");
  const state = path.join(root, "bridge");
  fs.mkdirSync(home);
  fs.copyFileSync(path.join(repo, "tests/fixtures/session-management-app-server.cjs"), path.join(root, "app-server"));
  const dbFile = path.join(home, "state_5.sqlite");
  const sql = fn => {
    const db = new DatabaseSync(dbFile, { timeout: 1000 });
    try { return fn(db); } finally { db.close(); }
  };
  sql(db => db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, archived INTEGER DEFAULT 0,
     source TEXT, history_mode TEXT DEFAULT 'legacy', updated_at_ms INTEGER DEFAULT 12);`));
  sql(db => db.prepare("INSERT INTO threads(id,title,source) VALUES ('cold-root','Cold','cli')").run());
  sql(db => {
    const insert = db.prepare("INSERT INTO threads(id,source) VALUES (?,?)");
    for (const [id, parent] of [["sqlite-only-parent", "cold-root"], ["logged-descendant", "sqlite-only-parent"]]) {
      insert.run(id, JSON.stringify({ subAgent: { thread_spawn: { parent_thread_id: parent } } }));
    }
  });
  fs.mkdirSync(path.join(state, "logs"), { recursive: true });
  fs.mkdirSync(path.join(state, "thread-owners"));
  fs.writeFileSync(path.join(state, "thread-owners", "cold-root.json"), JSON.stringify({ ownerConversationId: "owner-a" }));
  fs.writeFileSync(path.join(state, "logs", "cold-root.jsonl"), JSON.stringify({ ts: new Date().toISOString(), kind: "token_usage", turnId: "cold-usage",
    tokenUsage: { total: { totalTokens: 7 }, last: { totalTokens: 7 } } }) + "\n");
  fs.writeFileSync(path.join(state, "logs", "logged-descendant.jsonl"), JSON.stringify({ ts: new Date().toISOString(), kind: "token_usage", turnId: "descendant-usage",
    tokenUsage: { total: { totalTokens: 5 }, last: { totalTokens: 5 } } }) + "\n");
  const env = { ...process.env, CODEX_HOME: home, CODEX_SQLITE_HOME: home, CODEX_STATE_DB: "", CODEX_BRIDGE_STATE_DIR: state,
    AGY_CONFIG_DIR: path.join(root, "agy"), CODEX_BIN: process.execPath, CODEX_BRIDGE_MANAGEMENT_RPC_MS: "250" };
  const startBridge = () => spawnReady("skills/codex-supervisor/scripts/bridge-daemon.mjs", { cwd: root, env });
  let bridge = startBridge();
  const sidecars = [];
  let api;
  try {
    async function connectBridge() {
      await bridge.ready;
      const daemon = JSON.parse(fs.readFileSync(path.join(state, "daemon.json"), "utf8"));
      const bearer = `Bearer ${daemon.token}`;
      api = (route, body, auth = bearer, headers = {}) => jsonPost(`http://127.0.0.1:${daemon.port}${route}`, body, { Authorization: auth, ...headers });
    }
    await connectBridge();
    const firstCli = await api("/rename", { threadId: "cold-root", name: "Cold CLI rename" });
    assert.equal(firstCli.data.outcome, "synced", JSON.stringify(firstCli));
    assert.equal((await api("/panel/manage-grant", { threadId: "cold-root", ownerConversationId: "owner-a" })).status, 403);
    assert.equal((await api("/resume", { threadId: "cold-root", ownerConversationId: "owner-a", claimOwner: true })).status, 200);
    assert.equal((await api("/panel/manage-grant", { threadId: "cold-root", ownerConversationId: "owner-a" })).status, 200);
    const debug = setup => fs.writeFileSync(path.join(root, "script.json"), JSON.stringify(setup));
    const addThread = async owner => {
      const response = await api("/start", { ownerConversationId: owner, cwd: root });
      assert.equal(response.status, 200, JSON.stringify(response.data));
      return response.data.threadId;
    };
    async function sidecar(fixedOwner, token) {
      const port = await socketPort();
      const child = spawnReady("sidecars/codex_panel/main.mjs", { cwd: repo, env: { ...env, ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
        ANTIGRAVITY_SIDECAR_UI_TOKEN: token, ANTIGRAVITY_CONVERSATION_ID: fixedOwner } });
      sidecars.push(child);
      await child.ready;
      const url = `http://127.0.0.1:${port}`;
      return { url, async sign(conversationId) {
        const html = await (await fetch(`${url}/?conversationId=${conversationId}`, { headers: { "X-Sidecar-Token": token } })).text();
        return html.match(/name="cs-conv-token" content="([^"]+)"/)?.[1];
      }, send: (name, args, { header = false, query = false, conversationId = fixedOwner, convToken } = {}) =>
        jsonPost(`${url}/api/tool${query ? `?token=${token}` : ""}`, { name, args, conversationId, convToken }, header ? { "X-Sidecar-Token": token } : {}) };
    }

    const owned = await addThread("owner-a");
    const readGrant = (await api("/panel/grant", { ownerConversationId: "owner-a", threadId: owned })).data.ticket;
    const manageGrant = (await api("/panel/manage-grant", { ownerConversationId: "owner-a", threadId: owned })).data.ticket;
    assert.ok(manageGrant);
    assert.equal((await api("/panel/archive", { threadId: owned }, `Panel ${readGrant}`)).status, 403);
    assert.equal((await api("/panel/settings", { patch: { effort: "high" } }, `Panel ${readGrant}`)).status, 403);
    assert.equal((await api("/panel/session-settings", { threadId: owned, patch: { effort: "high" } }, `Panel ${readGrant}`)).status, 403);
    assert.equal((await api("/panel/manage-grant", { ownerConversationId: "owner-b", threadId: owned })).status, 403);
    const preview = await sidecar("owner-a", "");
    assert.doesNotMatch(await (await fetch(preview.url)).text(), /name="cs-conv-token"/);
    assert.equal((await preview.send("archive_session", { threadId: owned, ticket: manageGrant })).status, 403);
    const shared = await sidecar("", "stage2-token");
    const sharedAccess = { header: true, conversationId: "owner-a", convToken: await shared.sign("owner-a") };
    assert.ok(sharedAccess.convToken);
    assert.doesNotMatch(await (await fetch(`${shared.url}/?conversationId=owner-a`)).text(), /name="cs-conv-token"/);
    assert.equal((await shared.send("archive_session", { threadId: owned }, { query: true, conversationId: "owner-a" })).status, 403);
    const sharedHome = (await shared.send("read_panel", {}, sharedAccess)).data.result;
    assert.equal(sharedHome.sessionManagement.canManageBound, true);
    assert.equal(sharedHome.sessionManagement.canUnbind, true);
    assert.equal(sharedHome.home.current.threadId, owned);
    const unbindArgs = { threadId: owned, bindingGen: sharedHome.home.bindingGen };
    assert.equal((await shared.send("unbind_session", unbindArgs, { ...sharedAccess, convToken: undefined })).status, 403);
    assert.equal((await shared.send("unbind_session", unbindArgs, { ...sharedAccess, conversationId: "owner-b" })).status, 403);
    debug({ active: owned });
    const busy = await shared.send("archive_session", { threadId: owned }, sharedAccess);
    assert.equal(busy.status, 409, JSON.stringify(busy));
    assert.equal(busy.data.code, "THREAD_BUSY");
    debug({});
    assert.equal((await shared.send("rename_session", { threadId: owned, name: "forbidden", ticket: readGrant }, { header: true })).status, 403);

    const fixed = await sidecar("owner-a", "fixed-token");
    assert.equal((await fixed.send("rename_session", { threadId: owned, name: "not allowed" }, { header: true, conversationId: "owner-b" })).status, 403);
    const foreign = await addThread("owner-b");
    const foreignTicket = (await api("/panel/manage-grant", { ownerConversationId: "owner-b", threadId: foreign })).data.ticket;
    assert.equal((await fixed.send("archive_session", { threadId: foreign, ticket: foreignTicket }, { header: true })).status, 403);
    assert.equal((await fixed.send("archive_session", { threadId: foreign }, { header: true })).status, 403);
    assert.equal((await fixed.send("archive_session", { threadId: foreign, history: true }, { header: true })).status, 403);
    assert.equal((await shared.send("archive_session", { threadId: foreign, ticket: foreignTicket }, sharedAccess)).status, 403);
    debug({ pauseLoadedMs: 2300 });
    const expired = await api("/archive", { threadId: foreign, opId: "timed-out-preflight" });
    assert.equal(expired.status, 408, JSON.stringify(expired));
    assert.equal(expired.data.opId, "timed-out-preflight");
    assert.equal(expired.data.outcome, "not_dispatched");
    debug({});
    const logFile = path.join(state, "logs", owned + ".jsonl");
    fs.appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), kind: "token_usage", turnId: "usage-seed",
      tokenUsage: { total: { totalTokens: 22 }, last: { totalTokens: 22 } } }) + "\n");
    const usage = async () => {
      const response = await fixed.send("read_usage", {}, { header: true });
      assert.equal(response.status, 200, JSON.stringify(response));
      return response.data.result;
    };
    assert.equal((await api("/panel/scope", {}, `Panel ${readGrant}`)).data.backfillComplete, true);
    const beforeManagement = await usage();
    assert.equal(beforeManagement.periods[3].totalTokens, 34);
    const before = await readUsage([logFile]);
    const renamed = await fixed.send("rename_session", { threadId: owned, name: "  Fixed  rename  " }, { header: true });
    assert.equal(renamed.data.result?.outcome, "synced", JSON.stringify(renamed));
    assert.equal(sql(db => db.prepare("SELECT title FROM threads WHERE id = ?").get(owned)).title, "Fixed  rename");
    assert.deepEqual(await usage(), beforeManagement);
    sql(db => db.prepare("UPDATE threads SET history_mode='other' WHERE id=?").run(owned));
    assert.equal((await api("/rename", { threadId: owned, name: "Online name fallback" })).data.outcome, "synced");
    assert.equal((await api("/panel/scope", {}, `Panel ${readGrant}`)).data.sessionMeta[owned].name, "Online name fallback");
    debug({ driftScope: { threadId: owned, remaining: 1, scenario: "recover" } });
    const recoveredPanel = await fixed.send("read_panel", { threadId: owned }, { header: true });
    assert.equal(recoveredPanel.status, 200, JSON.stringify(recoveredPanel));
    assert.equal(recoveredPanel.data.result.active.meta.name, "Online name fallback");
    debug({ driftScope: { threadId: owned, remaining: 3, scenario: "exhaust" } });
    const changedPanel = await fixed.send("read_panel", { threadId: owned }, { header: true });
    assert.equal(changedPanel.status, 409, JSON.stringify(changedPanel));
    assert.equal(changedPanel.data.code, "PANEL_RETRYABLE");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "script.json"), "utf8")).driftScope.remaining, 1);
    debug({ rejectRename: true });
    const refusedRename = await api("/rename", { threadId: owned, name: "Rejected without side effects" });
    assert.equal(refusedRename.data.outcome, "failed", JSON.stringify(refusedRename));
    for (const mode of ["legacy", "paginated"]) {
      sql(db => db.prepare("UPDATE threads SET history_mode=?, title=NULL, name=NULL WHERE id=?").run(mode, owned));
      const unnamed = await api("/rename", { threadId: owned, name: "Rejected for an unnamed session" });
      assert.equal(unnamed.data.outcome, "failed", JSON.stringify(unnamed));
    }
    debug({});
    sql(db => db.prepare("UPDATE threads SET history_mode='other', title='Before rename' WHERE id=?").run(owned));
    debug({ desktopRenameAfterRead: { requested: "Bridge before fallback", name: "Desktop during verification" } });
    const overlappingRename = await api("/rename", { threadId: owned, name: "Bridge before fallback" });
    assert.equal(overlappingRename.data.outcome, "synced", JSON.stringify(overlappingRename));
    assert.equal(overlappingRename.data.observedState.name, "Desktop during verification");
    const renameAudit = fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
      .find(record => record.kind === "thread_rename" && record.opId === overlappingRename.data.opId);
    assert.equal(renameAudit.name, "Desktop during verification");
    debug({});
    sql(db => db.prepare("UPDATE threads SET history_mode='legacy' WHERE id=?").run(owned));

    const running = await api("/send", { threadId: owned, ownerConversationId: "owner-a", prompt: "inbox fixture" });
    assert.equal(running.status, 200, JSON.stringify(running.data));
    let batchId;
    for (let attempt = 0; attempt < 20 && !batchId; attempt++) {
      const inbox = await api("/inbox", { threadId: owned, conversationId: "owner-a" });
      batchId = inbox.data.batchId;
      if (!batchId) await delay(25);
    }
    assert.ok(batchId);

    debug({ writerConflict: owned });
    const partial = await api("/panel/archive", { threadId: owned, opId: "writer-conflict" }, `Panel ${manageGrant}`);
    assert.equal(partial.data.outcome, "partial", JSON.stringify(partial));
    assert.equal(partial.data.observedState.runtimeUnloaded, true);
    assert.equal(partial.data.observedState.archived, false);
    assert.equal((await api("/panel/scope", {}, `Panel ${readGrant}`)).data.currentThreadId, owned);
    debug({});
    const archived = await api("/archive", { threadId: owned });
    assert.equal(archived.data.outcome, "synced", JSON.stringify(archived));
    const ack = await api("/inbox/ack", { batchId, conversationId: "owner-a" });
    assert.ok(ack.data.applied > 0, JSON.stringify(ack));
    assert.equal((await api("/send", { threadId: owned, prompt: "blocked" })).data.code, "THREAD_ARCHIVED");
    assert.equal((await api("/panel/scope", {}, `Panel ${readGrant}`)).data.currentThreadId, null);
    const archivedPanel = await fixed.send("read_panel", { threadId: owned, archived: true }, { header: true });
    assert.equal(archivedPanel.data.result?.active?.meta?.archived, true, JSON.stringify(archivedPanel));
    assert.ok(!archivedPanel.data.result.home.recent.some(row => row.threadId === owned));
    assert.deepEqual(await usage(), beforeManagement);
    debug({ lateArchived: true });
    const restored = await api("/unarchive", { threadId: owned });
    assert.equal(restored.data.outcome, "synced", JSON.stringify(restored));
    assert.deepEqual(await readUsage([logFile]), before);
    assert.deepEqual(await usage(), beforeManagement);
    assert.equal((await api("/resume", { threadId: owned, ownerConversationId: "owner-a" })).status, 200);
    await delay(450);
    assert.equal((await api("/send", { threadId: owned, ownerConversationId: "owner-a", prompt: "after delayed archived notice" })).status, 200);
    await delay(40);
    debug({ desktopArchiveNotice: owned });
    await api("/panel/models", {}, `Panel ${readGrant}`);
    await delay(350);
    assert.equal((await api("/panel/scope", {}, `Panel ${readGrant}`)).data.currentThreadId, null);
    assert.equal((await api("/resume", { threadId: owned, ownerConversationId: "owner-a" })).status, 200);
    const active = (await api("/panel/scope", {}, `Panel ${readGrant}`)).data;
    assert.equal(active.sessionMeta[owned].archived, false);
    sql(db => db.prepare("UPDATE threads SET archived=1 WHERE id = ?").run(owned));
    assert.equal((await api("/send", { threadId: owned, prompt: "observes an external archive" })).data.code, "THREAD_ARCHIVED");
    sql(db => db.prepare("UPDATE threads SET archived=0 WHERE id = ?").run(owned));
    assert.equal((await api("/panel/scope", {}, `Panel ${readGrant}`)).data.currentThreadId, null);
    assert.equal((await api("/resume", { threadId: owned, ownerConversationId: "owner-a" })).status, 200);
    const rebound = (await api("/panel/scope", {}, `Panel ${readGrant}`)).data;
    assert.ok(rebound.bindingGen > active.bindingGen);
    assert.equal((await shared.send("unbind_session", unbindArgs, sharedAccess)).data.result?.changed, false);
    const cancelledBinding = await shared.send("unbind_session", { threadId: owned, bindingGen: rebound.bindingGen }, sharedAccess);
    assert.equal(cancelledBinding.data.result?.changed, true);
    assert.equal((await api("/panel/lease", { threadId: owned, holderId: "window-a" }, `Panel ${manageGrant}`)).data.changed, true);
    assert.equal((await shared.send("archive_session", { threadId: owned }, { header: true, conversationId: "owner-a" })).data.code, "THREAD_IN_USE");
    assert.equal((await api("/panel/lease", { threadId: owned, holderId: "window-a", release: true }, `Panel ${manageGrant}`)).data.changed, true);
    const historyChild = "active-history-child";
    sql(db => db.prepare("INSERT INTO threads(id,source) VALUES (?,?)").run(historyChild,
      JSON.stringify({ subAgent: { threadSpawn: { parentThreadId: "cold-root" } } })));
    fs.writeFileSync(path.join(state, "logs", `${historyChild}.jsonl`), "");
    for (const [threadId, active] of [[owned, owned], ["cold-root", historyChild]]) {
      debug({ active });
      const result = await shared.send("rename_session", { threadId, name: "Blocked by upstream activity" }, { header: true, conversationId: "owner-a" });
      assert.equal(result.status, 409, JSON.stringify(result));
      assert.equal(result.data.code, "THREAD_BUSY");
    }
    debug({});

    const fresh1 = (await api("/panel/scope", {}, `Panel ${readGrant}`)).data;
    sql(db => db.prepare("UPDATE threads SET title='Desktop right after Bridge' WHERE id = ?").run(owned));
    const fresh2 = (await api("/panel/scope", {}, `Panel ${readGrant}`)).data;
    assert.equal(fresh2.sessionMeta[owned].name, "Desktop right after Bridge");
    assert.notEqual(fresh2.codexMetaVersion, fresh1.codexMetaVersion);
    assert.equal(fresh2.backfillComplete, true);
    assert.equal(Object.hasOwn(fresh2, "pendingOps"), false);
    assert.equal((await usage()).periods[3].totalTokens, 34);
    const addUsage = (id, totalTokens) => fs.appendFileSync(path.join(state, "logs", `${id}.jsonl`), `${JSON.stringify({
      ts: new Date().toISOString(), kind: "token_usage", turnId: `usage-${id}`, tokenUsage: { total: { totalTokens }, last: { totalTokens } },
    })}\n`);
    sql(db => db.prepare("INSERT INTO threads(id,source) VALUES ('new-persisted-root','cli')").run());
    addUsage("new-persisted-root", 11);
    const yearly = await usage();
    assert.equal(yearly.periods[3].totalTokens, 45);
    const locked = new DatabaseSync(dbFile);
    try {
      locked.exec("BEGIN EXCLUSIVE");
      assert.deepEqual(await usage(), yearly);
      const browseLocked = await fixed.send("read_panel", {}, { header: true });
      assert.equal(browseLocked.status, 200, JSON.stringify(browseLocked));
      assert.equal(browseLocked.data.result.sessionManagement.owned, false);
      locked.exec("ROLLBACK");
    } finally { locked.close(); }
    await delay(1600);

    const managementWriter = new DatabaseSync(path.join(state, "session-mgmt.sqlite"));
    sql(db => db.prepare("INSERT INTO threads(id,title,source) VALUES ('scope-backfill-lock','Locked scope','cli')").run());
    fs.writeFileSync(path.join(state, "logs", "scope-backfill-lock.jsonl"), JSON.stringify({ kind: "thread_meta",
      action: "start", threadId: "scope-backfill-lock" }) + "\n");
    try {
      managementWriter.exec("BEGIN IMMEDIATE");
      const scopeWhileLocked = await api("/panel/scope", {}, `Panel ${readGrant}`);
      assert.equal(scopeWhileLocked.data.code, "PANEL_STORE_UNAVAILABLE", JSON.stringify(scopeWhileLocked));
      const panelWhileLocked = await fixed.send("read_panel", {}, { header: true });
      assert.equal(panelWhileLocked.status, 200, JSON.stringify(panelWhileLocked));
      assert.equal(panelWhileLocked.data.result.sessionManagement.owned, false);
      assert.equal((await fixed.send("connect_panel", {}, { header: true })).status, 200);
    } finally { managementWriter.close(); }

    debug({ lockAfterRename: true });
    const unverifiedName = await api("/rename", { threadId: owned, name: "Reply retained", opId: "rename-locked" });
    assert.equal(unverifiedName.data.outcome, "unknown", JSON.stringify(unverifiedName));
    await delay(1600);
    debug({});
    assert.equal((await api("/ops/rename-locked/reconcile", {})).data.outcome, "synced");

    debug({ forkDelayMs: 900 });
    const interrupted = await api("/fork", { threadId: owned });
    assert.equal(interrupted.data.outcome, "unknown", JSON.stringify(interrupted));
    assert.equal((await api("/archive", { threadId: owned })).data.code, "OP_STILL_BLOCKING");
    assert.equal((await shared.send("rename_session", { threadId: owned, name: "Cannot cross fork fence" }, sharedAccess)).data.code, "OP_STILL_BLOCKING");
    assert.equal((await api("/resume", { threadId: owned })).data.code, "OP_STILL_BLOCKING");
    assert.equal((await api("/send", { threadId: owned, prompt: "blocked" })).data.code, "OP_STILL_BLOCKING");
    assert.equal((await api("/steer", { threadId: owned, prompt: "blocked" })).data.code, "OP_STILL_BLOCKING");
    await delay(950);
    debug({});
    const afterLate = await api("/archive", { threadId: owned });
    assert.equal(afterLate.data.outcome, "synced", JSON.stringify(afterLate));

    assert.equal((await api("/unarchive", { threadId: owned })).data.outcome, "synced");
    assert.equal((await api("/archive", { threadId: foreign })).data.outcome, "synced");
    debug({ forkDelayMs: 6000 });
    const beforeRestart = await api("/fork", { threadId: owned });
    assert.equal(beforeRestart.data.outcome, "unknown");
    assert.equal((await api("/stop", {})).status, 200);
    await bridge.exit;
    assert.deepEqual(await usage(), yearly);
    for (const archived of [false, true]) {
      const offline = await fixed.send("read_panel", { archived }, { header: true });
      assert.equal(offline.status, 200, JSON.stringify(offline));
      assert.equal(offline.data.result.sessionManagement.bridgeOffline, true);
      assert.equal(offline.data.result.archivedView, archived);
      assert.equal(offline.data.result.sessions.some(row => row.threadId === foreign), archived);
    }
    debug({});
    bridge = startBridge();
    await connectBridge();
    assert.deepEqual(await usage(), yearly);
    for (const route of ["/send", "/steer"]) {
      const blocked = await api(route, { threadId: foreign, prompt: "cold archive" });
      assert.equal(blocked.status, 409, JSON.stringify(blocked));
      assert.equal(blocked.data.code, "THREAD_ARCHIVED");
      assert.equal((await api(route, { threadId: owned, prompt: "cold pending intent" })).data.code, "OP_STILL_BLOCKING");
    }
    assert.equal((await api("/archive", { threadId: owned })).data.code, "OP_STILL_BLOCKING");
    const reconciled = await api(`/ops/${beforeRestart.data.opId}/reconcile`, {});
    assert.equal(reconciled.data.outcome, "settled_unproven", JSON.stringify(reconciled));
    assert.equal((await api("/archive", { threadId: owned })).data.outcome, "synced");

    assert.equal((await api("/unarchive", { threadId: owned })).data.outcome, "synced");
    assert.equal((await api("/resume", { threadId: owned, ownerConversationId: "owner-a" })).status, 200);
    debug({ delayedAgent: "agent-without-store-row" });
    assert.equal((await api("/send", { threadId: owned, ownerConversationId: "owner-a", prompt: "delayed agent" })).status, 200);
    const managementDb = new DatabaseSync(path.join(state, "session-mgmt.sqlite"));
    const journal = path.join(state, `lineage-pending-${fresh2.storeInstanceId}.json`);
    try {
      managementDb.exec("BEGIN EXCLUSIVE");
      for (let attempt = 0; attempt < 40 && !fs.existsSync(journal); attempt++) await delay(25);
      assert.equal(JSON.parse(fs.readFileSync(journal, "utf8")).records[0].threadId, "agent-without-store-row");
    } finally { managementDb.close(); }
    assert.equal(sql(db => db.prepare("SELECT 1 FROM threads WHERE id='agent-without-store-row'").get()), undefined);
    addUsage("agent-without-store-row", 13);
    assert.equal((await api("/stop", {})).status, 200);
    await bridge.exit;
    const offlinePendingUsage = await fixed.send("read_usage", {}, { header: true });
    assert.equal(offlinePendingUsage.status, 409, JSON.stringify(offlinePendingUsage));
    assert.equal(offlinePendingUsage.data.code, "PANEL_RETRYABLE");

    debug({ omitCodexHome: true });
    bridge = startBridge();
    await connectBridge();
    const modernWithoutInitializeHome = await fixed.send("read_panel", {}, { header: true });
    assert.equal(modernWithoutInitializeHome.status, 200, JSON.stringify(modernWithoutInitializeHome));
    assert.equal(modernWithoutInitializeHome.data.result.sessionManagement.owned, false);
    const unverifiedUsage = await fixed.send("read_usage", {}, { header: true });
    assert.equal(unverifiedUsage.status, 409, JSON.stringify(unverifiedUsage));
    assert.equal((await api("/stop", {})).status, 200);
    await bridge.exit;

    debug({});
    bridge = startBridge();
    await connectBridge();
    assert.equal((await usage()).periods[3].totalTokens, 58);
    assert.equal(fs.existsSync(journal), false);
    const trafficFile = path.join(root, "rpc.jsonl");
    const ordinaryCalls = () => fs.readFileSync(trafficFile, "utf8").split("\n").filter(line =>
      /"method":"(?:thread\/(?:resume|fork)|turn\/(?:start|steer))"/.test(line)).length;
    const callbacksBefore = ordinaryCalls();
    sql(db => db.exec("ALTER TABLE threads RENAME COLUMN archived TO unavailable_archive_state"));
    for (const route of ["/resume", "/send", "/steer", "/fork"]) {
      const blocked = await api(route, { threadId: owned, ownerConversationId: "owner-a", prompt: "unverified archive state" });
      assert.equal(blocked.status, 503, JSON.stringify(blocked));
      assert.equal(blocked.data.code, "STORE_UNVERIFIED");
    }
    assert.equal(ordinaryCalls(), callbacksBefore);
  } finally {
    for (const sidecar of sidecars) {
      if (sidecar.child.exitCode === null) sidecar.child.kill();
      await sidecar.exit;
    }
    if (bridge.child.exitCode === null) {
      try { if (!api || (await api("/stop", {})).status !== 200) bridge.child.kill(); } catch { bridge.child.kill(); }
    }
    await bridge.exit;
    const resolved = path.resolve(root);
    if (path.dirname(resolved) === path.resolve(os.tmpdir())) fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5 });
  }
});
