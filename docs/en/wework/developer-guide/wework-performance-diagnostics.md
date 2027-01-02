---
sidebar_position: 33
---

# Performance Diagnostics

Wework includes an opt-in frontend performance diagnostics switch for investigating release builds that become slow after running for a while. The diagnostics code only runs after it is explicitly enabled; when disabled, the app does not install React Profiler and does not collect interval samples.

## Desktop E2E database budgets

Each executable checkpoint declares a `resourceBudget` in `e2e/desktop/catalog/`. Groups use their members' budgets. Local cases use `"local"`, with zero MySQL statements, rows examined, and Redis commands. Cloud cases declare integer `expected` and `max` values for `mysqlStatements`, `mysqlRowsExamined`, and `redisCommands`. The `reason` records the expected operations and data size.

The runner measures from desktop controller readiness to checkpoint completion. Background and fixture operations in that window contribute to the totals. The `resource-budget-<checkpoint>.json` report includes the budget, actual values, differences, SQL digests with normalized statement text, and Redis commands. Hosted cases emit a separate report and also contribute to host totals. A sampling error fails a case whose functional assertions passed.

Compare `mysqlServerVersion` before comparing local and CI results. Performance Schema coverage for prepared statements varies by server version. `mysqlPreparedStatementDigests` shows the PREPARE, EXECUTE and DEALLOCATE counts and rows examined by EXECUTE already included in the totals. A zero means no matching digest was recorded. Set `WEWORK_E2E_MYSQLD_BIN` to the same mysqld version used in CI for a direct comparison.

Initial budgets use `"observe"` to report overruns. After calibrating with stable CI samples, use `"enforce"` to fail the existing E2E job when actual work exceeds `max`. Include observed counts and the extra work in a PR that raises a limit. Verify collection processing with a larger candidate set and the same page or batch limit.

## Local SQLite operation budgets

The executor local task store and DSH transcript outbox CI tests exercise real SQLite and enforce separate limits on read and write statements. Fixture setup and transaction control are outside the measurement window or excluded from the counts. A bulk update counts as one write. Rows affected and disk bytes require separate measurement.

`board_operations_have_bounded_sqlite_io` covers board listing, reordering and archive pagination. `dsh/transcript-sync/outbox.test.mjs` covers appending to an existing offline session and forking its queue. Both exercise 2 and 64 records. To budget another hot operation, measure its normal entry point in the existing suite and verify the result and persisted state.

## Debugging Multiple Instances

For everyday development, `pnpm --filter wework dev:mac` shares development history under `~/.wegent/development/workbench` across worktrees, separately from release data. Window state, logs, device identity, and IPC remain separate per worktree. The retained `--executor-isolation` argument is accepted; development data isolation is always enabled.

Multiple dev instances can start concurrently with shared history. Preparation is serialized per Home. When the migration journal is complete and rollout metadata and SQLite indexes are current, later instances perform read-only admission without competing for active conversations' writer leases. Pending migrations, legacy providers, or index drift still require locked migration after writers exit. Startup never bypasses locks, rewrites live sessions, or reports failed preparation as ready.

`ai:verify` and desktop E2E do not use that shared default. They explicitly create a temporary Executor Home, projects directory, device ID, and unique Electron app-data namespace, isolating tasks, projects, application data, and the single-instance lock from release and other verification sessions.

Cargo target directories are isolated by component and worktree; sccache shares compilation content. Set `WEGENT_DISABLE_SHARED_CARGO_TARGET=1` to place artifacts under the current worktree's target directory. See [Debug instance context](./wework-debug-instance-context.md) for directory rules.

## Diagnosing Startup Time

Desktop startup is gated by the local runtime and the current route's first-screen readiness conditions. On a cold start, Electron creates a new sidecar and the executor reports ready through stdout. The Renderer sends `renderer.startupReady` after the current surface and its required data are usable, starting the window handoff. Debug and release builds use the same handoff sequence.

The preferred initial window size is 1440×960. If either dimension reaches or exceeds the selected display's work area, both the splash and main window start with standard native maximization; otherwise they remain normal windows. A maximized handoff inherits that state directly without converting full-display dimensions back into normal-window frame bounds.

The splash animation stage supports native window dragging, while the bottom status area and recovery buttons remain interactive. The stage and workbench use the appearance resolved for the same launch. Comet trails outline the mark from all sides at density 2.5 and speed 1.0, with long tails that taper and fade. Bright heads disappear before first contact with any glyph, leaving only contour strokes on the mark. Light mode uses an off-white surface with pigmented blue strokes; dark mode uses luminous heads. The completed mark immediately starts a left-to-right gradient sweep; waiting schedules no Canvas redraws. The footer shares the stage background, and the theme is set before styles and animation first paint to avoid a color flash.

The complete mark and strands scale uniformly within the window and the footer's top edge, with clearance from the status content. If an extremely short window's footer covers the full-window center, decorative drawing is omitted until space returns, continuing the same animation timeline.

During handoff, the splash completes formation, freezes the current gradient position, and advances progress to 100% over approximately 200ms. After two frame confirmations and a 50ms hold, the host aligns the main window's position and size and uses `capturePage()` to confirm a nonempty composited main-window frame. It then fades out the splash through native window opacity over 600ms on macOS and Windows. Electron native window opacity has no effect on Linux. The host records startup success after closing the splash and focusing the main window. Reduced motion presents the completed frame directly and skips the settling, hold, and fade animations.

