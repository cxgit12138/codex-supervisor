import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parseToml } from "../lib/toml.mjs";
import {
  codexLegacyStartupFingerprint,
  codexSemanticStartupFingerprint,
  codexStartupFingerprint,
  matchesCodexStartupProof,
  prepareCodexStoreLaunch,
} from "../lib/codex-store.mjs";
import {
  createSessionManagement,
  pendingLineageFile,
  readPersistedPanelCatalog,
  readPersistedStartupCwd,
  readPersistedUsageLineage,
} from "../lib/session-management.mjs";
import { createApiToolHandler, handleSidecarTool } from "../sidecars/codex_panel/main.mjs";

const root = path.resolve(import.meta.dirname, "..");

function makeEnvSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cs-offline-usage-"));
  const codexHome = path.join(dir, "codex-home");
  const stateDir = path.join(dir, "state");
  const workDir = path.join(dir, "repo");
  const programData = path.join(dir, "programdata");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(programData, { recursive: true });

  const stateDbPath = path.join(codexHome, "state_5.sqlite");
  const codexDb = new DatabaseSync(stateDbPath);
  codexDb.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, title TEXT, archived INTEGER DEFAULT 0);");
  codexDb.close();

  const env = {
    ...process.env,
    CODEX_HOME: codexHome,
    CODEX_SQLITE_HOME: "",
    CODEX_STATE_DB: "",
    CODEX_BRIDGE_STATE_DIR: stateDir,
    CODEX_SUPERVISOR_STATE_DIR: stateDir,
    ProgramData: programData,
  };
  return { dir, codexHome, stateDir, workDir, programData, stateDbPath, env };
}

function withScopedEnv(envPatch, fn) {
  const saved = {};
  for (const key of Object.keys(envPatch)) {
    saved[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
    if (envPatch[key] === undefined) delete process.env[key];
    else process.env[key] = envPatch[key];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, val] of Object.entries(saved)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    });
}

function seedActiveStore(sb, { startupProof, backfillComplete = true, startupCwd = sb.workDir } = {}) {
  const launch = prepareCodexStoreLaunch({ env: sb.env, cwd: startupCwd });
  assert.ok(!launch.error && launch.prior, "launch must succeed for test fixture");
  const stat = fs.statSync(launch.prior.stateDb, { bigint: true });
  const mgmt = createSessionManagement(sb.stateDir, {
    processProbe: () => ({ status: "present", generation: "gen-offline-test" }),
    writeAtomic: (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); },
  });
  mgmt.registerConnection({ appServerConnId: "conn-1", appServerPid: process.pid });
  const store = mgmt.bindStoreConnection("conn-1", {
    storeKey: launch.prior.storeKey,
    dev: stat.dev,
    ino: stat.ino,
    startupProof: startupProof ?? codexStartupFingerprint(launch),
    startupCwd,
  });
  const scope = {
    appServerConnId: "conn-1",
    storeKey: store.storeKey,
    storeInstanceId: store.storeInstanceId,
    storeVerified: true,
  };
  if (backfillComplete) {
    mgmt.saveLineage(scope, [], { backfillComplete: true });
  }
  return { launch, mgmt, store, scope };
}

test("parseToml handles RFC 1.0/1.1 multiline strings, escapes, dotted keys, tables, and rejects malformed/duplicate TOML", () => {
  const doc = parseToml(`\uFEFF
# comment
model = "gpt-6.2-sol"
"sqlite_home" = "C:\\\\data\\\\codex"
unicode = "\\u0041\\U0001F600\\x42"
ml_basic = """
hello "world" with "" quotes""""
ml_basic_5 = """a"""""
ml_escape = """
line1 \\
   line2"""
ml_literal = '''
raw \\ path''''
ml_literal_5 = '''x'''''
inline = { a = 1, b = [2, 3,], }
experimental_thread_store.type = "local"

[ profiles . test ]
sqlite_home = "ignored-when-no-top-level-profile"

[[items]]
name = "one"
[[items]]
name = "two"
`);
  assert.equal(doc.model, "gpt-6.2-sol");
  assert.equal(doc.sqlite_home, "C:\\data\\codex");
  assert.equal(doc.unicode, "A\u{1F600}B");
  assert.equal(doc.ml_basic, 'hello "world" with "" quotes"');
  assert.equal(doc.ml_basic_5, 'a""');
  assert.equal(doc.ml_escape, "line1 line2");
  assert.equal(doc.ml_literal, "raw \\ path'");
  assert.equal(doc.ml_literal_5, "x''");
  assert.deepEqual(doc.inline.b, [2, 3]);
  assert.equal(doc.experimental_thread_store.type, "local");
  assert.equal(doc.profiles.test.sqlite_home, "ignored-when-no-top-level-profile");
  assert.deepEqual(doc.items.map(x => x.name), ["one", "two"]);
  assert.equal(Object.getPrototypeOf(doc), null);

  // Prototype pollution safety
  const protoDoc = parseToml('[__proto__]\npolluted = true\n[constructor.prototype]\nsafe = 1\n');
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).safe, undefined);
  assert.equal(protoDoc.__proto__.polluted, true);
  assert.equal(protoDoc.constructor.prototype.safe, 1);

  // Additional scalar variants (hex/oct/bin/float/inf/nan/optional-seconds time/CRLF multiline)
  const scalars = parseToml(
    'h = 0x1_A\r\no = 0o7_5\r\nb = 0b10_10\r\nf = 1.5e+2\r\ni = inf\r\nn = nan\r\nt = 12:30\r\ndt = 2026-12-27 12:30Z\r\nml = """\r\nfoo \\\r\n  bar"""\r\n'
  );
  assert.equal(scalars.h, 26);
  assert.equal(scalars.o, 61);
  assert.equal(scalars.b, 10);
  assert.equal(scalars.f, 150);
  assert.equal(scalars.i, Infinity);
  assert.ok(Number.isNaN(scalars.n));
  assert.equal(scalars.t, "12:30");
  assert.equal(scalars.dt, "2026-12-27 12:30Z");
  assert.equal(scalars.ml, "foo bar");

  // Fail-closed rejections (including Medium 1 super-table dotted-key redefinition, nesting overflow, bad arrays/inline tables)
  for (const bad of [
    'a = 1\na = 2\n',
    '[a]\nx = 1\n[a]\ny = 2\n',
    'a = { x = 1 }\n[a]\ny = 2\n',
    'a.b = 1\n[a]\nc = 2\n',
    '[a.b.c]\nx = 1\n[a]\nb.y = 2\n[a.b]\nz = 3\n',
    '[a.b]\nx = 1\n[a]\nb.c = 2\n',
    '[[a]]\nx = 1\n[a]\ny = 2\n',
    '[a]\nx = 1\n[[a]]\ny = 2\n',
    's = "bad\\U00110000"\n',
    's = "surrogate\\uD800"\n',
    's = "bare\rcr"\n',
    's = "ctrl\x00byte"\n',
    's = """too many""""""\n',
    's = "unterminated\n',
    'arr = [1,,2]\n',
    'tbl = {,}\n',
    'tbl = { a = 1,, b = 2 }\n',
    `deep = ${"[".repeat(70)}1${"]".repeat(70)}\n`,
  ]) {
    assert.throws(() => parseToml(bad), SyntaxError, `expected SyntaxError for: ${JSON.stringify(bad)}`);
  }
});

