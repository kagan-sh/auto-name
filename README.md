<h3 align="center">
  <img src="docs/assets/logo.svg" width="80" alt="Auto Name" /><br />
  Auto Name
</h3>

<p align="center">Thread titles for kagan, from the prompt and the files a thread changed.</p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Guide</a> · <a href="https://kagan.sh">kagan.sh</a>
</p>

<p align="center">
  <img src="docs/assets/demo.gif" alt="Auto Name in kagan" width="900" />
</p>

---

Auto Name is a [kagan](https://kagan.sh) plugin. It replaces the program name in the sidebar with a short title. It reads the prompt, the changed files, the branch and the project. It uses no model and no network. The demo is a fixture scene, not a screen capture.

## Install

```sh
kg plugin install git:https://github.com/kagan-sh/auto-name@main
```

Approve **threads** and **database** when kagan asks. Needs kagan 0.27.0 or later.

## Usage

| Control | Action |
| --- | --- |
| Rename threads automatically | Names each thread one time. On by default. |
| How to generate thread names | `deterministic` (local scorer, zero model calls) or `model` (batched via chosen ACP provider/model). |
| Provider program for model mode | ACP program to run (e.g. `opencode`, `claude`, `codex`, `agy`). |
| Model id for model mode | Optional model id passed to the provider (e.g. `opencode-go/deepseek-v4.1-flash`). |
| Hours between scheduled model rename runs | Schedule interval in `model` mode: 1 to 24 hours. |
| Wait at least this many seconds between checks | Check interval in `deterministic` mode: 15 to 120 seconds. |
| Max words in a thread name | Sets the limit: 2, 3 or 4 words. |
| Name this thread now | Names the shown thread from its menu. |
| Name unnamed threads now | Runs one naming pass across all unnamed placeholder threads now. |
| Run now | Settings action: runs one naming pass now and shows the result in a toast. |

Automatic naming needs one of these: a prompt of five words (with informative terms), a work slash command, or a meaningful changed file. A shorter prompt keeps the current title. **Name this thread now** skips this bar. It also works while automatic renaming is off.

Kagan keeps a title after the first name. The plugin names a thread one time. A title that you set stays.

## For agents

Auto Name adds no tools and no skills. An agent does not need to call it. The plugin names a thread while the agent works, and it does not change that work.

## Platforms

| Platform | Result |
| --- | --- |
| macOS | Works |
| Windows | Works |
| Linux | Works |

The plugin runs no program and makes no system call. CI runs its tests on all three platforms.

## Docs

- [How a title is chosen](docs/design.md)
- [Changelog](CHANGELOG.md)
- [Security](SECURITY.md)

## License

MIT
