import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  createDraftStore,
  fetchConversationMeta,
  isFreshRootConversation,
  isLoopbackLsAddress,
  normalizeWorkspaceKey,
} from "../lib/draft-selection.mjs";
import { createPreferences } from "../lib/preferences.mjs";
import { secureDirectory } from "../lib/fs-security.mjs";
import { legacyBindingFile } from "../lib/session-management.mjs";
import { threadOwnerFile } from "../lib/thread-ownership.mjs";
import {
  createApiToolHandler,
  handleSidecarTool,
  resetSidecarStateForTest,
} from "../sidecars/codex_panel/main.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const origEnv = {
  CODEX_BRIDGE_STATE_DIR: process.env.CODEX_BRIDGE_STATE_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
  CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME,
  CODEX_STATE_DB: process.env.CODEX_STATE_DB,
  AGY_CONFIG_DIR: process.env.AGY_CONFIG_DIR,
  ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
  ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
};
const origFetch = globalThis.fetch;
const tempDirs = [];
const servers = [];
const children = [];

function makeTempEnv(prefix = "draft-preselect-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  const stateDir = path.join(dir, "state");
  const configDir = path.join(dir, "config");
  const codexHome = path.join(dir, "codex");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
  process.env.AGY_CONFIG_DIR = configDir;
  process.env.CODEX_HOME = codexHome;
  process.env.CODEX_SQLITE_HOME = codexHome;
  process.env.CODEX_STATE_DB = "";
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  resetSidecarStateForTest();
  return { dir, stateDir, configDir, codexHome, settingsFile: path.join(configDir, "codex-supervisor", "settings.json") };
}