test("v2 semantic store proof survives benign config.toml edits and fails closed on store-routing or layer changes", () => {
  const sb = makeEnvSandbox();
  try {
    const userCfg = path.join(sb.codexHome, "config.toml");
    fs.writeFileSync(userCfg, 'model = "gpt-5"\nmodel_reasoning_effort = "high"\n');

    const { store } = seedActiveStore(sb);
    const launch1 = prepareCodexStoreLaunch({ env: sb.env, cwd: sb.workDir });
    const fp1 = codexStartupFingerprint(launch1);
    assert.ok(fp1.startsWith("v2:"), "clean config should produce v2 semantic proof");

    // 1. Benign edits: change model, add project trust, add [profiles.test] without top-level `profile`, bump mtime
    fs.writeFileSync(userCfg, `
model = "gpt-6.2-sol"
model_reasoning_effort = "xhigh"
# updated later

[projects."D:\\\\Desktop\\\\demo"]
trust_level = "trusted"

[profiles.test]
sqlite_home = "D:\\\\unused-profile-dir"
`);
    const usageOk = readPersistedUsageLineage(sb.stateDir, sb.env);
    assert.ok(usageOk && !usageOk.usageProofUnavailable, "benign config.toml edits must keep offline usage proof valid");
    assert.equal(usageOk.storeInstanceId, store.storeInstanceId);
    const panelOk = readPersistedPanelCatalog(sb.stateDir, sb.env);
    assert.ok(panelOk && !panelOk.usageProofUnavailable, "benign config.toml edits must keep offline panel catalog valid");

    // 2. Top-level `profile` fails closed
    fs.writeFileSync(userCfg, 'profile = "test"\n[profiles.test]\nmodel = "gpt-6.2-sol"\n');
    const profileDrift = readPersistedUsageLineage(sb.stateDir, sb.env);
    assert.equal(profileDrift.usageProofUnavailable, true);
    assert.equal(profileDrift.reason, "config_changed");
    assert.equal(profileDrift.transient, false);

    // 3. Non-local experimental_thread_store fails closed
    fs.writeFileSync(userCfg, 'experimental_thread_store.type = "in_memory"\n');
    assert.equal(readPersistedUsageLineage(sb.stateDir, sb.env).reason, "config_changed");

    // 4. Extra key in experimental_thread_store fails closed
    fs.writeFileSync(userCfg, 'experimental_thread_store = { type = "local", path = "other" }\n');
    assert.equal(readPersistedUsageLineage(sb.stateDir, sb.env).reason, "config_changed");

    // 5. Ancestor .codex/config.toml setting conflicting sqlite_home fails closed
    fs.writeFileSync(userCfg, 'model = "gpt-6.2-sol"\n');
    const projectDotCodex = path.join(sb.workDir, ".codex");
    fs.mkdirSync(projectDotCodex, { recursive: true });
    fs.writeFileSync(path.join(projectDotCodex, "config.toml"), 'sqlite_home = "other-store"\n');
    assert.equal(readPersistedUsageLineage(sb.stateDir, sb.env).reason, "config_changed");
    fs.rmSync(projectDotCodex, { recursive: true, force: true });

    // 6. System requirements.toml with store-routing key fails closed
    const sysDir = process.platform === "win32" ? path.join(sb.programData, "OpenAI", "Codex") : null;
    if (sysDir) {
      fs.mkdirSync(sysDir, { recursive: true });
      fs.writeFileSync(path.join(sysDir, "requirements.toml"), 'sqlite_home = "locked"\n');
      assert.equal(readPersistedUsageLineage(sb.stateDir, sb.env).reason, "config_changed");
      fs.rmSync(sysDir, { recursive: true, force: true });
    }

    // 7. Escaped DEL (\x7f / \u007f) in sqlite_home and invalid UTF-8 bytes fail closed
    fs.writeFileSync(userCfg, 'sqlite_home = "dir\\x7fname"\n');
    assert.ok(prepareCodexStoreLaunch({ env: sb.env, cwd: sb.workDir }).error, "escaped \\x7f in sqlite_home must fail closed");
    fs.writeFileSync(userCfg, 'sqlite_home = "dir\\u007fname"\n');
    assert.ok(prepareCodexStoreLaunch({ env: sb.env, cwd: sb.workDir }).error, "escaped \\u007f in sqlite_home must fail closed");
    fs.writeFileSync(userCfg, Buffer.from([0xff, 0xfe, 0x6d, 0x6f, 0x64, 0x65, 0x6c]));
    assert.ok(prepareCodexStoreLaunch({ env: sb.env, cwd: sb.workDir }).error, "invalid UTF-8 bytes in config.toml must fail closed");

    // 8. Semantic extraction failure falls back to v1 legacy hash in codexStartupFingerprint
    fs.writeFileSync(userCfg, 'profile = "work"\n');
    const profileLaunch = prepareCodexStoreLaunch({ env: sb.env, cwd: sb.workDir });
    assert.equal(codexSemanticStartupFingerprint(profileLaunch), null);
    const fallbackFp = codexStartupFingerprint(profileLaunch);
    assert.match(fallbackFp, /^[a-f0-9]{64}$/, "fallback fingerprint must be legacy v1 64-hex hash");
    assert.equal(matchesCodexStartupProof(profileLaunch, fallbackFp), true);
  } finally {
    fs.rmSync(sb.dir, { recursive: true, force: true });
  }
});

