import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("./kagan.json", import.meta.url), "utf8"));
const source = await readFile(new URL("./main.js", import.meta.url), "utf8");

test("the manifest points at the plugin entry", () => {
  assert.equal(manifest.entry, "main.js");
});

test("the manifest version and kagan floor match the web model", () => {
  assert.equal(manifest.version, "0.7.0");
  assert.equal(manifest.kagan, ">=0.27.0");
});

test("the word ceiling matches the manifest", async () => {
  const { MAX_WORDS } = await import("./text.js");
  const options = manifest.settings.maxWords.options;
  assert.equal(options[options.length - 1], String(MAX_WORDS));
});

test("every declared setting is read, and nothing else is", () => {
  for (const key of Object.keys(manifest.settings)) {
    assert.ok(source.includes(`s.${key}`), `setting ${key} is declared but never read`);
  }
  for (const [, key] of source.matchAll(/\bs\.([A-Za-z]\w*)/g)) {
    assert.ok(key in manifest.settings, `main.js reads undeclared setting ${key}`);
  }
});

test("the plugin asks only for the areas it uses", () => {
  assert.deepEqual(manifest.powers.areas, ["threads", "database"]);
});

test("the Settings action is a command, with no panels", () => {
  assert.equal("ui" in manifest, false);
  const action = manifest.commands.find((c) => c.id === "run-now");
  assert.ok(action, "run-now is declared");
  assert.equal(action.settings, true);
  assert.equal(action.when, "always");
  assert.equal(typeof action.description, "string");
});

test("every declared command is handled, and only those", () => {
  const declared = manifest.commands.map((c) => c.id);
  assert.deepEqual(declared, ["name-now", "name-all-now", "run-now"]);
  for (const id of declared) {
    assert.ok(source.includes(`job.command === "${id}"`), `main.js never handles ${id}`);
  }
  for (const [, id] of source.matchAll(/job\.command === "([a-z0-9-]+)"/g)) {
    assert.ok(declared.includes(id), `main.js handles undeclared command ${id}`);
  }
});