When the startup screen remains visible, correlate `Frontend logging initialized`, `app IPC stdio ready`, the current route's data-loading entries such as `runtime work list finished`, and the host's `renderer-startup-ready`, `main-window-show`, and `startup-splash-close` records. These distinguish executor cold startup, first-screen data loading, and window handoff. Measure `renderer-startup-ready` to `startup-splash-close` separately because that interval includes the completed frame, main-window compositing, and fade. Investigate background cloud synchronization through its corresponding sync logs.

Normal desktop E2E reloads share `reloadMainWindow` from `workspace-flows.mjs`.
A connected control channel does not imply a completed native startup handoff;
the helper waits for splash closure, reloads, and waits for the replacement client.
Combining `reloadApp` and `awaitReadyAfter` inside a scenario bypasses that gate,
which can invalidate an in-flight `capturePage()` and hide the main window.

### First-Paint Gates and Idle Work

Workbench first-paint gating requires the local executor and the current route's usable surface and required data. Features that need Codex start it on demand. Maintenance such as plugin auto-updates, bundled marketplace preparation, and temporary-image cleanup runs through one renderer idle-task scheduler.

An idle task starts only when all of these conditions hold:

- The workbench first paint is available.
- There has been no recent keyboard, pointer, touch, or wheel input, and the renderer idle callback still has time to start an asynchronous pressure probe.
- CPU utilization, available memory, and system idle time sampled by the Electron main process remain below the configured pressure limits.

Pending requests with the same task ID are coalesced, and idle tasks start serially. New user input postpones work that has not started, and a failed pressure probe prevents execution. The scheduler only decides when work may begin; a task must not perform synchronous heavy work on the renderer main thread. File scanning and copying belongs in the Executor blocking pool, directory cleanup uses asynchronous I/O in the Electron main process, and network synchronization remains asynchronous.

The scheduler reserves a single execution slot for both the system-pressure probe and the maintenance task. Requests arriving during the probe stay queued. Temporary-image cleanup processes one directory at a time, and log retention filters entries by name before reading their metadata.

The `idle-filesystem-io` desktop E2E checkpoint measures request counts and peak concurrency from the real Electron filesystem trace. In isolated fixtures, cleanup must scan the temp root once, check the age of each managed directory once, and remove expired images serially. Log retention must preserve fresh logs and leave unrelated file metadata unread. CI retains the count summary in `idle-filesystem-io.json`. These counts measure Electron filesystem requests. Physical disk throughput and system-wide I/O pressure require separate sampling.

After first paint, the bundled plugin marketplace computes a deterministic content SHA-256. When `.wework-content-sha256` in the destination matches the current content, Wework skips the copy. Changed content is replaced through a staging directory, and the hash participates in the Codex local-marketplace registration key. Bundled plugins therefore refresh after a Wework upgrade without recopied content on every launch of the same version.

## Local RPC Queueing

When `/wework/executor/v1/rpc` and `/wework/electron-host/v1/invoke` slow down together, inspect Timing in DevTools Network. If most time is spent in `Blocked` before sending, group the requests in that interval by the RPC body's `method` and correlate `x-request-id` with the Core DSH `RPC HTTP response` log. The log's `elapsed_ms` starts when DSH handles the request, which helps distinguish browser queueing from runtime processing.

Concurrent task reads in the hybrid workbench share an in-flight local device discovery when their device routes are missing. Once discovery settles, a later route miss can still read live state. The `idle-executor-requests` desktop E2E checks that 30 concurrent reads send one `runtime.worktrees.capabilities` request and retain their individual task results.

### macOS Renderer and Executor CPU Gates

`node wework/scripts/profile-renderer.mjs --check` measures process CPU while idle, during one task, and during ten concurrent tasks. Renderer CPU usage must stay below 3%, 10%, and 20%, respectively. The Executor limits for the same phases are 1.5%, 5%, and 10%.

After idle sampling, the script estimates spare CPU capacity from host counter deltas every 250 ms. It looks for one idle core each for the Renderer and Executor, up to half the host's cores. After 10 seconds or if counters are unavailable, it proceeds even on a busy host. The script submits the single task once and applies the same limits from input onward. See `singleTaskWindow.inputCpuHeadroom` for the observed capacity and wait time.

For a single streaming task, verify that `validPresentation` is true before comparing `measurements.singleTaskCpuPercent` with `singleTaskWindow.componentRenders`. Once the navigation preview and list structure stabilize, only the active reply row subscribes to subsequent text batches. List render counts therefore omit individual text updates. Opening Find immediately reveals pending text. Closing Find should retain that revision. Compare `assistant-row`, `reply-markdown`, and `markdown-block` to see how often the row, its reply text, and individual Markdown blocks render. Counts include React retries. A single update can affect several blocks or reuse all previously parsed blocks.

If a later phase fails after idle sampling completes, `renderer-threshold-measurements.json` retains the starting and ending process CPU counters and timestamps in `idleCpuWindow`. A report with `incomplete: true` provides diagnostic evidence only and cannot establish a passing result.

