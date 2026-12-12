# Wework Mobile contributor guide

Follow `../AGENTS.md` first. PC Wework (`../wework/`) is the single source of truth for product semantics, protocols, schemas, ownership, routing, and lifecycle transitions.

## Source of truth & execution ownership

- Before changing `wework-mobile/**`, trace the matching PC Wework implementation and tests (`../wework/`): cloud-device path for remote devices, local-executor path for phone-local tasks. Never invent Mobile-only protocols, state machines, fallbacks, or lossy transport types; establish missing behavior in Wework first.
- Never route remote devices through the local-executor path or fall back local tasks to a remote machine. Preserve routing/ownership metadata (`workspaceSource`, `remoteHostId`, etc.) verbatim and use one canonical domain transform across all screens.
- Phone-local projects, tasks, files, models, and Codex auth belong to a persistent phone profile isolated from Backend login. Connecting, logging out, or switching accounts must preserve local data; Backend sockets, caches, and pending responses stay isolated per `(backend, user)`.
- Adopt existing native environments once without moving/merging/deleting roots; explicit switches must drain all guest processes first. Native startup failures must leave the rest of the app usable.

## Keyboard, scrolling & lifecycle

- `native-stack` owns navigation keyboard dismissal. Composer focus requests run once after transition and expire on departure; never replay stale focus after modals or sends.
- Use iOS `interactive` and Android `on-drag` scroll dismissal; message-body taps explicitly dismiss the keyboard.
- `LegendList` owns chat scroll compensation. Preserve stable source-block identities on refresh; never repair layout churn with timed scroll/focus loops. See `docs/zh/wework/developer-guide/mobile-interaction-lifecycle.md`.

## Error presentation & data refresh

- Background connection, discovery, list, and transcript read failures go to source-owned entries in `useRuntimeFailures` (sidebar avatar badge only); retries repeat only their own operation and cloud reconnect never reloads phone history.
- Refresh list snapshots only on initial load, explicit selection, manual refresh, or accepted user mutation—never on foreground, socket reconnect, token renewal, or task events.
- Operation failures use `showErrorAlert` or `NativeErrorAlert` (never Paper `Dialog`, toast, or `Snackbar`). Persistent inline failures use `ErrorNotice` without timed dismissal or auto-resubmission.
- Pass original errors through `describeMobileError`; never expose raw exceptions, HTTP payloads, URLs, or stack traces in primary UI (redacted details only behind explicit “复制详情”). See `docs/zh/wework/developer-guide/mobile-error-presentation.md`.

## Verification

- Match PC test coverage across primary, boundary, failure, and recovery paths; pass `pnpm typecheck`, `pnpm test`, and `pnpm build` in `wework-mobile/`.