test("legacy v1 drift returns USAGE_REVERIFY_REQUIRED (non-retryable), preserves apply_draft fail-closed, pendingLineage retryable, and readPersistedStartupCwd", async () => {
  const sb = makeEnvSandbox();
  try {
    const userCfg = path.join(sb.codexHome, "config.toml");
    fs.writeFileSync(userCfg, 'model = "gpt-5"\n');
    const initialLaunch = prepareCodexStoreLaunch({ env: sb.env, cwd: sb.workDir });
    const legacyV1 = codexLegacyStartupFingerprint(initialLaunch);
    assert.match(legacyV1, /^[a-f0-9]{64}$/);
    const { store } = seedActiveStore(sb, { startupProof: legacyV1, backfillComplete: true });

    // Exact legacy v1 still matches before edit
    assert.equal(readPersistedUsageLineage(sb.stateDir, sb.env).storeInstanceId, store.storeInstanceId);

    // pendingLineageFile remains transient (PANEL_RETRYABLE)
    const pendingPath = pendingLineageFile(sb.stateDir, store.storeInstanceId);
    fs.writeFileSync(pendingPath, "{}");
    const pendingInfo = readPersistedUsageLineage(sb.stateDir, sb.env);
    assert.equal(pendingInfo.usageProofUnavailable, true);
    assert.equal(pendingInfo.transient, true);
    assert.equal(pendingInfo.reason, "pending_lineage");
    fs.rmSync(pendingPath, { force: true });

    // Edit config.toml -> legacy v1 drifts
    fs.writeFileSync(userCfg, 'model = "gpt-6.2-sol"\n');
    assert.equal(readPersistedStartupCwd(sb.stateDir), sb.workDir, "readPersistedStartupCwd must survive v1 config drift");

    await withScopedEnv(sb.env, async () => {
      // Authorized hosted read_usage gets 409 USAGE_REVERIFY_REQUIRED with canAutoStartBridge: true
      await assert.rejects(
        () => handleSidecarTool({
          name: "read_usage",
          args: {},
          conversationId: "conv-hosted",
          managementAccess: { authorized: true, fixedOwner: "", conversationId: "conv-hosted", conversationAuthorized: true },
        }),
        err => {
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, "USAGE_REVERIFY_REQUIRED");
          assert.equal(err.reason, "config_changed");
          assert.equal(err.canAutoStartBridge, true);
          return true;
        }
      );

      // Unauthorized (query-only / preview) read_usage gets canAutoStartBridge: false and verify_usage returns 403
      await assert.rejects(
        () => handleSidecarTool({
          name: "read_usage",
          args: {},
          conversationId: "conv-preview",
          managementAccess: { authorized: false, fixedOwner: "", conversationId: "conv-preview", conversationAuthorized: false },
        }),
        err => {
          assert.equal(err.code, "USAGE_REVERIFY_REQUIRED");
          assert.equal(err.canAutoStartBridge, false);
          return true;
        }
      );
      await assert.rejects(
        () => handleSidecarTool({
          name: "verify_usage",
          args: {},
          conversationId: "conv-preview",
          managementAccess: { authorized: false, fixedOwner: "", conversationId: "conv-preview", conversationAuthorized: false },
        }),
        err => err.statusCode === 403
      );

      // apply_draft MUST stay fail-closed retryable and not consume staged draft
      fs.writeFileSync(path.join(sb.stateDir, "model-catalog-cache.json"), JSON.stringify({
        schemaVersion: 2,
        models: [{ id: "gpt-6.2-sol", displayName: "gpt-6.2-sol", supportedReasoningEfforts: ["high"], serviceTiers: ["default"] }],
      }));
      const ws = [`file:///${sb.workDir.replace(/\\/g, "/")}`];
      const hostedWrite = { enforced: true, readAuthorized: true, writeAuthorized: true, fixedOwner: "" };
      const hostedRead = { enforced: true, readAuthorized: true, writeAuthorized: false, fixedOwner: "" };
      await handleSidecarTool({ name: "save_draft", args: { workspaceUris: ws, patch: { model: "gpt-6.2-sol" } }, conversationId: "", httpAuth: hostedWrite });
      const applyRes = await handleSidecarTool({
        name: "apply_draft",
        args: { workspaceUris: ws },
        conversationId: "conv-draft-1",
        httpAuth: hostedWrite,
        draftDeps: {
          fetchConversationMeta: async ({ conversationId }) => ({
            ok: true,
            id: conversationId,
            createTimeMs: Date.now(),
            parentConversationId: "",
            rootConversationId: conversationId,
            projectId: "",
          }),
        },
      });
      assert.equal(applyRes.status, "retryable");
      const stillStaged = await handleSidecarTool({ name: "read_draft", args: { workspaceUris: ws }, conversationId: "", httpAuth: hostedRead });
      assert.equal(stillStaged.selection.model, "gpt-6.2-sol");

      // createApiToolHandler propagates `reason` and `canAutoStartBridge` across the HTTP wire format
      const apiHandler = createApiToolHandler({ enforceHttpAuthorization: true });
      const apiRes = await apiHandler(
        { name: "read_usage", args: {}, conversationId: "conv-wire" },
        { readAuthorized: true, writeAuthorized: true }
      );
      assert.equal(apiRes.status, 409);
      assert.equal(apiRes.body.code, "USAGE_REVERIFY_REQUIRED");
      assert.equal(apiRes.body.reason, "config_changed");
      assert.equal(apiRes.body.canAutoStartBridge, true);

      const queryOnlyRes = await apiHandler(
        { name: "verify_usage", args: {}, conversationId: "conv-wire" },
        { readAuthorized: true, writeAuthorized: false }
      );
      assert.equal(queryOnlyRes.status, 403);
    });

    // Deleted startupCwd degrades cleanly to undefined
    fs.rmSync(sb.workDir, { recursive: true, force: true });
    assert.equal(readPersistedStartupCwd(sb.stateDir), undefined);
  } finally {
    fs.rmSync(sb.dir, { recursive: true, force: true });
  }
});

