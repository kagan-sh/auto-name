// @ts-check
/**
 * Names a placeholder thread once, from what was said and which files changed.
 * Settings and the thread menu are the only controls.
 */
import { log, settings, toast } from "kagan/host";
import { next, reply, fail } from "kagan/jobs";
import { get, list, rename, sidebar } from "kagan/threads";
import { MAX_WORDS } from "./text.js";
import { isPlaceholder } from "./name.js";
import { decideName, hasEnoughEvidence, isFinalReason, isKeptTitleError } from "./policy.js";
import {
  ensureDb,
  loadState,
  readLastModelSweepAt,
  readLastSweepAt,
  recordModelSweep,
  recordSweep,
  saveState,
} from "./store.js";
import { gatherSignal } from "./signal.js";
import { MAX_BATCH_SIZE, proposeTitlesWithModel } from "./model.js";

/** A failure as one message, including host error objects without a stack. */
function errorText(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && typeof error.message === "string") {
    return error.message;
  }
  const text = String(error);
  if (text && text !== "[object Object]") return text;
  try {
    return JSON.stringify(error) || "unknown error";
  } catch {
    return "unknown error";
  }
}

/** A failure as one log line, with the stack when the error has one. */
function describe(error) {
  return error instanceof Error ? (error.stack ?? error.message) : errorText(error);
}

/**
 * One queued piece of work: a sweep over every thread, a model batch, or one thread by id.
 * @typedef {{ kind: "sweep", force?: boolean }
 *   | { kind: "model-sweep", force?: boolean }
 *   | { kind: "model-thread", threadId: string, force?: boolean }
 *   | { kind: "thread", threadId: string }} Work
 */

/** @type {Work[]} */
const queue = [];
/** The drain loop's next wait, resolved by the next piece of work. */
let wake = null;
/** Per-thread serialization so `name-now` and background sweeps never race. */
/** @type {Map<string, Promise<unknown>>} */
const inFlight = new Map();

/** Queue work and wake the one drain loop; nothing runs on a timer of its own. */
function enqueue(work) {
  queue.push(work);
  if (wake) {
    const resume = wake;
    wake = null;
    resume();
  }
}

/**
 * Run `fn` serialized per threadId so concurrent events/sweeps and `name-now`
 * cannot double-rename or overwrite a settled row.
 * @template T
 * @param {string} threadId
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function serializeThread(threadId, fn) {
  const prev = inFlight.get(threadId) || Promise.resolve();
  const nextRun = prev.catch(() => {}).then(fn);
  inFlight.set(threadId, nextRun);
  nextRun.finally(() => {
    if (inFlight.get(threadId) === nextRun) inFlight.delete(threadId);
  });
  return nextRun;
}

/** Settle a host job without letting a timed-out job throw out of the loop. */
function settleReply(jobId, value) {
  try {
    reply(jobId, value);
  } catch (error) {
    log("warn", `reply ${jobId}: ${describe(error)}`);
  }
}

/** Fail a host job without letting a timed-out job throw out of the loop. */
function settleFail(jobId, message) {
  try {
    fail(jobId, message);
  } catch (error) {
    log("warn", `fail ${jobId}: ${describe(error)}`);
  }
}

/** Resolve after `ms` milliseconds without blocking the script runtime. */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait for the next job and answer it; runs for the life of the plugin. */
async function jobLoop() {
  for (;;) {
    let job;
    try {
      job = await next();
    } catch (error) {
      // The host closed the queue: this plugin is unloading.
      log("info", `job loop stopped: ${describe(error)}`);
      return;
    }
    dispatchJob(job).then(
      (value) => settleReply(job.id, value === undefined ? null : value),
      (error) => settleFail(job.id, String(error)),
    );
  }
}

/** Check on the interval and queue work due on the schedule. */
async function sweepLoop() {
  for (;;) {
    const current = cfg();
    try {
      if (current.enabled) {
        await ensureDb();
        if (current.mode === "model") {
          if (await dueForModelSweep()) enqueue({ kind: "model-sweep" });
        } else if (await dueForSweep()) {
          enqueue({ kind: "sweep" });
        }
      }
    } catch (error) {
      log("error", `sweep timer: ${describe(error)}`);
    }
    const waitSec =
      current.mode === "model" ? Math.max(60, current.intervalSec) : current.intervalSec;
    await delay(waitSec * 1000);
  }
}

/** Drain queued work in order, one batch at a time. */
async function drainLoop() {
  for (;;) {
    if (!queue.length) await new Promise((resolve) => (wake = resolve));
    wake = null;
    await drain();
  }
}

