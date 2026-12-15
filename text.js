// @ts-check
/**
 * Text handling for thread titles: cleaning, tokens, word sets, runs.
 * Nothing here knows about a thread, a host, or a score.
 */

export const MAX_WORDS = 4;
export const MAX_CHARS = 36;
const MIN_WORD = 3;

/** @type {Set<string>} */
const STOP = new Set(
  `
  a an the and or but if then else when while for to of in on at by from with
  into over under after before about as is are was were be been being do does did
  done doing have has had having will would could should may might must can
  this that these those it its they them their you your we our i me my
  not no yes so just also only very more most less least much many any some
  other another each every all both few such than too own same
  please thanks thank hey hi hello ok okay sure right well now here there
  let make get set use run try need want help show find look see check
  create add update fix change remove delete write read open close start stop
  install installing installed
  implement implementing implements using used based like looks seems seem
  keep keeps keeping
  code codes line lines error errors
  output input result results test tests todo something anything everything
  working work works worked overall latest state given moment
  clearer shorter easier quickly recall words word set sets available
  periodically refresh refreshes refreshing sidebar
  efficient clever deterministic techniques technique
  agent agents claude codex cursor kimi model models prompt prompts
  bash zsh fish pwsh powershell
  http https www
  truncated hidden expand review ctrl seconds ms json true false null
  kagan kg gpui personal caution folder folders worktree worktrees
  environment environments users user home tmp temp var private
  library application support contents macos
  `.trim().split(/\s+/),
);

const NOISE_LINE =
  /^(?:\s*[❯$›]\s|\s*…|\s*\.\.\.|(?:Grepped|Read|Edited|Wrote)\s+\S*(?:[/\\.]\S+|\s*$)|(?:Running|Thinking|Waiting|Tool|Bash|Shell)\b(?:\s*[:(…]|\s*$)|function_calls\b|\s*at\s+(?:[A-Za-z_$][\w$.<>]*\s+\([^)]+:\d+(?::\d+)?\)|\S+:\d+:\d+)|\s*\|?(?:\s*:?-+:?\s*\|)+)/;

/** Keep these hyphen compounds instead of splitting (STOP would eat "in"). */
const COMPOUND = new Set(["in-app", "end-to-end", "full-stack", "open-source", "real-time"]);

/** Leading slash command followed by whitespace or end-of-line (never a path like /Users/... or /main.js). */
const COMMAND_LINE = /^\s*\/([a-z][a-z0-9-]{1,30})(?=\s|$)/i;

/** Known source/config file extensions whose basename can be extracted from prose. */
const DOTTED_FILE =
  /^([a-z][a-z0-9_-]*)(?:\.(?:test|spec|d))?\.(?:js|mjs|cjs|ts|tsx|jsx|rs|py|go|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|css|scss|html|json|yaml|yml|toml|md|sql|sh|zsh|bash|txt)$/i;

/** Sentinel inserted where a generated id was removed so runs break across it. */
const BOUNDARY = "\u0001";

/**
 * Strip ECMA-48 ANSI/OSC escape sequences and normalize line endings and spaces.
 * @param {string} text
 */
export function cleanText(text) {
  return String(text || "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u009d[^\u0007\u009c]*(?:\u0007|\u009c)/g, "")
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Remove fenced code blocks (including unclosed fences), markdown link targets,
 * URLs, and CLI flags before scoring.
 * @param {string} text
 */
export function stripCodeAndNoise(text) {
  const lines = cleanText(text).split("\n");
  /** @type {string[]} */
  const kept = [];
  /** @type {string | null} */
  let fence = null;
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) fence = m[1][0];
      else if (m[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    kept.push(
      line
        .replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.|\/|\.\.?\/)[^)]+\)/g, "$1")
        .replace(/https?:\/\/\S+|www\.\S+/gi, " ")
        .replace(/(^|\s)--[a-z0-9][a-z0-9-]*(?:=\S+)?/gi, "$1"),
    );
  }
  return kept.join("\n").trim();
}

/**
 * One line of evidence worth reading.
 * @param {string} line
 */
export function isUsefulLine(line) {
  const t = line.trim();
  return t.length >= 8 && !NOISE_LINE.test(t);
}

/**
 * A slash command names the work it is applied to, not the command token.
 * Commands lead a line; a path like `src/name.js` or `/Users/alice` is not a command.
 * @param {string} text
 */
export function splitCommands(text) {
  /** @type {string[]} */
  const commands = [];
  const body = cleanText(text)
    .split("\n")
    .map((line) => {
      let rest = line;
      for (;;) {
        const m = rest.match(COMMAND_LINE);
        if (!m) return rest;
        commands.push(m[1].toLowerCase());
        rest = rest.slice(m[0].length);
      }
    })
    .join("\n");
  return { body, commands: [...new Set(commands)] };
}

/**
 * @param {string} word
 */
export function isKeptWord(word) {
  if (word.length < MIN_WORD || word.length > 28) return false;
  if (STOP.has(word)) return false;
  if (/^\d+$/.test(word)) return false;
  if (/^[0-9a-f]{8,}$/i.test(word)) return false;
  if (/^thr_|^env_|^dev\./i.test(word)) return false;
  // The prefix of an id, once the separator has been split away.
  if (/^(thr|env|dev)$/i.test(word)) return false;
  if (/\./.test(word)) return false;
  return /[a-z]/i.test(word);
}

