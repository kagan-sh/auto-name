// @ts-check
/**
 * Names a placeholder thread once, from what was said and which files changed.
 * The host keeps this view off screen. Settings and the thread menu's command
 * are the only controls.
 */
import { View, div } from "gpui-kit";
import { log, settings } from "kagan/host";
import { next, reply, fail } from "kagan/jobs";
import { get, list, rename, sidebar } from "kagan/threads";
import { MAX_WORDS } from "./text.js";
import { decideName, isFinalReason, isKeptTitleError } from "./policy.js";
import { ensureDb, loadState, readLastSweepAt, recordSweep, saveState } from "./store.js";
import { gatherSignal } from "./signal.js";

/** A failure as one log line, with the stack when the error has one. */
function describe(error) {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/**
 * One queued piece of work: a sweep over every thread, or one thread by id.
 * @typedef {{ kind: "sweep" } | { kind: "thread", threadId: string }} Work
 */

/** @type {Work[]} */
const queue = [];
/** The drain loop's next wait, resolved by the next piece of work. */
let wake = null;

/** Queue work and wake the one drain loop; nothing runs on a timer of its own. */
function enqueue(work) {
  queue.push(work);
  if (wake) {
    const resume = wake;
    wake = null;
    resume();
  }
}

export default class Plugin extends View {
  init(_props, cx) {
    cx.spawn(async () => {
      for (;;) {
        let job;
        try {
          job = await next();
        } catch (error) {
          // The host closed the queue: this plugin is unloading.
          log("info", `job loop stopped: ${describe(error)}`);
          return;
        }
        try {
          reply(job.id, await dispatchJob(job));
        } catch (error) {
          fail(job.id, String(error));
        }
      }
    });

    cx.spawn(async (cx) => {
      for (;;) {
        try {
          if (cfg().enabled) {
            await ensureDb();
            enqueue({ kind: "sweep" });
          }
        } catch (error) {
          log("error", `sweep timer: ${describe(error)}`);
        }
        await cx.sleep(Math.max(5, cfg().intervalSec) * 1000);
      }
    });

    cx.spawn(async () => {
      for (;;) {
        if (!queue.length) await new Promise((resolve) => (wake = resolve));
        wake = null;
        await drain();
      }
    });
  }

  render() {
    return div();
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
    if (threadId && cfg().enabled) enqueue({ kind: "thread", threadId });
    return null;
  }

  if (job.kind === "command" && job.command === "name-now") {
    const threadId = typeof job.threadId === "string" ? job.threadId : "";
    // The person asked, so the five-word bar and the setting do not apply.
    if (threadId) await considerThread(threadId, { force: true });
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
  for (const w of batch) if (w.kind === "thread") focus.add(w.threadId);
  const sweep = batch.some((w) => w.kind === "sweep");

  if (focus.size && !sweep) {
    /** @type {Set<string>} */
    const seen = new Set();
    for (const id of focus) {
      seen.add(id);
      await considerThread(id);
    }
    if (await dueForSweep()) await sweepAll({ skip: seen });
    return;
  }

  await sweepAll();
}

function cfg() {
  const s = settings() || {};
  const interval = Number(s.intervalSec);
  const maxWords = Number(s.maxWords);
  return {
    enabled: s.enabled !== false,
    intervalSec: Number.isFinite(interval) && interval > 0 ? interval : 45,
    maxWords:
      Number.isFinite(maxWords) && maxWords >= 1 && maxWords <= MAX_WORDS
        ? maxWords
        : MAX_WORDS,
  };
}

async function dueForSweep() {
  return Date.now() - (await readLastSweepAt()) >= cfg().intervalSec * 1000;
}

/**
 * A thread the window lists: not hidden and not archived.
 * @param {{ visibility?: string, archivedAt?: number | null }} thread
 */
function isListed(thread) {
  return thread.visibility !== "hidden" && !thread.archivedAt;
}

/**
 * @param {{ skip?: Set<string> }} [opts]
 * @returns {Promise<{ named: number, seen: number }>}
 */
async function sweepAll(opts = {}) {
  await recordSweep();
  let named = 0;
  let seen = 0;
  if (!cfg().enabled) return { named, seen };

  for (const thread of await visibleThreads()) {
    if (opts.skip?.has(thread.id)) continue;
    seen++;
    if ((await considerThread(thread.id)) === "named") named++;
  }
  log("info", `sweep: named ${named}, seen ${seen}`);
  return { named, seen };
}

/**
 * @returns {Promise<{ id: string, visibility?: string, archivedAt?: number | null }[]>}
 */
async function visibleThreads() {
  try {
    return (sidebar().threads || []).filter(isListed);
  } catch (error) {
    log("debug", `sidebar: ${describe(error)}`);
    return (await list({ archived: false, limit: 80 })).filter(isListed);
  }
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
async function considerThread(threadId, opts = {}) {
  if (!threadId) return "skipped";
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
  });

  if (!decision.title) {
    // Settle it so a finished thread is not re-scored on every sweep.
    if (isFinalReason(decision.reason)) {
      await remember({ threadId, title: thread.title, reason: decision.reason });
    }
    return "skipped";
  }

  try {
    await rename(threadId, decision.title);
  } catch (error) {
    if (isKeptTitleError(error)) {
      await remember({ threadId, title: thread.title, reason: "kept" });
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