async function startHttpServer(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, port, url: `http://127.0.0.1:${port}` };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (err) { reject(err); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function writeDaemon(stateDir, info) {
  fs.writeFileSync(path.join(stateDir, "daemon.json"), JSON.stringify({
    pid: process.pid,
    startedAt: new Date().toISOString(),
    instanceId: info.instanceId || "inst-1",
    token: info.token || "tok-1",
    port: info.port,
  }));
}

function writeCachedCatalog(stateDir, catalog) {
  fs.writeFileSync(path.join(stateDir, "model-catalog-cache.json"), JSON.stringify({
    schemaVersion: 2,
    serviceTiersKnown: true,
    catalogComplete: true,
    bridgeSupportsServiceTier: true,
    daemonInstanceId: "inst-1:1",
    ...catalog,
  }));
}

const sampleModels = [
  {
    id: "gpt-alpha",
    displayName: "GPT Alpha",
    isDefault: true,
    supportedReasoningEfforts: ["low", "medium", "high"],
    serviceTiersKnown: true,
    serviceTiers: [{ id: "priority", name: "Fast", description: "Faster responses" }],
    defaultServiceTier: "default",
  },
  {
    id: "gpt-beta",
    displayName: "GPT Beta",
    isDefault: false,
    supportedReasoningEfforts: ["low"],
    serviceTiersKnown: true,
    serviceTiers: [],
    defaultServiceTier: "default",
  },
];

const fullCatalogPayload = {
  models: sampleModels,
  configuredModel: "gpt-alpha",
  configuredEffort: "medium",
  configuredServiceTier: "default",
  serviceTiersKnown: true,
  catalogComplete: true,
};

const hostedRead = { enforced: true, readAuthorized: true, writeAuthorized: false, fixedOwner: "" };
const hostedWrite = { enforced: true, readAuthorized: true, writeAuthorized: true, fixedOwner: "" };
const fixedAuth = { enforced: true, readAuthorized: true, writeAuthorized: true, fixedOwner: "fixed-owner" };

afterEach(async () => {
  globalThis.fetch = origFetch;
  resetSidecarStateForTest();
  for (const child of children.splice(0)) {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit").catch(() => {});
    }
  }
  for (const server of servers.splice(0)) {
    await new Promise(resolve => server.close(resolve));
  }
  for (const [k, v] of Object.entries(origEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 1. normalizeWorkspaceKey
// ---------------------------------------------------------------------------

test("normalizeWorkspaceKey canonicalizes Windows, localhost, UNC, encoded traversal and multi-root URIs", () => {
  const winBase = normalizeWorkspaceKey(["file:///d:/repo/app"]);
  assert.equal(winBase, JSON.stringify(["file:///d:/repo/app"]));
  assert.equal(normalizeWorkspaceKey(["file:///D:/Repo/App/"]), winBase);
  assert.equal(normalizeWorkspaceKey(["file:///D%3A/repo/app"]), winBase);
  assert.equal(normalizeWorkspaceKey(["file://localhost/D:/Repo/app/"]), winBase);
  assert.equal(normalizeWorkspaceKey(["file://LOCALHOST/d%3a/repo/app"]), winBase);
  assert.equal(normalizeWorkspaceKey(["file:///D:%5Crepo%5Capp%5C"]), winBase);
  assert.equal(normalizeWorkspaceKey(["file:///D:/repo/other/%2e%2e/app"]), winBase);

  // Roots preserved cleanly & encoded traversal anchored inside drive / UNC share root (M2)
  assert.equal(normalizeWorkspaceKey(["file:///D:/"]), JSON.stringify(["file:///d:/"]));
  assert.equal(normalizeWorkspaceKey(["file:///d:/a/.."]), JSON.stringify(["file:///d:/"]));
  assert.equal(normalizeWorkspaceKey(["file:///"]), JSON.stringify(["file:///"]));
  assert.equal(normalizeWorkspaceKey(["file:///D:%5C..%5Cshared"]), JSON.stringify(["file:///d:/shared"]));
  assert.equal(normalizeWorkspaceKey(["file:///C:%5C..%5Cshared"]), JSON.stringify(["file:///c:/shared"]));
  assert.notEqual(normalizeWorkspaceKey(["file:///D:%5C..%5Cshared"]), normalizeWorkspaceKey(["file:///C:%5C..%5Cshared"]));
  assert.equal(normalizeWorkspaceKey(["file:///D:/a%5C..%5C..%5Cshared"]), JSON.stringify(["file:///d:/shared"]));
  assert.equal(normalizeWorkspaceKey(["file:///D:/repo%2f..%2f..%2fshared"]), JSON.stringify(["file:///d:/shared"]));
  assert.equal(normalizeWorkspaceKey(["file:///D:/repo/%2e%2e/%2e%2e/shared"]), JSON.stringify(["file:///d:/shared"]));

  // UNC single-slash separation & share-root anchoring
  const unc = normalizeWorkspaceKey(["file://server/share/dir"]);
  assert.equal(unc, JSON.stringify(["file://server/share/dir"]));
  assert.equal(normalizeWorkspaceKey(["file://SERVER//share/dir/"]), unc);
  assert.equal(normalizeWorkspaceKey(["file://server/share%5C..%5Cother"]), JSON.stringify(["file://server/share/other"]));
  assert.equal(normalizeWorkspaceKey(["file://server/share/%2e%2e/other"]), JSON.stringify(["file://server/share/other"]));
  assert.equal(normalizeWorkspaceKey(["file://server/.."]), "");
  assert.equal(normalizeWorkspaceKey(["file://server/%2e%2e/other"]), "");
  assert.equal(normalizeWorkspaceKey(["file://server/"]), "");

  // Multi-root unsorted dedup
  const multi = normalizeWorkspaceKey(["file:///D:/b", "file:///d:/a/", "file://localhost/D:/b/"]);
  assert.equal(multi, JSON.stringify(["file:///d:/a", "file:///d:/b"]));

  // Non-file workspace URI
  assert.equal(
    normalizeWorkspaceKey(["vscode-remote://SSH-Remote+Host/home/u/Repo/"]),
    JSON.stringify(["vscode-remote://ssh-remote+host/home/u/Repo"])
  );

  // Fail-closed invalid inputs
  assert.equal(normalizeWorkspaceKey([]), "");
  assert.equal(normalizeWorkspaceKey(null), "");
  assert.equal(normalizeWorkspaceKey("file:///d:/repo"), "");
  assert.equal(normalizeWorkspaceKey(Array.from({ length: 33 }, (_, i) => `file:///d:/r${i}`)), "");
  assert.equal(normalizeWorkspaceKey(["file:///d:/repo", "not a url"]), "");
  assert.equal(normalizeWorkspaceKey(["file:///d:/repo\u0000"]), "");
  assert.equal(normalizeWorkspaceKey(["file:///d:/repo%00"]), "");
  assert.equal(normalizeWorkspaceKey(["file:///d:/%E0%A4%A"]), "");
  assert.equal(normalizeWorkspaceKey(["file:///d:/repo?x=1"]), "");
  assert.equal(normalizeWorkspaceKey(["file:///d:/repo#h"]), "");
  assert.equal(normalizeWorkspaceKey(["file://user@server/share"]), "");
  assert.equal(normalizeWorkspaceKey(["file:///" + "a".repeat(2050)]), "");
  assert.equal(normalizeWorkspaceKey(["untitled:workspace"]), "");
});

// ---------------------------------------------------------------------------
// 2. isLoopbackLsAddress, fetchConversationMeta, isFreshRootConversation
// ---------------------------------------------------------------------------

test("isLoopbackLsAddress and fetchConversationMeta enforce strict loopback validation and fail closed", async () => {
  for (const good of ["127.0.0.1:49152", "localhost:8080", "LOCALHOST:1", "[::1]:65535"]) {
    assert.equal(isLoopbackLsAddress(good), true, good);
  }
  for (const bad of [
    "", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:08080",
    "http://127.0.0.1:8080", "127.0.0.1:8080/path", "127.0.0.1:8080?x=1",
    "127.0.0.1:8080#h", "user@127.0.0.1:8080", "example.com:8080",
    "192.168.1.10:8080", "0.0.0.0:8080", "[::2]:8080",
  ]) {
    assert.equal(isLoopbackLsAddress(bad), false, bad);
  }

  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls++; throw new Error("should not be called"); };
  assert.deepEqual(
    await fetchConversationMeta({ lsAddress: "example.com:8080", csrfToken: "tok", conversationId: "c1", fetchImpl: spyFetch }),
    { ok: false, reason: "ls_unavailable" }
  );
  assert.deepEqual(
    await fetchConversationMeta({ lsAddress: "127.0.0.1:9999", csrfToken: "", conversationId: "c1", fetchImpl: spyFetch }),
    { ok: false, reason: "ls_unavailable" }
  );
  assert.equal(fetchCalls, 0);

  // Real HTTP mock LS matching observed Antigravity v2.43.1 schema
  let mode = "ok";
  let seenHeaders;
  const ls = await startHttpServer(async (req, res) => {
    seenHeaders = req.headers;
    const body = await readJson(req);
    if (mode === "status500") return sendJson(res, 500, { error: "boom" });
    if (mode === "wrongId") return sendJson(res, 200, { id: "other", metadata: { createTime: new Date().toISOString() } });
    if (mode === "badTime") return sendJson(res, 200, { id: body.conversationId, metadata: { createTime: "not-a-date" } });
    if (mode === "redirect") {
      res.writeHead(302, { Location: "http://example.com/" });
      res.end();
      return;
    }
    return sendJson(res, 200, {
      id: body.conversationId,
      metadata: {
        createTime: "2026-12-25T12:00:00.000Z",
        rootConversationId: body.conversationId,
        parentConversationId: "",
        projectId: "proj-1",
      },
      annotations: {},
      state: {},
    });
  });

  const ok = await fetchConversationMeta({ lsAddress: `127.0.0.1:${ls.port}`, csrfToken: "csrf-xyz", conversationId: "conv-1" });
  assert.equal(ok.ok, true);
  assert.equal(ok.id, "conv-1");
  assert.equal(ok.createTimeMs, Date.parse("2026-12-25T12:00:00.000Z"));
  assert.equal(ok.rootConversationId, "conv-1");
  assert.equal(ok.parentConversationId, "");
  assert.equal(ok.projectId, "proj-1");
  assert.equal(seenHeaders["connect-protocol-version"], "1");
  assert.equal(seenHeaders["x-antigravity-csrf-token"], "csrf-xyz");

  mode = "status500";
  assert.deepEqual(await fetchConversationMeta({ lsAddress: `127.0.0.1:${ls.port}`, csrfToken: "csrf-xyz", conversationId: "conv-1" }), { ok: false, reason: "ls_unavailable" });
  mode = "redirect";
  assert.deepEqual(await fetchConversationMeta({ lsAddress: `127.0.0.1:${ls.port}`, csrfToken: "csrf-xyz", conversationId: "conv-1" }), { ok: false, reason: "ls_unavailable" });
  mode = "wrongId";
  assert.deepEqual(await fetchConversationMeta({ lsAddress: `127.0.0.1:${ls.port}`, csrfToken: "csrf-xyz", conversationId: "conv-1" }), { ok: false, reason: "ls_invalid" });
  mode = "badTime";
  assert.deepEqual(await fetchConversationMeta({ lsAddress: `127.0.0.1:${ls.port}`, csrfToken: "csrf-xyz", conversationId: "conv-1" }), { ok: false, reason: "ls_invalid" });

  // Timeout check
  const slowFetch = (_url, opts) => new Promise((_resolve, reject) => {
    opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
  });
  assert.deepEqual(
    await fetchConversationMeta({ lsAddress: "127.0.0.1:1234", csrfToken: "t", conversationId: "c", timeoutMs: 30, fetchImpl: slowFetch }),
    { ok: false, reason: "ls_unavailable" }
  );

  // isFreshRootConversation boundaries
  const draftAt = 1_000_000;
  const nowMs = draftAt + 5_000;
  assert.equal(isFreshRootConversation({ ok: true, id: "c1", createTimeMs: draftAt - 250, parentConversationId: "", rootConversationId: "c1" }, draftAt, nowMs, "c1"), true);
  assert.equal(isFreshRootConversation({ ok: true, id: "c1", createTimeMs: draftAt - 251, parentConversationId: "", rootConversationId: "c1" }, draftAt, nowMs, "c1"), false);
  assert.equal(isFreshRootConversation({ ok: true, id: "c1", createTimeMs: nowMs + 251, parentConversationId: "", rootConversationId: "c1" }, draftAt, nowMs, "c1"), false);
  assert.equal(isFreshRootConversation({ ok: true, id: "c1", createTimeMs: draftAt, parentConversationId: "", rootConversationId: "c1" }, draftAt, draftAt + 60_001, "c1"), false);
  assert.equal(isFreshRootConversation({ ok: true, id: "c1", createTimeMs: draftAt, parentConversationId: "parent-0", rootConversationId: "c1" }, draftAt, nowMs, "c1"), false);
  assert.equal(isFreshRootConversation({ ok: true, id: "c1", createTimeMs: draftAt, parentConversationId: "", rootConversationId: "other-root" }, draftAt, nowMs, "c1"), false);
  assert.equal(isFreshRootConversation({ ok: true, createTimeMs: draftAt, parentConversationId: "", rootConversationId: "other-root" }, draftAt, nowMs), false);
});

// ---------------------------------------------------------------------------
// 3. createDraftStore
// ---------------------------------------------------------------------------

test("createDraftStore handles TTL, LRU, claiming timeout deletion without rollback, and concurrency", () => {
  let clock = 10_000;
  const store = createDraftStore({ ttlMs: 1000, claimTimeoutMs: 200, maxBuckets: 2, now: () => clock });
  assert.equal(store.hasPending(), false);

  const saved = store.set("k1", { model: "gpt-alpha", effort: "" });
  assert.equal(saved.active, true);
  assert.deepEqual(saved.selection, { model: "gpt-alpha" });
  assert.equal(store.hasPending(), true);

  // Claiming blocks concurrent claims and set()
  const c1 = store.tryClaim("k1", "o1");
  assert.equal(c1.ok, true);
  assert.equal(store.hasPending(), false);
  assert.deepEqual(store.tryClaim("k1", "o1"), { ok: false, reason: "in_progress" });
  assert.deepEqual(store.tryClaim("k1", "o2"), { ok: false, reason: "busy" });
  assert.throws(() => store.set("k1", { model: "gpt-beta" }), { statusCode: 409, code: "PANEL_RETRYABLE" });

  // Release rolls back to pending
  assert.equal(store.finishClaim("k1", "o1", c1.entry.revision, "release"), true);
  assert.equal(store.hasPending(), true);
  assert.deepEqual(store.get("k1").selection, { model: "gpt-alpha" });

  // Claiming timeout MUST DELETE directly instead of rolling back to pending (even WITHOUT prior prune()!)
  const c2 = store.tryClaim("k1", "o1");
  assert.equal(c2.ok, true);
  clock += 201; // > claimTimeoutMs (200), still well inside ttlMs (1000)
  // Call finishClaim("release") directly with NO intervening hasPending()/get()/tryClaim()!
  assert.equal(store.finishClaim("k1", "o1", c2.entry.revision, "release"), false);
  assert.equal(store.hasPending(), false);
  assert.equal(store.get("k1"), null);
  assert.deepEqual(store.tryClaim("k1", "o2"), { ok: false, reason: "no_draft" });

  // expectedRevision mismatch throws PANEL_RETRYABLE with revisionConflict=true
  const revSaved = store.set("k-rev", { model: "gpt-alpha" });
  assert.throws(
    () => store.set("k-rev", { model: "gpt-beta" }, { expectedRevision: revSaved.revision + 99 }),
    err => err.statusCode === 409 && err.code === "PANEL_RETRYABLE" && err.revisionConflict === true
  );
  assert.deepEqual(store.get("k-rev").selection, { model: "gpt-alpha" });

  // Release after TTL deletes instead of resurrecting
  store.set("k-ttl-claim", { model: "gpt-alpha" });
  const cTtl = store.tryClaim("k-ttl-claim", "o1");
  clock += 1001; // > ttlMs, claim itself timed out -> deleted
  assert.equal(store.finishClaim("k-ttl-claim", "o1", cTtl.entry.revision, "release"), false);
  assert.equal(store.get("k-ttl-claim"), null);

  // TTL expiry
  store.set("k-exp", { model: "gpt-alpha" });
  clock += 1001;
  assert.equal(store.get("k-exp"), null);

  // Clearing to {} deletes bucket
  store.set("k-clear", { model: "gpt-alpha" });
  assert.deepEqual(store.set("k-clear", { model: "", effort: "" }), { selection: {}, active: false, expiresAt: null, revision: null });
  assert.equal(store.get("k-clear"), null);

  // LRU eviction drops oldest pending bucket
  store.set("a", { model: "m1" });
  clock += 10;
  store.set("b", { model: "m2" });
  clock += 10;
  store.set("c", { model: "m3" });
  assert.equal(store.get("a"), null);
  assert.deepEqual(store.get("b").selection, { model: "m2" });
  assert.deepEqual(store.get("c").selection, { model: "m3" });

  // Consume deletes bucket
  const cB = store.tryClaim("b", "owner-b");
  assert.equal(store.finishClaim("b", "owner-b", cB.entry.revision, "consume"), true);
  assert.equal(store.get("b"), null);
});

// ---------------------------------------------------------------------------
// 4. Real Bridge /global/models and /global/settings routes
// ---------------------------------------------------------------------------

test("real bridge-daemon advertises globalPreferences and enforces Bearer auth and validation on /global/* routes", async () => {
  const { stateDir, configDir, codexHome } = makeTempEnv("draft-bridge-");
  const child = spawn(process.execPath, [path.join(root, "skills/codex-supervisor/scripts/bridge-daemon.mjs")], {
    env: {
      ...process.env,
      CODEX_BIN: process.execPath,
      CODEX_BRIDGE_STATE_DIR: stateDir,
      AGY_CONFIG_DIR: configDir,
      CODEX_HOME: codexHome,
      CODEX_SQLITE_HOME: codexHome,
      CODEX_STATE_DB: "",
    },
    cwd: path.join(root, "tests/fixtures"),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  children.push(child);
  await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(([code]) => { throw new Error(`bridge exited early (${code})`); }),
  ]);

  const daemon = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json"), "utf8"));
  const base = `http://127.0.0.1:${daemon.port}`;
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.capabilities.globalPreferences, true);

  // Auth rejection
  assert.equal((await fetch(`${base}/global/models`, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(`${base}/global/settings`, { method: "POST", headers: { Authorization: "Panel fake" }, body: "{}" })).status, 401);

  const authHeaders = { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" };

  // Extra fields rejected
  assert.equal((await fetch(`${base}/global/models`, { method: "POST", headers: authHeaders, body: JSON.stringify({ extra: true }) })).status, 400);
  assert.equal((await fetch(`${base}/global/settings`, { method: "POST", headers: authHeaders, body: JSON.stringify({ extra: true }) })).status, 400);
  assert.equal((await fetch(`${base}/global/settings`, { method: "POST", headers: authHeaders, body: JSON.stringify({ patch: null }) })).status, 400);

  // Fetch models & read/write settings
  const modelsRes = await fetch(`${base}/global/models`, { method: "POST", headers: authHeaders, body: "{}" });
  assert.equal(modelsRes.status, 200);
  const catalog = await modelsRes.json();
  assert.ok(Array.isArray(catalog.models) && catalog.models.length > 0);
  assert.equal(typeof catalog.serviceTiersKnown, "boolean");
  assert.equal(catalog.daemonInstanceId, daemon.instanceId);

  const readRes = await fetch(`${base}/global/settings`, { method: "POST", headers: authHeaders, body: "{}" });
  assert.equal(readRes.status, 200);
  const initial = await readRes.json();
  assert.equal(initial.openDesktop, false);

  const targetModel = catalog.models[0];
  const saveRes = await fetch(`${base}/global/settings`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ patch: { model: targetModel.id, openDesktop: true, ignoredUpdateVersion: "1.9.9" } }),
  });
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.equal(saved.model, targetModel.id);
  assert.equal(saved.openDesktop, true);
  assert.equal(saved.ignoredUpdateVersion, "1.9.9");

  const badEffortRes = await fetch(`${base}/global/settings`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ patch: { effort: "nonexistent-effort" } }),
  });
  assert.equal(badEffortRes.status, 400);
});