/** A generated id is not a word a person can recall a thread by. */
const GENERATED = /^(thr_|env_|dev\.)|^[0-9a-f]{8,}$/i;

/**
 * Split text into raw lowercase tokens, preserving stop words and generated-id
 * boundaries so `contentRuns` can break runs accurately.
 * @param {string} text
 * @returns {string[]}
 */
function rawWords(text) {
  let prepared = cleanText(text)
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.|\/|\.\.?\/)[^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+|www\.\S+/gi, ` ${BOUNDARY} `)
    .replace(/(^|\s)--[a-z0-9][a-z0-9-]*(?:=\S+)?/gi, "$1")
    // Replace full generated IDs before splitting on `_` or `-` so `thr_1a2b` never leaks `1a2b`.
    .replace(/\b(?:thr|env)[_-][a-z0-9]+\b/gi, ` ${BOUNDARY} `)
    .replace(/\bdev\.[a-z0-9_.-]+\b/gi, ` ${BOUNDARY} `)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ` ${BOUNDARY} `)
    .replace(/\b[0-9a-f]{8,}\b/gi, ` ${BOUNDARY} `)
    // Split camelCase / PascalCase before lowercasing.
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    // Normalize Latin diacritics (e.g. café → cafe, problème → probleme).
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    // Strip possessive `'s` before dropping apostrophes.
    .replace(/([a-z0-9])['’]s\b/gi, "$1")
    .replace(/['’]/g, "")
    .toLowerCase();

  for (const c of COMPOUND) {
    prepared = prepared.split(c).join(c.replace(/-/g, "\u0000"));
  }

  /** @type {string[]} */
  const out = [];
  for (const part of prepared
    .replace(/[-_]+/g, " ")
    .replace(/\u0000/g, "-")
    .split(/[^a-z0-9.+#\u0001-]+/i)) {
    if (!part) continue;
    if (part === BOUNDARY) {
      out.push(BOUNDARY);
      continue;
    }
    const trimmed = part.replace(/^[^a-z0-9]+|[^a-z0-9+#]+$/gi, "");
    if (!trimmed) continue;
    const dotted = trimmed.match(DOTTED_FILE);
    if (dotted) {
      out.push(dotted[1]);
      continue;
    }
    out.push(trimmed);
  }
  return out;
}

/**
 * @param {string} text
 */
export function tokens(text) {
  return rawWords(text).filter((w) => w !== BOUNDARY && isKeptWord(w.replace(/-/g, "")));
}

/**
 * Strip a common English ending so variants of a word share one key.
 * Crude on purpose: it only has to be stable, not linguistically right.
 * @param {string} w
 */
export function stem(w) {
  let base = String(w || "").toLowerCase().replace(/[-_]+/g, "");
  if (base.length <= 3) return base;
  if (base.length > 4 && /(?:ies|ied)$/.test(base)) {
    return base.slice(0, -3) + "y";
  }
  if (base.length > 4 && /(?:s|x|z|ch|sh)es$/.test(base)) {
    base = base.slice(0, -2);
  } else if (base.length >= 4 && /s$/.test(base) && !/(?:ss|us|as|sis|xis)$/.test(base)) {
    base = base.slice(0, -1);
  }
  if (base.length > 5 && /ing$/.test(base)) {
    base = base.slice(0, -3);
  } else if (base.length > 4 && /ed$/.test(base)) {
    base = base.slice(0, -2);
  } else if (base.length > 4 && /er$/.test(base)) {
    base = base.slice(0, -2);
  } else if (base.length > 6 && /ment$/.test(base)) {
    base = base.slice(0, -4);
  } else if (base.length >= 4 && /e$/.test(base) && !/ee$/.test(base)) {
    base = base.slice(0, -1);
  }
  return base;
}

/**
 * @param {string} phrase
 */
export function formatTitle(phrase) {
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  // Protect known compounds, then split remaining hyphens.
  let raw = String(phrase).toLowerCase();
  for (const c of COMPOUND) {
    raw = raw.split(c).join(c.replace(/-/g, "\u0000"));
  }
  for (const token of raw
    .replace(/[-_]+/g, " ")
    .replace(/\u0000/g, "-")
    .split(/\s+/)
    .filter(Boolean)) {
    if (out.length >= MAX_WORDS) break;
    const f = stem(token);
    if (seen.has(f)) continue;
    const next = out.length ? `${out.join(" ")} ${token}` : token;
    // Stop at the boundary; only a single oversized word is ever cut.
    if (next.length > MAX_CHARS) {
      if (out.length === 0) out.push(token.slice(0, MAX_CHARS));
      break;
    }
    seen.add(f);
    out.push(token);
  }
  return out.join(" ");
}

/**
 * Runs of content words, broken at stop words, ids and line ends.
 * @param {string} text
 * @returns {string[][]}
 */
export function contentRuns(text) {
  /** @type {string[][]} */
  const runs = [];
  for (const line of cleanText(text).split("\n")) {
    /** @type {string[]} */
    let cur = [];
    for (const word of rawWords(line)) {
      if (word === BOUNDARY || STOP.has(word) || GENERATED.test(word) || !isKeptWord(word.replace(/-/g, ""))) {
        if (cur.length) runs.push(cur);
        cur = [];
        continue;
      }
      cur.push(word);
    }
    if (cur.length) runs.push(cur);
  }
  return runs;
}
