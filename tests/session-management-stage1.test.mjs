import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createCodexStore, prepareCodexStoreLaunch } from "../lib/codex-store.mjs";
import { createPreferences } from "../lib/preferences.mjs";
import { probeProcessGeneration } from "../lib/process-generation.mjs";
import { createSessionManagement, legacyBindingFile, readConsistentPanel, validateAndNormalizeSessionName } from "../lib/session-management.mjs";
import { threadOwnerFile } from "../lib/thread-ownership.mjs";

const threadId = "same-thread";
const owner = "conversation-a";
const ensureDir = dir => fs.mkdirSync(dir, { recursive: true });

function writeAtomic(file, value) {
  ensureDir(path.dirname(file));
  const temp = `${file}.test-tmp`;
  fs.writeFileSync(temp, JSON.stringify(value));
  fs.renameSync(temp, file);
}

function createStateDb(file) {
  ensureDir(path.dirname(file));
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, created_at INTEGER, updated_at_ms INTEGER, archived INTEGER DEFAULT 0, archived_at INTEGER, name TEXT, title TEXT, history_mode TEXT)");
  db.close();
}

function withDb(file, fn) {
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
}

function replaceStoreFile(f) {
  const replacement = path.join(f.root, "replacement.sqlite");
  createStateDb(replacement);
  fs.unlinkSync(f.stateDb);
  fs.renameSync(replacement, f.stateDb);
  f.insert(threadId, { title: "Replacement" });
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-stage1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "bridge");
  const codexHome = path.join(root, "codex");
  const stateDb = path.join(codexHome, "state_5.sqlite");
  createStateDb(stateDb);
  const processObservations = new Map();
  const clock = { now: Date.now() };
  const hooks = { fault: () => {} };
  const open = () => createSessionManagement(stateDir, { secureDirectory: ensureDir, writeAtomic,
    fault: (...args) => hooks.fault(...args), now: () => clock.now, processProbe: pid => {
      const result = processObservations.get(pid);
      if (result instanceof Error) throw result;
      return result;
    } });
  const management = open();
  const env = { CODEX_HOME: codexHome };
  const config = { config: {}, layers: [] };
  const initialize = { codexHome };
  const connect = ({ pid = 7300, verify = true, configRead = config, launch = prepareCodexStoreLaunch({ env }),
    adapter = management, probeStore = () => true } = {}) => {
    processObservations.set(pid, { status: "present", generation: `generation:${pid}` });
    management.registerConnection({ appServerConnId: launch.appServerConnId, appServerPid: pid, appServerExecPathDiag: "/test/codex" });
    const store = createCodexStore(launch, adapter, { now: () => clock.now, probeStore });
    if (verify) store.verifyStartup(initialize, { layers: [], ...configRead });
    return store;
  };
  const insert = (id = threadId, { created = 1, name = "Name", title = "Title", mode = "legacy" } = {}) =>
    withDb(stateDb, db => db.prepare("INSERT INTO threads(id,created_at,updated_at_ms,name,title,history_mode) VALUES (?,?,40,?,?,?)").run(id, created, name, title, mode));
  const exec = sql => withDb(stateDb, db => db.exec(sql));
  const bindingFile = legacyBindingFile(stateDir, owner);
  const auditFile = path.join(stateDir, "logs", threadId + ".jsonl");
  const audit = () => !fs.existsSync(auditFile) ? [] : fs.readFileSync(auditFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { root, stateDir, codexHome, stateDb, processObservations, clock, hooks, open, management, env, config, initialize,
    connect, insert, exec, bindingFile, audit, auditFile };
}

function prepare(f, store, { opId, action = "archive", id = threadId, binding, loaded = true, descendants, targetName } = {}) {
  const status = store.getStatus();
  const read = store.readThread(id);
  const value = { ...status, opId, threadId: id, action, actorKey: "actor", requestHash: `request:${opId}`,
    expectedOwner: binding?.owner, expectedBindingGen: binding?.bindingGen, expectedRuntimeGen: 8,
    before: { [id]: { rowStatus: read.rowStatus, archived: read.row?.archived, name: read.row?.displayName, loaded } }, descendants, targetName };
  assert.equal(f.management.prepareOperation(value).created, true);
  return value;
}

function dispatch(f, op) {
  assert.equal(f.management.markDispatched(op.opId, op.appServerConnId), true);
  assert.equal(f.open().getOperation(op.opId).phase, "dispatched");
  assert.equal(f.management.markUnknown(op.opId, op.appServerConnId), true);
}

test("startup pins configured sqlite_home and observed A → B drift invalidates this connection", t => {
  const f = fixture(t);
  const a = path.join(f.root, "Store A");
  const b = path.join(f.root, "Store B");
  createStateDb(path.join(a, "state_5.sqlite"));
  createStateDb(path.join(b, "state_5.sqlite"));
  const configFile = path.join(f.codexHome, "config.toml");
  fs.writeFileSync(configFile, `instructions = '''\nsqlite_home = 'ignored'\n'''\nsqlite_home = ${JSON.stringify(a)} # SQLite root\n[profiles.test]\nsqlite_home = ${JSON.stringify(b)}\n`);
  const launch = prepareCodexStoreLaunch({ env: { ...f.env, CODEX_SQLITE_HOME: b } });
  assert.equal(launch.env.CODEX_SQLITE_HOME, a);
  const store = f.connect({ launch, configRead: { config: { sqlite_home: a } } });
  assert.equal(store.getStatus().storeVerified, true);
  assert.match(store.getStatus().appServerConnId, /^[a-f\d-]{36}$/);
  assert.equal(store.readThread(threadId).rowStatus, "absent_confirmed");
  const prepared = prepare(f, store, { opId: "before-drift" });
  fs.writeFileSync(configFile, `sqlite_home = ${JSON.stringify(b)}\n`);
  assert.equal(store.crossCheckConfig({ config: { sqlite_home: b } }).reason, "CONFIG_STORE_DRIFT");
  assert.equal(store.readThread(threadId).storeVerified, false);
  assert.equal(store.crossCheckConfig({ config: { sqlite_home: a } }).storeVerified, false);
  assert.equal(store.verifyStartup(f.initialize, { config: { sqlite_home: a } }).storeVerified, false);
  assert.throws(() => f.open().markDispatched(prepared.opId, prepared.appServerConnId), { code: "STORE_UNVERIFIED" });
  const newStore = f.connect({ pid: 7301, configRead: { config: { sqlite_home: b } } });
  assert.equal(newStore.getStatus().storeVerified, true);
  assert.notEqual(newStore.getStatus().storeInstanceId, store.getStatus().storeInstanceId);
});

