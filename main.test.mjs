import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The plugin talks to kagan through bare module names. A resolver hook points
// them at fakes in a temp dir so the real main.js can be driven end to end.
const STUBS = {
  "loader.mjs": `
const map = {
  "kagan/host": "./kagan-host.mjs",
  "kagan/jobs": "./kagan-jobs.mjs",
  "kagan/threads": "./kagan-threads.mjs",
  "kagan/database": "./kagan-database.mjs",
};
export async function resolve(specifier, context, nextResolve) {
  const target = map[specifier];
  if (target) return { url: new URL(target, import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
`,
  "kagan-host.mjs": `
export const state = { settings: {}, logs: [], toasts: [], toastError: null };
export function log(level, message) { state.logs.push({ level, message }); }
export function settings() { return state.settings; }
export async function toast(message) {
  state.toasts.push(message);
  if (state.toastError) {
    const error = state.toastError;
    state.toastError = null;
    throw error;
  }
}
`,
  "kagan-jobs.mjs": `
export const state = { pending: [], replied: [], failed: [] };
let waiting = null;
export function next() {
  if (state.pending.length) return Promise.resolve(state.pending.shift());
  return new Promise((resolve) => { waiting = resolve; });
}
export function push(job) {
  if (waiting) { const resolve = waiting; waiting = null; resolve(job); }
  else state.pending.push(job);
}
export function reply(id, value) { state.replied.push({ id, value }); }
export function fail(id, message) { state.failed.push({ id, message }); }
`,
  "kagan-threads.mjs": `
export const state = {
  threads: new Map(),
  files: [],
  events: [],
  renamed: [],
  spawned: [],
  workerReply: "{}",
  renameError: null,
  sidebarError: null,
  getGate: null,
};
export async function get(id) {
  if (state.getGate) await state.getGate;
  const thread = state.threads.get(id);
  if (!thread) throw new Error("thread not found: " + id);
  return { ...thread };
}
export async function list() { return [...state.threads.values()]; }
export async function spawn(opts) {
  state.spawned.push(opts);
  return { id: "thr_model_worker" };
}
export async function wait() { return "waiting"; }
export async function stop() {}
export async function remove() {}
export async function rename(id, title) {
  if (state.renameError) throw new Error(state.renameError);
  const thread = state.threads.get(id);
  if (!thread) throw new Error("thread not found: " + id);
  thread.title = title;
  state.renamed.push({ id, title });
  return { ...thread };
}
export function sidebar() {
  if (state.sidebarError) throw new Error(state.sidebarError);
  return { threads: [...state.threads.values()] };
}
export async function changes() { return { files: state.files }; }
export async function events(id, opts) {
  if (id === "thr_model_worker") {
    return [{ seq: 1, type: "message", data: { role: "assistant", text: state.workerReply } }];
  }
  return opts && opts.order === "desc" ? [...state.events].reverse() : [...state.events];
}
export async function environment() { return { branch: null, path: null }; }
export async function project() { return { name: "auto-name" }; }
`,
  "kagan-database.mjs": `
import { DatabaseSync } from "node:sqlite";
export const state = { db: null, applied: 0 };
export async function migrate(statements) {
  if (!state.db) state.db = new DatabaseSync(":memory:");
  for (const sql of statements.slice(state.applied)) {
    state.db.exec(sql);
    state.applied += 1;
  }
}
export async function query(sql, params) {
  return state.db.prepare(sql).all(...params);
}
export async function run(sql, params) {
  const result = state.db.prepare(sql).run(...params);
  return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) };
}
`,
};

const said =
  "create a kagan plugin that implements auto thread naming for the sidebar\n" +
  "score candidate word sets from changed paths and recent events";

/** @type {string} */
let sandbox;
/** @type {Record<string, any>} */
let threads;
/** @type {Record<string, any>} */
let db;
/** @type {Record<string, any>} */
let jobs;
/** @type {Record<string, any>} */
let host;
/** Every long wait the plugin asked for, in order. */
const sleeps = [];
/** Long waits the sweep loop is suspended on; firing one advances it. */
const sweepTimers = [];
let stop = () => {};