To investigate a single-task CPU spike, open `singleTaskWindow.componentRenders` in the same file. Compare render counts for `buffered-chat-input`, `chat-input`, and `model-selector` to distinguish updates to the composer wrapper, editor, and model picker. For each component, `renderOffsetsMs` records the first 64 renders in milliseconds from the phase start. Counts cover the entire phase. Check the renderer thread trace for the same interval to assess CPU cost.

To check startup ordering for a new task, align its creation acknowledgement, first `runtime.tasks.sequence.get` call, and workspace snapshot with `renderOffsetsMs` relative to `singleTaskWindow.start.atUnixMs`. Negative offsets precede the sample window. The sequence read should begin after creation is acknowledged. Two renders alone do not establish duplicate requests.

When the initial sequence is empty at revision zero with no start or stop reason, the store keeps the receipt without refreshing the composer. Clearing an existing queue still publishes its new revision. Check garbage collection in the same sampling window when comparing render counts. Summing `gcCpuUnionUs` across `singleTaskWindow.trace.threadCpu.threads` gives a lower bound on recorded collection work. Process CPU already includes this time.

The gate uses one bounded renderer thread trace for the ten-task foreground conversation and Pending Issues phases. The CI artifact `renderer-threshold-measurements.json` includes the Pending Issues window's thread CPU lower bounds and whole-trace completeness in `pendingRendererTrace`, alongside the process peaks from the same run; events are retained only in `concurrentTrace.traceEvents`. Run the separate manual `profile:renderer --capture --thread-timing` diagnostic for full native stacks.

Bound Issue refresh permits at most two SQLite statements for status projection. The gate measures the whole refresh by RPC request ID across store readiness, status projection, and board listing. The local baseline used 2,633 Issues, with 480 on the measured board. A refresh reconciled 10 running tasks and two completed tasks and executed 30 statements and 52,844 SQLite virtual machine instructions. The desktop gate explicitly binds the 10 concurrent tasks to the measured board. The warmup and single-task runs finish earlier and are automatically bound to the default work-item board by the Executor, so reconciliation also considers them. The limits are six statements and 10,568 instructions. SQLite reports executed instructions through its statement status counter. The measurements exclude transaction control and the Codex subprocess’s database.

Both performance checks use the local workbench and a simulated model service. Before sampling idle CPU, the scenario verifies that the Executor has no Backend connection configured. This keeps the model service from triggering unrelated cloud polling and reconnection.

`node wework/scripts/profile-renderer.mjs --check --executor-only` runs an isolated performance scenario with a built desktop app and Executor. Set `WEWORK_E2E_APP_BIN`, `WEWORK_E2E_EXECUTOR_BIN`, and `WEWORK_E2E_CODEX_BIN` to compare two Executor binaries on the same machine.

The scenario seeds 156 conversations with history and issues 48 bundled-plugin sync requests while a real Codex turn is running. Every request must return `deferred`, and Executor process CPU time for the batch must stay below 125 milliseconds. The scenario then sends 12 task-list requests and verifies that the initial response exceeds 1 MiB to exercise local IPC gzip. Executor process CPU time for the 12 requests must stay below 195 milliseconds. The reports `executor-plugin-sync-performance.json` and `executor-task-list-performance.json` record CPU time, elapsed time, local Issue SQLite statements, and executed virtual machine instructions for each batch. Both SQLite metrics must be zero on these two paths. macOS CI runs `--check` and `--check --executor-only` separately against the same build so the renderer gate retains its lightweight task inventory.

Each task-list request recomputes the visible tasks, their order, and their current state. Local IPC can reuse the compressed JSON response when subscription event histories are unchanged. Concurrent terminal transcript reads share reconciliation only when the device, conversation, Issue authorization scope, and execution outcome match.

The desktop Renderer can receive complete Executor events from the same upstream read in one SSE message. It delivers events in order and advances the reconnect cursor for each event. When a tool completion includes a block snapshot and a patch, the conversation applies both in order and publishes the combined state within the same delivery.

## Diagnosing Runtime Task Creation

The frontend writes key task-creation stages to the persisted log with the `[Wework] Runtime task create diagnostic` prefix. This does not require Performance Diagnostics to be enabled. Records contain only the stage, task/device identifiers, model identifiers, elapsed time, and result; they do not contain message content, credentials, or model connection configuration.

When an optimistic task is visible but the executor never receives `runtime.tasks.create`, find the last stage logged in this sequence:

1. `workbench-model-prepare-*`: the workbench starts and completes its initial model preparation.
2. `workbench-runtime-create-dispatched`: the workbench begins calling the runtime creation API.
3. `hybrid-local-device-discovery-*` and `hybrid-route-resolved`: the hybrid service completes device discovery and selects the local or cloud route.
4. `hybrid-create-forwarded`: the creation request is forwarded to the selected runtime API.
5. `local-device-resolved`, `local-primary-model-prepared`, `local-supervisor-model-prepared`, and `local-payload-built`: the local/remote Executor IPC client completes device resolution, model preparation, and payload construction.
6. `local-rpc-dispatched` and `local-rpc-resolved`: `runtime.tasks.create` is sent and returns.
7. `hybrid-create-resolved` or `hybrid-create-failed`: the hybrid service observes the final result.

