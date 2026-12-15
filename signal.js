// @ts-check
/** Evidence for a title: what was said, what changed, where it runs.
 *
 * Failure contract: every read is best effort. A thread that is not listed in
 * this window answers nothing; the failure is a debug log line, not a throw.
 */
import { log } from "kagan/host";
import { changes, events, environment, project } from "kagan/threads";
import { isPlaceholder } from "./name.js";

/** A folder name that is a generated id or placeholder slug, not a topic. */
const GENERATED_FOLDER =
  /^(thr_[a-f0-9]+|env_[a-f0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|agent(?:-\d+)?)$/i;

/** Default/trunk branch names that add no topic signal. */
const TRUNK_BRANCH =
  /^(main|master|develop|development|dev|trunk|default|release|staging|production)$/i;

/** Generic binary/cancel answers that carry no topic signal on their own. */
const TRIVIAL_ANSWER = /^(yes|no|ok|okay|cancel|skip|confirm|deny|allow|allow always|deny once)$/i;

/**
 * @typedef {{ goal: string[], recent: string[], prompt: string, paths: string[],
 *   eventsRead?: boolean }} Signal
 */

/**
 * Normalize a file path for cross-platform deduplication.
 * @param {string} raw
 */
function normalizePath(raw) {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * @param {import("kagan/threads").Thread} thread
 * @param {{ deep?: boolean }} [opts]
 * @returns {Promise<Signal>}
 */
export async function gatherSignal(thread, opts = {}) {
  const changed = await readChanges(thread, opts);
  const said = await readSaid(thread, opts);
  const place = opts.deep ? await readLocation(thread) : { goal: [], recent: [] };

  // Prioritize event paths alongside changed files so a large branch diff
  // never crowds out explicit file.changed paths before the 60-path cap.
  const combinedPaths = [...new Set([...said.paths, ...changed])].slice(0, 60);

  return {
    goal: [...said.goal, ...place.goal],
    recent: [...said.recent, ...place.recent],
    // Only what the person said or answered; paths and tool lines are not a prompt.
    prompt: said.prompt,
    paths: combinedPaths,
    eventsRead: said.ok,
  };
}

/**
 * @param {import("kagan/threads").Thread} thread
 * @param {{ deep?: boolean }} opts
 * @returns {Promise<string[]>}
 */
async function readChanges(thread, opts) {
  /** @type {string[]} */
  const paths = [];
  // Soft sweeps: uncommitted only. Deep sweeps: also the branch.
  const scopes = opts.deep
    ? /** @type {const} */ (["uncommitted", "branch"])
    : /** @type {const} */ (["uncommitted"]);
  for (const scope of scopes) {
    try {
      const ch = await changes(thread.id, scope);
      const files = Array.isArray(ch?.files) ? ch.files : [];
      for (const f of files) {
        if (!f || typeof f !== "object") continue;
        if (typeof f.path === "string" && f.path.trim()) paths.push(normalizePath(f.path));
        if (typeof f.oldPath === "string" && f.oldPath.trim()) paths.push(normalizePath(f.oldPath));
      }
    } catch (error) {
      // Missing branch/base or unlisted thread is expected; keep it at debug.
      log("debug", `changes ${thread.id} ${scope}: ${error}`);
    }
  }
  return paths;
}

/**
 * Merge earliest and newest event windows in chronological order without duplicates.
 * @param {import("kagan/threads").Event[]} head
 * @param {import("kagan/threads").Event[]} tailDesc
 */
function mergeEventWindows(head, tailDesc) {
  const tail = tailDesc.slice().reverse();
  if (!head.length) return tail;
  const hasSeq =
    head.some((e) => e && typeof e.seq === "number") &&
    tail.some((e) => e && typeof e.seq === "number");
  if (!hasSeq) {
    // Test stubs without seq: avoid duplicating identical references/events.
    return tail.length >= head.length ? tail : head;
  }
  /** @type {Map<number, import("kagan/threads").Event>} */
  const bySeq = new Map();
  for (const ev of [...head, ...tail]) {
    if (ev && typeof ev === "object" && typeof ev.seq === "number") bySeq.set(ev.seq, ev);
  }
  return [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, ev]) => ev);
}

/**
 * The opening lines are the goal, the rest is the latest state.
 * @param {import("kagan/threads").Thread} thread
 * @param {{ deep?: boolean }} opts
 */
async function readSaid(thread, opts) {
  /** @type {string[]} */
  const goal = [];
  /** @type {string[]} */
  const recent = [];
  /** @type {string[]} */
  const prompt = [];
  /** @type {string[]} */
  const paths = [];
  let ok = false;
  try {
    // Read newest events for latest state, plus earliest events on deep reads so
    // the opening prompt is never lost on long threads.
    const tailDesc = await events(thread.id, { limit: opts.deep ? 100 : 40, order: "desc" });
    let head = [];
    if (opts.deep && Array.isArray(tailDesc) && tailDesc.length >= 25) {
      try {
        const earliest = await events(thread.id, { limit: 25, order: "asc" });
        if (Array.isArray(earliest)) head = earliest;
      } catch (error) {
        log("debug", `events head ${thread.id}: ${error}`);
      }
    }
    if (Array.isArray(tailDesc)) {
      ok = true;
      for (const ev of mergeEventWindows(head, tailDesc)) {
        if (!ev || typeof ev !== "object") continue;
        const data =
          ev.data && typeof ev.data === "object"
            ? /** @type {Record<string, unknown>} */ (ev.data)
            : {};
        const read = readEvent(String(ev.type || ""), data);
        if (read.paths.length) paths.push(...read.paths);
        if (!read.lines.length && !read.prompt.length) continue;
        prompt.push(...read.prompt);
        if (goal.length < 10) goal.push(...read.lines);
        else recent.push(...read.lines);
      }
    }
  } catch (error) {
    log("warn", `events ${thread.id}: ${error}`);
  }
  return { goal, recent, prompt: prompt.join("\n"), paths, ok };
}

