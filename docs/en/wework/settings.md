---
sidebar_position: 9
---

# Settings and data

Click the gear on the left of the status bar to open **Settings** directly, then select a page from the grouped navigation. See [Interface navigation and feature locations](./interface-navigation.md) for all entries, visibility conditions and missing-entry checks.

Settings cover language and startup behavior, the top-level tab activated when the main workspace opens, appearance, local Codex and compatible models, cloud models configured in Wegent and synchronized to Wework, proxies, local coding harnesses, context and default principles for the personal supervisor, quick phrases, keybindings, worktrees, browser data, and archived conversations.

**Open on startup** applies only when the main workspace starts at its home route. After opening an explicit address or restoring the pending interactions page, choosing **New task** opens the task composer without reapplying that startup preference.

The context indicator beside the task composer shows the current model's context usage. The ratio
is measured against the context available to the input, which is the model's maximum context minus
its configured maximum output; upstream providers charge the completion budget against the same
window as the input, so the context cannot grow any further once the ratio reaches 100%. Its used
arc and remaining track automatically adapt their contrast for light and dark themes. When usage
reaches the compaction threshold, the indicator switches to a warning color and, when compaction
is available, offers the compact action.

To compare output speed and input-cache reuse for the current task, the main task composer shows the latest available call speed and task cache-hit rate. Click the indicator for the last 20 available speeds, weighted average, measured peak, total output and cache hits. Hover or use arrow keys on the chart to inspect calls. Open **Details** for first-token wait and input usage. Estimates count toward the average. Only measured calls count toward the peak. History is held in memory and resets on restart. Measured speed uses provider-reported output tokens and trusted decode time, excluding time to first token, tool execution and idle time. Calls with missing first-token timing, hidden reasoning or an implausible burst use full request time. The last valid summary remains visible during tool execution and new model calls, with no measuring state, dash or one-second `0 tok/s` reset. Cache hit and token totals aggregate over completed calls that report provider usage, including calls without a measurable speed. Near-100% hits add decimal places, and `100%` appears only for a true full hit. Performance and usage details describe completed model calls only. Context occupancy and compaction remain on the context ring. The indicator hides in a narrow composer. This preference is on by default, applies only to the main task composer, and can be turned off under **Settings → Personal → General → Show speed and cache hits in the task composer**.

The permission-mode control appears as the current mode's icon in the left composer toolbar,
immediately after quick phrases. Hover to see the active mode, or click to choose **Read only**, **Workspace**, or
**Full access**. After selecting a project space, the composer chip shows only the board name;
its hover text still explains that sending creates a task on that board.

<a id="command-approval"></a>

Ordinary tasks and assistants share the same permission menu. Read-only and Workspace offer manual or AI review. Automatic execution requires Full access and clears when you lower access.

In a Codex conversation, select **Full access** in the permission menu. Choose how later messages handle risky commands in the confirmation dialog. You can change the choice from the permission menu after enabling Full access.

- **Confirm risky commands manually** shows an approval in the conversation.
- **Review risky commands with AI** (default) lets Codex decide whether to approve.
- **Run risky commands automatically** opens a confirmation with all three choices. You can change your selection there. Eligible risky commands can run automatically once enabled.

In an Antigravity conversation, open the permission menu on the left side of the composer. With **Full access**, choose **Confirm risky commands manually**, **Review risky commands with AI** (when the device supports Antigravity `auto` mode; safe commands run automatically and risky ones ask for confirmation), or **Run risky commands automatically**. Confirm each time you switch to automatic execution. If the current device or Antigravity version does not support `auto` mode, AI review falls back to manual confirmation.

In a personal conversation with **Full access**, Antigravity and Codex can use native file tools to read, search, create, and edit local files without confirmation. This includes attachments and files outside the workspace that you have not uploaded. Terminal commands still follow your risky command setting. MCP tools follow their own permissions. The built-in browser also checks its browser control settings.

Wework remembers your last choice and uses it for Full access in new standalone conversations when the execution tool supports it.

Under **Settings → General → General**, choose the Wework feature mode:

- **Focus mode** hides the Code hosting and Worktrees entries and disables Wework's built-in Git
  plugin. Use it when local code-development features are not needed.
- **Developer mode** enables Wework's built-in Git plugin and shows the complete coding navigation.
  This is the default mode.

The preference stays on the current device. Switching modes automatically restarts the managed
Core DSH runtime so the plugin state takes effect immediately. Mode controls the Git plugin, so it
cannot be enabled or disabled separately from the plugin management page.

## Change settings from a personal task

In a personal task on this device, ask “Set my personal task limit to three and leave the other limits unchanged” or “Make the workbench follow the system appearance.” The task can read the current value, save the requested fields and check the result without opening Settings.

Available scopes include desktop preferences, the three task concurrency limits, Git worktree policy, local code project instructions and default models, Smart app residency and model selection, and installed DSH plugin enablement. Name the project, app or plugin you want to change. Changing automatic cleanup or retention can trigger pruning of archived worktrees.

Personal tasks can set or clear a project color, reorder projects within the same pin group and change the manual order of Codex tasks within a project. An explicit move places a Codex task in another available project on the same device and keeps its working directory. Sorting preserves project membership.

Try “Pin this task”, “Unpin this code project” or “Set the Open Settings shortcut to Control+Alt+K”. You can also list installed hooks and toggle those that allow it. An enabled hook can run its configured commands when the corresponding event occurs.

You can also add, edit or remove global quick phrases and groups, reorder group steps, change a notification channel, inspect a linked Smart app’s verification status or export a package to Downloads. Disabling in-app delivery for collaboration or general notifications also marks that inbox as read. Task IM is independent. Check Downloads before repeating an export that timed out.

Personal tasks can list tabs, pin or unpin them, change their order and set the startup tab. Review and confirm directories locally when creating a local project. Rename or remove a local project by ID. Removing it keeps its files on disk. Confirm the full directory list locally when changing project roots. With experimental features enabled, you can select an accessible default project space or clear the default.

Personal tasks can create a permanent Git worktree from the first directory of a local project or archive all conversations in that project. Confirm the source directory and worktree name or review the project and conversation count before archiving. Each conversation still requires authorization. After a partial failure, check the archive before taking further action. Successfully archived conversations remain there.

Personal tasks can browse the Smart app marketplace when connected to the cloud, install a selected release or local ZIP, bind a model, launch an app in its tab and stop it. Check the app ID and confirm removal on this device. Removal preserves instance data and linked sources. Check installation state after a timeout.

The current device reports which fields are writable. Collaboration dispatches, schedules and delegated assistant work cannot make these changes on your behalf. Sign-in, system permissions and privacy consent still require your participation. If a save times out, ask the task to check the current value first.

### Set a conversation goal

In a personal task you started directly, use `get_conversation_goal` to inspect a writable local Codex or Claude Code conversation. To explicitly set or replace its goal, pass `conversation_id` and `objective` to `set_conversation_goal`. An optional `token_budget` must be a positive integer. The default `active` status may continue work automatically. Set `status` to `paused` to save without activation. Check `accepted` and the returned `goal`. Use `clear_conversation_goal` to remove it.