A missing next stage usually means the call stalled between the two records. Correlate the same `taskId` across the frontend log, cloud WebSocket RPC log, and executor log to identify whether model synchronization, device discovery, payload construction, IPC dispatch, or the executor response is blocked.

## Enabling Diagnostics

Press the hidden shortcut in the Wework window:

```text
macOS: Cmd + Option + Shift + P
Windows/Linux: Ctrl + Alt + Shift + P
```

The shortcut opens the **Developer Commands** menu. Select **Enable Performance Diagnostics** to write the `wework:perf-debug` flag in `localStorage` and reload the app; open the menu again and select **Disable Performance Diagnostics** to disable diagnostics and reload.

Development builds can also toggle diagnostics through a URL parameter:

```text
?weworkPerf=1  # enable
?weworkPerf=0  # disable
```

For local reproduction, set `VITE_WEWORK_PERF_DEBUG=1` to enable diagnostics by default.

## Debug Panel

The **Debug Panel** command in the Developer Commands menu helps diagnose the currently active Wework runtime task. It shows:

- The active runtime task address, whether the task is known, the raw `running` value, task status, and pane-derived running state.
- The current pane send phase, message counts, queued messages, transcript loading state, subagent state, and goal state.
- A field and expected UI style comparison between transcript-loaded messages and the current streaming output.
- Recent `console.debug` logs.

The Debug Panel can be expanded, collapsed, refreshed, copied as a snapshot, and cleared. When collapsed, it leaves only a small status bar in the lower-right corner so it does not block the main UI.

### Runtime Memory Snapshots

Debug Panel snapshots include a lightweight memory summary for the active runtime pane to help investigate WebView or executor memory spikes:

- Message count, role distribution, status distribution, and content-length totals.
- Processing block count, block type distribution, and tool-output length totals.
- Queued messages, guidance messages, code-comment context count, and transcript range state.
- The raw `running` value from the runtime work list and the running state derived by the pane.

Snapshots only include summaries. They do not copy full command output, raw Codex events, or full transcript content into the Debug Panel. When raw payloads are needed, inspect executor logs or DevTools samples instead of moving large text through the frontend snapshot path.

## Runtime Transcript and List Payloads

To reduce frontend and executor memory pressure, runtime task lists, runtime handle summaries, and transcript responses keep only fields required by the UI. Large raw payloads such as command output, streaming deltas, cached messages, and raw request/response bodies are not sent to the frontend through runtime work list payloads.

Conversation rendering still uses `WorkbenchMessage` values produced from transcript loads and message actions. Task lists and status polling are for status, titles, running state, and workspace metadata. When investigating slow list refreshes or memory growth while switching tasks, first check whether raw messages or command output have been reintroduced into the runtime list, handle, or transcript metadata path.

Codex 0.147 history reads must follow the `historyMode` selected when the thread was persisted. The executor first reads metadata with `thread/read(includeTurns: false)`: `paginated` threads use `thread/turns/list(itemsView: notLoaded)` followed by `thread/items/list` for the complete items of each turn, while `legacy` threads use `thread/turns/list(itemsView: full)` directly. Legacy rollout stores do not support `thread/items/list`, so the executor must not force item pagination based only on the Codex version.

Codex filters `<codex_internal_context>` from history APIs, so Wework must preserve visible goal and continuation input by `clientUserMessageId` when sending it, then merge that presentation with provider items while loading the transcript. For pre-upgrade `legacy` conversations without a local presentation, the executor may restore the first request from the thread preview only when the first turn on the oldest page has no user message at all. It must not add the preview when that turn already contains text, image, or attachment messages.

### Pane Cache and Resource Lifetimes

The desktop workbench caches at most 10 ordinary panes and evicts them in least-recently-used order. An inactive pane that is no longer running releases transcript messages, historical DOM, pagination ranges, navigation indexes, and processing expansion state; returning to it reloads from the original runtime transcript.

Electron conversations use one `@tanstack/react-virtual` message-row virtualizer for every conversation size instead of switching implementations at a message-count threshold. Follow and read modes use `anchorTo: 'end'`; reading disables `followOnAppend` and the end tolerance. Navigation and scrollbar dragging use `anchorTo: 'start'`. Scroll snapshots store the distance from the bottom, with message and text-anchor identities while reading. Synchronous layout and one shared `ResizeObserver` write real row heights through the same `resizeItem` entry. An active streaming message must remain in the virtual range even when it is outside the visible range and overscan, so its growth continues to reach TanStack Virtual's measurement pipeline; otherwise, replacing its estimated height with its real height when it remounts can corrupt the historical reading position. While the user remains at the bottom, height changes preserve the end distance. After the user scrolls upward, the list instead records the first visible text scroll anchor and its viewport offset, then restores that text anchor when streaming content is remeasured. This keeps bottom-follow behavior without allowing the text being read to drift upward during streaming. The rendered range keeps 2 rows of overscan on each side. Message rows no longer use `IntersectionObserver` as a second windowing layer; an individual oversized Markdown response retains independent chunk windowing to bound the DOM inside one visible message. Chunks whose rich Markdown is not mounted retain lightweight plain text so rapid scrolling cannot expose a height-only blank region. Remaining `IntersectionObserver` usage covers independent behavior such as bottom-follow state and attachment previews.

