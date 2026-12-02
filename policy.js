// @ts-check
/**
 * The one decision per thread: name it once, or leave it.
 * Kagan keeps a title after the first rename, so there is no second chance.
 */
import { cleanText, splitCommands } from "./text.js";
import { isPlaceholder, pathHints, proposeTitle } from "./name.js";

/** A prompt this short is not evidence; a thread is named once, so the scorer waits for more. */
export const MIN_EVIDENCE_WORDS = 5;

/**
 * Why a thread kept its title, or why it was named.
 * @typedef {import("./name.js").ProposalReason | "too-short" | "kept"} NameReason
 */

/**
 * A prompt of 5+ words, a command, or a changed file is enough to spend the one name on.
 * A one-word "continue" must keep the thread's current title.
 * @param {string} prompt what the person said
 * @param {string[]} [paths] files the thread changed
 */
export function hasEnoughEvidence(prompt, paths = []) {
  const { body, commands } = splitCommands(prompt || "");
  if (commands.length) return true;
  const words = cleanText(body)
    .split(/\s+/)
    .filter((w) => /[a-z0-9]/i.test(w));
  if (words.length >= MIN_EVIDENCE_WORDS) return true;
  return pathHints(paths || []).length > 0;
}

/** Kagan keeps a title after the first rename and says so in this message (see docs/design.md). */
export function isKeptTitleError(error) {
  return /title is kept/i.test(String(error));
}

/** Reasons that leave the thread's title alone for good. */
export function isFinalReason(reason) {
  return reason === "kept";
}

/**
 * @param {{ currentTitle?: string, autoTitle?: string | null, goal?: string[],
 *   recent?: string[], prompt?: string, paths?: string[], maxWords?: number,
 *   force?: boolean }} input
 * @returns {{ title: string | null, reason: NameReason }}
 */
export function decideName(input) {
  const currentTitle = String(input.currentTitle || "");
  // The person renamed it in the window, which also keeps the title.
  if (input.autoTitle && currentTitle !== input.autoTitle) {
    return { title: null, reason: "kept" };
  }
  // Only a title that is still the program's placeholder is worth naming.
  // Kagan keeps any other title anyway, so asking would be a doomed host call.
  if (!isPlaceholder(currentTitle)) return { title: null, reason: "kept" };
  // A person who asked for this thread by name overrides the evidence bar.
  if (!input.force && !hasEnoughEvidence(input.prompt || "", input.paths || [])) {
    return { title: null, reason: "too-short" };
  }
  const proposal = proposeTitle({
    goal: input.goal || [],
    recent: input.recent || [],
    paths: input.paths || [],
    maxWords: input.maxWords,
  });
  return { title: proposal.title, reason: proposal.reason };
}
