# Wegent contributor guide

## Architecture and ownership

- New Backend APIs belong in `backend-rs/` (registered on `Application` and selected in `backend-rs/config/routes.toml`), never `backend/`. Unmigrated routes stay in `backend/`; migrating an existing route or changing Rust dependencies requires explicit scope.
- `Kind` queries must filter `(namespace, name, user_id)` together.
- Do not restrict user workflows for implementation convenience; every restriction requires an explicit product requirement or security boundary.
- Diagnose from logs and code before editing. Fix the primary path and delete dead code rather than adding shims or silent fallbacks.

## On-demand domain guides

Read only when working in the matching area:

- Wework desktop flows, composer/submission, upgrades, or local runtime: `wework/AGENTS.md`.
- Wework UI layout, visual design, or component styling: `wework/DESIGN.md` (look up only the relevant section).
- Wework Mobile (iOS/Android): `wework-mobile/AGENTS.md`.

## Performance review, loading, and fault isolation

- Keep per-operation time complexity `O(log n)` or better as collections grow; never scan all conversations/items on hot paths.
- Batch MySQL statements and avoid per-item round trips inside loops or repeated JSON parse/serialize in hot paths. Preserve existing UI feedback and animations when optimizing.
- Before completing changes that affect performance-sensitive paths (startup/first paint, provider initialization, message streaming, repeated UI updates, synchronization, or request/IPC/DB/storage work scaling with data size or concurrency), delegate to the project subagent `performance-review` (`.codex/agents/performance-review.toml`) with the diff, affected flows, and available measurements. Review critical paths, `O(log n)` bounds, query/RPC fan-out, payload serialization, and resource lifetimes; verify actionable findings (citing file/line, flow, evidence, and fix), and report if the subagent cannot run.
- Scope page/tab data loading, loading indicators, errors, and retries to the active content (`frontend/`, `packages/collaboration/`, and Wework hosts): never block an unrelated section with `Promise.all` or hide valid same-scope data during refresh.
- Wework startup failures (corrupted data, missing credentials, failed updates) must isolate only the affected capability and keep an operable window open without wiping user data or weakening permissions. Follow the [startup availability contract](wework/AGENTS.md#startup-availability-and-fault-isolation).

## Verification and security

- Run E2E and `ai:verify` only when explicitly requested, except for changes to desktop updating, rollback, upgrade data migration, or their packaging and release gates: those changes require focused real packaged-Electron upgrade and rollback E2E verification (never replaced by unit tests, skips, weakened assertions, or retries).
- Desktop update eligibility uses interval compatibility (`A <= B < D` in the same platform/architecture/channel catalog, preserving revocations, target minimum versions, and required intermediate packages, backed only by real CI upgrade/rollback hash evidence; macOS x64 adopts matching-revision arm64 paths under the architecture-equivalence exception while retaining x64 hashes, and Windows x64 remains independently verified). Follow the maintenance contract in `wework/AGENTS.md#upgrade-rollback--desktop-verification`.
- E2E tests may mock only model services; every other component and integration must be real, except explicit protocol integration tests (DingTalk group/document flows and the `builtin-web-search` desktop checkpoint, which must be labeled as protocol tests with unverified external compatibility noted).
- Modify existing E2E tests only when a complete chain of log evidence proves the original test logic is wrong. Never weaken assertions, skip scenarios, or use retries or fixed sleeps to hide failures; synchronize waits on observable state.
- Keep unit tests minimal and focused on core logic, state transitions, and failure boundaries.
- Preserve existing `data-testid` attributes and add descriptive ones to new interactive elements.
- Preserve CP01–CP20 collaboration permission invariants unless explicitly authorized. Never log or commit secrets, tokens, or session files.