Desktop conversations use normal DOM coordinates: zero at the top and `scrollHeight - clientHeight` at the bottom. TanStack, scrollbar and navigation share this range without negative-offset conversion. `useConversationVirtualizer` owns virtual geometry; the controller owns follow, read, navigation and drag policy. Row and Markdown caches validate width, typography and content. Ordinary scrolling does not automatically start diagnostic capture.

In non-split mode, the pane-stack parent owns the shared workbench content width and passes that stable value to a newly selected task pane. A pane's own measurement is only a fallback for startup, zero-width measurements, and split mode. The new pane must decide whether to dock the environment information panel from the shared width on its first frame. Rendering the chat at width `0` first and then subtracting the 320px side panel on the next frame causes a visible horizontal flash in the messages and composer.

A single assistant message may contain many tool blocks and be split into multiple `ToolBlocksDisplay` segments. Derived data that depends on the complete message, such as file-edit durations, must be computed once at message scope and then mapped into each display segment; each segment must not rescan the complete message. Use an empty-result fast path when the corresponding display blocks are absent, and avoid creating split arrays or sets while matching every block's tool name.

Each conversation stores only a bounded TanStack measurement snapshot alongside its distance-from-bottom scroll snapshot. Changes to this path must cover short and long conversations, streaming bottom-follow behavior, continuous measurement of offscreen streaming messages, text-anchor stability after scrolling upward, historical-position restoration, reopen after switching away, forced mounting for turn navigation, and cache eviction when a task is archived.

Terminal and built-in browser sessions are stateful active resources and do not follow ordinary pane eviction. A pane remains mounted while it owns a Terminal or browser tab so its terminal process and page session survive task switches. After the corresponding resources close, the pane is subject to the ordinary cache limit again. Changes to this boundary must continue to cover ordinary-pane LRU eviction, resource-pane retention, message-row virtualization, and the desktop memory E2E.

## Cloud Terminal Load and Acceptance

