# Wegent contributor guide

## Local demo branch operations (local/task-timing-v3 only)

This worktree is the dedicated local demo environment for task timing work. Keep
the following operational context in this worktree and do not copy it to the PR
branch.

- Processes started directly in an agent-owned terminal session are terminated
  when that terminal session is reclaimed. Start the demo services as user
  systemd transient units instead: `wgent-demo-backend`, `wgent-demo-frontend`,
  and `wgent-demo-chat-shell`.
- Do not start the persistent system unit `wegent-frontend.service` for this demo.
  It runs `next dev`; on 2026-11-27 its first task-page compile took 102 seconds
  and it grew to 7.0G memory, causing the UI to appear stuck. Always recreate the
  transient `wgent-demo-frontend` unit with the explicit Node 26 PATH and `next
  start` after a production build.
- Check status with `systemctl --user status wgent-demo-backend
  wgent-demo-frontend wgent-demo-chat-shell`; stop them with `systemctl --user
  stop wgent-demo-backend wgent-demo-frontend wgent-demo-chat-shell`.
- These transient units intentionally have no automatic restart. A Linux reboot
  or user session restart removes them; restart them manually only when the
  user asks for the demo environment again.
- `next dev` repeatedly grew to multi-gigabyte RSS and triggered systemd-oomd.
  For the stable demo, build once with `pnpm build` (allocate up to 6-7G), then
  run `pnpm exec next start -H 0.0.0.0 -p 3000` with `MemoryHigh=1G`,
  `MemoryMax=2G`, and `MemorySwapMax=512M`. Do not use `next dev` for this
  long-running demo environment. If the frontend disappears, check
  `journalctl --user -u wgent-demo-frontend` for `systemd-oomd` before assuming
  an application crash.
- If all demo ports disappear without kernel/OOM errors, first check whether
  the user systemd units are still active before treating it as an application
  crash. Historical evidence on 2026-11-26: process disappearance was caused by
  agent terminal-session reclamation, while MySQL and Redis stayed healthy.
- The demo uses the prebuilt Rust gateway at
  `/home/ubuntu/.cache/wegent/cargo-target/repositories/3e0c1925cbf90e2a0562f933/debug/wegent-backend-rs`.
  After changing Rust code, rebuild with Rust 1.94.0 and restart the backend
  unit. System Cargo 1.77 cannot parse the workspace's Rust 2024 edition.
- Disk space is limited. During natural work pauses, delete only clearly
  disposable build intermediates (for example `backend-rs/target`,
  `frontend/.next/cache`, and Cargo `debug/incremental`). Keep the two
  running-binary copies named above; deleting their containing `debug` or
  `deps` tree would break the active backend. On 2026-11-27 this cleanup
  released about 50G and restored the filesystem from 96% to about 70% used.
- The minimal demo intentionally runs only backend, Chat Shell, and frontend.
  It does not include executor-manager on port 8001 or Docker/E2B sandboxes.
  Therefore sandbox tools such as `exec` and `list_files` can be invoked but
  fail with "All connection attempts failed". This is expected in this
  environment, not an OOM or timing-feature regression.
- When independent verification work is available, delegate it to a subagent so
  the root agent preserves context. On 2026-11-27 this was used successfully for
  the timing-panel production frontend build: the subagent ran `pnpm run build`
  in `frontend/`, confirmed success and warnings, and left the worktree clean.

## Task timing progress

Validated end to end by tasks 21 and 23:

- Multi-turn `waiting_user` intervals are inferred between assistant completion
  and the next user message; opening the report never extends the session.
- Each model invocation produces an `agent` child span with the real model ID,
  provider, attempt, `firstTokenAt`, and `timeToFirstTokenMs`.
- UI hover and the Markdown report display first-token and output-phase timing.
- Task 23 used `deepseek-v4-pro`; first token was 210ms and 132ms across the
  two turns, proving the source and display chain.

Commits:

- Local demo branch: `269d8de5e feat(timing): capture model call phases`
- PR branch: `5dac769f6 feat(timing): capture model call phases`
- PR remote `fork/feature/task-timing-overview` is confirmed at `5dac769f6`.

In progress (2026-11-27): tool-call spans.

