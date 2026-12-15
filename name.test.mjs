import { test } from "node:test";
import assert from "node:assert/strict";
import { isPlaceholder, pathHints, proposeTitle } from "./name.js";

const goal = [
  "create a kagan plugin that implement auto thread naming",
  "using efficient deterministic techniques",
  "so each thread name in the sidebar periodically refreshes",
];
const recent = ["Edited auto-name/main.js", "Edited auto-name/name.js", "Building the rename scorer and wiring events"];

test("names a thread from its goal and changed paths", () => {
  const r = proposeTitle({
    goal,
    recent,
    paths: ["auto-name/main.js", "auto-name/name.js", "auto-name/kagan.json"],
  });
  assert.ok(r.title, "expected a title");
  assert.ok(!isPlaceholder(r.title), `title should not be placeholder: ${r.title}`);
  assert.ok(r.title.split(" ").length <= 4, `too long: ${r.title}`);
});

test("replaces a placeholder name with the work", () => {
  const r = proposeTitle({
    goal: ["fix canvas panel crash when resizing the sketch surface"],
    paths: ["canvas/panel.js"],
  });
  assert.ok(r.title, "expected canvas-ish title");
});

test("scores the same evidence the same way twice", () => {
  const once = proposeTitle({ goal, recent, paths: ["auto-name/main.js"], maxWords: 3 });
  const twice = proposeTitle({ goal, recent, paths: ["auto-name/main.js"], maxWords: 3 });
  assert.deepEqual(once, twice);
  assert.ok(once.title);
});

test("titles the work a slash command is applied to", () => {
  const r = proposeTitle({ goal: ["/ship fix login flow for the mobile app"], paths: [] });
  assert.ok(r.title, "expected a title");
  assert.ok(!r.title.includes("ship"), `command token leaked into ${r.title}`);
});

test("names a bare command after the command", () => {
  assert.equal(proposeTitle({ goal: ["/ship"], paths: [] }).title, "ship");
});

test("has no name without evidence", () => {
  const r = proposeTitle({ goal: ["   ", ""], paths: [] });
  assert.equal(r.title, null);
  assert.equal(r.reason, "no-signal");
});

test("prefers the phrase a changed file points at", () => {
  const r = proposeTitle({
    goal: ["the canvas panel crash", "the settings dialog crash"],
    paths: ["canvas/panel.js"],
  });
  assert.equal(r.title, "canvas panel crash");
});

test("prefers a longer run to a single word", () => {
  const r = proposeTitle({ goal: ["canvas panel crash on resize"], paths: [] });
  assert.equal(r.title, "canvas panel crash");
});

test("does not name a thread after one vague word or all-vague phrases", () => {
  assert.equal(proposeTitle({ goal: ["plugin"], paths: [] }).title, null);
  assert.equal(proposeTitle({ goal: ["please update the plugin page"], paths: [] }).title, null);
  assert.equal(proposeTitle({ goal: ["rename project files and folders"], paths: [] }).title, null);
  assert.equal(proposeTitle({ goal: ["auto-name auto name"], paths: [] }).title, null);
  assert.equal(proposeTitle({ goal: ["I have a question about this"], paths: [] }).title, null);
});

test("handles code fences, long lines, URLs, CLI flags, camelCase, and possessives", () => {
  assert.equal(
    proposeTitle({
      goal: ["```js", "const totalTax = computeInvoiceTax(subtotal);", "```"],
      paths: [],
    }).title,
    null,
  );
  const longLine =
    "I want to refactor the entire authentication pipeline so that every session token is rotated safely across all worker processes and validated automatically in continuous integration";
  const longResult = proposeTitle({ goal: [longLine], paths: [] });
  assert.ok(longResult.title, "long single-line prompt should produce a title");
  assert.ok(longResult.title.length <= 36);

  const cliFlag = proposeTitle({ goal: ["/ship --dry-run the release pipeline"], paths: [] });
  assert.equal(cliFlag.title, "release pipeline");

  const camel = proposeTitle({ goal: ["update syncThreadState in the sidebar"], paths: [] });
  assert.equal(camel.title, "sync thread");

  const possessive = proposeTitle({
    goal: ["we don't want the canvas panel's layout to crash"],
    paths: [],
  });
  assert.ok(!possessive.title?.includes("panels"), `possessive leaked into ${possessive.title}`);

  const url = proposeTitle({
    goal: ["see https://github.com/org/repo/issues/123 for billing invoice retry"],
    paths: [],
  });
  assert.ok(url.title && !url.title.includes("https"), `URL leaked into ${url.title}`);

  const clauses = proposeTitle({
    goal: ["canvas panel crash and settings dialog freeze"],
    paths: [],
  });
  assert.ok(
    clauses.title === "canvas panel crash" || clauses.title === "settings dialog freeze",
    `clauses merged into ${clauses.title}`,
  );
});

test("preserves path hints even when goal has many candidates", () => {
  const manyLines = Array.from({ length: 50 }, (_, i) => `we should q${String(i).padStart(2, "0")}x`);
  const r = proposeTitle({ goal: manyLines, paths: ["canvas-surface/billing.js"] });
  assert.equal(r.title, "canvas surface");
});

test("takes a file name as a hint, not a folder, and ignores lockfiles/dotfiles", () => {
  assert.deepEqual(pathHints(["auto-name/main.js"]), ["auto name"]);
  assert.deepEqual(pathHints(["src/index.ts"]), []);
  assert.deepEqual(pathHints(["src/name.test.mjs"]), ["name"]);
  assert.deepEqual(pathHints(["src/kagan.d.ts"]), []);
  assert.deepEqual(pathHints(["src/syncThreadState.ts"]), ["sync thread"]);
  for (const noise of [
    "package-lock.json",
    "yarn.lock",
    ".DS_Store",
    "LICENSE",
    "package.json",
    "node_modules/foo/bar.js",
    "dist/bundle.js",
  ]) {
    assert.deepEqual(pathHints([noise]), [], `${noise} should not produce hints`);
  }
});

test("reads a Windows path like a POSIX one", () => {
  const windows = pathHints(["C:\\work\\auto-name\\src\\names.js"]);
  assert.deepEqual(windows, pathHints(["work/auto-name/src/names.js"]));
  assert.deepEqual(windows, ["names", "auto name"]);
});

test("knows a placeholder from a real name", () => {
  for (const title of [
    "",
    "agent",
    "claude",
    "Claude Code",
    "Claude Code (continued)",
    "Antigravity CLI",
    "Antigravity CLI (continued)",
    "OpenCode",
    "OpenCode (continued)",
    "agy",
    "Pi",
    "Amp",
    "Goose",
    "Qwen Code",
    "GitHub Copilot CLI",
    "Grok",
    "Shell",
    "/bin/zsh",
    "/usr/local/bin/claude --resume",
    "antigravity-cli-6",
    "new-plugin-7",
    "new thread",
    "plugin",
    "kimi",
  ]) {
    assert.ok(isPlaceholder(title), `${title} should be a placeholder`);
  }
  // Kagan titles a new thread after its program, flags included.
  for (const title of ["claude --resume", "bash", "zsh -l", "codex --full-auto"]) {
    assert.ok(isPlaceholder(title), `${title} should be a placeholder`);
  }
  for (const title of [
    "canvas panel crash",
    "auto thread naming",
    "plugin-page",
    "canvas-plugin",
    "plugin-rename",
  ]) {
    assert.ok(!isPlaceholder(title), `${title} should not be a placeholder`);
  }
  assert.ok(isPlaceholder(undefined), "a missing title is a placeholder");
});