See [cloud terminal compatibility and rollout](wework-cloud-connection.md#cloud-terminal-compatibility-and-rollout) for protocol boundaries and deployment order. Run these commands sequentially from the repository root with project dependencies, `uv`, Cargo, and `redis-server` installed.

```bash
env -u TERMINAL_LOAD_REDIS_URL ./scripts/run-terminal-load.sh quick
env -u TERMINAL_LOAD_REDIS_URL ./scripts/run-terminal-load.sh baseline
env -u TERMINAL_LOAD_REDIS_URL ./scripts/run-terminal-load.sh capacity
env -u TERMINAL_LOAD_REDIS_URL ./scripts/run-terminal-load.sh over-capacity
pnpm --filter wework e2e:desktop -- --cloud-only --segment core-task-flow
```

- These load commands start temporary Redis bound only to `127.0.0.1` and destroy it afterward. They require no real passwords, user tokens, or API keys. `load-token` is only an Executor in-memory test placeholder.
- Keeping `TERMINAL_LOAD_REDIS_URL` explicitly connects to the specified Redis; use a dedicated test instance. The script deletes only exact session keys created by the run, without scans or flushing. Shared-instance `INFO` includes unrelated traffic and cannot be attributed to this run.
- `baseline` covers 3 Backends / 1000 sessions. `capacity` and `over-capacity` cover 8192 / 9000 sessions on one Backend to check uneven distribution, cache capacity, and eviction.
- The Backend script tests the session store/cache and cross-instance invalidation. The Executor script uses production `LocalSessionHandler` with an in-memory PTY to test sequences, consumption ACK, consumer takeover, replay, and backpressure. Neither includes the full Socket.IO/network/xterm path; throughput is not end-to-end capacity.
- Real Electron E2E covers v1/v2 rendering, missing/v1/v2 attach versions, v2-disabled negotiation, output above 512 KiB, resize, reconnect, protocol pinning, and close. v1 sends no consumption ACK. After Backend restart, wait for the target device's registration log from the new process before checking online status, so stale Redis presence cannot satisfy readiness. Evidence is stored in `wework/test-results/desktop-e2e/<run>/terminal-compatibility-*.json`. Desktop builds share resource directories and must not run concurrently.

### Release Acceptance Gate

Local tests do not replace sustained testing in a production-equivalent environment or mixed-version validation with actual release/rollback binaries. As of 2026-09-07, local unit/contract tests, both load profiles, and real Electron E2E passed; the complete historical-artifact matrix and sustained load below remain outstanding, not approved for release. The full CI classifier suite also still requires Bash 4+.

Run each row for at least 30 minutes with real Backend, Redis, Executor PTY, and Wework, covering multiple Backends and single-replica traffic skew:

| Sessions | Output per session | ACK delay | Purpose                       |
| -------- | ------------------ | --------- | ----------------------------- |
| 100      | 10 KiB/s           | 0ms       | Baseline                      |
| 500      | 10 KiB/s           | 50ms      | Normal concurrency            |
| 1000     | 100 KiB/s          | 200ms     | High throughput               |
| 3000     | 1 KiB/s            | 50ms      | Many low-frequency terminals  |
| 8192     | 10 KiB/s           | 200ms     | Single Backend cache capacity |
| 9000     | 1 KiB/s            | 50ms      | Over-capacity eviction        |
| 1000     | 100 KiB/s          | 1000ms    | Forced backpressure           |

For each row, disconnect a random 10% of clients for 3 seconds, then restore connectivity and reattach within 1 second of connection recovery, verifying that v2 replay begins. Include delayed/lost ACKs, 10 MiB bursts, five parallel terminals, theme changes, and hide/reactivate. Also test Backend restart, Redis invalidation failure, stale-consumer controls, invalid handshakes, and rejection of protocol changes on existing sessions. Verify session identity and output markers; a recovered screen alone does not prove lossless recovery. Clean up test sessions and isolated resources afterward.

Acceptance targets, not measured local-script performance claims:

- v2 sequence gaps, duplicate writes, and silent loss are zero. Check basic I/O and reconnection for v1, without imposing lossless replay guarantees that v1 does not provide.
- Executor replay stays within 512 KiB, pauses reads at 384 KiB, and resumes at or below 128 KiB. Memory plateaus over 30 minutes instead of growing with total output.
- Same-region input echo P95 ≤ 50ms; RTT-adjusted path P95 ≤ 20ms. For each sample, compute `echo latency - paired RTT`, sort the residuals, and select the `ceil(0.95 × sample count)`-th value (the Backend load script's nearest-rank estimator); do not subtract two P95 values. Ctrl-C stops continuous `yes` output at P95 ≤ 200ms.
- After a 3-second outage, reattach within 1 second of connection recovery and begin v2 replay. After a 10 MiB burst, the Renderer remains interactive and displays the completion marker and subsequent commands.
- Isolated Redis command increments show `SCAN=0` and `KEYS=0`. For shared Redis, inspect code and exact-key operation counts instead of attributing global counters to the run.

### Pressure and Observability

- Steady authenticated data forwarding does not access SQL. Session-cache hits avoid Redis metadata reads, not Socket.IO multi-replica Pub/Sub or ACK forwarding. Count connection, authentication, and session creation separately.
- Each Backend caches 8192 entries by default and revalidates active authorization using exact keys every 4–5 seconds with jitter. Watch miss/eviction above capacity. Each process reuses a Redis pool; Pub/Sub owns a connection within it, with no terminal-specific connection cap. Listener disconnection rejects cached authorization; reconnection clears the cache.
- Collect CPU, memory, network throughput, Socket output/ACK events, Redis connections, and rejections. Distinguish useful output from two-hop forwarding overhead.
- Backend metrics: `terminal_ws_events_total`, `terminal_session_cache_requests_total`, `terminal_session_cache_evictions_total`, `terminal_session_store_operations_total`, and `terminal_session_store_duration_seconds`.
- Executor `/metrics`: `terminal_output_batches_total`, `terminal_output_bytes_total`, `terminal_replayed_batches_total`, `terminal_replay_bytes`, `terminal_ack_lag_bytes`, and `terminal_backpressured_sessions`.
- Wework performance events: `remote-terminal-write` and `remote-terminal-replay-request`. Metrics, traces, and diagnostic logs must not record raw terminal content or credentials. Use Redis `INFO commandstats`, never `SCAN`, `KEYS`, or `MONITOR`, for observation.

## Local Codex Streaming Logs

The local executor keeps Codex delta details enabled by default so developers can diagnose streaming order, phase classification, and final-content overwrite issues. By default, it records raw Codex delta events and run-state classification summaries.

The **Enable Stream Logs** / **Disable Stream Logs** command in Developer Commands toggles both frontend local chat stream logs and Codex executor stream logs. Desktop frontend stream diagnostics are off by default. When enabled, correlate `runtime-stream-native-event`, `runtime-terminal-received`, `runtime-terminal-projected`, and `pane-assistant-published` in `runtime-launch.log` by task and turn ID to compare event receipt, terminal reply projection, and pane publication. Frontend diagnostics record event metadata, status, and content lengths without storing message text.

To avoid excessive logs in debug builds during long responses or high-frequency token output, runtime work cache/emit mapping logs are disabled by default. Those logs add extra records for the cache path and UI event dispatch path of the same delta, and are only needed when diagnosing local runtime work routing.

Available environment variables:

```text
WEGENT_CODEX_STREAM_DEBUG=0          # disable raw Codex delta / classification details
WEGENT_CODEX_STREAM_DEBUG=1          # enable raw Codex delta / classification details (default)
WEGENT_CODEX_STREAM_MAPPING_DEBUG=1  # enable runtime work cache/emit mapping details
```

<a id="window-activation-logs"></a>

## Window Activation Logs

Window Activation Logs is an opt-in Electron **main-process** diagnostics switch for attributing which code path presented or activated a window. It is a general attribution facility (not a one-off trace for a single bug): internal presentation requests are recorded with a bounded correlation id before the window is shown/focused, and app activation events observed by the existing application handlers are recorded alongside. An activation with no matching attributed request is recorded as uncorrelated — that means no instrumented presentation request was pending, which is consistent with (but not proof of) an external or system trigger, since not every internal path is instrumented. The primary use case is the intermittent macOS foreground switch in [#5013](https://github.com/wecode-ai/Wegent/issues/5013).

The switch is **off by default** and persisted per installation. When disabled, the facility records nothing and owns no listeners; activation observation stays with the existing application handlers either way (zero cost while disabled).

To toggle it, open the **Developer Commands** menu (the hidden shortcut from [Enabling Diagnostics](#enabling-diagnostics)) and select **Enable Window Activation Logs** / **Disable Window Activation Logs**. The setting persists across restarts.

When enabled, the facility writes bounded, redacted, one-line records to the existing `wework-main.log` with a stable `[window-activation]` prefix, for example:

```text
[window-activation] event="present-request" requestId=1 source="workbench-reactivate" windowLabel="main" appActive=false dockVisible=true
[window-activation] event="app-did-become-active" correlated=true requestId=1 source="workbench-reactivate" windowLabel="main" appActive=true dockVisible=true
```

Recorded fields are fixed: `event`, `requestId`, `source`, `windowLabel`, `appActive`, `dockVisible`, plus `pending` on `present-request` and `correlated` on `app-did-become-active`. `appActive` and `dockVisible` are sampled when each record is written. A `present-request` recorded while the app is already active is marked `pending=false` and does not join the correlation queue, because a later activation transition cannot explain it; pending requests older than 10 seconds expire (`expired=true`) instead of correlating a much later activation. One activation correlates at most one request; any other requests still queued when that activation arrives are superseded (`superseded=true`) so a later activation cannot misattribute them. The `window-focus` event is a marker written by the presentation path right after it focuses the window — it is not a subscription to native window-focus events. `correlated=false` on `app-did-become-active` marks an activation with no matching attributed request. The facility never logs URLs, scheme arguments, command arguments, paths, credentials, or user content, and a logging failure never blocks the presentation being described.

## Streaming Message Rendering

To diagnose long conversations, hold the delta size and update count constant. Vary history length, subscriber count and fragments per frame independently. Measure CPU time separately for opening a conversation, returning to it, appending turns and completing a turn. Opening a snapshot requires reading the history. Text-only updates can reuse verified visible rows, layout signatures and heights. Check invalidation with equal-length edits, replies across turns and width changes.

The executor flushes pending events in first-seen order within each task. Broadcast and replay share immutable events. When measuring reconnect cost, record both the journal size and the number of events returned after the cursor. For local transport, split the same NDJSON data into different chunk sizes. Check UTF-8 characters across boundaries, time to first event and the total message count. Frame limits apply to bytes per frame. Complete events can be delivered in the same read.

The desktop conversation cache keeps the full executor text as deltas arrive and coalesces high-frequency presentation notifications. Shared Markdown batches appended text before passing it to Streamdown. Terminal and interactive updates publish immediately. The inline visualization callback changes only when its renderer or file-change summary changes, so text deltas do not cause extra Markdown renders.

Live process-text, thinking, and plan block updates carry only `content_delta`; they must not resend cumulative `content` after every delta or at the completion boundary. A completion update normally carries only `status: done`. If the provider completion snapshot contains only an unstreamed suffix, the executor sends that suffix as one final delta. Wework coalesces consecutive updates for the same block in a 16 ms window at the runtime event boundary, preventing quadratic IPC copying and rendering pressure during long-running tasks. Streaming block updates are droppable bulk events: terminal events retain priority under app IPC backpressure, and transcript reconciliation restores authoritative content. The Electron main process must not write every `response.*` delta to stdout; a synchronous console write can block the Browser main thread and all window input when a terminal or parent process does not consume output promptly.

Streaming messages skip full Pretext height measurement and use a stable offscreen intrinsic height. Completed messages are measured precisely and cached. Height lookup first uses the message object and width, avoiding repeated full-text hashes for unchanged historical messages during every stream update. Stable props and memo boundaries also keep the composer, workspace actions, right workspace, and bottom terminal from rerendering for every text delta.

While the bottom Terminal panel is being resized, height updates are coalesced to browser animation frames and height transitions are disabled. This prevents high-frequency pointer events from causing excessive React updates and Terminal layout work. Releasing the pointer must commit the final height and restore the transitions used when opening or closing the panel.

Distinguish these cases when investigating streaming stalls:

- The frame rate is stable but output alternates between fast and slow: inspect stream `message` event intervals. Executor batching or network/IPC delivery gaps are usually responsible.
- Long frames, dense style recalculation, or Markdown parsing appear: check whether code bypasses batched conversation updates, destabilizes Streamdown component references, or reintroduces per-character DOM animation.
- GC time is unexpectedly high: verify whether DevTools has **Heap Allocations** enabled. That instrument can significantly amplify GC during longer recordings and should be disabled when diagnosing interaction smoothness alone.

## Persistent Animation Rendering

Status spinners and text shimmers are persistent animations: they can keep the Web Content process busy even when there is no input or streamed message. Implement these effects so that each frame changes only compositable `transform` or `opacity`. Do not animate paint-bound properties such as `background-position` or `mask-position`, and do not rotate a complex stroked SVG directly.

A spinner should keep its SVG static inside a fixed-size HTML wrapper and animate the wrapper's `transform` with `will-change: transform`. A text shimmer should keep the base text normally rendered and sweep a fixed-width clipping window over one highlighted text copy. The window and copy use synchronized, opposing `transform` animations so the highlighted glyphs remain stationary. Do not split a persistent animation by grapheme because its animation nodes and `animationiteration` events grow linearly with text length. A gradient mask may soften the sweep edge, but the mask position must remain static. Both implementations must preserve `prefers-reduced-motion` behavior.

Do not infer compositor behavior from CSS property names alone. `will-change` is only a hint, and apparently compositable properties such as `clip-path` can still cause per-frame main-thread work in the Electron version that ships with Wework. After changing a persistent animation, capture the old and new implementations for at least 10 seconds under the same Electron version, element count, and window state, and verify:

- Pausing animations causes CPU usage to fall, establishing that the animation is causal.
- The new implementation no longer emits per-frame `Paint` or `PaintImage` events.
- `UpdateLayoutTree` and `Layerize` event counts and total durations no longer grow continuously with animation frames.
- Direction, period, color, dimensions, and visibility states match the previous effect.

If the replacement still produces continuous painting or layerization, revise the implementation again. Visual smoothness or an occasional reduction in average CPU is not sufficient evidence.

## Collected Data

When enabled, the diagnostics module records:

- Browser long tasks.
- Event loop lag above 120ms.
- A 5-second sample of memory, DOM node count, resource count, and visibility state.
- React root commit durations above 24ms.
- Manual mark events.

The latest 300 events are kept in memory and exposed through `window.__WEWORK_PERF__`. Diagnostics data is not uploaded to the server.

## Capturing Evidence

Release builds compile Electron DevTools support by default, while the main WebView remains non-inspectable so its native Chromium context menu does not contain Inspect Element. When the user selects **Open DevTools** from the hidden **Developer Commands** menu, the native command dynamically enables `webContents.openDevTools()` and opens the Inspector. This command is independent of the Performance Diagnostics switch and requires macOS 13.3 or newer. Built-in-browser child WebViews enable Inspector only in debug builds. On macOS, the Inspector is forcibly detached before its frontend is first shown, so F12 opens a separate window without docking, resetting the child dimensions, or covering the workbench. Release builds disable the child-WebView Inspector through an explicit build cfg. Set `WEWORK_RELEASE_DEVTOOLS=0` when a distribution must omit main-WebView Inspector support. To open the main-WebView Inspector automatically for a local diagnostic launch, use:

```bash
WEWORK_WEBVIEW_DEVTOOLS=1 /path/to/WeWork.app/Contents/MacOS/WeWork
```

After DevTools opens, run this when the app becomes slow:

```js
window.__WEWORK_PERF__.snapshot();
```

The snapshot includes the current URL, page visibility, DOM node count, memory snapshot, navigation timing, resource count, recent events, and Wework process-group data. macOS reparents Chromium XPC processes to PID 1; diagnostics use LaunchServices to associate the current Wework instance with its Web Content, GPU, and Networking processes.

Performance Diagnostics deliberately keeps its own collector. It still reads macOS `ps` RSS through `wework/electron/src/host/process-diagnostics.ts`, while the Process Explorer reads Electron metrics plus the system process table (`ps` directly on macOS, `systeminformation` on Windows and Linux, with the kernel `comm` correcting Linux names) and uses Electron `workingSetSize` for Electron-owned processes. The numbers are close but not interchangeable: do not reuse one surface's memory thresholds for the other, and treat a consolidation as a separate change that re-baselines the memory E2E suites.

Each process group reports both `rss_kib` and `physical_footprint_kib`. RSS includes shared mappings and reclaimable resident pages and is commonly much larger than actual memory pressure. Prefer `physical_footprint_kib` when investigating leaks or system resource usage, and treat RSS as a secondary residency metric. When comparing multiple snapshots, focus on:

- Whether `memory.usedJSHeapSize` keeps growing.
- Whether `processMemory.groups[].physical_footprint_kib` keeps growing after a task completes and cools down.
- Whether growth belongs to `webkit-webcontent`, `codex-app-server`, `executor`, or `main`.
- Whether `domNodeCount` keeps growing.
- Dense `longtask` or `event-loop-lag` events.
- Repeated `slow-react-commit` events.

The workbench's full-height sidebar and content-wide top bar should use ordinary semantic backgrounds instead of applying `backdrop-filter` to large persistent surfaces. These filters can cause Chromium to retain additional graphics backing stores for the entire region. When investigating Web Content memory, compare `physical_footprint_kib` before and after the change at the same window size and page state, and exclude the temporary reclaimable high-water mark created by DevTools heap snapshots from the steady-state baseline.

Streaming activity shimmer widths use dimensions from `ResizeObserverEntry` without synchronously calling `getBoundingClientRect()` on mount. The highlight starts at zero width until dimensions arrive, keeping the base text visible. Long turns repeatedly mount progress indicators, so synchronous layout reads followed by style writes accumulate forced-layout work. Use source maps from the same CI build to map profile hotspots back to source.

Manual marks can also be added:

```js
window.__WEWORK_PERF__.mark("before-open-task", { taskId: "..." });
```

## Disabling Diagnostics

Press the hidden shortcut to open the Developer Commands menu, then select **Disable Performance Diagnostics** to disable diagnostics and reload. The console can also disable it:

```js
localStorage.removeItem("wework:perf-debug");
location.reload();
```

After diagnostics are disabled, `window.__WEWORK_PERF__` is not installed and React Profiler no longer wraps the app root.
