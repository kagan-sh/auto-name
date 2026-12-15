// @ts-check
/**
 * Batched thread naming using a user-chosen ACP provider and model.
 * Spawns one short-lived hidden ACP thread, collects JSON titles, and removes
 * the helper thread in a finally block so no clutter is left behind.
 */
import { log } from "kagan/host";
import { events, remove, spawn, stop, wait } from "kagan/threads";
import { MAX_CHARS, MAX_WORDS, cleanText } from "./text.js";
import { isPlaceholder } from "./name.js";

/** Max threads per single batched model call. */
export const MAX_BATCH_SIZE = 20;
/** Default wait timeout for one batched model call. */
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Compact per-thread context sent to the model.
 * @typedef {{ threadId: string, prompt: string, recent: string[], paths: string[] }} ModelThreadItem
 */

/**
 * Truncate a single text snippet cleanly for prompt compactness.
 * @param {string} text
 * @param {number} maxLen
 */
function clip(text, maxLen) {
  const cleaned = cleanText(text).replace(/\n+/g, " ");
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Build a concise JSON-only naming prompt for a batch of threads.
 * @param {ModelThreadItem[]} items
 * @param {number} maxWords
 */
export function buildBatchPrompt(items, maxWords) {
  const limit = Math.min(MAX_WORDS, Math.max(2, Math.floor(maxWords || MAX_WORDS)));
  const payload = items.map((item) => ({
    id: item.threadId,
    prompt: clip(item.prompt, 360),
    context: item.recent.slice(0, 3).map((line) => clip(line, 120)).filter(Boolean),
    files: item.paths.slice(0, 8),
  }));

  return [
    `Generate a concise sidebar title for each coding thread below.`,
    `Rules:`,
    `- Return ONLY a valid JSON object mapping each thread "id" to a short title string (or null if there is not enough information).`,
    `- 2 to ${limit} words, at most ${MAX_CHARS} characters, lowercase, plain text (no quotes, markdown, or trailing punctuation).`,
    `- Summarize the actual goal or topic; fix typos and ignore filler remarks like "continue" or "briefly recap".`,
    `- Do not use generic placeholders like "agent", "claude", "opencode", or "new thread".`,
    `- Do not run any tools or read any files; use only the JSON below.`,
    ``,
    JSON.stringify(payload, null, 2),
  ].join("\n");
}

/**
 * Normalize one model-proposed title to fit kagan's sidebar rules.
 * Returns null if the title is empty or still a placeholder.
 * @param {unknown} raw
 * @param {number} maxWords
 * @returns {string | null}
 */
export function sanitizeModelTitle(raw, maxWords) {
  if (typeof raw !== "string") return null;
  const limit = Math.min(MAX_WORDS, Math.max(1, Math.floor(maxWords || MAX_WORDS)));
  const cleaned = cleanText(raw)
    .replace(/\n+/g, " ")
    .replace(/^["'`“‘]+|["'`”’.,:;!?]+$/g, "")
    .toLowerCase()
    .trim();
  if (!cleaned) return null;

  /** @type {string[]} */
  const words = [];
  for (const w of cleaned.split(/\s+/).filter(Boolean)) {
    if (words.length >= limit) break;
    const candidate = words.length ? `${words.join(" ")} ${w}` : w;
    if (candidate.length > MAX_CHARS) {
      if (words.length === 0) words.push(w.slice(0, MAX_CHARS));
      break;
    }
    words.push(w);
  }
  const title = words.join(" ").trim();
  if (!title || isPlaceholder(title)) return null;
  return title;
}

/**
 * Extract the JSON object from raw model output (handling markdown fences or prose).
 * @param {string} rawText
 * @param {number} maxWords
 * @returns {Map<string, string>}
 */
export function parseModelTitles(rawText, maxWords) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const text = String(rawText || "").trim();
  if (!text) return out;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return out;

  let parsed;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;

  for (const [id, value] of Object.entries(parsed)) {
    const title = sanitizeModelTitle(value, maxWords);
    if (title) out.set(id, title);
  }
  return out;
}

/**
 * Run one batched naming pass through a hidden ACP thread and clean it up afterwards.
 * @param {ModelThreadItem[]} items
 * @param {{ provider: string, model?: string, maxWords?: number, timeoutMs?: number }} opts
 * @returns {Promise<Map<string, string>>}
 */
export async function proposeTitlesWithModel(items, opts) {
  if (!items.length) return new Map();
  const provider = String(opts.provider || "").trim();
  if (!provider) throw new Error("model mode requires a provider program");

  const maxWords = Math.min(MAX_WORDS, Math.max(1, Math.floor(opts.maxWords || MAX_WORDS)));
  const model = String(opts.model || "").trim();
  const prompt = buildBatchPrompt(items, maxWords);

  const helper = await spawn({
    projectId: "personal",
    program: provider,
    link: "acp",
    title: "Auto Name worker",
    environment: { kind: "personal" },
    visibility: "hidden",
    quiet: true,
    options: model ? { model } : undefined,
    prompt,
    metadata: { autoNameWorker: true },
  });

  try {
    const status = await wait(helper.id, { timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS });
    if (status === "timeout" || status === "failed") {
      throw new Error(`model worker ${status}`);
    }
    const logEvents = await events(helper.id, { order: "asc", limit: 200 });
    const replyText = (Array.isArray(logEvents) ? logEvents : [])
      .filter((ev) => {
        if (!ev || ev.type !== "message") return false;
        const data = /** @type {{ role?: unknown, text?: unknown }} */ (ev.data || {});
        return data.role !== "user" && typeof data.text === "string";
      })
      .map((ev) => String(/** @type {{ text?: unknown }} */ (ev.data).text || ""))
      .join("");
    return parseModelTitles(replyText, maxWords);
  } finally {
    try {
      await stop(helper.id);
    } catch (error) {
      log("debug", `stop worker ${helper.id}: ${error}`);
    }
    try {
      await remove(helper.id);
    } catch (error) {
      log("debug", `remove worker ${helper.id}: ${error}`);
    }
  }
}
