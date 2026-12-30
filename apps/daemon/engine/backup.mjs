// Writes a copy of OpenCode's database to its output, without a login in it (deploy/backup.sh). The copy is made with SQLite's online
// backup, so the engine goes on meanwhile. After a restore the person signs in again.
import fs from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";

/** Every table that can hold a login or a secret. */
const SECRET = ["credential", "account", "account_state", "control_account", "env_secret"];
const copy = `/tmp/clots-backup-${process.pid}.db`;
try {
  const live = new DatabaseSync("/engine/data/opencode/opencode.db", { readOnly: true });
  await backup(live, copy);
  live.close();
  const made = new DatabaseSync(copy);
  // Not a journal beside it: what is taken out must be in no file.
  made.exec("PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON;");
  const there = new Set(made.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  if (!there.has("credential")) throw new Error("the engine's database has no credential table: its form is not the one known");
  made.exec("PRAGMA foreign_keys = OFF;");
  for (const table of SECRET) if (there.has(table)) made.exec(`DELETE FROM "${table}"`);
  made.exec("VACUUM");
  made.close();
  await new Promise((resolve, reject) => fs.createReadStream(copy).on("error", reject).on("end", resolve).pipe(process.stdout));
} finally {
  for (const end of ["", "-wal", "-shm", "-journal"]) fs.rmSync(copy + end, { force: true });
}