// ---------------------------------------------------------------------------
// 5. Legacy Bridge compatibility + Auth matrix
// ---------------------------------------------------------------------------

test("legacy Bridge missing globalPreferences never poisons onlineRetryAt and rejects draft writes with 409", async () => {
  const { stateDir, settingsFile } = makeTempEnv("draft-legacy-");
  writeCachedCatalog(stateDir, fullCatalogPayload);
  let supportsServiceTier = false;
  const legacy = await startHttpServer(async (req, res) => {
    if (req.url === "/health") {
      return sendJson(res, 200, {
        ok: true,
        instanceId: "legacy-1",
        capabilities: { hookPoll: true, inbox: true, stallWatchdog: true, serviceTier: supportsServiceTier },
      });
    }
    return sendJson(res, 404, { error: "unexpected route " + req.url });
  });
  writeDaemon(stateDir, { instanceId: "legacy-1", port: legacy.port, token: "legacy-tok" });

  // Repeated model_catalog calls must NOT set onlineRetryAt (no 503 cooldown!)
  const c1 = await handleSidecarTool({ name: "model_catalog", args: {}, conversationId: "", httpAuth: hostedRead });
  const c2 = await handleSidecarTool({ name: "model_catalog", args: {}, conversationId: "", httpAuth: hostedRead });
  assert.equal(c1.legacyBridge, true);
  assert.equal(c1.fromCache, true);
  assert.equal(c1.bridgeSupportsServiceTier, false);
  assert.equal(c2.legacyBridge, true);

  // save_settings (including openDesktop and ignoredUpdateVersion) MUST fail 409 without writing settings.json
  for (const patch of [{ model: "gpt-alpha" }, { openDesktop: true }, { ignoredUpdateVersion: "2.0.0" }]) {
    await assert.rejects(
      () => handleSidecarTool({ name: "save_settings", args: { patch }, conversationId: "", httpAuth: hostedWrite }),
      { statusCode: 409 }
    );
  }
  assert.equal(fs.existsSync(settingsFile), false);

  // save_draft with non-default serviceTier fails 409 when legacy Bridge lacks serviceTier capability
  await assert.rejects(
    () => handleSidecarTool({
      name: "save_draft",
      args: { workspaceUris: ["file:///d:/repo"], patch: { serviceTier: "fast" } },
      conversationId: "",
      httpAuth: hostedWrite,
    }),
    { statusCode: 409 }
  );
  // Setting "default" or clearing "" still succeeds
  const cleared = await handleSidecarTool({
    name: "save_draft",
    args: { workspaceUris: ["file:///d:/repo"], patch: { serviceTier: "default" } },
    conversationId: "",
    httpAuth: hostedWrite,
  });
  assert.equal(cleared.selection.serviceTier, "default");

  supportsServiceTier = true;
  const c3 = await handleSidecarTool({ name: "model_catalog", args: {}, conversationId: "", httpAuth: hostedRead });
  assert.equal(c3.bridgeSupportsServiceTier, true);
});

test("Sidecar draft auth matrix enforces strict separation across bare, read-only, hosted, fixed-owner, and formal conversations", async () => {
  const { stateDir } = makeTempEnv("draft-auth-");
  writeCachedCatalog(stateDir, fullCatalogPayload);
  const ws = ["file:///d:/repo-auth"];

  // connect_panel({}) strictly returns { ticket: null, threadId: null }
  assert.deepEqual(await handleSidecarTool({ name: "connect_panel", args: {}, conversationId: "", httpAuth: hostedWrite }), {
    ticket: null,
    threadId: null,
  });

  // Bare call without httpAuth stays 403
  for (const name of ["read_draft", "read_settings", "model_catalog", "check_updates"]) {
    await assert.rejects(() => handleSidecarTool({ name, args: {}, conversationId: "" }), { statusCode: 403 });
  }
  await assert.rejects(() => handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "" }), { statusCode: 403 });
  await assert.rejects(() => handleSidecarTool({ name: "save_settings", args: { patch: { openDesktop: true } }, conversationId: "" }), { statusCode: 403 });

  // Read-only hosted allows reads, rejects writes
  assert.equal((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: ws }, conversationId: "", httpAuth: hostedRead })).supported, true);
  assert.equal((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: [] }, conversationId: "", httpAuth: hostedRead })).supported, false);
  await assert.rejects(() => handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedRead }), { statusCode: 403 });
  await assert.rejects(() => handleSidecarTool({ name: "save_settings", args: { patch: { openDesktop: true } }, conversationId: "", httpAuth: hostedRead }), { statusCode: 403 });

  // Hosted write still rejects non-draft tools without owner
  for (const [name, args] of [
    ["read_panel", {}],
    ["read_usage", {}],
    ["save_session", { threadId: null, patch: { model: "gpt-alpha" } }],
    ["apply_draft", { workspaceUris: ws }],
  ]) {
    await assert.rejects(() => handleSidecarTool({ name, args, conversationId: "", httpAuth: hostedWrite }), { statusCode: 403 });
  }

  // Fixed trustedConversationId rejects all 3 draft tools
  await assert.rejects(() => handleSidecarTool({ name: "read_draft", args: { workspaceUris: ws }, conversationId: "fixed-owner", httpAuth: fixedAuth }), { statusCode: 403 });
  await assert.rejects(() => handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "fixed-owner", httpAuth: fixedAuth }), { statusCode: 403 });
  await assert.rejects(() => handleSidecarTool({ name: "apply_draft", args: { workspaceUris: ws }, conversationId: "fixed-owner", httpAuth: fixedAuth }), { statusCode: 403 });

  // Non-empty owner rejects read_draft / save_draft with 400
  await assert.rejects(() => handleSidecarTool({ name: "read_draft", args: { workspaceUris: ws }, conversationId: "conv-live", httpAuth: hostedWrite }), { statusCode: 400 });
  await assert.rejects(() => handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "conv-live", httpAuth: hostedWrite }), { statusCode: 400 });

  // Invalid workspace & invalid patch rejected with 400
  await assert.rejects(() => handleSidecarTool({ name: "save_draft", args: { workspaceUris: [], patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite }), { statusCode: 400 });
  await assert.rejects(() => handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { openDesktop: true } }, conversationId: "", httpAuth: hostedWrite }), { statusCode: 400 });

  // Empty catalog rejects non-empty draft selection with 503, still allows clearing
  fs.rmSync(path.join(stateDir, "model-catalog-cache.json"), { force: true });
  await assert.rejects(() => handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite }), { statusCode: 503 });
  const cleared = await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "", effort: "", serviceTier: "" } }, conversationId: "", httpAuth: hostedWrite });
  assert.equal(cleared.active, false);

  // hasPendingDraft omitted when empty, true when pending
  writeCachedCatalog(stateDir, fullCatalogPayload);
  const cEmpty = await handleSidecarTool({ name: "connect_panel", args: {}, conversationId: "conv-a", httpAuth: hostedWrite });
  assert.equal(Object.hasOwn(cEmpty, "hasPendingDraft"), false);
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  const cPending = await handleSidecarTool({ name: "connect_panel", args: {}, conversationId: "conv-a", httpAuth: hostedWrite });
  assert.equal(cPending.hasPendingDraft, true);
  // Fixed owner never leaks hasPendingDraft
  const cFixed = await handleSidecarTool({ name: "connect_panel", args: {}, conversationId: "fixed-owner", httpAuth: fixedAuth });
  assert.equal(Object.hasOwn(cFixed, "hasPendingDraft"), false);
});