test("startup rejects a different effective project Store, in-memory backend, and missing app-server file evidence", t => {
  const f = fixture(t);
  const projectStore = path.join(f.root, "project");
  createStateDb(path.join(projectStore, "state_5.sqlite"));
  assert.equal(f.connect({ configRead: { config: { sqlite_home: projectStore } } }).getStatus().reason, "CONFIG_STORE_DRIFT");
  assert.equal(f.connect({ pid: 7301, configRead: { config: { experimental_thread_store: { type: "in_memory", id: "x" } } } })
    .getStatus().storeVerified, false);
  const store = f.connect({ pid: 7302, probeStore: (_conn, evidence) => {
    const real = fs.realpathSync.native(f.stateDb);
    assert.equal(evidence.stateDb, process.platform === "win32" ? real.toLowerCase() : real);
    return false;
  } });
  assert.equal(store.getStatus().reason, "APP_SERVER_STORE_UNPROVEN");
  assert.equal(store.getStatus().storeInstanceId, null);
});

test("a startup backend change before the first config/read cannot certify an app-server already holding SQLite", t => {
  const f = fixture(t);
  const project = path.join(f.root, "project", ".codex");
  ensureDir(project);
  const config = path.join(project, "config.toml");
  fs.writeFileSync(config, "[experimental_thread_store]\ntype = 'in_memory'\nid = 'startup'\n");
  const launch = prepareCodexStoreLaunch({ env: f.env, cwd: path.dirname(project) });
  // The child has initialized from the captured configuration. config/read reloads this newer one.
  fs.writeFileSync(config, "[experimental_thread_store]\ntype = 'local'\n");
  const store = f.connect({ launch, configRead: { config: { experimental_thread_store: { type: "local" } },
    layers: [{ name: { type: "project", dotCodexFolder: project }, disabledReason: null }] } });
  assert.equal(store.getStatus().reason, "STARTUP_CONFIG_CHANGED_OR_UNPROVEN");
  assert.equal(store.getStatus().storeVerified, false);
});

test("config drift fences dispatch immediately even when a cross-process SQLite writer delays persistent revocation", t => {
  const f = fixture(t);
  const other = path.join(f.root, "other");
  createStateDb(path.join(other, "state_5.sqlite"));
  const store = f.connect();
  const op = prepare(f, store, { opId: "contended-revocation" });
  const peer = f.open();
  withDb(f.management.file, db => {
    db.exec("BEGIN IMMEDIATE");
    assert.equal(store.crossCheckConfig({ config: { sqlite_home: other } }).storeVerified, false);
    assert.equal(db.prepare("SELECT storeVerified FROM upstream_connections WHERE appServerConnId = ?").get(op.appServerConnId).storeVerified, 1);
    db.exec("ROLLBACK");
  });
  assert.throws(() => peer.markDispatched(op.opId, op.appServerConnId), { code: "STORE_UNVERIFIED" });
  assert.equal(store.flushRevocation(), true);
  assert.equal(peer.getConnection(op.appServerConnId).storeVerified, 0);
  assert.equal(peer.getOperation(op.opId).phase, "prepared");
});

