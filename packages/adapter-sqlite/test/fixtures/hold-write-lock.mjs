// Child process fixture: opens a SQLite file and holds BEGIN IMMEDIATE until killed.
import { DatabaseSync } from 'node:sqlite';
const path = process.argv[2];
const timeoutMs = Number(process.argv[3] ?? 60_000);
const db = new DatabaseSync(path, { timeout: 5_000, enableForeignKeyConstraints: true });
db.exec('BEGIN IMMEDIATE');
process.stdout.write(`LOCKED pid=${process.pid}\n`);
const timer = setInterval(() => {}, 1000);
setTimeout(() => {
  clearInterval(timer);
  try {
    db.exec('ROLLBACK');
  } catch {
    /* ignore */
  }
  db.close();
  process.exit(0);
}, timeoutMs);