void jobLoop();
void sweepLoop();
void drainLoop();

/** One Run now pass at a time; the host busy state clears before a sweep ends. */
let runNowBusy = false;

/**
 * Runs one naming pass now and reports the result as a toast, for the Run now
 * settings action. Starts in the background so the command replies before the
 * host's 10s timeout.
 */
async function runNow() {
  if (runNowBusy) return;
  runNowBusy = true;
  try {
    let message;
    try {
      await ensureDb();
      if (cfg().mode === "model") {
        const { named, eligible } = await sweepWithModel({ force: true });
        message =
          eligible === 0
            ? "No unnamed placeholder threads found."
            : `Named ${named} of ${eligible} placeholder thread${eligible === 1 ? "" : "s"}.`;
      } else {
        const { named, seen } = await sweepAll({ force: true });
        message = `Checked ${seen} thread${seen === 1 ? "" : "s"}, named ${named}.`;
      }
    } catch (error) {
      log("warn", `run now: ${describe(error)}`);
      message = `Run now failed: ${errorText(error)}`;
    }
    try {
      await toast(message);
    } catch (error) {
      log("warn", `run now toast: ${describe(error)}`);
    }
  } finally {
    runNowBusy = false;
  }
}

/**
 * @param {import("kagan/jobs").Job} job
 * @returns {Promise<null>}
 */
async function dispatchJob(job) {
  await ensureDb();

  if (job.kind === "event") {
    const threadId = typeof job.threadId === "string" ? job.threadId : "";
    const current = cfg();
    // In model mode, threads are batched on the schedule rather than per-event.
    if (threadId && current.enabled && current.mode === "deterministic") {
      enqueue({ kind: "thread", threadId });
    }
    return null;
  }

  if (job.kind === "command" && job.command === "name-now") {
    const threadId = typeof job.threadId === "string" ? job.threadId.trim() : "";
    if (!threadId) throw new Error("name-now requires a threadId");
    if (cfg().mode === "model") {
      // Model runs exceed the host's 10s command timeout, so queue and reply immediately.
      enqueue({ kind: "model-thread", threadId, force: true });
      return null;
    }
    // The person asked, so the five-word bar and the setting do not apply.
    const outcome = await considerThread(threadId, { force: true });
    if (outcome === "failed") throw new Error(`Failed to name thread ${threadId}`);
    return null;
  }

  if (job.kind === "command" && job.command === "name-all-now") {
    if (cfg().mode === "model") enqueue({ kind: "model-sweep", force: true });
    else enqueue({ kind: "sweep", force: true });
    return null;
  }

  if (job.kind === "command" && job.command === "run-now") {
    // The sweep can outlast the host's 10s command timeout, so reply now and toast later.
    void runNow();
    return null;
  }

  throw new Error(`Unknown ${job.kind} job${job.kind === "command" ? `: ${job.command}` : ""}`);
}

async function drain() {
  while (queue.length) {
    const batch = queue.splice(0, queue.length);
    try {
      await runBatch(batch);
    } catch (error) {
      // One bad batch must not lose the rest of the queue.
      log("error", `drain: ${describe(error)}`);
    }
  }
}

/**
 * A sweep covers every listed thread. One thread's event names that thread,
 * and the full list only when the check interval has elapsed.
 * @param {Work[]} batch
 */
async function runBatch(batch) {
  /** @type {Set<string>} */
  const focus = new Set();
  /** @type {Set<string>} */
  const modelFocus = new Set();
  let sweep = false;
  let forceSweep = false;
  let modelSweep = false;
  let forceModelSweep = false;

  for (const w of batch) {
    if (w.kind === "thread") focus.add(w.threadId);
    if (w.kind === "model-thread") modelFocus.add(w.threadId);
    if (w.kind === "sweep") {
      sweep = true;
      if (w.force) forceSweep = true;
    }
    if (w.kind === "model-sweep") {
      modelSweep = true;
      if (w.force) forceModelSweep = true;
    }
  }

  if (modelFocus.size) {
    await sweepWithModel({ threadIds: [...modelFocus], force: true });
  }
  if (modelSweep && (forceModelSweep || (await dueForModelSweep()))) {
    await sweepWithModel({ force: forceModelSweep });
  }

  if (focus.size && !sweep) {
    /** @type {Set<string>} */
    const seen = new Set();
    for (const id of focus) {
      seen.add(id);
      try {
        await considerThread(id);
      } catch (error) {
        log("warn", `consider ${id}: ${describe(error)}`);
      }
    }
    if (await dueForSweep()) await sweepAll({ skip: seen });
    return;
  }

  if (sweep && (forceSweep || (await dueForSweep()))) {
    await sweepAll({ force: forceSweep });
  }
}