test("Bridge pins the child environment and revokes live Store authority after config/read sees path drift", { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const replacement = path.join(f.root, "other");
  createStateDb(path.join(replacement, "state_5.sqlite"));
  const configFile = path.join(f.codexHome, "config.toml");
  const setPath = dir => fs.writeFileSync(configFile, `sqlite_home = ${JSON.stringify(dir)}\n`);
  setPath(f.codexHome);
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const readline = require('node:readline');
    const { DatabaseSync } = require('node:sqlite');
    const { CODEX_HOME, CODEX_SQLITE_HOME } = process.env;
    const store = new DatabaseSync(path.join(CODEX_SQLITE_HOME, 'state_5.sqlite'), { readOnly: true });
    store.prepare('PRAGMA schema_version').get();
    fs.writeFileSync('startup.json', JSON.stringify({ CODEX_HOME, CODEX_SQLITE_HOME }));
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === 'config/read') {
        if (params.cwd !== process.cwd()) throw new Error('config/read must use startup cwd');
        store.prepare('PRAGMA schema_version').get();
      }
      const result = method === 'initialize' ? { codexHome: CODEX_HOME } : method === 'config/read'
        ? { config: { sqlite_home: JSON.parse(fs.readFileSync(${JSON.stringify(configFile)}, 'utf8').split(' = ')[1]) }, layers: [] } : {};
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    });
  `;
  fs.writeFileSync(path.join(f.root, "app-server"), script);
  const bridge = fileURLToPath(new URL("../skills/codex-supervisor/scripts/bridge-daemon.mjs", import.meta.url));
  const runDir = path.join(f.root, "run");
  const env = { ...process.env, ...f.env, CODEX_BIN: process.execPath, CODEX_BRIDGE_STATE_DIR: runDir,
    CODEX_SQLITE_HOME: replacement, CODEX_STATE_DB: "", AGY_CONFIG_DIR: path.join(f.root, "config") };
  const child = spawn(process.execPath, [bridge], { cwd: f.root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  let request;
  try {
    await Promise.race([once(child.stdout, "data"), exited.then(() => assert.fail(`Bridge startup exited: ${stderr}`))]);
    const { port, token } = JSON.parse(fs.readFileSync(path.join(runDir, "daemon.json"), "utf8"));
    request = route => fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", signal: AbortSignal.timeout(2500),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}" });
    const getConn = () => withDb(path.join(runDir, "session-mgmt.sqlite"), db => db.prepare("SELECT * FROM upstream_connections").get());
    const verifyDeadline = Date.now() + 10_000;
    while (Date.now() < verifyDeadline && getConn().storeVerified !== 1) await delay(50);
    const before = getConn();
    assert.equal(before.storeVerified, 1, fs.readFileSync(path.join(runDir, "daemon.log"), "utf8").split("\n")
      .filter(line => line.includes("Session management")).join("\n"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, "startup.json"), "utf8")).CODEX_SQLITE_HOME, f.codexHome);
    setPath(replacement);
    const deadline = Date.now() + 18_000;
    while (Date.now() < deadline && getConn().storeVerified === 1) await delay(50);
    const after = getConn();
    assert.equal(after.storeVerified, 0);
    assert.equal(after.appServerConnId, before.appServerConnId);
    assert.equal(after.storeInstanceId, before.storeInstanceId);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try { if (!request || !(await request("/stop")).ok) child.kill(); }
      catch { child.kill(); }
    }
    await exited;
  }
});

test("Store generation survives empty insertion, earlier history, row updates/deletes, checkpoint and schema changes", t => {
  const f = fixture(t);
  const store = f.connect();
  const { storeInstanceId } = store.getStatus();
  assert.ok(storeInstanceId);
  const confirm = action => {
    action();
    assert.equal(store.readSnapshot([threadId]).storeInstanceId, storeInstanceId);
    assert.equal(store.getStatus().storeVerified, true);
  };
  assert.equal(store.readThread(threadId).rowStatus, "absent_confirmed");
  confirm(() => f.insert(threadId, { created: 20 }));
  confirm(() => f.insert("earlier", { created: 10 }));
  confirm(() => f.exec("UPDATE threads SET created_at=5 WHERE id='earlier'"));
  confirm(() => f.exec("DELETE FROM threads WHERE id='earlier'"));

  withDb(f.stateDb, db => {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    const before = store.readSnapshot([threadId]);
    db.exec("ALTER TABLE threads ADD COLUMN another_field TEXT");
    const after = store.readSnapshot([threadId]);
    assert.notEqual(after.schemaVersion, before.schemaVersion);
    assert.notEqual(after.codexMetaVersion, before.codexMetaVersion);
    assert.ok(after.reads.get(threadId).columns.includes("another_field"));
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const checkpointed = store.readSnapshot([threadId]);
    assert.notEqual(checkpointed.cacheStamp, after.cacheStamp);
    assert.equal(checkpointed.codexMetaVersion, after.codexMetaVersion);
    assert.equal(checkpointed.storeInstanceId, storeInstanceId);
  });
  assert.equal(f.connect({ pid: 7301 }).getStatus().storeInstanceId, storeInstanceId);
});

test("readback distinguishes fresh present, cache present, confirmed absence, and unavailable with lock backoff", t => {
  const f = fixture(t);
  const store = f.connect();
  f.insert();
  assert.deepEqual([store.readThread(threadId).source, store.readThread(threadId).rowStatus], ["fresh_tx", "present"]);
  const cached = store.readThread(threadId, { source: "cache" });
  assert.deepEqual([cached.source, cached.rowStatus], ["cache", "present"]);
  withDb(f.stateDb, db => {
    db.exec("BEGIN EXCLUSIVE");
    assert.equal(store.readThread(threadId).rowStatus, "unavailable");
    assert.equal(store.getStatus().pendingRefresh, true);
    db.exec("DELETE FROM threads; COMMIT");
  });
  assert.equal(store.readThread(threadId).rowStatus, "unavailable");
  f.clock.now += 1500;
  const missing = store.readThread(threadId);
  assert.deepEqual([missing.source, missing.rowStatus], ["fresh_tx", "absent_confirmed"]);
  assert.equal(store.readThread(threadId, { source: "cache" }).rowStatus, "unavailable");
  assert.equal(store.getStatus().pendingRefresh, false);
});

test("legacy title and paginated name changes invalidate the Codex snapshot without updated_at_ms", t => {
  const f = fixture(t);
  const store = f.connect();
  f.insert();
  f.insert("paged", { name: "Display", mode: "paginated" });
  f.insert("unknown", { name: "Guess", mode: "unknown" });
  const ids = [threadId, "paged", "unknown"];
  const before = store.readSnapshot(ids);
  assert.equal(before.reads.get(threadId).row.displayName, "Title");
  assert.equal(before.reads.get("paged").row.displayName, "Display");
  assert.equal(before.reads.get("unknown").row.displayName, null);
  f.exec("UPDATE threads SET title='new title' WHERE id='same-thread'; UPDATE threads SET name='new name' WHERE id='paged'");
  const after = store.readSnapshot(ids);
  assert.equal(after.reads.get(threadId).row.displayName, "new title");
  assert.equal(after.reads.get("paged").row.displayName, "new name");
  assert.notEqual(after.codexMetaVersion, before.codexMetaVersion);
  assert.equal(store.readSnapshot(ids.toReversed()).codexMetaVersion, after.codexMetaVersion);
});

test("same-path replacement fences the old connection and settles only its unreadable partition", t => {
  const f = fixture(t);
  const store = f.connect();
  const previous = store.getStatus();
  f.insert();
  const binding = f.management.bind(previous, owner, threadId);
  f.management.verifyOwner(previous, threadId, owner, { explicitlyConfirmed: true });
  f.management.saveLineage(previous, [{ threadId, rootThreadId: threadId, origin: "codex" }], { backfillComplete: true });
  const op = prepare(f, store, { opId: "old", binding });
  dispatch(f, op);

  replaceStoreFile(f);
  assert.equal(store.readThread(threadId).rowStatus, "unavailable");
  const next = f.connect({ pid: 7301 });
  assert.equal(f.management.getStore(previous).status, "reconcile_required");
  assert.equal(next.getStatus().storeVerified, false);
  assert.equal(f.management.readSnapshot(previous).storeVerified, false);
  assert.equal(f.management.recoverReplacedStore(previous), false);
  assert.equal(f.management.getOperation("old").phase, "unknown");

  f.processObservations.set(7300, { status: "absent" });
  let oldReads = 0;
  const resolved = f.management.reconcileOperation("old", { actorKey: "actor", readThread: () => { oldReads++; throw new Error("old Store gone"); } });
  assert.equal(oldReads, 0);
  assert.deepEqual(resolved.observedState, { oldStoreUnreadable: true, retiredStoreInstanceId: previous.storeInstanceId });
  assert.equal(f.management.getOperation("old").phase, "settled_unproven");
  assert.equal(f.management.getBinding(owner).status, "invalidated");
  assert.equal(f.management.recoverReplacedStore(previous), true);
  assert.equal(f.management.getStore(previous).status, "retired");
  assert.equal(next.verifyStartup(f.initialize, f.config).storeVerified, true);
  const current = next.getStatus();
  assert.notEqual(current.storeInstanceId, previous.storeInstanceId);
  assert.equal(next.readThread(threadId).row.displayName, "Replacement");
  assert.equal(f.management.getOwner(current, threadId), undefined);
  assert.deepEqual(f.management.readSnapshot(current).lineage, []);
  const newBinding = f.management.bind(current, owner, threadId);
  assert.ok(newBinding.bindingGen > binding.bindingGen);
  assert.equal(f.management.recoverReplacedStore(previous), true);
  assert.equal(f.management.getBinding(owner).storeInstanceId, current.storeInstanceId);
});

test("names enforce raw UTF-16 length, all control characters, and preserve inner whitespace", () => {
  assert.equal(validateAndNormalizeSessionName("  会话  名称  "), "会话  名称");
  assert.equal(validateAndNormalizeSessionName("💡".repeat(60)).length, 120);
  for (const invalid of [null, 0, [], "", " \u3000 ", "\tname", "name\n", "name\x7F", "a\x00b", "💡".repeat(61), " " + "a".repeat(120)]) {
    assert.throws(() => validateAndNormalizeSessionName(invalid), { statusCode: 400, code: "INVALID_SESSION_NAME" });
  }
});

test("local_only needs both durable origin and verified absence; a present row clears only its original opId", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  prepare(f, store, { opId: "archive-local" });
  const absent = store.readThread(threadId);
  assert.throws(() => f.management.settleLocalOnly("archive-local", absent), { code: "LOCAL_ORIGIN_UNPROVEN" });
  f.management.saveLineage(scope, [{ threadId, rootThreadId: threadId, origin: "local_only" }], { backfillComplete: true });
  assert.throws(() => f.management.settleLocalOnly("archive-local", { ...absent, source: "cache" }), { code: "LOCAL_ORIGIN_UNPROVEN" });
  assert.throws(() => f.management.settleLocalOnly("archive-local", { ...absent, storeVerified: false }), { code: "LOCAL_ORIGIN_UNPROVEN" });
  assert.equal(f.management.settleLocalOnly("archive-local", absent).outcome, "local_only");
  prepare(f, store, { opId: "new-archive" });
  f.management.settleLocalOnly("new-archive", absent);
  f.exec("DROP TABLE threads; CREATE TABLE threads (id TEXT PRIMARY KEY); INSERT INTO threads VALUES ('same-thread')");
  const observedOnly = f.connect({ pid: 7301, adapter: { ...f.management, observeLocalArchives: () => {} } });
  const present = observedOnly.readThread(threadId);
  assert.equal(present.rowStatus, "present");
  assert.equal(present.row.archived, undefined);
  assert.equal(f.management.observeLocalArchive(scope, threadId, "archive-local", present), false);
  assert.equal(f.management.getArchive(scope, threadId).opId, "new-archive");
  assert.equal(store.readThread(threadId).rowStatus, "present");
  assert.equal(f.management.getArchive(scope, threadId), undefined);
  assert.equal(f.management.readSnapshot(scope).backfillComplete, true);
});

test("old owner files never grant v2 authority by bare ID; leases are identity-bound", t => {
  const f = fixture(t);
  const scope = f.connect().getStatus();
  writeAtomic(threadOwnerFile(f.stateDir, threadId), { ownerConversationId: owner });
  assert.equal(f.management.getOwner(scope, threadId), undefined);
  assert.equal(f.management.verifyOwner(scope, threadId, owner, { evidence: { threadId, ownerConversationId: owner } }), null);
  const lease = { holderId: "window", ownerConversationId: owner, expiresAt: f.clock.now + 5000 };
  assert.throws(() => f.management.changeLease(scope, threadId, lease), { code: "LEASE_OWNER" });
  assert.equal(f.management.verifyOwner(scope, threadId, owner, { explicitlyConfirmed: true }).ownerStableGen, 1);
  assert.equal(f.management.changeLease(scope, threadId, lease), true);
  assert.equal(f.open().readSnapshot(scope).leases.length, 1);
  assert.throws(() => f.management.changeLease(scope, threadId, { ...lease, ownerConversationId: "other", expiresAt: null }), { code: "LEASE_OWNER" });
  assert.equal(f.management.changeLease(scope, threadId, { ...lease, expiresAt: null }), true);
  assert.equal(f.management.verifyOwner(scope, threadId, "other", { explicitlyConfirmed: true }).ownerStableGen, 2);
});

test("downgrade blocks a legacy owner file with no verified binding or owner in any partition", t => {
  const f = fixture(t);
  writeAtomic(threadOwnerFile(f.stateDir, threadId), { ownerConversationId: owner });
  const result = f.management.checkDowngradeSafety();
  assert.deepEqual(result, { safe: false, blockers: [{ code: "V2_ONLY_PROTECTIONS", records: [{ threadId }] }] });
});

test("downgrade detects a same-path Store replacement while the Bridge is stopped", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  f.insert();
  f.management.bind(scope, owner, threadId);
  f.management.verifyOwner(scope, threadId, owner, { explicitlyConfirmed: true });
  writeAtomic(threadOwnerFile(f.stateDir, threadId), { ownerConversationId: owner });
  const targetStore = store.createDowngradeTarget({ env: f.env });
  f.management.markConnectionExited(scope.appServerConnId);
  assert.equal(f.open().checkDowngradeSafety({ targetStore }).safe, true);
  replaceStoreFile(f);
  const result = f.open().checkDowngradeSafety({ targetStore });
  assert.equal(result.safe, false);
  assert.ok(result.blockers.some(item => item.code === "V2_ONLY_PROTECTIONS" && item.records.some(row =>
    row.storeInstanceId === scope.storeInstanceId && row.reason === "STORE_IDENTITY_UNVERIFIED")));
});

test("downgrade requires the intended legacy Store to match verified projections even if a new path was never registered", t => {
  const f = fixture(t);
  const config = path.join(f.codexHome, "config.toml");
  fs.writeFileSync(config, `sqlite_home = ${JSON.stringify(f.codexHome)}\n`);
  const store = f.connect({ configRead: { config: { sqlite_home: f.codexHome } } });
  const scope = store.getStatus();
  f.management.bind(scope, owner, threadId);
  f.management.verifyOwner(scope, threadId, owner, { explicitlyConfirmed: true });
  writeAtomic(threadOwnerFile(f.stateDir, threadId), { ownerConversationId: owner });
  const targetStore = store.createDowngradeTarget({ env: f.env });
  f.management.markConnectionExited(scope.appServerConnId);
  assert.equal(f.open().checkDowngradeSafety({ targetStore }).safe, true);
  assert.equal(f.open().checkDowngradeSafety().safe, false);
  const unregistered = path.join(f.root, "other");
  createStateDb(path.join(unregistered, "state_5.sqlite"));
  fs.writeFileSync(config, `sqlite_home = ${JSON.stringify(unregistered)}\n`);
  const result = f.open().checkDowngradeSafety({ targetStore });
  assert.equal(f.management.getStore(scope).status, "active");
  assert.equal(result.safe, false);
  assert.ok(result.blockers.some(item => item.code === "V2_ONLY_PROTECTIONS" && item.records.some(row => row.reason === "LEGACY_TARGET_UNVERIFIED")));
});

test("a custom sqlite_home requires the effective legacy SQLite reader to use the same path", t => {
  const f = fixture(t);
  const other = path.join(f.root, "sqlite-home");
  const otherFile = path.join(other, "state_5.sqlite");
  createStateDb(otherFile);
  fs.writeFileSync(path.join(f.codexHome, "config.toml"), `sqlite_home = ${JSON.stringify(other)}\n`);
  const store = f.connect({ configRead: { config: { sqlite_home: other } } });
  assert.equal(store.getStatus().storeVerified, true);
  assert.equal(store.createDowngradeTarget({ env: f.env }), null);
  assert.ok(store.createDowngradeTarget({ env: { ...f.env, CODEX_STATE_DB: otherFile } }));
});

test("downgrade blocks ambiguous compatibility projections across two active Store paths", t => {
  const f = fixture(t);
  const scope = f.connect().getStatus();
  f.management.bind(scope, owner, threadId);
  f.management.verifyOwner(scope, threadId, owner, { explicitlyConfirmed: true });
  writeAtomic(threadOwnerFile(f.stateDir, threadId), { ownerConversationId: owner });
  const other = path.join(f.root, "other");
  const otherFile = path.join(other, "state_5.sqlite");
  createStateDb(otherFile);
  withDb(otherFile, db => db.prepare("INSERT INTO threads(id) VALUES (?)").run(threadId));
  const launch = prepareCodexStoreLaunch({ env: { ...f.env, CODEX_SQLITE_HOME: other } });
  const next = f.connect({ pid: 7301, launch }).getStatus();
  assert.equal(next.storeVerified, true);
  f.management.markConnectionExited(scope.appServerConnId);
  f.management.markConnectionExited(next.appServerConnId);
  const result = f.open().checkDowngradeSafety();
  assert.equal(result.safe, false);
  assert.ok(result.blockers.some(item => item.code === "V2_ONLY_PROTECTIONS" && item.records.some(row => row.reason === "AMBIGUOUS_LEGACY_STORE")));
});

test("a contended Store replacement records reconcile_required after the writer releases", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  f.management.saveLineage(scope, [{ threadId, rootThreadId: threadId, origin: "codex" }], { backfillComplete: true });
  f.management.verifyOwner(scope, threadId, owner, { explicitlyConfirmed: true });
  replaceStoreFile(f);
  withDb(f.management.file, db => {
    db.exec("BEGIN IMMEDIATE");
    assert.equal(store.readThread(threadId).storeVerified, false);
    assert.equal(f.management.getStore(scope).status, "active");
    assert.equal(f.management.readSnapshot(scope).storeVerified, false);
    assert.equal(f.management.getOwner(scope, threadId), undefined);
    db.exec("ROLLBACK");
  });
  assert.equal(store.flushRevocation(), true);
  assert.equal(f.management.getStore(scope).status, "reconcile_required");
});

test("preferences replay a committed tombstone after a crash and CAS protects rebinds", t => {
  const f = fixture(t);
  const store = f.connect();
  const makePreferences = management => createPreferences(f.stateDir, ensureDir, writeAtomic, () => {}, { management, storeStatus: store.getStatus });
  const prefs = makePreferences(f.management);
  const binding = prefs.bind(owner, threadId);
  assert.equal(prefs.bound(owner), threadId);
  const missing = store.readThread(threadId);
  assert.equal(prefs.clearBoundIfMatch(owner, threadId, binding.bindingGen, { ...missing, source: "cache" }), false);
  f.hooks.fault = stage => { if (stage === "afterBindingCommit") throw new Error("power loss"); };
  assert.throws(() => prefs.clearBoundIfMatch(owner, threadId, binding.bindingGen, missing), /power loss/);
  assert.equal(JSON.parse(fs.readFileSync(f.bindingFile, "utf8")), threadId);
  const restarted = f.open();
  assert.equal(restarted.getBinding(owner).projectionDirty, 1);
  assert.equal(makePreferences(restarted).bound(owner), null);
  restarted.replayProjections();
  assert.equal(fs.existsSync(f.bindingFile), false);
  assert.equal(restarted.getBinding(owner).invalidatedThreadId, threadId);
  f.hooks.fault = () => {};
  const rebound = makePreferences(restarted).bind(owner, threadId);
  assert.equal(rebound.bindingGen, binding.bindingGen + 2);
  assert.equal(prefs.clearBoundIfMatch(owner, threadId, binding.bindingGen, missing), false);
  assert.equal(prefs.bound(owner), threadId);
});

test("upgrade invalidates only a matching archived legacy projection and replays it after a crash", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  f.insert();
  writeAtomic(f.bindingFile, threadId);
  assert.equal(f.management.invalidateLegacyArchivedBinding(scope, owner, store.readThread(threadId)), false);
  f.exec("UPDATE threads SET archived=1");
  const archived = store.readThread(threadId);
  assert.equal(f.management.invalidateLegacyArchivedBinding(scope, owner, archived), false);
  f.management.saveLineage(scope, [{ threadId, rootThreadId: threadId, origin: "codex" }]);
  writeAtomic(f.bindingFile, "another-thread");
  assert.equal(f.management.invalidateLegacyArchivedBinding(scope, owner, archived), false);
  writeAtomic(f.bindingFile, threadId);
  const version = f.management.readSnapshot(scope).localMgmtVersion;
  f.hooks.fault = point => { if (point === "afterBindingCommit") throw new Error("interrupted upgrade projection"); };
  assert.throws(() => f.management.invalidateLegacyArchivedBinding(scope, owner, archived), /interrupted upgrade projection/);
  const restart = f.open();
  assert.equal(restart.readSnapshot(scope).localMgmtVersion, version + 1);
  assert.equal(restart.getBinding(owner).projectionDirty, 1);
  assert.equal(restart.getOwner(scope, threadId), undefined);
  assert.equal(JSON.parse(fs.readFileSync(f.bindingFile, "utf8")), threadId);
  f.hooks.fault = () => {};
  restart.replayProjections();
  assert.equal(fs.existsSync(f.bindingFile), false);
  const rebound = restart.bind(scope, owner, "another-thread");
  assert.equal(rebound.bindingGen, 2);
  assert.equal(restart.invalidateLegacyArchivedBinding(scope, owner, archived), false);
  assert.equal(JSON.parse(fs.readFileSync(f.bindingFile, "utf8")), "another-thread");
});

test("startup contention and absent management adapters cannot overwrite an existing v2 tombstone", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  const existing = f.management.bind(scope, owner, threadId);
  f.management.clearBoundIfMatch(scope, owner, threadId, existing.bindingGen, store.readThread(threadId));
  let peer;
  withDb(f.management.file, db => {
    db.exec("BEGIN IMMEDIATE");
    peer = f.open();
    assert.equal(peer.getBinding(owner).status, "invalidated");
    db.exec("ROLLBACK");
  });
  for (const management of [undefined, peer]) {
    const preferences = createPreferences(f.stateDir, ensureDir, writeAtomic, () => {}, { management, requireManagementForBinding: true });
    assert.throws(() => preferences.bind(owner, "stale-legacy-write"), { statusCode: management ? 409 : 503 });
    assert.equal(fs.existsSync(f.bindingFile), false);
    assert.equal(f.management.getBinding(owner).projectionDirty, 0);
  }
});

test("legacy binding fallback stops once a Store is known, including owners without a v2 record after drift", t => {
  const f = fixture(t);
  let store;
  const prefs = createPreferences(f.stateDir, ensureDir, writeAtomic, () => {}, {
    management: f.management, storeStatus: () => store?.verifiedStatus(), requireManagementForBinding: true,
  });
  prefs.bind(owner, threadId);
  assert.equal(prefs.bound(owner), threadId);
  store = f.connect();
  assert.equal(prefs.bound(owner), null);
  const other = path.join(f.root, "other");
  createStateDb(path.join(other, "state_5.sqlite"));
  const report = { config: { sqlite_home: other } };
  assert.equal(store.crossCheckConfig(report).storeVerified, false);
  assert.throws(() => prefs.bind("unscoped-owner", threadId), { code: "STORE_UNVERIFIED" });
  assert.equal(fs.existsSync(legacyBindingFile(f.stateDir, "unscoped-owner")), false);
  const launch = prepareCodexStoreLaunch({ env: { ...f.env, CODEX_SQLITE_HOME: other } });
  store = f.connect({ pid: 7301, launch, configRead: report });
  assert.equal(store.getStatus().storeVerified, true);
  assert.equal(prefs.bound(owner), null);
  assert.equal(prefs.bind(owner, threadId).storeInstanceId, store.getStatus().storeInstanceId);
});

test("rename crash before commit rolls back name, version and intent; after commit and after audit replay idempotently", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  f.management.saveLineage(scope, [{ threadId, rootThreadId: threadId, origin: "local_only" }], { backfillComplete: true });
  const op = prepare(f, store, { opId: "rename-crash", action: "rename", targetName: "  Local  name  " });
  const moduleUrl = new URL("../lib/session-management.mjs", import.meta.url).href;
  const storeUrl = new URL("../lib/codex-store.mjs", import.meta.url).href;
  function crashAt(stage) {
    const script = `
      import { createSessionManagement } from ${JSON.stringify(moduleUrl)};
      import { createCodexStore, prepareCodexStoreLaunch } from ${JSON.stringify(storeUrl)};
      import fs from 'node:fs';
      const m = createSessionManagement(process.argv[1], { secureDirectory: dir => dir,
        processProbe: () => ({ status: 'present', generation: 'test-child' }),
        fault: stage => { if (stage === process.argv[2]) process.exit(73); } });
      const codexHome = ${JSON.stringify(f.codexHome)};
      const launch = prepareCodexStoreLaunch({ env: { CODEX_HOME: codexHome } });
      m.registerConnection({ appServerConnId: launch.appServerConnId, appServerPid: process.pid });
      const store = createCodexStore(launch, m, { probeStore: () => true });
      const scope = store.verifyStartup({ codexHome }, { config: {}, layers: [] });
      fs.writeSync(1, String(m.readSnapshot(scope).localMgmtVersion));
      m.settleLocalOnly(${JSON.stringify(op.opId)}, store.readThread(${JSON.stringify(threadId)}));
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, f.stateDir, stage], { encoding: "utf8" });
    assert.equal(child.status, 73, child.stderr);
    return Number(child.stdout);
  }
  const before = crashAt("beforeRenameCommit");
  let restart = f.open();
  assert.equal(restart.readSnapshot(scope).localMgmtVersion, before);
  assert.deepEqual(restart.readSnapshot(scope).renames, []);
  assert.equal(restart.getOperation(op.opId).phase, "prepared");
  assert.deepEqual(f.audit(), []);

  const beforeCommit = crashAt("afterSettlementCommit");
  restart = f.open();
  const committed = restart.readSnapshot(scope);
  assert.equal(committed.localMgmtVersion, beforeCommit + 1);
  assert.equal(committed.renames[0].name, "Local  name");
  assert.equal(committed.renames[0].projectionDirty, 1);
  assert.equal(committed.backfillComplete, true);
  assert.equal(restart.getOperation(op.opId).phase, "settled");
  assert.deepEqual(f.audit(), []);
  assert.ok(restart.checkDowngradeSafety().blockers.some(item => item.code === "DIRTY_PROJECTIONS" && item.renames.includes(op.opId)));

  const beforeProjection = crashAt("afterRenameProjection");
  restart = f.open();
  assert.equal(restart.readSnapshot(scope).localMgmtVersion, beforeProjection);
  assert.equal(f.audit().length, 1);
  restart.replayProjections();
  restart.replayProjections();
  assert.equal(restart.readSnapshot(scope).localMgmtVersion, beforeProjection + 1);
  assert.equal(restart.readSnapshot(scope).renames[0].projectionDirty, 0);
  assert.deepEqual(f.audit().map(({ kind, threadId: id, name, source, opId }) => [kind, id, name, source, opId]),
    [["thread_rename", threadId, "Local  name", "local_only", op.opId]]);
});

