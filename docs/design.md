# How Auto Name decides a title

A thread starts with its program's name, such as `claude` or `codex`. Auto Name
replaces that line once with a few words that recall the work. There is no model
call, no network and no cost: a fixed scorer reads the words a thread already
holds and picks the phrase that best fits the sidebar.

## The evidence

| Evidence | Where it comes from |
| --- | --- |
| The person's prompts | `message` events with the `user` role |
| An answered question | the person's answer (`text`, `option`, `fields`) and non-declined `answered` titles |
| Changed files | uncommitted changes and the branch, plus `file.changed` / `file.predicted` paths |
| The branch and folder | the thread's environment (skipping trunk branches and generated/placeholder folders) |
| The project | the project's name (skipping personal projects) |

Fenced code blocks, stack traces, URLs, CLI flags, tool output, host notices,
ids and program names are dropped before scoring, so a title never reads
`thr_1a2b` or `bash`.

## The bar for a name

Automatic naming needs one of:

- a prompt of five words or more (with at least two informative words), ignoring commands;
- a work slash command (excluding session utility commands like `/clear` or `/compact`);
- a changed file whose name suggests something (ignoring lockfiles, dotfiles and build directories).

A short prompt, such as `continue`, leaves the title alone until a later turn
brings more. A person who does not want to wait can run **Name this thread now**
from the thread's menu, which names the thread from whatever evidence exists,
even with automatic renaming switched off.

## The name

A title is one to `maxWords` words (2–4, default 4), up to 36 characters, in
lowercase. Two or three words score best; one word wins only when it is
specific. A candidate is scored on how often its words appear in the prompt and
in recent events, whether they match a changed file, and whether the words are
joined in the original text. Long phrases are cut at a word boundary (only a
single oversized word is clipped), and vague words (`fix`, `update`, `page`) are
penalised so an all-vague phrase never wins.

The same evidence always gives the same title, and a tie is broken by length and
then alphabetically by code unit, so a name does not flicker between two
candidates across locales.

Names use ASCII Latin words (with diacritics folded). The scorer has no language
model, so prompts written exclusively in non-Latin scripts yield no title unless
paths, commands or Latin terms provide evidence, and there is no sentence case.

## One name per thread

`threads.rename` stores the title and then keeps it: a second call fails with
"the title is kept; rename it in the window". The plugin therefore names a
thread once and records the result in its own `names` table, so the thread is
never scored again. A title the person set is kept by the host as well, so the
plugin leaves it alone.

This is also why some things cannot follow the title:

- **The branch name.** kagan creates the worktree branch when the thread starts,
  before any evidence exists.
- **The thread's first title.** Before a name exists, the row shows the program,
  and the plugin cannot set a placeholder without locking the title.
- **Renaming in the sidebar.** The thread list belongs to kagan. The plugin can
  name a thread and nothing else.

## What it stores

Two tables in the plugin's own SQLite file:

- `names`: one row per thread, with the title the plugin wrote, why, when, and
  whether the thread is settled.
- `meta`: when the last full sweep ran.

The rows survive an upgrade; the migrations in `store.js` are applied once each
and never edited. Nothing leaves the computer.

## Powers

Only `threads` and `database`, the least a naming plugin needs: it reads a
thread, its events and its environment through `threads`, and keeps the result
in `database`. It runs no program, fetches nothing and reads no folder.

## Platforms

The plugin makes no operating-system call: paths are split on `/` and `\`, and
everything else is text and the host's API. It behaves the same on macOS,
Windows and Linux, and its tests run on all three in CI.

## Working on the plugin

You need Node 24 or newer, and `kg` on your `PATH`.

```sh
npm ci
npm test                    # the plugin's own tests
kg plugin check .           # manifest and script check
npm run types               # writes the .d.ts files, then runs tsc
```

Inside a kagan thread, `KG_SOCKET` names the running app, and `kg` waits about
40 seconds for it. Unset it first: `env -u KG_SOCKET kg plugin check .`.

`kg plugin reload dev.kagan.auto-name` loads a change into a running kagan.

The demo GIF and the social preview come from the two HTML files in
`docs/assets`. Render `demo.html` at frame `#0` to `#63` in a headless browser at
900×540, then assemble the frames with ffmpeg at 10 fps. No screen capture is
involved: the frames use fixture data and the plugin's own scorer.