// ---------------------------------------------------------------------------
// 6. Five-gate end-to-end + Fault injection + Offline withSessionLock
// ---------------------------------------------------------------------------

test("apply_draft enforces all five gates, offline lock checks, and fault-injection state transitions", async () => {
  const { stateDir } = makeTempEnv("draft-gates-");
  const wsA = ["file:///d:/workspace-a"];
  const wsB = ["file:///d:/workspace-b"];
  const prefs = createPreferences(stateDir, secureDirectory, (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); }, () => {});

  const bridgeState = {
    globalSettings: { model: "", effort: "", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" },
    savedSessions: new Map(), // owner -> selection
    scopeByOwner: new Map(),
    sessionSettingsOverride: null,
    models: sampleModels,
  };

  const bridge = await startHttpServer(async (req, res) => {
    const body = req.method === "POST" ? await readJson(req) : {};
    if (req.url === "/health") {
      return sendJson(res, 200, {
        ok: true,
        instanceId: "mock-b1",
        capabilities: { hookPoll: true, inbox: true, stallWatchdog: true, serviceTier: true, globalPreferences: true },
      });
    }
    if (req.url === "/global/models") {
      return sendJson(res, 200, { ...fullCatalogPayload, models: bridgeState.models, daemonInstanceId: "mock-b1" });
    }
    if (req.url === "/global/settings") {
      if (body.patch) bridgeState.globalSettings = { ...bridgeState.globalSettings, ...body.patch };
      return sendJson(res, 200, bridgeState.globalSettings);
    }
    if (req.url === "/panel/grant") {
      return sendJson(res, 200, { ticket: `grant:${body.ownerConversationId}` });
    }
    const panelOwner = String(req.headers.authorization || "").replace(/^Panel grant:/, "");
    if (req.url === "/panel/scope") {
      const override = bridgeState.scopeByOwner.get(panelOwner) || {};
      return sendJson(res, 200, {
        threadId: null,
        threadIds: [],
        currentThreadId: null,
        bindingGen: 0,
        daemonInstanceId: "mock-b1",
        ...override,
      });
    }
    if (req.url === "/panel/session-settings") {
      if (bridgeState.sessionSettingsOverride) {
        return await bridgeState.sessionSettingsOverride(req, res, panelOwner, body);
      }
      bridgeState.savedSessions.set(panelOwner, body.patch);
      return sendJson(res, 200, { selection: body.patch });
    }
    return sendJson(res, 404, { error: "unknown " + req.url });
  });
  writeDaemon(stateDir, { instanceId: "mock-b1", port: bridge.port, token: "mock-tok" });

  const convMeta = new Map();
  let lsDelayHook = null;
  const ls = await startHttpServer(async (req, res) => {
    const body = await readJson(req);
    if (lsDelayHook) await lsDelayHook(body.conversationId);
    const meta = convMeta.get(body.conversationId);
    if (!meta) return sendJson(res, 404, { error: "missing" });
    return sendJson(res, 200, { id: body.conversationId, metadata: meta, annotations: {}, state: {} });
  });
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${ls.port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = "csrf-1";

  // Gate 1 & 2: Save draft on workspace A, verify workspace B isolation & no-workspace read_draft
  await handleSidecarTool({
    name: "save_draft",
    args: { workspaceUris: wsA, patch: { model: "gpt-alpha", effort: "high", serviceTier: "fast" } },
    conversationId: "",
    httpAuth: hostedWrite,
  });
  const noWsRead = await handleSidecarTool({ name: "read_draft", args: { workspaceUris: [] }, conversationId: "", httpAuth: hostedRead });
  assert.equal(noWsRead.supported, false);
  assert.equal(noWsRead.daemonOnline, true);
  assert.ok(noWsRead.daemonInstanceId);

  const wsBApply = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsB }, conversationId: "conv-b", httpAuth: hostedWrite });
  assert.equal(wsBApply.status, "noop");

  // Old conversation (createTime < updatedAt - 250ms) skipped, draft slot preserved
  convMeta.set("conv-old", { createTime: new Date(Date.now() - 10_000).toISOString(), rootConversationId: "conv-old", parentConversationId: "" });
  const oldApply = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-old", httpAuth: hostedWrite });
  assert.equal(oldApply.status, "skipped");
  assert.equal(oldApply.reason, "stale_or_existing_conversation");
  assert.deepEqual((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: wsA }, conversationId: "", httpAuth: hostedRead })).selection, {
    model: "gpt-alpha", effort: "high", serviceTier: "priority",
  });

  // Fork and subagent skipped, draft slot preserved
  const nowIso = new Date().toISOString();
  convMeta.set("conv-fork", { createTime: nowIso, rootConversationId: "other-root", parentConversationId: "" });
  convMeta.set("conv-sub", { createTime: nowIso, rootConversationId: "conv-sub", parentConversationId: "parent-1" });
  assert.equal((await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-fork", httpAuth: hostedWrite })).reason, "not_root_conversation");
  assert.equal((await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-sub", httpAuth: hostedWrite })).reason, "not_root_conversation");

  // Fresh conversation succeeds & consumes slot
  convMeta.set("conv-fresh", { createTime: new Date().toISOString(), rootConversationId: "conv-fresh", parentConversationId: "" });
  const applied = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-fresh", httpAuth: hostedWrite });
  assert.equal(applied.status, "applied");
  assert.deepEqual(bridgeState.savedSessions.get("conv-fresh"), { model: "gpt-alpha", effort: "high", serviceTier: "priority" });
  assert.deepEqual((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: wsA }, conversationId: "", httpAuth: hostedRead })).selection, {});

  // Gate 3: historical empty {} session-settings file blocks apply_draft online
  prefs.saveSelection("conv-prior-file", null, {});
  assert.equal(prefs.hasSelectionFile("conv-prior-file", null), true);
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  convMeta.set("conv-prior-file", { createTime: new Date().toISOString(), rootConversationId: "conv-prior-file", parentConversationId: "" });
  const skipPrior = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-prior-file", httpAuth: hostedWrite });
  assert.equal(skipPrior.status, "skipped");
  assert.equal(skipPrior.reason, "already_configured");

  // Gate 5: already bound (currentThreadId !== null) & race 403 return already_bound and consume slot
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  bridgeState.scopeByOwner.set("conv-bound", { currentThreadId: "th-1", bindingGen: 1 });
  convMeta.set("conv-bound", { createTime: new Date().toISOString(), rootConversationId: "conv-bound", parentConversationId: "" });
  const alreadyBound = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-bound", httpAuth: hostedWrite });
  assert.equal(alreadyBound.status, "already_bound");
  assert.deepEqual((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: wsA }, conversationId: "", httpAuth: hostedRead })).selection, {});

  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  bridgeState.sessionSettingsOverride = (_req, res) => sendJson(res, 403, { error: "当前会话已切换，请刷新后重试。" });
  convMeta.set("conv-race", { createTime: new Date().toISOString(), rootConversationId: "conv-race", parentConversationId: "" });
  const raced = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-race", httpAuth: hostedWrite });
  assert.equal(raced.status, "already_bound");
  assert.equal(bridgeState.savedSessions.has("conv-race"), false);

  // Fault injection: 503 releases back to pending so retry succeeds
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  bridgeState.sessionSettingsOverride = (_req, res) => sendJson(res, 503, { error: "busy", code: "PANEL_RETRYABLE" });
  convMeta.set("conv-retry", { createTime: new Date().toISOString(), rootConversationId: "conv-retry", parentConversationId: "" });
  const retryRes = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-retry", httpAuth: hostedWrite });
  assert.equal(retryRes.status, "retryable");
  assert.deepEqual((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: wsA }, conversationId: "", httpAuth: hostedRead })).selection, { model: "gpt-alpha" });
  bridgeState.sessionSettingsOverride = null;
  const retryOk = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-retry", httpAuth: hostedWrite });
  assert.equal(retryOk.status, "applied");

  // Fault injection: 400 invalid model (e.g., global model changed making staged effort/tier incompatible) consumes slot -> rejected
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { effort: "high", serviceTier: "fast" } }, conversationId: "", httpAuth: hostedWrite });
  bridgeState.sessionSettingsOverride = (_req, res) => sendJson(res, 400, { error: "模型不支持该思考强度。" });
  convMeta.set("conv-bad", { createTime: new Date().toISOString(), rootConversationId: "conv-bad", parentConversationId: "" });
  const rejected = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-bad", httpAuth: hostedWrite });
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.message, /已失效/);
  assert.deepEqual((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: wsA }, conversationId: "", httpAuth: hostedRead })).selection, {});

  // Fault injection: 500/unknown consumes slot -> unknown
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  bridgeState.sessionSettingsOverride = (_req, res) => sendJson(res, 502, { error: "bad gateway" });
  convMeta.set("conv-unk", { createTime: new Date().toISOString(), rootConversationId: "conv-unk", parentConversationId: "" });
  const unknown = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-unk", httpAuth: hostedWrite });
  assert.equal(unknown.status, "unknown");
  assert.deepEqual((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: wsA }, conversationId: "", httpAuth: hostedRead })).selection, {});

  // Concurrency: double apply_draft on same workspace lets only one commit
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  let enteredFirst;
  let releaseFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  bridgeState.sessionSettingsOverride = async (_req, res, owner, body) => {
    enteredFirst();
    await firstGate;
    bridgeState.savedSessions.set(owner, body.patch);
    return sendJson(res, 200, { selection: body.patch });
  };
  const concurrentIso = new Date().toISOString();
  convMeta.set("conv-c1", { createTime: concurrentIso, rootConversationId: "conv-c1", parentConversationId: "" });
  convMeta.set("conv-c2", { createTime: concurrentIso, rootConversationId: "conv-c2", parentConversationId: "" });
  const p1 = handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-c1", httpAuth: hostedWrite });
  await firstEntered;
  const p2 = handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-c2", httpAuth: hostedWrite });
  const r2 = await p2;
  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.status, "applied");
  assert.ok(["busy", "noop"].includes(r2.status), `unexpected status: ${r2.status}`);
  bridgeState.sessionSettingsOverride = null;

  // Draft updated while GetConversation is in flight -> skipped without applying
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  const preIso = new Date().toISOString();
  convMeta.set("conv-late-update", { createTime: preIso, rootConversationId: "conv-late-update", parentConversationId: "" });
  lsDelayHook = async () => {
    lsDelayHook = null;
    await new Promise(resolve => setTimeout(resolve, 300));
    await handleSidecarTool({ name: "save_draft", args: { workspaceUris: wsA, patch: { model: "gpt-beta" } }, conversationId: "", httpAuth: hostedWrite });
  };
  const lateSkip = await handleSidecarTool({ name: "apply_draft", args: { workspaceUris: wsA }, conversationId: "conv-late-update", httpAuth: hostedWrite });
  assert.equal(lateSkip.status, "skipped");
  assert.equal(lateSkip.reason, "stale_or_existing_conversation");
  assert.deepEqual((await handleSidecarTool({ name: "read_draft", args: { workspaceUris: wsA }, conversationId: "", httpAuth: hostedRead })).selection, { model: "gpt-beta" });
});

