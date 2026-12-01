#!/usr/bin/env node
/**
 * Isolated verification suite for Phase 1:
 *   - session-source.mjs pure helpers
 *   - bridge-daemon.mjs explicit admission, early buffering, subagent hierarchy,
 *     single-reply request cancellation, HTTP control guards, eviction anti-replay,
 *     /status no-keepalive & HTTP 200 contract, /threads pagination
 *   - sidecars/codex_panel/panel-state.mjs SQLite PRAGMA column fallback, lock backoff,
 *     40-root windowing, orphan hiding, legacy vscode preservation, ETag stability/invalidation
 *   - V3 frontend structural & accessibility invariants
 *
 * Strictly isolated: uses temporary CODEX_BRIDGE_STATE_DIR & CODEX_HOME only;
 * NEVER touches ~/.gemini/config/plugins or any running global daemon.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  cleanPathPrefix,
  formatSubagentLabels,
  normalizeProjectInfo,
  parseSessionSource,
} from "../skills/codex-supervisor/scripts/session-source.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DAEMON_JS = path.join(REPO_ROOT, "skills", "codex-supervisor", "scripts", "bridge-daemon.mjs");
const PANEL_DIR = path.join(REPO_ROOT, "sidecars", "codex_panel");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
async function runTest(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS [${Date.now() - t0}ms] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL [${Date.now() - t0}ms] ${name}`);
    console.error(err?.stack || err);
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function rawHttp(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// Create a dedicated mock codex app-server file named `app-server` inside tmpDir
// so `spawn(process.execPath, ["app-server", "--stdio"], { cwd: tmpDir })` runs directly on Windows & POSIX!
function createMockCodexDir(tmpDir, repliesLogPath) {
  const mockJs = path.join(tmpDir, "app-server");
  const script = `
import fs from "node:fs";
import readline from "node:readline";

const repliesLog = ${JSON.stringify(repliesLogPath)};
let nextTid = 1;
let nextTurn = 1;
let nextSrvReq = 9000;
const threadConfigs = new Map();
const resumedCount = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
function recordReply(msg) {
  fs.appendFileSync(repliesLog, JSON.stringify(msg) + "\\n", "utf8");
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Record client replies to server requests (no method, has id)
  if (msg.id !== undefined && msg.method === undefined) {
    recordReply(msg);
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { serverInfo: { name: "mock-session-tree", version: "1.0.0" } } });
    return;
  }
  if (method === "initialized") return;

  if (method === "thread/name/set") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "thread/read") {
    const tid = params.threadId;
    if (tid === "t-resume-read-subagent") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          thread: {
            id: tid,
            source: { subAgent: { thread_spawn: { parent_thread_id: "t-root-1", depth: 1, agent_path: "/root/read_verified_sub" } } },
            cwd: "/repo/a",
          },
        },
      });
      return;
    }
    if (tid === "t-resume-read-unsupported") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: thread/read" } });
      return;
    }
    if (tid === "t-resume-read-teardown") {
      // Simulate app-server crash/teardown during thread/read probe -> /resume MUST NOT swallow error & commit!
      process.exit(1);
      return;
    }
    // Legacy/omitted source response on thread/read (for response-first late reclassification tests)
    send({ jsonrpc: "2.0", id, result: { thread: { id: tid, cwd: "/repo/a" } } });
    return;
  }

  if (method === "thread/list") {
    const page = params.cursor ? Number(params.cursor) : 0;
    if (page === 0) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          data: [
            { id: "list-sub-1", name: "sub1", source: { subAgent: { thread_spawn: { parent_thread_id: "list-root-1", depth: 1 } } }, cwd: "/w" },
            { id: "list-guard-1", name: "guard", source: { internal: "guardian" }, cwd: "/w" },
            { id: "list-root-1", name: "Root 1", source: "vscode", cwd: params.cwd || "/w" },
          ],
          nextCursor: "1",
        },
      });
    } else if (page === 1) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          data: [
            { id: "list-root-2", name: "Root 2", source: "cli", cwd: params.cwd || "/w" },
            { id: "list-root-3", name: "Root 3", source: "mcp", cwd: params.cwd || "/w" },
          ],
          nextCursor: null,
        },
      });
    } else {
      send({ jsonrpc: "2.0", id, result: { data: [], nextCursor: null } });
    }
    return;
  }

  if (method === "thread/start") {
    const tid = "t-root-" + (nextTid++);
    const cwd = params.cwd || "/repo/default";
    const model = params.model || "gpt-6.2-sol";
    threadConfigs.set(tid, { cwd, model, sandbox: params.sandbox || "read-only", approvalPolicy: params.approvalPolicy || "never" });

    if (params.baseInstructions === "EARLY_EVENTS_BEFORE_START_RES") {
      // Emit thread/started + turn/started + agentMessage BEFORE RPC response!
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: tid, source: "appServer", cwd, model, status: { type: "active" } } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: "turn-early-1" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId: "turn-early-1", item: { id: "msg-early-1", type: "agentMessage", phase: "final_answer", text: "EARLY_OK" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: "turn-early-1", status: "completed" } } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, cwd, status: { type: "idle" } }, cwd, model, sandbox: params.sandbox || "read-only", approvalPolicy: params.approvalPolicy || "never" } });
      }, 40);
      return;
    }

    if (params.baseInstructions === "SLOW_START_LONGER_THAN_IDLE") {
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, cwd, status: { type: "idle" } }, cwd, model, sandbox: "read-only", approvalPolicy: "never" } });
      }, 900);
      return;
    }

    send({ jsonrpc: "2.0", id, result: { thread: { id: tid, cwd, status: { type: "idle" } }, cwd, model, sandbox: params.sandbox || "read-only", approvalPolicy: params.approvalPolicy || "never" } });
    return;
  }

  if (method === "thread/fork") {
    const newTid = "t-fork-" + (nextTid++);
    const effSandbox = params.sandbox === "FORCE_409_MISMATCH" ? "danger-full-access" : (params.sandbox || "read-only");
    // Emit early thread/started before response to verify 409 discards buffer & does NOT admit!
    send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: newTid, source: "appServer", cwd: params.cwd || "/repo/default" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: newTid, turn: { id: "turn-fork-early" } } });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          thread: { id: newTid, cwd: params.cwd || "/repo/default" },
          cwd: params.cwd || "/repo/default",
          model: params.model || "gpt-6.2-sol",
          sandbox: effSandbox,
          approvalPolicy: params.approvalPolicy || "never",
        },
      });
    }, 30);
    return;
  }

  if (method === "thread/resume") {
    const tid = params.threadId;
    const nCalls = (resumedCount.get(tid) || 0) + 1;
    resumedCount.set(tid, nCalls);
    if (tid === "t-hist-subagent") {
      // R2 P0 #1: First call reports unattached thread_spawn source; second call OMITS source entirely!
      const threadObj =
        nCalls === 1
          ? {
              id: tid,
              source: { subAgent: { thread_spawn: { parent_thread_id: "t-missing-parent", depth: 1, agent_path: "/root/old_sub" } } },
              cwd: "/repo/a",
              status: { type: "idle" },
            }
          : {
              id: tid,
              cwd: "/repo/a",
              status: { type: "idle" },
            };
      send({
        jsonrpc: "2.0",
        id,
        result: {
          thread: threadObj,
          cwd: "/repo/a",
          model: "gpt-6.2-astra",
        },
      });
      return;
    }
    if (tid === "t-resume-nonblocking-on-idle") {
      // R2 P0 #2: Valid non-blocking message_supervisor on an idle upstream snapshot establishes active running turn -> claim MUST return 409!
      send({
        jsonrpc: "2.0",
        id: ++nextSrvReq,
        method: "item/tool/call",
        params: {
          threadId: tid,
          turnId: "turn-nb-1",
          tool: "message_supervisor",
          arguments: { message: "progress update", wait_for_reply: false },
        },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, source: "vscode", cwd: "/repo/a", status: { type: "idle" } }, cwd: "/repo/a", model: "gpt-6.2-sol" } });
      }, 40);
      return;
    }
    if (tid === "t-resume-nonblocking-input-on-idle") {
      // R2 P0 #2: Valid non-blocking requestUserInput (isBlocking:false) on idle snapshot -> claim MUST return 409!
      send({
        jsonrpc: "2.0",
        id: ++nextSrvReq,
        method: "item/tool/requestUserInput",
        params: {
          threadId: tid,
          turnId: "turn-nb-2",
          isBlocking: false,
          questions: [{ id: "q1", question: "optional?" }],
        },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, source: "vscode", cwd: "/repo/a", status: { type: "idle" } }, cwd: "/repo/a", model: "gpt-6.2-sol" } });
      }, 40);
      return;
    }
    if (
      tid === "t-resume-late-subagent" ||
      tid === "t-resume-read-subagent" ||
      tid === "t-resume-late-internal" ||
      tid === "t-resume-read-unsupported" ||
      tid === "t-resume-read-teardown" ||
      tid === "t-prov-isolated" ||
      tid === "t-prov-upgrade" ||
      tid === "t-evict-prov-verify"
    ) {
      // Response omits source completely (legacy server behavior)
      send({ jsonrpc: "2.0", id, result: { thread: { id: tid, cwd: "/repo/a", status: { type: "idle" } }, cwd: "/repo/a", model: "gpt-6.2-astra" } });
      return;
    }
    if (tid === "t-resume-second-explicit-nonroot") {
      // R4 P0 #1: 1st resume omits source (provisional root); 2nd resume explicitly reports internal guardian!
      const thObj =
        nCalls === 1
          ? { id: tid, cwd: "/repo/a", status: { type: "idle" } }
          : { id: tid, source: { internal: "guardian" }, cwd: "/repo/a", status: { type: "idle" } };
      send({ jsonrpc: "2.0", id, result: { thread: thObj, cwd: "/repo/a", model: "gpt-6.2-astra" } });
      return;
    }
    if (tid.startsWith("t-slow-bucket-")) {
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, source: "vscode", cwd: "/repo/b", status: { type: "idle" } }, cwd: "/repo/b", model: "gpt-6.2-sol" } });
      }, 260);
      return;
    }
    if (tid === "t-oversized-sub" || tid === "t-bucket-full-sub") {
      // Subsequent /resume omits source to prove minimal exclusion record survives budget/bucket exhaustion!
      send({ jsonrpc: "2.0", id, result: { thread: { id: tid, cwd: "/repo/b", status: { type: "idle" } }, cwd: "/repo/b", model: "gpt-6.2-astra" } });
      return;
    }
    if (tid === "t-resume-mid-subagent") {
      // Mid-RPC thread/started commits thread as a managed subagent under t-root-1, and response OMITS source!
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: {
          thread: {
            id: tid,
            source: { subAgent: { thread_spawn: { parent_thread_id: "t-root-1", depth: 1, agent_path: "/root/mid_rpc_sub" } } },
            cwd: "/repo/a",
          },
        },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, cwd: "/repo/a", status: { type: "idle" } }, cwd: "/repo/a", model: "gpt-6.2-astra" } });
      }, 40);
      return;
    }
    if (tid === "t-resume-stale-approval-running") {
      // Buffer receives Turn A turn/started, then STALE Turn B blocking approval, then UNKNOWN tool wait_for_reply:true!
      // Projected activity view MUST keep running=true (NOT flip to waitingInput!) so claim returns 409!
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: "turn-A" } } });
      send({ jsonrpc: "2.0", id: ++nextSrvReq, method: "item/commandExecution/requestApproval", params: { threadId: tid, turnId: "turn-B-stale", command: "echo stale" } });
      send({ jsonrpc: "2.0", id: ++nextSrvReq, method: "item/tool/call", params: { threadId: tid, turnId: "turn-A", tool: "unknown_tool", arguments: { message: "x", wait_for_reply: true } } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, source: "vscode", cwd: "/repo/a", status: { type: "active" } }, cwd: "/repo/a", model: "gpt-6.2-sol" } });
      }, 40);
      return;
    }
    if (tid === "t-resume-early-busy") {
      // Emit early turn/started BEFORE resume responds -> claim must see busy & return 409!
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: "turn-rb-1" } } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, source: "vscode", cwd: "/repo/a", status: { type: "active" } }, cwd: "/repo/a", model: "gpt-6.2-sol" } });
      }, 35);
      return;
    }
    if (tid === "t-resume-early-terminal") {
      // Emit early turn/started + turn/completed BEFORE resume responds -> returned cursor MUST allow wait to read terminal!
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: "turn-rt-1" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId: "turn-rt-1", item: { id: "msg-rt-1", type: "agentMessage", phase: "final_answer", text: "RESUMED_TERMINAL_OK" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: "turn-rt-1", status: "completed" } } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { thread: { id: tid, source: "vscode", cwd: "/repo/a", status: { type: "idle" } }, cwd: "/repo/a", model: "gpt-6.2-sol" } });
      }, 35);
      return;
    }
    send({ jsonrpc: "2.0", id, result: { thread: { id: tid, source: "vscode", cwd: params.cwd || "/repo/a", status: { type: "idle" } }, cwd: params.cwd || "/repo/a", model: "gpt-6.2-sol" } });
    return;
  }

  if (method === "turn/start") {
    const tid = params.threadId;
    const text = (params.input || []).map((x) => x.text || "").join(" ");
    const turnId = "turn-" + (nextTurn++);
    if (text === "PROVISIONAL_PROMPT_BLOCKED" || text === "SCENARIO_PROV_SEND_SHOULD_NOT_RUN") {
      recordReply({ kind: "UNEXPECTED_PROVISIONAL_TURN_START", threadId: tid, text });
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      return;
    }
    if (text === "SCENARIO_PROV_BEFORE_CLASSIFY") {
      // R5 P0 + P1 #1: Emit an approval request AND a child thread/started for provisional root BEFORE late classification!
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      send({
        jsonrpc: "2.0",
        id: ++nextSrvReq,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "t-prov-isolated", turnId: "turn-prov-app-1", command: "echo should-cancel-provisional" },
      });
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: {
          thread: {
            id: "t-prov-child",
            source: { subAgent: { thread_spawn: { parent_thread_id: "t-prov-isolated", depth: 1, agent_path: "/root/prov_child" } } },
            cwd: "/repo/a",
          },
        },
      });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      return;
    }
    if (text.startsWith("SCENARIO_VERIFIED_FILL:")) {
      const count = Number(text.slice("SCENARIO_VERIFIED_FILL:".length)) || 1;
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      for (let i = 1; i <= count; i++) {
        const ft = turnId + "-f-" + i;
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: ft } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: ft, status: "completed" } } });
      }
      return;
    }
    if (text === "SCENARIO_PROV_TERMINAL_FLOOD") {
      // R6 P1 #1 + R7 P2: Complete driver's turn FIRST (bringing global queue to exact MAX_GLOBAL_NOTIFS=500),
      // THEN emit 5 provisional terminals on t-prov-isolated -> any single enqueue would evict verifiedKeeper's oldest notif!
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      setTimeout(() => {
        for (let i = 1; i <= 5; i++) {
          const pt = "turn-prov-flood-" + i;
          send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "t-prov-isolated", turn: { id: pt } } });
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t-prov-isolated", turnId: pt, item: { id: "m-pf-" + i, type: "agentMessage", phase: "final_answer", text: "PROV_TERM_" + i } } });
          send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t-prov-isolated", turn: { id: pt, status: "completed" } } });
        }
      }, 20);
      return;
    }
    if (text === "SCENARIO_PROV_REVOKE_INTERNAL") {
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: { thread: { id: "t-prov-isolated", source: { internal: "guardian" }, cwd: "/repo/a" } },
      });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      return;
    }
    if (text === "SCENARIO_PROV_UPGRADE_CHILD_FIRST") {
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: {
          thread: {
            id: "t-prov-upgrade-child",
            source: { subAgent: { thread_spawn: { parent_thread_id: "t-prov-upgrade", depth: 1, agent_path: "/root/up_child", agent_nickname: "Fermi" } } },
            cwd: "/repo/a",
          },
        },
      });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      return;
    }
    if (text === "SCENARIO_PROV_UPGRADE_VERIFY") {
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: { thread: { id: "t-prov-upgrade", source: "vscode", cwd: "/repo/a" } },
      });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      return;
    }
    if (text === "SCENARIO_VERIFY_EVICTED_PROVISIONAL") {
      send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: { thread: { id: "t-evict-prov-verify", source: "vscode", cwd: "/repo/evict" } },
      });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      return;
    }

    send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });

    if (text === "SCENARIO_SUBAGENT_TREE_AND_FILTER") {
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });

      // 1) Noise: external thread, internal guardian, compact subagent -> MUST be dropped with zero logs!
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-ext-noise", source: "vscode", cwd: "/ext" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "t-ext-noise", turn: { id: "turn-ext-1" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t-ext-noise", turn: { id: "turn-ext-1", status: "completed" } } });

      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-guardian-1", source: { internal: "guardian" }, cwd: "/repo/a" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "t-guardian-1", turn: { id: "turn-g-1" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t-guardian-1", turn: { id: "turn-g-1", status: "completed" } } });

      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-compact-1", source: { subAgent: "compact" }, cwd: "/repo/a" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "t-compact-1", turn: { id: "turn-c-1" } } });

      // 2) Cyclic subagents -> MUST be ignored, never infinite loop!
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-cyc-a", source: { subAgent: { thread_spawn: { parent_thread_id: "t-cyc-b", depth: 1 } } } } } });
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-cyc-b", source: { subAgent: { thread_spawn: { parent_thread_id: "t-cyc-a", depth: 1 } } } } } });

      // 3) Grandchild arrives BEFORE child thread/started!
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-grandchild-1", source: { subAgent: { thread_spawn: { parent_thread_id: "t-child-1", depth: 2, agent_path: "/root/m2_audit/deep_check", agent_nickname: "Curie" } } }, model: "gpt-6.2-astra" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "t-grandchild-1", turn: { id: "turn-gc-1" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t-grandchild-1", turnId: "turn-gc-1", item: { id: "msg-gc-1", type: "agentMessage", phase: "final_answer", text: "GRANDCHILD_REPORT" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t-grandchild-1", turn: { id: "turn-gc-1", status: "completed" } } });

      // 4) Now child thread/started arrives -> unlocks BOTH child and buffered grandchild!
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-child-1", source: { subAgent: { thread_spawn: { parent_thread_id: tid, depth: 1, agent_path: "/root/m2_audit", agent_nickname: "Heisenberg" } } }, model: "gpt-6.2-astra" } } });
      // Parent emits collabAgentToolCall(spawnAgent) with prompt -> attaches subagent_prompt once!
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId, item: { id: "spawn-item-1", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", senderThreadId: tid, receiverThreadIds: ["t-child-1"], prompt: "Audit M2 concurrency", model: "gpt-6.2-astra", reasoningEffort: "high" } } });
      // Duplicate spawnAgent completion with same itemId -> must NOT duplicate subagent_prompt!
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId, item: { id: "spawn-item-1", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", senderThreadId: tid, receiverThreadIds: ["t-child-1"], prompt: "Audit M2 concurrency", model: "gpt-6.2-astra", reasoningEffort: "high" } } });
      // Non-spawn collabAgentToolCall (wait) on unknown thread -> must NOT fabricate parent edge!
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId, item: { id: "wait-item-1", type: "collabAgentToolCall", tool: "wait", status: "completed", senderThreadId: tid, receiverThreadIds: ["t-not-spawned"] } } });

      // 4b) Real Codex 0.169.1 subAgentActivity(kind:"started") WITHOUT child thread/started & WITHOUT spawnAgent!
      //     Early child turn/started arrives BEFORE subAgentActivity(started) -> MUST buffer, admit, and replay!
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "t-act-sub-1", turn: { id: "turn-act-1" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t-act-sub-1", turnId: "turn-act-1", item: { id: "msg-act-1", type: "agentMessage", phase: "final_answer", text: "SUBAGENT_ACTIVITY_OK" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t-act-sub-1", turn: { id: "turn-act-1", status: "completed" } } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId, item: { id: "act-start-1", type: "subAgentActivity", kind: "started", agentThreadId: "t-act-sub-1", agentPath: "/root/panel_ui_check", model: "gpt-6.2-sol", reasoningEffort: "xhigh" } } });
      // Non-start subAgentActivity (kind:"completed") on unknown thread -> must NOT fabricate parent edge!
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId, item: { id: "act-comp-unknown", type: "subAgentActivity", kind: "completed", agentThreadId: "t-act-not-started", agentPath: "/root/nope" } } });

      // 5) Child runs and sends: (a) non-blocking message_supervisor, (b) approval, (c) non-blocking requestUserInput, (d) completes!
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "t-child-1", turn: { id: "turn-ch-1" } } });
      send({ jsonrpc: "2.0", id: ++nextSrvReq, method: "item/tool/call", params: { threadId: "t-child-1", turnId: "turn-ch-1", tool: "message_supervisor", arguments: { message: "child note", wait_for_reply: false } } });
      send({ jsonrpc: "2.0", id: ++nextSrvReq, method: "item/commandExecution/requestApproval", params: { threadId: "t-child-1", turnId: "turn-ch-1", command: "rm -rf /tmp/x" } });
      send({ jsonrpc: "2.0", id: ++nextSrvReq, method: "item/tool/requestUserInput", params: { threadId: "t-child-1", turnId: "turn-ch-1", isBlocking: false, questions: [{ id: "q1", question: "nonblocking?" }] } });
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "t-child-1", turnId: "turn-ch-1", item: { id: "msg-ch-1", type: "agentMessage", phase: "final_answer", text: "CHILD_DONE" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "t-child-1", turn: { id: "turn-ch-1", status: "completed" } } });

      // 6) Parent completes cleanly
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId, item: { id: "msg-root-1", type: "agentMessage", phase: "final_answer", text: "ROOT_DONE" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }, 60);
      return;
    }

    if (text === "SCENARIO_DUP_RPC_ID_AFTER_FINISH") {
      // 1) Send approval on subagent t-child-1 (cancelled immediately), then RE-SEND exact same rpcId after write finishes!
      const dupCancelId = ++nextSrvReq;
      send({ jsonrpc: "2.0", id: dupCancelId, method: "item/commandExecution/requestApproval", params: { threadId: "t-child-1", turnId: "turn-ch-dup", command: "echo dup1" } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: dupCancelId, method: "item/commandExecution/requestApproval", params: { threadId: "t-child-1", turnId: "turn-ch-dup", command: "echo dup1-again" } });
      }, 45);
      // 2) Send early request on uncommitted thread, resolve it via serverRequest/resolved, then RE-SEND exact same rpcId!
      const dupResolvedId = ++nextSrvReq;
      send({ jsonrpc: "2.0", id: dupResolvedId, method: "item/commandExecution/requestApproval", params: { threadId: "t-uncommitted-dup-res", turnId: "turn-ur", command: "echo dup2" } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "serverRequest/resolved", params: { threadId: "t-uncommitted-dup-res", requestId: dupResolvedId } });
      }, 15);
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: dupResolvedId, method: "item/commandExecution/requestApproval", params: { threadId: "t-uncommitted-dup-res", turnId: "turn-ur", command: "echo dup2-again" } });
      }, 40);
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }, 90);
      return;
    }

    if (text === "SCENARIO_LATE_RECLASSIFY_SUBAGENT") {
      // R3 P0 #1: Late authoritative thread/started arrives AFTER source-less /resume committed provisional root!
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: {
          thread: {
            id: "t-resume-late-subagent",
            source: { subAgent: { thread_spawn: { parent_thread_id: tid, depth: 1, agent_path: "/root/late_sub", agent_nickname: "Dirac" } } },
            cwd: "/repo/a",
          },
        },
      });
      // Immediately follow with an approval request on the reclassified child -> MUST be cancelled, NOT routed as root approval!
      send({
        jsonrpc: "2.0",
        id: ++nextSrvReq,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "t-resume-late-subagent", turnId: "turn-late-sub-1", command: "echo should-cancel" },
      });
      // Also test late internal_ignored revoking provisional root t-resume-late-internal!
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: {
          thread: {
            id: "t-resume-late-internal",
            source: { internal: "guardian" },
            cwd: "/repo/a",
          },
        },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }, 40);
      return;
    }

    if (text === "SCENARIO_OVERSIZED_UNATTACHED_SUB") {
      // R3 P1 #2: Emit unattached subagent thread/started with huge agent_path & agent_nickname exceeding byte budget
      send({
        jsonrpc: "2.0",
        method: "thread/started",
        params: {
          thread: {
            id: "t-oversized-sub",
            source: {
              subAgent: {
                thread_spawn: {
                  parent_thread_id: "t-future-parent",
                  depth: 1,
                  agent_path: "/root/" + "x".repeat(4000),
                  agent_nickname: "N".repeat(4000),
                },
              },
            },
            name: "HugeName_" + "Z".repeat(4000),
            cwd: "/repo/" + "c".repeat(4000),
          },
        },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }, 30);
      return;
    }

    if (text === "SCENARIO_BUCKET_FULL_UNATTACHED_SUB") {
      // Emit unattached subagent thread/started while all pending buckets are reserved by concurrent resumes
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "thread/started",
          params: {
            thread: {
              id: "t-bucket-full-sub",
              source: {
                subAgent: {
                  thread_spawn: {
                    parent_thread_id: "t-future-parent-2",
                    depth: 1,
                    agent_path: "/root/bucket_full_path",
                    agent_nickname: "BucketFullNick",
                  },
                },
              },
              cwd: "/repo/bucket",
            },
          },
        });
      }, 60);
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }, 100);
      return;
    }

    if (text === "SCENARIO_STALL_WRITE_TIMEOUT") {
      // R3 P1 #1: Pause stdin (no destroy!) and keep child alive so pipe backpressure forces real WRITE_TIMEOUT!
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-stall-sub", source: { subAgent: { thread_spawn: { parent_thread_id: tid, depth: 1, agent_path: "/root/stall_sub" } } } } } });
      rl.pause();
      process.stdin.pause();
      setTimeout(() => {}, 5000);
      const stallReqId = ++nextSrvReq;
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: stallReqId, method: "item/commandExecution/requestApproval", params: { threadId: "t-stall-sub", turnId: "turn-stall-1", command: "echo stall" } });
      }, 150);
      // Emit trailing frames right AFTER the 250ms write timeout fails the connection (~400ms+) -> MUST be ignored!
      for (const delay of [420, 440, 460]) {
        setTimeout(() => {
          send({ jsonrpc: "2.0", id: stallReqId, method: "item/commandExecution/requestApproval", params: { threadId: tid, turnId: "turn-zombie", command: "echo dup-after-fail" } });
          send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: "turn-zombie-after-timeout" } } });
        }, delay);
      }
      return;
    }

    if (text === "SCENARIO_CANCEL_WRITE_FAILURE") {
      // Start active turn on root, then trigger a subagent cancel reply AFTER closing stdin so write fails cleanly,
      // and immediately send trailing duplicate request + turn/started frames during stream drain!
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "t-fail-sub", source: { subAgent: { thread_spawn: { parent_thread_id: tid, depth: 1, agent_path: "/root/fail_sub" } } } } } });
      const failReqId = ++nextSrvReq;
      setTimeout(() => {
        process.stdin.destroy();
        setTimeout(() => {
          send({ jsonrpc: "2.0", id: failReqId, method: "item/commandExecution/requestApproval", params: { threadId: "t-fail-sub", turnId: "turn-fsub-1", command: "echo boom" } });
          // Trailing frames right after failure -> MUST be rejected by terminal connection guard!
          setTimeout(() => {
            send({ jsonrpc: "2.0", id: failReqId, method: "item/commandExecution/requestApproval", params: { threadId: tid, turnId: "turn-zombie-epipe", command: "echo dup-epipe" } });
            send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: "turn-zombie-after-epipe" } } });
          }, 15);
        }, 25);
      }, 25);
      return;
    }

    if (text.startsWith("REPLAY_COLD_STALE:")) {
      const targetTid = text.slice("REPLAY_COLD_STALE:".length);
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: targetTid, turn: { id: "turn-cold-zombie" } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: targetTid, turn: { id: "turn-cold-zombie", status: "completed" } } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }, 30);
      return;
    }

    if (text === "SCENARIO_EARLY_REQ_RESOLVED") {
      // Emit early request on uncommitted thread, then immediately resolve it before timeout -> MUST send ZERO replies!
      const reqId = ++nextSrvReq;
      send({ jsonrpc: "2.0", id: reqId, method: "item/commandExecution/requestApproval", params: { threadId: "t-uncommitted-resolved", turnId: "turn-u-1", command: "echo hi" } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "serverRequest/resolved", params: { threadId: "t-uncommitted-resolved", requestId: reqId } });
      }, 20);
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }, 50);
      return;
    }

    if (text.startsWith("REPLAY_STALE_TURN:")) {
      const oldTurnId = text.slice("REPLAY_STALE_TURN:".length);
      // Emit stale old turn/started and turn/completed on tid!
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: oldTurnId } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: oldTurnId, status: "completed" } } });
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId, item: { id: "msg-new-" + turnId, type: "agentMessage", phase: "final_answer", text: "NEW_TURN_OK" } } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
      }, 40);
      return;
    }

    // Default quick completion
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: tid, turnId, item: { id: "msg-" + turnId, type: "agentMessage", phase: "final_answer", text: "DONE:" + text } } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
    }, 25);
    return;
  }

  send({ jsonrpc: "2.0", id, result: {} });
});
`;
  fs.writeFileSync(path.join(tmpDir, "package.json"), '{"type":"module"}\n', "utf8");
  fs.writeFileSync(mockJs, script, "utf8");
  return tmpDir;
}

async function startIsolatedDaemon(stateDir, mockCwd, extraEnv = {}) {
  const proc = spawn(process.execPath, [DAEMON_JS], {
    cwd: mockCwd,
    env: {
      ...process.env,
      CODEX_BRIDGE_STATE_DIR: stateDir,
      AGY_CONFIG_DIR: path.join(stateDir, "test-config"),
      CODEX_BIN: process.execPath,
      CODEX_BRIDGE_IDLE_MS: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderr = "";
  proc.stderr.on("data", (c) => (stderr += c.toString("utf8")));

  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Daemon start timeout. stderr=${stderr}`)), 10000);
    let buf = "";
    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (const line of buf.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line);
          if (j.ready) {
            clearTimeout(timer);
            resolve(j);
            return;
          }
        } catch {}
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Daemon exited early (${code}). stderr=${stderr}`));
    });
  });

  const state = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json"), "utf8"));
  const stop = async () => {
    try {
      await rawHttp(state.port, "POST", "/shutdown", {
        headers: { Authorization: `Bearer ${state.token}` },
      });
    } catch {}
    await new Promise((res) => {
      if (proc.exitCode !== null) return res();
      const t = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        res();
      }, 2000);
      proc.once("exit", () => {
        clearTimeout(t);
        res();
      });
    });
  };
  return { proc, ready, state, stop };
}

// ============================================================================
// 1. Unit tests: session-source.mjs
// ============================================================================
await runTest("U1. parseSessionSource handles v2 camelCase, SQLite JSON, internal, mcp & edge cases", async () => {
  const s1 = parseSessionSource({ subAgent: { thread_spawn: { parent_thread_id: "p1", depth: 2, agent_path: "/root/m2_audit", agent_nickname: "Heisenberg", agent_role: "reviewer" } } });
  assert.equal(s1.kind, "subagent_spawn");
  assert.equal(s1.parentThreadId, "p1");
  assert.equal(s1.depth, 2);
  assert.equal(s1.agentPath, "/root/m2_audit");
  assert.equal(s1.agentNickname, "Heisenberg");

  const s2 = parseSessionSource('{"subagent":{"thread_spawn":{"parent_thread_id":"p2","depth":1,"agent_path":"/root/a","agent_nickname":"Franklin","agent_role":null}}}');
  assert.equal(s2.kind, "subagent_spawn");
  assert.equal(s2.parentThreadId, "p2");
  assert.equal(s2.agentNickname, "Franklin");

  assert.equal(parseSessionSource({ internal: "guardian" }).kind, "internal_ignored");
  assert.equal(parseSessionSource('{"internal":"memory_consolidation"}').kind, "internal_ignored");
  assert.equal(parseSessionSource('{"subagent":{"other":"guardian"}}').kind, "internal_ignored");
  assert.equal(parseSessionSource({ subAgent: "compact" }).kind, "internal_ignored");
  assert.equal(parseSessionSource("vscode").kind, "top_level");
  assert.equal(parseSessionSource("mcp").kind, "top_level");
  assert.equal(parseSessionSource({ custom: "my-ide" }).kind, "top_level");
  assert.equal(parseSessionSource(null).kind, "unknown");
  assert.equal(parseSessionSource("{bad json").kind, "unknown");

  assert.equal(cleanPathPrefix("\\\\?\\UNC\\Server\\Share\\Dir"), "\\\\Server\\Share\\Dir");
  assert.equal(cleanPathPrefix("\\\\?\\D:\\Desktop\\Proj"), "D:\\Desktop\\Proj");
  assert.equal(normalizeProjectInfo("\\\\?\\UNC\\Server\\Share\\Proj").projectKey, "//server/share/proj");
  assert.equal(normalizeProjectInfo("C:\\").projectKey, "c:/");
  assert.equal(normalizeProjectInfo("D:\\Desktop\\MyApp\\").projectKey, normalizeProjectInfo("d:/desktop/myapp").projectKey);
  assert.notEqual(normalizeProjectInfo("/Users/Foo").projectKey, normalizeProjectInfo("/Users/foo").projectKey);
  assert.equal(normalizeProjectInfo(null).projectKey, "__ungrouped__");

  const lbl = formatSubagentLabels({ agentPath: "/root/m2_audit", agentNickname: "Heisenberg", threadId: "0123456789" });
  assert.equal(lbl.shortName, "m2_audit");
  assert.equal(lbl.fullName, "m2_audit · Heisenberg");
});

// ============================================================================
// 2. Daemon E2E: Admission, Buffering, Subagent Isolation, Cancel & Guards
// ============================================================================
await runTest("D1. Early events buffered across /start, /fork 409 discard, /resume claim & cursor", async () => {
  const tmp = makeTempDir("cs-tree-d1-");
  const stateDir = path.join(tmp, "state");
  const repliesLog = path.join(tmp, "replies.jsonl");
  fs.writeFileSync(repliesLog, "", "utf8");
  const mockCwd = createMockCodexDir(tmp, repliesLog);
  const d = await startIsolatedDaemon(stateDir, mockCwd);
  const auth = { Authorization: `Bearer ${d.state.token}` };

  try {
    // 1a) /start with early thread/started + turn/started + turn/completed BEFORE RPC resolves
    const stStart = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: { cwd: "/repo/a", baseInstructions: "EARLY_EVENTS_BEFORE_START_RES", ownerConversationId: "conv-1" },
    });
    assert.equal(stStart.status, 200);
    const wEarly = await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: stStart.json.threadId, after: stStart.json.cursor, timeout: 3 },
    });
    assert.equal(wEarly.status, 200);
    assert.equal(wEarly.json.wakeup, "turn_completed");
    assert.equal(wEarly.json.message, "EARLY_OK");

    // 1b) /fork returning 409 constraint mismatch must discard early buffer & NOT admit new thread
    const fk = await rawHttp(d.state.port, "POST", "/fork", {
      headers: auth,
      body: { threadId: stStart.json.threadId, sandbox: "FORCE_409_MISMATCH", ownerConversationId: "conv-1" },
    });
    assert.equal(fk.status, 409);
    const allAfterFork = await rawHttp(d.state.port, "GET", "/status", { headers: auth });
    assert.ok(!allAfterFork.json.threads.some((t) => t.threadId.startsWith("t-fork-")), "409 fork must not be admitted");

    // 1c) /resume --claim sees buffered early turn/started as busy -> 409
    const rBusy = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-early-busy", claimOwner: true, ownerConversationId: "conv-2" },
    });
    assert.equal(rBusy.status, 409);

    // 1d) /resume with early terminal -> returned cursor precedes replayed terminal so /wait reads it!
    const rTerm = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-early-terminal", ownerConversationId: "conv-2" },
    });
    assert.equal(rTerm.status, 200);
    const wTerm = await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: "t-resume-early-terminal", after: rTerm.json.cursor, timeout: 3 },
    });
    assert.equal(wTerm.status, 200);
    assert.equal(wTerm.json.wakeup, "turn_completed");
    assert.equal(wTerm.json.message, "RESUMED_TERMINAL_OK");

    // 1e) R2 P0 #1: /resume rejects historical unattached subagent promotion (409) AND retrying when upstream omits source STILL returns 409!
    const rSub = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-hist-subagent", ownerConversationId: "conv-2" },
    });
    assert.equal(rSub.status, 409);
    const rSubRetry = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-hist-subagent", ownerConversationId: "conv-2" },
    });
    assert.equal(rSubRetry.status, 409, "Retry /resume on unattached subagent with omitted source MUST still return 409");
    const unattachedSt = await rawHttp(d.state.port, "GET", "/status?threadId=t-hist-subagent", { headers: auth });
    assert.equal(unattachedSt.json.found, false, "Unattached subagent must NOT be exposed as found top-level root");

    // 1f) P0 #1: /resume where mid-RPC thread/started classifies thread as managed_subagent & response omits source -> 409!
    const rMidSub = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-mid-subagent", ownerConversationId: "conv-2" },
    });
    assert.equal(rMidSub.status, 409, "Mid-RPC subagent classification must reject /resume even when response omits source");
    const midSubSt = await rawHttp(d.state.port, "GET", "/status?threadId=t-resume-mid-subagent", { headers: auth });
    assert.equal(midSubSt.json.summary.isSubagent, true, "Subagent identity must NOT be overwritten to root");

    // 1g) P0 #2: /resume --claim with running Turn A + stale Turn B approval + unknown tool wait_for_reply -> STILL busy (409)!
    const rStaleApp = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-stale-approval-running", claimOwner: true, ownerConversationId: "conv-2" },
    });
    assert.equal(rStaleApp.status, 409, "Stale turn approval & unknown tool must NOT falsely make running turn claimable");

    // 1h) R2 P0 #2: /resume --claim with buffered non-blocking message_supervisor or isBlocking:false requestUserInput on idle snapshot -> 409!
    const rNbMsg = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-nonblocking-on-idle", claimOwner: true, ownerConversationId: "conv-2" },
    });
    assert.equal(rNbMsg.status, 409, "Non-blocking message_supervisor on idle snapshot establishes running turn -> claim must return 409");
    const rNbInput = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-nonblocking-input-on-idle", claimOwner: true, ownerConversationId: "conv-2" },
    });
    assert.equal(rNbInput.status, 409, "Non-blocking requestUserInput on idle snapshot establishes running turn -> claim must return 409");

    // 1i) R3 P0 #1: Ambiguous /resume (omits source) verifies identity via thread/read BEFORE binding owner or sending --prompt!
    const rReadSub = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-read-subagent", prompt: "SHOULD_NEVER_SEND", ownerConversationId: "conv-2" },
    });
    assert.equal(rReadSub.status, 409, "thread/read subagent classification must reject /resume BEFORE sending prompt");
    const readSubSt = await rawHttp(d.state.port, "GET", "/status?threadId=t-resume-read-subagent", { headers: auth });
    assert.equal(readSubSt.json.summary.isSubagent, true);
    assert.equal(readSubSt.json.summary.ownerConversationId, null, "Rejected resume must not bind owner");

    // 1j) R3 P0 #1 + R4 P0 #1 (response-first + second /resume):
    // Call /resume TWICE on provisional root with omitted source -> MUST remain provisional so late thread/started STILL revokes it!
    const rLateSub1 = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-late-subagent", ownerConversationId: "conv-2" },
    });
    assert.equal(rLateSub1.status, 200);
    const rLateSub2 = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-late-subagent", ownerConversationId: "conv-2" },
    });
    assert.equal(rLateSub2.status, 200, "Second source-less /resume succeeds while keeping root provisional");

    // R4 P0 #1: 1st /resume omits source (provisional), 2nd /resume explicitly returns internal_ignored -> MUST reject 409 & revoke!
    const rSec1 = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-second-explicit-nonroot", ownerConversationId: "conv-2" },
    });
    assert.equal(rSec1.status, 200);
    const rSec2 = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-second-explicit-nonroot", ownerConversationId: "conv-2" },
    });
    assert.equal(rSec2.status, 409, "Second /resume with explicit non-root source MUST reject 409 & revoke provisional root");
    const secSt = await rawHttp(d.state.port, "GET", "/status?threadId=t-resume-second-explicit-nonroot", { headers: auth });
    assert.equal(secSt.json.found, false, "Revoked provisional root must be hidden from /status");

    // R4 P1 #2: thread/read returning -32601 (Method not found) degrades cleanly to provisional root
    const rUnsup = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-read-unsupported", ownerConversationId: "conv-2" },
    });
    assert.equal(rUnsup.status, 200, "Explicit -32601 unsupported thread/read must allow provisional compatibility fallback");

    const rLateInt = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-resume-late-internal", ownerConversationId: "conv-2" },
    });
    assert.equal(rLateInt.status, 200);

    const trigReclass = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: stStart.json.threadId, prompt: "SCENARIO_LATE_RECLASSIFY_SUBAGENT" },
    });
    assert.equal(trigReclass.status, 200);
    await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: stStart.json.threadId, after: trigReclass.json.cursor, timeout: 3 },
    });
    await sleep(50);

    const lateSubSt = await rawHttp(d.state.port, "GET", "/status?threadId=t-resume-late-subagent", { headers: auth });
    assert.equal(lateSubSt.json.summary.isSubagent, true, "Late thread/started must revoke provisional root even after 2nd source-less /resume");
    assert.equal(lateSubSt.json.summary.ownerConversationId, null, "Revoked provisional root must clear owner routing");
    assert.equal(lateSubSt.json.pendingRequests.length, 0, "Approval after reclassification must be cancelled, NOT queued as root approval");
    const repliesLate = fs.readFileSync(repliesLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(repliesLate.some((r) => r.result?.decision === "cancel"), "Reclassified subagent approval must receive cancel reply");
    const sendLateSub = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: "t-resume-late-subagent", prompt: "blocked" },
    });
    assert.equal(sendLateSub.status, 409, "Reclassified subagent must reject /send with 409");

    const lateIntSt = await rawHttp(d.state.port, "GET", "/status?threadId=t-resume-late-internal", { headers: auth });
    assert.equal(lateIntSt.json.found, false, "Late internal_ignored must revoke provisional root and hide thread");
    const sendLateInt = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: "t-resume-late-internal", prompt: "blocked" },
    });
    assert.equal(sendLateInt.status, 409, "Reclassified internal thread must reject /send with 409");
    // R4 P1 #1: Verify revocation record was persisted to disk log for offline sidebar filtering
    const lateIntLogLines = fs
      .readFileSync(path.join(stateDir, "logs", "t-resume-late-internal.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.ok(
      lateIntLogLines.some((r) => r.kind === "thread_meta" && r.classification === "ignored"),
      "Revocation must persist classification: 'ignored' into thread log"
    );
  } finally {
    await d.stop();
    rmDirSafe(tmp);
  }
});

await runTest("D2. Subagent hierarchy, grandchild unlock, cycle/internal drop, single-reply cancel & HTTP 409 guards", async () => {
  const tmp = makeTempDir("cs-tree-d2-");
  const stateDir = path.join(tmp, "state");
  const repliesLog = path.join(tmp, "replies.jsonl");
  fs.writeFileSync(repliesLog, "", "utf8");
  const mockCwd = createMockCodexDir(tmp, repliesLog);
  const d = await startIsolatedDaemon(stateDir, mockCwd, { CODEX_BRIDGE_EARLY_REQ_TIMEOUT_MS: "250" });
  const auth = { Authorization: `Bearer ${d.state.token}` };

  try {
    const start = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: {
        cwd: "/repo/hyperbuddy",
        name: "M2 Root Audit",
        prompt: "SCENARIO_SUBAGENT_TREE_AND_FILTER",
        ownerConversationId: "conv-tree",
      },
    });
    assert.equal(start.status, 200);
    const rootTid = start.json.threadId;

    const w = await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: rootTid, after: start.json.cursor, timeout: 5 },
    });
    assert.equal(w.status, 200);
    assert.equal(w.json.wakeup, "turn_completed");
    assert.equal(w.json.message, "ROOT_DONE");
    await sleep(60);

    // Verify full /status contains ONLY root, child, grandchild (zero external/guardian/compact/cycle/not-spawned)
    const stAll = await rawHttp(d.state.port, "GET", "/status", { headers: auth });
    const tids = new Set(stAll.json.threads.map((t) => t.threadId));
    assert.ok(tids.has(rootTid), "root present");
    assert.ok(tids.has("t-child-1"), "child present");
    assert.ok(tids.has("t-grandchild-1"), "grandchild unlocked & present");
    assert.ok(tids.has("t-act-sub-1"), "subAgentActivity(kind:started) child admitted & replayed even without child thread/started");
    for (const bad of ["t-ext-noise", "t-guardian-1", "t-compact-1", "t-cyc-a", "t-cyc-b", "t-not-spawned", "t-act-not-started"]) {
      assert.ok(!tids.has(bad), `${bad} must not be in /status`);
      assert.ok(!fs.existsSync(path.join(stateDir, "logs", `${bad}.jsonl`)), `${bad} must not create log file`);
    }
    const actSubSummary = stAll.json.threads.find((t) => t.threadId === "t-act-sub-1");
    assert.equal(actSubSummary.isSubagent, true);
    assert.equal(actSubSummary.parentThreadId, rootTid);
    assert.equal(actSubSummary.agentPath, "/root/panel_ui_check");
    assert.equal(actSubSummary.effort, "xhigh");
    const actSubLog = fs.readFileSync(path.join(stateDir, "logs", "t-act-sub-1.jsonl"), "utf8");
    assert.ok(actSubLog.includes("SUBAGENT_ACTIVITY_OK"), "Buffered early messages on subAgentActivity child must replay into log");

    const childSummary = stAll.json.threads.find((t) => t.threadId === "t-child-1");
    const grandSummary = stAll.json.threads.find((t) => t.threadId === "t-grandchild-1");
    assert.equal(childSummary.isSubagent, true);
    assert.equal(childSummary.parentThreadId, rootTid);
    assert.equal(childSummary.rootParentThreadId, rootTid);
    assert.equal(grandSummary.isSubagent, true);
    assert.equal(grandSummary.parentThreadId, "t-child-1");
    assert.equal(grandSummary.rootParentThreadId, rootTid);

    // Verify subagent_prompt was written ONCE (deduplicated) AND terminal event persisted to subagent log
    const childLogLines = fs.readFileSync(path.join(stateDir, "logs", "t-child-1.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(childLogLines.filter((r) => r.kind === "subagent_prompt").length, 1, "subagent_prompt must be deduplicated");
    assert.ok(childLogLines.some((r) => r.kind === "event:turn_completed"), "subagent terminal event must persist for offline UI");
    assert.ok(childLogLines.some((r) => r.kind === "message_supervisor_call"), "subagent non-blocking report logged");

    // Verify inbox contains ONLY root's turn_completed (ZERO subagent completions/reports/approvals/questions!)
    const ib = await rawHttp(d.state.port, "POST", "/inbox", {
      headers: auth,
      body: { conversationId: "conv-tree" },
    });
    assert.equal(ib.status, 200);
    assert.equal(ib.json.pendingRequests.length, 0);
    assert.ok(ib.json.items.every((it) => it.threadId === rootTid), "Zero subagent items in inbox");

    // Verify single reply per rpcId (1 non-blocking msg_supervisor ack + 1 approval cancel + 1 non-blocking userInput error)
    const replies = fs.readFileSync(repliesLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(replies.length, 3, `Expected 3 exact replies for 3 subagent requests, got ${replies.length}`);
    assert.equal(new Set(replies.map((r) => r.id)).size, 3, "Every rpcId must receive at most one reply");
    assert.ok(replies.some((r) => r.result?.contentItems?.[0]?.text === "Logged to subagent transcript."));
    assert.ok(replies.some((r) => r.result?.decision === "cancel"));
    assert.ok(replies.some((r) => r.error?.code === -32000));

    // Verify early resolved uncommitted request sends ZERO replies even after EARLY_REQ_TIMEOUT_MS
    const rRes = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: rootTid, prompt: "SCENARIO_EARLY_REQ_RESOLVED" },
    });
    assert.equal(rRes.status, 200);
    await sleep(360);
    const repliesAfter = fs.readFileSync(repliesLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(repliesAfter.length, 3, "Resolved early request must NOT receive a late cancel reply");

    // P0 #3: Re-sending exact same rpcId AFTER cancel write finishes AND AFTER serverRequest/resolved finishes -> ZERO duplicate reply!
    const rDup = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: rootTid, prompt: "SCENARIO_DUP_RPC_ID_AFTER_FINISH" },
    });
    assert.equal(rDup.status, 200);
    await sleep(180);
    const repliesAfterDup = fs.readFileSync(repliesLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(repliesAfterDup.length, 4, `Expected exactly 1 new reply (total 4), zero duplicates after finish/resolved; got ${repliesAfterDup.length}`);
    assert.equal(new Set(repliesAfterDup.map((r) => r.id)).size, 4, "Every rpcId across lifetime must receive at most 1 reply");

    // Verify HTTP control guards reject all write/wait/resume actions on known subagent (HTTP 409)
    for (const [route, body] of [
      ["/send", { threadId: "t-child-1", prompt: "hi" }],
      ["/steer", { threadId: "t-child-1", prompt: "hi" }],
      ["/interrupt", { threadId: "t-child-1" }],
      ["/wait", { threadId: "t-child-1" }],
      ["/resume", { threadId: "t-child-1" }],
      ["/fork", { threadId: "t-child-1" }],
    ]) {
      const resp = await rawHttp(d.state.port, "POST", route, { headers: auth, body });
      assert.equal(resp.status, 409, `Expected 409 on ${route} for subagent, got ${resp.status}`);
    }

    // Verify /threads paginates past subagents & internal guardian to return 3 top-level threads
    const thList = await rawHttp(d.state.port, "GET", "/threads?limit=3", { headers: auth });
    assert.equal(thList.status, 200);
    assert.deepEqual(thList.json.threads.map((t) => t.id), ["list-root-1", "list-root-2", "list-root-3"]);
  } finally {
    await d.stop();
    rmDirSafe(tmp);
  }
});

await runTest("D3. Eviction anti-replay, /status HTTP 200 no-keepalive & slow admission busy guard", async () => {
  const tmp = makeTempDir("cs-tree-d3-");
  const stateDir = path.join(tmp, "state");
  const repliesLog = path.join(tmp, "replies.jsonl");
  fs.writeFileSync(repliesLog, "", "utf8");
  const mockCwd = createMockCodexDir(tmp, repliesLog);

  // Fast idle timeout (600ms) + fast sweep (120ms) to verify eviction, no-keepalive /status, and slow admission protection
  const d = await startIsolatedDaemon(stateDir, mockCwd, {
    CODEX_BRIDGE_IDLE_MS: "600",
    CODEX_BRIDGE_IDLE_SWEEP_MS: "120",
  });
  const auth = { Authorization: `Bearer ${d.state.token}` };

  try {
    // 3a) Slow /start (900ms > 600ms idle) MUST survive via pendingRpc/activeAdmissionOps busy guard!
    const slowStart = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: { cwd: "/repo/slow", baseInstructions: "SLOW_START_LONGER_THAN_IDLE", ownerConversationId: "conv-ev" },
    });
    assert.equal(slowStart.status, 200);
    const rootTid = slowStart.json.threadId;

    // Complete first turn & drain inbox so thread becomes clean & idle
    const t1 = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: rootTid, prompt: "FIRST_TURN" },
    });
    assert.equal(t1.status, 200);
    const oldTurnId = t1.json.turnId;
    await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: rootTid, after: t1.json.cursor, timeout: 3 },
    });
    const ib1 = await rawHttp(d.state.port, "POST", "/inbox", {
      headers: auth,
      body: { conversationId: "conv-ev" },
    });
    if (ib1.json?.batchId) {
      await rawHttp(d.state.port, "POST", "/inbox/ack", {
        headers: auth,
        body: { conversationId: "conv-ev", batchId: ib1.json.batchId },
      });
    }

    // Wait for idle eviction of rootTid (keep daemon alive via a dummy second thread OR check right after eviction)
    // Start a second brief check: wait 250ms, hit /inbox? No, let's check unknown /status first
    const unk = await rawHttp(d.state.port, "GET", "/status?threadId=never-existed", { headers: auth });
    assert.equal(unk.status, 200);
    assert.equal(unk.json.found, false);
    assert.deepEqual(unk.json.pendingRequests, []);

    const allNow = await rawHttp(d.state.port, "GET", "/status", { headers: auth });
    assert.ok(!allNow.json.threads.some((t) => t.threadId === "never-existed"), "Unknown /status must NOT create phantom thread");

    // Now let's spawn a second thread to keep daemon busy while rootTid evicts (>600ms), then replay stale oldTurnId on rootTid!
    const keeper = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: { cwd: "/repo/slow", prompt: "KEEP_ALIVE_1", ownerConversationId: "conv-keeper" },
    });
    assert.equal(keeper.status, 200);
    // Do NOT drain conv-keeper inbox so daemon stays alive while rootTid evicts!
    await sleep(800);

    const stEvicted = await rawHttp(d.state.port, "GET", `/status?threadId=${rootTid}`, { headers: auth });
    assert.equal(stEvicted.status, 200);
    assert.equal(stEvicted.json.found, true);
    assert.equal(stEvicted.json.evicted, true);

    const allEvicted = await rawHttp(d.state.port, "GET", "/status", { headers: auth });
    assert.ok(!allEvicted.json.threads.some((t) => t.threadId === rootTid), "Evicted /status probe must NOT recreate ThreadState");

    // Send new turn that also replays stale oldTurnId -> stale turn must be ignored; ONLY new turn notifies!
    const t2 = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: rootTid, prompt: `REPLAY_STALE_TURN:${oldTurnId}` },
    });
    assert.equal(t2.status, 200);
    const w2 = await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: rootTid, after: t2.json.cursor, timeout: 3 },
    });
    assert.equal(w2.status, 200);
    assert.equal(w2.json.message, "NEW_TURN_OK");

    const ibEv = await rawHttp(d.state.port, "POST", "/inbox", {
      headers: auth,
      body: { conversationId: "conv-ev" },
    });
    assert.equal(ibEv.json.items.length, 1, "Stale replayed turn after eviction must NOT emit duplicate notification");
    assert.equal(ibEv.json.items[0].message, "NEW_TURN_OK");
    if (ibEv.json?.batchId) {
      await rawHttp(d.state.port, "POST", "/inbox/ack", {
        headers: auth,
        body: { conversationId: "conv-ev", batchId: ibEv.json.batchId },
      });
    }

    // Drain & ACK keeper inbox and continuously poll GET /status -> daemon MUST still idle-exit naturally!
    const ibKeep = await rawHttp(d.state.port, "POST", "/inbox", {
      headers: auth,
      body: { conversationId: "conv-keeper" },
    });
    if (ibKeep.json?.batchId) {
      await rawHttp(d.state.port, "POST", "/inbox/ack", {
        headers: auth,
        body: { conversationId: "conv-keeper", batchId: ibKeep.json.batchId },
      });
    }

    let exited = false;
    d.proc.once("exit", () => { exited = true; });
    const deadline = Date.now() + 2500;
    while (!exited && Date.now() < deadline) {
      await rawHttp(d.state.port, "GET", "/status", { headers: auth }).catch(() => {});
      await rawHttp(d.state.port, "GET", `/status?threadId=${rootTid}`, { headers: auth }).catch(() => {});
      await sleep(120);
    }
    assert.equal(exited, true, "Continuous GET /status polling MUST NOT prevent daemon idle exit");
  } finally {
    await d.stop();
    rmDirSafe(tmp);
  }
});

await runTest("D4. P0 #4 Cold eviction blocks stale late resurrection, old cursor gets gap, fresh cursor after /resume works", async () => {
  const tmp = makeTempDir("cs-tree-d4-");
  const stateDir = path.join(tmp, "state");
  const repliesLog = path.join(tmp, "replies.jsonl");
  fs.writeFileSync(repliesLog, "", "utf8");
  const mockCwd = createMockCodexDir(tmp, repliesLog);

  // Set MAX_EVICTED_META=1 so evicting a 2nd thread forces 1st thread into coldEvictedThreads!
  const d = await startIsolatedDaemon(stateDir, mockCwd, {
    CODEX_BRIDGE_IDLE_MS: "400",
    CODEX_BRIDGE_IDLE_SWEEP_MS: "100",
    CODEX_BRIDGE_MAX_EVICTED_META: "1",
  });
  const auth = { Authorization: `Bearer ${d.state.token}` };

  try {
    // Keep daemon alive with a keeper thread whose inbox we hold unacked
    const keeper = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: { cwd: "/repo/cold", prompt: "KEEPER", ownerConversationId: "conv-cold-keep" },
    });
    assert.equal(keeper.status, 200);

    // Start & complete thread A, ACK its inbox, let it evict into evictedThreadMeta
    const sA = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: { cwd: "/repo/cold", prompt: "A_FIRST", ownerConversationId: "conv-cold-a" },
    });
    const tidA = sA.json.threadId;
    const oldTurnIdA = sA.json.turnId;
    await rawHttp(d.state.port, "POST", "/wait", { headers: auth, body: { threadId: tidA, after: sA.json.cursor, timeout: 3 } });
    const ibA = await rawHttp(d.state.port, "POST", "/inbox", { headers: auth, body: { conversationId: "conv-cold-a" } });
    if (ibA.json?.batchId) {
      await rawHttp(d.state.port, "POST", "/inbox/ack", { headers: auth, body: { conversationId: "conv-cold-a", batchId: ibA.json.batchId } });
    }
    await sleep(550);

    // Start & complete thread B, ACK its inbox, let it evict -> pushes thread A into coldEvictedThreads!
    const sB = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: { cwd: "/repo/cold", prompt: "B_FIRST", ownerConversationId: "conv-cold-b" },
    });
    const tidB = sB.json.threadId;
    await rawHttp(d.state.port, "POST", "/wait", { headers: auth, body: { threadId: tidB, after: sB.json.cursor, timeout: 3 } });
    const ibB = await rawHttp(d.state.port, "POST", "/inbox", { headers: auth, body: { conversationId: "conv-cold-b" } });
    if (ibB.json?.batchId) {
      await rawHttp(d.state.port, "POST", "/inbox/ack", { headers: auth, body: { conversationId: "conv-cold-b", batchId: ibB.json.batchId } });
    }
    await sleep(550);

    const stColdA = await rawHttp(d.state.port, "GET", `/status?threadId=${tidA}`, { headers: auth });
    assert.equal(stColdA.json.coldEvicted, true, "Thread A must be cold-evicted");

    // R2 P0 #3: Calling /wait on cold-evicted tidA MUST return cursor_gap WITHOUT resurrecting tidA or clearing cold protection!
    const wColdBeforeResume = await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: tidA, after: `${d.state.instanceId}:0`, timeout: 2 },
    });
    assert.equal(wColdBeforeResume.status, 200);
    assert.equal(wColdBeforeResume.json.wakeup, "cursor_gap");
    assert.equal(wColdBeforeResume.json.reason, "thread_evicted");
    const stStillCold = await rawHttp(d.state.port, "GET", `/status?threadId=${tidA}`, { headers: auth });
    assert.equal(stStillCold.json.coldEvicted, true, "/wait on cold-evicted thread must NOT clear coldEvicted protection");

    // Replay stale turn/started + turn/completed for cold-evicted tidA AFTER /wait -> MUST STILL NOT resurrect tidA!
    await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: keeper.json.threadId, prompt: `REPLAY_COLD_STALE:${tidA}` },
    });
    await sleep(120);
    const allAfterStale = await rawHttp(d.state.port, "GET", "/status", { headers: auth });
    assert.ok(!allAfterStale.json.threads.some((t) => t.threadId === tidA), "Cold-evicted thread must NOT be resurrected by late stale turn even after /wait");

    // Explicit /resume recovers tidA: old pre-eviction cursor gets cursor_gap, fresh post-resume cursor works,
    // AND replaying the pre-cold-eviction turnIdA STILL does NOT resurrect or duplicate-notify!
    const resA = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: tidA, ownerConversationId: "conv-cold-a" },
    });
    assert.equal(resA.status, 200);
    const wOld = await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: tidA, after: `${d.state.instanceId}:0`, timeout: 2 },
    });
    assert.equal(wOld.json.wakeup, "cursor_gap", "Old pre-cold-eviction cursor must report cursor_gap");

    const sendNew = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: tidA, prompt: `REPLAY_STALE_TURN:${oldTurnIdA}` },
    });
    assert.equal(sendNew.status, 200);
    const wFresh = await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: tidA, after: sendNew.json.cursor, timeout: 3 },
    });
    assert.equal(wFresh.json.wakeup, "turn_completed", "Fresh cursor after recovery MUST NOT trigger permanent cursor_gap");
    assert.equal(wFresh.json.message, "NEW_TURN_OK");

    const ibColdAfter = await rawHttp(d.state.port, "POST", "/inbox", {
      headers: auth,
      body: { conversationId: "conv-cold-a" },
    });
    assert.equal(ibColdAfter.json.items.length, 1, "Pre-cold-eviction stale turnId replayed after /resume must NOT emit duplicate notification");
    assert.equal(ibColdAfter.json.items[0].message, "NEW_TURN_OK");
  } finally {
    await d.stop();
    rmDirSafe(tmp);
  }
});

await runTest("D5. R3 P1 #1 Stalled write timeout & EPIPE fail cleanly AND reject trailing stdout frames", async () => {
  // D5a: Real stalled write callback (pipe backpressure -> WRITE_TIMEOUT) + trailing frames rejected
  {
    const tmp = makeTempDir("cs-tree-d5a-");
    const stateDir = path.join(tmp, "state");
    const repliesLog = path.join(tmp, "replies.jsonl");
    fs.writeFileSync(repliesLog, "", "utf8");
    const mockCwd = createMockCodexDir(tmp, repliesLog);

    const d = await startIsolatedDaemon(stateDir, mockCwd, {
      CODEX_BRIDGE_CANCEL_WRITE_TIMEOUT_MS: "250",
    });
    const auth = { Authorization: `Bearer ${d.state.token}` };

    try {
      const fillers = [];
      for (let i = 0; i < 6; i++) {
        const f = await rawHttp(d.state.port, "POST", "/start", {
          headers: auth,
          body: { cwd: "/repo/fail", ownerConversationId: `conv-filler-${i}` },
        });
        assert.equal(f.status, 200);
        fillers.push(f.json.threadId);
      }

      const start = await rawHttp(d.state.port, "POST", "/start", {
        headers: auth,
        body: { cwd: "/repo/fail", prompt: "SCENARIO_STALL_WRITE_TIMEOUT", ownerConversationId: "conv-stall" },
      });
      assert.equal(start.status, 200);

      // Saturate the paused child stdin pipe buffer (6 x 120 KiB = 720 KiB) in parallel so subsequent cancel write stalls until WRITE_TIMEOUT!
      const fillerReqs = fillers.map((ftid) =>
        rawHttp(d.state.port, "POST", "/send", {
          headers: auth,
          body: { threadId: ftid, prompt: "P".repeat(120 * 1024) },
        }).catch(() => {})
      );

      const w = await rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: start.json.threadId, after: start.json.cursor, timeout: 4 },
      });
      assert.equal(w.status, 200);
      assert.equal(w.json.wakeup, "daemon_error", "Stalled cancel write must fail connection with daemon_error");
      const errText = typeof w.json.error === "string" ? w.json.error : (w.json.error?.message || JSON.stringify(w.json.error || ""));
      assert.match(errText, /write timeout/i, `Error must reflect real WRITE_TIMEOUT, got: ${errText}`);

      // While daemon is in its brief pre-exit flush window, check that trailing stdout frames did NOT repopulate state or pendingRequests
      const stAfter = await rawHttp(d.state.port, "GET", `/status?threadId=${start.json.threadId}`, { headers: auth }).catch(() => null);
      if (stAfter && stAfter.status === 200) {
        assert.equal(stAfter.json.summary.status, "error", "Trailing turn/started after failure must NOT flip status back to running");
        assert.equal(stAfter.json.summary.activeTurnId, null, "Trailing turn/started must NOT repopulate activeTurnId");
        assert.equal(stAfter.json.pendingRequests.length, 0, "Trailing duplicate request after failure must NOT be re-accepted");
      }
      await Promise.all(fillerReqs);
    } finally {
      await d.stop();
      rmDirSafe(tmp);
    }
  }

  // D5b: Immediate stdin close (EPIPE write failure) + trailing frames rejected during drain
  {
    const tmp = makeTempDir("cs-tree-d5b-");
    const stateDir = path.join(tmp, "state");
    const repliesLog = path.join(tmp, "replies.jsonl");
    fs.writeFileSync(repliesLog, "", "utf8");
    const mockCwd = createMockCodexDir(tmp, repliesLog);

    const d = await startIsolatedDaemon(stateDir, mockCwd, {
      CODEX_BRIDGE_CANCEL_WRITE_TIMEOUT_MS: "250",
    });
    const auth = { Authorization: `Bearer ${d.state.token}` };

    try {
      const start = await rawHttp(d.state.port, "POST", "/start", {
        headers: auth,
        body: { cwd: "/repo/fail", prompt: "SCENARIO_CANCEL_WRITE_FAILURE", ownerConversationId: "conv-fail" },
      });
      assert.equal(start.status, 200);
      const w = await rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: start.json.threadId, after: start.json.cursor, timeout: 3 },
      });
      assert.equal(w.status, 200);
      assert.equal(w.json.wakeup, "daemon_error", "Failed cancel write must fail the connection & wake active waiter with daemon_error");
      await sleep(30);
      const stAfter = await rawHttp(d.state.port, "GET", `/status?threadId=${start.json.threadId}`, { headers: auth }).catch(() => null);
      if (stAfter && stAfter.status === 200) {
        assert.equal(stAfter.json.summary.status, "error", "Trailing turn/started during EPIPE drain must NOT repopulate state");
        assert.equal(stAfter.json.pendingRequests.length, 0, "Trailing duplicate request during EPIPE drain must NOT be re-accepted");
      }
    } finally {
      await d.stop();
      rmDirSafe(tmp);
    }
  }
});

await runTest("D6. R3 P1 #2 Unattached exclusion survives byte-budget & bucket exhaustion without retaining oversized metadata", async () => {
  const tmp = makeTempDir("cs-tree-d6-");
  const stateDir = path.join(tmp, "state");
  const repliesLog = path.join(tmp, "replies.jsonl");
  fs.writeFileSync(repliesLog, "", "utf8");
  const mockCwd = createMockCodexDir(tmp, repliesLog);

  const d = await startIsolatedDaemon(stateDir, mockCwd, {
    CODEX_BRIDGE_PENDING_BUF_MAX_THREADS: "2",
    CODEX_BRIDGE_PENDING_BUF_MAX_BYTES_PER_THREAD: "1024",
    CODEX_BRIDGE_PENDING_BUF_MAX_TOTAL_BYTES: "2048",
  });
  const auth = { Authorization: `Bearer ${d.state.token}` };

  try {
    const root = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: { cwd: "/repo/b", ownerConversationId: "conv-b" },
    });
    assert.equal(root.status, 200);

    // 1) Byte-budget exhaustion: oversized unattached subagent metadata (>1024 bytes) rejected by buffer budget,
    //    yet minimal exclusion record survives and blocks source-less /resume with 409!
    const s1 = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: root.json.threadId, prompt: "SCENARIO_OVERSIZED_UNATTACHED_SUB" },
    });
    assert.equal(s1.status, 200);
    await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: root.json.threadId, after: s1.json.cursor, timeout: 3 },
    });

    const rOversized = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-oversized-sub", ownerConversationId: "conv-b" },
    });
    assert.equal(rOversized.status, 409, "Exclusion must survive byte-budget rejection even when /resume omits source");

    // Now admit t-future-parent -> t-oversized-sub promotes to managed_subagent WITHOUT oversized agentPath/agentNickname/name!
    const rParent1 = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-future-parent", ownerConversationId: "conv-b" },
    });
    assert.equal(rParent1.status, 200);
    const stOversized = await rawHttp(d.state.port, "GET", "/status?threadId=t-oversized-sub", { headers: auth });
    assert.equal(stOversized.json.found, true);
    assert.equal(stOversized.json.summary.isSubagent, true);
    assert.equal(stOversized.json.summary.parentThreadId, "t-future-parent");
    assert.equal(stOversized.json.summary.agentPath, null, "Oversized agentPath must NOT be retained outside admission byte budget");
    assert.equal(stOversized.json.summary.agentNickname, null, "Oversized agentNickname must NOT be retained outside admission byte budget");

    // 2) Bucket-capacity exhaustion: 2 concurrent slow /reserves occupy MAX_THREADS=2 buckets while unattached subagent arrives
    const pSlow1 = rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-slow-bucket-1", ownerConversationId: "conv-b" },
    });
    const pSlow2 = rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-slow-bucket-2", ownerConversationId: "conv-b" },
    });
    const s2 = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: root.json.threadId, prompt: "SCENARIO_BUCKET_FULL_UNATTACHED_SUB" },
    });
    assert.equal(s2.status, 200);
    await Promise.all([
      pSlow1,
      pSlow2,
      rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: root.json.threadId, after: s2.json.cursor, timeout: 3 },
      }),
    ]);

    const rBucketFull = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-bucket-full-sub", ownerConversationId: "conv-b" },
    });
    assert.equal(rBucketFull.status, 409, "Exclusion must survive bucket-capacity exhaustion even when /resume omits source");

    const rParent2 = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-future-parent-2", ownerConversationId: "conv-b" },
    });
    assert.equal(rParent2.status, 200);
    const stBucketFull = await rawHttp(d.state.port, "GET", "/status?threadId=t-bucket-full-sub", { headers: auth });
    assert.equal(stBucketFull.json.found, true);
    assert.equal(stBucketFull.json.summary.isSubagent, true);
    assert.equal(stBucketFull.json.summary.agentPath, null, "Metadata dropped when bucket full must NOT leak into identity store");
    assert.equal(stBucketFull.json.summary.agentNickname, null, "Nickname dropped when bucket full must NOT leak into identity store");
  } finally {
    await d.stop();
    rmDirSafe(tmp);
  }
});

await runTest("D7. R5 P0 & P1 #1 Provisional roots block owner/approvals/prompts/children until verified, and thread/read teardown does NOT commit", async () => {
  // D7a: Provisional root observation-only isolation BEFORE late classification + descendant deferral & upgrade unlock
  //      + R6 P1 #1 (zero Hook enqueue/eviction) + R6 P1 #2 (sidebar hides historical child until root verified)
  {
    const tmp = makeTempDir("cs-tree-d7a-");
    const stateDir = path.join(tmp, "state");
    const codexHome = path.join(tmp, "codex-home");
    fs.mkdirSync(codexHome, { recursive: true });
    const dbPath = path.join(codexHome, "state_5.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, source TEXT, agent_nickname TEXT);`);
    // R7 P1: Even when SQLite has stale top_level source="vscode" for `t-prov-upgrade`, live sourceVerified: false MUST stay authoritative!
    db.prepare("INSERT INTO threads (id, cwd, model, source, agent_nickname) VALUES (?, ?, ?, ?, ?)").run(
      "t-prov-upgrade",
      "D:\\Desktop\\a",
      "gpt-6.2-sol",
      "vscode",
      null
    );
    db.prepare("INSERT INTO threads (id, cwd, model, source, agent_nickname) VALUES (?, ?, ?, ?, ?)").run(
      "t-prov-hist-child",
      "D:\\Desktop\\a",
      "gpt-6.2-astra",
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: "t-prov-upgrade", depth: 1, agent_path: "/root/hist_child", agent_nickname: "Planck" } } }),
      "Planck"
    );
    db.close();

    const repliesLog = path.join(tmp, "replies.jsonl");
    fs.writeFileSync(repliesLog, "", "utf8");
    const mockCwd = createMockCodexDir(tmp, repliesLog);
    const d = await startIsolatedDaemon(stateDir, mockCwd);
    const auth = { Authorization: `Bearer ${d.state.token}` };

    const prevStateDir = process.env.CODEX_BRIDGE_STATE_DIR;
    const prevCodexHome = process.env.CODEX_HOME;
    const prevStateDb = process.env.CODEX_STATE_DB;

    try {
      // Dedicated verified root holding the OLDEST 1 notification in conv-verified-keep, plus 10 verified filler threads
      // filling the shared global queue to the exact production cap MAX_GLOBAL_NOTIFS=500 (1 + 9*50 + 49 = 500)!
      const verifiedKeeper = await rawHttp(d.state.port, "POST", "/start", {
        headers: auth,
        body: { cwd: "/repo/a", prompt: "VERIFIED_NOTIF_KEEP", ownerConversationId: "conv-verified-keep" },
      });
      assert.equal(verifiedKeeper.status, 200);
      await rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: verifiedKeeper.json.threadId, after: verifiedKeeper.json.cursor, timeout: 3 },
      });

      for (let fi = 0; fi < 10; fi++) {
        // 1 (verifiedKeeper) + 9*50 (450) + 47 (filler 9) + 2 (driver trigPre & trigFlood) = 500 exact MAX_GLOBAL_NOTIFS!
        const fillCount = fi < 9 ? 50 : 47;
        const vf = await rawHttp(d.state.port, "POST", "/start", {
          headers: auth,
          body: { cwd: "/repo/a", prompt: `SCENARIO_VERIFIED_FILL:${fillCount}`, ownerConversationId: `conv-cap-${fi}` },
        });
        assert.equal(vf.status, 200);
        await rawHttp(d.state.port, "POST", "/wait", {
          headers: auth,
          body: { threadId: vf.json.threadId, after: vf.json.cursor, timeout: 3 },
        });
      }

      // Use an unowned verified driver so its trigger turns stay independent of the 500-item verified queue test
      // (Note: verifiedKeeper + 9*50 + 49 = 500 notifications are already in the shared global queue!)
      const driver = await rawHttp(d.state.port, "POST", "/start", {
        headers: auth,
        body: { cwd: "/repo/a" },
      });
      assert.equal(driver.status, 200);

      // 1) Requesting /resume --prompt OR /resume --claim on unverified thread MUST fail 409 BEFORE sending prompt or binding owner!
      const rPromptBlocked = await rawHttp(d.state.port, "POST", "/resume", {
        headers: auth,
        body: { threadId: "t-prov-isolated", prompt: "PROVISIONAL_PROMPT_BLOCKED", ownerConversationId: "conv-prov" },
      });
      assert.equal(rPromptBlocked.status, 409, "Resume with --prompt on unverified provisional root must return 409");

      const rClaimBlocked = await rawHttp(d.state.port, "POST", "/resume", {
        headers: auth,
        body: { threadId: "t-prov-isolated", claimOwner: true, ownerConversationId: "conv-prov" },
      });
      assert.equal(rClaimBlocked.status, 409, "Resume with --claim on unverified provisional root must return 409");

      // 2) Plain observation-only /resume succeeds (200) WITHOUT binding owner
      const rObs = await rawHttp(d.state.port, "POST", "/resume", {
        headers: auth,
        body: { threadId: "t-prov-isolated", ownerConversationId: "conv-prov" },
      });
      assert.equal(rObs.status, 200);
      assert.equal(rObs.json.ownerConversationId, null, "Provisional root must NOT bind owner before verification");

      // 3) BEFORE late classification arrives: /send, /steer, /interrupt all return 409; approval is cancelled & never published; child is deferred!
      for (const [route, body] of [
        ["/send", { threadId: "t-prov-isolated", prompt: "SCENARIO_PROV_SEND_SHOULD_NOT_RUN" }],
        ["/steer", { threadId: "t-prov-isolated", prompt: "SCENARIO_PROV_SEND_SHOULD_NOT_RUN", fallbackSend: true }],
        ["/interrupt", { threadId: "t-prov-isolated" }],
      ]) {
        const res = await rawHttp(d.state.port, "POST", route, { headers: auth, body });
        assert.equal(res.status, 409, `Provisional root must reject ${route} with 409 before verification`);
      }

      const trigPre = await rawHttp(d.state.port, "POST", "/send", {
        headers: auth,
        body: { threadId: driver.json.threadId, prompt: "SCENARIO_PROV_BEFORE_CLASSIFY" },
      });
      await rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: driver.json.threadId, after: trigPre.json.cursor, timeout: 3 },
      });
      await sleep(40);

      const stProv = await rawHttp(d.state.port, "GET", "/status?threadId=t-prov-isolated", { headers: auth });
      assert.equal(stProv.json.summary.sourceVerified, false);
      assert.equal(stProv.json.summary.ownerConversationId, null);
      assert.equal(stProv.json.pendingRequests.length, 0, "Approval on provisional root MUST NOT be published to pendingRequests");
      const repliesProv = fs.readFileSync(repliesLog, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      assert.ok(!repliesProv.some((r) => r.kind === "UNEXPECTED_PROVISIONAL_TURN_START"), "Zero turn/start RPCs may cross boundary while provisional");
      assert.ok(repliesProv.some((r) => r.result?.decision === "cancel"), "Provisional approval must be cancelled cleanly");

      // 3b) R6 P1 #1 + R7 P2: Global queue is at exact production cap MAX_GLOBAL_NOTIFS=500 (verifiedKeeper holds oldest).
      //     (Drain driver's 1 trigger notification first so queue stays strictly at 500 before provisional terminals!)
      //     Provisional terminals are observable via /wait, enqueue ZERO Hook notifications, and NEVER evict verifiedKeeper!
      const wProvWaitP = rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: "t-prov-isolated", after: rObs.json.cursor, forceWait: true, timeout: 4 },
      });
      await sleep(20);
      const trigFlood = await rawHttp(d.state.port, "POST", "/send", {
        headers: auth,
        body: { threadId: driver.json.threadId, prompt: "SCENARIO_PROV_TERMINAL_FLOOD" },
      });
      await rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: driver.json.threadId, after: trigFlood.json.cursor, timeout: 3 },
      });
      const wProvTerm = await wProvWaitP;
      assert.equal(wProvTerm.status, 200);
      assert.equal(wProvTerm.json.wakeup, "turn_completed", "Provisional terminal must still be observable through /wait");
      await sleep(40);
      const allCapStatus = (await rawHttp(d.state.port, "GET", "/status", { headers: auth })).json;
      const totalQueuedNotifs = allCapStatus.threads.reduce((acc, t) => acc + (t.unackedNotificationsCount || 0), 0);
      assert.equal(totalQueuedNotifs, 500, "Global notification queue must be at exact production cap MAX_GLOBAL_NOTIFS=500");
      const stProvAfterFlood = await rawHttp(d.state.port, "GET", "/status?threadId=t-prov-isolated", { headers: auth });
      assert.equal(stProvAfterFlood.json.summary.unackedNotificationsCount, 0, "Provisional root must enqueue ZERO Hook notifications");
      const ibVerified = await rawHttp(d.state.port, "POST", "/inbox", {
        headers: auth,
        body: { conversationId: "conv-verified-keep" },
      });
      assert.equal(ibVerified.json.items.length, 1, "Oldest verified root notification MUST NOT be evicted at MAX_GLOBAL_NOTIFS=500 by provisional terminals");
      assert.equal((ibVerified.json.overflows || []).length, 0, "Verified root must experience ZERO overflow from provisional terminals");

      // Child attached to provisional parent MUST stay deferred (NOT admitted as managed_subagent)
      const stProvChildBefore = await rawHttp(d.state.port, "GET", "/status?threadId=t-prov-child", { headers: auth });
      assert.equal(stProvChildBefore.json.found, false, "Descendant attachment must be deferred while root is provisional");
      assert.ok(!fs.existsSync(path.join(stateDir, "logs", "t-prov-child.jsonl")), "Deferred child must not create log file while parent provisional");

      // 4) Late reclassification as internal_ignored revokes provisional root AND drops deferred child permanently
      const trigRev = await rawHttp(d.state.port, "POST", "/send", {
        headers: auth,
        body: { threadId: driver.json.threadId, prompt: "SCENARIO_PROV_REVOKE_INTERNAL" },
      });
      await rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: driver.json.threadId, after: trigRev.json.cursor, timeout: 3 },
      });
      await sleep(40);
      const stRevParent = await rawHttp(d.state.port, "GET", "/status?threadId=t-prov-isolated", { headers: auth });
      const stRevChild = await rawHttp(d.state.port, "GET", "/status?threadId=t-prov-child", { headers: auth });
      assert.equal(stRevParent.json.found, false);
      assert.equal(stRevChild.json.found, false, "Child of revoked provisional root must never remain admitted");
      const rChildResume = await rawHttp(d.state.port, "POST", "/resume", {
        headers: auth,
        body: { threadId: "t-prov-child", ownerConversationId: "conv-prov" },
      });
      assert.equal(rChildResume.status, 409);

      // 5) Positive upgrade path + R6 P1 #2 sidebar historical child deferral until root is verified!
      const rUp = await rawHttp(d.state.port, "POST", "/resume", {
        headers: auth,
        body: { threadId: "t-prov-upgrade", ownerConversationId: "conv-prov" },
      });
      assert.equal(rUp.status, 200);
      // Pre-existing historical child log on disk paired with SQLite parent edge pointing to provisional `t-prov-upgrade`,
      // PLUS a stale rootParentThreadId pointing to a DIFFERENT verified root (`verifiedKeeper`)!
      // R7 P1: Neither stale SQLite `source:"vscode"` on `t-prov-upgrade` NOR stale `rootParentThreadId` fallback may attach this child before verification!
      fs.writeFileSync(
        path.join(stateDir, "logs", "t-prov-hist-child.jsonl"),
        JSON.stringify({
          ts: "2026-11-28T09:00:00Z",
          kind: "thread_meta",
          isSubagent: true,
          parentThreadId: "t-prov-upgrade",
          rootParentThreadId: verifiedKeeper.json.threadId,
        }) + "\n" +
        JSON.stringify({ ts: "2026-11-28T09:00:01Z", kind: "agentMessage_full", phase: "final_answer", text: "Hist child reply" }) + "\n",
        "utf8"
      );

      const tUpChild = await rawHttp(d.state.port, "POST", "/send", {
        headers: auth,
        body: { threadId: driver.json.threadId, prompt: "SCENARIO_PROV_UPGRADE_CHILD_FIRST" },
      });
      await rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: driver.json.threadId, after: tUpChild.json.cursor, timeout: 3 },
      });
      const stUpChildBefore = await rawHttp(d.state.port, "GET", "/status?threadId=t-prov-upgrade-child", { headers: auth });
      assert.equal(stUpChildBefore.json.found, false, "Child stays deferred before parent verification");

      // R6 P1 #2: Check sidebar BEFORE verification -> provisional root shown standalone, historical child HIDDEN!
      process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
      process.env.CODEX_HOME = codexHome;
      process.env.CODEX_STATE_DB = dbPath;
      const { buildPanelState, resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");
      resetCachesForTest();
      const liveBefore = (await rawHttp(d.state.port, "GET", "/status", { headers: auth })).json;
      const panelBefore = await buildPanelState({}, { liveStatusOverride: liveBefore });
      assert.ok(panelBefore.sessions.some((s) => s.threadId === "t-prov-upgrade" && !s.isSubagent), "Provisional root preserved as standalone observation row in sidebar");
      assert.ok(!panelBefore.sessions.some((s) => s.threadId === "t-prov-hist-child"), "Historical child MUST stay hidden in sidebar while root is provisional");

      const tUpVerify = await rawHttp(d.state.port, "POST", "/send", {
        headers: auth,
        body: { threadId: driver.json.threadId, prompt: "SCENARIO_PROV_UPGRADE_VERIFY" },
      });
      await rawHttp(d.state.port, "POST", "/wait", {
        headers: auth,
        body: { threadId: driver.json.threadId, after: tUpVerify.json.cursor, timeout: 3 },
      });
      await sleep(40);

      const stUpChildAfter = await rawHttp(d.state.port, "GET", "/status?threadId=t-prov-upgrade-child", { headers: auth });
      assert.equal(stUpChildAfter.json.found, true, "Deferred child unlocks as managed_subagent once provisional root is verified");
      assert.equal(stUpChildAfter.json.summary.isSubagent, true);
      assert.equal(stUpChildAfter.json.summary.parentThreadId, "t-prov-upgrade");

      // R6 P1 #2: Check sidebar AFTER verification -> ETag invalidates & historical child NOW attaches under verified root!
      const liveAfter = (await rawHttp(d.state.port, "GET", "/status", { headers: auth })).json;
      const panelAfter = await buildPanelState({ etag: panelBefore.etag }, { liveStatusOverride: liveAfter });
      assert.ok(!panelAfter.unchanged, "Verifying provisional root must invalidate sidebar ETag");
      assert.ok(
        panelAfter.sessions.some((s) => s.threadId === "t-prov-hist-child" && s.isSubagent && s.rootParentThreadId === "t-prov-upgrade"),
        "Historical child must attach under verified root in sidebar after verification"
      );

      const sendAfterVerify = await rawHttp(d.state.port, "POST", "/send", {
        headers: auth,
        body: { threadId: "t-prov-upgrade", prompt: "NOW_VERIFIED" },
      });
      assert.equal(sendAfterVerify.status, 200, "Verified root accepts /send normally");
    } finally {
      if (prevStateDir === undefined) delete process.env.CODEX_BRIDGE_STATE_DIR;
      else process.env.CODEX_BRIDGE_STATE_DIR = prevStateDir;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevStateDb === undefined) delete process.env.CODEX_STATE_DB;
      else process.env.CODEX_STATE_DB = prevStateDb;
      await d.stop();
      rmDirSafe(tmp);
    }
  }

  // D7b: R4 P1 #2 — Connection teardown during thread/read verification MUST propagate error and NEVER commit provisional root!
  {
    const tmp = makeTempDir("cs-tree-d7b-");
    const stateDir = path.join(tmp, "state");
    const repliesLog = path.join(tmp, "replies.jsonl");
    fs.writeFileSync(repliesLog, "", "utf8");
    const mockCwd = createMockCodexDir(tmp, repliesLog);
    const d = await startIsolatedDaemon(stateDir, mockCwd);
    const auth = { Authorization: `Bearer ${d.state.token}` };

    try {
      const rTear = await rawHttp(d.state.port, "POST", "/resume", {
        headers: auth,
        body: { threadId: "t-resume-read-teardown", ownerConversationId: "conv-tear" },
      }).catch((e) => ({ status: 0, err: e }));
      assert.notEqual(rTear.status, 200, "Connection teardown during thread/read MUST NOT return 200 or commit provisional root");
      assert.ok(
        !fs.existsSync(path.join(stateDir, "logs", "t-resume-read-teardown.jsonl")),
        "Aborted /resume during teardown must NOT write thread_meta log"
      );
    } finally {
      await d.stop();
      rmDirSafe(tmp);
    }
  }
});

await runTest("D8. R5 P1 #2 Positive source received after eviction persists verify_root without recreating ThreadState & appears in offline sidebar", async () => {
  const tmp = makeTempDir("cs-tree-d8-");
  const stateDir = path.join(tmp, "state");
  const codexHome = path.join(tmp, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  const dbPath = path.join(codexHome, "state_5.sqlite");
  // SQLite intentionally missing `source` column so sidebar relies strictly on persisted thread_meta classification!
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT);`);
  db.prepare("INSERT INTO threads (id, cwd, model) VALUES (?, ?, ?)").run("t-evict-prov-verify", "D:\\Desktop\\evict", "gpt-6.2-sol");
  db.close();

  const repliesLog = path.join(tmp, "replies.jsonl");
  fs.writeFileSync(repliesLog, "", "utf8");
  const mockCwd = createMockCodexDir(tmp, repliesLog);

  const d = await startIsolatedDaemon(stateDir, mockCwd, {
    CODEX_BRIDGE_IDLE_MS: "400",
    CODEX_BRIDGE_IDLE_SWEEP_MS: "100",
  });
  const auth = { Authorization: `Bearer ${d.state.token}` };

  const prevStateDir = process.env.CODEX_BRIDGE_STATE_DIR;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevStateDb = process.env.CODEX_STATE_DB;

  try {
    // Keep daemon alive with keeper thread holding unacked inbox notification
    const keeper = await rawHttp(d.state.port, "POST", "/start", {
      headers: auth,
      body: { cwd: "/repo/evict", prompt: "KEEPER_EVICT", ownerConversationId: "conv-ev-keep" },
    });
    assert.equal(keeper.status, 200);

    // Resume provisional root & wait for it to evict from memory (>400ms)
    const rProv = await rawHttp(d.state.port, "POST", "/resume", {
      headers: auth,
      body: { threadId: "t-evict-prov-verify" },
    });
    assert.equal(rProv.status, 200);
    await sleep(600);

    const stEvicted = await rawHttp(d.state.port, "GET", "/status?threadId=t-evict-prov-verify", { headers: auth });
    assert.equal(stEvicted.json.evicted, true, "Provisional root must be evicted from live memory");

    process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
    process.env.CODEX_HOME = codexHome;
    process.env.CODEX_STATE_DB = dbPath;
    const { buildPanelState, resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");

    // Offline sidebar BEFORE verification: provisional_root log with no SQLite source must stay held back
    resetCachesForTest();
    const panelBefore = await buildPanelState({}, { liveStatusOverride: null });
    assert.ok(
      !panelBefore.sessions.some((s) => s.threadId === "t-evict-prov-verify"),
      "Unverified evicted provisional root must stay held back offline before verify_root"
    );

    // Emit positive top_level thread/started for ALREADY-EVICTED thread -> must persist verify_root WITHOUT recreating ThreadState!
    const trig = await rawHttp(d.state.port, "POST", "/send", {
      headers: auth,
      body: { threadId: keeper.json.threadId, prompt: "SCENARIO_VERIFY_EVICTED_PROVISIONAL" },
    });
    await rawHttp(d.state.port, "POST", "/wait", {
      headers: auth,
      body: { threadId: keeper.json.threadId, after: trig.json.cursor, timeout: 3 },
    });
    await sleep(40);

    const allLive = await rawHttp(d.state.port, "GET", "/status", { headers: auth });
    assert.ok(
      !allLive.json.threads.some((t) => t.threadId === "t-evict-prov-verify"),
      "Verifying evicted provisional root must NOT recreate live ThreadState"
    );

    const logLines = fs
      .readFileSync(path.join(stateDir, "logs", "t-evict-prov-verify.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.ok(
      logLines.some((r) => r.kind === "thread_meta" && r.action === "verify_root" && r.classification === "root" && r.sourceVerified === true),
      "verify_root must be persisted directly to evicted thread log"
    );

    // Offline sidebar AFTER verification: now visible as top-level root even without SQLite source!
    resetCachesForTest();
    const panelAfter = await buildPanelState({}, { liveStatusOverride: null });
    assert.ok(
      panelAfter.sessions.some((s) => s.threadId === "t-evict-prov-verify" && !s.isSubagent),
      "Evicted provisional root verified via late top_level thread/started must appear in offline sidebar"
    );
  } finally {
    if (prevStateDir === undefined) delete process.env.CODEX_BRIDGE_STATE_DIR;
    else process.env.CODEX_BRIDGE_STATE_DIR = prevStateDir;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevStateDb === undefined) delete process.env.CODEX_STATE_DB;
    else process.env.CODEX_STATE_DB = prevStateDb;
    await d.stop();
    rmDirSafe(tmp);
  }
});

// ============================================================================
// 3. Sidecar main.mjs Isolated Aggregation, SQLite Degradation & ETag Tests
// ============================================================================
await runTest("S1. Panel SQLite PRAGMA column fallback, lock backoff, 40-root window, orphans & ETag", async () => {
  const tmp = makeTempDir("cs-tree-s1-");
  const stateDir = path.join(tmp, "state");
  const logsDir = path.join(stateDir, "logs");
  const codexHome = path.join(tmp, "codex-home");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  const dbPath = path.join(codexHome, "state_5.sqlite");
  process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
  process.env.CODEX_HOME = codexHome;
  process.env.CODEX_STATE_DB = dbPath;

  const { buildPanelState, resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");

  try {
    // Create SQLite DB intentionally MISSING `agent_role` column to verify per-column PRAGMA fallback!
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        cwd TEXT,
        model TEXT,
        source TEXT,
        agent_nickname TEXT
      );
    `);

    const insertRow = db.prepare("INSERT INTO threads (id, cwd, model, source, agent_nickname) VALUES (?, ?, ?, ?, ?)");
    const writeLog = (tid, lines, mtimeOffsetMs = 0) => {
      const fp = path.join(logsDir, `${tid}.jsonl`);
      fs.writeFileSync(fp, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
      const t = new Date(Date.now() - mtimeOffsetMs);
      fs.utimesSync(fp, t, t);
    };

    // 45 root threads
    for (let i = 1; i <= 45; i++) {
      const tid = `root-${String(i).padStart(2, "0")}`;
      const cwd = i <= 5 ? "\\\\?\\D:\\Desktop\\hyperbuddy" : "D:\\Desktop\\codex-supervisor";
      insertRow.run(tid, cwd, "gpt-6.2-sol", "vscode", null);
      writeLog(
        tid,
        [
          { ts: "2026-11-28T09:00:00Z", kind: "thread_meta", action: "start", name: `Root ${i}`, cwd: cleanPathPrefix(cwd), model: "gpt-6.2-sol" },
          { ts: "2026-11-28T09:00:01Z", kind: "supervisor_prompt", action: "start", turnId: `turn-${i}`, prompt: `Task ${i}` },
          { ts: "2026-11-28T09:00:02Z", kind: "agentMessage_full", turnId: `turn-${i}`, itemId: `item-${i}`, phase: "final_answer", text: `Done ${i}` },
        ],
        i * 1000
      );
    }

    // Legacy vscode log WITHOUT thread_meta -> MUST be preserved!
    insertRow.run("legacy-vscode-1", "D:\\Desktop\\dstest", "gpt-6.2-astra", "vscode", null);
    writeLog(
      "legacy-vscode-1",
      [{ ts: "2026-11-28T08:00:00Z", kind: "agentMessage_full", turnId: "t-leg", phase: "final_answer", text: "Legacy reply" }],
      500
    );

    // Historical subagent of root-01 (no thread_meta, classified via SQLite `source` even without `agent_role`!)
    insertRow.run(
      "hist-sub-1",
      "D:\\Desktop\\other-cwd",
      "gpt-6.2-astra",
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: "root-01", depth: 1, agent_path: "/root/m2_audit", agent_nickname: "Heisenberg" } } }),
      "Heisenberg"
    );
    writeLog(
      "hist-sub-1",
      [{ ts: "2026-11-28T09:01:00Z", kind: "agentMessage_full", turnId: "t-sub", phase: "commentary", text: "Checking M2..." }],
      100
    );

    // Historical orphan subagent (parent does NOT exist in logs) -> MUST be hidden, disk file untouched!
    insertRow.run(
      "hist-orphan-1",
      "D:\\Desktop\\hyperbuddy",
      "gpt-6.2-astra",
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: "missing-parent", depth: 1, agent_path: "/root/orphan" } } }),
      "Bohr"
    );
    writeLog("hist-orphan-1", [{ ts: "2026-11-28T09:02:00Z", kind: "agentMessage_full", phase: "commentary", text: "Orphan" }], 50);

    // Internal guardian log -> MUST be hidden!
    insertRow.run("hist-guardian-1", "D:\\Desktop\\hyperbuddy", "gpt-6.2-astra", JSON.stringify({ internal: "guardian" }), null);
    writeLog("hist-guardian-1", [{ ts: "2026-11-28T09:02:00Z", kind: "agentMessage_full", phase: "commentary", text: "Guard" }], 40);

    // R9 P1: SQLite-ONLY ignored guardian (NO local log!) + historical child pointing to it with stale rootParentThreadId="root-01"
    // -> MUST NOT look missing and MUST NOT attach to root-01 via stale fallback!
    insertRow.run("sqlite-only-guardian-1", "D:\\Desktop\\hyperbuddy", "gpt-6.2-astra", JSON.stringify({ internal: "guardian" }), null);
    insertRow.run(
      "child-of-sqlite-guardian-1",
      "D:\\Desktop\\hyperbuddy",
      "gpt-6.2-astra",
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: "sqlite-only-guardian-1", depth: 1, agent_path: "/root/bad_fb" } } }),
      "Gauss"
    );
    writeLog(
      "child-of-sqlite-guardian-1",
      [
        { ts: "2026-11-28T09:02:00Z", kind: "thread_meta", isSubagent: true, parentThreadId: "sqlite-only-guardian-1", rootParentThreadId: "root-01" },
        { ts: "2026-11-28T09:02:01Z", kind: "agentMessage_full", phase: "final_answer", text: "Must not attach to root-01" },
      ],
      35
    );

    // R10 P1: (a) Present SQLite-only ancestor with source=NULL + child with stale rootParentThreadId="root-01" -> MUST NOT fallback!
    insertRow.run("sqlite-only-null-source-1", "D:\\Desktop\\hyperbuddy", "gpt-6.2-astra", null, null);
    writeLog(
      "child-of-sqlite-null-source-1",
      [
        { ts: "2026-11-28T09:02:00Z", kind: "thread_meta", isSubagent: true, parentThreadId: "sqlite-only-null-source-1", rootParentThreadId: "root-01" },
        { ts: "2026-11-28T09:02:01Z", kind: "agentMessage_full", phase: "final_answer", text: "Null source parent" },
      ],
      34
    );

    // R10 P1: (b) Child whose direct parent is genuinely absent from logs & SQLite, carrying valid rootParentThreadId="root-01":
    //   - When lookup is skipped by ancestor budget (maxAncestorLookups=0) -> MUST stay hidden (fail-closed)!
    //   - When lookup runs within budget and confirms absence -> attaches to root-01!
    writeLog(
      "child-of-confirmed-absent-1",
      [
        { ts: "2026-11-28T09:02:00Z", kind: "thread_meta", isSubagent: true, parentThreadId: "truly-absent-mid-1", rootParentThreadId: "root-01" },
        { ts: "2026-11-28T09:02:01Z", kind: "agentMessage_full", phase: "final_answer", text: "Absent mid parent" },
      ],
      33
    );

    db.close();
    resetCachesForTest();

    // Live daemon reports hist-sub-1 as RUNNING -> default activeThreadId MUST STILL pick a TOP-LEVEL root, NOT hist-sub-1!
    const liveRunningSub = {
      threads: [
        {
          threadId: "hist-sub-1",
          isSubagent: true,
          parentThreadId: "root-01",
          rootParentThreadId: "root-01",
          status: "running",
          updatedAt: "2026-11-28T09:05:00.000Z",
          inFlightDraft: "Streaming...",
          inFlightDraftItemIds: ["draft-1"],
        },
      ],
      pendingRequests: [],
    };

    const st1 = await buildPanelState({}, { liveStatusOverride: liveRunningSub });
    const rootSessions = st1.sessions.filter((s) => !s.isSubagent);
    assert.equal(rootSessions.length, 40, "Window caps at 40 top-level roots");
    assert.ok(st1.sessions.some((s) => s.threadId === "legacy-vscode-1" && !s.isSubagent), "Legacy vscode log preserved");
    assert.ok(!st1.sessions.some((s) => s.threadId === "hist-orphan-1"), "Historical orphan subagent hidden");
    assert.ok(!st1.sessions.some((s) => s.threadId === "hist-guardian-1"), "Internal guardian hidden");
    assert.ok(!st1.sessions.some((s) => s.threadId === "sqlite-only-guardian-1"), "SQLite-only guardian must NOT be added as display candidate");
    assert.ok(!st1.sessions.some((s) => s.threadId === "child-of-sqlite-guardian-1"), "Child of SQLite-only ignored guardian must NOT attach to root-01 via stale rootParentThreadId fallback");
    assert.ok(!st1.sessions.some((s) => s.threadId === "sqlite-only-null-source-1"), "SQLite-only source=NULL ancestor must NOT be added as display candidate");
    assert.ok(!st1.sessions.some((s) => s.threadId === "child-of-sqlite-null-source-1"), "Child of present SQLite source=NULL ancestor must NOT trigger stale fallback");
    assert.ok(st1.sessions.some((s) => s.threadId === "child-of-confirmed-absent-1" && s.rootParentThreadId === "root-01"), "Child of affirmatively confirmed-absent ancestor attaches to verified rootParentThreadId");

    // R10 P1: When ancestor lookup is skipped by budget (maxAncestorLookups=0), fallback MUST fail closed (NOT attach)!
    resetCachesForTest();
    const stBudgetExhausted = await buildPanelState({}, { liveStatusOverride: liveRunningSub, maxAncestorLookups: 0 });
    assert.ok(
      !stBudgetExhausted.sessions.some((s) => s.threadId === "child-of-confirmed-absent-1"),
      "Budget-skipped ancestor lookup must fail closed and block recorded rootParentThreadId fallback"
    );

    // R11 P1: Per-ID freshness for negative ancestor misses!
    // 1) Poll at t0 -> confirms `truly-absent-mid-1` absent & attaches `child-of-confirmed-absent-1` to `root-01`.
    // 2) Insert `truly-absent-mid-1` into SQLite as a SQLite-only `guardian`.
    // 3) Poll again past 15s TTL WITHOUT resetting caches -> primary lookup refreshes allIds first, yet ancestor miss
    //    MUST still expire independently, detect the guardian, and drop `child-of-confirmed-absent-1`!
    resetCachesForTest();
    const t0 = Date.now();
    const stFreshMiss = await buildPanelState({}, { liveStatusOverride: liveRunningSub, nowMs: t0 });
    assert.ok(
      stFreshMiss.sessions.some((s) => s.threadId === "child-of-confirmed-absent-1" && s.rootParentThreadId === "root-01"),
      "Child attaches while absent parent miss is fresh"
    );
    const dbLateGuard = new DatabaseSync(dbPath);
    dbLateGuard
      .prepare("INSERT INTO threads (id, cwd, model, source, agent_nickname) VALUES (?, ?, ?, ?, ?)")
      .run("truly-absent-mid-1", "D:\\Desktop\\hyperbuddy", "gpt-6.2-astra", JSON.stringify({ internal: "guardian" }), null);
    dbLateGuard.close();
    const stAfterTtl = await buildPanelState({}, { liveStatusOverride: liveRunningSub, nowMs: t0 + 16_000 });
    assert.ok(
      !stAfterTtl.sessions.some((s) => s.threadId === "child-of-confirmed-absent-1"),
      "After cache TTL expires (without resetCachesForTest), newly inserted SQLite-only guardian MUST invalidate old miss and hide child"
    );
    resetCachesForTest();
    assert.ok(fs.existsSync(path.join(logsDir, "hist-orphan-1.jsonl")), "Orphan disk file NOT deleted");

    const subNode = st1.sessions.find((s) => s.threadId === "hist-sub-1");
    assert.ok(subNode && subNode.isSubagent, "Historical subagent attached");
    assert.equal(subNode.shortName, "m2_audit");
    assert.equal(subNode.name, "m2_audit · Heisenberg");
    assert.equal(subNode.projectName, "hyperbuddy", "Subagent inherits root project grouping");
    assert.equal(subNode.displayCount, 1, "Subagent displayCount counts narration so not misleading 0");
    assert.equal(st1.active.meta, st1.sessions.find((s) => s.threadId === st1.activeThreadId), "sessions[] & active.meta share exact merged metadata");
    assert.equal(st1.active.meta.isSubagent, false, "Default activeThreadId MUST be a top-level root, never hijacked by running subagent");

    // Requesting the 45th root explicitly keeps it inside the 40-root window
    const st45 = await buildPanelState({ threadId: "root-45" }, { liveStatusOverride: liveRunningSub });
    assert.equal(st45.activeThreadId, "root-45");
    assert.ok(st45.sessions.some((s) => s.threadId === "root-45"));

    // ETag stability on idle live-only thread + precise invalidation on draftItemIds change (same text!)
    const liveDraft1 = {
      threads: [
        {
          threadId: "root-01",
          status: "running",
          updatedAt: "2026-11-28T09:10:00.000Z",
          inFlightDraft: "Hello",
          inFlightDraftItemIds: ["item-A"],
        },
      ],
      pendingRequests: [],
    };
    const e1 = await buildPanelState({ threadId: "root-01" }, { liveStatusOverride: liveDraft1 });
    const e1Repeat = await buildPanelState({ threadId: "root-01", etag: e1.etag }, { liveStatusOverride: liveDraft1 });
    assert.equal(e1Repeat.unchanged, true, "Identical state must return unchanged: true");

    const liveDraft2 = {
      threads: [
        {
          threadId: "root-01",
          status: "running",
          updatedAt: "2026-11-28T09:10:00.000Z",
          inFlightDraft: "Hello",
          inFlightDraftItemIds: ["item-B"], // same text, different itemId!
        },
      ],
      pendingRequests: [],
    };
    const e2 = await buildPanelState({ threadId: "root-01", etag: e1.etag }, { liveStatusOverride: liveDraft2 });
    assert.ok(!e2.unchanged, "Same draft text with changed inFlightDraftItemIds MUST invalidate ETag");

    // R2 P1 #3: Changing ONLY parent segment of agentPath (leaf shortName unchanged) MUST invalidate ETag!
    const livePath1 = {
      threads: [
        {
          threadId: "hist-sub-1",
          isSubagent: true,
          parentThreadId: "root-01",
          rootParentThreadId: "root-01",
          agentPath: "/root/group_a/m2_audit",
          agentNickname: "Heisenberg",
          status: "idle",
          updatedAt: "2026-11-28T09:10:00.000Z",
        },
      ],
      pendingRequests: [],
    };
    const livePath2 = {
      threads: [
        {
          threadId: "hist-sub-1",
          isSubagent: true,
          parentThreadId: "root-01",
          rootParentThreadId: "root-01",
          agentPath: "/root/group_b/m2_audit",
          agentNickname: "Heisenberg",
          status: "idle",
          updatedAt: "2026-11-28T09:10:00.000Z",
        },
      ],
      pendingRequests: [],
    };
    const p1 = await buildPanelState({ threadId: "root-01" }, { liveStatusOverride: livePath1 });
    const p2 = await buildPanelState({ threadId: "root-01", etag: p1.etag }, { liveStatusOverride: livePath2 });
    assert.ok(!p2.unchanged, "Changing only parent segment of agentPath MUST invalidate ETag");

    // R12 P1: Prime a fresh absent-ancestor miss, then lock SQLite & add an uncached log so primary lookup hits lock backoff ->
    // cached miss MUST NOT bypass active lock backoff to attach child via stale rootParentThreadId!
    writeLog(
      "child-of-lock-absent-1",
      [
        { ts: "2026-11-28T09:02:00Z", kind: "thread_meta", isSubagent: true, parentThreadId: "truly-absent-lock-mid-1", rootParentThreadId: "root-01" },
        { ts: "2026-11-28T09:02:01Z", kind: "agentMessage_full", phase: "final_answer", text: "Absent under lock" },
      ],
      32
    );
    resetCachesForTest();
    const tLockBase = Date.now();
    const stPrimedLock = await buildPanelState({}, { liveStatusOverride: null, nowMs: tLockBase });
    assert.ok(
      stPrimedLock.sessions.some((s) => s.threadId === "child-of-lock-absent-1" && s.rootParentThreadId === "root-01"),
      "Primed absent-ancestor child attaches before DB lock"
    );

    // Lock DB exclusively and verify cached subagent classification is preserved (does NOT flip back to root!),
    // unverified log is held back, AND primed absent-ancestor fallback fails closed during active lock backoff!
    const lockDb = new DatabaseSync(dbPath);
    lockDb.exec("BEGIN EXCLUSIVE");
    try {
      // Force DB query attempt by adding a brand-new unknown unverified log while DB is locked
      writeLog("unverified-while-locked", [{ ts: "2026-11-28T09:11:00Z", kind: "agentMessage_full", phase: "commentary", text: "Who am I?" }], 10);
      const stLocked = await buildPanelState({}, { liveStatusOverride: null, nowMs: tLockBase + 100 });
      const subStill = stLocked.sessions.find((s) => s.threadId === "hist-sub-1");
      assert.ok(subStill && subStill.isSubagent, "Known subagent MUST keep subagent classification when DB is locked");
      assert.ok(!stLocked.sessions.some((s) => s.threadId === "unverified-while-locked"), "Unverified log held back while DB locked");
      assert.ok(
        !stLocked.sessions.some((s) => s.threadId === "child-of-lock-absent-1"),
        "Cached ancestor miss MUST NOT bypass active SQLite lock backoff to attach via rootParentThreadId"
      );
    } finally {
      lockDb.exec("ROLLBACK");
      lockDb.close();
    }
  } finally {
    rmDirSafe(tmp);
  }
});

await runTest("S2. Panel positive root evidence, cycle-no-fallback, >400 log cache hit & render-accurate contentVersion", async () => {
  const tmp = makeTempDir("cs-tree-s2-");
  const stateDir = path.join(tmp, "state");
  const logsDir = path.join(stateDir, "logs");
  const codexHome = path.join(tmp, "codex-home");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  const dbPath = path.join(codexHome, "state_5.sqlite");
  process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
  process.env.CODEX_HOME = codexHome;
  process.env.CODEX_STATE_DB = dbPath;

  const { buildPanelState, resetCachesForTest } = await import("../sidecars/codex_panel/panel-state.mjs");

  try {
    // DB intentionally MISSING `source` column!
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT);`);
    const ins = db.prepare("INSERT INTO threads (id, cwd, model) VALUES (?, ?, ?)");

    // 1) Raw log with NO thread_meta, NO supervisor_prompt, and DB missing `source` -> MUST be held back (NOT anonymous root!)
    ins.run("unverified-no-source", "D:\\Desktop\\proj", "gpt-6.2-astra");
    fs.writeFileSync(
      path.join(logsDir, "unverified-no-source.jsonl"),
      JSON.stringify({ ts: "2026-11-28T09:00:00Z", kind: "agentMessage_full", phase: "commentary", text: "Who am I?" }) + "\n",
      "utf8"
    );

    // 2) Valid root + cyclic subagents that ALSO claim rootParentThreadId=valid-root -> cycle MUST NOT fall back & re-attach!
    ins.run("valid-root", "D:\\Desktop\\proj", "gpt-6.2-sol");
    fs.writeFileSync(
      path.join(logsDir, "valid-root.jsonl"),
      JSON.stringify({ ts: "2026-11-28T09:00:00Z", kind: "thread_meta", action: "start", name: "Valid Root", cwd: "D:\\Desktop\\proj" }) + "\n" +
      JSON.stringify({ ts: "2026-11-28T09:00:01Z", kind: "agentMessage_full", phase: "final_answer", text: "Hi" }) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(logsDir, "cyc-sub-a.jsonl"),
      JSON.stringify({ ts: "2026-11-28T09:00:02Z", kind: "thread_meta", isSubagent: true, parentThreadId: "cyc-sub-b", rootParentThreadId: "valid-root" }) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(logsDir, "cyc-sub-b.jsonl"),
      JSON.stringify({ ts: "2026-11-28T09:00:02Z", kind: "thread_meta", isSubagent: true, parentThreadId: "cyc-sub-a", rootParentThreadId: "valid-root" }) + "\n",
      "utf8"
    );

    // 2b) R4 P1 #1: Revoked provisional roots (ignored & unattached_subagent) with NO usable SQLite source -> MUST stay hidden in sidebar!
    ins.run("revoked-internal-1", "D:\\Desktop\\proj", "gpt-6.2-astra");
    fs.writeFileSync(
      path.join(logsDir, "revoked-internal-1.jsonl"),
      JSON.stringify({ ts: "2026-11-28T09:00:00Z", kind: "thread_meta", action: "resume", classification: "provisional_root", sourceVerified: false, cwd: "D:\\Desktop\\proj" }) + "\n" +
      JSON.stringify({ ts: "2026-11-28T09:00:01Z", kind: "supervisor_prompt", action: "send", prompt: "earlier prompt" }) + "\n" +
      JSON.stringify({ ts: "2026-11-28T09:00:02Z", kind: "thread_meta", action: "revoke_provisional_root", classification: "ignored", isSubagent: false, sourceVerified: true }) + "\n",
      "utf8"
    );
    ins.run("revoked-unattached-1", "D:\\Desktop\\proj", "gpt-6.2-astra");
    fs.writeFileSync(
      path.join(logsDir, "revoked-unattached-1.jsonl"),
      JSON.stringify({ ts: "2026-11-28T09:00:00Z", kind: "thread_meta", action: "resume", classification: "provisional_root", sourceVerified: false, cwd: "D:\\Desktop\\proj" }) + "\n" +
      JSON.stringify({ ts: "2026-11-28T09:00:02Z", kind: "thread_meta", action: "revoke_provisional_root", classification: "unattached_subagent", isSubagent: true, parentThreadId: "missing-parent", sourceVerified: true }) + "\n",
      "utf8"
    );

    // 2c) R8 P1: Child whose direct parent is an existing ignored (or unverified holdback) thread AND carries a stale
    //     rootParentThreadId pointing to `valid-root` -> MUST NOT trigger missing-parent fallback!
    fs.writeFileSync(
      path.join(logsDir, "child-of-ignored-stale-fb.jsonl"),
      JSON.stringify({
        ts: "2026-11-28T09:00:03Z",
        kind: "thread_meta",
        isSubagent: true,
        parentThreadId: "revoked-internal-1",
        rootParentThreadId: "valid-root",
      }) + "\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(logsDir, "child-of-holdback-stale-fb.jsonl"),
      JSON.stringify({
        ts: "2026-11-28T09:00:03Z",
        kind: "thread_meta",
        isSubagent: true,
        parentThreadId: "unverified-no-source",
        rootParentThreadId: "valid-root",
      }) + "\n",
      "utf8"
    );

    // 3) 405 unchanged logs to verify ZERO full-file cache thrashing past 400!
    for (let i = 1; i <= 405; i++) {
      const tid = `bulk-${String(i).padStart(3, "0")}`;
      fs.writeFileSync(
        path.join(logsDir, `${tid}.jsonl`),
        JSON.stringify({ ts: "2026-11-28T08:00:00Z", kind: "thread_meta", action: "start", name: `Bulk ${i}`, cwd: "D:\\Desktop\\bulk" }) + "\n",
        "utf8"
      );
    }
    db.close();
    resetCachesForTest();

    const stA = await buildPanelState({ threadId: "valid-root" }, { liveStatusOverride: null });
    assert.ok(!stA.sessions.some((s) => s.threadId === "unverified-no-source"), "Unverified log without positive root evidence must NOT leak");
    assert.ok(!stA.sessions.some((s) => s.threadId === "cyc-sub-a" || s.threadId === "cyc-sub-b"), "Cyclic subagents must NOT re-attach via rootParentThreadId fallback");
    assert.ok(!stA.sessions.some((s) => s.threadId === "revoked-internal-1"), "Revoked internal provisional root must NOT appear in sidebar without SQLite source");
    assert.ok(!stA.sessions.some((s) => s.threadId === "revoked-unattached-1"), "Revoked unattached subagent must NOT appear in sidebar without SQLite source");
    assert.ok(!stA.sessions.some((s) => s.threadId === "child-of-ignored-stale-fb"), "Child of ignored ancestor must NOT attach to another root via stale rootParentThreadId fallback");
    assert.ok(!stA.sessions.some((s) => s.threadId === "child-of-holdback-stale-fb"), "Child of holdback ancestor must NOT attach to another root via stale rootParentThreadId fallback");

    // Second unchanged poll across 405+ files must do ZERO fs.readFileSync on logsDir!
    const origRead = fs.readFileSync;
    let logReads = 0;
    fs.readFileSync = function (p, ...rest) {
      if (typeof p === "string" && p.startsWith(logsDir)) logReads += 1;
      return origRead.call(this, p, ...rest);
    };
    try {
      const stRepeat = await buildPanelState({ threadId: "valid-root", etag: stA.etag }, { liveStatusOverride: null });
      assert.equal(stRepeat.unchanged, true);
      assert.equal(logReads, 0, `Expected 0 log re-reads on unchanged poll with 405+ logs, got ${logReads}`);
    } finally {
      fs.readFileSync = origRead;
    }

    // Changing SQLite model for valid-root (log has no model) MUST invalidate active.contentVersion & etag!
    const db2 = new DatabaseSync(dbPath);
    db2.prepare("UPDATE threads SET model = ? WHERE id = ?").run("gpt-6.2-ultra", "valid-root");
    db2.close();
    // Reset only DB cache timer by resetting caches and checking contentVersion diff
    resetCachesForTest();
    const stB = await buildPanelState({ threadId: "valid-root", etag: stA.etag }, { liveStatusOverride: null });
    assert.ok(!stB.unchanged, "DB model update must invalidate ETag");
    assert.notEqual(stB.active.contentVersion, stA.active.contentVersion, "DB model change affecting bubble sub-label must update contentVersion");
  } finally {
    rmDirSafe(tmp);
  }
});

// ============================================================================
// 4. Frontend V3 Structural & Regression Invariants
// ============================================================================
await runTest("F1. V3 HTML/CSS/JS preserve collapse hysteresis, focus safety, drawer placement & reduced-motion", async () => {
  const html = fs.readFileSync(path.join(PANEL_DIR, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(PANEL_DIR, "styles.css"), "utf8");
  const js = fs.readFileSync(path.join(PANEL_DIR, "app.js"), "utf8");

  const chatColStart = html.indexOf('id="chat-column"');
  const scrollBtnIdx = html.indexOf('id="scroll-bottom-btn"');
  const backdropIdx = html.indexOf('id="drawer-backdrop"');
  assert.ok(chatColStart > 0 && scrollBtnIdx > chatColStart && scrollBtnIdx < backdropIdx, "scroll-bottom-btn must live inside #chat-column");

  const backIdx = html.indexOf('id="parent-back-wrap"');
  const chipsIdx = html.indexOf('id="meta-chips"');
  assert.ok(backIdx > 0 && chipsIdx > backIdx, "parent-back-wrap must live outside #meta-chips");

  assert.ok(css.includes("translate3d(100%, 0, 0)"), "Right-side slide-out drawer transform");
  assert.ok(css.includes(".panel-shell.is-pinned .session-drawer"), "Wide pinned right pane rule");
  const rmSection = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.ok(rmSection.includes(".session-drawer") && rmSection.includes(".drawer-active-dot"), "reduced-motion covers drawer & pulse dot");

  assert.ok(js.includes("COLLAPSE_MAX_PX = 260") && js.includes("COLLAPSE_TRIGGER_PX = COLLAPSE_MAX_PX + 56"));
  assert.ok(js.includes("WIDE_BREAKPOINT_PX = 720"));
  assert.ok(js.includes("chatCol.inert = modal") && js.includes("drawer.inert = !open"), "Both chatCol modal inert and closed drawer inert enforced");
  assert.ok(js.includes(':not([tabindex="-1"])'), "Tab trap excludes tabindex=-1 elements");
  assert.ok(js.includes('aria-owns="'), "Parent treeitems own their role=group containers via aria-owns");
  assert.ok(js.includes("prevNodeMap"), "Pre-redraw ancestor snapshot preserved for vanished focused node fallback");
  assert.ok(js.includes('state.selectedThreadId = payload.activeThreadId || ""'));
  assert.ok(js.includes("state.renderedMetaSig === nextMetaSig"), "Incremental bubble render must invalidate when agentNickname/isSubagent changes");
  assert.ok(js.includes("bubble.focus({ preventScroll: true })"));
  assert.ok(js.includes('role="treeitem"') && js.includes('aria-level="3"'));
});

console.log(`\nSession Tree Verification Summary: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