### Configure a conversation supervisor

In a personal task you started directly, inspect the target with `get_conversation_supervisor`. For a writable local conversation that supports supervision, call `set_conversation_supervisor` with `conversation_id`, `model`, `mode` and `interval_seconds` (10, 30, 60 or 300). Optionally include `instructions`. Select a model by its unique available name or full desktop model key. Use `suggest` for suggestions only. In `auto` mode the supervisor may send corrections automatically.

The `set_conversation_supervisor` tool schedules fast conversation checks at the specified interval. It clears any previous workspace access and review scope, even if the supervisor previously used deep checks. To include files or Git changes, confirm access again in the target conversation’s supervisor settings.

Saving starts a check when the session is ready. To check again, wait for the current check to finish and call `run_conversation_supervisor_now`. An `accepted` response confirms scheduling. Read `lastEvaluatedAt` and `lastError` to verify the result. Use `clear_conversation_supervisor` to disable supervision.

Older versions that lack trigger modes ignore supervisor settings saved by newer versions. If you edit a conversation after rolling back, check its supervisor settings when you upgrade again. You may need to configure them again.

## General controls

<a id="settings-controls"></a>

<!-- ui-source: dsh/ui-core-settings/src/GeneralSettingsPage.tsx -->

On desktop, open **Settings → Personal → General → Import work from other AI apps → Import** and select Codex to import configuration, instructions, plugins, and skills. Choose **Sign in to Codex in model settings** to open Models, then open **Codex subscription → Manage account**. Choose **Sign in** if there is no account, or **Add account** if an account is already configured.

If General shows a preference loading error, choose Retry at the bottom. If **Fixed tabs** cannot load local workbenches, select **Retry** in that section. Other general controls remain available. Cloud quota issues do not prevent saving local preferences.
<!-- ui-source: dsh/ui-core-settings/src/RuntimeConcurrencySettings.tsx -->
<!-- ui-source: dsh/ui-core-settings/src/GeneralDownloadsSettings.tsx -->

Click the gear on the left of the status bar and choose **Personal → General**. The page groups basic preferences, downloads, runtime, AI assistance, privacy and the popout window. Most switches save immediately; check the page for save errors.

The workbench remains open when the settings file is damaged or unreadable, and the original file is preserved. This does not authorize importing or removing native Codex credentials or replacing the active shortcut with a default. Affected setting changes report a failure and can be retried after repairing the file.