- Implemented in the working tree, not committed yet: Responses tool lifecycle
  events carry `startedAt`/`completedAt`; the Rust parser preserves them;
  `tool_start` creates an open `tool` child span under the Agent span and
  `tool_result` closes it. Argument-stream previews do not create tool spans.
- The ordinary Rust `/chat` SSE consumer also persists nonterminal events'
  timing spans before forwarding/persisting stream state; package/pipeline mode
  still uses the callback path. The function-call parser branch preserves
  `startedAt` like MCP and shell calls.
- Focused validation passed: chat_shell tool events (7), shared emitter factory
  (43), backend-rs `internal_callback::timing_spans::tests` (20),
  `internal_callback::tests::tool_lifecycle_events_preserve_execution_boundaries`,
  and `responses::create::sse_sync::consumer_tests::a_forwarded_dispatch_publishes_the_chat_frames`.
- The Rust gateway binary was rebuilt at 2026-11-27 00:40 and all three demo
  services are healthy at 00:44. Start the backend with an absolute
  `WEGENT_RS_BINARY_PATH` pointing to the prebuilt binary; otherwise the
  launcher tries a release build. Chat Shell needs the internal service token
  in both `CHAT_SHELL_REMOTE_STORAGE_TOKEN` and
  `CHAT_SHELL_INTERNAL_SERVICE_TOKEN`. Run a new task that definitely invokes
  a tool and inspect its timing report/DB spans before committing or syncing to
  PR #4825.

Task 23 evidence:

- `task_timing_spans` contains two parent Agent spans and two `Model call`
  child spans, but no tool spans.
- Persisted assistant results contain only text blocks; the test did not show
  a persisted tool block.
- The Rust side already implements `block_event_spans` for tool and subagent
  blocks, so first verify whether tool blocks/events are produced and persisted.

Task 45 evidence (2026-11-27 05:19):

- Socket.IO `chat:send` executed `load_skill` through the real Rust `/chat`
  SSE consumer, Chat Shell, and MySQL.
- `GET /api/tasks/45/timing` returned one completed `tool` span labeled
  `load_skill` (13ms), nested under the Agent span, alongside two model-call
  spans. This is the first end-to-end proof of tool timing coverage.

Task 47 evidence and lazy-skill duplication fix (2026-11-27 11:30):

- Task 47 proved tool spans end to end, but exposed a real duplicate: the
  outer lazy-skill proxy and inner concrete `list_files` each emitted
  `TOOL_START` under different IDs. The inner event had no model-visible call
  ID and fell back to a generated UUID.
- Fix in local commit `72ae44c3a fix(timing): deduplicate lazy skill tool
  spans` and PR commit `07566ddaf` (pushed to
  `fork/feature/task-timing-overview`): `LazySkillProviderTool` forwards the
  outer tool-call ID in Runnable metadata, and `graph_builder` prefers that ID
  for `on_tool_start` events. Focused chat_shell tests passed (50/50).
- The demo services are healthy under the three transient systemd units. The
  fix is loaded by Chat Shell uvicorn reload, but a fresh end-to-end
  `list_files` task has not yet been run after the fix. Next validation should
  confirm exactly one `list_files` span with the model-visible call ID.

Task 53 / timeline analysis view status (2026-11-27 18:20):

- The linked timeline/table interaction was intentionally reverted after user
  testing because scrolling between sections caused page jumping. Subtask ID
  remains a table column, while `#` is a stable report-order number. Keep the
  timeline hover pulse, but do not restore click-to-scroll linking without a
  new agreed design.
- Sample coverage colors were adjusted: covered time uses light primary
  (`timelineCoverageBackground()`), while unsampled gaps use neutral gray in
  both light and dark themes. Keep the legend and timeline gap colors aligned.
- The “折叠等待用户” toggle is intended as a non-linear analysis view. The user
  rejected the first implementation because waiting markers moved to the start
  and non-waiting blocks did not expand correctly. Root causes are known:
  waiting spans were not assigned compressed offsets (fallback zero), and
  nested spans were counted/positioned incorrectly.
