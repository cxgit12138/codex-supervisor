
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { matchesPanelOwner } from "../skills/codex-supervisor/scripts/panel-access.mjs";

export const stateDir = process.env.CODEX_BRIDGE_STATE_DIR || path.join(os.homedir(), ".gemini", "cache", "codex-supervisor");
const ctl = fileURLToPath(new URL("../skills/codex-supervisor/scripts/codex-ctl.mjs", import.meta.url));
const run = promisify(execFile);

export async function connectPanel(owner, ticket, { passive = false } = {}) {
  if (ticket !== undefined) {
    if (typeof ticket !== "string" || !ticket) throw Object.assign(new Error("面板票据无效。"), { statusCode: 403 });
    if (owner && !matchesPanelOwner(ticket, owner)) throw Object.assign(new Error("面板票据属于其他对话。"), { statusCode: 403 });
    const scope = await panelRequest("scope", ticket, {});
    return { ticket, threadId: scope.threadId ?? scope.currentThreadId };
  }
  if (!owner) return { ticket: null, threadId: null };
  if (passive && !fs.existsSync(path.join(stateDir, "daemon.json"))) {
    throw Object.assign(new Error("监管 Bridge 未启动，请在当前对话打开面板或发起任务后自动连接。"), { code: "ENOENT" });
  }
  const ctlArgs = passive ? [ctl, "panel", "--no-spawn"] : [ctl, "panel"];
  const { stdout } = await run(process.execPath, ctlArgs, {
    env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: owner }, windowsHide: true, timeout: 20000,
  });
  const issued = JSON.parse(stdout).ticket;
  const scope = await panelRequest("scope", issued, {});
  return { ticket: issued, threadId: scope.threadId ?? scope.currentThreadId };
}

export async function panelRequest(route, ticket, body) {
  if (typeof ticket !== "string" || !ticket) throw new Error("请先授权监管面板。");
  let state;
  try {
    state = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw Object.assign(new Error("监管 Bridge 未启动，请在当前对话打开面板。"), { code: error.code });
  }
  if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535) throw new Error("Bridge 端口无效。");
  const response = await fetch("http://127.0.0.1:" + state.port + "/panel/" + route, {
    method: "POST",
    headers: { Authorization: "Panel " + ticket, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(result.error || "Bridge 请求失败。"), {
      statusCode: response.status,
      ...(typeof result.code === "string" && result.code ? { code: result.code } : {}),
    });
  }
  if (route === "scope" && !Array.isArray(result?.threadIds)) throw new Error("面板授权响应无效。");
  return result;
}