before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "auto-name-test-"));
  for (const [name, source] of Object.entries(STUBS)) {
    await writeFile(join(sandbox, name), source.trim());
  }
  register(pathToFileURL(join(sandbox, "loader.mjs")).href);
  const load = (name) => import(pathToFileURL(join(sandbox, name)).href);
  threads = await load("kagan-threads.mjs");
  db = await load("kagan-database.mjs");
  jobs = await load("kagan-jobs.mjs");
  host = await load("kagan-host.mjs");

  // The plugin's interval waits are long; hold them so tests can fire them on demand.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 5000) {
      sleeps.push(ms);
      sweepTimers.push(() => fn(...args));
      return null;
    }
    return realSetTimeout(fn, ms, ...args);
  };
  await import("./main.js");
  stop = () => {
    globalThis.setTimeout = realSetTimeout;
  };
});

after(async () => {
  stop();
  await rm(sandbox, { recursive: true, force: true });
});

/** Wait for an in-flight batch, then clear every piece of state a test shares. */
async function reset() {
  await new Promise((resolve) => setTimeout(resolve, 30));
  threads.state.threads.clear();
  threads.state.files = [];
  threads.state.events = [];
  threads.state.renamed.length = 0;
  threads.state.spawned.length = 0;
  threads.state.workerReply = "{}";
  threads.state.renameError = null;
  threads.state.sidebarError = null;
  threads.state.getGate = null;
  if (db.state.db) db.state.db.exec("DELETE FROM names; DELETE FROM meta;");
  jobs.state.replied.length = 0;
  jobs.state.failed.length = 0;
  host.state.toasts.length = 0;
  host.state.toastError = null;
  sleeps.length = 0;
  host.state.settings = {
    enabled: true,
    mode: "deterministic",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
}

/** The stored naming state for a thread. */
async function named(threadId) {
  return (await db.query("SELECT * FROM names WHERE thread_id = ?", [threadId]))[0];
}

function thread(id, title) {
  return {
    id,
    title,
    projectId: "proj_1",
    environmentId: null,
    visibility: "visible",
    archivedAt: null,
    status: "idle",
  };
}

/** Wait for the plugin to reach a state, rather than for a fixed time. */
async function waitFor(check, what) {
  const deadline = Date.now() + 2000;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const tick = () => waitFor(() => true, "a turn");

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

/** Fire the sweep loop's pending interval wait and return the next wait it requests. */
async function fireSweepTimer() {
  await waitFor(() => sweepTimers.length > 0, "the sweep loop's interval wait");
  const fire = sweepTimers.shift();
  fire();
  await waitFor(() => sweepTimers.length > 0, "the sweep loop's next interval wait");
  return sleeps[sleeps.length - 1];
}

async function event(threadId, id = `job_${Math.random()}`) {
  jobs.push({ id, kind: "event", threadId, type: "thread.idle", projectId: "proj_1" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === id), `job ${id}`);
  // The reply is written before the queued sweep runs.
  await waitFor(() => !jobs.state.pending.length, "the queue to settle");
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function command(threadId, id = `job_${Math.random()}`) {
  jobs.push({ id, kind: "command", command: "name-now", threadId, projectId: "proj_1" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === id), `job ${id}`);
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test("names a placeholder thread from its first prompt", async () => {
  await reset();
  threads.state.threads.set("thr_1", thread("thr_1", "agent"));
  threads.state.files = [{ path: "auto-name/main.js" }];
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_1");

  assert.deepEqual(threads.state.renamed, [{ id: "thr_1", title: "auto thread naming" }]);
  assert.equal((await named("thr_1")).settled, 1);
  assert.equal((await named("thr_1")).reason, "better");
});

test("names on work and never on a poll", async () => {
  await reset();
  threads.state.threads.set("thr_poll", thread("thr_poll", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_poll");
  assert.deepEqual(threads.state.renamed, [{ id: "thr_poll", title: "auto thread naming" }]);

  // Idle: the only wait the plugin asks for is the check interval.
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(sleeps.filter((ms) => ms < 5000), [], "a timer woke the plugin");
});

test("never names the same thread twice", async () => {
  await reset();
  threads.state.threads.set("thr_2", thread("thr_2", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_2");
  assert.equal(threads.state.renamed.length, 1);

  threads.state.events = [
    { type: "message", data: { role: "user", text: `${said}\nand then some more canvas work` } },
  ];
  await event("thr_2");
  assert.equal(threads.state.renamed.length, 1, "a settled thread is left alone");
});

test("keeps a title the window already holds", async () => {
  await reset();
  threads.state.threads.set("thr_3", thread("thr_3", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.renameError = "the title is kept; rename it in the window";

  await event("thr_3");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal((await named("thr_3")).settled, 1);
  assert.equal((await named("thr_3")).reason, "kept");
  assert.equal((await named("thr_3")).auto_title, "agent");
});

test("waits for evidence before naming", async () => {
  await reset();
  threads.state.threads.set("thr_4", thread("thr_4", "claude"));
  threads.state.events = [{ type: "message", data: { role: "user", text: "continue" } }];

  await event("thr_4");
  assert.equal(threads.state.renamed.length, 0, "one word is not evidence");
  assert.equal(await named("thr_4"), undefined, "the thread stays open for a later sweep");

  threads.state.events = [
    { type: "message", data: { role: "user", text: "continue" } },
    { type: "message", data: { role: "user", text: said } },
  ];
  await event("thr_4");
  assert.equal(threads.state.renamed.length, 1);
});

test("names a short prompt when the person asks", async () => {
  await reset();
  threads.state.threads.set("thr_cmd", thread("thr_cmd", "agent"));
  threads.state.events = [
    { type: "message", data: { role: "user", text: "canvas panel crash resizing" } },
  ];

  await command("thr_cmd");

  assert.deepEqual(threads.state.renamed, [
    { id: "thr_cmd", title: "canvas panel crash resizing" },
  ]);
  assert.equal((await named("thr_cmd")).settled, 1);
});

test("names on the command with automatic renaming off", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_cmd_off", thread("thr_cmd_off", "agent"));
  threads.state.events = [
    { type: "message", data: { role: "user", text: "canvas panel crash resizing" } },
  ];

  await command("thr_cmd_off");

  assert.deepEqual(threads.state.renamed, [
    { id: "thr_cmd_off", title: "canvas panel crash resizing" },
  ]);
});

test("leaves a titled thread alone on the command", async () => {
  await reset();
  threads.state.threads.set("thr_cmd_named", thread("thr_cmd_named", "canvas panel crash"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await command("thr_cmd_named");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal((await named("thr_cmd_named")).reason, "kept");
});

test("leaves a thread with a real name alone", async () => {
  await reset();
  threads.state.threads.set("thr_5", thread("thr_5", "canvas panel crash"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_5");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal((await named("thr_5")).settled, 1);
});

test("keeps renaming off when the setting is off", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_6", thread("thr_6", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_6");

  assert.equal(threads.state.renamed.length, 0);
  assert.equal(await named("thr_6"), undefined);
});

test("skips a hidden or archived thread", async () => {
  await reset();
  const hidden = thread("thr_7", "agent");
  hidden.visibility = "hidden";
  threads.state.threads.set("thr_7", hidden);
  const archived = thread("thr_8", "agent");
  archived.archivedAt = 1;
  threads.state.threads.set("thr_8", archived);
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_7");
  await event("thr_8");

  assert.equal(threads.state.renamed.length, 0);
});

test("a check names every listed placeholder", async () => {
  await reset();
  threads.state.threads.set("thr_9", thread("thr_9", "agent"));
  threads.state.threads.set("thr_9b", thread("thr_9b", "claude"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_9");

  assert.equal(threads.state.renamed.length, 2);
});

test("falls back to list() when the sidebar is not ready", async () => {
  await reset();
  threads.state.sidebarError = "not in this window";
  threads.state.threads.set("thr_10", thread("thr_10", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_missing");

  assert.equal(threads.state.renamed.length, 1);
});

test("does not spend a full sweep inside the wait interval", async () => {
  await reset();
  threads.state.threads.set("thr_12", thread("thr_12", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  // The first event names its thread and, with no sweep on record, sweeps.
  await event("thr_12");
  await waitFor(() => threads.state.renamed.length === 1, "the first name");

  // A thread that appears inside the interval waits for the next check.
  threads.state.threads.set("thr_13", thread("thr_13", "agent"));
  await event("thr_12");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(threads.state.renamed.length, 1, "no sweep inside the interval");

  await db.run("UPDATE meta SET value = ? WHERE key = ?", ["1", "last_sweep_at"]);
  await event("thr_12");
  await waitFor(() => threads.state.renamed.length === 2, "the next check");
});

test("reports a job that throws instead of dying", async () => {
  await reset();
  jobs.push({ id: "job_bad", kind: "cli", command: "nope" });
  await waitFor(() => jobs.state.failed.length === 1, "the failure reply");
  assert.match(jobs.state.failed[0].message, /Unknown cli job/);
});

test("keeps going when a thread cannot be read", async () => {
  await reset();
  threads.state.threads.set("thr_ok", thread("thr_ok", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  // A job for a thread that is gone must not stop the sweep.
  await event("thr_missing");
  assert.deepEqual(jobs.state.failed, []);
  assert.equal(threads.state.renamed.length, 1);
});

test("replies to a disabled event job without doing anything", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_11", thread("thr_11", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_11", "job_quiet");

  assert.deepEqual(jobs.state.replied, [{ id: "job_quiet", value: null }]);
  assert.equal(threads.state.renamed.length, 0);
});

test("treats non-boolean enabled setting as off rather than failing open", async () => {
  await reset();
  host.state.settings = { enabled: "false", intervalSec: "15", maxWords: "4" };
  threads.state.threads.set("thr_str_false", thread("thr_str_false", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  await event("thr_str_false");

  assert.equal(threads.state.renamed.length, 0);
});

test("fails name-now job when threadId is missing or rename fails", async () => {
  await reset();
  jobs.push({ id: "job_missing_id", kind: "command", command: "name-now", threadId: "" });
  await waitFor(() => jobs.state.failed.some((f) => f.id === "job_missing_id"), "missing id failure");

  threads.state.threads.set("thr_fail_cmd", thread("thr_fail_cmd", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.renameError = "database busy";
  jobs.push({ id: "job_fail_rename", kind: "command", command: "name-now", threadId: "thr_fail_cmd" });
  await waitFor(() => jobs.state.failed.some((f) => f.id === "job_fail_rename"), "rename failure");
});

test("serializes concurrent event and name-now without double-renaming", async () => {
  await reset();
  threads.state.threads.set("thr_race", thread("thr_race", "Antigravity CLI"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  jobs.push({ id: "job_ev_race", kind: "event", threadId: "thr_race", type: "thread.idle" });
  jobs.push({ id: "job_cmd_race", kind: "command", command: "name-now", threadId: "thr_race" });
  await waitFor(
    () =>
      jobs.state.replied.some((r) => r.id === "job_ev_race") &&
      jobs.state.replied.some((r) => r.id === "job_cmd_race"),
    "both jobs to reply",
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(threads.state.renamed.length, 1);
  assert.equal((await named("thr_race")).reason, "better");
  assert.equal((await named("thr_race")).settled, 1);
});

test("model mode batches unnamed threads on name-all-now and skips per-event runs", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_m1", thread("thr_m1", "Antigravity CLI"));
  threads.state.threads.set("thr_m2", thread("thr_m2", "OpenCode"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = JSON.stringify({
    thr_m1: "auto name plugin review",
    thr_m2: "sidebar thread naming",
  });

  // Thread events do not invoke the model per turn.
  await event("thr_m1");
  assert.equal(threads.state.spawned.length, 0);
  assert.equal(threads.state.renamed.length, 0);

  // Manual batch command renames all eligible placeholders in one worker call.
  jobs.push({ id: "job_all_model", kind: "command", command: "name-all-now" });
  await waitFor(() => threads.state.renamed.length === 2, "model batch rename");
  assert.equal(threads.state.spawned.length, 1);
  assert.deepEqual(threads.state.renamed, [
    { id: "thr_m1", title: "auto name plugin review" },
    { id: "thr_m2", title: "sidebar thread naming" },
  ]);
  assert.equal((await named("thr_m1")).reason, "model");
});

test("run-now names the placeholders and reports a toast", async () => {
  await reset();
  threads.state.threads.set("thr_run", thread("thr_run", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  jobs.push({ id: "job_run_now", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_now"), "run-now reply");
  await waitFor(() => host.state.toasts.length === 1, "run-now toast");

  assert.deepEqual(threads.state.renamed, [{ id: "thr_run", title: "auto thread naming" }]);
  assert.deepEqual(host.state.toasts, ["Checked 1 thread, named 1."]);
});

test("run-now replies before the sweep ends and toasts on completion", async () => {
  await reset();
  threads.state.threads.set("thr_run_slow", thread("thr_run_slow", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  const gate = deferred();
  threads.state.getGate = gate.promise;

  jobs.push({ id: "job_run_slow", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_slow"), "run-now reply");
  assert.deepEqual(jobs.state.replied, [{ id: "job_run_slow", value: null }]);
  assert.equal(threads.state.renamed.length, 0, "the sweep is still waiting");
  assert.deepEqual(host.state.toasts, [], "no toast before the sweep ends");

  gate.resolve();
  await waitFor(() => host.state.toasts.length === 1, "run-now toast");
  assert.deepEqual(threads.state.renamed, [
    { id: "thr_run_slow", title: "auto thread naming" },
  ]);
  assert.deepEqual(host.state.toasts, ["Checked 1 thread, named 1."]);
});

test("a second run-now during a sweep does not start another", async () => {
  await reset();
  threads.state.threads.set("thr_run_once", thread("thr_run_once", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  const gate = deferred();
  threads.state.getGate = gate.promise;

  jobs.push({ id: "job_run_one", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_one"), "first reply");
  jobs.push({ id: "job_run_two", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_two"), "second reply");

  gate.resolve();
  await waitFor(() => host.state.toasts.length > 0, "run-now toast");
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(threads.state.renamed.length, 1);
  assert.deepEqual(host.state.toasts, ["Checked 1 thread, named 1."]);
});

test("a toast failure is not retried as a sweep failure", async () => {
  await reset();
  threads.state.threads.set("thr_run_toast", thread("thr_run_toast", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  host.state.toastError = new Error("no kagan window is open");

  jobs.push({ id: "job_run_toast", kind: "command", command: "run-now" });
  await waitFor(() => host.state.toasts.length > 0, "the failed toast");
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(host.state.toasts, ["Checked 1 thread, named 1."]);
  assert.match(
    host.state.logs.map((entry) => entry.message).join("\n"),
    /run now toast: .*no kagan window is open/,
  );
});

test("run-now in model mode names the batch and reports the count", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    scheduleHours: "3",
    intervalSec: "15",
    maxWords: "4",
  };
  threads.state.threads.set("thr_rm", thread("thr_rm", "Antigravity CLI"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];
  threads.state.workerReply = JSON.stringify({ thr_rm: "auto name settings action" });

  jobs.push({ id: "job_run_model", kind: "command", command: "run-now" });
  await waitFor(() => jobs.state.replied.some((r) => r.id === "job_run_model"), "run-now reply");
  await waitFor(() => host.state.toasts.length === 1, "run-now toast");

  assert.deepEqual(threads.state.renamed, [
    { id: "thr_rm", title: "auto name settings action" },
  ]);
  assert.deepEqual(host.state.toasts, ["Named 1 of 1 placeholder thread."]);
});

test("the sweep loop checks on the interval and queues a due sweep", async () => {
  await reset();
  threads.state.threads.set("thr_tick", thread("thr_tick", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  const nextWait = await fireSweepTimer();
  await waitFor(() => threads.state.renamed.length === 1, "the scheduled sweep");

  assert.equal(nextWait, 15_000);
  assert.deepEqual(threads.state.renamed, [{ id: "thr_tick", title: "auto thread naming" }]);
});

test("the sweep loop waits at least a minute in model mode", async () => {
  await reset();
  host.state.settings = {
    enabled: true,
    mode: "model",
    provider: "opencode",
    model: "opencode-go/deepseek-v4.1-flash",
    scheduleHours: "1",
    intervalSec: "15",
    maxWords: "4",
  };

  const nextWait = await fireSweepTimer();
  assert.equal(nextWait, 60_000);
});

test("the sweep loop waits while automatic renaming is off", async () => {
  await reset();
  host.state.settings = { enabled: false, intervalSec: "30", maxWords: "4" };
  threads.state.threads.set("thr_off_loop", thread("thr_off_loop", "agent"));
  threads.state.events = [{ type: "message", data: { role: "user", text: said } }];

  const nextWait = await fireSweepTimer();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(nextWait, 30_000);
  assert.equal(threads.state.renamed.length, 0);
});