test("offline apply_draft checks legacyBindingFile and empty session-settings inside withSessionLock", async () => {
  const { stateDir } = makeTempEnv("draft-offline-");
  writeCachedCatalog(stateDir, fullCatalogPayload);
  const ws = ["file:///d:/offline-ws"];
  const prefs = createPreferences(stateDir, secureDirectory, (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); }, () => {});

  // Legacy binding file blocks offline apply_draft
  const legacyFile = legacyBindingFile(stateDir, "conv-legacy");
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, JSON.stringify("thread-old"));

  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  const mockFetchMeta = async ({ conversationId }) => ({
    ok: true, id: conversationId, createTimeMs: Date.now(), parentConversationId: "", rootConversationId: conversationId, projectId: "",
  });
  const skipped = await handleSidecarTool({
    name: "apply_draft",
    args: { workspaceUris: ws },
    conversationId: "conv-legacy",
    httpAuth: hostedWrite,
    draftDeps: { fetchConversationMeta: mockFetchMeta },
  });
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.reason, "already_configured");

  // Clean offline owner succeeds and writes selection file
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha", effort: "high" } }, conversationId: "", httpAuth: hostedWrite });
  const applied = await handleSidecarTool({
    name: "apply_draft",
    args: { workspaceUris: ws },
    conversationId: "conv-offline-clean",
    httpAuth: hostedWrite,
    draftDeps: { fetchConversationMeta: mockFetchMeta },
  });
  assert.equal(applied.status, "applied");
  assert.deepEqual(prefs.selection("conv-offline-clean", null), { model: "gpt-alpha", effort: "high" });
});