function cfg() {
  const s = settings() || {};
  const interval = typeof s.intervalSec === "boolean" ? NaN : Number(s.intervalSec);
  const maxWords = typeof s.maxWords === "boolean" ? NaN : Number(s.maxWords);
  const scheduleHours = typeof s.scheduleHours === "boolean" ? NaN : Number(s.scheduleHours);
  return {
    enabled: s.enabled === undefined ? true : s.enabled === true,
    mode: s.mode === "model" ? "model" : "deterministic",
    provider: typeof s.provider === "string" && s.provider.trim() ? s.provider.trim() : "opencode",
    model: typeof s.model === "string" ? s.model.trim() : "opencode-go/deepseek-v4.1-flash",
    scheduleHours:
      Number.isFinite(scheduleHours) && scheduleHours >= 1 && scheduleHours <= 168
        ? Math.floor(scheduleHours)
        : 3,
    intervalSec: Number.isFinite(interval) && interval >= 5 ? Math.floor(interval) : 45,
    maxWords:
      Number.isFinite(maxWords) &&
      Number.isInteger(maxWords) &&
      maxWords >= 1 &&
      maxWords <= MAX_WORDS
        ? maxWords
        : MAX_WORDS,
  };
}

async function dueForSweep() {
  return Date.now() - (await readLastSweepAt()) >= cfg().intervalSec * 1000;
}

async function dueForModelSweep() {
  return Date.now() - (await readLastModelSweepAt()) >= cfg().scheduleHours * 3600 * 1000;
}

/**
 * A thread the window lists: not hidden and not archived.
 * @param {{ visibility?: string, archivedAt?: number | null }} thread
 */
function isListed(thread) {
  return thread.visibility !== "hidden" && !thread.archivedAt;
}

/**
 * @param {{ skip?: Set<string>, force?: boolean }} [opts]
 * @returns {Promise<{ named: number, seen: number }>}
 */
async function sweepAll(opts = {}) {
  let named = 0;
  let seen = 0;
  if (!cfg().enabled && !opts.force) return { named, seen };

  const listed = await visibleThreads();
  await recordSweep();

  for (const thread of listed) {
    if (opts.skip?.has(thread.id)) continue;
    seen++;
    try {
      if ((await considerThread(thread.id, { force: opts.force })) === "named") named++;
    } catch (error) {
      log("warn", `consider ${thread.id}: ${describe(error)}`);
    }
  }
  log("info", `sweep: named ${named}, seen ${seen}`);
  return { named, seen };
}

/**
 * Run one batched model naming pass across either specific threads or all
 * listed placeholder threads.
 * @param {{ threadIds?: string[], force?: boolean }} [opts]
 * @returns {Promise<{ named: number, eligible: number }>}
 */
async function sweepWithModel(opts = {}) {
  const current = cfg();
  if (!current.enabled && !opts.force) return { named: 0, eligible: 0 };

  const targetIds = opts.threadIds
    ? opts.threadIds
    : (await visibleThreads()).map((t) => t.id);

  /** @type {Array<{ thread: import("kagan/threads").Thread, item: import("./model.js").ModelThreadItem }>} */
  const candidates = [];

  for (const threadId of targetIds) {
    if (!threadId) continue;
    const state = await loadState(threadId);
    if (state?.settled) continue;

    let thread;
    try {
      thread = await get(threadId);
    } catch (error) {
      log("warn", `get ${threadId}: ${describe(error)}`);
      continue;
    }
    if (!thread || typeof thread !== "object") continue;
    if (!opts.force && !isListed(thread)) continue;

    if (!isPlaceholder(thread.title)) {
      await remember({ threadId, title: thread.title, reason: "kept" });
      continue;
    }

    const signal = await gatherSignal(thread, { deep: true });
    if (!opts.force && signal.eventsRead === false) continue;
    if (!opts.force && !hasEnoughEvidence(signal.prompt, signal.paths)) continue;
    if (!signal.prompt.trim() && !signal.paths.length && !signal.goal.length) continue;

    candidates.push({
      thread,
      item: {
        threadId,
        prompt: signal.prompt || signal.goal.join("\n"),
        recent: signal.recent,
        paths: signal.paths,
      },
    });
  }

  let named = 0;
  let allBatchesOk = true;
  for (let i = 0; i < candidates.length; i += MAX_BATCH_SIZE) {
    const chunk = candidates.slice(i, i + MAX_BATCH_SIZE);
    let titles;
    try {
      titles = await proposeTitlesWithModel(
        chunk.map((c) => c.item),
        {
          provider: current.provider,
          model: current.model,
          maxWords: current.maxWords,
        },
      );
    } catch (error) {
      allBatchesOk = false;
      log("warn", `model sweep (${current.provider}): ${describe(error)}`);
      break;
    }

    for (const { thread } of chunk) {
      const proposed = titles.get(thread.id);
      if (!proposed) continue;
      const result = await serializeThread(thread.id, async () => {
        const latest = await loadState(thread.id);
        if (latest?.settled) return "skipped";
        if (!opts.force && !cfg().enabled) return "skipped";
        try {
          await rename(thread.id, proposed);
        } catch (error) {
          if (isKeptTitleError(error)) {
            await remember({ threadId: thread.id, title: thread.title, reason: "kept" });
          } else {
            log("warn", `rename ${thread.id} → “${proposed}”: ${describe(error)}`);
          }
          return "skipped";
        }
        await remember({ threadId: thread.id, title: proposed, reason: "model" });
        log("info", `named ${thread.id}: “${thread.title}” → “${proposed}” (model)`);
        return "named";
      });
      if (result === "named") named++;
    }
  }

  if (!opts.threadIds && allBatchesOk) {
    await recordModelSweep();
  }
  log("info", `model sweep: named ${named}, eligible ${candidates.length}`);
  return { named, eligible: candidates.length };
}

