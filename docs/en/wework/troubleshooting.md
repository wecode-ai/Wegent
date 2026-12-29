---
sidebar_position: 10
---

# Troubleshooting

<!-- ui-source: src/components/common/WorkbenchErrorPage.tsx -->
<!-- ui-source: dsh/ui-process-explorer/src/ProcessExplorerPage.tsx -->

## Inspect process resource usage

<a id="process-explorer-controls"></a>

Open the read-only window with the native desktop menu **Help → Developer tools → Process Explorer**.

| Action                | Steps and limits                                                                                                                                                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Filter and groups     | Search by name, PID or launch details; expand/collapse owner groups to locate windows, executors or plugin processes                                                                                                                                                                    |
| Resources and refresh | Inspect CPU, memory and uptime. Samples every second while the window is visible, pauses while the window is not visible (minimized, and on macOS also fully covered) and reads once on return; Refresh reads again. Totals sum listed running Wework processes, not the whole computer |
| Exited processes      | Exited processes fade to grey and stay for 5 seconds under their parent with uptime frozen at exit; they are excluded from totals                                                                                                                                                       |
| Details and copy      | Select a process to inspect/copy launch details; check private directories/arguments before sharing                                                                                                                                                                                     |
| Columns and pinning   | Drag header edges to resize, double-click to reset; toggle always-on-top                                                                                                                                                                                                                |
| Errors/degradation    | Inspect unavailable-information reasons and refresh; partial data does not imply the app stopped                                                                                                                                                                                        |

This window does not terminate processes. Inspection differs from pausing tasks, quitting the app or clearing user data.

## Diagnosing release-package upgrades and rollback

During a release workflow diagnostic replay, `[desktop-e2e-startup]` in `app.log`
records the real process, installed version, selected release and pending transaction.
`[desktop-e2e-relaunch]` records the next executable. Compare these events with
`release-state-result.json` and `activation-diagnostics.log` to distinguish a running
package from the on-disk selection. Diagnostic replays do not produce publishable upgrade proof.
Upgrade acceptance also starts the retained target after rollback has completed, both with
and without a native recovery marker. Both delayed handoffs must return to the source version
and preserve its existing task.

Local verification must isolate both the workbench Home and the native macOS Home;
never move personal application data to satisfy test prerequisites. The test preserves
an explicitly configured `CFFIXED_USER_HOME` alongside its isolated `HOME`.

## Clicking the app icon does not open a window

Clicking the Dock icon again should reveal the existing main or startup recovery window,
including a hidden or minimized window. The main page can appear once its document loads;
renderer health confirmation belongs to upgrade activation and does not gate window visibility.
Failures in log retention, the tray, auxiliary window restoration, CLI installation, or local
model synchronization must not prevent the desktop from opening.

On macOS, when no upgrade or rollback transaction is in progress, ordinary startup runs the
installed package that was opened. After a manual replacement, old release selections, recovery
bridges, or staging directories must not redirect startup to an older application. Damaged upgrade
history produces a warning and allows the installed package to start. Do not delete task data to
work around a startup problem.
Native recovery handoffs and versioned recovery payloads are not ordinary startup. Even after
another process finalized rollback and removed its journal, they must route the selected release
instead of reopening the rejected target.

If the application still cannot open, inspect `wework-main.log`, `runtime-launch.log`, and
`dsh-core-runtime.log` in the desktop log directory. Distinguish runtime failures from background
maintenance warnings. Data migration failures, missing runtime files, and storage permission errors
still need repair; clearing user data must not hide them. Animation, screenshot, and window geometry
errors affect presentation and must not prevent a loaded main window from appearing.