test("opId replay checks actor/hash and a late archive success only clears the recorded binding and runtime generations", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  f.insert();
  f.insert("child");
  const binding = f.management.bind(scope, owner, threadId);
  const op = prepare(f, store, { opId: "confirmed", binding, descendants: ["child"] });
  assert.equal(f.management.prepareOperation(op).created, false);
  assert.throws(() => f.management.prepareOperation({ ...op, actorKey: "someone-else" }), { code: "OP_ID_CONFLICT" });
  assert.throws(() => f.management.prepareOperation({ ...op, requestHash: "different" }), { code: "OP_ID_CONFLICT" });
  assert.throws(() => f.management.prepareOperation({ ...op, opId: "different", threadId: "child" }), { code: "OP_STILL_BLOCKING" });
  dispatch(f, op);
  assert.equal(f.management.markDispatched(op.opId, op.appServerConnId), false);
  assert.equal(f.management.settleLateResponse(op.opId, "different-connection", { kind: "success" }), null);
  f.exec("UPDATE threads SET archived=1, archived_at=123");
  const probes = { readStore: ids => store.readSnapshot(ids).reads, readLoaded: () => new Set() };
  assert.equal(f.management.settleLateResponse(op.opId, op.appServerConnId, { kind: "success" }, probes).stillBlocking, true);
  assert.equal(f.open().getOperation(op.opId).phase, "upstream_confirmed");
  f.management.bind(scope, owner, "different-thread");
  const rebound = f.management.bind(scope, owner, threadId);
  const runtime = { generation: 9, unloaded: false };
  const result = f.open().finishConfirmed(op.opId, { unloadRuntimeIfMatch: guard => {
    assert.equal(guard.expectedRuntimeGen, 8);
    if (guard.expectedRuntimeGen === runtime.generation) runtime.unloaded = true;
  } });
  assert.equal(result.outcome, "synced");
  assert.deepEqual(result.descendants, ["child"]);
  assert.equal(runtime.unloaded, false);
  assert.equal(f.management.getBinding(owner).bindingGen, rebound.bindingGen);
  assert.equal(f.management.getBinding(owner).status, "active");

  const rename = prepare(f, store, { opId: "codex-rename", action: "rename", targetName: "Requested", id: "active" });
  f.insert("active", { mode: "paginated", name: "Upstream canonical" });
  dispatch(f, rename);
  assert.equal(f.management.settleLateResponse(rename.opId, rename.appServerConnId, { kind: "success" }, probes).outcome, "synced");
  assert.equal(f.management.readSnapshot(scope).renames[0].name, "Upstream canonical");
});