test("transport.js forwards reason/canAutoStartBridge and never retries verify_usage on 503", async () => {
  let attempts = 0;
  let callTool;
  const ctx = vm.createContext({
    URLSearchParams,
    document: {
      documentElement: { dataset: {}, style: {} },
      querySelector: () => null,
    },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    window: {
      location: { search: "" },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      sidecar: {
        conversationId: "conv-t",
        fetch: async (_url, init) => {
          attempts++;
          const body = JSON.parse(init.body);
          if (body.name === "verify_usage") {
            return {
              ok: false,
              status: 503,
              json: async () => ({ isError: true, error: "Bridge 启动失败", code: "BRIDGE_START_FAILED" }),
            };
          }
          return {
            ok: false,
            status: 409,
            json: async () => ({
              isError: true,
              error: "Codex 配置已变更",
              code: "USAGE_REVERIFY_REQUIRED",
              reason: "config_changed",
              canAutoStartBridge: true,
            }),
          };
        },
      },
    },
    setTimeout,
    clearTimeout,
    startPanel: (call) => { callTool = call; return { reset() {} }; },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/transport.js"), "utf8"), ctx);

  // read_usage preserves reason + canAutoStartBridge
  await assert.rejects(() => callTool("read_usage", {}), err => {
    assert.equal(err.code, "USAGE_REVERIFY_REQUIRED");
    assert.equal(err.reason, "config_changed");
    assert.equal(err.canAutoStartBridge, true);
    return true;
  });

  // verify_usage is NOT in READ_ONLY_TOOLS: must attempt exactly ONCE on 503 and NOT auto-tag PANEL_RETRYABLE
  attempts = 0;
  await assert.rejects(() => callTool("verify_usage", {}), err => {
    assert.equal(err.code, "BRIDGE_START_FAILED");
    return true;
  });
  assert.equal(attempts, 1, "verify_usage must never double-spawn Bridge on 503");

  // verify_usage network rejection attempts once, gives dedicated message, and does NOT tag PANEL_RETRYABLE
  let netAttempts = 0;
  let callNetTool;
  const netCtx = vm.createContext({
    URLSearchParams,
    document: { documentElement: { dataset: {}, style: {} }, querySelector: () => null },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    window: {
      location: { search: "" },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      sidecar: {
        conversationId: "conv-t2",
        fetch: async () => { netAttempts++; throw new TypeError("fetch failed"); },
      },
    },
    setTimeout,
    clearTimeout,
    startPanel: (call) => { callNetTool = call; return { reset() {} }; },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/transport.js"), "utf8"), netCtx);
  await assert.rejects(() => callNetTool("verify_usage", {}), err => {
    assert.equal(err.code, undefined);
    assert.match(err.message, /重试核实用量/);
    return true;
  });
  assert.equal(netAttempts, 1);
});

test("view.js bounds PANEL_RETRYABLE retries, stops immediately on USAGE_REVERIFY_REQUIRED, and handles verify_usage click cleanly", async () => {
  const els = new Map();
  const makeEl = () => ({ textContent: "", hidden: false, disabled: false, replaceChildren() {} });
  const listeners = new Map();
  const doc = {
    hidden: false,
    addEventListener(name, fn) { listeners.set(name, fn); },
    getElementById(id) {
      if (!els.has(id)) els.set(id, makeEl());
      return els.get(id);
    },
  };
  const timerMap = new Map();
  let nextTimerId = 1;
  const ctx = vm.createContext({
    document: doc,
    window: { addEventListener() {} },
    AbortController,
    chatRenderer: () => () => {},
    panelControls: () => ({ update() {}, loadModels() {}, reset() {} }),
    renderUsage: (data) => { els.get("usage-periods").textContent = `rendered:${data.today}`; },
    setTimeout(fn, ms) { const id = nextTimerId++; timerMap.set(id, { id, fn, ms, cleared: false }); return id; },
    clearTimeout(id) { const t = timerMap.get(id); if (t) t.cleared = true; },
  });
  const activeUsageTimers = () => [...timerMap.values()].filter(t => !t.cleared && [1000, 1500, 2000, 3000, 4000].includes(t.ms));
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/view.js"), "utf8"), ctx);

  let mode = "retryable";
  let verifyCalls = 0;
  let resolveVerify;
  const panel = ctx.startPanel((name) => {
    if (name === "connect_panel") return Promise.resolve({ ticket: "tok", threadId: null });
    if (name === "read_panel") return Promise.resolve({ activeThreadId: null, sessions: [], home: { currentThreadId: null, defaults: {}, selection: {}, recent: [] }, etag: "e1" });
    if (name === "read_usage") {
      if (mode === "retryable") return Promise.reject(Object.assign(new Error("busy"), { code: "PANEL_RETRYABLE" }));
      if (mode === "reverify_auth") return Promise.reject(Object.assign(new Error("配置已变更"), { code: "USAGE_REVERIFY_REQUIRED", reason: "config_changed", canAutoStartBridge: true }));
      if (mode === "reverify_noauth") return Promise.reject(Object.assign(new Error("只读不可启动"), { code: "USAGE_REVERIFY_REQUIRED", reason: "config_changed", canAutoStartBridge: false }));
    }
    if (name === "verify_usage") {
      verifyCalls++;
      return new Promise((res, rej) => { resolveVerify = { res, rej }; });
    }
    return Promise.resolve({});
  });

  panel.reset();
  await new Promise(setImmediate);
  await new Promise(setImmediate);

  // 1. Bounded PANEL_RETRYABLE retries (first delay = 1000ms, 5 retries max then stops with Retry button)
  timerMap.clear();
  doc.getElementById("usage-nav").onclick();
  await new Promise(setImmediate);
  const delays = [];
  for (let i = 0; i < 6; i++) {
    const next = activeUsageTimers().at(-1);
    if (!next) break;
    delays.push(next.ms);
    next.cleared = true;
    await next.fn();
    await new Promise(setImmediate);
  }
  assert.deepEqual(delays, [1000, 1500, 2000, 3000, 4000]);
  assert.equal(doc.getElementById("usage-status").textContent, "busy");
  assert.equal(doc.getElementById("usage-actions").hidden, false);
  assert.equal(doc.getElementById("usage-retry").hidden, false);
  assert.equal(doc.getElementById("usage-verify-bridge").hidden, true);

  // 1b. Hidden document defers PANEL_RETRYABLE retry and preserves remaining retry budget across repeated hide/show cycles
  doc.hidden = true;
  timerMap.clear();
  doc.getElementById("usage-retry").onclick();
  await new Promise(setImmediate);
  assert.equal(activeUsageTimers().length, 0, "must not spin timers while hidden");
  const deferredDelays = [];
  for (let i = 0; i < 6; i++) {
    doc.hidden = false;
    listeners.get("visibilitychange")?.();
    const next = activeUsageTimers().at(-1);
    if (!next) break;
    deferredDelays.push(next.ms);
    next.cleared = true;
    doc.hidden = true;
    await next.fn();
    await new Promise(setImmediate);
  }
  doc.hidden = false;
  assert.deepEqual(deferredDelays, [1000, 1500, 2000, 3000, 4000], "hide/show must preserve bounded retry budget and not reset retryCount to 0");
  assert.equal(doc.getElementById("usage-status").textContent, "busy");
  assert.equal(doc.getElementById("usage-retry").hidden, false);

  // 2. USAGE_REVERIFY_REQUIRED stops immediately (0 retries) and shows Verify button only when authorized
  mode = "reverify_noauth";
  timerMap.clear();
  doc.getElementById("usage-retry").onclick();
  await new Promise(setImmediate);
  assert.equal(doc.getElementById("usage-status").textContent, "只读不可启动");
  assert.equal(doc.getElementById("usage-verify-bridge").hidden, true);
  assert.equal(doc.getElementById("usage-retry").hidden, false);
  assert.equal(activeUsageTimers().length, 0);

  mode = "reverify_auth";
  doc.getElementById("usage-retry").onclick();
  await new Promise(setImmediate);
  assert.equal(doc.getElementById("usage-status").textContent, "配置已变更");
  assert.equal(doc.getElementById("usage-verify-bridge").hidden, false);

  // 3. Clicking verify button disables controls, ignores double-click, handles permanent failure without verify loop, then succeeds
  doc.getElementById("usage-verify-bridge").onclick();
  doc.getElementById("usage-verify-bridge").onclick();
  assert.equal(verifyCalls, 1, "double-click must not invoke verify_usage twice");
  assert.equal(doc.getElementById("usage-verify-bridge").disabled, true);
  assert.equal(doc.getElementById("usage-retry").disabled, true);
  resolveVerify.rej(Object.assign(new Error("Bridge 未核实"), { code: "USAGE_REVERIFY_REQUIRED", canAutoStartBridge: false }));
  await new Promise(setImmediate);
  assert.equal(doc.getElementById("usage-status").textContent, "Bridge 未核实");
  assert.equal(doc.getElementById("usage-verify-bridge").hidden, true, "must hide verify button when canAutoStartBridge is false");
  assert.equal(doc.getElementById("usage-retry").disabled, false);

  // Retry -> authorized -> verify_usage aborted cleanly when navigating away
  doc.getElementById("usage-retry").onclick();
  await new Promise(setImmediate);
  doc.getElementById("usage-verify-bridge").onclick();
  assert.equal(verifyCalls, 2);
  doc.getElementById("back").onclick(); // leave usage page mid-verify
  await new Promise(setImmediate);
  assert.equal(doc.getElementById("usage-actions").hidden, true);
  // Stale resolution from aborted verify_usage must NOT reveal usage-data
  resolveVerify.res({ today: "2026-12-27", start: "2025-12-28", periods: [{}, {}, {}, {}], days: {} });
  await new Promise(setImmediate);
  assert.equal(doc.getElementById("usage-data").hidden, true);

  // Return to usage -> verify_usage succeeds
  doc.getElementById("usage-nav").onclick();
  await new Promise(setImmediate);
  doc.getElementById("usage-verify-bridge").onclick();
  assert.equal(verifyCalls, 3);
  resolveVerify.res({ today: "2026-12-27", start: "2025-12-28", periods: [{}, {}, {}, {}], days: {} });
  await new Promise(setImmediate);
  assert.equal(doc.getElementById("usage-data").hidden, false);
  assert.equal(doc.getElementById("usage-actions").hidden, true);
  assert.equal(doc.getElementById("usage-status").textContent, "");
  assert.equal(doc.getElementById("usage-periods").textContent, "rendered:2026-12-27");
});

test("online read_usage refuses unbackfilled store (!backfillComplete) and verify_usage polls until ready, respects abort, and bounds permanently unverified Bridge", async () => {
  const http = await import("node:http");
  const { once } = await import("node:events");
  const { createPanelAccess } = await import("../skills/codex-supervisor/scripts/panel-access.mjs");
  const sb = makeEnvSandbox();
  let server;
  try {
    const token = "mock-bridge-token";
    const panelAccess = createPanelAccess(new Map(), new Map());
    const validTicket = panelAccess.issue("conv-online-backfill", null, "read");
    let scopeCalls = 0;
    let readyOnCall = 999; // never ready initially
    server = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, capabilities: { sessionManagement: true } }));
        return;
      }
      if (req.url === "/panel/grant") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ticket: validTicket, threadId: null }));
        return;
      }
      if (req.url === "/panel/scope") {
        scopeCalls++;
        const isReady = scopeCalls >= readyOnCall;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          daemonInstanceId: "d-unbackfilled",
          globalReadSupported: true,
          catalogRevision: 1,
          storeInstanceId: "37746d5f-e547-4115-8bcd-357aa4294fc4",
          codexMetaVersion: 1,
          localMgmtVersion: 1,
          backfillComplete: isReady,
          verifiedLineage: [],
          sessionMeta: {},
          liveStatus: {},
          threadIds: [],
          currentThreadId: null,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    fs.writeFileSync(path.join(sb.stateDir, "daemon.json"), JSON.stringify({ pid: process.pid, port, token }));

    await withScopedEnv(sb.env, async () => {
      // 1. Online read_usage with backfillComplete=false throws 409 PANEL_RETRYABLE
      await assert.rejects(
        () => handleSidecarTool({
          name: "read_usage",
          args: {},
          conversationId: "conv-online-backfill",
          managementAccess: { authorized: true, fixedOwner: "", conversationId: "conv-online-backfill", conversationAuthorized: true },
        }),
        err => err.statusCode === 409 && err.code === "PANEL_RETRYABLE"
      );

      // 2. Raw non-managed ticket is rejected with 403 on verify_usage
      await assert.rejects(
        () => handleSidecarTool({
          name: "verify_usage",
          args: { ticket: "raw-ticket-not-managed" },
          conversationId: "conv-online-backfill",
          managementAccess: { authorized: true, fixedOwner: "", conversationId: "conv-online-backfill", conversationAuthorized: true },
        }),
        err => err.statusCode === 403
      );

      // 3. verify_usage polls until backfillComplete becomes true on call #2
      scopeCalls = 0;
      readyOnCall = 2;
      const verified = await handleSidecarTool({
        name: "verify_usage",
        args: {},
        conversationId: "conv-online-backfill",
        managementAccess: { authorized: true, fixedOwner: "", conversationId: "conv-online-backfill", conversationAuthorized: true },
      });
      assert.ok(Array.isArray(verified.periods) && verified.periods.length === 4);
      assert.ok(scopeCalls >= 2, "verify_usage should have polled until backfillComplete=true");

      // 4. verify_usage respects AbortSignal promptly with OP_CANCELLED
      scopeCalls = 0;
      readyOnCall = 999;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 120);
      await assert.rejects(
        () => handleSidecarTool({
          name: "verify_usage",
          args: {},
          conversationId: "conv-online-backfill",
          managementAccess: { authorized: true, fixedOwner: "", conversationId: "conv-online-backfill", conversationAuthorized: true, signal: ac.signal },
        }),
        err => err.code === "OP_CANCELLED"
      );
    });
  } finally {
    if (server) await new Promise(r => server.close(r));
    fs.rmSync(sb.dir, { recursive: true, force: true });
  }
});

