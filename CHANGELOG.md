# Changelog

## 0.7.0 (2026-12-17)

### Changed

- Runs on kagan 0.27.0 or later and the web plugin model: the entry is an ES module job loop with no native view imports.
- The Settings **Run now** action is a declared command drawn by kagan; it replies at once, ignores repeat clicks during a pass, and reports how many threads it checked or named in a toast when the pass finishes.
- The manifest drops the native settings view and requires kagan 0.27.0.

## 0.6.0 (2026-12-02)

### Added

- A **Name this thread now** command in the thread menu. It names the shown thread from the evidence there is, without the five-word bar, and it works while automatic renaming is off.
- CI: the tests run on macOS, Windows and Linux; `kg plugin check` and the type check run against a pinned kagan release.
- A dependabot configuration for npm and GitHub Actions.
- The minimum kagan version is 0.5.0, the first release with a command in the thread menu.

### Changed

- The plugin wakes on an event or on the check interval. It no longer runs a 600 ms poll for the life of the app.
- A deep read takes 100 events and 60 changed paths, instead of 48 and 40.

### Removed

- The comparison note with another product, and every mention of it in comments, docs and test fixtures. `docs/design.md` replaces `PORT.md`.

## 0.5.0 (2026-11-13)

- Names a thread from the prompt, the changed files, the branch and the project.
- Keeps a title that the person set.
- Settings: automatic renaming, the check interval, and the word limit.

## 0.4.0 (2026-11-05)

- One name per thread, with the naming state in the plugin's own database.

## 0.2.1 (2026-11-02)

- First release.
