import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const THREADS_STUB = `
export const state = {
  spawned: [],
  stopped: [],
  removed: [],
  waitStatus: "waiting",
  replyText: "{}",
};
export async function spawn(opts) {
  state.spawned.push(opts);
  return { id: "thr_worker_1" };
}
export async function wait() { return state.waitStatus; }
export async function events() {
  return [
    { seq: 1, type: "message", data: { role: "user", text: "prompt" } },
    { seq: 2, type: "message", data: { role: "assistant", text: state.replyText } },
  ];
}
export async function stop(id) { state.stopped.push(id); }
export async function remove(id) { state.removed.push(id); }
`;

const HOST_STUB = `
export const state = { logs: [] };
export function log(level, message) { state.logs.push({ level, message }); }
`;

const LOADER = `
const map = {
  "kagan/host": "./kagan-host.mjs",
  "kagan/threads": "./kagan-threads.mjs",
};
export async function resolve(specifier, context, nextResolve) {
  const target = map[specifier];
  if (target) return { url: new URL(target, import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
`;

/** @type {string} */
let sandbox;
/** @type {Record<string, any>} */
let model;
/** @type {Record<string, any>} */
let threads;

before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "auto-name-model-"));
  await writeFile(join(sandbox, "loader.mjs"), LOADER.trim());
  await writeFile(join(sandbox, "kagan-threads.mjs"), THREADS_STUB.trim());
  await writeFile(join(sandbox, "kagan-host.mjs"), HOST_STUB.trim());
  register(pathToFileURL(join(sandbox, "loader.mjs")).href);
  threads = await import(pathToFileURL(join(sandbox, "kagan-threads.mjs")).href);
  model = await import("./model.js");
});

after(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

function reset() {
  threads.state.spawned.length = 0;
  threads.state.stopped.length = 0;
  threads.state.removed.length = 0;
  threads.state.waitStatus = "waiting";
  threads.state.replyText = "{}";
}

test("builds a compact JSON prompt for a batch of threads", () => {
  const prompt = model.buildBatchPrompt(
    [
      {
        threadId: "thr_1",
        prompt: "review and refine auto name plugin using 5 qa agents",
        recent: ["feat auto name"],
        paths: ["auto-name/main.js"],
      },
    ],
    4,
  );
  assert.ok(prompt.includes("thr_1"));
  assert.ok(prompt.includes("auto-name/main.js"));
  assert.ok(prompt.includes("2 to 4 words"));
});

test("parses plain, fenced, and prose-wrapped JSON and filters placeholders", () => {
  const fenced = model.parseModelTitles(
    'Here are the titles:\n```json\n{"thr_1": "Auto-Name Plugin QA!", "thr_2": "Claude Code", "thr_3": null, "thr_4": "one two three four five"}\n```',
    3,
  );
  assert.equal(fenced.get("thr_1"), "auto-name plugin qa");
  assert.equal(fenced.has("thr_2"), false, "placeholder titles are rejected");
  assert.equal(fenced.has("thr_3"), false);
  assert.equal(fenced.get("thr_4"), "one two three");
  assert.equal(model.parseModelTitles("not json at all", 4).size, 0);
});

test("spawns a hidden ACP worker with provider and model and always cleans up", async () => {
  reset();
  threads.state.replyText = JSON.stringify({ thr_1: "auto name plugin qa" });

  const result = await model.proposeTitlesWithModel(
    [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
    { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", maxWords: 4 },
  );

  assert.equal(result.get("thr_1"), "auto name plugin qa");
  assert.equal(threads.state.spawned.length, 1);
  assert.equal(threads.state.spawned[0].program, "opencode");
  assert.equal(threads.state.spawned[0].link, "acp");
  assert.equal(threads.state.spawned[0].visibility, "hidden");
  assert.deepEqual(threads.state.spawned[0].options, { model: "opencode-go/deepseek-v4.1-flash" });
  assert.deepEqual(threads.state.stopped, ["thr_worker_1"]);
  assert.deepEqual(threads.state.removed, ["thr_worker_1"]);
});

test("cleans up the hidden worker even when waiting times out", async () => {
  reset();
  threads.state.waitStatus = "timeout";

  await assert.rejects(
    model.proposeTitlesWithModel(
      [{ threadId: "thr_1", prompt: "review auto name plugin", recent: [], paths: [] }],
      { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", maxWords: 4 },
    ),
    /timeout/,
  );
  assert.deepEqual(threads.state.stopped, ["thr_worker_1"]);
  assert.deepEqual(threads.state.removed, ["thr_worker_1"]);
});