- Correct algorithm to implement: remove waiting-user time from the real
  timeline while preserving event order. Compute a piecewise time mapping from
  real timestamp to compressed time by unioning non-waiting spans and gap
  segments, then map each span start/end. Waiting markers keep their original
  relative position as fixed 6px blocks, and non-waiting blocks stretch into
  the freed space. Top-level “时间构成” must remain real-time attribution.
- Current uncommitted work is in `TaskTimingPanel.tsx` and
  `timeline-utils.ts`. A partial `buildCompressedTimelineOffsets` exists but is
  not correct yet; do not trust or commit it as-is. The toggle style was being
  changed from ghost/link-like text to a compact bordered Button consistent
  with the panel actions.
- Local commit `1ab164bc7` contains the previous broken analysis-view attempt
  under the misleading message `revert(timing): remove linked span selection`.
  Before syncing PR, squash/reword this to an accurate message such as
  `feat(timing): improve timeline analysis view`.
- Server is now 16 cores / 32G RAM / 400G disk. Frontend builds usually do
  not require stopping services. Still avoid parallel Rust builds, and keep
  the stable demo on `next start`, not `next dev`.

Wegent is an AI-native operating system for defining, organizing, and running agent teams. Keep the system simpler after every change: reuse existing abstractions, remove obsolete paths, and fix the primary flow rather than hiding defects behind fallbacks.

## Repository map

<!-- prettier-ignore -->
| Area | Technology | Responsibility |
| --- | --- | --- |
| `backend/` | FastAPI, SQLAlchemy, MySQL | Remaining Python-owned APIs and business logic |
| `backend-rs/` | Rust, Tokio, Breeze | Primary Backend API implementation and hybrid gateway |
| `frontend/` | Next.js, React, TypeScript | Main web product |
| `wework/` | Electron, Vite, React, TypeScript | Desktop workbench and local coding experience |
| `executor/`, `executor_manager/` | Python, Docker | Agent execution and orchestration |
| `chat_shell/` | FastAPI, LangGraph | Lightweight chat runtime |
| `knowledge_runtime/`, `knowledge_doc_converter/` | FastAPI, Celery | RAG and document conversion |
| `shared/` | Python | Shared utilities, models, cryptography and telemetry |

Use `docs/en/` and `docs/zh/` for detailed architecture and guides. Keep this file limited to durable contributor rules. New documentation needs frontmatter with `sidebar_position`; write Chinese first, then English.

## Scoped instructions

- Before modifying `wework/**`, read and follow [`wework/AGENTS.md`](wework/AGENTS.md). It contains the desktop UI, local runtime, i18n, and Electron verification rules.
- Before modifying `frontend/**`, read and follow [`frontend/AGENTS.md`](frontend/AGENTS.md). It contains web-frontend state, responsive UI, and i18n rules.
- Before modifying `backend-rs/**`, read and follow [`backend-rs/AGENTS.md`](backend-rs/AGENTS.md). It defines API ownership during the Rust migration and Rust-specific verification.
- Add module-specific instructions beside a module only when they cannot be expressed as a repository-wide rule.

## Backend migration ownership

`backend-rs/` is the default implementation for new Backend APIs. Add new API
handlers in Rust, register them with `Application`, and select them in the active
route table; do not add a duplicate Python implementation as a fallback.

Existing APIs that have not migrated remain owned by `backend/`. Do not infer
ownership from a shared utility, a Rust foundation module, or the existence of
a similarly named Python route. An existing API is Rust-owned only when both of
these are true:

1. `backend-rs` registers a Rust handler for it.
2. An active `WEGENT_RS_ROUTES_FILE` rule selects its method and path for Rust
   (the repository default is `backend-rs/config/routes.toml`).

The checked-in default route table is the inventory of active Rust-owned APIs,
including migrated and newly added routes; every other request is forwarded to
Python. Use the following ownership rules for every API change:

| Change                                                    | Where to implement it                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| New Backend API                                           | `backend-rs/`; add the handler, active route entry, and focused tests together. |
| Existing API not selected for Rust                        | `backend/`                                                                      |
| Existing API already selected for and implemented by Rust | `backend-rs/`                                                                   |

### Finding Rust-owned APIs

