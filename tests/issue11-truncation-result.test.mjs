import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  readThreadResult,
  sliceByCodePoints,
  DEFAULT_RESULT_LIMIT,
  MAX_LOG_LINE_BYTES,
} from "../lib/thread-result.mjs";
import { verifyPathAncestorsClean, validateAndCanonicalizePosixStatePath } from "../lib/fs-security.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const DAEMON = path.join(REPO, "skills", "codex-supervisor", "scripts", "bridge-daemon.mjs");
const CTL = path.join(REPO, "skills", "codex-supervisor", "scripts", "codex-ctl.mjs");
const IS_WIN = process.platform === "win32";

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codex-sup-i11-${tag}-`));
}

function canonicalPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    if (parent !== p) return path.join(canonicalPath(parent), path.basename(p));
    return path.resolve(p);
  }
}

function writeLog(stateDir, threadId, records, { trailingRaw = "" } = {}) {
  const logsDir = path.join(stateDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const logPath = path.join(logsDir, `${threadId}.jsonl`);
  const body =
    records.map((r) => JSON.stringify({ ts: "2026-12-29T12:00:00.000Z", ...r })).join("\n") +
    (records.length ? "\n" : "") +
    trailingRaw;
  fs.writeFileSync(logPath, body, "utf8");
  return logPath;
}

function buildIsolatedEnv(stateDir, { convId = undefined, extraEnv = {} } = {}) {
  const env = {
    ...process.env,
    CODEX_BIN: process.execPath,
    CODEX_BRIDGE_STATE_DIR: stateDir,
    AGY_CONFIG_DIR: path.join(stateDir, "test-config"),
    CODEX_HOME: path.join(stateDir, "codex-home"),
    CODEX_SQLITE_HOME: path.join(stateDir, "codex-sqlite"),
    CODEX_STATE_DB: path.join(stateDir, "codex-sqlite", "state_5.sqlite"),
    ...extraEnv,
  };
  if (convId === undefined) delete env.ANTIGRAVITY_CONVERSATION_ID;
  else env.ANTIGRAVITY_CONVERSATION_ID = convId;
  return env;
}

function runCtl(stateDir, args, { convId = undefined, expectFail = false, cwd = undefined, extraEnv = {} } = {}) {
  const env = buildIsolatedEnv(stateDir, { convId, extraEnv });
  const r = spawnSync(process.execPath, [CTL, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  if (!expectFail && r.status !== 0) {
    throw new Error(`codex-ctl ${args.join(" ")} failed (exit ${r.status}): stdout=${r.stdout} stderr=${r.stderr}`);
  }
  if (expectFail && r.status === 0) {
    throw new Error(`Expected codex-ctl ${args.join(" ")} to fail, but succeeded: ${r.stdout}`);
  }
  const raw = (r.status === 0 ? r.stdout : r.stderr || r.stdout).trim();
  return { status: r.status, raw, data: raw ? JSON.parse(raw) : null };
}

function spawnCtlAsync(stateDir, args, { convId = undefined, cwd = undefined, extraEnv = {} } = {}) {
  const env = buildIsolatedEnv(stateDir, { convId, extraEnv });
  const child = spawn(process.execPath, [CTL, ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c.toString("utf8")));
  child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
  const done = new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`async codex-ctl ${args.join(" ")} timeout`));
    }, 15_000);
    child.once("close", (code) => {
      clearTimeout(t);
      const raw = (code === 0 ? stdout : stderr || stdout).trim();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch {}
      resolve({ status: code, stdout, stderr, raw, data });
    });
  });
  return { child, done };
}

function createMockCodexDir(baseDir, signalDir) {
  const mockDir = path.join(baseDir, "mock-codex");
  fs.mkdirSync(mockDir, { recursive: true });
  const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const SIGNAL_DIR = ${JSON.stringify(signalDir)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let threadSeq = 0;
let turnSeq = 0;
let reqSeq = 1000;

function emitAgent(threadId, turnId, itemId, phase, text) {
  send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: itemId, phase, text } } });
}

function waitForSignal(name, cb) {
  const p = path.join(SIGNAL_DIR, name);
  const timer = setInterval(() => {
    if (fs.existsSync(p)) {
      clearInterval(timer);
      cb();
    }
  }, 20);
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method) return;
  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    return send({ id, result: { userAgent: "mock-issue11", capabilities: {} } });
  }
  if (method === "config/read") {
    return send({ id, result: { config: {} } });
  }
  if (method === "model/list") {
    return send({ id, result: { data: [{ id: "mock-model", displayName: "Mock", isDefault: true, supportedReasoningEfforts: ["high"] }] } });
  }
  if (method === "thread/start") {
    const tid = "th-i11-" + (++threadSeq);
    return send({ id, result: { thread: { id: tid, cwd: params.cwd || process.cwd() }, model: "mock-model" } });
  }
  if (method === "turn/start") {
    const tid = params.threadId;
    const turnId = "turn-i11-" + (++turnSeq);
    const prompt = params.input?.[0]?.text || "";
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: tid, turn: { id: turnId, status: "inProgress" } } });

    setTimeout(() => {
      if (prompt === "LONG_COMPLETED") {
        const full = "中".repeat(3000) + "🚀END";
        emitAgent(tid, turnId, "item-c1", "commentary", "中间进度说明");
        emitAgent(tid, turnId, "item-f1", "final_answer", full);
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      } else if (prompt === "LONG_INTERRUPTED") {
        const full = "I".repeat(2800);
        emitAgent(tid, turnId, "item-i1", "commentary", full);
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "interrupted" } } });
      } else if (prompt === "LONG_ERROR_MSG") {
        const full = "E".repeat(2750);
        emitAgent(tid, turnId, "item-e1", "commentary", full);
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "failed", error: { message: "boom" } } } });
      } else if (prompt === "LONG_ERROR_TEXT_ONLY") {
        const longErr = "X".repeat(1500);
        emitAgent(tid, turnId, "item-e2", "commentary", "short context");
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "failed", error: { message: longErr } } } });
      } else if (prompt === "SHORT_LITERAL_MARKER") {
        const text = "Here is a short note quoting\\n...[truncated 10 chars; see thread log file for full text] literally.";
        emitAgent(tid, turnId, "item-m1", "final_answer", text);
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      } else if (prompt === "LONG_SUPERVISOR_MSG_THEN_SHORT_COMPLETE") {
        const longPing = "P".repeat(2900);
        send({ id: ++reqSeq, method: "item/tool/call", params: { threadId: tid, turnId, tool: "message_supervisor", arguments: { message: longPing, wait_for_reply: false } } });
        setTimeout(() => {
          emitAgent(tid, turnId, "item-s1", "final_answer", "short done");
          send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
        }, 40);
      } else if (prompt === "LONG_SUPERVISOR_QUESTION") {
        const longQ = "Q".repeat(2850);
        send({ id: ++reqSeq, method: "item/tool/call", params: { threadId: tid, turnId, tool: "message_supervisor", arguments: { message: longQ, wait_for_reply: true } } });
      } else if (prompt === "LONG_SUPERVISOR_QUESTION_CN") {
        const longQ = "问".repeat(2850);
        send({ id: ++reqSeq, method: "item/tool/call", params: { threadId: tid, turnId, tool: "message_supervisor", arguments: { message: longQ, wait_for_reply: true } } });
      } else if (prompt === "CURSOR_GAP_WITH_LONG_QUESTION") {
        // Flood > 500 info events so cursor=0 triggers cursor_gap, then ask a truncated supervisor_question
        for (let k = 0; k < 520; k++) {
          send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "commandExecution", id: "cmd-" + k, command: "echo " + k, exitCode: 0 } } });
        }
        const longQ = "G".repeat(2900);
        send({ id: ++reqSeq, method: "item/tool/call", params: { threadId: tid, turnId, tool: "message_supervisor", arguments: { message: longQ, wait_for_reply: true } } });
      } else if (prompt === "INBOX_BUDGET_DOWNGRADE_6000") {
        // 6000 Chinese chars (18,000 UTF-8 bytes before truncation; ~7,560 bytes after 2500-char inline truncation)
        // plus 20 long file paths + pending long supervisor_question on sibling thread triggers 16 KiB single-item downgrade
        const changes = [];
        for (let f = 0; f < 20; f++) {
          changes.push({ path: "/very/long/project/path/segment_" + f + "_" + "x".repeat(160) + ".mjs" });
        }
        send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "fileChange", id: "fc-1", status: "completed", changes } } });
        emitAgent(tid, turnId, "item-6k", "final_answer", "汉".repeat(6000));
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      } else if (prompt === "INBOX_BUDGET_DOWNGRADE_2501") {
        const changes = [];
        for (let f = 0; f < 20; f++) {
          changes.push({ path: "/very/long/project/path/seg2501_" + f + "_" + "y".repeat(160) + ".mjs" });
        }
        send({ method: "item/completed", params: { threadId: tid, turnId, item: { type: "fileChange", id: "fc-2501", status: "completed", changes } } });
        emitAgent(tid, turnId, "item-2501", "final_answer", "字".repeat(2501));
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      } else if (prompt === "BATCHED_AGENT_MESSAGES") {
        const longC = "C".repeat(2700);
        emitAgent(tid, turnId, "item-b1", "commentary", longC);
        emitAgent(tid, turnId, "item-b2", "commentary", "short follow-up commentary");
        fs.writeFileSync(path.join(SIGNAL_DIR, "batch-emitted.flag"), "1");
        waitForSignal("batch-release.flag", () => {
          emitAgent(tid, turnId, "item-bf", "final_answer", "final");
          send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
        });
      } else if (prompt === "APPROVAL_WITH_LONG_SUPERVISOR_MSG") {
        const longPing = "M".repeat(2800);
        send({ id: ++reqSeq, method: "item/tool/call", params: { threadId: tid, turnId, tool: "message_supervisor", arguments: { message: longPing, wait_for_reply: false } } });
        setTimeout(() => {
          send({ id: ++reqSeq, method: "item/commandExecution/requestApproval", params: { threadId: tid, turnId, command: "echo hi", cwd: process.cwd() } });
        }, 40);
      } else if (prompt === "CRASH_MID_TURN") {
        emitAgent(tid, turnId, "item-cr", "commentary", "about to crash");
        fs.writeFileSync(path.join(SIGNAL_DIR, "crash-ready.flag"), "1");
        waitForSignal("crash-now.flag", () => {
          process.exit(1);
        });
      } else {
        emitAgent(tid, turnId, "item-ok", "final_answer", "ok: " + prompt);
        send({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }
    }, 30);
    return;
  }
  send({ id, result: {} });
});
`;
  fs.writeFileSync(path.join(mockDir, "app-server"), script, "utf8");
  return mockDir;
}