test("late zero-effect errors preserve the binding; archive writer conflict checks runtime and Store separately", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  f.insert();
  const binding = f.management.bind(scope, owner, threadId);
  for (const [opId, code] of [["unsupported", -32601], ["no-rollout", -32600]]) {
    const op = prepare(f, store, { opId, binding });
    dispatch(f, op);
    const result = f.management.settleLateResponse(opId, op.appServerConnId, { kind: "error", code }, {
      readStore: ids => store.readSnapshot(ids).reads, readLoaded: () => new Set([threadId]),
      unloadRuntimeIfMatch: () => assert.fail("zero-effect failure unloaded runtime"),
    });
    assert.equal(result.outcome, "failed");
    assert.equal(f.management.getBinding(owner).bindingGen, binding.bindingGen);
  }

  const op = prepare(f, store, { opId: "writer-locked", binding });
  dispatch(f, op);
  const response = { kind: "error", code: -32603, error: "writer lock conflict" };
  const readStore = ids => store.readSnapshot(ids).reads;
  const runtime = { generation: 8, unloaded: false };
  const unloadRuntimeIfMatch = guard => {
    assert.equal(guard.archived, false);
    assert.equal(guard.expectedRuntimeGen, 8);
    if (runtime.generation === guard.expectedRuntimeGen) runtime.unloaded = true;
  };
  assert.equal(f.management.settleLateResponse(op.opId, op.appServerConnId, response, { readStore }).stillBlocking, true);
  const result = f.management.settleLateResponse(op.opId, op.appServerConnId, response, { readStore, readLoaded: () => new Set(), unloadRuntimeIfMatch });
  assert.equal(result.outcome, "partial");
  assert.equal(result.observedState.runtimeUnloaded, true);
  assert.equal(result.observedState.archived, false);
  assert.equal(runtime.unloaded, true);
  assert.equal(f.management.getBinding(owner).bindingGen, binding.bindingGen);
  assert.equal(f.management.getBinding(owner).status, "active");
});