`backend-rs/config/routes.toml` is the checked-in inventory of public APIs
selected for Rust. Before changing an existing API, inspect each `[[routes]]`
entry for the matching method and path, then confirm its Rust handler is
registered by `Application`. If the task specifies `WEGENT_RS_ROUTES_FILE`, use
that file instead. Do not maintain a separate hand-written API inventory: the
route configuration must remain the single source of truth. Creating or
migrating a Rust API must update the handler, its route entry, and focused
compatibility tests together.

Do not duplicate a behavior change in both implementations merely because the
hybrid gateway has a Python fallback. For a new API, its Rust handler, route
entry, and focused tests are part of the feature change. Moving an existing
Python-owned API to Rust or adding/upgrading Rust dependencies remains migration
work and needs explicit task scope. If the handler registration and route
selection do not agree, stop and ask for direction rather than choosing an owner
by guesswork.

## Domain model

```
Ghost (prompt, MCP servers, skills)
  -> Bot (Ghost + Shell + optional Model)
  -> Team (Bots + collaboration mode)
  -> Task (Team + Workspace)
```

Code uses CRD terms. In Chinese UI, `Team` is “智能体” and `Bot` is “机器人”; English UI calls them Agent and Bot.

- A Kind resource is identified by `namespace`, `name`, and `user_id`; always query all three.
- `Task` and `Workspace` use `TaskResource` in `tasks`; other CRDs use `Kind` in `kinds`.
- Shell types: `Codex`, `ClaudeCode`, `Agno`, `Dify`, and `Chat`.

## Engineering rules

- Respect diverse user workflows. Do not add restrictions based on implementation convenience, an assumed happy path, or guesses about how users should work. Every restriction must be justified by an explicit user requirement or a concrete security boundary; remove unjustified restrictions instead of making users follow a prescribed sequence.

- Collaboration permission changes must follow [the permission contract](docs/en/wegent/developer-guide/collaboration-permissions.md) and preserve its CP invariants. Update the architecture transaction and contract tests together; changing an invariant requires explicit user authorization. Never weaken, skip, or delete security assertions to make an incompatible implementation pass.

