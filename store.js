// @ts-check
/** Naming state in the plugin's own SQLite file. No naming rules live here.
 *
 * Failure contract: every call throws. A caller that cannot continue should
 * let it out; the sweep catches a failure and tries again on the next check.
 */
import { migrate, query, run as dbRun } from "kagan/database";

/** @type {Promise<void> | null} */
let ready = null;

/**
 * Schema, applied once each, in order. Kagan records how many have run, so a
 * statement is never applied twice and a new one only reaches old databases.
 */
export const MIGRATIONS = [
  // 0.2 stored these two with this spacing. Kagan compares each statement
  // byte for byte, so a reformat is a different migration and is refused.
  `CREATE TABLE IF NOT EXISTS names (
        thread_id TEXT PRIMARY KEY,
        auto_title TEXT NOT NULL,
        content_fp TEXT NOT NULL,
        reason TEXT NOT NULL,
        renamed_at INTEGER NOT NULL
      )`,
  `CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
  `ALTER TABLE names ADD COLUMN settled INTEGER NOT NULL DEFAULT 0`,
  // 0.4: the evidence fingerprint was never compared to anything, so it goes.
  `CREATE TABLE names_v4 (
    thread_id TEXT PRIMARY KEY,
    auto_title TEXT NOT NULL,
    reason TEXT NOT NULL,
    renamed_at INTEGER NOT NULL,
    settled INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO names_v4 (thread_id, auto_title, reason, renamed_at, settled)
    SELECT thread_id, auto_title, reason, renamed_at, settled FROM names;
  DROP TABLE names;
  ALTER TABLE names_v4 RENAME TO names`,
  // 0.6.1: re-evaluate threads previously settled as "kept" before newer
  // placeholder labels (Antigravity CLI, Claude Code, OpenCode, (continued))
  // were recognised; real titles re-settle locally on the next sweep.
  `DELETE FROM names WHERE reason = 'kept'`,
];

/**
 * A failed migration is retried on the next call instead of failing for good.
 * @returns {Promise<void>}
 */
export async function ensureDb() {
  if (!ready) {
    ready = migrate(MIGRATIONS).catch((error) => {
      ready = null;
      throw error;
    });
  }
  await ready;
}

/**
 * @typedef {{ thread_id: string, auto_title: string, reason: string,
 *   renamed_at: number, settled: number }} NameRow
 */

/**
 * @param {string} threadId
 * @returns {Promise<{ title: string, reason: import("./policy.js").NameReason,
 *   settled: boolean } | null>}
 */
export async function loadState(threadId) {
  await ensureDb();
  const rows = /** @type {NameRow[]} */ (
    await query(
      "SELECT thread_id, auto_title, reason, renamed_at, settled FROM names WHERE thread_id = ?",
      [threadId],
    )
  );
  const row = rows[0];
  if (!row) return null;
  // The column holds a reason this plugin wrote, so the cast is the boundary.
  const reason = /** @type {import("./policy.js").NameReason} */ (row.reason);
  return { title: row.auto_title, reason, settled: Boolean(row.settled) };
}

/**
 * @param {{ threadId: string, title: string,
 *   reason: import("./policy.js").NameReason, settled: boolean }} name
 */
export async function saveState({ threadId, title, reason, settled }) {
  await ensureDb();
  await dbRun(
    `INSERT INTO names (thread_id, auto_title, reason, renamed_at, settled)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET
       auto_title = excluded.auto_title,
       reason = excluded.reason,
       renamed_at = excluded.renamed_at,
       settled = excluded.settled`,
    [threadId, title, reason, Date.now(), settled ? 1 : 0],
  );
}

/**
 * When the last full sweep started.
 * @returns {Promise<number>}
 */
export async function readLastSweepAt() {
  return readMetaNumber("last_sweep_at");
}

export async function recordSweep() {
  await writeMeta("last_sweep_at", String(Date.now()));
}

/**
 * When the last scheduled model batch sweep succeeded.
 * @returns {Promise<number>}
 */
export async function readLastModelSweepAt() {
  return readMetaNumber("last_model_sweep_at");
}

export async function recordModelSweep() {
  await writeMeta("last_model_sweep_at", String(Date.now()));
}

/**
 * @param {string} key
 * @returns {Promise<number>}
 */
async function readMetaNumber(key) {
  await ensureDb();
  const rows = await query("SELECT value FROM meta WHERE key = ?", [key]);
  const at = Number(rows[0]?.value || 0);
  return Number.isFinite(at) ? at : 0;
}

/**
 * @param {string} key
 * @param {string} value
 */
async function writeMeta(key, value) {
  await ensureDb();
  await dbRun(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}
