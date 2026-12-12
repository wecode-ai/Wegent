# Wework contributor guide

Follow `../AGENTS.md` first. For visual, layout, accessibility, and responsive rules, consult `DESIGN.md` (read only the relevant section).

## Product model & runtime

- Keep task ownership, project-space storage (local vs cloud), code-workspace location, executor location, and session lifecycle distinct; never conflate or silently fall back across them.
- Local tasks and workbench flows must work offline and stay isolated from the developer's normal Codex home.
- Keep local and cloud project-space conversation semantics identical: ordinary comments keep one executor session per top-level thread; project stand-ins keep one conversation per `(user, role, project store, project, issue)`, waking on assignments/mentions and posting public root-agent replies as separate comments.

## Startup availability and fault isolation

Opening Wework is a primary availability requirement. Application-managed failures
must leave an operable window available, including after a restart. Data corruption,
the risk of irreversible data loss, missing or unreadable credentials, failed
authentication, incompatible versions, damaged release history, and failed updates
or migrations do not justify refusing to open the entire application.

- Separate opening the interface from enabling a capability or modifying data.
  Keep unaffected workbench features usable. If the core runtime cannot load,
  open an independent recovery interface that does not require that runtime,
  its database, credentials, or a cloud connection.
- Keep data integrity and permission protections at the operation they guard.
  Refuse unsafe writes, migrations, restores, credential access, or unauthorized
  requests; isolate the affected data or capability while the application stays
  open. Never weaken permission invariants or security assertions to satisfy
  startup availability.
- Missing credentials disable only the capabilities that require them and must
  leave a sign-in or repair entry accessible. Never clear credentials, reset user
  state, overwrite damaged data, or restore a snapshot automatically just to make
  startup succeed.
- Remove unnecessary startup checks and dependencies. Optional services,
  maintenance, diagnostics, preference persistence, update bookkeeping, and one
  page's initial requests must not gate opening the workbench. Handle failures in
  their owning feature with an actionable retry or repair entry.
- For every retained rejection, identify the exact operation being refused and
  substantiate its concrete data or permission consequence from code or evidence.
  A version mismatch or hypothetical risk alone is not grounds for an application
  exit, an endless splash, or a restart loop.
- Do not hide defects by swallowing errors or reporting failed components as
  ready. Preserve truthful feature status and useful diagnostics. Reuse the
  existing recovery mechanisms, fix the primary flow, and remove obsolete paths.
- Cover failure isolation as well as successful startup: the window remains
  usable, unaffected features remain available, unsafe operations stay blocked,
  original data and credentials remain intact, and retry and subsequent launch
  can recover after the cause is repaired. Follow the repository's test execution
  policy; a visible recovery window is not proof that the normal runtime is ready.

## UI, composer & effect boundaries

- Product code in `wework/` and shared packages bans React `useEffect` outside `EFFECT_CORE_FILES` in `scripts/check-effect-boundary.mjs`; use `@wegent/collaboration/dom-events`, event handlers, or `useSyncExternalStore`. Never alias `useEffect` or substitute `useLayoutEffect`.
- Keep task model selectors mounted across loading, errors, empty catalogs, and deleted models (block sending if unready, never hide recovery).
- In project-board hover popups, keep self-contained actions (send, retry, runtime input, diff load/revert) inline and navigate to the bound Runtime task for workbench actions; never render an enabled control without a handler.
- Preserve ProseMirror text-navigation semantics (no document-level `baseKeymap`; scope mention caret workarounds to unmodified arrows) and keep empty WKWebView contenteditable nodes native for programmatic focus.
- Translate application errors at the user-facing boundary using stable error codes/status and localized, operation-specific next-step copy for unknown failures; keep diagnostics in diagnostic views and logs.
- When changing user-facing entries, update `docs/{zh,en}/wework/interface-navigation.md` and the owning `<!-- ui-source: ... -->` topic together.

## Message submission

- Never block local admission: Send must synchronously validate, enqueue/record, render immediately, and clear only the submitted draft revision (preserving newer drafts and other scopes).
- Keep optional reads (issue/project details, history, analytics) out of the send path; pass only message, explicit attachments, and minimal stable IDs so models read current state via authorized tools. Local admission or transport acceptance is not execution completion.

## Upgrade, rollback & desktop verification

- Prepare releases in isolated slots, switch host + bundled components atomically under launcher supervision (requiring runtime + renderer health), and snapshot migration data only after writers stop. Incompatible rollback requires explicit confirmation and never restores user repos, cloud records, or personal credentials.
- Preserve active Goal recovery journals on executor/app-server stop; never finalize an active Goal from an earlier turn's outcome.
- Changes to desktop updating, rollback, upgrade data migration, packaging, or release gates require focused real packaged-Electron upgrade and rollback E2E verification (starting the actual delivered source package, running the real UI update and restart into the actual target package, verifying persisted data/continuation, and exercising rollback; never replace with unit tests, skips, weakened assertions, or retries).
- Upgrade maintenance contract: maintain the scenario list, phase budgets, acceptance version, and version-independent release-edge matrix under `wework/e2e/desktop/` (and `wework/scripts/plan-desktop-release.mjs`). Enforce interval compatibility `[A, D)` with explicit revocation overrides, bind `fromSourceSha`/`toSourceSha` and verified edge records strictly to real CI upgrade/rollback evidence of the delivered package hashes, and apply the macOS x64 architecture-equivalence exception (matching source revision, retaining x64 hashes) while verifying Windows x64 independently.
- For desktop verification (when requested, or on update/rollback/migration/packaging changes), use isolated `pnpm --filter wework ai:verify` (`start`, `snapshot`, `wait-for`, `stop`), never a personal window; inspect `test-results/ai-verify/` on failure. Track unresolved visual/design QA blockers in `wework/design-qa.md`.