test("restart finishes an already confirmed result without repurposing new runtime state", t => {
  const f = fixture(t);
  const store = f.connect();
  f.insert();
  const binding = f.management.bind(store.getStatus(), owner, threadId);
  const op = prepare(f, store, { opId: "confirmation-before-restart", binding });
  dispatch(f, op);
  f.exec("UPDATE threads SET archived=1");
  const known = f.management.settleLateResponse(op.opId, op.appServerConnId, { kind: "success" }, {
    readStore: ids => store.readSnapshot(ids).reads, readLoaded: () => new Set(),
  });
  assert.equal(known.stillBlocking, true);
  f.processObservations.set(7300, { status: "absent" });
  const result = f.open().reconcileOperation(op.opId, { actorKey: "actor", readThread: () => assert.fail("already proven") });
  assert.equal(result.outcome, "synced");
  assert.equal(f.management.getBinding(owner).status, "invalidated");
  assert.equal(f.management.getOperation(op.opId).phase, "settled");
});

test("executable path changes and failed OS lookups keep unknown and fork_source fenced; PID reuse permits same-Store settlement", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  f.insert();
  f.insert("fork-root");
  const binding = f.management.bind(scope, owner, threadId);
  const archive = prepare(f, store, { opId: "unknown-archive", binding });
  const fork = prepare(f, store, { opId: "unknown-fork", action: "fork_source", id: "fork-root" });
  dispatch(f, archive);
  dispatch(f, fork);
  // New connections can see the same Store while the original process may still produce a response.
  const next = f.connect({ pid: 7301 });
  assert.throws(() => f.management.prepareOperation({ ...fork, action: "archive", opId: "blocked", appServerConnId: next.getStatus().appServerConnId }), { code: "OP_STILL_BLOCKING" });
  for (const observation of [{ status: "present", generation: "generation:7300", executablePath: "/test/codex (deleted)" }, new Error("OS access denied")]) {
    f.processObservations.set(7300, observation);
    for (const { opId } of [archive, fork]) {
      assert.equal(f.open().reconcileOperation(opId, { actorKey: "actor", readThread: () => assert.fail("live process readback") }).stillBlocking, true);
      assert.equal(f.management.getOperation(opId).phase, "unknown");
    }
  }
  f.processObservations.set(7300, { status: "present", generation: "pid-reused" });
  assert.throws(() => f.management.reconcileOperation(fork.opId, { actorKey: "different" }), { statusCode: 403 });
  assert.equal(f.management.reconcileOperation(fork.opId, { cli: true, readThread: id => next.readThread(id, { source: "cache" }) }).stillBlocking, true);
  f.exec("UPDATE threads SET archived=1 WHERE id='same-thread'");
  const resolved = f.open().reconcileOperation(archive.opId, { actorKey: "actor", readThread: next.readThread });
  assert.equal(resolved.outcome, "settled_unproven");
  assert.equal(resolved.observedState.archived, true);
  assert.equal(f.management.getBinding(owner).status, "invalidated");
  assert.equal(f.management.reconcileOperation(fork.opId, { cli: true, readThread: next.readThread }).outcome, "settled_unproven");
  assert.equal(f.management.readSnapshot(next.getStatus()).pendingOps.length, 0);
});

