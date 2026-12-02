# Auto Name

Keeps [kagan](https://kagan.sh) sidebar thread titles short and easy to recall.
It scores candidate word sets from the prompt, changed paths, recent events,
branch, and project — deterministically, with no model call — and names a
thread once, as soon as the evidence is good enough.

Kagan keeps a title after the first rename, so this is a single shot per
thread: a thread that already has a name (yours, or one this plugin wrote) is
left alone.

## Install

```sh
kg plugin install git:https://github.com/kagan-sh/auto-name@main
```

Or from a local checkout:

```sh
kg plugin check .
kg plugin install .
```

Approve **threads** and **database** in the window.

## Use

The plugin draws nothing. Settings → Auto Name is the only control:

- **Rename threads automatically**
- **Wait at least this many seconds between checks**
- **Max words in a thread name**

While renaming is on, a thread still named after its program is renamed once,
from the prompt and the files it changed. A title set in the window stays. A
prompt of fewer than five words is not enough evidence, so that thread keeps
its title until a longer prompt or a changed file arrives.

## Develop

```sh
kg plugin check .
kg plugin reload dev.kagan.auto-name
node --test   # needs Node 22.5+ for node:sqlite in the tests
npx -p typescript@5 tsc -p jsconfig.json   # needs the generated kagan.d.ts and gpui-kit.d.ts
```

`docs/design.md` says how a title is chosen, what the host keeps, and which powers the plugin asks for.