- Diagnose problems from logs, actual code, and other concrete evidence first. When evidence is insufficient, add focused diagnostic logging before changing behavior; do not guess.
- If repeated attempts fail to fix the same problem, promptly stop adding patches. Complete root-cause investigation and analysis, obtain concrete evidence of the cause, and only then resume fixing it.
- Wework must remain openable when application-managed startup checks fail, including data corruption, missing credentials, and failed updates or migrations. Isolate the affected operation or capability; never use data or credential protection as a reason to prevent opening the entire application. Follow the [startup availability contract](wework/AGENTS.md#startup-availability-and-fault-isolation).
- Comments are English. Use clear names, type hints for Python, and keep functions focused (prefer under 50 lines).
- Before adding code, search for and reuse existing components, services, utilities, and patterns. Extract shared logic instead of duplicating it.
- Avoid repeated JSON serialization and deserialization, especially in hot paths. Reuse parsed data and convert to or from JSON only where required.
- Every algorithm must have time complexity of `O(log n)` or better per operation.
- Budget MySQL statements and rows examined per user operation. Reuse fetched rows, batch related keys, and verify query counts at different input sizes. An indexed lookup inside a per-item loop still incurs one database round trip per item.
- Favor cohesive modules, explicit interfaces, and standard practices. Split files over 1000 lines.
- Delete dead code. Do not add compatibility shims or fallback paths without agreement; correct the primary path.
- Fix defects discovered while working when they are in scope or block correctness.

### Python

- Use `uv run` for every Python command.
- Follow PEP 8, Black (88 columns), isort, and type hints.
- Mock external services in unit tests; use Arrange, Act, Assert.

### TypeScript and React

- Use strict TypeScript, function components, `const`, single quotes, and no semicolons.
- Check existing UI in `src/components/ui/`, `src/components/common/`, and feature components before creating new components.
- Preserve existing `data-testid` values; if one changes, update its E2E coverage in the same change. All new interactive elements need descriptive `data-testid` values.
- Run a package-owned binary through that package, for example `pnpm --filter wework exec prettier`; do not use root-level `pnpm exec` for tools declared only in a workspace package.

## Performance review

Performance optimizations must preserve existing user interactions and UI effects,
including status feedback and animations. Change those behaviors only when the
user explicitly requests or approves the change.

When implementing or reviewing a change that affects a performance-sensitive path,
delegate to the project subagent `performance-review` before completing the task.
This includes startup and first paint, task or Harness provider initialization,
message streaming, repeated UI updates, synchronization, and request, IPC, or
storage work that scales with data size or concurrency. Supply the current diff
as review input, the affected user flows, and any available performance evidence.
Wait for its findings and verify actionable findings before completing the task.
If the runtime cannot start the subagent, report that the delegated review could
not run.

Review the change along the affected operation's normal entry point:

- Trace the critical path and identify added waits, repeated work, and work moved
  onto startup, the UI thread, or another latency-sensitive path.
- Require `O(log n)` or better per operation as the backing collection grows.
  Flag `O(n)` or worse work, including scanning every conversation to service a
  request, rendering update, or event. Follow called helpers and storage
  queries for hidden scans.
- Check scaling with event rate and concurrency. Review request and database
  fan-out, MySQL statements and rows examined, payload size and serialization,
  resource lifetimes, and bounds on queues and caches where relevant.
- Use existing budgets, traces, logs, or focused before-and-after measurements.
  Cite the changed file and line, affected flow, condition that triggers the cost,
  evidence, and a targeted fix for each finding. Identify missing measurements
  separately from demonstrated regressions.
- For Wework, use the existing [performance diagnostics and budgets](docs/en/wework/developer-guide/wework-performance-diagnostics.md)
  and follow the repository's verification policy below.

## Testing and verification

Prioritize fast, iterative development. Run E2E tests and `ai:verify` only when the user explicitly requests them, except for changes to desktop updating, rollback, upgrade data migration, or their packaging and release gates: those changes require focused real packaged-Electron upgrade and rollback E2E verification. This execution policy overrides other automatic E2E and real-Electron verification requirements in scoped guides; those guides still define how to verify when requested.

Desktop update eligibility uses interval compatibility: a CI-verified A-to-D package pair permits published sources B with A <= B < D to upgrade directly to D in the same platform, architecture, and channel catalog. Intermediate direct pairs are accepted without separate verification; never fabricate evidence for them. A target's minimum source version remains a constraint, never proof by itself. Preserve revocations and required intermediate packages, and only publish evidence records backed by successful upgrade and rollback verification of the delivered package hashes. See `wework/AGENTS.md` for the maintenance contract.

The explicit release-gate exception is macOS x64: it adopts successful arm64 version paths with matching source revisions and declared architecture-equivalence evidence, while retaining x64 package hashes. See the scoped maintenance contract for this exception; Windows x64 remains independently verified.

Run focused tests before committing; run broader tests when risk warrants it. E2E tests may mock only model services; every other component and integration must be real. Never weaken assertions, skip scenarios, or tolerate failures to obtain a pass; fix failures instead.
Keep unit/component tests to the minimum necessary. Limit them to foundational logic (such as algorithms, parsing, validation, and state transitions) and extreme or failure scenarios that integration/E2E tests cannot cover reliably or economically. A code change or bug fix does not automatically require a new unit test.
Before adding a test, inspect existing coverage and identify the concrete behavioral risk it uniquely verifies. Reuse or extend an existing test when necessary; do not duplicate integration/E2E coverage, add tests solely to raise coverage numbers, or create a separate regression file for every fix. Routine UI presentation, trivial wrappers, and implementation wiring do not need unit tests. Avoid tests that merely mirror the implementation, assert source text, or check mocked call sequences without an observable contract.
When a unit regression is justified, use the smallest deterministic case that reproduces the evidenced defect and asserts the required behavior. Preserve required security/permission assertions and meaningful contract coverage.
Add or extend real E2E coverage for new cross-boundary features or changes to core flows, permissions, persistence, or critical state; the local E2E execution policy above still applies.
Modify existing E2E tests only when a complete chain of log evidence proves the original test logic is wrong.
Reuse unified E2E suites, runners, services, and build artifacts. Do not introduce increased total resource usage or substantial execution-time regressions without explicit user acceptance.
Any change expected to significantly increase CI runtime requires explicit human confirmation before implementation. Explain the cause and estimated runtime impact when requesting confirmation.
Treat intermittent test failures as defects: investigate and fix them immediately before proceeding; never use reruns or retries to obtain a passing result or hide the underlying problem.
Every E2E scenario must be invoked by GitHub CI. Focused local E2E commands may exist for debugging, but they must also be included by a CI-covered suite; do not add dead E2E coverage that CI never runs.
Synchronize E2E steps on observable conditions or events, such as an element becoming actionable, an operation reaching the expected state, or a response arriving. Do not use fixed-duration sleeps to decide when to proceed. Register event listeners before triggering the action that emits the event.
Set short, step-specific timeouts on critical E2E waits and assertions, sized for the expected operation. Timeout failures must identify the step and the condition or event it was waiting for so failures surface promptly without waiting for the overall test timeout.
Long desktop E2E flows must expose registered checkpoints through the shared runner. A checkpoint must establish its own minimal prerequisites so both one-checkpoint and from-checkpoint runs are valid; do not depend on state created only by an earlier skipped checkpoint.
DingTalk group chats and message delivery do not require real external E2E tests. Cover these behaviors with protocol-level integration tests and test doubles; do not require production or test-tenant group IDs, staff IDs, robot credentials, or real message delivery for this coverage.

DingTalk document testing exception: CI may simulate external OAuth, MCP, and file downloads for document import and refresh without real accounts. Keep Wegent internals real except model services, and reuse existing suites and CI jobs. Reports and PR descriptions must label these as protocol integration tests and state that real DingTalk compatibility remains unverified.

Bundled web-search protocol testing exception: the `builtin-web-search` desktop checkpoint may simulate the external search HTTP API through the shared desktop E2E server. Keep Electron, Codex, MCP, plugin configuration, HTTP transport, model-context delivery, and assistant/source-link rendering real. Preserve configuration-failure and same-task/thread continuation coverage. Label this as a protocol integration test and state that compatibility with real SearXNG deployments remains unverified. Reuse the existing checkpoint and CI jobs without adding a search-engine download or service process.

```bash
cd backend && uv run pytest
cd executor && uv run pytest
pnpm --dir frontend test
```

## Git workflow

- Branches: `<type>/<description>` where type is `feature`, `fix`, `refactor`, `docs`, `test`, or `chore`.
- Commits use Conventional Commits: `<type>[scope]: <description>`.
- The first push for a branch must run the hooks and complete the full test suite successfully; do not use `--no-verify`. For subsequent fix commits, assess the scope of the code changes and choose whether to use `git push --no-verify` to skip the push hooks. This exception does not waive required focused tests or allow bypassing commit hooks.
- Do not commit temporary screenshots, logs, dumps, or build artifacts. If required for delivery, explain their purpose and obtain explicit user authorization.
- Pull the latest main branch and resolve conflicts before opening a PR. Run `git push` in an isolated background process because pre-push checks are expensive.

## Module quick reference

- Python-owned Backend endpoints: API route in `backend/app/api/`, schemas in `backend/app/schemas/`, logic in `backend/app/services/`. Persistent model changes require an Alembic migration; verify `upgrade head` and the rollback before handing off.
- Rust Backend: read `backend-rs/AGENTS.md` before changing it. Implement new Backend APIs here and add active route entries for them; routes that remain Python-owned continue to proxy to `backend/`.
- Executor types live in `executors/`; scheduler/orchestration lives in `executor_manager/`.
- Knowledge Runtime serves internal RAG APIs on port 8200. The converter uses the `knowledge_conversion` Celery queue.
- Chat Shell supports `http`, `package`, and `cli` modes.
- For changed Backend or Executor critical paths, use the tracing helpers in `shared/telemetry/decorators.py` instead of creating uninstrumented asynchronous main flows.

## Security

- Architecture ledgers and evidence are local-only. Never commit `.live-architecture/` or include it in build, container, or deployment artifacts.

- Never commit credentials or session files. Use environment configuration for secrets.
- Only expose client-safe frontend settings through the appropriate public environment variable convention.
- Do not log tokens, API keys, or the contents of local authentication files.

## Common ports

`frontend` 3000, `backend` 8000, `chat_shell` 8001, `knowledge_runtime` 8200, MySQL 3306, Redis 6379.