test("readPersistedCatalog classifies backfill_incomplete, reconcile_required, state_override_mismatch, and unrecoverable DB with canAutoStartBridge: false", async () => {
  const sb = makeEnvSandbox();
  try {
    const userCfg = path.join(sb.codexHome, "config.toml");
    fs.writeFileSync(userCfg, 'model = "gpt-6.2-sol"\n');

    // backfillComplete=false -> backfill_incomplete
    seedActiveStore(sb, { backfillComplete: false });
    const bf = readPersistedUsageLineage(sb.stateDir, sb.env);
    assert.equal(bf.usageProofUnavailable, true);
    assert.equal(bf.reason, "backfill_incomplete");
    assert.equal(bf.transient, false);

    // CODEX_STATE_DB override mismatch -> state_override_mismatch
    const otherDb = path.join(sb.dir, "other_state.sqlite");
    fs.writeFileSync(otherDb, "");
    const ov = readPersistedUsageLineage(sb.stateDir, { ...sb.env, CODEX_STATE_DB: otherDb });
    assert.equal(ov.reason, "state_override_mismatch");
    assert.equal(ov.transient, false);

    // reconcile_required status -> store_reconcile_required
    const db = new DatabaseSync(path.join(sb.stateDir, "session-mgmt.sqlite"));
    db.exec("UPDATE store_instances SET status = 'reconcile_required'");
    db.close();
    const rec = readPersistedUsageLineage(sb.stateDir, sb.env);
    assert.equal(rec.reason, "store_reconcile_required");
    assert.equal(rec.transient, false);

    // Corrupt DB -> management_state_unavailable & canAutoStartBridge: false
    fs.writeFileSync(path.join(sb.stateDir, "session-mgmt.sqlite"), "not-a-sqlite-file");
    const bad = readPersistedUsageLineage(sb.stateDir, sb.env);
    assert.equal(bad.reason, "management_state_unavailable");
    assert.equal(bad.transient, false);

    await withScopedEnv(sb.env, async () => {
      await assert.rejects(
        () => handleSidecarTool({
          name: "read_usage",
          args: {},
          conversationId: "conv-corrupt",
          managementAccess: { authorized: true, fixedOwner: "", conversationId: "conv-corrupt", conversationAuthorized: true },
        }),
        err => err.code === "USAGE_REVERIFY_REQUIRED" && err.reason === "management_state_unavailable" && err.canAutoStartBridge === false
      );
    });
  } finally {
    fs.rmSync(sb.dir, { recursive: true, force: true });
  }
});