/**
 * What one event says, and whether it is something the person said.
 * Host notices and tool names are excluded so system scaffolding never
 * crowds out the user's prompt.
 * @param {string} type
 * @param {Record<string, unknown>} data
 * @returns {{ lines: string[], prompt: string[], paths: string[] }}
 */
function readEvent(type, data) {
  /** @type {{ lines: string[], prompt: string[], paths: string[] }} */
  const out = { lines: [], prompt: [], paths: [] };
  if (type === "message" && typeof data.text === "string") {
    // Only explicit user messages count as the person's prompt.
    if (data.role !== "user") return out;
    const text = data.text.trim();
    if (!text) return out;
    out.lines.push(text);
    out.prompt.push(text);
  }
  if (type === "answered") {
    const answerText = typeof data.text === "string" ? data.text.trim() : "";
    const option = typeof data.option === "string" ? data.option.trim() : "";
    const declined = /^(no|cancel|deny|skip)$/i.test(option || answerText);

    if (answerText && !TRIVIAL_ANSWER.test(answerText)) {
      out.lines.push(answerText);
      out.prompt.push(answerText);
    } else if (option && !TRIVIAL_ANSWER.test(option)) {
      out.lines.push(option);
      out.prompt.push(option);
    }

    if (data.fields && typeof data.fields === "object") {
      for (const value of Object.values(/** @type {Record<string, unknown>} */ (data.fields))) {
        if (typeof value === "string" && value.trim() && !TRIVIAL_ANSWER.test(value.trim())) {
          out.lines.push(value.trim());
          out.prompt.push(value.trim());
        }
      }
    }

    if (!declined && typeof data.title === "string" && data.title.trim()) {
      const summarized = summarizeAnswered(data.title);
      if (summarized.length) {
        out.lines.push(...summarized);
        // Only treat an install/confirmation title as prompt evidence when no custom answer text was given.
        if (!out.prompt.length) out.prompt.push(summarized.join(" "));
      }
    }
  }
  if (type === "file.changed" && typeof data.path === "string" && data.path.trim()) {
    out.paths.push(normalizePath(data.path));
  }
  if (type === "file.predicted" && typeof data.path === "string" && data.path.trim()) {
    out.paths.push(normalizePath(data.path));
  }
  return out;
}

/**
 * Branch and folder, only on a deep sweep.
 * @param {import("kagan/threads").Thread} thread
 */
async function readLocation(thread) {
  /** @type {string[]} */
  const goal = [];
  /** @type {string[]} */
  const recent = [];
  let branchSlug = "";
  let projectName = "";

  try {
    if (thread?.projectId) {
      const proj = await project(String(thread.projectId));
      const name = typeof proj?.name === "string" ? proj.name.trim() : "";
      const isPersonal =
        /** @type {{ kind?: unknown }} */ (proj)?.kind === "personal" || /^personal$/i.test(name);
      if (name && !isPersonal) {
        projectName = name.toLowerCase();
        goal.push(name);
      }
    }
  } catch (error) {
    log("debug", `project ${thread?.projectId}: ${error}`);
  }

  try {
    if (thread?.environmentId) {
      const env = await environment(thread.environmentId);
      const isPersonalEnv = /** @type {{ provider?: unknown }} */ (env)?.provider === "personal";
      if (typeof env?.branch === "string") {
        const cleanedBranch = env.branch
          .trim()
          .replace(/^refs\/heads\//i, "")
          .replace(/^origin\//i, "");
        if (cleanedBranch && !TRUNK_BRANCH.test(cleanedBranch)) {
          const normalizedBranch = cleanedBranch.replace(/[-_/]+/g, " ").trim();
          if (normalizedBranch) {
            branchSlug = normalizedBranch.toLowerCase();
            recent.push(normalizedBranch);
          }
        }
      }
      if (!isPersonalEnv && typeof env?.path === "string") {
        const folder = env.path.trim().split(/[/\\]/).filter(Boolean).pop() || "";
        const normalizedFolder = folder.replace(/[-_]+/g, " ").trim();
        if (
          folder &&
          normalizedFolder &&
          !GENERATED_FOLDER.test(folder) &&
          !isPlaceholder(folder) &&
          normalizedFolder.toLowerCase() !== branchSlug &&
          normalizedFolder.toLowerCase() !== projectName
        ) {
          recent.push(normalizedFolder);
        }
      }
    }
  } catch (error) {
    log("debug", `environment ${thread?.environmentId}: ${error}`);
  }

  return { goal, recent };
}

/**
 * The useful words of a question the person answered.
 * @param {string} title
 */
function summarizeAnswered(title) {
  const head = (String(title || "").split(/\r?\n/)[0] || "").trim();
  const install = head.match(/^Install\s+(.+?)(?:\s+\d|\s+\(|$)/i);
  if (install) {
    /** @type {string[]} */
    const bits = [install[1].replace(/\s+\d+(\.\d+)*$/, "").trim()];
    const id = head.match(/\((dev\.[^)]+)\)/);
    if (id) bits.push(id[1].split(".").pop() || "");
    return [...new Set(bits.filter(Boolean))];
  }
  return head.length >= 8 && head.length < 120 ? [head] : [];
}