/**
 * @returns {Promise<{ id: string, visibility?: string, archivedAt?: number | null }[]>}
 */
async function visibleThreads() {
  try {
    const shown = sidebar()?.threads;
    if (Array.isArray(shown) && shown.length > 0) return shown.filter(isListed);
  } catch (error) {
    log("debug", `sidebar: ${describe(error)}`);
  }
  const all = await list({ archived: false, limit: 80 });
  return Array.isArray(all) ? all.filter(isListed) : [];
}

/** A failed row write is logged; it must not escape the batch. */
/**
 * @param {{ threadId: string, title: string,
 *   reason: import("./policy.js").NameReason }} name
 */
async function remember(name) {
  try {
    await saveState({ ...name, settled: true });
  } catch (error) {
    log("warn", `save ${name.threadId}: ${describe(error)}`);
  }
}

/**
 * @param {string} threadId
 * @param {{ force?: boolean }} [opts] force: the person asked for this thread
 * @returns {Promise<"named" | "skipped" | "failed">}
 */
function considerThread(threadId, opts = {}) {
  if (!threadId) return Promise.resolve("skipped");
  return serializeThread(threadId, () => considerThreadSerialized(threadId, opts));
}

/**
 * @param {string} threadId
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<"named" | "skipped" | "failed">}
 */
async function considerThreadSerialized(threadId, opts = {}) {
  if (!cfg().enabled && !opts.force) return "skipped";

  const state = await loadState(threadId);
  if (state?.settled) return "skipped";

  let thread;
  try {
    thread = await get(threadId);
  } catch (error) {
    log("warn", `get ${threadId}: ${describe(error)}`);
    return "failed";
  }
  if (!thread || typeof thread !== "object") return "failed";
  if (!opts.force && !isListed(thread)) return "skipped";

  const signal = await gatherSignal(thread, { deep: true });
  const decision = decideName({
    currentTitle: thread.title,
    autoTitle: state?.title,
    goal: signal.goal,
    recent: signal.recent,
    prompt: signal.prompt,
    paths: signal.paths,
    maxWords: cfg().maxWords,
    force: opts.force,
    eventsRead: signal.eventsRead,
  });

  if (!decision.title) {
    // Settle it so a finished thread is not re-scored on every sweep.
    if (isFinalReason(decision.reason)) {
      await remember({ threadId, title: thread.title, reason: decision.reason });
    }
    return "skipped";
  }

  // Re-check enabled right before mutating the host on automatic runs.
  if (!opts.force && !cfg().enabled) return "skipped";

  try {
    await rename(threadId, decision.title);
  } catch (error) {
    if (isKeptTitleError(error)) {
      const latest = await loadState(threadId);
      if (!latest?.settled) {
        await remember({ threadId, title: thread.title, reason: "kept" });
      }
    } else {
      log("warn", `rename ${threadId} → “${decision.title}”: ${describe(error)}`);
      return "failed";
    }
    return "skipped";
  }

  await remember({ threadId, title: decision.title, reason: decision.reason });
  log("info", `named ${threadId}: “${thread.title}” → “${decision.title}” (${decision.reason})`);
  return "named";
}