| Feature                                    | Steps and result                                                                                             | Conditions or limitations                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mode                                       | Select Focus or Developer mode and confirm                                                                   | Restarts the managed plugin runtime; Focus mode hides Git entries                                                                                   |
| Interface language                         | Select system language, Chinese or English                                                                   | Changes this device's UI, not task content                                                                                                          |
| Message send shortcut                      | Select Enter or Command/Ctrl+Enter                                                                           | Check the option's newline behavior; composition input should not submit prematurely                                                                |
| Follow-up behavior                         | Select queue or guide                                                                                        | Queue waits for the current turn; guide sends instructions to it. See [Task controls](./tasks.md#task-controls)                                     |
| Open on startup | Choose Tasks, Collaboration, Wegent, pending interactions or an extra pinned tab in the main window | Saves automatically for the next launch. Direct links take precedence |
| Fixed tabs | Choose **+ Add fixed tab** to add a local workbench or right-click an extra tab and choose **Pin tab** | Use the arrows to reorder or × to unpin. Unpinned tabs do not reopen on restart |
| Show main window after launch              | Toggle whether startup displays the main window                                                              | Separate from closing the window to the background                                                                                                  |
| Experimental features                      | Enable, then look for experiment-marked entries                                                              | Does not authorize external accounts or remove OS restrictions                                                                                      |
| Import work from other AI apps             | Open import, select a supported source and content, then confirm                                             | Sign in to Codex in model settings                                                                                           |
| Downloads → Location                       | Choose Change and a directory; restore the default beside a custom path                                      | Controls downloads across the built-in browser, collaboration attachments, chat attachments, and the workbench without moving existing files |
| Ask where to save before downloading       | Enable before downloading                                                                                    | Shows the system save dialog for each download; otherwise saves to the configured folder, and main-window downloads show a top notice to reveal the file |
| Task, stand-in and agent concurrency       | Select each concurrency limit in the runtime group                                                           | Controls scheduling, not reasoning effort; high limits increase device load                                                                         |
| Keep running after closing the main window | Enable to retain background work when closing the window                                                     | Quitting the application stops managed local execution processes                                                                                    |
| Prevent sleep while tasks are running      | Enable the running-task sleep prevention preference                                                          | Does not allow execution through shutdown or loss of connectivity                                                                                   |
| Record performance data                    | Enable, reproduce the slowdown, then export diagnostics through Feedback                                     | See sampling and retention rules below                                                                                                              |
| Show speed and cache hits in the task composer | Show completed-call output speed and cache hits in the main task composer                                  | On by default; hides in a narrow composer. Open the metric for speed history and Details for first-token wait and input usage. Context occupancy remains on the ring |
| Tray display content                       | Select Unread tasks, running tasks, Codex quota and cloud quota separately                                   | Codex quota requires the local subscription; cloud quota labels can be server-defined                                                               |
| Persistent mode | Turn it on under **AI assistance**. It is off by default. On a supported model, click **∞** beside the reasoning slider to activate it for this chat. | This device remembers the setting. Persistent mode can use more quota. Turning the setting off restores the goal editor for `/goal` and ordinary reasoning for subsequent turns. The active turn continues. |
| Use friendly titles                        | Enable and select the task model or a specific model                                                         | Generates titles asynchronously; manual renames are preserved                                                                                       |
| Help improve Wework                        | Change the privacy preference and read the collection notice                                                 | Separate from explicitly exporting diagnostic logs                                                                                                  |
| Popout Window shortcut                     | Record a new key combination or clear the binding                                                            | Opens the Wework popout, not the message-send action                                                                                                |
| System drag panel                          | Toggle in the popout group                                                                                   | Availability depends on device and system capabilities                                                                                              |

In **Settings → Personal → General → Privacy**, enable Help improve Wework. When PostHog is configured, **Share diagnostic details** appears. Enabling it separately sends final HTTP 4xx/5xx responses from the local model proxy through the Wework desktop host to the displayed PostHog service as `model_http_error`. Inspect `http_status`, `response_body` and `response_body_encoding`. Bodies can contain sensitive information. Diagnostic requests larger than 1 MiB after JSON encoding are dropped. Non-UTF-8 bodies count toward that limit after Base64 encoding. Turning either switch off immediately stops uploads for the running app and cancels requests in progress. A saved opt-out persists across restarts.

Refusing data collection on first use or in privacy settings takes effect immediately. Enabling collection requires a successfully saved global preference, and a refusal saved by another window also applies. A failed save does not block the workbench; the next launch uses the saved preference or asks again. A later explicit choice takes precedence, so an older request completing late cannot re-enable collection after refusal.

If saving the first choice fails, a notice at the top of the workbench offers **Retry** while the workbench remains usable. Retry reads the latest settings before saving again. After another window changes the preference, an opt-in based on an older revision is rejected. Refusing collection is allowed even from an older revision.

Saving a UI preference, changing scheduler limits and replacing an executable have different activation rules. Follow restart prompts for Node.js and coding tools; saved preferences do not imply that existing processes have already changed.

### Voice input model

Voice guidance, the model preparation dialog, and the General voice section follow the app's light, dark, or system appearance preference. Changing appearance does not require closing or reopening settings.

<a id="voice-input-model"></a>

Click the gear on the left of the status bar and choose **Personal → General**, then find **Voice input** below the basic preferences. This section appears when the official voice plugin has loaded; Experimental features is not required. Choose a recognition model and follow the preparation prompts, then return to the task composer microphone to record. Opening settings does not download a model or start recording. See [Voice input](./tasks.md#voice-input) for model choices and transcription controls.

During first-time setup, select the model's preparation status to expand disk, memory, and time estimates along with the preparation steps.

### System drag panel and stash

<a id="system-drag-controls"></a>

1. Enable **Settings → Personal → General → Popout Window → System drag panel**.
2. Start dragging selected text inside Wework or a file location supporting workspace-path transfer. Drop onto the desired zone when the panel appears; arbitrary external-application drags are not guaranteed to open it.
3. **Create new chat** fills a new draft; **Follow up** appends to the current conversation and appears only when one exists. Review the composer and send explicitly: neither action auto-submits.
4. **Temporary stash** stores text and attachment paths as a quick-phrase stash item. In the composer's quick-phrase menu, open **Stash**, hover to preview, select to insert, delete one item or clear the stash. Clearing items does not delete source files; moving/deleting a source can invalidate its attachment path.
5. Close the panel or press Esc to abandon the drag. Inspect failed-add feedback rather than treating a dismissed panel as a sent message.

## Record performance data

Enable **Record performance data** under **Settings → General → Runtime** to retain resource
measurements for investigating computer slowdowns. The switch is off by default. Enabling it starts
sampling immediately, then starts another sample about five seconds after each sample completes.
Records include system CPU, memory, swap, and resource usage by Wework, the executor, and child
processes. The preference stays on this device and remains active after restarting Wework. Turning
it off stops recording and preserves existing logs.

Performance logs stay on the device. Each file is limited to 5 MiB, with the current file and three
rotated files retained for a total limit of 20 MiB. The log retention policy under
[Automatic storage cleanup](#automatic-storage-cleanup) also applies. After a slowdown, note its
time and open **Feedback**. Select standard diagnostics including **Runtime logs**, preview the
bundle, and choose **Confirm export**. The exported performance logs help compare system pressure
and per-process resource changes around that time.

## Archived conversations and worktree cleanup

<!-- ui-source: dsh/ui-core-settings/src/ArchivedConversationsSettingsPage.tsx -->
<!-- ui-source: dsh/ui-git/src/WorktreesSettingsPage.tsx -->

Local and remote archives load independently, so records appear as each source returns, with a loading indicator for pending sources. If one source fails, available records remain visible and you can retry. Delete all and delete project become available after the complete list loads successfully; individual records remain actionable. Switching API sources closes the previous deletion confirmation. If the device refuses a restore or deletion, the record remains visible with an error; deletion can be retried in the confirmation dialog.

1. Open **Settings → Archived → Archived tasks** and search for a conversation by title.
2. Restore it to continue, or delete it after reviewing the confirmation. Deletion, unlike archival, starts device-side cleanup.
3. Open **Settings → Coding → Worktrees**, select the device and inspect each repository's worktrees and linked tasks.

| Worktree feature                   | Steps and effect                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| Worktree root                      | Edit the managed root and blur the field to save; this does not move the source repository        |
| Automatically delete old worktrees | Enable cleanup; read the confirmation when disabling it                                           |
| Automatic deletion limit           | Set retention count and press Enter or blur to save; only eligible worktrees are reclaimed        |
| Refresh, delete and restore        | Refresh device data; use the record's action after reviewing linked tasks and uncommitted changes |

Deleting a conversation under **Settings → Archived → Archived tasks** first accepts the request.
The owning device then removes its files and any managed worktree that no other task references
in the background. A task disappearing from the list does not mean disk cleanup has finished.

If background cleanup fails, the workbench shows an error and the archived page retains the reason
and restores the task so you can retry after fixing the problem. Worktree management records are
retained on failure. After restarting, the app resumes accepted cleanup that has not finished.
**Settings → Worktrees** also shows failed records and their errors.

A valid worktree is independent of the source directory used to create it. Removing that source
directory does not prevent cleanup. If Git metadata is damaged or repository identity cannot be
verified, cleanup preserves the directory and reports the reason so you can repair it and retry.

## Local device proxy

<!-- ui-source: dsh/ui-core-settings/src/ProxySettingsPage.tsx -->

Open **Settings → Personal → Proxy**, distinguish the local card from cloud-device cards, select a mode or edit the URL, and save that card. Saving local configuration does not update cloud devices. Cloud operations require a connection and corresponding permissions.

Under **Settings → Proxy**, the local device proxy has three modes:

- **Use system proxy** follows the system proxy or PAC configuration. When the system does not use
  a proxy for the current address, the page shows **Direct (system proxy not used)**.
- **Force direct** ignores the system proxy and connects directly to the target service.
- **Custom proxy** uses the HTTP, HTTPS, or SOCKS5 proxy URL entered by the user.

The status badge shows the saved mode, while **Current connection** shows the connection produced by
that mode. After saving a change, restart Codex when prompted. Running tasks are not interrupted
immediately; new chats use the new network settings. Local device proxy settings stay on the current
device and are not synced to cloud.

Local and cloud proxies load independently; local settings stay editable when cloud reads are slow or fail. Retry beside a failed local connection resolution only rereads it, without saving or restarting Codex. Failed saves retain the input and saved configuration. Cloud account changes retain local drafts while resetting cloud input and results. Saving new local proxy settings during a restart keeps the restart prompt visible after the earlier restart completes.

## Node.js execution environment

<!-- ui-source: dsh/ui-core-settings/src/ExecutionEnvironmentsSettingsPage.tsx -->

Open **Settings → Coding → Execution environments** and inspect each environment card's version, executable and readiness. On the Node.js card choose a custom executable or restore the built-in one; refresh Python detection on its card. Read card errors before retrying. This global preparation is distinct from initializing a project's repositories.

By default, the Wework desktop app uses the Node.js runtime included in Electron Helper for DSH,
Skills, MCP, and local executor child processes. It does not ship a second standalone Node.js
runtime. On macOS, these background processes reuse the Helper application identity, so creating a
conversation or running a Skill does not add another Node or Wework icon to the Dock.

Open **Settings → Execution environments** to inspect the active Node.js version and path. The
default is labeled **Built into Electron**. To use a specific version, select an existing Node.js
executable on the device; Wework labels it **Custom**. Restart Wework after selecting a custom
executable or restoring the built-in runtime so new DSH, Skill, MCP, and task processes receive the
updated environment.

## View app information

### Post-upgrade notice and release notes

If a version-notice card appears in the sidebar after an upgrade, open its version/new-features action to read **Wework release notes** and links. Close the dialog, press Esc or click its outside overlay to return. Dismissing the card neither uninstalls/rolls back the update nor performs an update check.

<a id="cloud-impersonation"></a>

### Switch identity

After signing in to Wegent, click your username or email at the left end of the status bar and choose **Switch identity** from **Account and settings**. Owners and maintainers can select the bot accounts they own or maintain. Administrators can also enter the start of a username in **Search by username prefix** and click **Search** to find any user. The current account and disabled accounts are unavailable for switching.

1. All signed-in users can create bot accounts. The creation form opens automatically if you have no accounts to switch to. Otherwise, click **Create bot account** below the list. Administrators can search for another active user and select **Create bot for user**. Enter a **Bot username** of 2 to 50 characters, such as `build-bot`. Check the owner and click **Create**.
2. Click **Impersonate** next to the target account. The title bar shows the active identity. Hover over the return button to see the original account. Local tasks remain available. Cloud actions and the embedded Wegent page in this window use the selected account’s permissions.
3. Click **Return to my account** at the top when finished. You must return before switching again. The temporary session ends on expiry or restart. **Log out** signs you out of both accounts.

**Manage ownership and maintainers**

Owners and administrators can select **Manage** next to a bot account. Enter the person's exact username, select **Find**, and check the account.

- Select **Add maintainer** to let the person switch to and use this bot. Maintainers cannot transfer ownership or manage other maintainers. Select **Remove** next to a maintainer to revoke access.
- Select **Transfer ownership**, check the bot and the new owner, then select **Confirm transfer**. The former owner loses access. Other maintainers keep their access. A recipient who was a maintainer becomes the sole owner. Administrator permissions are unchanged.

<a id="account-menu-quota-details"></a>

### Check model quota

The full desktop workspace fetches quota automatically when it’s ready. Find **Model quota** to the left of the coffee cup in the lower-right corner. It shows periods and remaining percentages by model or model group, with short progress bars when space allows. If you’re signed in to the cloud, it also shows your cloud balance.

If no figures are available, the icon remains visible. Hover over it for a hint. Click the summary or icon for details by period and any reset times the provider reports. Select **Refresh** for current figures. Missing percentages never appear as 0%.

If a refresh fails, a warning icon appears next to the last confirmed figures for that account. Open the quota details to see the error and try again. Switching accounts clears the previous account’s figures.

| Source | How to read the figures |
| --- | --- |
| Codex | Enable the local subscription and sign in with a ChatGPT account to see the remaining percentages for the account’s shared 5-hour and 7-day limits. If Codex reports independent limits for specific models, each group appears separately. Wework skips subscription quota requests when you use an API key. |
| Antigravity | Check each period’s remaining percentage by model group, such as **Gemini** or **Claude / GPT**. Sign in to an official account under **Settings → Coding → Coding tools** and keep the custom gateway disabled. |
| Wegent | Sign in to the cloud to see your balance. The details show the amount in yuan, and the status bar displays **¥** before the amount. |

You can also open the [Account and settings](./workbench.md#workspace-status-bar) menu and expand **Codex quota remaining**, **Antigravity quota remaining** or the cloud quota row. If loading fails, check the error message and retry.

<!-- ui-source: dsh/ui-core-settings/src/AboutSettingsPage.tsx -->

Under **Settings → Personal → About**, toggle **Automatic updates** and **Receive Beta updates**. The latter opts into prerelease updates; it does not immediately replace the running version. Check About for the actual version. Update, restart and diagnostic export retain their own confirmation flows.

Choose **About** from the [Account and settings](./workbench.md#workspace-status-bar) menu to view the app name, version, update channel, and project links.
The version shown in the About page is read from the running Electron application package metadata,
so it matches the version shown by the macOS **About Wework** system menu. Release builds that
inject a version through the Electron configuration use that value in both places.
On the About page, **Downloading update** shows the current download progress.
When an update is downloading from the same menu, its progress appears directly below **Check for updates**, separate from **About**.
Wework finishes downloading the update package before it asks to restart. No restart confirmation
appears while the download is in progress; the **Update and restart** confirmation appears only
when the update is ready to install. Canceling keeps the downloaded update available, so selecting
the update action again reopens the confirmation without downloading it again. When automatic
updates have already finished the download in the background, selecting the update action enters
the same restart-confirmation flow immediately.

If extraction, verification, or preparation fails, Wework opens **Application update failed**.
Use **Retry** or **Copy diagnostics**, or close the dialog and continue using the current version.

On Windows, the first startup after an in-app update has up to three minutes to complete.
After automatic rollback, the previous version shows **The new version failed to start. The previous version is running.**
You can copy diagnostics from the notice. If local data needs recovery, follow the recovery
window instructions before continuing. After installing over an existing copy, check **About**
on the first launch, after reopening via a shortcut, and after restarting Windows.

If Wework cannot read local settings at startup, it opens with defaults and preserves the
original file. Choose **Copy diagnostics** in the startup notice, follow its instructions, and
then reopen Wework.

On the startup recovery screen, **Repair startup** shows a confirmation for the detected failure.
For runtime failures, the confirmation offers to clear and rebuild the runtime and caches.
If `renderer-local-storage.json` is damaged, **Back up and restart** saves its original contents
in a sibling file with a `.corrupt-…` suffix and writes default local state. Interface settings
and layouts may reset, and you may need to sign in again. For permissions, unsupported file
versions, or other critical files, follow the recovery instructions and then choose **Restart**.

<!-- ui-source: dsh/ui-core-settings/src/KeyboardShortcutsSettingsPage.tsx -->

In **Settings → Personal → Shortcuts**, search for an action and click its binding or unset value. Press a new combination to save automatically; Esc cancels recording. Clear removes the binding; Reset restores its default. A duplicate combination may replace another action's binding, so inspect related actions after editing.

Common macOS shortcuts include:

| Action                 | Shortcut                  |
| ---------------------- | ------------------------- |
| Open Settings          | `Command+,`               |
| Toggle left sidebar    | `Command+B`               |
| Toggle right workspace | `Option+Command+B`        |
| Toggle bottom panel    | `Command+J`               |
| Back / Forward         | `Command+[` / `Command+]` |
| Select model           | `Control+Shift+M`         |
| Appshot                | `Command+Shift+2`         |

## Local harnesses

<a id="local-coding-harnesses"></a>

<!-- ui-source: dsh/ui-core-settings/src/HarnessSettingsPage.tsx -->

Open **Settings → Coding → Coding tools → Conversation tools**. Wework automatically detects Codex,
Claude Code, Antigravity, and OpenCode on this device. The desktop app uses its bundled Codex by default.
For other tools, install them in a standard location or add them to the `PATH` available to Wework.

If you see “Executable not detected,” check the buttons in the tool’s row. Reopening this page runs
detection again and preserves any path you set manually.

- If the saved Antigravity path no longer works, select **Edit**, then **Choose…** next to
  **Executable**. Select the new executable and click **Save**. If the form requires sign-in,
  select **Sign in to Antigravity** instead.
- If you’re setting up an Antigravity subscription for the first time, select **Configure**,
  choose the executable, and select **Sign in to Antigravity** in the form.
- If the row has no path settings, check the installation location and `PATH`, then reopen this page.

Hover over a detected tool’s connection status to see its executable path. Detection does not sign you
in, grant access, or change your billing method. To use OpenCode in conversations, select **Connect**
in its row to load the available models.

If Wework detected Antigravity, select **Sign in to Antigravity** directly in its row to use
subscription models. Wework opens your system browser. After you sign in, paste the displayed
authorization code in Settings and select **Finish sign-in**. Wework saves the configuration
when sign-in succeeds. Once the tool is available, select it in the conversation model picker.
Use **Cancel sign-in** to stop waiting.

On macOS, save a Gemini API key in the Antigravity App under **Settings → Models**. In Wework, choose **Subscription** or **App Key** under **Conversation tools → Antigravity**. App Key reads the key from Keychain and uses separate Gemini API billing. Check the requester if Keychain prompts for access.

Once both methods are configured, switch either way and send your next message in the same local Antigravity personal chat. The conversation keeps its context. Replies already in progress keep their original billing method. If the selected method is unavailable, Wework reports an error without charging the other method. Chats using Wework model interfaces are unaffected.

Wework reads the key from the local Keychain each turn. Replacing it takes effect on the next turn. Deleting it or denying access blocks this connection. **Edit → Remove** disconnects it from Wework and preserves the key in the App.

If a conversation reports that Antigravity requires sign-in, go to **Conversation tools → Antigravity → Edit → Sign in again**, then start a new conversation. Existing conversations remain bound to their original instance configuration and their history remains readable.

For other compatible tools, select **Add ACP tool**. Enter the instance name, executable, and one
default argument per line, then save. The executable receives those arguments directly. If the tool
requires sign-in, complete it with the tool and save the configuration again to recheck availability.
Use the model picker when starting a local conversation to choose the available instance and model. The permission menu shows which modes the tool can enforce.
Select **Edit** to change an instance or choose **Remove** and confirm. Conversation history remains readable after removal.

| Field             | Steps and effect                                                                                                  |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| Executable        | Leave blank for detection or select a local executable; restore automatic detection if needed                     |
| Permission mode   | For Claude Code, choose default, plan or the explicit permission-bypass option only after understanding its risks |
| Default arguments | Enter one argument per line; the application does not parse these through a shell                                 |
| Environment       | Enter one NAME=VALUE per line; saved on this device, not in chat                                                  |

The desktop app can launch an installed OpenCode, Claude Code, or Kimi Code executable as a local coding
harness. These switches apply to terminal sessions. For example, turning off Claude Code here
still allows you to use a configured Claude Code instance in the conversation model picker.
Under **Settings → Coding → Coding tools → Terminal coding tools**, you can:

- Enable or hide each harness. Only enabled harnesses that are detected successfully appear in
  the new-conversation runtime selector.
- Leave the executable field empty to search the desktop process `PATH` and the tool's common
  install locations, or provide an absolute path.
- Enter default arguments one per line. Wework passes them without shell parsing and appends the
  current prompt according to the selected harness protocol.
- Enter launch environment variables as one `NAME=VALUE` per line. These settings remain on the
  current device.
- Choose Claude Code's default, plan, or bypass permission mode. Bypass mode passes
  `--dangerously-skip-permissions` and should be used only in a controlled environment where its
  risks are understood.

Changes save automatically. Retry beside a detection error to detect again. If saving fails, the draft remains; use Retry beside the save error or edit again to save. Failed writes do not repeat automatically. Edits made during a write are retained when its earlier result arrives.

After entering a task in a local project or development worktree, open the runtime selector in
the composer to launch a harness. Wework passes the complete prompt according to the selected
tool's CLI protocol and runs the process in the current workspace through a local PTY. The
interactive terminal appears in the center while the title bar, right workspace, and bottom panel
remain available. The right and bottom panels can create additional harness sessions for the same
workspace through a picker instead of exposing every installed tool inline. The primary session
can be switched but not closed from a panel; additional sessions can be closed explicitly. A
session created from the right workspace opens directly as a right-side tab without replacing the
central primary session. A session created from the bottom panel keeps the central additional-session
behavior. The creation dialog selects both the harness and the model for that session and starts it
only after **Create session** is confirmed.

Kimi Code starts as an interactive TUI. When the terminal attaches, Wework injects the first task
through bracketed paste instead of using the one-shot `--prompt` mode, so the same terminal remains
available for follow-up messages after the first turn completes.

Session metadata, selected model, plugin sources, workspace, and native harness session identity
remain on the current device. Reloading the main WebView or restarting Wework keeps sessions under
their project. Reopening one uses the native continue or resume mechanism of OpenCode, Claude Code,
or Kimi Code and restores bounded terminal scrollback. Explicitly closing a session terminates its
process and removes the persisted record.

Wework resumes a session only in the original workspace recorded when it was created. If that
directory or temporary worktree has been removed, Wework reports that the original workspace is
missing instead of launching the session in another directory. Restore the original workspace or
create a new harness session in the current workspace.

After selecting OpenCode, Claude Code, or Kimi Code, the ordinary Codex model picker is replaced by
the harness model picker. Its default is **Don't specify a model**: Wework does not pass a
`--model` argument, model proxy endpoint, or model credential, so the tool reads its own native
configuration. You can instead explicitly select a local model interface from
**Settings → Models** or a public, personal, or group model available through the connected Wegent
account. That choice is persisted for the harness and replaces any `--model` or `-m` value from its
default arguments. When an additional session is created from the right or bottom panel, the dialog
starts with that persisted default, but changing the model there applies only to the new session and
does not overwrite the harness default.

Only an explicitly selected Wework model connects the harness to the Anthropic
Messages-compatible loopback route exposed by the executor. The child process then receives a
fixed local model alias and non-privileged placeholder credentials. Provider keys, cloud login
tokens, model resource identity, and the configured local HTTP/SOCKS proxy remain inside the
executor. The executor converts Messages requests as peer adapters to Anthropic Messages, OpenAI
Responses, or OpenAI Chat Completions according to the selected model. Native Anthropic upstream
requests and responses preserve their original fields. Closing or exiting a harness unregisters
its route; abandoned routes expire after an idle timeout.

OpenCode, Claude Code, and
Kimi Code load Agent Plugins-standard Skills and MCP servers from the Wework plugins selected for
the task. They also connect automatically to the `wework_browser` MCP server so they can operate
the Wework built-in browser through controlled tools. Plugin data is isolated by plugin and reused
when a session resumes. Codex-only side-conversation flows are not exposed in harness sessions.

## Model availability

See [Model settings](./user-guide/model-settings.md#model-controls) for individual add, edit, test, vision-sidecar and Catalog controls.

**My Codex** shows official Codex models only when the current device has a configured
`auth.json`. Without that file, the group is omitted from the model picker; provider models,
local custom models, and cloud models remain available according to their own configuration. If
no source provides a model, the picker displays **No models available**.

## Editing a Codex model Catalog

Under **Settings → Models → Codex models**, expand a provider and select **Edit Catalog** for a
GPT/Codex model in the current list. The structured editor covers the context window, description,
reasoning levels, default reasoning level, parallel tool calls, input modalities, base
instructions, and advanced model capabilities. The model identifier and provider are read-only,
and this editor does not add, remove, or reorder models.

Changes stay in the current device's Executor Home. The executor stores only fields that differ
from the current base Catalog and builds the effective Catalog in this order: upstream Catalog,
Wework built-in configuration, user overrides, then vision-proxy derivation. Fields the user did
not override therefore continue to follow later Codex or Wework updates.

After saving, the model is marked **Customized**. Wework silently restarts the Codex app-server
when no task is active. If tasks are running, Wework asks whether to restart immediately; choosing
to restart later marks the model as **Waiting for executor restart** until the restart completes.
Selecting **Restore defaults** removes the complete user override for that model and returns to the
base Catalog supplied by the current version.

## Friendly titles

Under **Settings → General → AI assistance**, enable **Use friendly titles**. For **Title model**, select **Use the task model when supported** or choose a model that supports standalone text generation. Wework
then generates a concise title asynchronously for each new task. Creation never waits for that
model: the task starts with the original user-provided title, and its display name is replaced
when generation finishes with a brief shimmer.

Title generation uses a separate lightweight model call. It does not add a message to the task
conversation or change the main task's running, completed, or failed state. A manually renamed
task is not overwritten later. If generation fails, the original title remains and the task still
starts normally.

Ordinary new tasks are standalone by default. Opening a project task earlier does not
automatically add a new task to a remote project or board. Wework synchronizes only tasks that
were explicitly linked to a project space; after friendly-title generation, those local or cloud
board items receive the updated title.

## Custom Codex models

In **Settings → Models**, click **Add models**, choose a provider, and configure its connection and models in the same form. Save once to make the models available in tasks. Wework includes profiles for Kimi Coding, the Kimi API Platform, DeepSeek, GLM, and MiniMax. After entering the corresponding platform API key, Wework discovers available models through the provider's model-list endpoint. Each profile supplies its connection URL, API protocol, tool mode, and known model context windows; the Kimi API Platform profile uses the China-region `api.moonshot.cn` endpoint. MiniMax has separate **China mainland** and **Global** entries, and the selected region must match the platform that issued the Token Plan key. Both entries use the recommended Anthropic-compatible API and the `X-Api-Key` header for model discovery. Kimi Coding K3 automatically uses the built-in Codex Catalog profile with a 256K context window and `low` default reasoning effort.

One provider configuration can contain multiple models. Each model item has its own model selection, display name, vision proxy, enabled state, and connection test, while all items share the provider-level API key, group, and technical configuration. Use **Fetch models** to load candidates from the current connection, then select models, or use **Add model manually** to enter an upstream model ID. Discovery does not save the form. A model item's **Test** action tests only that selected model. After saving, every item appears as an independent choice in the model picker.

Local custom APIs and cloud Responses models default to ordinary function-tool conversion, independently of provider profile IDs or model names. Existing configurations without tool capability fields use the same defaults. Native custom tools, namespaces/tool search, or full passthrough require explicit selection.

Responses connection tests also validate tool-call arguments. Missing arguments, invalid JSON, or arguments that do not satisfy the probe fail the test; retry from the same editor after correcting the problem.

When continuing an existing Codex conversation, the Wework model proxy removes Responses tool-call item IDs whose prefix identifies a different call type, such as a custom tool call with an `fc_` ID. The original `call_id` still pairs each tool call with its result.

The DeepSeek profile uses the native Responses API and exposes `deepseek-v4-flash` and `deepseek-v4-pro`, the models currently available for Codex. Both use a 1,048,576-token context window, `high` default reasoning effort, and live Web Search. DeepSeek accepts only `apply_patch` as a custom tool, so Wework retains Code Mode while translating `exec` and freeform tools into function tools at the API boundary and restoring native tool calls from responses. The connection test verifies function-tool calling. Existing configurations without an explicit native-tool selection use the same portable adaptation without re-adding models; legacy Wework-managed Chat Completions configurations still migrate to the Responses API. The current catalog declares text input and disables image generation, so image generation and image understanding are not presented as supported capabilities for this profile.

A text-only model can explicitly reference another model that declares image input as its vision proxy. Local-model references are maintained in Wework's local model settings. Cloud-model references must be configured in the Wegent web administration UI; Wework only consumes the `visionSidecarModel` reference returned by the Backend, does not provide cloud-model editing, and never selects a default vision model automatically. Before the primary request, Wework asks the vision model to describe each image and replaces `input_image` with the description text. With a configured proxy, executor generically derives a vision catalog from the current base catalog, so any text model preserves its reasoning, tool, context, and compaction capabilities. Without an explicit reference, the model remains text-only and makes no additional model call. Original media reaches only the vision model and never the text-only primary model. Vision proxies support OpenAI Responses, OpenAI Chat Completions, and Anthropic Messages endpoints. Each turn describes at most eight distinct images, accepts images up to 20 MB, and injects an explicit error message when description fails. Remote vision endpoints must use HTTPS; only `localhost` and loopback IP addresses may use HTTP, and vision requests do not follow redirects so credentials cannot be forwarded to an unauthorized destination.

Each custom model has an optional **Group** field that controls how it appears in the model picker. Kimi Coding defaults this field to **Kimi**, but users can edit or clear it. Models without a group appear under **Custom models**.

Choose **Custom** to configure an OpenAI Responses, Chat Completions, or Anthropic Messages-compatible endpoint. Model capabilities use structured controls instead of raw Catalog JSON:

- One context-window field drives both runtime and Catalog configuration.
- Reasoning levels, input modalities, and boolean capabilities use presets or checkboxes.
- Base instructions start from the Codex GPT profile and can be edited in a dedicated section.
- Less common fields are grouped under **Advanced model capabilities** into **Responses and tools**, **Catalog metadata**, and **Prompt templates**.

The same Codex app-server reads the custom Catalog for the current device. When no task is running, saving a model silently restarts that app-server. When tasks are active, Wework asks whether to restart immediately. Choosing to restart later marks the model as **Waiting for executor restart** and keeps it out of the model picker until the restart completes.

Local project files remain in their project folders. Local preferences, model configurations, and conversations stay on the current device. Cloud requests and configuration are sent to the connected service only when you use cloud capabilities.

Codex credentials participate in cloud synchronization only after an explicit upload or import. Protect remote-device commands, Git tokens, and model API keys as credentials.

## Appearance controls

<!-- ui-source: dsh/ui-core-settings/src/AppearanceSettingsPage.tsx -->

Open **Settings → Personal → Appearance**. Changes stay on this device. **Reset** at the top restores appearance defaults; consider whether you want to keep custom values first.

| Feature                                  | Steps and result                                                                                                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Theme                                    | Select light, dark or system                                                                                                                                                                                       |
| Light theme, Dark theme                  | Defaults to the original Wework palette, alongside all 29 names from the installed ChatGPT Desktop, including Tokyo Night: 30 names and 46 light/dark variants in total; system mode uses the corresponding choice |
| Accent, Contrast                         | Choose a color or move the slider to adjust emphasis and contrast                                                                                                                                                  |
| Restore theme accent                     | After customizing the accent, click Restore to use the current light/dark theme's accent again; fonts and background images remain unchanged                                                                       |
| Subagent avatars                         | Choose **Robot**, **Yellow duck**, or an imported theme. The conversation summary, subagent graph, and detail panel update immediately. This device remembers your choice. Reset restores Yellow duck. |
| Translucent sidebar                      | Toggle transparency; system and window background affect the result                                                                                                                                                |
| Use different light and dark backgrounds | Enable to configure each mode separately; disable for a shared background                                                                                                                                          |
| Background visibility, Background blur | After selecting an image, use the sliders to set visibility (0–100) and blur radius (0–20px); unavailable until an image is selected |
| Background image                         | Select or remove an image on the relevant mode card; adjust visibility and blur and choose main, sidebar or top-bar regions                                                                                        |
| UI font, UI font size                    | Enter the interface font and adjust its size                                                                                                                                                                       |
| Code font, Code font size                | Set the font and size for code/monospace content separately                                                                                                                                                        |

**Import subagent avatars**

1. In the desktop app, open **Settings → Personal → Appearance → Subagent avatars**. Open **Theme packs** next to the avatar selector. In narrow windows, use **…** with the **Manage avatar theme packs** tooltip. Select **Import ZIP** for an archive or **Import folder** for a directory containing `manifest.json`.
2. Preview the leader and members and select **Import**. Confirm **Replace theme** to update a theme with the same name.
3. The list refreshes automatically. Choose the new theme from the menu to use it. **Theme packs → Refresh** reads installed themes on this device. Reimport the package after editing the source files.

Choose **Yellow duck** or **Robot** under **Subagent avatars**, open **Theme packs** and select **Export Yellow duck** or **Export Robot**. Unzip the package, edit the manifest and artwork, rename the theme and import your copy. The built-in themes stay available. The duck hatches, the robot powers on, and the animated cat template peeks out of a box. The duck leader wears a red scarf. Sibling ducks draw from eight looks in shuffled batches and keep their accessories through completion.

In **Theme packs**, select **Download static template** for static artwork or **Download animated template** for a sprite sheet. New members play the selected theme’s start and work sequences. See [how to make a theme](./component-library.md#customize-subagent-avatars). Reset keeps installed themes. **Theme packs → Remove theme** deletes the selected local copy and switches to Yellow duck. The source files stay in place.

The original Wework palette uses a white light background, a `#181818` dark background and a `#2563eb` blue accent.
New preferences, migration from legacy default palettes and Reset select Wework. Changing the default does not overwrite saved named themes or custom color edits.

Named themes cover application interfaces, menus, detached windows, code, terminals and visualizations.
Startup flow and startup colors follow upstream, and remote Wegent Agent content retains its own theme.
Reselecting a palette resets its color overrides; the light and dark choices remain independent.

## Context and default instructions

<!-- ui-source: dsh/ui-core-settings/src/ContextSettingsPage.tsx -->
<!-- ui-source: dsh/ui-core-settings/src/CodexPersonalitySettings.tsx -->

Open **Settings → Personal → Context**:

| Feature                                 | Steps and scope                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Inject Terminal information             | Toggle terminal context inclusion; does not itself authorize command execution                                                 |
| Context compaction threshold            | Enter a percentage and blur the field or press Enter; controls the manual-compaction indicator, not automatic model compaction |
| Interaction style (Codex personality)                       | Open the selector and choose a reply style                                                                                     |
| Default stand-in supervision principles | With experimental features enabled, edit and save; not a project permission policy                                             |
| Wework instructions                     | Edit the text and save; unsaved text is not applied and instructions cannot override application permissions or security rules |

<a id="hooks-controls"></a>

## Quick phrases, Runtime and Hooks

<!-- ui-source: dsh/ui-core-settings/src/QuickPhrasesSettingsPage.tsx -->
<!-- ui-source: dsh/ui-core-settings/src/RuntimeSettingsPage.tsx -->
<!-- ui-source: dsh/ui-core-settings/src/HooksSettingsPage.tsx -->

| Entry                                | Features and steps                                                                                                               | Limits                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Settings → Personal → Quick phrases  | Create, edit, reorder or delete phrases; select one in the task composer, review and send                                        | Inserting a phrase does not execute a task                                  |
| Settings → Personal → Runtime        | Create a named configuration with device and model; choose an existing Runtime for project defaults; delete with the row action  | A reusable execution configuration, not a Node.js version                   |
| Settings → Coding → Hooks → Add Hook | Set plugin ID, name, version, event, matcher, command, Windows command, timeout, asynchronous execution and status message; save | Lifecycle events always run asynchronously; configure trusted commands      |
| Settings → Coding → Hooks → Import   | Select a local Hook directory and inspect health after import                                                                    | Fix invalid configuration or missing commands first                         |
| Hook row                             | Enable/disable, edit, delete, reveal its folder or test and inspect the last result                                              | Testing actually executes the command, rather than merely validating syntax |

In the Runtime creation form, **Device** identifies where the task runs and **Model** selects the model it uses.

Runtime profiles, project defaults, and devices load independently; models load when you open the create dialog. Use Retry beside a failed section to reload that data while retaining other sections and form drafts. A successful save closes the create dialog; if the following list refresh fails, retrying only reloads data and does not create another Runtime.

Choose `PostToolUse`, `TurnStarted`, `TurnCompleted` or `ExecutionCompleted`. Tool events match tool names; lifecycle events match status, with `.*` accepting every status. Lifecycle commands always run in the background without making the main agent wait.

To record Git changes, import `executor/examples/hooks/turn-diff-logger`. Logs default to `~/.wegent/logs/turn-diff/records/<event-digest>/`: `record.json` contains metadata and checksums, `files.jsonl` contains file statistics, and `diff.patch` contains the complete difference. Change the destination in the plugin's `config.json`; it must be outside the repository. The test button validates lifecycle input without creating change logs.

The script owns all Git capture. Its initial snapshot is an internal comparison baseline and never produces a full repository log. Asynchronous snapshot boundaries can miss early writes or combine adjacent turns. Child agents and Shell writes in the same workspace are included. Non-Git directories produce no capture logs.

<a id="computer-use-controls"></a>

## Appshots and computer use

<!-- ui-source: dsh/ui-core-settings/src/AppshotsSettingsPage.tsx -->
<!-- ui-source: dsh/ui-core-settings/src/ComputerUseSettingsPage.tsx -->

| Entry and feature                                             | Steps and result                                                                    | Conditions or risks                                                     |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Settings → Integrations → Appshots → Shortcut                 | Record or clear a snapshot binding; invoke it to capture the foreground application | Separate from browser screenshots                                       |
| Appshots → Screen recording access / Accessibility access     | Inspect status, open OS settings, grant access and return                           | Users complete OS authorization; accessibility reads window information |
| Appshots → Appshot destination                                | Inspect the automatic destination: the current Wework composer                      | A status display, not an arbitrary folder picker                        |
| Appshots → Play sound                                         | Toggle the successful-capture sound                                                 | Disabled while unsupported, loading or saving                           |
| Settings → Integrations → Computer use → Enable computer use | Allow local Codex conversations to control desktop apps | Mac requires macOS 13 or later |
| Computer use → Action approval | See which actions need your approval | Ordinary clicks and typing follow the Codex task’s review settings. On Mac and Windows, you also confirm each detected sensitive action |
| Computer use → Allowed apps → Revoke | Remove an Always allow grant. WeWork asks again on next access | Mac and Windows. Revoking access stops the current action. Completed changes remain in place |
| Computer use → Background only | Enabled by default. Input stops if the window cannot accept it in the background | Turn off between actions to allow explicit foreground requests. Write approval still applies |
| Computer use → Picture-in-picture preview | A floating preview follows the target window. Drag the header to move it or collapse it to stop capturing | Enabled by default. Only status is shown if isolated pixels are unavailable. Restarting or re-enabling computer use resets both switches to on |
| Computer use → Set up permissions | Click Allow to open the corresponding macOS pane and guide. Use Copy Path in the setup dialog to copy the app path using the keyboard | Mac only. You can also click Request permissions in the Permission guide. To review an existing grant, use Open System Settings |
| Computer use → Window capture → Test preview | Check foreground and background capture of the current WeWork window | Mac only. Enable preview, grant both permissions and wait until computer use is idle. macOS may ask for separate direct capture consent |
| Computer use → Windows capabilities → Run check | Check the driver’s reported background input modes and capture the current WeWork window | Windows only. Enable preview and wait until computer use is idle. Both platforms discard test images without saving them or sending them to the model |
| Main window or picture-in-picture → Take over | Pause desktop control for all local conversations and wait for the current action to settle | Choose Resume computer use in the main window or Computer use settings. Check for effects of dispatched actions. Resuming never retries them |

### Mac system permissions

1. Enable computer use. If access is missing, click **Set up permissions**, check the app name, and click **Allow** beside the permission you want to set up. To use the macOS prompts, choose **Request permissions** in the **Permission guide**.
2. If access is already granted, click **Done** to close the guide. No need to add the app again. Development builds may appear as Electron. If you have several copies, click **Show in Finder** in the guide to identify the running copy.
3. On macOS 27.3 and later, open **System & App Protection Override** and click ⓘ next to the app to change which apps it can control. To add it, click **+** below the list and select the running copy under **Recently Requested**. If it's missing, click **+ → Choose App…**. On macOS 13 through 26, turn on the switch in **Accessibility**. On 27.0 through 27.2, follow the **Device Control and Data Access** prompt.
4. Enable **Screen recording access** for the same copy of WeWork. Reopen the app if prompted. WeWork checks permissions when you return. Click **Test preview**. If only foreground capture succeeds, check Screen Recording for this copy of the app and look for a separate macOS direct capture prompt.

**Can't find the running app?** Click **+** below the list and authenticate in macOS if prompted. When the file picker opens, drag the app from step 3 into the file list and click **Add**. If the drop fails, click the **Copy Path** icon beside the app. In the file picker, press ⇧⌘G, paste the app path with ⌘V, press Return and confirm. Use the back arrow to return to WeWork.

### Windows capabilities

1. Enable computer use, keep the main WeWork window in front and click **Run check**. The check captures only this window and checks whether the driver lists background clicks, typing and key presses. It sends no input. Individual apps, especially elevated or protected windows, may still reject background actions.
2. To use the foreground, wait until the current action finishes, turn off **Background only** and click **Allow foreground control**. WeWork may switch windows, move the pointer or use your keyboard. Keep the target window visible on the current desktop and avoid using the mouse and keyboard during actions. **Cancel** keeps background-only mode on.

### App access on Mac and Windows

1. Enable computer use and grant any required system permissions. Continue the original conversation. Computer tools load when a conversation starts or resumes. An active turn does not acquire new tools midway through execution.
2. The first time a task uses an app, return to the main WeWork window. Check the app name, path and action on the card at the top center. Choose **Cancel** to stop, **Allow once** for this tool call or **Always allow** to let future local tasks use the same copy of the app. Listing apps or windows requires no individual grants. Scripts and batches require separate access for each app.
3. Click **Revoke** under **Settings → Integrations → Computer use → Allowed apps** to require approval on the next access. Moving or updating an app also triggers a new prompt if its identity changes. Disabling computer use immediately stops the bridge and keeps saved app grants. After re-enabling, existing tools use the new bridge authorization on their next call.

**Why am I still asked after choosing Always allow?**

- **How the app opens.** On Mac, WeWork can reuse your approval when it identifies the same app by name, bundle ID or full path. For example, an approved copy of Safari can open ordinary HTTP or HTTPS links. Windows requires a direct launch by full `.exe` path. Launches with extra arguments, other URL schemes or files require one-time approval, as do full desktop and clipboard access.
- **What the task does.** Ordinary clicks and typing follow the Codex task’s AI or manual review setting. On Mac and Windows, WeWork also asks you to confirm when it detects a send, deletion or payment, or when the consequences are unclear. Review the target and consequences yourself, as WeWork may miss some risks.

## Narrow-window settings

<!-- ui-source: src/components/settings/MobileSettingsPage.tsx -->

Use the settings list to enter General, Appearance, Models or another page, then return to choose a different item. Desktop-only entries still depend on the actual platform. Do not locate narrow-window controls by desktop-sidebar coordinates.

## Automatic storage cleanup

Wework maintains regenerable data that it owns in the background, without requiring a manual cleanup action:

- Managed worktrees are stored under `workspace/worktrees` in Executor Home by default. When **Automatically delete old worktrees** is enabled, Wework keeps the configured newest count and selects only older worktrees linked exclusively to archived tasks. It creates a Git snapshot before removal so the worktree remains restorable.
- Running tasks do not pause cleanup globally. Wework processes one worktree per batch with a 30-second delay between batches, while protecting the worktree used by a running task, recently updated worktrees, and worktrees from the same Git repository as a running task.
- Feedback staging files and embedded-browser screenshots become eligible after 24 hours. Wework logs become eligible after 14 days. The desktop app starts checking five minutes after launch, repeats every 30 minutes, and removes at most 20 files from each directory per pass.
- Isolated development runtime directories become eligible after 14 days. Each running instance protects its directory with a file lock; maintenance removes only stopped instances and deletes at most two instance directories per pass.

Temporary-file and log maintenance processes only direct regular-file children of known Wework directories. Isolated-runtime maintenance processes only stopped, validly named direct instance directories under `app-runtime`. Every deletion target must be an expanded absolute path. Paths containing environment-variable placeholders, starting with `~`, containing parent-directory traversal, or traversing symbolic links are rejected, and current-process logs and all active instances are protected. A validation or deletion failure for one target is skipped without blocking tasks or maintenance of other directories.
