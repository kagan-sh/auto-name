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
 * Redact likely secrets, PII, URLs, emails, IPs, and home-directory usernames
 * before sending a thread snippet to an external model.
 * @param {string} text
 */
export function redactForModel(text) {
  return cleanText(text)
    .replace(/\n+/g, " ")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[redacted]")
    .replace(/\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH)[A-Z0-9_]*)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/https?:\/\/\S+|www\.\S+/gi, "[url]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]")
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^/\\\s]+/g, "~")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]");
}

/**
 * Keep only the last 2 path segments so workspace/client parent folders are never exposed.
 * @param {string} rawPath
 */
function shortPath(rawPath) {
  const parts = String(rawPath || "")
    .trim()
    .split(/[/\\]/)
    .filter(Boolean);
  return parts.slice(-2).join("/");
}

/**
 * Truncate a single text snippet cleanly for prompt compactness.
 * @param {string} text
 * @param {number} maxLen
 */
function clip(text, maxLen) {
  const cleaned = redactForModel(text);
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/**
 * Build a concise JSON-only naming prompt for a batch of threads using opaque
 * aliases (`t1`, `t2`, ...) so real thread IDs are never sent to the model.
 * @param {ModelThreadItem[]} items
 * @param {number} maxWords
 * @returns {{ prompt: string, aliasToId: Map<string, string> }}
 */
export function buildBatchPrompt(items, maxWords) {
  const limit = Math.min(MAX_WORDS, Math.max(2, Math.floor(maxWords || MAX_WORDS)));
  /** @type {Map<string, string>} */
  const aliasToId = new Map();
  const payload = items.map((item, idx) => {
    const alias = `t${idx + 1}`;
    aliasToId.set(alias, item.threadId);
    return {
      id: alias,
      prompt: clip(item.prompt, 360),
      context: item.recent.slice(0, 3).map((line) => clip(line, 120)).filter(Boolean),
      files: item.paths.slice(0, 8).map(shortPath).filter(Boolean),
    };
  });

  const prompt = [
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

  return { prompt, aliasToId };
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
  const rawModel = String(opts.model || "").trim();
  const model = rawModel && rawModel !== "default" ? rawModel : "";
  const { prompt, aliasToId } = buildBatchPrompt(items, maxWords);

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
    const parsed = parseModelTitles(replyText, maxWords);
    /** @type {Map<string, string>} */
    const mapped = new Map();
    for (const [key, title] of parsed.entries()) {
      const realId = aliasToId.get(key) || (aliasToId.size && items.some((i) => i.threadId === key) ? key : null);
      if (realId) mapped.set(realId, title);
    }
    return mapped;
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
