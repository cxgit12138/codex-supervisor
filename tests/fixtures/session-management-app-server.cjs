const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { DatabaseSync } = require("node:sqlite");

const db = new DatabaseSync(path.join(process.env.CODEX_SQLITE_HOME, "state_5.sqlite"));
const instructions = path.join(process.cwd(), "script.json");
const traffic = path.join(process.cwd(), "rpc.jsonl");
const loaded = new Set();
let next = 1;
let nextTurn = 1;

function send(message) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); }
function row(id) { return db.prepare("SELECT * FROM threads WHERE id = ?").get(id); }
function thread(id) {
  const data = row(id);
  return { id, source: "cli", name: data?.title, cwd: process.cwd(), model: "fixture-model", turns: [],
    status: { type: loaded.has(id) ? "idle" : "notLoaded" } };
}

function createThread() {
  const id = `managed-${next++}`;
  db.prepare("INSERT INTO threads(id, title, source) VALUES (?,?,'cli')").run(id, id);
  loaded.add(id);
  return thread(id);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const { method, id, params = {} } = JSON.parse(line);
  if (id === undefined) return;
  fs.appendFileSync(traffic, JSON.stringify({ method, params }) + "\n");
  const script = fs.existsSync(instructions) ? JSON.parse(fs.readFileSync(instructions, "utf8")) : {};
  const { threadId } = params;
  const reply = result => send({ id, result });
  const reject = message => send({ id, error: { code: -32603, message } });
  switch (method) {
    case "initialize": return reply(script.omitCodexHome ? {} : { codexHome: process.env.CODEX_HOME });
    case "config/read": {
      if (script.desktopArchiveNotice) {
        const target = script.desktopArchiveNotice;
        fs.writeFileSync(instructions, "{}");
        loaded.delete(target);
        db.prepare("UPDATE threads SET archived=1 WHERE id=?").run(target);
        send({ method: "thread/archived", params: { threadId: target } });
        setTimeout(() => db.prepare("UPDATE threads SET archived=0 WHERE id=?").run(target), 200);
      }
      return reply({ config: {}, layers: [] });
    }
    case "model/list": return reply({ models: [{ model: "fixture-model", displayName: "Fixture" }] });
    case "thread/start": return reply({ thread: createThread(), model: "fixture-model", cwd: process.cwd() });
    case "thread/loaded/list": {
      const sendLoaded = () => reply({ data: [...new Set([...loaded, ...(script.active ? [script.active] : [])])], nextCursor: null });
      if (script.pauseLoadedMs) return setTimeout(sendLoaded, script.pauseLoadedMs);
      return sendLoaded();
    }
    case "thread/read": {
      const view = thread(threadId);
      if (script.active === threadId) view.status = { type: "active", activeFlags: [] };
      if (script.driftScope?.threadId === threadId && script.driftScope.remaining > 0) {
        const attempt = script.driftScope.remaining--;
        fs.writeFileSync(instructions, JSON.stringify(script));
        send({ method: "thread/started", params: { thread: { id: `drift-${script.driftScope.scenario}-${attempt}`, source: "review" } } });
      }
      if (script.desktopRenameAfterRead && view.name === script.desktopRenameAfterRead.requested) {
        db.prepare("UPDATE threads SET history_mode='legacy', title=? WHERE id=?").run(script.desktopRenameAfterRead.name, threadId);
      }
      return reply({ thread: view });
    }
    case "thread/archive": {
      loaded.delete(threadId);
      if (script.writerConflict === threadId) return reject("writer lock conflict");
      db.prepare("UPDATE threads SET archived=1 WHERE id=?").run(threadId);
      return reply({});
    }
    case "thread/unarchive": {
      db.prepare("UPDATE threads SET archived=0 WHERE id=?").run(threadId);
      send({ method: "thread/unarchived", params: { threadId } });
      if (script.lateArchived) setTimeout(() => send({ method: "thread/archived", params: { threadId } }), 350);
      return reply({});
    }
    case "thread/name/set": {
      if (script.rejectRename) return reject("no rollout available");
      db.prepare("UPDATE threads SET title=? WHERE id=?").run(params.name, threadId);
      send({ method: "thread/name/updated", params: { threadId, threadName: params.name } });
      if (script.lockAfterRename) {
        db.exec("BEGIN EXCLUSIVE");
        setTimeout(() => db.exec("COMMIT"), 500);
      }
      return reply({});
    }
    case "thread/fork": {
      const finish = () => reply({ thread: createThread(), model: "fixture-model", cwd: process.cwd() });
      if (script.forkDelayMs) return setTimeout(finish, script.forkDelayMs);
      return finish();
    }
    case "thread/resume": {
      loaded.add(threadId);
      send({ method: "thread/started", params: { thread: thread(threadId) } });
      return reply({ thread: thread(threadId), model: "fixture-model", cwd: process.cwd() });
    }
    case "turn/start": {
      const turn = { id: `fixture-turn-${nextTurn++}`, status: "completed" };
      loaded.add(threadId);
      reply({ turn });
      setTimeout(() => {
        send({ method: "turn/started", params: { threadId, turn: { ...turn, status: "inProgress" } } });
        send({ method: "turn/completed", params: { threadId, turn } });
      }, 10);
      if (script.delayedAgent) setTimeout(() => {
        const agent = { id: script.delayedAgent, source: { subAgent: { threadSpawn: { parentThreadId: threadId, depth: 1 } } } };
        send({ method: "thread/started", params: { thread: agent } });
      }, 300);
      return;
    }
    default: return send({ id, error: { code: -32601, message: `Unsupported ${method}` } });
  }
});
