import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createPreferences } from "../../lib/preferences.mjs";

const [dir, patch, hold] = process.argv.slice(2);
const preferences = createPreferences(dir, folder => fs.mkdirSync(folder, { recursive: true }), (file, value) => {
  fs.writeFileSync(file + ".tmp", JSON.stringify(value));
  fs.renameSync(file + ".tmp", file);
}, console.error);

// Report contention only after SQLite refuses the competing transaction.
const exec = DatabaseSync.prototype.exec;
let reported = false;
DatabaseSync.prototype.exec = function (sql) {
  try {
    return exec.call(this, sql);
  } catch (err) {
    if (sql === "BEGIN IMMEDIATE" && err.errcode === 5 && !reported) {
      reported = true;
      process.send("busy");
    }
    throw err;
  }
};
await preferences.saveSettings(JSON.parse(patch), () => {
  if (!hold) return;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  process.send("locked");
  while (!fs.existsSync(hold)) Atomics.wait(wait, 0, 0, 20);
});
