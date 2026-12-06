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

## Performance, loading, and fault isolation

- Keep per-operation time complexity `O(log n)` or better as collections grow; never scan all conversations/items on hot paths.
- Batch MySQL statements and avoid per-item round trips inside loops or repeated JSON parse/serialize in hot paths. Preserve existing UI feedback and animations when optimizing.
- Scope page/tab data loading, loading indicators, errors, and retries to the active content (`frontend/`, `packages/collaboration/`, and Wework hosts): never block an unrelated section with `Promise.all` or hide valid same-scope data during refresh.
- Wework startup failures (corrupted data, missing credentials, failed updates) must isolate only the affected capability and keep an operable window open without wiping user data or weakening permissions.

## Verification and security

- Run E2E and `ai:verify` only when explicitly requested (except desktop update, rollback, migration, or packaging changes).
- Mock only model/external services in integration/E2E tests; synchronize waits on observable state, never fixed sleeps. Keep unit tests minimal and focused on core logic, state transitions, and failure boundaries.
- Preserve existing `data-testid` attributes and add descriptive ones to new interactive elements.
- Preserve CP01–CP20 collaboration permission invariants unless explicitly authorized. Never log or commit secrets, tokens, or session files.