function startDaemon(stateDir, mockDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [DAEMON], {
      cwd: mockDir,
      env: buildIsolatedEnv(stateDir),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let buf = "";
    let errBuf = "";
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      reject(new Error(`Daemon startup timeout. stdout=${buf} stderr=${errBuf}`));
    }, 10_000);
    proc.stdout.on("data", (c) => {
      buf += c.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        try {
          resolve({ proc, info: JSON.parse(buf.slice(0, nl)) });
        } catch {
          reject(new Error(`Bad ready JSON: ${buf}`));
        }
      }
    });
    proc.stderr.on("data", (c) => (errBuf += c.toString("utf8")));
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Daemon exited early code=${code} stdout=${buf} stderr=${errBuf}`));
    });
  });
}

async function stopDaemon(stateDir, proc, mockDir) {
  try { runCtl(stateDir, ["stop"], { cwd: mockDir }); } catch {}
  await new Promise((resolve) => {
    if (proc.exitCode !== null) return resolve();
    const t = setTimeout(() => {
      try { proc.kill(); } catch {}
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for signal file ${filePath}`);
}

async function waitForFileGone(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for flag removal ${filePath}`);
}

function convFlagKey(conversationId) {
  return crypto.createHash("sha256").update(String(conversationId)).digest("hex").slice(0, 32);
}

test("sliceByCodePoints handles ASCII, emoji/CJK Ext-B surrogate pairs, limit=0, EOF, and past-EOF in O(1) space", () => {
  const sample = "A🚀中𠀀Z"; // 5 code points, 7 UTF-16 code units
  assert.deepEqual(sliceByCodePoints(sample, 0, 2), {
    text: "A🚀",
    totalLength: 5,
    returnedLength: 2,
    hasMore: true,
    nextOffset: 2,
  });
  assert.deepEqual(sliceByCodePoints(sample, 2, 2), {
    text: "中𠀀",
    totalLength: 5,
    returnedLength: 2,
    hasMore: true,
    nextOffset: 4,
  });
  assert.deepEqual(sliceByCodePoints(sample, 4, 10), {
    text: "Z",
    totalLength: 5,
    returnedLength: 1,
    hasMore: false,
    nextOffset: null,
  });
  assert.deepEqual(sliceByCodePoints(sample, 5, 10), {
    text: "",
    totalLength: 5,
    returnedLength: 0,
    hasMore: false,
    nextOffset: null,
  });
  assert.deepEqual(sliceByCodePoints(sample, 99, 10), {
    text: "",
    totalLength: 5,
    returnedLength: 0,
    hasMore: false,
    nextOffset: null,
  });
  assert.deepEqual(sliceByCodePoints("hello", 0, 0), {
    text: "",
    totalLength: 5,
    returnedLength: 0,
    hasMore: true,
    nextOffset: 0,
  });
});

test("verifyPathAncestorsClean rejects invalid/drive-relative/ADS segments, file ancestors, non-dir segments, and junctions/symlinks", () => {
  const dir = makeTempDir("fs-sec");
  try {
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });

    // Invalid relative segments (drive-relative, ADS, traversal, control chars, trailing dot/space)
    for (const bad of ["", ".", "..", "D:evil", "C:evil", "file:ads", "a/b", "a\\b", "bad\nseg", "bad.", "bad "]) {
      assert.throws(() => verifyPathAncestorsClean(stateDir, bad), /Invalid relative path segment/);
    }

    // L2: Regular file as an ancestor of stateDir itself must be rejected
    const fileAncestor = path.join(dir, "plain-file");
    fs.writeFileSync(fileAncestor, "not-a-dir", "utf8");
    assert.throws(
      () => verifyPathAncestorsClean(path.join(fileAncestor, "nested-state"), "logs", "th-1.jsonl"),
      /not a directory|ENOTDIR/i
    );

    // Intermediate segment is a regular file instead of directory
    const stateWithFileLogs = path.join(dir, "state-file-logs");
    fs.mkdirSync(stateWithFileLogs, { recursive: true });
    fs.writeFileSync(path.join(stateWithFileLogs, "logs"), "not-a-dir", "utf8");
    assert.throws(() => verifyPathAncestorsClean(stateWithFileLogs, "logs", "th-1.jsonl"), /not a directory/i);

    // Real NTFS junction on Windows (works without admin/Developer Mode) or symlink on POSIX on `logs`
    const stateWithJunction = path.join(dir, "state-junction");
    const outsideLogs = path.join(dir, "outside-logs");
    fs.mkdirSync(stateWithJunction, { recursive: true });
    fs.mkdirSync(outsideLogs, { recursive: true });
    fs.writeFileSync(path.join(outsideLogs, "th-j.jsonl"), JSON.stringify({ kind: "event:turn_started", turnId: "t1" }) + "\n", "utf8");
    const logsLink = path.join(stateWithJunction, "logs");
    fs.symlinkSync(outsideLogs, logsLink, IS_WIN ? "junction" : "dir");
    assert.throws(() => verifyPathAncestorsClean(stateWithJunction, "logs", "th-j.jsonl"), /ReparsePoint|symlink/i);
    const jRes = runCtl(stateWithJunction, ["result", "th-j"], { expectFail: true }).data;
    assert.equal(jRes.code, "UNSAFE_LOG_PATH");

    // M4-1: Directory literally named "ReparsePoint-test" must NOT trigger false-positive UNSAFE_PATH
    const rpNamedState = path.join(dir, "ReparsePoint-test");
    writeLog(rpNamedState, "th-rpname", [
      { kind: "event:turn_started", turnId: "tr1" },
      { kind: "agentMessage_full", turnId: "tr1", phase: "final_answer", text: "safe dir name" },
      { kind: "event:turn_completed", turnId: "tr1", data: { status: "completed" } },
    ]);
    assert.equal(runCtl(rpNamedState, ["result", "th-rpname"]).data.text, "safe dir name");

    // M4-2: POSIX dangling ancestor symlink must throw code=UNSAFE_PATH (not ENOENT) even when tested on Windows
    const origLstat = fs.lstatSync;
    const origRealpath = fs.realpathSync;
    try {
      const fakeRoot = path.resolve(fs.realpathSync(dir), "fake-dangling-parent", "state");
      const fakeParent = path.dirname(fakeRoot);
      fs.lstatSync = (p, opts) => {
        if (path.resolve(String(p)) === fakeParent) {
          return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
        }
        return origLstat(p, opts);
      };
      fs.realpathSync = (p) => {
        if (path.resolve(String(p)) === fakeParent) {
          throw Object.assign(new Error("dangling target"), { code: "ENOENT" });
        }
        return origRealpath(p);
      };
      assert.throws(
        () => validateAndCanonicalizePosixStatePath(fakeRoot),
        (err) => err.code === "UNSAFE_PATH"
      );
    } finally {
      fs.lstatSync = origLstat;
      fs.realpathSync = origRealpath;
    }

    // Non-system ancestor symlink/junction ABOVE stateDir must also be rejected
    const realParent = path.join(dir, "real-parent");
    fs.mkdirSync(path.join(realParent, "state"), { recursive: true });
    const linkParent = path.join(dir, "link-parent");
    fs.symlinkSync(realParent, linkParent, IS_WIN ? "junction" : "dir");
    assert.throws(
      () => verifyPathAncestorsClean(path.join(linkParent, "state"), "logs", "th-1.jsonl"),
      /ReparsePoint|symlink/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readThreadResult & codex-ctl result handle multi-turn, early requests (H1), TOCTOU (H2), detached errors (H3), contracts (M3/M4/L1), and security offline", async () => {
  const dir = makeTempDir("result-unit");
  try {
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });

    // M4: When logs/ directory itself does not exist yet, LOG_NOT_FOUND still includes canonical logPath
    const noLogsDirRes = runCtl(stateDir, ["result", "th-no-logs-dir"], { expectFail: true }).data;
    assert.equal(noLogsDirRes.code, "LOG_NOT_FOUND");
    assert.equal(noLogsDirRes.threadId, "th-no-logs-dir");
    assert.equal(noLogsDirRes.logPath, path.join(canonicalPath(stateDir), "logs", "th-no-logs-dir.jsonl"));

    // 1. Multi-turn happy path with emoji/CJK pagination + uncommitted prompt ignored + corrupt trailing line
    const fullTurn1 = "第一轮最终答复".repeat(20);
    const fullTurn2 = "前缀🚀" + "测试𠀀".repeat(10) + "结尾";
    const logPath = writeLog(
      stateDir,
      "th-multi",
      [
        { kind: "thread_meta", action: "start" },
        { kind: "supervisor_prompt", turnId: "t1", committed: true, prompt: "p1" },
        { kind: "event:turn_started", turnId: "t1", data: { turnId: "t1" } },
        { kind: "agentMessage_full", turnId: "t1", itemId: "m1c", phase: "commentary", text: "中间说明1" },
        { kind: "agentMessage_full", turnId: "t1", itemId: "m1f", phase: "final_answer", text: fullTurn1 },
        { kind: "agentMessage_full", turnId: "t1", itemId: "m1empty", phase: "final_answer", text: "   " },
        { kind: "event:turn_completed", turnId: "t1", data: { status: "completed" } },
        { kind: "supervisor_prompt", turnId: "t-phantom", committed: false, prompt: "rejected" },
        { kind: "event:turn_started", turnId: "t2", data: { turnId: "t2" } },
        { kind: "agentMessage_full", turnId: "t2", itemId: "m2c", phase: "commentary", text: "中间说明2" },
        { kind: "agentMessage_full", turnId: "t2", itemId: "m2f", phase: "final_answer", text: fullTurn2 },
        { kind: "event:turn_completed", turnId: "t2", data: { status: "completed" } },
        { kind: "event:daemon_error", turnId: "t2", data: { message: "idle waiter disconnect" } },
      ],
      { trailingRaw: '{"kind":"partial_concurrent_append' }
    );

    const cliPage1 = runCtl(stateDir, ["result", "th-multi", "--offset", "0", "--limit", "10"]).data;
    assert.equal(fs.existsSync(path.join(stateDir, "daemon.json")), false, "result must stay strictly offline");
    assert.equal(cliPage1.turnId, "t2");
    assert.equal(cliPage1.turnStatus, "completed");
    assert.equal(cliPage1.phase, "final_answer");
    assert.equal(cliPage1.itemId, "m2f");
    assert.equal(cliPage1.returnedLength, 10);
    assert.equal(cliPage1.hasMore, true);
    assert.equal(cliPage1.nextOffset, 10);
    assert.equal(cliPage1.logPath, canonicalPath(logPath));

    let assembled = cliPage1.text;
    let next = cliPage1.nextOffset;
    while (next !== null) {
      const p = runCtl(stateDir, ["result", "th-multi", "--turn-id", cliPage1.turnId, "--offset", String(next), "--limit", "10"]).data;
      assembled += p.text;
      next = p.nextOffset;
    }
    assert.equal(assembled, fullTurn2);

    const hist = runCtl(stateDir, ["result", "th-multi", "--turn-id", "t1"]).data;
    assert.equal(hist.turnId, "t1");
    assert.equal(hist.text, fullTurn1);
    assert.equal(hist.hasMore, false);
    assert.equal(hist.nextOffset, null);

    // H1: Early server requests arriving BEFORE turn_started (approval_request, supervisor_question, user_input_request, supervisor_message)
    for (const [tag, reqKind] of [
      ["appr", "event:approval_request"],
      ["supq", "event:supervisor_question"],
      ["uinput", "event:user_input_request"],
      ["supm", "event:supervisor_message"],
    ]) {
      writeLog(stateDir, `th-early-${tag}-run`, [
        { kind: "agentMessage_full", turnId: "A", itemId: "mA", phase: "final_answer", text: "old" },
        { kind: "event:turn_completed", turnId: "A", data: { status: "completed" } },
        { kind: reqKind, turnId: "B", data: {} },
      ]);
      const inProg = runCtl(stateDir, ["result", `th-early-${tag}-run`], { expectFail: true }).data;
      assert.equal(inProg.code, "TURN_IN_PROGRESS", `${reqKind} must create turn B as running`);
      assert.equal(inProg.turnId, "B");

      writeLog(stateDir, `th-early-${tag}-err`, [
        { kind: "agentMessage_full", turnId: "A", itemId: "mA", phase: "final_answer", text: "old" },
        { kind: "event:turn_completed", turnId: "A", data: { status: "completed" } },
        { kind: reqKind, turnId: "B", data: {} },
        { kind: "event:daemon_error", turnId: "B", data: { message: "app-server closed" } },
      ]);
      const errB = runCtl(stateDir, ["result", `th-early-${tag}-err`], { expectFail: true }).data;
      assert.equal(errB.code, "TURN_NOT_COMPLETED", `${reqKind} + daemon_error must never fall back to A`);
      assert.equal(errB.turnId, "B");
      assert.equal(errB.turnStatus, "daemon_error");
      assert.equal(errB.turnError, "app-server closed");

      const explicitB = runCtl(stateDir, ["result", `th-early-${tag}-err`, "--turn-id", "B"], { expectFail: true }).data;
      assert.equal(explicitB.code, "TURN_NOT_COMPLETED");
      const explicitA = runCtl(stateDir, ["result", `th-early-${tag}-err`, "--turn-id", "A"]).data;
      assert.equal(explicitA.text, "old");
    }

    // 2. Latest turn failed -> MUST reject instead of returning t1; explicit --turn-id t1 still succeeds
    const failedLog = writeLog(stateDir, "th-failed", [
      { kind: "event:turn_started", turnId: "t1" },
      { kind: "agentMessage_full", turnId: "t1", itemId: "m1", phase: "final_answer", text: "Turn 1 OK" },
      { kind: "event:turn_completed", turnId: "t1", data: { status: "completed" } },
      { kind: "event:turn_started", turnId: "t2" },
      { kind: "agentMessage_full", turnId: "t2", itemId: "m2c", phase: "commentary", text: "working..." },
      { kind: "event:turn_error", turnId: "t2", data: { status: "failed", error: { message: "upstream crash" } } },
    ]);
    const failLatest = runCtl(stateDir, ["result", "th-failed"], { expectFail: true }).data;
    assert.equal(failLatest.code, "TURN_NOT_COMPLETED");
    assert.equal(failLatest.turnId, "t2");
    assert.equal(failLatest.turnStatus, "failed");
    assert.equal(failLatest.turnError, "upstream crash");
    assert.equal(failLatest.logPath, canonicalPath(failedLog));
    const t1Ok = runCtl(stateDir, ["result", "th-failed", "--turn-id", "t1"]).data;
    assert.equal(t1Ok.text, "Turn 1 OK");

    // 3. Interrupted, running, daemon_error with null turnId
    writeLog(stateDir, "th-interrupted", [
      { kind: "event:turn_started", turnId: "t1" },
      { kind: "agentMessage_full", turnId: "t1", itemId: "m1", phase: "final_answer", text: "Old final" },
      { kind: "event:turn_completed", turnId: "t1", data: { status: "completed" } },
      { kind: "event:turn_started", turnId: "t2" },
      { kind: "agentMessage_full", turnId: "t2", itemId: "m2", phase: "commentary", text: "partial" },
      { kind: "event:turn_completed", turnId: "t2", data: { status: "interrupted" } },
    ]);
    const intr = runCtl(stateDir, ["result", "th-interrupted"], { expectFail: true }).data;
    assert.equal(intr.code, "TURN_NOT_COMPLETED");
    assert.equal(intr.turnId, "t2");
    assert.equal(intr.turnStatus, "interrupted");
    assert.ok(intr.logPath);

    writeLog(stateDir, "th-running", [
      { kind: "event:turn_started", turnId: "t1" },
      { kind: "agentMessage_full", turnId: "t1", itemId: "m1", phase: "final_answer", text: "Done 1" },
      { kind: "event:turn_completed", turnId: "t1", data: { status: "completed" } },
      { kind: "event:turn_started", turnId: "t2" },
      { kind: "agentMessage_full", turnId: "t2", itemId: "m2", phase: "commentary", text: "still running" },
    ]);
    const runningErr = runCtl(stateDir, ["result", "th-running"], { expectFail: true }).data;
    assert.equal(runningErr.code, "TURN_IN_PROGRESS");
    assert.equal(runningErr.turnId, "t2");

    writeLog(stateDir, "th-daemon-err", [
      { kind: "event:turn_started", turnId: "t1" },
      { kind: "agentMessage_full", turnId: "t1", itemId: "m1", phase: "commentary", text: "mid-run" },
      { kind: "event:daemon_error", turnId: null, data: { message: "app-server exited unexpectedly" } },
    ]);
    const dErr = runCtl(stateDir, ["result", "th-daemon-err"], { expectFail: true }).data;
    assert.equal(dErr.code, "TURN_NOT_COMPLETED");
    assert.equal(dErr.turnStatus, "daemon_error");
    assert.equal(dErr.turnError, "app-server exited unexpectedly");

    // 4. Commentary-only, final_answer invalidated by trailing commentary, plan_item-only, legacy unphased
    writeLog(stateDir, "th-commentary", [
      { kind: "event:turn_started", turnId: "t-only-c" },
      { kind: "agentMessage_full", turnId: "t-only-c", itemId: "mc", phase: "commentary", text: "only progress" },
      { kind: "event:turn_completed", turnId: "t-only-c", data: { status: "completed" } },
      { kind: "event:turn_started", turnId: "t-steered" },
      { kind: "agentMessage_full", turnId: "t-steered", itemId: "mf", phase: "final_answer", text: "stale pre-steer" },
      { kind: "agentMessage_full", turnId: "t-steered", itemId: "mc2", phase: "commentary", text: "post-steer commentary" },
      { kind: "event:turn_completed", turnId: "t-steered", data: { status: "completed" } },
      { kind: "event:turn_started", turnId: "t-plan" },
      { kind: "plan_item", turnId: "t-plan", text: "1. Step A\n2. Step B" },
      { kind: "event:turn_completed", turnId: "t-plan", data: { status: "completed" } },
    ]);
    const cOnly = runCtl(stateDir, ["result", "th-commentary", "--turn-id", "t-only-c"], { expectFail: true }).data;
    assert.equal(cOnly.code, "NO_FINAL_ANSWER");
    assert.equal(cOnly.commentaryCount, 1);

    const steered = runCtl(stateDir, ["result", "th-commentary", "--turn-id", "t-steered"], { expectFail: true }).data;
    assert.equal(steered.code, "NO_FINAL_ANSWER");

    const planOnly = runCtl(stateDir, ["result", "th-commentary", "--turn-id", "t-plan"], { expectFail: true }).data;
    assert.equal(planOnly.code, "NO_FINAL_ANSWER");
    assert.equal(planOnly.hasPlan, true);

    writeLog(stateDir, "th-legacy", [
      { kind: "event:turn_started", turnId: "t-leg" },
      { kind: "agentMessage_full", turnId: "t-leg", itemId: "m-leg", phase: null, text: "Legacy full answer" },
      { kind: "event:turn_completed", turnId: "t-leg", data: { status: "completed" } },
    ]);
    const leg = runCtl(stateDir, ["result", "th-legacy"]).data;
    assert.equal(leg.phase, null);
    assert.equal(leg.text, "Legacy full answer");

    // 5. CLI error JSON contract (including M3 missing-value flags at EOF and before another option)
    for (const [args, expectedCode] of [
      [["result", "th-legacy", "--offset", "-1"], "INVALID_OFFSET"],
      [["result", "th-legacy", "--offset", "abc"], "INVALID_OFFSET"],
      [["result", "th-legacy", "--offset"], "INVALID_OFFSET"],
      [["result", "th-legacy", "--offset", "--limit", "6"], "INVALID_OFFSET"],
      [["result", "th-legacy", "--limit", "0"], "INVALID_LIMIT"],
      [["result", "th-legacy", "--limit", "200001"], "INVALID_LIMIT"],
      [["result", "th-legacy", "--limit"], "INVALID_LIMIT"],
      [["result", "th-legacy", "--turn-id", ""], "INVALID_TURN_ID"],
      [["result", "th-legacy", "--turn-id"], "INVALID_TURN_ID"],
      [["result", "th-legacy", "--turn-id", "--offset", "1"], "INVALID_TURN_ID"],
    ]) {
      const r = runCtl(stateDir, args, { expectFail: true }).data;
      assert.equal(r.code, expectedCode, `args=${args.join(" ")} got ${JSON.stringify(r)}`);
      assert.equal(r.threadId, "th-legacy");
    }

    // L1: maxLineBytes > MAX_LOG_LINE_BYTES must be rejected
    await assert.rejects(
      () => readThreadResult({ stateDir, threadId: "th-legacy", maxLineBytes: MAX_LOG_LINE_BYTES + 1 }),
      (err) => err.details?.code === "INVALID_LIMIT"
    );

    // H3: 32 turns of 1 MiB error texts must detach prefixes and release prior turns' errors
    // (real --expose-gc heap check sampled at first EOF read while `turns` Map is still live on stack!)
    const bigErrRecords = [];
    for (let k = 0; k < 32; k++) {
      bigErrRecords.push({ kind: "event:turn_started", turnId: `te-${k}` });
      bigErrRecords.push({
        kind: "event:turn_error",
        turnId: `te-${k}`,
        data: { status: "failed", error: { message: `ERR${k}_` + "E".repeat(1024 * 1024) } },
      });
    }
    writeLog(stateDir, "th-big-errs", bigErrRecords);
    const gcProbe = spawnSync(
      process.execPath,
      [
        "--expose-gc",
        "--input-type=module",
        "-e",
        `import fs from "node:fs";
         import { readThreadResult } from ${JSON.stringify(new URL("../lib/thread-result.mjs", import.meta.url).href)};
         global.gc();
         const before = process.memoryUsage().heapUsed;
         let duringDelta = null;
         const origOpen = fs.promises.open;
         fs.promises.open = async (...args) => {
           const h = await origOpen(...args);
           const origRead = h.read.bind(h);
           h.read = async (...rArgs) => {
             const res = await origRead(...rArgs);
             if (res.bytesRead === 0 && duringDelta === null) {
               global.gc();
               duringDelta = process.memoryUsage().heapUsed - before;
             }
             return res;
           };
           return h;
         };
         let caught = null;
         try { await readThreadResult({ stateDir: ${JSON.stringify(stateDir)}, threadId: "th-big-errs" }); } catch (e) { caught = e; }
         console.log(JSON.stringify({ code: caught?.details?.code, turnId: caught?.details?.turnId, len: caught?.details?.turnError?.length, duringDelta }));`,
      ],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 }
    );
    assert.equal(gcProbe.status, 0, `gcProbe failed: ${gcProbe.stderr}`);
    const gcData = JSON.parse(gcProbe.stdout.trim());
    assert.equal(gcData.code, "TURN_NOT_COMPLETED");
    assert.equal(gcData.turnId, "te-31");
    assert.equal(gcData.len, 503);
    assert.equal(typeof gcData.duringDelta, "number");
    assert.ok(gcData.duringDelta < 8 * 1024 * 1024, `Expected live-Map post-GC heap delta < 8 MiB, got ${gcData.duringDelta} bytes`);

    // Empty daemon_error data object must NOT produce "{}" as turnError
    writeLog(stateDir, "th-empty-derr", [
      { kind: "event:turn_started", turnId: "t1" },
      { kind: "event:daemon_error", turnId: "t1", data: {} },
    ]);
    const emptyDErr = runCtl(stateDir, ["result", "th-empty-derr"], { expectFail: true }).data;
    assert.equal(emptyDErr.code, "TURN_NOT_COMPLETED");
    assert.equal(emptyDErr.turnStatus, "daemon_error");
    assert.equal(emptyDErr.turnError, undefined);

    // Missing turn, empty log, missing log, path traversal, Windows reserved name
    assert.equal(runCtl(stateDir, ["result", "th-legacy", "--turn-id", "nope"], { expectFail: true }).data.code, "TURN_NOT_FOUND");
    writeLog(stateDir, "th-empty", [{ kind: "thread_meta", action: "start" }]);
    assert.equal(runCtl(stateDir, ["result", "th-empty"], { expectFail: true }).data.code, "NO_TURNS");
    const noLog = runCtl(stateDir, ["result", "th-does-not-exist"], { expectFail: true }).data;
    assert.equal(noLog.code, "LOG_NOT_FOUND");
    assert.ok(noLog.logPath);
    assert.equal(runCtl(stateDir, ["result", "../escape"], { expectFail: true }).data.code, "INVALID_THREAD_ID");
    if (IS_WIN) {
      assert.equal(runCtl(stateDir, ["result", "CON"], { expectFail: true }).data.code, "INVALID_THREAD_ID");
    }

    // Exact 64 KiB (65536-byte) chunk-boundary UTF-8 straddle + CRLF + valid JSON at EOF without trailing \n
    const logsDir = path.join(stateDir, "logs");
    const crlfChunkLog = path.join(logsDir, "th-chunk-boundary.jsonl");
    const line1 = JSON.stringify({ kind: "event:turn_started", turnId: "tc1" });
    const line2Prefix = '{"kind":"agentMessage_full","turnId":"tc1","itemId":"mc1","phase":"final_answer","text":"';
    const prefixBytes = Buffer.byteLength(`${line1}\r\n${line2Prefix}`, "utf8");
    const padCount = 65_535 - prefixBytes;
    const chunkText = "A".repeat(padCount) + "中🚀𠀀" + "B".repeat(200);
    const line2 = JSON.stringify({ kind: "agentMessage_full", turnId: "tc1", itemId: "mc1", phase: "final_answer", text: chunkText });
    const line3 = JSON.stringify({ kind: "event:turn_completed", turnId: "tc1", data: { status: "completed" } });
    fs.writeFileSync(crlfChunkLog, `${line1}\r\n${line2}\r\n${line3}`, "utf8");
    const chunkRes = await readThreadResult({ stateDir, threadId: "th-chunk-boundary", offset: padCount - 2, limit: 10 });
    assert.equal(chunkRes.text, "AA中🚀𠀀BBBBB");
    assert.equal(chunkRes.hasMore, true);

    // Exact maxLineBytes with \r\n succeeds; maxLineBytes - 1 fails with LOG_LINE_TOO_LARGE
    const exactLine = JSON.stringify({ kind: "event:turn_started", turnId: "te1" });
    const exactMsg = JSON.stringify({ kind: "agentMessage_full", turnId: "te1", phase: "final_answer", text: "X".repeat(120) });
    const exactDone = JSON.stringify({ kind: "event:turn_completed", turnId: "te1", data: { status: "completed" } });
    fs.writeFileSync(path.join(logsDir, "th-exact-cap.jsonl"), `${exactLine}\r\n${exactMsg}\r\n${exactDone}\r\n`, "utf8");
    const exactBytes = Buffer.byteLength(exactMsg, "utf8");
    const exactOk = await readThreadResult({ stateDir, threadId: "th-exact-cap", maxLineBytes: exactBytes });
    assert.equal(exactOk.text, "X".repeat(120));
    await assert.rejects(
      () => readThreadResult({ stateDir, threadId: "th-exact-cap", maxLineBytes: exactBytes - 1 }),
      (err) => err.details?.code === "LOG_LINE_TOO_LARGE" && Boolean(err.details?.logPath)
    );

    // H2 & M4: Fault-injection tests for leaf ino swap, intermediate logsDir ino swap, and open() EACCES
    const origLstatSync = fs.lstatSync;
    const origOpen = fs.promises.open;
    try {
      // H2a: Leaf file ino changes between pre-open lstat and handle.stat (must reject on BOTH Windows & POSIX!)
      fs.promises.open = async (...args) => {
        const h = await origOpen(...args);
        const origStat = h.stat.bind(h);
        h.stat = async (opts) => {
          const st = await origStat(opts);
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: st.ino + 1n });
        };
        return h;
      };
      await assert.rejects(
        () => readThreadResult({ stateDir, threadId: "th-legacy" }),
        (err) => err.details?.code === "UNSAFE_LOG_PATH" && Boolean(err.details?.logPath)
      );

      // H2b: Intermediate logsDir ino changes between pre-open and post-open lstat
      fs.promises.open = origOpen;
      let logsDirSeen = 0;
      const canonLogsDir = path.join(canonicalPath(stateDir), "logs");
      fs.lstatSync = (p, opts) => {
        const st = origLstatSync(p, opts);
        if (opts?.bigint && path.resolve(String(p)) === path.resolve(canonLogsDir)) {
          logsDirSeen += 1;
          if (logsDirSeen >= 2) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: st.ino + 99n });
          }
        }
        return st;
      };
      await assert.rejects(
        () => readThreadResult({ stateDir, threadId: "th-legacy" }),
        (err) => err.details?.code === "UNSAFE_LOG_PATH" && Boolean(err.details?.logPath)
      );

      // M4: Unexpected EACCES from open() returns structured LOG_READ_ERROR + logPath + errno
      fs.lstatSync = origLstatSync;
      fs.promises.open = async () => {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      };
      await assert.rejects(
        () => readThreadResult({ stateDir, threadId: "th-legacy" }),
        (err) => err.details?.code === "LOG_READ_ERROR" && err.details?.errno === "EACCES" && Boolean(err.details?.logPath)
      );

      // M4: Precheck phase EACCES and EIO on leaf/parent lstat must also return LOG_READ_ERROR + errno + logPath
      fs.promises.open = origOpen;
      const canonLegacyLog = path.join(canonicalPath(stateDir), "logs", "th-legacy.jsonl");
      for (const errnoCode of ["EACCES", "EIO"]) {
        fs.lstatSync = (p, opts) => {
          if (path.resolve(String(p)) === path.resolve(canonLegacyLog)) {
            throw Object.assign(new Error(`injected ${errnoCode}`), { code: errnoCode });
          }
          return origLstatSync(p, opts);
        };
        await assert.rejects(
          () => readThreadResult({ stateDir, threadId: "th-legacy" }),
          (err) => err.details?.code === "LOG_READ_ERROR" && err.details?.errno === errnoCode && Boolean(err.details?.logPath)
        );
      }

      // H2c: Ancestor directory above stateDir swapped AFTER first precheck and BEFORE lstatIdentity
      // (so all pre/post lstatIdentity & fstat match inside altParent — ONLY post-open verifyPathAncestorsClean catches it!)
      fs.lstatSync = origLstatSync;
      fs.promises.open = origOpen;
      const nestedParent = path.join(dir, "swap-parent");
      const nestedState = path.join(nestedParent, "state");
      const altParent = path.join(dir, "alt-parent");
      const altState = path.join(altParent, "state");
      writeLog(nestedState, "th-anc", [
        { kind: "event:turn_started", turnId: "ta1" },
        { kind: "agentMessage_full", turnId: "ta1", phase: "final_answer", text: "original" },
        { kind: "event:turn_completed", turnId: "ta1", data: { status: "completed" } },
      ]);
      writeLog(altState, "th-anc", [
        { kind: "event:turn_started", turnId: "ta1" },
        { kind: "agentMessage_full", turnId: "ta1", phase: "final_answer", text: "swapped" },
        { kind: "event:turn_completed", turnId: "ta1", data: { status: "completed" } },
      ]);
      let didSwapAncestor = false;
      const canonNestedState = canonicalPath(nestedState);
      fs.lstatSync = (p, opts) => {
        if (!didSwapAncestor && opts?.bigint && path.resolve(String(p)) === path.resolve(canonNestedState)) {
          didSwapAncestor = true;
          const movedAside = path.join(dir, "swap-parent-orig");
          fs.renameSync(nestedParent, movedAside);
          fs.symlinkSync(altParent, nestedParent, IS_WIN ? "junction" : "dir");
        }
        return origLstatSync(p, opts);
      };
      await assert.rejects(
        () => readThreadResult({ stateDir: nestedState, threadId: "th-anc" }),
        (err) => err.details?.code === "UNSAFE_LOG_PATH" && Boolean(err.details?.logPath)
      );
      assert.equal(didSwapAncestor, true, "ancestor swap hook must have fired");
      fs.lstatSync = origLstatSync;

      // M4-2: POSIX dangling ancestor symlink must throw UNSAFE_PATH (not ENOENT / LOG_NOT_FOUND)
      if (!IS_WIN) {
        const danglingParent = path.join(dir, "dangling-parent");
        fs.symlinkSync(path.join(dir, "nonexistent-target"), danglingParent);
        const dangRes = runCtl(path.join(danglingParent, "state"), ["result", "th-legacy"], { expectFail: true }).data;
        assert.equal(dangRes.code, "UNSAFE_LOG_PATH");
      }

      // Restored leaf-file symlink test (when OS permits file symlinks)
      const outsideLeaf = path.join(dir, "outside-leaf.jsonl");
      fs.writeFileSync(outsideLeaf, JSON.stringify({ kind: "event:turn_started", turnId: "t1" }) + "\n", "utf8");
      const symLeaf = path.join(stateDir, "logs", "th-leaf-sym.jsonl");
      let createdLeafSym = false;
      try {
        fs.symlinkSync(outsideLeaf, symLeaf, "file");
        createdLeafSym = true;
      } catch {}
      if (createdLeafSym) {
        const symLeafRes = runCtl(stateDir, ["result", "th-leaf-sym"], { expectFail: true }).data;
        assert.equal(symLeafRes.code, "UNSAFE_LOG_PATH");
      }
    } finally {
      fs.lstatSync = origLstatSync;
      fs.promises.open = origOpen;
    }

    assert.equal(DEFAULT_RESULT_LIMIT, 16_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge-daemon E2E: inbox, 16 KiB budget downgrade, cursor_gap, and wait consistently mark truncated: true with exact counts", async () => {
  const dir = makeTempDir("daemon-e2e");
  const stateDir = path.join(dir, "state");
  const signalDir = path.join(dir, "signals");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(signalDir, { recursive: true });
  const mockDir = createMockCodexDir(dir, signalDir);
  const { proc, info: daemonInfo } = await startDaemon(stateDir, mockDir);

  const ctl = (args, opts = {}) => runCtl(stateDir, args, { cwd: mockDir, ...opts });
  const ctlAsync = (args, opts = {}) => spawnCtlAsync(stateDir, args, { cwd: mockDir, ...opts });

  try {
    const conv = "conv-i11";

    const readInboxUntil = async (threadId, predicate, { noAck = false } = {}) => {
      const deadline = Date.now() + 5000;
      const args = threadId ? ["inbox", threadId] : ["inbox"];
      if (noAck) args.push("--no-ack");
      while (Date.now() < deadline) {
        const ib = ctl(args, { convId: conv }).data;
        if (predicate(ib)) return ib;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for inbox match on ${threadId || "all"}`);
    };

    // 1. LONG_COMPLETED: both inbox AND wait mark truncated: true with exact omitted count (3005 - 2500 = 505),
    //    and `codex-ctl.mjs result` recovers the exact 3004-code-point untruncated final answer!
    const s1 = ctl(["start", "--cwd", dir, "--prompt", "LONG_COMPLETED"], { convId: conv }).data;
    const ib1 = await readInboxUntil(s1.threadId, (ib) => ib.items.some((i) => i.kind === "turn_completed"));
    const item1 = ib1.items.find((i) => i.kind === "turn_completed");
    assert.equal(item1.truncated, true);
    assert.match(item1.message, /\.\.\.\[truncated 505 chars;/, "inbox must not double-truncate omitted count");
    assert.ok(ib1.threadsMeta[s1.threadId]?.logPath);

    const w1 = ctl(["wait", s1.threadId, "--after", s1.cursor], { convId: conv }).data;
    assert.equal(w1.wakeup, "turn_completed");
    assert.equal(w1.truncated, true);
    assert.ok(w1.logPath);
    assert.match(w1.message, /\.\.\.\[truncated 505 chars;/);

    const full1 = ctl(["result", s1.threadId]).data;
    assert.equal(full1.totalLength, 3004);
    assert.equal(full1.text, "中".repeat(3000) + "🚀END");

    // 2. LONG_INTERRUPTED: inbox AND wait both mark truncated: true (+ logPath on wait)
    const s2 = ctl(["start", "--cwd", dir, "--prompt", "LONG_INTERRUPTED"], { convId: conv }).data;
    const ib2 = await readInboxUntil(s2.threadId, (ib) => ib.items.some((i) => i.kind === "turn_interrupted"));
    const item2 = ib2.items.find((i) => i.kind === "turn_interrupted");
    assert.equal(item2.truncated, true);
    assert.match(item2.message, /\.\.\.\[truncated 300 chars;/);

    const w2 = ctl(["wait", s2.threadId, "--after", s2.cursor], { convId: conv }).data;
    assert.equal(w2.wakeup, "turn_interrupted");
    assert.equal(w2.truncated, true);
    assert.ok(w2.logPath);
    assert.match(w2.message, /\.\.\.\[truncated 300 chars;/);

    // 3. LONG_ERROR_MSG: inbox AND wait both mark truncated: true; M2: caught-up wait on error thread still returns error + logPath
    const s3 = ctl(["start", "--cwd", dir, "--prompt", "LONG_ERROR_MSG"], { convId: conv }).data;
    const ib3 = await readInboxUntil(s3.threadId, (ib) => ib.items.some((i) => i.kind === "turn_error"));
    const item3 = ib3.items.find((i) => i.kind === "turn_error");
    assert.equal(item3.truncated, true);
    assert.match(item3.message, /\.\.\.\[truncated 250 chars;/);

    const w3 = ctl(["wait", s3.threadId, "--after", s3.cursor], { convId: conv }).data;
    assert.equal(w3.wakeup, "turn_error");
    assert.equal(w3.truncated, true);
    assert.ok(w3.logPath);
    assert.match(w3.message, /\.\.\.\[truncated 250 chars;/);

    // M2: Wait from caught-up nextCursor on errored thread (no terminalEv) still includes error and logPath
    const w3Caught = ctl(["wait", s3.threadId, "--after", w3.nextCursor], { convId: conv }).data;
    assert.equal(w3Caught.wakeup, "turn_error");
    assert.equal(w3Caught.error, "boom");
    assert.ok(w3Caught.logPath);

    // 4. LONG_ERROR_TEXT_ONLY (>1200 char error, short lastMessage): inbox marks truncated: true, wait delivers full error
    const s4 = ctl(["start", "--cwd", dir, "--prompt", "LONG_ERROR_TEXT_ONLY"], { convId: conv }).data;
    const ib4 = await readInboxUntil(s4.threadId, (ib) => ib.items.some((i) => i.kind === "turn_error"));
    const item4 = ib4.items.find((i) => i.kind === "turn_error");
    assert.equal(item4.truncated, true, "inbox truncates error text > 1200 chars");
    assert.match(item4.error, /\.\.\.\[truncated 300 chars;/);

    const w4 = ctl(["wait", s4.threadId, "--after", s4.cursor], { convId: conv }).data;
    assert.equal(w4.wakeup, "turn_error");
    assert.equal(w4.truncated, undefined, "wait does not truncate error text");
    assert.equal(w4.error.length, 1500);

    // 5. SHORT_LITERAL_MARKER: must NOT false-positive
    const s5 = ctl(["start", "--cwd", dir, "--prompt", "SHORT_LITERAL_MARKER"], { convId: conv }).data;
    const ib5 = await readInboxUntil(s5.threadId, (ib) => ib.items.some((i) => i.kind === "turn_completed"));
    assert.equal(ib5.items.find((i) => i.kind === "turn_completed").truncated, undefined);
    const w5 = ctl(["wait", s5.threadId, "--after", s5.cursor], { convId: conv }).data;
    assert.equal(w5.wakeup, "turn_completed");
    assert.equal(w5.truncated, undefined);

    // 6. Batched truncated supervisor_message + short turn_completed
    const s6 = ctl(["start", "--cwd", dir, "--prompt", "LONG_SUPERVISOR_MSG_THEN_SHORT_COMPLETE"], { convId: conv }).data;
    const seen6 = [];
    const deadline6 = Date.now() + 5000;
    while (Date.now() < deadline6 && (!seen6.some((i) => i.kind === "supervisor_message") || !seen6.some((i) => i.kind === "turn_completed"))) {
      const ib6 = ctl(["inbox", s6.threadId], { convId: conv }).data;
      seen6.push(...ib6.items);
      if (seen6.some((i) => i.kind === "supervisor_message") && seen6.some((i) => i.kind === "turn_completed")) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const ping6 = seen6.find((i) => i.kind === "supervisor_message");
    assert.ok(ping6);
    assert.equal(ping6.truncated, true);
    assert.match(ping6.message, /\.\.\.\[truncated 400 chars;/);

    const w6 = ctl(["wait", s6.threadId, "--after", s6.cursor], { convId: conv }).data;
    assert.equal(w6.wakeup, "turn_completed");
    assert.equal(w6.message, "short done");
    assert.equal(w6.truncated, true);
    assert.ok(w6.logPath);
    assert.match(w6.supervisorMessages[0], /\.\.\.\[truncated 400 chars;/);

    // 7. LONG_SUPERVISOR_QUESTION + M1 16 KiB budget downgrade (6000-char & 2501-char Chinese messages + ACK)
    const convBudget = "conv-budget";
    const sq1 = ctl(["start", "--cwd", dir, "--prompt", "LONG_SUPERVISOR_QUESTION_CN"], { convId: convBudget }).data;
    // Wait until the 7.5 KiB UTF-8 pending question exists
    let qReqs = [];
    const qDeadline = Date.now() + 5000;
    while (Date.now() < qDeadline && qReqs.length < 1) {
      const ibq = ctl(["inbox", "--no-ack"], { convId: convBudget }).data;
      qReqs = ibq.pendingRequests;
      if (qReqs.length >= 1) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(qReqs.length, 1);
    assert.equal(qReqs[0].truncated, true);
    assert.match(qReqs[0].message, /\.\.\.\[truncated 350 chars;/);

    const wq1 = ctl(["wait", sq1.threadId, "--after", sq1.cursor], { convId: convBudget }).data;
    assert.equal(wq1.wakeup, "supervisor_question");
    assert.equal(wq1.truncated, true);
    assert.ok(wq1.logPath);
    assert.equal(wq1.requests[0].truncated, true);

    const waitStatusIdle = async (threadId) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const st = ctl(["status", threadId], { convId: convBudget }).data;
        if (st?.summary?.status === "idle") return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for ${threadId} idle`);
    };

    // Keep an UNREAD 7.6 KiB Chinese pending question in Priority 1 (do NOT ACK it before sb6k)
    // so Priority 3 sees ~8.4 KiB remaining < ~11.5 KiB sb6k item -> forces 300-char downgrade!
    const sq2 = ctl(["start", "--cwd", dir, "--prompt", "LONG_SUPERVISOR_QUESTION_CN"], { convId: convBudget }).data;
    const waitPending = async (threadId) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const st = ctl(["status", threadId], { convId: convBudget }).data;
        if (st?.pendingRequests?.length > 0) return st.pendingRequests[0];
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for pending request on ${threadId}`);
    };
    const req2 = await waitPending(sq2.threadId);
    const sb6k = ctl(["start", "--cwd", dir, "--prompt", "INBOX_BUDGET_DOWNGRADE_6000"], { convId: convBudget }).data;
    await waitStatusIdle(sb6k.threadId);
    const ibDowngradeRes = ctl(["inbox", "--no-ack"], { convId: convBudget });
    assert.ok(Buffer.byteLength(ibDowngradeRes.raw, "utf8") <= 16384, "downgraded inbox JSON must stay strictly <= 16 KiB");
    const ibDowngrade = ibDowngradeRes.data;
    const dg6k = ibDowngrade.items.find((i) => i.threadId === sb6k.threadId && i.kind === "turn_completed");
    assert.ok(dg6k, "oversized item should be delivered via 300-char budget downgrade");
    assert.equal(dg6k.truncated, true);
    assert.match(dg6k.message, /\.\.\.\[truncated 5700 chars;/, "6000-char message downgraded to 300 chars must report exactly 5700 omitted");
    assert.ok(dg6k.logPath);
    assert.ok(ibDowngrade.batchId);
    const ack6k = ctl(["inbox", "ack", ibDowngrade.batchId], { convId: convBudget }).data;
    assert.equal(ack6k.expired, false, "ACK should succeed before lease expiry");
    assert.ok(ack6k.applied > 0, "ACK should apply to the downgraded notification");
    // After ACK, sb6k must NOT be re-delivered AND must have 0 in-flight leased items
    const ibAfterAck = ctl(["inbox", sb6k.threadId], { convId: convBudget }).data;
    assert.equal(ibAfterAck.items.length, 0, "ACKed downgraded notification must not reappear");
    assert.equal(ibAfterAck.inFlightLeasedCount, 0, "ACKed downgraded notification must no longer be leased");

    // Also verify 2501-char boundary (origLen 2501 < 2557 inline text length -> downgraded to 300 must report exactly 2201!)
    const sq3 = ctl(["start", "--cwd", dir, "--prompt", "LONG_SUPERVISOR_QUESTION_CN"], { convId: convBudget }).data;
    const req3 = await waitPending(sq3.threadId);
    const sb2501 = ctl(["start", "--cwd", dir, "--prompt", "INBOX_BUDGET_DOWNGRADE_2501"], { convId: convBudget }).data;
    await waitStatusIdle(sb2501.threadId);
    const ibDg2501 = ctl(["inbox"], { convId: convBudget }).data;
    const dg2501 = ibDg2501.items.find((i) => i.threadId === sb2501.threadId && i.kind === "turn_completed");
    assert.ok(dg2501);
    assert.equal(dg2501.truncated, true);
    assert.match(dg2501.message, /\.\.\.\[truncated 2201 chars;/, "2501-char message downgraded to 300 chars must report exactly 2201 omitted");

    for (const r of [...qReqs, req2, req3]) {
      ctl(["respond", r.reqId, "--answer", "ack"], { convId: convBudget });
    }

    // M2: cursor_gap with truncated supervisor_question propagates top-level truncated + logPath
    const sGap = ctl(["start", "--cwd", dir, "--prompt", "CURSOR_GAP_WITH_LONG_QUESTION"], { convId: conv }).data;
    const ibGap = await readInboxUntil(sGap.threadId, (ib) => ib.pendingRequests.length > 0);
    const wGap = ctl(["wait", sGap.threadId, "--after", sGap.cursor], { convId: conv }).data;
    assert.equal(wGap.wakeup, "cursor_gap");
    assert.equal(wGap.requests?.[0]?.truncated, true);
    assert.equal(wGap.truncated, true, "cursor_gap carrying truncated pending request must set truncated: true");
    assert.ok(wGap.logPath);
    ctl(["respond", ibGap.pendingRequests[0].reqId, "--answer", "ack"], { convId: conv });

    // 8. Batched agent_message coordinated via signal files (zero timing race!)
    const s8 = ctl(["start", "--cwd", dir, "--prompt", "BATCHED_AGENT_MESSAGES"], { convId: conv }).data;
    await waitForFile(path.join(signalDir, "batch-emitted.flag"));
    const w8 = ctl(["wait", s8.threadId, "--after", s8.cursor, "--events", "milestone"], { convId: conv }).data;
    assert.equal(w8.wakeup, "agent_message");
    assert.equal(w8.truncated, true, "truncated earlier agent_message in batch must set truncated: true");
    assert.ok(w8.logPath);
    fs.writeFileSync(path.join(signalDir, "batch-release.flag"), "1");

    // 9. earlierTerminalEvents
    ctl(["send", s1.threadId, "--prompt", "SHORT_SECOND_TURN"], { convId: conv });
    await readInboxUntil(s1.threadId, (ib) => ib.items.some((i) => i.kind === "turn_completed"));
    const w9 = ctl(["wait", s1.threadId, "--after", s1.cursor], { convId: conv }).data;
    assert.equal(w9.wakeup, "turn_completed");
    assert.equal(w9.message, "ok: SHORT_SECOND_TURN");
    assert.equal(w9.earlierTerminalEvents?.[0]?.truncated, true);
    assert.equal(w9.truncated, true);
    assert.ok(w9.logPath);

    // 10. approval_request + batched truncated supervisor_message
    const s10 = ctl(["start", "--cwd", dir, "--prompt", "APPROVAL_WITH_LONG_SUPERVISOR_MSG"], { convId: conv }).data;
    await readInboxUntil(s10.threadId, (ib) => ib.pendingRequests.length > 0);
    const w10 = ctl(["wait", s10.threadId, "--after", s10.cursor], { convId: conv }).data;
    assert.equal(w10.wakeup, "approval_request");
    assert.equal(w10.truncated, true);
    assert.ok(w10.logPath);
    assert.match(w10.supervisorMessages[0], /\.\.\.\[truncated 300 chars;/);
    ctl(["respond", w10.requests[0].reqId, "--decision", "decline"], { convId: conv });

    // 11. daemon_error E2E: dedicated conversationId + active flag appearance/disappearance proves /wait registered before mock exits
    const convCrash = "conv-crash-i11";
    const activeFlagPath = path.join(stateDir, "hooks", daemonInfo.instanceId, `active-${convFlagKey(convCrash)}.flag`);
    const s11 = ctl(["start", "--cwd", dir, "--prompt", "CRASH_MID_TURN"], { convId: convCrash }).data;
    await waitForFile(path.join(signalDir, "crash-ready.flag"));
    await waitForFile(activeFlagPath);
    const wait11 = ctlAsync(["wait", s11.threadId, "--after", s11.cursor], { convId: convCrash });
    await waitForFileGone(activeFlagPath);
    fs.writeFileSync(path.join(signalDir, "crash-now.flag"), "1");
    const w11Res = await wait11.done;
    assert.equal(w11Res.status, 0, `wait failed: ${w11Res.raw}`);
    assert.equal(w11Res.data.wakeup, "daemon_error");
    assert.equal(typeof w11Res.data.error, "string");
    assert.match(w11Res.data.error, /app-server closed/);
    assert.ok(w11Res.data.logPath);

    const res11 = ctl(["result", s11.threadId], { expectFail: true }).data;
    assert.equal(res11.code, "TURN_NOT_COMPLETED");
    assert.equal(res11.turnStatus, "daemon_error");
    assert.match(res11.turnError, /app-server closed/);
    assert.ok(res11.logPath);
  } finally {
    await stopDaemon(stateDir, proc, mockDir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