test("createApiToolHandler preserves shared sessionTools contract without owner (Option A)", async () => {
  const { stateDir } = makeTempEnv("draft-shared-");
  const mockBridge = await startHttpServer(async (req, res) => {
    const body = req.method === "POST" ? await readJson(req) : {};
    if (req.url === "/health") return sendJson(res, 200, { ok: true, capabilities: { sessionManagement: true, globalPreferences: true } });
    if (req.url === "/manage/shared") return sendJson(res, 200, { outcome: "synced", opId: body.opId });
    return sendJson(res, 404, { error: "not found" });
  });
  writeDaemon(stateDir, { instanceId: "shared-1", port: mockBridge.port, token: "shared-tok" });
  const handler = createApiToolHandler({ enforceHttpAuthorization: true });
  const res = await handler({ name: "archive_session", args: { threadId: "th-1", opId: "op-1" } }, { writeAuthorized: true, readAuthorized: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.result.outcome, "synced");
});

// ---------------------------------------------------------------------------
// 7. Frontend view.js + controls.js VM integration tests
// ---------------------------------------------------------------------------

function makeDomElement(id = "") {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    open: false,
    value: "",
    textContent: "",
    title: "",
    dataset: {},
    style: {},
    children: [],
    options: [],
    classList: {
      add(...xs) { xs.forEach(x => classes.add(x)); },
      remove(...xs) { xs.forEach(x => classes.delete(x)); },
      toggle(x, force) { const on = force === undefined ? !classes.has(x) : Boolean(force); if (on) classes.add(x); else classes.delete(x); },
      contains(x) { return classes.has(x); },
    },
    replaceChildren(...nodes) {
      el.children = nodes;
      el.options = nodes;
    },
    add(node) {
      el.children.push(node);
      el.options = el.children;
    },
    append(...nodes) { el.children.push(...nodes); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    emit(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn({ target: el, currentTarget: el, preventDefault() {}, ...event });
    },
    showModal() { el.open = true; },
    close() { el.open = false; el.emit("close"); },
    focus() {},
    closest() { return null; },
    contains() { return false; },
    offsetWidth: 1,
  };
  return el;
}

function createFrontendHarness({ getWorkspaceUris, onWorkspaceChange, initialHidden = false, call }) {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, makeDomElement(id));
    return elements.get(id);
  };
  get("session-hint").textContent = "修改后将在下一轮生效，全局默认在右上角设置。";
  get("unbound").textContent = "尚未关联 Codex 会话";
  get("version").textContent = "v1.5.2";

  const docListeners = new Map();
  const document = {
    hidden: initialHidden,
    activeElement: null,
    getElementById: get,
    createElement: tag => makeDomElement(tag),
    createDocumentFragment: () => ({ children: [], append(...xs) { this.children.push(...xs); } }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    emit(type) { for (const fn of docListeners.get(type) || []) fn(); },
  };
  let workspaceListener = null;
  const hostBridge = {
    getWorkspaceUris: getWorkspaceUris || (async () => ({ ok: true, uris: ["file:///d:/ws-1"] })),
    onWorkspaceChange: onWorkspaceChange || (fn => { workspaceListener = fn; return () => { workspaceListener = null; }; }),
  };
  let pollFn = null;
  const context = vm.createContext({
    document,
    window: { addEventListener() {} },
    Option: function (text, value) { return { text, value, title: "" }; },
    AbortController,
    URLSearchParams,
    crypto: { randomUUID: () => "uuid-1" },
    setTimeout(fn) { pollFn = fn; return 1; },
    clearTimeout() {},
    requestAnimationFrame(fn) { fn(); },
    chatRenderer: () => Object.assign(() => {}, { refreshLayout() {}, closeTransientDrawer() {}, openSessions() {} }),
  });
  for (const file of ["sidecars/codex_panel/service-tier-ui.js", "sidecars/codex_panel/controls.js", "sidecars/codex_panel/view.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  }
  const panel = context.startPanel(call, () => null, async () => false, hostBridge);
  return {
    panel,
    document,
    get,
    tick: () => new Promise(setImmediate),
    runPoll: () => pollFn?.(),
    emitWorkspaceChange: uris => workspaceListener?.(uris),
  };
}

test("frontend draft mode enables prefs without usage, prevents checkUpdates/ignore deadlock, guards stale save_draft, and switches workspaces cleanly", async () => {
  const calls = [];
  const draftByWs = new Map();
  let defaults = { model: "", effort: "", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" };
  let pendingSaveResolve = null;
  let hasOwner = false;

  const harness = createFrontendHarness({
    getWorkspaceUris: async () => ({ ok: true, uris: ["file:///d:/ws-1"] }),
    call: async (name, args) => {
      calls.push({ name, args });
      if (name === "connect_panel") return hasOwner ? { ticket: "sidecar:c1", threadId: "th-1" } : { ticket: null, threadId: null };
      if (name === "read_settings") return { ...defaults };
      if (name === "read_draft") {
        const key = normalizeWorkspaceKey(args.workspaceUris);
        return key
          ? { supported: true, selection: draftByWs.get(key) || {}, expiresAt: Date.now() + 60_000, daemonOnline: true, daemonInstanceId: "inst-1:1" }
          : { supported: false, selection: {}, expiresAt: null, daemonOnline: true, daemonInstanceId: "inst-1:1" };
      }
      if (name === "model_catalog") return { ...fullCatalogPayload, daemonInstanceId: "inst-1:1", bridgeSupportsServiceTier: true, fromCache: false };
      if (name === "save_settings") {
        defaults = { ...defaults, ...args.patch };
        return { ...defaults };
      }
      if (name === "save_draft") {
        if (pendingSaveResolve) return await new Promise(resolve => { pendingSaveResolve = resolve; });
        const key = normalizeWorkspaceKey(args.workspaceUris);
        const next = { ...(draftByWs.get(key) || {}), ...args.patch };
        for (const [k, v] of Object.entries(next)) if (!v) delete next[k];
        draftByWs.set(key, next);
        return { selection: { ...next }, active: Object.keys(next).length > 0, expiresAt: Date.now() + 60_000, revision: 1 };
      }
      if (name === "check_updates") {
        return { release: { version: "2.0.0", notesUrl: "https://example.com/notes", zipUrl: "https://example.com/z.zip" }, ignored: defaults.ignoredUpdateVersion === "2.0.0" };
      }
      if (name === "read_panel") {
        return { activeThreadId: "th-1", home: { current: { threadId: "th-1", name: "t1", status: "idle" }, currentThreadId: "th-1", recent: [], defaults: { ...defaults }, selection: {} }, daemonOnline: true, daemonInstanceId: "inst-1:1" };
      }
      return {};
    },
  });

  harness.panel.reset();
  for (let i = 0; i < 6; i++) await harness.tick();

  assert.equal(harness.get("panel-nav").hidden, false);
  assert.equal(harness.get("usage-nav").hidden, true);
  assert.equal(harness.get("prefs-nav").hidden, false);
  assert.equal(harness.get("panel").dataset.page, "home");
  assert.equal(harness.get("session-model").disabled, false);
  assert.equal(harness.get("model-select").disabled, false);

  // Switch to prefs; subsequent draft poll MUST keep us on prefs
  harness.get("prefs-nav").onclick();
  assert.equal(harness.get("panel").dataset.page, "prefs");
  await harness.runPoll();
  for (let i = 0; i < 4; i++) await harness.tick();
  assert.equal(harness.get("panel").dataset.page, "prefs");

  // Manual checkUpdates + ignoreButton advances authoritativePrefsEpoch without deadlock
  harness.get("check-update").onclick();
  for (let i = 0; i < 6; i++) await harness.tick();
  assert.equal(harness.get("update-dialog").open, true);
  harness.get("ignore-update").onclick();
  for (let i = 0; i < 8; i++) await harness.tick();
  assert.equal(defaults.ignoredUpdateVersion, "2.0.0");
  assert.equal(harness.get("update-dialog").open, false);
  assert.equal(harness.get("update-button").hidden, true);

  // Preselect model+effort+serviceTier, then switch model -> clears incompatible effort/serviceTier
  harness.get("back").onclick();
  for (let i = 0; i < 4; i++) await harness.tick();
  harness.get("session-model").value = "gpt-alpha";
  await harness.get("session-model").onchange({ target: harness.get("session-model") });
  harness.get("session-effort").value = "high";
  await harness.get("session-effort").onchange({ target: harness.get("session-effort") });
  harness.get("session-service-tier").value = "priority";
  await harness.get("session-service-tier").onchange({ target: harness.get("session-service-tier") });
  harness.get("session-model").value = "gpt-beta";
  await harness.get("session-model").onchange({ target: harness.get("session-model") });
  assert.deepEqual(draftByWs.get(normalizeWorkspaceKey(["file:///d:/ws-1"])), { model: "gpt-beta" });
  assert.equal(harness.get("session-feedback").textContent, "已暂存，发送首条消息后自动生效");

  // Stale save_draft response discarded after workspace switch, and feedback cleared
  let holdResolve;
  pendingSaveResolve = true;
  const origCall = harness.get("session-model").onchange;
  harness.get("session-model").value = "gpt-alpha";
  const inFlight = origCall({ target: harness.get("session-model") });
  await harness.tick();
  holdResolve = pendingSaveResolve;
  pendingSaveResolve = null;
  harness.emitWorkspaceChange(["file:///d:/ws-2"]);
  for (let i = 0; i < 6; i++) await harness.tick();
  assert.equal(harness.get("session-feedback").textContent, "");
  holdResolve({ selection: { model: "gpt-stale" }, active: true });
  await inFlight;
  assert.equal(harness.get("session-feedback").textContent, "");
  // Original workspace 1 slot untouched
  assert.deepEqual(draftByWs.get(normalizeWorkspaceKey(["file:///d:/ws-1"])), { model: "gpt-beta" });

  // Same-page transition draft -> formal preserves opening logic & restores #usage-nav
  hasOwner = true;
  await harness.runPoll();
  for (let i = 0; i < 6; i++) await harness.tick();
  assert.equal(harness.get("usage-nav").hidden, false);
  assert.equal(harness.get("panel").dataset.page, "thread");
});

test("frontend hidden bootstrap runs apply_draft once without polling, avoids false warning on matched bind, and self-heals workspace timeout", async () => {
  const calls = [];
  let stateHome = {
    current: { threadId: "th-1", name: "t1", status: "running", model: "gpt-alpha", effort: "high", serviceTier: "priority" },
    currentThreadId: "th-1",
    currentModel: "gpt-alpha",
    currentEffort: "high",
    currentServiceTier: "priority",
    selection: {},
    defaults: {},
    recent: [],
  };
  const h = createFrontendHarness({
    initialHidden: true,
    getWorkspaceUris: async () => ({ ok: true, uris: ["file:///d:/ws-fold"] }),
    call: async (name, args) => {
      calls.push(name);
      if (name === "connect_panel") return { ticket: "sidecar:c-fold", threadId: "th-1", hasPendingDraft: true };
      if (name === "apply_draft") return { status: "applied", selection: { model: "gpt-alpha", effort: "high", serviceTier: "fast" } };
      if (name === "read_panel") return { activeThreadId: "th-1", home: stateHome, daemonOnline: true, daemonInstanceId: "i1:1" };
      if (name === "model_catalog") return { ...fullCatalogPayload, daemonInstanceId: "i1:1", bridgeSupportsServiceTier: true, fromCache: false };
      return {};
    },
  });
  h.panel.reset();
  for (let i = 0; i < 6; i++) await h.tick();
  // Hidden bootstrap ran connect_panel + apply_draft, did NOT call read_panel while hidden
  assert.deepEqual(calls, ["connect_panel", "apply_draft"]);

  // User expands panel: read_panel runs, fast <-> priority matches so NO false mismatch warning!
  h.document.hidden = false;
  h.document.emit("visibilitychange");
  for (let i = 0; i < 6; i++) await h.tick();
  assert.ok(calls.includes("read_panel"));
  assert.match(h.get("panel-toast-text").textContent, /^已应用草稿预选：/);

  // Draft workspace timeout self-heals on onWorkspaceChange
  let wsSupported = false;
  const selfHeal = createFrontendHarness({
    getWorkspaceUris: async () => ({ ok: false, timedOut: true, uris: [] }),
    call: async (name, args) => {
      if (name === "connect_panel") return { ticket: null, threadId: null };
      if (name === "read_settings") return { model: "", effort: "", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" };
      if (name === "read_draft") {
        wsSupported = args.workspaceUris.length > 0;
        return { supported: wsSupported, selection: {}, expiresAt: null, daemonOnline: false, daemonInstanceId: null };
      }
      if (name === "model_catalog") return { ...fullCatalogPayload, fromCache: true, serviceTiersKnown: false, daemonInstanceId: null };
      return {};
    },
  });
  selfHeal.panel.reset();
  for (let i = 0; i < 6; i++) await selfHeal.tick();
  assert.equal(selfHeal.get("session-model").disabled, true);
  assert.equal(selfHeal.get("session-model").options[0].text, "无工作区，对话开始后可选");

  selfHeal.emitWorkspaceChange(["file:///d:/ws-healed"]);
  for (let i = 0; i < 6; i++) await selfHeal.tick();
  assert.equal(wsSupported, true);
  assert.equal(selfHeal.get("session-model").disabled, false);
  assert.equal(selfHeal.get("session-service-tier").disabled, true);
  assert.equal(selfHeal.get("session-service-tier").options[0].text, "连接 Bridge 后加载速度档位");
});

test("controls.draft handles legacyBridge catalog without hanging and disables serviceTier with upgrade hint", async () => {
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, makeDomElement(id));
    return elements.get(id);
  };
  get("session-hint").textContent = "hint";
  get("unbound").textContent = "unbound";
  const context = vm.createContext({
    document: { getElementById: get, createElement: tag => makeDomElement(tag) },
    Option: function (text, value) { return { text, value, title: "" }; },
    setTimeout: () => 1,
    clearTimeout() {},
  });
  for (const file of ["sidecars/codex_panel/service-tier-ui.js", "sidecars/codex_panel/controls.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  }
  const controls = context.panelControls(
    async name => name === "model_catalog"
      ? { ...fullCatalogPayload, fromCache: true, legacyBridge: true, daemonInstanceId: "leg:1", bridgeSupportsServiceTier: false }
      : {},
    () => {},
    () => {}
  );
  controls.draft({
    defaults: { model: "", effort: "", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" },
    selection: {},
    supported: true,
    workspaceUris: ["file:///d:/repo"],
  });
  await controls.loadModels(true, "leg:1");
  assert.equal(controls.needsOnlineRefresh("leg:1"), false);
  assert.equal(get("session-model").disabled, false);
  assert.equal(get("model-select").disabled, false);
  assert.equal(get("session-service-tier").disabled, true);
  assert.equal(get("session-service-tier").options[0].text, "请重启 Bridge 升级后选择速度档位");
  assert.equal(get("service-tier-select").disabled, true);
  assert.equal(get("service-tier-select").options[0].text, "请重启 Bridge 升级后选择速度档位");
});

test("save_draft reuses a single /health call and retries on concurrent revision conflict without losing updates (M1/L3)", async () => {
  const { stateDir } = makeTempEnv("draft-m1-");
  const ws = ["file:///d:/m1-ws"];
  let healthCalls = 0;
  let injectedOnce = false;
  let releaseFirstHealth;
  let enteredFirstHealth;
  const firstHealthEntered = new Promise(resolve => { enteredFirstHealth = resolve; });
  const firstHealthGate = new Promise(resolve => { releaseFirstHealth = resolve; });

  const bridge = await startHttpServer(async (req, res) => {
    if (req.url === "/health") {
      healthCalls++;
      if (!injectedOnce) {
        injectedOnce = true;
        enteredFirstHealth();
        await firstHealthGate;
      }
      return sendJson(res, 200, {
        ok: true,
        instanceId: "m1-b",
        capabilities: { hookPoll: true, inbox: true, stallWatchdog: true, serviceTier: true, globalPreferences: true },
      });
    }
    if (req.url === "/global/models") {
      return sendJson(res, 200, { ...fullCatalogPayload, daemonInstanceId: "m1-b" });
    }
    if (req.url === "/global/settings") {
      return sendJson(res, 200, { model: "", effort: "", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" });
    }
    return sendJson(res, 404, { error: "not found" });
  });
  writeDaemon(stateDir, { instanceId: "m1-b", port: bridge.port, token: "m1-tok" });

  // Concurrent save_draft: A starts with effort="high", pauses on /health while B commits model="gpt-beta" (only supports "low").
  // When A resumes, revision conflict forces retry with latest { model: "gpt-beta" } -> rejects incompatible "high" instead of overwriting B!
  const pA = handleSidecarTool({
    name: "save_draft",
    args: { workspaceUris: ws, patch: { effort: "high" } },
    conversationId: "",
    httpAuth: hostedWrite,
  });
  await firstHealthEntered;
  const savedB = await handleSidecarTool({
    name: "save_draft",
    args: { workspaceUris: ws, patch: { model: "gpt-beta" } },
    conversationId: "",
    httpAuth: hostedWrite,
  });
  assert.deepEqual(savedB.selection, { model: "gpt-beta" });
  releaseFirstHealth();
  await assert.rejects(() => pA, { statusCode: 400 });
  // B's update was NOT clobbered
  assert.deepEqual(
    (await handleSidecarTool({ name: "read_draft", args: { workspaceUris: ws }, conversationId: "", httpAuth: hostedRead })).selection,
    { model: "gpt-beta" }
  );

  // Single save_draft triggers strictly ONE /health call
  healthCalls = 0;
  await handleSidecarTool({
    name: "save_draft",
    args: { workspaceUris: ws, patch: { effort: "low" } },
    conversationId: "",
    httpAuth: hostedWrite,
  });
  assert.equal(healthCalls, 1);
});

test("online scope re-check (L1), transient lstat I/O retryable (L2), and offline usageProofUnavailable/bindings_v2/empty-file checks", async () => {
  const { stateDir } = makeTempEnv("draft-l1-l2-");
  const ws = ["file:///d:/l1-ws"];
  const prefs = createPreferences(stateDir, secureDirectory, (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); }, () => {});
  const mockFetchMeta = async ({ conversationId }) => ({
    ok: true, id: conversationId, createTimeMs: Date.now(), parentConversationId: "", rootConversationId: conversationId, projectId: "",
  });

  // L1: empty {} session-settings file created mid-/panel/scope blocks online session-settings write
  let sessionSettingsPosts = 0;
  const bridge = await startHttpServer(async (req, res) => {
    if (req.url === "/health") {
      return sendJson(res, 200, { ok: true, instanceId: "l1-b", capabilities: { serviceTier: true, globalPreferences: true } });
    }
    if (req.url === "/global/models") return sendJson(res, 200, { ...fullCatalogPayload, daemonInstanceId: "l1-b" });
    if (req.url === "/global/settings") return sendJson(res, 200, { model: "", effort: "", serviceTier: "", openDesktop: false, ignoredUpdateVersion: "" });
    if (req.url === "/panel/grant") return sendJson(res, 200, { ticket: "grant:conv-l1" });
    if (req.url === "/panel/scope") {
      prefs.saveSelection("conv-l1", null, {});
      return sendJson(res, 200, { threadId: null, threadIds: [], currentThreadId: null, bindingGen: 0, daemonInstanceId: "l1-b" });
    }
    if (req.url === "/panel/session-settings") {
      sessionSettingsPosts++;
      return sendJson(res, 200, { selection: {} });
    }
    return sendJson(res, 404, {});
  });
  writeDaemon(stateDir, { instanceId: "l1-b", port: bridge.port, token: "l1-tok" });
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  const l1Res = await handleSidecarTool({
    name: "apply_draft",
    args: { workspaceUris: ws },
    conversationId: "conv-l1",
    httpAuth: hostedWrite,
    draftDeps: { fetchConversationMeta: mockFetchMeta },
  });
  assert.equal(l1Res.status, "skipped");
  assert.equal(l1Res.reason, "already_configured");
  assert.equal(sessionSettingsPosts, 0);

  // Switch to offline mode for L2 & sqlite checks
  fs.rmSync(path.join(stateDir, "daemon.json"), { force: true });
  writeCachedCatalog(stateDir, fullCatalogPayload);

  // L2: transient EACCES on legacyBindingFile pre-write lstat maps to retryable (releases draft!)
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  const origLstat = fs.lstatSync;
  const targetLegacy = path.normalize(legacyBindingFile(stateDir, "conv-eacces"));
  fs.lstatSync = (p, opts) => {
    if (path.normalize(String(p)) === targetLegacy) {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return origLstat(p, opts);
  };
  try {
    const eaccesRes = await handleSidecarTool({
      name: "apply_draft",
      args: { workspaceUris: ws },
      conversationId: "conv-eacces",
      httpAuth: hostedWrite,
      draftDeps: { fetchConversationMeta: mockFetchMeta },
    });
    assert.equal(eaccesRes.status, "retryable");
  } finally {
    fs.lstatSync = origLstat;
  }
  assert.deepEqual(
    (await handleSidecarTool({ name: "read_draft", args: { workspaceUris: ws }, conversationId: "", httpAuth: hostedRead })).selection,
    { model: "gpt-alpha" }
  );

  // Offline empty {} session-settings file blocks apply_draft
  prefs.saveSelection("conv-empty-offline", null, {});
  const skipEmpty = await handleSidecarTool({
    name: "apply_draft",
    args: { workspaceUris: ws },
    conversationId: "conv-empty-offline",
    httpAuth: hostedWrite,
    draftDeps: { fetchConversationMeta: mockFetchMeta },
  });
  assert.equal(skipEmpty.status, "skipped");
  assert.equal(skipEmpty.reason, "already_configured");

  // Offline persisted.usageProofUnavailable fails closed as retryable (does NOT consume draft!)
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  const badSqlite = new DatabaseSync(path.join(stateDir, "session-mgmt.sqlite"));
  badSqlite.exec("CREATE TABLE store_instances (storeInstanceId TEXT, status TEXT); INSERT INTO store_instances VALUES ('unmatched', 'active');");
  badSqlite.close();
  const proofFail = await handleSidecarTool({
    name: "apply_draft",
    args: { workspaceUris: ws },
    conversationId: "conv-proof-fail",
    httpAuth: hostedWrite,
    draftDeps: { fetchConversationMeta: mockFetchMeta },
  });
  assert.equal(proofFail.status, "retryable");
  assert.deepEqual(
    (await handleSidecarTool({ name: "read_draft", args: { workspaceUris: ws }, conversationId: "", httpAuth: hostedRead })).selection,
    { model: "gpt-alpha" }
  );
  fs.rmSync(path.join(stateDir, "session-mgmt.sqlite"), { force: true });

  // Offline already_bound (active binding + verified owner + non-empty log)
  const boundOwner = "conv-offline-bound";
  const boundTid = "th-offline-1";
  fs.mkdirSync(path.join(stateDir, "logs"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "logs", `${boundTid}.jsonl`), JSON.stringify({ type: "meta", threadId: boundTid }) + "\n");
  fs.mkdirSync(path.join(stateDir, "thread-owners"), { recursive: true });
  fs.writeFileSync(threadOwnerFile(stateDir, boundTid), JSON.stringify({ ownerConversationId: boundOwner, ownerGen: 1 }));
  fs.mkdirSync(path.dirname(legacyBindingFile(stateDir, boundOwner)), { recursive: true });
  fs.writeFileSync(legacyBindingFile(stateDir, boundOwner), JSON.stringify(boundTid));
  const offBoundRes = await handleSidecarTool({
    name: "apply_draft",
    args: { workspaceUris: ws },
    conversationId: boundOwner,
    httpAuth: hostedWrite,
    draftDeps: { fetchConversationMeta: mockFetchMeta },
  });
  assert.equal(offBoundRes.status, "already_bound");

  // Offline historical unbound bindings_v2 row blocks apply_draft
  const { createSessionManagement } = await import("../lib/session-management.mjs");
  const { prepareCodexStoreLaunch, codexStartupFingerprint } = await import("../lib/codex-store.mjs");
  const dbPath = path.join(process.env.CODEX_HOME, "state_5.sqlite");
  const codexDb = new DatabaseSync(dbPath);
  codexDb.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY);");
  codexDb.close();
  const startupReady = prepareCodexStoreLaunch({ env: process.env, cwd: root });
  const stat = fs.statSync(startupReady.prior.stateDb, { bigint: true });
  const mgmt = createSessionManagement(stateDir, {
    processProbe: () => ({ status: "present", generation: "gen-hist-v2" }),
    writeAtomic: (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); },
  });
  mgmt.registerConnection({ appServerConnId: "conn-hist-v2", appServerPid: process.pid });
  const storeRow = mgmt.bindStoreConnection("conn-hist-v2", {
    storeKey: startupReady.prior.storeKey,
    dev: stat.dev,
    ino: stat.ino,
    startupProof: codexStartupFingerprint(startupReady),
    startupCwd: root,
  });
  assert.ok(storeRow?.storeInstanceId);
  const storeInfo = { appServerConnId: "conn-hist-v2", storeKey: storeRow.storeKey, storeInstanceId: storeRow.storeInstanceId, storeVerified: true };
  mgmt.bind(storeInfo, "conv-hist-v2", "th-hist-v2");
  assert.equal(mgmt.unbind(storeInfo, "conv-hist-v2", "th-hist-v2", 1), true);
  await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-alpha" } }, conversationId: "", httpAuth: hostedWrite });
  const histV2Res = await handleSidecarTool({
    name: "apply_draft",
    args: { workspaceUris: ws },
    conversationId: "conv-hist-v2",
    httpAuth: hostedWrite,
    draftDeps: { fetchConversationMeta: mockFetchMeta },
  });
  assert.equal(histV2Res.status, "skipped");
  assert.equal(histV2Res.reason, "already_configured");
});

test("frontend decouples in-flight apply_draft from visibilitychange, defers hidden toasts, warns on mismatch/stillPending, and stays silent on hidden error (H2/M3)", async () => {
  // H2a: apply_draft in flight while hidden -> expand triggers visibilitychange -> apply_draft NOT aborted, read_panel waits and sees appliedDraftSelection
  let resolveApply;
  let applySignalAborted = false;
  const order = [];
  const h = createFrontendHarness({
    initialHidden: true,
    getWorkspaceUris: async () => ({ ok: true, uris: ["file:///d:/ws-h2"] }),
    call: async (name, _args, signal) => {
      order.push(name);
      if (name === "connect_panel") return { ticket: "sidecar:c-h2", threadId: "th-1", hasPendingDraft: true };
      if (name === "apply_draft") {
        signal?.addEventListener("abort", () => { applySignalAborted = true; });
        return await new Promise(resolve => { resolveApply = resolve; });
      }
      if (name === "read_panel") {
        return {
          activeThreadId: "th-1",
          home: {
            current: { threadId: "th-1", name: "t1", status: "running", model: "gpt-other", effort: "low", serviceTier: "default" },
            currentThreadId: "th-1",
            currentModel: "gpt-other",
            currentEffort: "low",
            currentServiceTier: "default",
            selection: {},
            defaults: {},
            recent: [],
          },
          daemonOnline: true,
          daemonInstanceId: "i1:1",
        };
      }
      if (name === "model_catalog") return { ...fullCatalogPayload, daemonInstanceId: "i1:1", bridgeSupportsServiceTier: true, fromCache: false };
      return {};
    },
  });
  h.panel.reset();
  for (let i = 0; i < 6; i++) await h.tick();
  assert.deepEqual(order, ["connect_panel", "apply_draft"]);
  assert.equal(applySignalAborted, false);

  // User expands while apply_draft is still in flight
  h.document.hidden = false;
  h.document.emit("visibilitychange");
  for (let i = 0; i < 6; i++) await h.tick();
  assert.equal(applySignalAborted, false);
  assert.equal(order.includes("read_panel"), false, "read_panel must wait for in-flight draftApplyPromise");

  resolveApply({ status: "applied", selection: { model: "gpt-alpha" } });
  for (let i = 0; i < 8; i++) await h.tick();
  assert.ok(order.includes("read_panel"));
  assert.equal(h.get("panel-toast-text").textContent, "当前会话已开始执行，草稿预选将在下一轮生效。");

  // Dedicated harness with controllable timers for double retryable + hidden toast deferral + M3
  const timers = [];
  const makeTimedHarness = ({ initialHidden, call }) => {
    const elements = new Map();
    const get = id => { if (!elements.has(id)) elements.set(id, makeDomElement(id)); return elements.get(id); };
    get("session-hint").textContent = "hint";
    get("unbound").textContent = "unbound";
    get("version").textContent = "v1.5.2";
    const docListeners = new Map();
    const document = {
      hidden: initialHidden,
      activeElement: null,
      getElementById: get,
      createElement: tag => makeDomElement(tag),
      createDocumentFragment: () => ({ children: [], append(...xs) { this.children.push(...xs); } }),
      addEventListener(t, fn) { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t).push(fn); },
      emit(t) { for (const fn of docListeners.get(t) || []) fn(); },
    };
    const context = vm.createContext({
      document,
      window: { addEventListener() {} },
      Option: function (text, value) { return { text, value, title: "" }; },
      AbortController,
      URLSearchParams,
      crypto: { randomUUID: () => "u-1" },
      setTimeout(fn, ms) { const entry = { fn, ms, cleared: false }; timers.push(entry); return entry; },
      clearTimeout(entry) { if (entry) entry.cleared = true; },
      requestAnimationFrame(fn) { fn(); },
      chatRenderer: () => Object.assign(() => {}, { refreshLayout() {}, closeTransientDrawer() {}, openSessions() {} }),
    });
    for (const file of ["sidecars/codex_panel/service-tier-ui.js", "sidecars/codex_panel/controls.js", "sidecars/codex_panel/view.js"]) {
      vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
    }
    const panel = context.startPanel(call, () => null, async () => false, {
      getWorkspaceUris: async () => ({ ok: true, uris: ["file:///d:/ws-timed"] }),
      onWorkspaceChange: () => () => {},
    });
    return { panel, document, get, tick: () => new Promise(setImmediate) };
  };

  let retTries = 0;
  const timedRetry = makeTimedHarness({
    initialHidden: true,
    call: async name => {
      if (name === "connect_panel") return { ticket: "sidecar:c-t", threadId: null, hasPendingDraft: true };
      if (name === "apply_draft") { retTries++; return { status: "retryable", error: "busy" }; }
      if (name === "read_panel") return { activeThreadId: null, home: { current: null, currentThreadId: null, selection: {}, defaults: {}, recent: [] }, daemonOnline: false, daemonInstanceId: null };
      if (name === "model_catalog") return { ...fullCatalogPayload, fromCache: true, daemonInstanceId: null };
      return {};
    },
  });
  timedRetry.panel.reset();
  for (let i = 0; i < 6; i++) await timedRetry.tick();
  assert.equal(retTries, 1);
  const retryTimer = timers.find(t => t.ms === 250 && !t.cleared);
  assert.ok(retryTimer);
  retryTimer.fn();
  for (let i = 0; i < 6; i++) await timedRetry.tick();
  assert.equal(retTries, 2);
  assert.equal(timedRetry.get("panel-toast-text").textContent, "", "toast must remain deferred while hidden");
  timedRetry.document.hidden = false;
  timedRetry.document.emit("visibilitychange");
  for (let i = 0; i < 6; i++) await timedRetry.tick();
  assert.equal(timedRetry.get("panel-toast-text").textContent, "草稿预选暂未同步，请确认当前会话配置。");

  // stillPending warning branch when bound thread has unconsumed selection matching applied
  const hPending = makeTimedHarness({
    initialHidden: false,
    call: async name => {
      if (name === "connect_panel") return { ticket: "sidecar:c-p", threadId: "th-1", hasPendingDraft: true };
      if (name === "apply_draft") return { status: "applied", selection: { model: "gpt-alpha" } };
      if (name === "read_panel") {
        return {
          activeThreadId: "th-1",
          home: {
            current: { threadId: "th-1", name: "t1", status: "running" },
            currentThreadId: "th-1",
            currentModel: null,
            selection: { model: "gpt-alpha" },
            defaults: {},
            recent: [],
          },
          daemonOnline: false,
          daemonInstanceId: null,
        };
      }
      if (name === "model_catalog") return { ...fullCatalogPayload, fromCache: true, daemonInstanceId: null };
      return {};
    },
  });
  hPending.panel.reset();
  for (let i = 0; i < 8; i++) await hPending.tick();
  assert.equal(hPending.get("panel-toast-text").textContent, "当前会话已开始执行，草稿预选将在下一轮生效。");

  // M3: hidden bootstrap non-PANEL_RETRYABLE error MUST NOT schedule 5s retry timer
  timers.length = 0;
  const hErr = makeTimedHarness({
    initialHidden: true,
    call: async () => { throw Object.assign(new Error("unauthorized"), { status: 401 }); },
  });
  hErr.panel.reset();
  for (let i = 0; i < 6; i++) await hErr.tick();
  assert.equal(timers.some(t => t.ms === 5000 && !t.cleared), false, "hidden bootstrap error must not start 5s retry loop");
  assert.equal(hErr.get("panel-notice").textContent, "unauthorized");
});