test("downgrade reports every independent gate, including clean projections with an unknown op or local-only archive", t => {
  const f = fixture(t);
  const store = f.connect();
  const scope = store.getStatus();
  const codes = () => f.management.checkDowngradeSafety().blockers.map(({ code }) => code);
  const binding = f.management.bind(scope, owner, threadId);
  f.management.verifyOwner(scope, threadId, owner, { explicitlyConfirmed: true, requiresV2: true });
  f.management.saveLineage(scope, [{ threadId, rootThreadId: threadId, origin: "local_only" }]);
  const local = prepare(f, store, { opId: "local-archive" });
  f.management.settleLocalOnly(local.opId, store.readThread(threadId));
  const fork = prepare(f, store, { opId: "fork-block", action: "fork_source", id: "fork-root" });
  dispatch(f, fork);
  assert.deepEqual(codes(), ["UNSETTLED_UPSTREAM", "LOCAL_ONLY_ARCHIVES", "V2_ONLY_PROTECTIONS"]);
  f.hooks.fault = stage => { if (stage === "afterBindingCommit") throw new Error("crash"); };
  assert.throws(() => f.management.clearBoundIfMatch(scope, owner, threadId, binding.bindingGen, store.readThread(threadId)), /crash/);
  assert.deepEqual(codes(), ["DIRTY_PROJECTIONS", "UNSETTLED_UPSTREAM", "LOCAL_ONLY_ARCHIVES", "V2_ONLY_PROTECTIONS"]);

  f.hooks.fault = () => {};
  f.management.replayProjections();
  writeAtomic(threadOwnerFile(f.stateDir, threadId), { ownerConversationId: owner });
  f.management.verifyOwner(scope, threadId, owner, { explicitlyConfirmed: true });
  const targetStore = store.createDowngradeTarget({ env: f.env });
  f.management.settleLateResponse(fork.opId, fork.appServerConnId, { kind: "success" });
  f.management.markConnectionExited(scope.appServerConnId);
  assert.deepEqual(f.management.checkDowngradeSafety({ targetStore }).blockers.map(item => item.code), ["LOCAL_ONLY_ARCHIVES"]);
  f.insert();
  const next = f.connect({ pid: 7301 });
  assert.equal(next.readThread(threadId).rowStatus, "present");
  f.management.markConnectionExited(next.getStatus().appServerConnId);
  assert.deepEqual(f.management.checkDowngradeSafety({ targetStore }), { safe: true, blockers: [] });
});