If the window appears at an unexpected time — for example Wework comes to the foreground by itself —
enable **Window Activation Logs** from the hidden Developer Commands menu and reproduce the issue.
The opt-in switch records which code path presented the window and whether an activation had a
matching internal request, with redacted one-line `[window-activation]` records in
`wework-main.log`. See
[Window Activation Logs](./developer-guide/wework-performance-diagnostics.md#window-activation-logs).
The switch is off by default and persists across restarts.

## The main window opens while the task list is still loading

The task list can load while worktrees and queued tasks recover. Wework can show the first available
local list and apply later results in the background. To diagnose a long wait, compare
`main-window-show` and `renderer-startup-ready` with source `task-list` in `wework-main.log`.
When `model-loading.log` contains `runtime.inventory.slow`, it reports the time spent reading the
Executor identity, requesting the list, and verifying the identity again.

At startup, Wework limits concurrent forwarding of pending assignment notifications to leave local
connections available for foreground requests such as the task list. If identity verification is
slow, compare request dispatch and response times in `executor-transport.log` from the same period
to identify local request queueing.

## Conversation export remains on packaging

In the desktop log directory, inspect `dsh-core-runtime.log` for `[wework-conversation-export]` and the export task ID. Finalization logs report the start, completion, or failure of document sync, asset sync, packaging, and destination replacement, including stage duration and asset count. They omit file paths and contents. A stage with only a start event identifies the file operation to investigate; the packaging message alone does not establish that the export has failed.

## Page errors or a blank screen

When a frontend component fails to render, Wework displays “Something went wrong in Wework”.
Select **Refresh page** to reload the interface; unsaved changes may be lost.
The startup error page also offers a refresh action when frontend initialization fails.

If the error persists after refreshing, open the debug panel to view the logs and report
the steps that reproduce the problem. If the renderer process or the entire application
exits and does not recover, reopen Wework.

## Models and tasks

- Check Codex sign-in or the local model URL under **Settings → Models**.
- Confirm that the selected model can run on the selected device.
- Restart Codex when prompted after changing a proxy.
- When a local official ChatGPT model keeps reconnecting for 10 seconds or longer because the
  network is unreachable, the conversation identifies the active model and network problem.
  Interruptions that recover within 10 seconds do not show this notice. Select **Configure proxy**
  to open **Settings → Proxy**, save the local proxy, and restart Codex when prompted.
- For task or terminal failures, check whether the device is online, busy, or requires an update.

### Model at capacity

`Selected model is at capacity. Please try a different model.` indicates model
service overload, not a task-code failure. For structured overload errors in
direct Codex tasks, Wework keeps the original conversation and model, waits 5,
10, 20, 40, and 60 seconds, and automatically continues up to five times. You can
stop the task during recovery. Recovery does not replay the original task or add
a user message.

A newly created Goal that immediately encounters overload also shows its blocked
state, then returns to active when recovery starts.

If overload stops an active Goal, recovery resumes that Goal with its objective,
budget, and accumulated usage intact, including automatic continuation after the
current turn. Pausing, deleting, or editing the Goal during backoff cancels its
pending recovery; Wework does not recreate the Goal or overwrite your changes.

If recovery is exhausted, retry later or select **Switch model and retry**.
Authentication, quota, and context-window errors are not automatically recovered
under the overload policy.

### Background terminal history

Background terminals retain collected output after restoring a conversation. Use `Shift + PageUp` and `Shift + PageDown` to navigate history. Screen-reader row positions and character alignment update with the output; live output and history navigation should not block other interface actions.

### Tools unavailable after resuming a conversation

If MCP tools failed to start or their connection was interrupted, sending another message in the same conversation checks their actual connection status and attempts recovery while preserving the conversation and healthy tool connections. Restarting the app is unnecessary. Each new execution reconciles at most once, concurrent continuations share recovery, and an execution never loops on a persistent failure. A later continuation can still recover a service that becomes available afterward. Tools requiring login or renewed authorization still require that authorization. Connection recovery does not replay earlier tool operations.

The `codex MCP startup status` log records the process generation, conversation, server, startup status, and redacted error. `codex MCP startup recovery` records the servers that triggered recovery. Preserve these records if the problem persists.

MCP tool approvals have their own deadline. The tool execution timeout starts after approval, when the tool is called. At the approval deadline, the local executor sends a cancellation to Codex even if the current turn did not receive the request. Use the request and turn IDs in the `codex native MCP elicitation expired` log to identify the cancellation.

Command approvals from a subagent appear in the parent conversation. Submitting the decision sends it back to the requesting subagent. If the card shows that the approval has expired, ask the subagent to request it again. The `codex native approval expired` log records the request and turn IDs.

### Unable to connect to the model service

When the local model proxy cannot send a request to the model service, the conversation shows **Unable to connect to the model service** and includes the complete failed endpoint directly in the error card. `Failed to send a request` means that the client did not receive a usable HTTP response. Check the current network, VPN, proxy, and DNS settings. For an internal endpoint, also confirm that the device is connected to the corporate network or VPN.

Expand **Error details** to inspect the original service error. Only a 502 response that contains connection-failure details is reported as a model service connection error; a regular 502 response from a service that was reached is still reported as a request timeout.

### A new task is missing from the sidebar

For development diagnostics, run the following command in the Wework Web Inspector console, then reproduce the issue:

```js
localStorage.setItem("wework:debug-runtime", "1");
```

`[Wework] Runtime sidebar state` entries in the frontend log record the executor list result, the merged state, and the task IDs left visible or hidden by sidebar sorting and truncation. If the selected task belongs to the project task list but is outside the visible region, Wework also records `[Wework] Runtime sidebar selected task is hidden`. Run `localStorage.removeItem('wework:debug-runtime')` after diagnosis to disable detailed logging.

## Projects and Git

- Confirm that a local folder exists and is writable.
- Re-select the folder on an online device for a remote project.
- For Git authentication errors, verify the token and repository permissions.
- Check the repository URL, default branch, device network, and proxy for clone failures.

### PR or MR status may be stale

Find `UI observation lease lost` in the execution device's Executor logs. Search for a known PR or MR using `change_request_number`, then use `observer_id` to match any `UI observation lease stopped` entry for the same lease. The `reason` field distinguishes expiry, an explicit stop, a missing record, and cloud rejection. If the lease record is missing, the log may have no PR or MR number.

## Reviews and browser

Change review and undo require the original device and per-turn artifact. Resolve later conflicting edits manually.

For browser failures, include `http://` or `https://`, confirm that local servers are listening, and clear browser data only when you are ready to sign in again.

## Cloud connection

Select the cloud status in the sidebar to authorize again. Verify the Backend address with your administrator and confirm that its sign-in page is reachable.

When the network is working but the cloud status occasionally shows unavailable, inspect the Wework frontend log for these entries:

- `[Wework] HTTP ... is still pending after 5000ms.` means that the request has not received a response after five seconds.
- `[Wework] HTTP ... completed slowly ...` records the total duration, HTTP status, and transport.
- `[Wework] HTTP ... failed.` means that no HTTP response was received; inspect the error under `phase: "transport"`.
- `[Wework] HTTP ... returned ...` means that the server returned an HTTP error; inspect the status and error under `phase: "http_error"`.

Every request has a `requestId`. In the desktop client, this value is sent to the Backend as `X-Request-ID`; `backendRequestId` is recorded only when a slow-response or HTTP-error diagnostic event includes the backend's returned request ID. Use these IDs to correlate frontend and Backend logs. The logs do not include Authorization headers, tokens, or request bodies.

<a id="getting-help"></a>

## Getting help

If Wework displays a page error or startup error screen, select **Copy debug info** to copy the current error and any available stack traces to the clipboard. Save this information before refreshing, then review it before pasting it into a problem report. If copying fails, select the button again to retry.

Select **Report a problem** in the upper-right corner of any Wework desktop page, including tasks, new conversations, Plugins, My assistants, Scheduled and Settings. Select **Report manually**, then enter the required problem description. You can paste screenshots or files into the field, or select **Add attachment** to choose files manually. Select **Review problem** to inspect everything that will be submitted or exported.

Optional information behaves as follows:

- **Diagnostics** (on by default): Tail-bounded Wework, local executor, and subprocess logs, local diagnostic files, recent failed/slow request and frontend runtime error diagnostics, plus Wework version and system information. When cloud or remote devices are connected, you can also include tail logs from a selected remote device inside the Diagnostics section (auto-preselected from the active task or view when applicable; unreachable devices record a warning without blocking export). Does not include verbatim conversation history and automatically redacts common credentials, tokens, emails, and the current user's home directory, though subprocess or remote logs may still contain command or environment details; review the preview before sharing or turn it off when not needed.
- **Task context** (off by default): Verbatim conversation history and a full window screenshot. May include business discussions, code, or anything visible on screen; review before including.
- **User attachments**: Only files you pasted or selected yourself; they may contain private information.

If a selected item is unavailable (for example, no task data in a new conversation), it is skipped automatically and noted in the preview.

When you select **Report manually**, Wework checks the configured feedback endpoint and displays the receiving host and project. You can keep writing, reviewing and exporting while the check runs. If no service is configured or the check fails, select **Confirm export** to save the bundle in Downloads.

Expand the entries and check the destination before selecting **Submit feedback**. The desktop app submits anonymously. It never uploads the bundle automatically. Text-only projects receive only the problem description. Wework redacts common credentials and the home directory in logs. Review free text such as conversation history before sharing.

If the result is uncertain, keep the dialog open and select **Check submission**. This reads the receipt without resubmitting. The receipt credential lasts only for the current app session. If an issue was created but its attachment failed, select **Retry attachment** to send the original bundle to the same issue. If the bundle is too large, export a local copy.

### Let AI report a problem during a task

Once the desktop app confirms that feedback is available, the AI can show a card explaining your goal, the missing capability or problem, and why reporting it helps. In Codex conversations, **Submit feedback** is preselected. Send your choice to prepare the report, or choose **Skip**. For example, you can request a missing bulk export tool even when a workaround exists. Skipping or ignoring the offer sends nothing and does not interrupt other work.

If you agree, the AI summarizes your goal, the obstacle and the desired outcome for the same project used by manual feedback. Check the title, text, destination and attachment in **Review feedback**. Only the final **Submit feedback** button sends the report. If the dialog lists a diagnostic bundle, submitting also uploads redacted runtime logs and system information. You can cancel. The AI returns the issue ID after submission or keeps a draft if the channel is unavailable, without posting elsewhere.

<a id="ai-troubleshooting"></a>

### Ask the local AI to troubleshoot Wework

On the affected device, open **Report a problem → Troubleshoot with AI** from the upper-right corner of any Wework desktop page, including My assistants. This opens a local chat draft with the `repair-wework` skill selected and pre-fills an editable prompt for the problem, error message, steps to reproduce, and expected result. If you opened feedback from an existing conversation, the draft includes a reference that the AI can read with the appropriate access after you send it. Add your details before sending. You can also type `$` in a Codex conversation and select `wework-runtime:repair-wework` from the suggestions. A working workbench conversation and local executor are required.

The AI explains what it may inspect and confirms whether you want to **Report a bug** or **Try a fix**. Both paths automatically use the Wework board configured for manual feedback. The official Wegent GitHub issue tracker is used only after confirming that no feedback channel is configured. If the configuration cannot be confirmed, the report stays in draft. If the source cannot be fetched, the AI still prepares a report with the available findings and records the repair blocker. Review the destination and content before submission. If the board supports attachments, confirming in the desktop app sends the issue a ZIP containing redacted local runtime logs and system information. A published repair PR is linked from the feedback issue. Raw diagnostics stay on the device.

#### Performance and runtime diagnostics for the current instance

A local Codex troubleshooting conversation can use the `wework_diagnostics` MCP. It connects to the running Wework instance on the device that owns the conversation. Tell the AI which action triggers the problem and reproduce it when prompted. The AI can record the workbench console, exception stacks, a CPU profile, and a Chromium trace, or export a JavaScript heap snapshot from the workbench or Electron main process.

For a stuck conversation, the AI can use its local task ID to inspect the live Executor turn, queue, observed approvals, and outstanding native Codex requests. The snapshot identifies unavailable state.

The AI can also read Electron, renderer startup, and Executor transport logs from the current instance. Native thread stack sampling and memory-region summaries are available on macOS. CPU profiles can be opened as flame charts. Captures and heap snapshots are written to the local Wework data directory. A heap export may pause the UI and can contain application data.

### Feedback submission failed

When feedback is submitted, the native application log records these events with the report ID:

- `Feedback submission started`: submission began, with the report ID, a redacted endpoint summary, and bundle size.
- `Feedback submission failed`: submission failed, with the stage, elapsed time, and error category; an HTTP status is included when the server responded.
- `Feedback submission completed`: submission succeeded, with the report ID, feedback item ID, duplicate status, and elapsed time.

Search the logs using the report ID shown in the UI, for example `report_id=WF-...`. Endpoint logs retain only the scheme, host, port, and path; they exclude query parameters and URL credentials. The logs also exclude feedback text, task context, and attachment contents.
