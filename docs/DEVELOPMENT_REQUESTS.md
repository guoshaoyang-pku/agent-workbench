# Development Requests and Side-Chat Registry

Last updated: 2026-06-20

This is the shared product-development ledger for Claude Code Workbench. Side-chat
feedback, subagent findings, hands-on UX notes, and user requests should be
registered here before implementation work starts.

The document is intentionally editable. Agents and side-chat collaborators may
update request status, notes, owner, links, and acceptance criteria as work
progresses. Do not delete historical entries; mark them `superseded`,
`deferred`, or `rejected` and link the replacement when needed.

## Operating Rules

1. Add every new product request to the registry table with a stable ID.
2. Keep one request per row. Merge duplicates by adding notes to the original row.
3. Status values are `proposed`, `accepted`, `in_progress`, `implemented`,
   `verified`, `deferred`, `rejected`, or `superseded`.
4. A request can be `implemented` only after code and tests exist.
5. A request can be `verified` only after the relevant manual or automated checks
   pass, with screenshot or trace links for UI work.
6. Preserve user intent exactly when it matters. If implementation details differ,
   write the tradeoff in the notes instead of silently changing the request.
7. Product-owner preferences from the user are the source of truth when they
   conflict with generic implementation convenience.

## Intake Workflow

1. Side chat or subagent receives a request.
2. Append a new row or update an existing row in the registry.
3. Add acceptance criteria that make the request testable.
4. During implementation, update status and owner.
5. After tests and GUI traces pass, link evidence and mark the row `verified`.

## Current Product Decisions

- The app should be Codex-like in workflow, not a pixel clone.
- The file sidebar must stay editable for code, text, and Markdown.
- Rich formats such as docx, pdf, and xlsx remain preview or external-open in v1.
- Claude Code must keep using the user's local Claude configuration, including
  proxy/auth setup, without copying or exposing tokens.
- Terminal behavior should move toward a native terminal-first workflow: the app
  can provide switching, session state, pause, resume, and review affordances, but
  the core Claude Code interaction should feel close to working in Terminal.

## Registry

| ID | Date | Source | Area | Priority | Status | Owner | Request | Acceptance criteria | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| REQ-001 | 2026-06-20 | User side chat | Threads / sessions | High | implemented | Bernoulli | Threads need rename support. | A session/thread can be renamed from the UI; the name persists across reloads and project switches; transcript/history remains attached to the same session id; empty or whitespace-only names are rejected; unit and UI coverage verify rename persistence. | Implemented by async worker `019ee351-d00c-7fc0-8ac8-bb133d900262`: added rename IPC/preload/main/store/bridge support plus Threads-pane modal. Evidence: `npm run typecheck`, `npm test -- tests/project-store.test.ts tests/claude-bridge.test.ts`, and `npm run build` pass; GUI trace reached REQ-001 checks at `outputs/gui-trace/latest/03-thread-renamed.png` with persisted title in `outputs/gui-trace/latest/store.json`. Not marked `verified` because the full Playwright suite later fails in existing checkpoint/Git review cleanup after the rename assertions. |
| REQ-002 | 2026-06-20 | User side chat | Claude Code terminal workflow | High | implemented | Euclid | Prefer a macOS Terminal-style Claude Code interface. The sidebar should switch between terminal/Claude Code sessions. Pause should kill Claude; Continue should resume the same Claude session. | The UI exposes project-scoped terminal/session switching; Pause interrupts the active Claude run by killing the CLI process or canceling SDK execution, escalating to a hard kill if needed; Continue relaunches/resumes via the stored provider session id (`--resume` for CLI or `resume` for SDK); cwd, project, transcript, and checkpoint state remain tied to the original session; GUI traces cover pause and resume. | Existing `ClaudeBridge.cancel` already terminates active CLI children with SIGTERM and then SIGKILL, and CLI sends use `--resume` when `providerSessionId` exists. Assigned to async worker `019ee352-0598-7213-a2ed-63fae68198fc`. Implemented dedicated `pause`/`continueSession` IPC/preload/main/bridge paths, `paused` session state, sidebar terminal/Claude session switching, and Pause/Continue composer controls. Evidence: `npm run typecheck`, `npm test -- --run tests/claude-bridge.test.ts tests/project-store.test.ts` (script runs all unit tests), and `npm run build` pass. GUI trace reached REQ-002 checks at `outputs/gui-trace/latest/04-session-switch-terminal.png`, `outputs/gui-trace/latest/05-session-switch-claude.png`, `outputs/gui-trace/latest/06-claude-paused.png`, and `outputs/gui-trace/latest/07-claude-continued.png`; `outputs/gui-trace/latest/mock-claude.log` records SIGTERM and `--resume mock-provider-session`. Not marked `verified` because the full Playwright suite later fails in checkpoint/Git review cleanup unrelated to pause/resume. |
| REQ-003 | 2026-06-20 | User side chat | Performance / Git review | High | implemented | Codex | Disable automatic Git diff calculation on app/project startup to reduce resource use. | Opening the app or switching projects should not call full `git diff`; project refresh should load lightweight Git status only; the Diff drawer should load or refresh full diffs only after the user opens it or clicks the Git refresh control; typecheck and UI checks should pass. | Implemented in `src/renderer/src/App.tsx` by making Git diffs stale/on-demand and adding a `Load Git` / `Refresh Git` control. Pending verification. |

## Implementation Notes For Future Agents

- Treat this file as a collaborative backlog, not as proof that a feature exists.
- Prefer small patches that update both implementation and this registry.
- For UI requests, add or update Playwright screenshots under `outputs/gui-trace/`.
- For safety-sensitive behavior such as kill/resume, write tests around process
  lifecycle and persisted session identifiers before marking the request
  `implemented`.