test("renderUsage renders month labels, defaults selection to today, supports hover/focusout/click pinning, and cleans up listeners", () => {
  const makeNode = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      textContent: "",
      title: "",
      className: "",
      hidden: false,
      children,
      scrollLeft: 0,
      scrollWidth: 792,
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k); },
      addEventListener(type, fn) {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        listeners.set(type, list.filter(item => item !== fn));
      },
      listenerCount(type) { return (listeners.get(type) || []).length; },
      dispatch(type, evt = {}) {
        for (const fn of [...(listeners.get(type) || [])]) fn(evt);
      },
      append(...items) {
        for (const item of items) {
          if (item?.tagName === "#FRAGMENT") children.push(...item.children);
          else children.push(item);
        }
      },
      replaceChildren(...items) {
        children.length = 0;
        node.append(...items);
      },
      contains(other) { return children.includes(other); },
    };
    return node;
  };

  const els = new Map();
  for (const id of ["usage-data", "usage-coverage", "usage-periods", "heatmap", "heatmap-months", "heatmap-scroll", "day-detail"]) {
    els.set(id, makeNode("div"));
  }
  const rafMap = new Map();
  let nextRafId = 1;
  const doc = {
    activeElement: null,
    getElementById(id) { return els.get(id) || null; },
    createElement(tag) { return makeNode(tag); },
    createDocumentFragment() { return makeNode("#fragment"); },
  };
  const ctx = vm.createContext({
    document: doc,
    requestAnimationFrame(fn) {
      const id = nextRafId++;
      rafMap.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) { rafMap.delete(id); },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "sidecars/codex_panel/controls.js"), "utf8"), ctx);

  const payload = {
    today: "2026-12-27",
    start: "2025-12-28",
    periods: [
      { totalTokens: 13800000, hitRate: 0.684, partial: 0 },
      { totalTokens: 53900000, hitRate: 0.712, partial: 0 },
      { totalTokens: 218000000, hitRate: 0.695, partial: 0 },
      { totalTokens: 245000000, hitRate: 0.691, partial: 0 },
    ],
    days: {
      "2026-12-27": { inputTokens: 9940000, cachedInputTokens: 6760000, outputTokens: 3860000, reasoningOutputTokens: 1740000, totalTokens: 13800000, cacheSamples: 1, reasoningSamples: 1 },
      "2026-12-20": { inputTokens: 3000000, cachedInputTokens: 1500000, outputTokens: 1000000, reasoningOutputTokens: 400000, totalTokens: 4000000, cacheSamples: 1, reasoningSamples: 1 },
      "2026-12-19": { inputTokens: 1500000, cachedInputTokens: 700000, outputTokens: 500000, reasoningOutputTokens: 200000, totalTokens: 2000000, cacheSamples: 1, reasoningSamples: 1 },
    },
  };
  ctx.renderUsage(payload);

  const heatmap = els.get("heatmap");
  const months = els.get("heatmap-months");
  const scroller = els.get("heatmap-scroll");
  const detail = els.get("day-detail");
  const buttons = heatmap.children.filter(c => c.tagName === "BUTTON");
  assert.equal(buttons.length, 365);

  // Scrolled to latest right away and in rAF (when usage-data is visible)
  assert.equal(scroller.scrollLeft, 792);
  scroller.scrollLeft = 0;
  for (const fn of [...rafMap.values()]) fn();
  rafMap.clear();
  assert.equal(scroller.scrollLeft, 792);

  // Month labels cover 1月..12月 without colliding with col 0 (since Jan 1 is col 1 < 3)
  assert.equal(months.children.length, 12);
  assert.equal(months.children[0].textContent, "1月");
  assert.equal(months.children.at(-1).textContent, "12月");

  // Default selection is today (2026-12-27)
  const todayBtn = buttons.find(b => b.dataset.date === "2026-12-27");
  const dec20Btn = buttons.find(b => b.dataset.date === "2026-12-20");
  const dec19Btn = buttons.find(b => b.dataset.date === "2026-12-19");
  assert.equal(todayBtn.classList.contains("is-selected"), true);
  assert.equal(todayBtn.getAttribute("aria-pressed"), "true");
  assert.match(detail.textContent, /^2026-12-27 · 共 13\.80M/);

  // Hover previews another day; mouseleave reverts to pinned selection when focus is outside
  dec20Btn.dispatch("mouseenter");
  assert.match(detail.textContent, /^2026-12-20 · 共 4\.00M/);
  heatmap.dispatch("mouseleave");
  assert.match(detail.textContent, /^2026-12-27 · 共 13\.80M/);

  // Keyboard focus inside heatmap stays visible across mouseleave and internal focusout
  doc.activeElement = dec19Btn;
  dec19Btn.dispatch("focus");
  assert.match(detail.textContent, /^2026-12-19 · 共 2\.00M/);
  dec20Btn.dispatch("mouseenter");
  assert.match(detail.textContent, /^2026-12-20 · 共 4\.00M/);
  heatmap.dispatch("mouseleave");
  assert.match(detail.textContent, /^2026-12-19 · 共 2\.00M/);
  heatmap.dispatch("focusout", { relatedTarget: dec20Btn });
  assert.match(detail.textContent, /^2026-12-19 · 共 2\.00M/);

  // Tabbing outside heatmap reverts to pinned selection
  doc.activeElement = null;
  heatmap.dispatch("focusout", { relatedTarget: null });
  assert.match(detail.textContent, /^2026-12-27 · 共 13\.80M/);

  // Click pins dec20 and updates aria-pressed + is-selected
  dec20Btn.dispatch("click");
  assert.equal(dec20Btn.classList.contains("is-selected"), true);
  assert.equal(dec20Btn.getAttribute("aria-pressed"), "true");
  assert.equal(todayBtn.classList.contains("is-selected"), false);
  assert.equal(todayBtn.getAttribute("aria-pressed"), "false");
  heatmap.dispatch("mouseleave");
  assert.match(detail.textContent, /^2026-12-20 · 共 4\.00M/);

  // Repeated renderUsage cleans up prior listeners & pending rAF without leaking
  assert.equal(heatmap.listenerCount("mouseleave"), 1);
  assert.equal(heatmap.listenerCount("focusout"), 1);
  ctx.renderUsage(payload);
  assert.equal(heatmap.listenerCount("mouseleave"), 1);
  assert.equal(heatmap.listenerCount("focusout"), 1);
  assert.equal(rafMap.size, 1);
  heatmap._usageCleanup();
  assert.equal(heatmap.listenerCount("mouseleave"), 0);
  assert.equal(heatmap.listenerCount("focusout"), 0);
  assert.equal(rafMap.size, 0);
});