test("five-tuple consistency retries once, then returns PANEL_RETRYABLE if any component still changes", async t => {
  const f = fixture(t);
  const store = f.connect();
  f.insert();
  const version = () => {
    const codex = store.readSnapshot([threadId]);
    const local = f.management.readSnapshot(codex);
    return { daemonInstanceId: "daemon", catalogRevision: 31, storeInstanceId: codex.storeInstanceId,
      codexMetaVersion: codex.codexMetaVersion, localMgmtVersion: local.localMgmtVersion };
  };
  let reads = 0;
  const snapshot = () => ({ version: version(), result: ++reads });
  const recovered = await readConsistentPanel(snapshot, snap => {
    if (snap.result === 1) f.exec("UPDATE threads SET title='concurrent rename'");
    return snap.result;
  }, version);
  assert.equal(recovered, 2);
  const last = version();
  for (const field of Object.keys(last)) {
    reads = 0;
    await assert.rejects(readConsistentPanel(snapshot, snap => snap.result, () => ({ ...last, [field]: "drift" })),
      { statusCode: 409, code: "PANEL_RETRYABLE" });
    assert.equal(reads, 2);
  }
  const before = version();
  f.management.bind(store.getStatus(), owner, threadId);
  assert.ok(version().localMgmtVersion > before.localMgmtVersion);
  assert.equal(version().codexMetaVersion, before.codexMetaVersion);
});

test("SQLite is required and a cross-process writer obeys the remaining deadline and releases on process exit", async t => {
  const f = fixture(t);
  const scope = f.connect().getStatus();
  assert.throws(() => createSessionManagement(f.stateDir, { DatabaseSync: null }), { statusCode: 503, code: "SESSION_SQLITE_UNAVAILABLE" });
  const script = `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE'); process.stdout.write('ready\\n'); process.stdin.resume();`;
  const child = spawn(process.execPath, ["-e", script, f.management.file], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = once(child, "exit");
  try {
    await once(child.stdout, "data");
    const before = performance.now();
    assert.throws(() => f.management.saveLineage(scope, [], { backfillComplete: true, deadlineMs: Date.now() + 100 }),
      error => [408, 503].includes(error.statusCode) && error.code === "SESSION_SQLITE_BUSY");
    assert.ok(performance.now() - before < 1000);
    const maxWait = performance.now();
    assert.throws(() => f.management.saveLineage(scope, [], { backfillComplete: true, deadlineMs: Date.now() + 5000 }),
      { statusCode: 503, code: "SESSION_SQLITE_BUSY" });
    assert.ok(performance.now() - maxWait < 2300);
  } finally {
    child.kill();
    await exited;
  }
  f.management.saveLineage(scope, [], { backfillComplete: true });
  assert.equal(f.management.readSnapshot(scope).backfillComplete, true);
});

test("real OS process generation is stable while the PID exists and rejects an exited child", async t => {
  const f = fixture(t);
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const exited = once(child, "exit");
  const real = createSessionManagement(f.stateDir, { secureDirectory: ensureDir, writeAtomic });
  try {
    await once(child, "spawn");
    const conn = real.registerConnection({ appServerConnId: "real-probe", appServerPid: child.pid, appServerExecPathDiag: "diagnostic" });
    assert.equal(probeProcessGeneration(child.pid).generation, conn.appServerProcessGen);
    assert.equal(real.confirmConnectionExited(conn.appServerConnId), false);
  } finally {
    child.kill();
    await exited;
  }
  assert.equal(real.confirmConnectionExited("real-probe"), true);
});

test("a pending app-server launch blocks downgrade until its process is registered or definitively stopped", t => {
  const f = fixture(t);
  const { management } = f;
  const appServerConnId = "launch-without-process-record";
  management.reserveConnectionLaunch(appServerConnId);
  assert.deepEqual(f.open().checkDowngradeSafety().blockers[0].upstreamLaunches, [appServerConnId]);
  f.processObservations.set(7300, { status: "present", generation: "recorded-process" });
  withDb(management.file, db => {
    db.exec("BEGIN IMMEDIATE");
    assert.throws(() => management.registerConnection({ appServerConnId, appServerPid: 7300 }, { deadlineMs: Date.now() + 100 }),
      { code: "SESSION_SQLITE_BUSY" });
    assert.deepEqual(f.open().checkDowngradeSafety().blockers[0].upstreamLaunches, [appServerConnId]);
    db.exec("ROLLBACK");
  });
  management.registerConnection({ appServerConnId, appServerPid: 7300 });
  const blocker = f.open().checkDowngradeSafety().blockers[0];
  assert.deepEqual(blocker.upstreamLaunches, []);
  assert.deepEqual(blocker.upstreamConnections, [appServerConnId]);
  management.markConnectionExited(appServerConnId);
  assert.deepEqual(f.open().checkDowngradeSafety(), { safe: true, blockers: [] });
});
