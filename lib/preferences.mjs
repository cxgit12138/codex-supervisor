import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const configRoot = process.env.AGY_CONFIG_DIR || path.join(os.homedir(), ".gemini", "config");
const settingsDir = path.resolve(configRoot, "codex-supervisor");
const settingsFile = path.join(settingsDir, "settings.json");
const defaults = { model: "", effort: "", openDesktop: false, ignoredUpdateVersion: "" };
const validSelection = (_, value) => typeof value === "string" && value.length <= 256;
const validSetting = (key, value) => {
  if (key === "openDesktop") return typeof value === "boolean";
  if (key === "ignoredUpdateVersion") return typeof value === "string" && /^(?:(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))?$/.test(value);
  return validSelection(key, value);
};

export function createPreferences(stateDir, secureDirectory, writeAtomic, warn) {
  const reported = new Set();
  let settingsDirReady = false;
  function checkDirectory(dir) {
    const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error("设置目录不是普通文件夹");
  }

  function read(file, fallback, valid, { strictIo = false } = {}) {
    try {
      checkDirectory(path.dirname(file));
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!entry) return fallback;
      if (!entry.isFile()) throw new Error("设置路径不是普通文件");
      const value = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      if (!valid(value)) throw new Error("格式无效");
      reported.delete(file);
      return value;
    } catch (err) {
      if (strictIo && err?.code && err.code !== "ENOENT") throw err;
      if (!reported.has(file)) warn(`读取 ${path.basename(file)} 失败，使用默认值：${err.message}`);
      reported.add(file);
      return fallback;
    }
  }
  function checkFile(file) {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error("设置路径不是普通文件");
  }
  function checkedWrite(file, value) {
    checkDirectory(path.dirname(file));
    checkFile(file);
    writeAtomic(file, value);
  }
  function validRecord(data, allowed, validate) {
    return data !== null && typeof data === "object" && !Array.isArray(data) &&
      Object.entries(data).every(([key, value]) => allowed.includes(key) && validate(key, value));
  }
  const keys = Object.keys(defaults);
  const selectionKeys = ["model", "effort"];
  const validSettings = data => validRecord(data, keys, validSetting);
  const validSession = data => validRecord(data, selectionKeys, validSelection);

  function settings(options) {
    const stored = read(settingsFile, {}, value => value !== null && typeof value === "object" &&
      !Array.isArray(value) && keys.every(key => !Object.hasOwn(value, key) || validSetting(key, value[key])), options);
    return Object.fromEntries(keys.map(key => [key, stored[key] ?? defaults[key]]));
  }
  async function saveSettings(patch, beforeWrite) {
    if (!validSettings(patch)) throw Object.assign(new Error("设置格式无效"), { statusCode: 400 });
    const { DatabaseSync } = await import("node:sqlite");
    if (!settingsDirReady) {
      secureDirectory(settingsDir);
      settingsDirReady = true;
    }
    checkDirectory(settingsDir);
    // SQLite releases the writer lock when the process exits. The old settings.lock file is unused.
    const lock = path.join(settingsDir, "settings-writer.sqlite");
    checkFile(lock);
    const db = new DatabaseSync(lock);
    try {
      const deadline = performance.now() + 5000;
      while (true) {
        try {
          db.exec("BEGIN IMMEDIATE");
          break;
        } catch (err) {
          if (err.errcode !== 5 || performance.now() >= deadline) throw err;
          await delay(25);
        }
      }
      const value = { ...settings({ strictIo: true }), ...patch };
      beforeWrite(value);
      checkedWrite(settingsFile, value);
      return value;
    } finally {
      db.close();
    }
  }

  function stateFile(dir, key) {
    const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
    return path.join(stateDir, dir, digest + ".json");
  }
  const binding = owner => stateFile("bindings", owner);
  const session = (owner, threadId) => stateFile("session-settings", [owner, threadId]);
  const bound = owner => read(binding(owner), null, value => typeof value === "string");
  const selection = (owner, threadId) => owner ? read(session(owner, threadId), {}, validSession) : {};

  // Only the daemon holding its startup lock writes these files.
  function bind(owner, threadId) {
    if (owner && bound(owner) !== threadId) checkedWrite(binding(owner), threadId);
  }
  function saveSelection(owner, threadId, patch, beforeWrite) {
    if (!validSession(patch)) throw Object.assign(new Error("会话设置格式无效"), { statusCode: 400 });
    const value = { ...selection(owner, threadId), ...patch };
    for (const key of selectionKeys) if (!value[key]) delete value[key];
    beforeWrite?.(value);
    checkedWrite(session(owner, threadId), value);
    return value;
  }

  return { settings, saveSettings, bound, bind, selection, saveSelection };
}

let lastOpened = { threadId: null, at: 0 };
export function openDesktop(threadId) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  const command = { win32: systemRoot && path.join(systemRoot, "explorer.exe"), darwin: "/usr/bin/open", linux: "xdg-open" }[process.platform];
  const at = Date.now();
  if (!command || (lastOpened.threadId === threadId && at - lastOpened.at < 1500)) return;
  const child = spawn(command, ["codex://threads/" + encodeURIComponent(threadId)], {
    cwd: os.homedir(), detached: true, stdio: "ignore", windowsHide: true,
  });
  child.on("error", err => console.error("无法打开 Codex 桌面", err.message));
  child.unref();
  lastOpened = { threadId, at };
}
