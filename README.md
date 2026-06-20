# Claude Code Workbench

A macOS-first Electron desktop workbench inspired by Codex workflows, backed by local Claude Code.

## Run

```bash
npm install
npm run dev
```

If Electron's runtime download cannot reach GitHub directly, use your local proxy:

```bash
ELECTRON_GET_USE_PROXY=true HTTPS_PROXY=http://127.0.0.1:7897 HTTP_PROXY=http://127.0.0.1:7897 npx electron --version
```

## What Works In V1

- Multi-project launcher with recent projects.
- Project-scoped persisted Claude sessions with transcript replay.
- SDK-first Claude bridge with CLI fallback.
- Packaged SDK runtime failures fall back to the local Claude CLI.
- Editable code/text/Markdown sidebar using Monaco.
- File tree actions for new file, new folder, rename, and delete, plus dirty tabs, recoverable save-conflict protection, Markdown preview, and safe external-open for non-editable files.
- Lightweight large-workspace file tree with dependency/cache/model folder pruning, bounded initial scan, and debounced watcher refreshes.
- On-demand bounded Git diff review for large workspaces, plus renderer code-cache clearing to avoid stale Monaco chunks after local app refreshes.
- File search plus quick-open palette for keyboard-driven navigation.
- Claude turn-level checkpoints with accept/reject review, plus Git status and unified diffs.
- Git review supports mark-reviewed, open-from-diff, and sequential reject/discard for non-checkpoint changes.
- Workbench shortcuts for quick open, save, terminal drawer, and settings.
- Project-scoped integrated terminal using the basic pipe shell fallback in v1, with clear/restart and expandable/collapsible drawer controls.
- Settings panel for Claude path, bridge mode, permission mode, diagnostics, and copyable diagnostic snapshots.
- Bounded app logs with redaction, tail preview, clear, and Finder reveal from Settings.
- Generated macOS app icon included in packaged builds.
- Sandboxed renderer with a narrow preload IPC API.

## Verification

```bash
npm run typecheck
npm test
npm run build
npm run test:ui
npm run package:mac
```

Detailed GUI screenshots are written to `outputs/gui-trace/latest/`, and the feature audit is in `outputs/FEATURE_CHECKLIST.md`.

Real-project performance smoke reports are written to `outputs/perf-smoke/latest/`.
Startup regression smoke reports are written to `outputs/startup-debug/latest/`.

Note: if `electron-builder` hangs in the macOS packaging phase, `npm run build` and `npm run test:ui` still verify the latest production app code. The current local `.app` bundle has also been refreshed by replacing its `app.asar` with the latest production `out/` build; backup archives live in `outputs/package-backups/`.

## Notes

- The app reads Claude Code auth/config from your existing local environment; it does not copy or display tokens.
- Claude session records and transcripts are persisted in the local app store for replay; known token/API-key patterns are redacted before storage/display, but normal conversation text is local state.
- Rich formats such as docx, pdf, and xlsx are externally openable but not rich-editable in v1.
- Checkpoints snapshot bounded allowlisted text/code files for agent turns; dotfiles, secret-looking filenames, rich/binary files, and very large files stay out of the checkpoint store.
- Logs are app-owned and redacted before writing, but prompts are intentionally not logged.
- Terminal uses a pipe fallback unless `node-pty` is added and available.
- Provider resume depends on Claude Code returning a session id.

## Development Requests

Side-chat feedback, subagent findings, and product requests are tracked in [docs/DEVELOPMENT_REQUESTS.md](docs/DEVELOPMENT_REQUESTS.md). Update that registry before starting implementation work, and only mark UI work verified after tests and GUI trace evidence are linked.
