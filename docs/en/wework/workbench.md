---
sidebar_position: 5
---

# Coding workbench

On macOS, hold `⌘` briefly to reveal numbers with the `⌘` symbol at the trailing time position of each row in the left sidebar (on Windows, hold `Ctrl` to reveal `Ctrl+` numbers); task titles stay in place, and quick modifier taps do not reveal numbers. Press `⌘1` through `⌘9` to open the corresponding task. Use `⌘⇧1` through `⌘⇧9` to select a top tab by position, or `⌘⇧[` and `⌘⇧]` to move to the previous or next available tab. Positions start at 1 and follow the displayed order.

<a id="workspace-controls"></a>

<!-- ui-source: dsh/ui-core-apps/src/app-surface.tsx -->
<!-- ui-source: src/pages/PopoutWorkbenchPage.tsx -->

## Startup animation

The startup logo has a left-to-right light sweep. The light band fully exits before a brief pause and the next pass, keeping the same base color across the loop boundary. The sweep is disabled when the system's reduced-motion preference is enabled.

## Application menu

macOS uses the system menu bar. The frameless Windows and Linux windows show an application-menu button at the left of the title bar (also reachable with `Alt+F` or `F10`).

The menu contains only unambiguous, genuinely useful items: Application (About, Settings, Clean up component cache, Services, Hide, Quit; About opens the in-app About page), Edit (undo, redo, cut, copy, paste, select all), File (new task tab, new project space tab, close workspace tab), Work (Tasks, Project spaces, Plugins, Scheduled, Applications), View (Search tasks, toggle sidebar/side panel/terminal, toggle full screen, font size), Window (Minimize, Close window, Show main window), and Help (GitHub project, report an issue, developer tools; report an issue opens the in-app feedback dialog).

**Clean up component cache** measures the managed component copies that the installed version no longer uses, shows how many copies and how much space that is, and removes them only after you confirm. It is always visible and reports the space it actually reclaimed. Conversations, sign-in state, settings and project files are never part of that cache, so they are unaffected; when nothing is reclaimable it says so instead of prompting. The app also reclaims these copies on its own as it updates, so this entry is only needed to recover space without waiting for an update.

### Managing local storage

Open **Settings → Archived → Archived tasks** to restore or delete conversations. In **Settings → Coding → Worktrees**, review linked tasks, configure automatic removal or delete worktrees manually. Check for uncommitted changes first. The component cache preview measures managed components only. It does not report total usage under `~/.wegent`.

The desktop executor starts background maintenance one minute after launch and waits one day between passes. It compares older managed plugin archives in batches and removes unreferenced copies only when their contents and permissions match a retained copy. Temporary clones, marketplace backups, transcript restore staging directories and empty queue scratch files expire after 14 days. Temporary build directories in the default workspace must contain only one Cargo cache and optional log files. Cleanup requires a valid cache tag, expired build metadata and available build locks. Projects, archived conversations and worktrees do not expire under this policy.

Menu items follow the current workbench state: when an action is not available on the current surface — for example there is no closable tab, or the active surface is not a task workspace — the item is hidden instead of remaining as a clickable entry that does nothing. Menu actions reuse the controls that already exist in the interface; they never introduce a second navigation path.

The Developer tools submenu also offers a **Process Explorer**. It opens a separate window that shows a collapsible tree grouped by the object that owns each process: the application, its windows (including embedded browser views), local runtimes (core runtime, executor, workbench runtimes, plugin development, and their children), and Chromium helpers. Each row shows the process name, process ID, CPU, memory, and uptime; selecting a row shows its launch details in the footer. Column widths can be adjusted by dragging a header edge and reset by double-clicking it. A filter matches names, PIDs, and launch details. The selected row detail is shown in full in the footer, can be scrolled when long, and can be copied with a small icon; there is no diagnostics export. The window follows the current WeWork language and theme, and can be pinned on top. The explorer is read-only and never terminates a process; a full WeWork restart remains the reliable recovery path.

Process attribution and collection have the following limits:

- Tabs in the main window share a renderer process, so its memory cannot be split by tab. Independent workbench runtimes can be attributed to their tabs.
- Executor children are grouped under the executor, without mapping them to individual tasks. Orphaned processes from a previous launch that have left the current process tree are outside the collection scope.
- The explorer does not start periodic process collection until its window opens, although the application still loads the related modules and initializes the collection service. The open window refreshes every two seconds, including while minimized. Closing it stops periodic refreshes; an outstanding collection may still finish.

<a id="workspace-top-tabs"></a>

## Use top-level tabs

Expand the desktop sidebar. Pending work appears beside the sidebar toggle in the window bar. The row below shows **WeWork** and **Workbenches** on the left, with a magnifying glass and **…** (More tools) on the right. These buttons stay in place across all four views. Click the magnifying glass to search conversations in **Task**, **Assistants** or **Pending**, or to find issues in **Collaboration**.

The tabs below the title are **Task**, **Assistants**, **Collaboration** and **Pending**. An underline marks the current view. Narrow sidebars replace labels with icons. Badges count unread tasks, unread assistant messages, unread assignments and unread pending items. Only positive counts appear, capped at **99+**. Task, Assistants and Collaboration restore your last page. Pending starts with the highest-priority item.

**Task** counts each unread task once. A collapsed project shows its own unread count. Click the arrow next to **New task** and choose **Filter by priority** to find unread tasks, including those in collapsed projects or behind **Show more**. Opening an unread task reduces the count. Hidden projects and filtered-out offline tasks are excluded.

Right-click any of the four sidebar tabs. The only command is **Mark all read**, disabled when the tab has no unread items. Choosing it keeps your current page and the other tabs’ counts unchanged.

- **Task** and **Assistants** mark the tasks or direct assistant messages counted by that tab as read.
- **Collaboration** and **Pending** clear the badge on the tab you chose. It then counts only newly assigned issues or new pending items. WeWork saves this read state per account on this device. Issue assignments, pending items and approval status stay unchanged.

In **Task** or **Collaboration**, click **New task** or **New issue** below the tabs. In **Assistants**, select **More tools → Delegate work**. Enter the details on the right. Select a list item to return to existing work.

In **Task**, the button next to **New task** has two parts. Click the icon on the left to run the current action or the arrow on the right to open **Task views**. The three-line filter icon indicates **Filter by priority**. In any main view, use **More tools** to open **Plugins**, **Applications** or **Cloud work**.

In **Assistants**, click **Scheduled** just before **+** in the **Personal assistants** heading. The list groups schedules by assistant and shows independent tasks under **Independent schedules**. New schedules use the selection in the filter. When viewing all schedules, new schedules and templates default to your current connected personal assistant. To configure a task yourself, select **Custom task** at the bottom of **Run by**. Existing schedules keep their original assignments and stay enabled or paused as before.

Select a personal assistant and click **Schedule** in the right pane header to manage its events. To create one, click **Schedule** beside the composer. Your draft stays in the chat when you return. Team chats do not have these two actions.

If the **WeWork** title is hidden in a narrow window, expand the sidebar. In **Collaboration**, open **Collaboration navigation** to reach the menu. In pending item details, click **Back to list** to see the title and menu.

In **Collaboration**, **My work**, **Projects**, **Agents** and the groups scroll together. The views and actions at the top and the [status bar](#workspace-status-bar) at the bottom of the window remain visible. Expand the right pane to switch between the assistant and open issues in its header.

<a id="panel-tabs"></a>

In the right workspace, bottom terminal or Collaboration right pane, click the tab label to switch views. Hover over a closable tab or focus it with the keyboard to reveal **×** in place of its leading icon. Click **×** to close the tab. On touchscreens and in narrow windows, **×** stays visible on the right. Pinned tabs have no close button.

Press `⌘W` on macOS or `Ctrl+W` on Windows to close one layer at a time. A focused dialog gets the first chance to close. When the right workspace is open, the shortcut closes its active tab even if the cursor is in the conversation or bottom terminal. The tab to its right becomes active, or the one to its left if there is no tab to the right. Closing the last tab or using the shortcut in the launcher hides the right workspace.

With the right workspace hidden and the bottom terminal open, the shortcut ends the active terminal session just like clicking **×** on its tab. This can interrupt a running command. Other terminals keep running. Closing the last terminal hides the bottom panel.

With both panels hidden, the shortcut closes an extra unpinned tab. In the main window, if the Tasks tab is pinned or is the only tab, pressing the shortcut in a single-pane conversation returns you to New chat and keeps your history. Press it again to close the window just like clicking **×**. Your settings determine whether Wework stays in the tray or quits.

On Linux, `Ctrl+W` closes the active unpinned top-level tab without first dismissing a dialog or closing a workspace panel.

The Tasks sidebar no longer includes Cross-device history. Updating Wework also removes any pinned Cross-device history tab from the top tab bar.

In narrow windows, the strip reveals the current tab and fits each tab within the available width. Mobile tabs, new-tab, notification and feedback controls provide targets of at least 44px; empty workspace action slots leave their width available to tabs. Arrow keys, Home and End move focus; Enter or Space activates the focused tab. Moving focus does not automatically open a sign-in flow.

On Windows and Linux, the mobile layout places workspace tabs below the window action bar. The application menu and window controls stay at the top. Notifications and feedback are in the status bar at the bottom.

Hold `⌘` on macOS or `Ctrl` on Windows or Linux and click a view, task or assistant in the left sidebar to open it in a separate top tab. The original page stays open. You can also use this shortcut on an issue in **My work**, a project list or a board. In **Pending**, it opens the source task or issue. If the destination is already open in another separate tab, WeWork switches to it. You can also right-click an individual task, assistant or issue and choose **Open in new tab** or **Open in new window**.

To open a project in a new tab or window, switch to **Collaboration** and use the same shortcut or right-click menu on a project in the sidebar. In the **Task** sidebar, holding the modifier key while clicking a project name only expands or collapses its task group.

After opening a page in a new tab, select its tab above the right pane to return to that page. Select **Main window** to return to the main views.

Select **Workbenches** at the upper left to [open or manage custom workbenches on this computer](./plugins-and-skills.md#smart-apps). Choosing an open workbench returns you to its existing tab. When the sidebar is collapsed, the button moves beside the sidebar toggle.

Click **+** (Open new tab) in the top bar to choose **Task**, **Collaboration**, **Wegent**, **Needs your input**, or an available tool or extension page. In both the main window and detached windows, you can also choose a local workbench from the **+** menu. Select the same workbench again to [open its home page in a new tab](./plugins-and-skills.md#smart-app-tabs).

With only the main workspace open, the right pane shows the current title. Opening an additional page shows the **Main window** tab and the additional page in that same row, alongside the page actions. Tabs fit their labels. The tab strip starts in the same place when you switch tabs or collapse the sidebar. Select a tab to switch pages or click **×** to close an unpinned tab. Closing the last extra tab restores the title. A pin marks a fixed tab.

The main window restores extra tabs in the order shown in **Settings → General → Fixed tabs** and displays the page selected under **Open on startup**. Each tab independently retains conversations, drafts, projects and routes; switching does not synchronize another tab's content.

Drag top tabs to reorder them. Right-click for **Pin/Unpin tab**, **Close other tabs** or a separate window. Manage fixed items and startup in General settings. Check unsent work and task state before closing other tabs; closing a page is not cancellation of a persistent goal.

Task and Workspace tabs retain their mounted interface while they are in the background instead of recreating it whenever the user returns. Unsent drafts, the selected project, board routes, and panel state therefore restore immediately, and background tabs do not restart the workbench runtime. The first Task workbench centrally prewarms the Codex app catalog needed by composers; mounting a composer or switching tabs does not request the catalog again. A Workspace board loads task-composer model and skill catalogs on demand only when the user creates a runtime task from an issue, avoiding the complete Task-workbench startup cost during ordinary board browsing.

When many tabs are open, the tab list scrolls horizontally while **+** remains visible.

To move an existing independent tab, right-click that tab in the top tab bar and choose **Open in new window**. The tab leaves the original window and keeps its state as the only tab in the new window. If the new window fails to open, the original tab stays in place.

On macOS, after switching to another app, clicking the Wework icon in the Dock returns to the most recently used workbench window, including a separate tab window. If that window has closed, Wework returns to the main window.

In a separate window, right-click a tab and choose **Move to main window** to return it with its current page and unsent draft. Fixed tabs remain fixed and restore in the main window after restarting. Moving the last tab closes the separate window; a window with other tabs stays open. If the main window cannot accept the tab, it remains in the separate window.

New Smart app tabs in the main window start with the sidebar collapsed. Click **Expand sidebar** in the upper left to see tasks on the left and the app on the right. If the task list fails to load, select **Retry**. Each open app tab remembers its sidebar setting independently of the main workspace.

With multiple tabs open and the sidebar collapsed, the [pending preview](#ai-questions) takes priority to the right of **Workbenches** in the upper left. If the queue is empty, select **Search conversations** or **New task** there. In **Pending**, you can drag the window from that space.

The Task page and auxiliary product pages such as Plugins and Cloud Work share the same full-bleed desktop content container below the title bar. Switching pages within a tab therefore keeps the left sidebar's position and chrome stable instead of shifting with the page type. Pages may still render their own internal chrome inside this container.

The Task, Assistants, Collaboration and Pending views share the left-sidebar width preference. Drag the right edge of the sidebar or tab to the divider and use the Left and Right Arrow keys to resize; Home and End reach the current minimum and maximum. Narrow windows reserve space for content and restore the preferred width when wider. Use the upper-left toggle or the configured shortcut (Command+B by default on macOS) to collapse or expand the sidebar. In narrow windows, manually opening the task sidebar floats it over the content. At desktop widths (1024px and above), the cloud Wegent tab uses the same split-pane appearance and width range. Resize its sidebar by dragging or using the keyboard. The embedded webpage stores its own width preference.

<a id="workspace-status-bar"></a>

## Status bar

The full desktop workspace shows global status and actions on one row at the bottom of the window. The bar stays visible in the main window and detached workspaces when you switch pages or collapse the sidebar.

- Click the **gear on the left** to open [Settings](./settings.md) directly. An update button appears on the left when an update is available.
- To open **Account and settings**, click your username at the left end of the bar, or your email if no username is available. If a cloud address is configured and you’re signed out, click **Sign in to Wegent** to sign in or the adjacent arrow to open the menu. With a local-only account, click the profile icon. The menu offers **About**, **Check for updates** and quota details, plus **Log out** when signed in.
- Click **Plugins** on the left or choose **More tools → Plugins** to [install and manage plugins](./plugins-and-skills.md). Use **Plugins** in the task composer to choose plugins for the current task.
- The cloud beside **Plugins** counts all online devices, including busy devices and this computer when online. Click the cloud for [My devices](./devices.md). If this computer is your only device, choose **Account and settings → My devices**.
- The middle stays clear. On the **right**, [Model quota](./settings.md#account-menu-quota-details) sits to the left of the coffee cup. Once the workspace is ready, it shows remaining quota by source. Each group uses its lowest remaining percentage across periods. A range appears when groups from the same source differ. Only the gauge appears when space is tight. Your cloud balance appears when you sign in to the cloud. If no data is available, hover over the icon for a hint. Click the summary or icon to see details, check reset times or refresh manually.
- Click the coffee cup between Model quota and the bell to open the [Away mode](#away-mode) menu.
- Click the bell for [Notifications](#notification-controls) or **Report a problem** at the far right to [troubleshoot or export logs](./troubleshooting.md#getting-help).

Cloud and local service alerts appear only when something needs attention. Staying signed out does not trigger an alert or block local tasks.

Focused conversation windows hide the status bar. Click **Full workspace** in the title bar to show it.

<a id="away-mode"></a>

### Away mode

Click the **Away mode** coffee cup in the bottom status bar of any full workspace window. Select either or both options. A checkmark on the cup means at least one option is active across all windows on this computer. Other devices are unaffected.

- **Prevent idle sleep** keeps the computer awake when idle, even if no tasks are running or Wework is minimized to the tray. The display can still turn off. Manually putting the computer to sleep or closing the lid follows your system settings.
- **Pause local AI questions** takes effect on the next model request. New and running tasks on this computer continue authorized work that doesn’t need your input. When a step needs your decision, AI reports what’s blocked without asking a question or assuming your answer. Existing questions remain pending. Approval and sign-in requirements still apply.

Clear either option in the menu to turn it off. Quitting Wework clears both. When **Prevent idle sleep** is off, your existing **Settings → General → Runtime → Prevent sleep while tasks are running** preference still applies.

<a id="board-automations"></a>

## Configure board automations

Open **Left sidebar → Collaboration → project → Project settings → Automatic processing**, create or edit a rule and select **Scheduled**. Choose Daily, Monday–Friday or Weekly, or enter a custom Cron expression under advanced settings. The entry depends on project capabilities and management permissions; changes apply after saving.

Scheduled rules offer **Run only on mainland China statutory workdays**. This filter defaults to off and uses Beijing dates to exclude statutory days off and include make-up working weekends. Choose Daily to cover all make-up workdays; other Cron date constraints still apply. Existing Monday–Friday rules retain their meaning. Summaries and the editor preserve the setting for both local and cloud projects. Event triggers do not use this filter.

Click **Save** after editing. The editor stays in its saving state until the rule list refresh completes, then closes so you can check the updated trigger and workday filter summary. Disable a rule to suspend future automatic triggers. Reopening the editor restores the saved filter. If you switch projects while saving, the previous project’s result leaves the new project’s draft open. Saving a rule does not prove completion; check Issue activity and execution records for actual results.

## Manage issues and tasks in workspaces

The top-level **Workspace** tab is where users browse boards, issues, and their linked tasks. It remains independent from Task tabs, preserving its selected board, route, and interface state.

In **Task**, click the arrow to the right of **New task** and select **Board** from **Task views**. After it opens, the system-managed personal board is still titled **My tasks**, distinguishing the top-level product area from the specific board being viewed. **My tasks** exposes only board-oriented task tracking, including search, creation, filters, and task details. It does not show the table, files, automation, management, or project-action menus; those advanced capabilities remain available only in ordinary project spaces.

Selecting the fixed top-level **Workspace** tab from another page opens **My tasks**; selecting it again while it is active preserves the current board. Even when both local and cloud storage contain a system-generated `default-work-items` space, the sidebar presents a single logical **My tasks** entry instead of two identically named destinations.

Selecting **New Issue** in a workspace opens a lightweight composer instead of a task form. Choose the destination board and describe the outcome in natural language; the first non-empty line becomes the title and the remaining text becomes the description. The issue is created directly in the selected status column and opens immediately for follow-up details such as participants and execution steps. The board header and every status column expose the same creation flow.

Without any setup, new tasks select **My tasks** by default. Sending the first message creates a work item, links the runtime task, and keeps its execution status synchronized. Existing runtime tasks are also linked into **My tasks**, so this board is another view of the Task-page inventory rather than an independent task list.

On local boards, when a linked task finishes and moves to **In review**, its card shows an unread dot, a blue border, and a light blue background, with a muted blue surface in dark mode. Opening the item details marks it as read; returning to the board preserves its normal appearance. A subsequent run with a new result makes the card unread again.

Every runtime task has at least one system-managed **My tasks** issue. A personal task can link to multiple Issues in local or cloud project spaces. Earlier local Issues retain their links and stop tracking this task’s runtime status. Switching away from an Issue or unlinking it leaves its status unchanged. The system issue remains linked and receives runtime status, task-title, and archive-state updates even after the extra project-space link is removed, so unlinking another board never removes the task from **My tasks**. Issues may also exist without a runtime task, which is why an ordinary project-space board is not itself a task inventory.

Unlinking the current Issue leaves the conversation without a selected Issue. If you lose the connection before the result arrives, reconnect with the same account and select **Retry**. Wework checks the current cloud selection without sending another unlink request.

A newly created **My tasks** Issue contains only the runtime task's title and description projection and is not injected as independent project context into the first model request. After the user edits its title or description, or adds priority, relationships, participants, tags, workflow, dates, attachments, deliveries, or comments, Executor marks the Issue as containing additional context. Later turns carry the necessary Issue identifiers and read guidance through separate application context; AI reads current contents through authorized tools when needed. Runtime lifecycle status synchronization alone does not trigger additional content injection.

Lanes follow actual execution state: a task that is explicitly queued but has not started appears in **To start**, and an active task appears in **In progress**. Successful, stopped, cancelled, and failed tasks all enter **To confirm**. A successful run means execution has ended; it does not automatically accept the work as completed. After confirming the result, the user can manually move the card to **Completed**. Confirmation cards show the linked task and the first three lines of the final AI response so users can decide whether more work is needed. Archived runtime tasks are excluded from the completed lane. The completed lane also provides batch archive, with an additional confirmation when a workspace still contains uncommitted changes. After confirmation, batch archive processes the linked runtime conversations in the background while you continue using the board. Successfully archived cards leave the board. If any fail, the board shows an error and you can retry the remaining cards.

Hover anywhere on a board card to open a task-progress panel at a stable position in the viewport's upper-right corner; moving across cards does not make the panel jump with each anchor. Its header shows the current issue title. When the runtime exposes one, the preview shows the current conversation goal. It directly reuses the task conversation component and always starts at the latest message instead of restoring the Task page's saved scroll position. While the current turn is active but has not produced new response text, the preview does not present the previous turn's final response as the latest progress. When a runtime task is associated with a board item, both local and cloud task bindings must persist that conversation's model selection. The preview restores the model from the binding instead of falling back to the global default for new conversations. Message loading, live updates, continuation, and attachments behave exactly as they do on the task page, with the composer collapsed by default. In the normal preview state, the panel remains visible while the pointer stays over either the card or the panel; it closes after you leave both areas, scroll the surrounding board, or press `Esc`. Clicking the card's task-progress area, the pin action in the panel header, or the composer pins the same panel in place instead of opening a separate side conversation. While pinned, hovering other cards does not replace its content; clicking another card's task-progress area switches the pinned panel in the same position. Use the top-right close button or press `Esc` to leave the pinned state and restore normal hover previews.

If the conversation goal fails to load, the progress panel shows an error and a **Retry** action. Retrying reads only that task’s goal; messages and task content remain available.

<!-- ui-source: src/features/todo/WorkItemComposerGuide.tsx -->

The work-item summary above the composer shows the current project or linked Issue. Click the Issue title or the details icon to open the panel. Click either one again to hide it, then click to reopen it. If the panel shows a different Issue, the first click switches to the Issue linked to the current task. When no Issue is linked, click the project name with a chevron to open the project picker. The board icon focuses the current work item in its project-space board. Opening the board preserves the original Task tab and reuses an already-open board tab for the same project instead of loading a duplicate. Reference chips in the composer and sent messages open a conversation or Issue according to their type; see [Working with AI](./tasks.md).

The work-item summary loads task counts and Issue content independently. If one read fails, loaded content remains available; use **Retry** beside the summary to reload only the failed part.

After opening a full task from an Issue conversation, the task footer directs follow-ups to the Issue. Click **Back to issue** to open it in its original local or cloud project without waiting for the work-item summary to load. The original Task tab stays open.

When changing the composer's project-space association, filter by owning space on the left. Each project on the right shows its name, key, and owning space to distinguish duplicate names. Search combines project names, space names, and project keys. Projects default to ascending name order, with descending order also available. In the search field, use the arrow keys to select, `Enter` to confirm, and `Esc` to close. **Do not add to another project space** removes the extra association.

Local projects do not each create a separate board. Their tasks share **My tasks** and carry a project field, so project views can filter the same work-item data.

## Create issues from external systems

**Automatic rules → External event** selects an event source already connected to the cloud project. The current settings UI has no connection, address rotation or credential-management form. If the source list is empty, a project administrator must connect a source through the existing management API, then return here, choose **Refresh sources**, select a supported event and save the rule.

Administrators can read `GET /api/v1/cloud-projects/event-sources/catalog` for supported source types, collection modes and events. With an authenticated API session that has project management permission, submit the configuration to `POST /api/v1/cloud-projects/{project_id}/incoming-hooks`. For example, a generic Webhook source needs a stable external resource identifier:

```json
{
  "name": "Release events",
  "source_type": "generic",
  "collection_mode": "webhook",
  "resource": {
    "external_id": "release-events",
    "display_name": "Release events"
  }
}
```

Configure the returned `webhook_url` in the external system and deliver events using that source's catalog protocol. Polling or hybrid collection also requires a valid `credential_ref`; never place credentials in rule descriptions. Connection configuration and event receipt do not establish real compatibility with an external service.

The Webhook URL contains a credential. Treat it as a secret and keep it out of public repositories and logs. Read, disable, delete and rotate sources through the project event-source management API; the automation page selects existing sources only. Refresh the list after connection and explicitly save the rule.

## Move between issues and runtime tasks

The issue details' **Execution history** section lists linked Wework runtime tasks. Selecting a record opens the issue context and task conversation side by side in the unified workspace; select **Open full task** only when the complete execution interface is needed. Board and Task tabs retain their own routes and interface state.

Board cards continue to represent issues; Wework does not create separate PR or MR cards. When a linked task has a PR or MR, its task icon in the execution history is replaced by the change-request status icon. The project sidebar on the Task page reuses the same state and interaction. Running tasks are always shown. A stopped task remains visible only while its PR or MR is open; it is hidden after the request is merged or closed, or when no request was created.

Status lookup runs through the Executor on the device that owns the task. A local task uses the locally authenticated `gh` or `glab` CLI and does not require separate REST task authentication for the board. Wework batches branch lookups by repository and stores results in a local cache instead of querying once per task. Visible pages refresh periodically and check again when the app regains focus.

When a description, comment, or AI reply is written, GitHub PR and GitLab MR links in that content are recorded in the issue's generic `metadata.badges`. Board cards show a compact status icon and request number without requiring a linked runtime task; hovering reveals status details and selecting the badge opens the link. Metadata stores the association. An independent client PR module continuously refreshes status through the local `gh` or `glab` CLI and projects it into generic badge display data. Board and detail components neither recognize PR URLs nor query status. The business module subscribes only for visible badges, shares existing queries and cached results for identical links, and limits linked lookups to four concurrent requests. Automatic queries allow the public GitHub/GitLab HTTPS origins, hosts configured in GitHub CLI, GitLab CLI's global `host`, and origins explicitly configured through `GH_HOST` / `GITLAB_HOST`. HTTP requires an explicitly configured HTTP origin. Unconfigured origins remain links without receiving automatic queries. Opening a board does not fetch each issue's comments, and historical content is not scanned or migrated. Disabling PR/MR status lookup keeps the link badges visible.

When checks fail, a merge conflict exists, or Merge Queue enters an abnormal state, the status menu provides **Continue with AI repair**. This action continues the original runtime-task conversation with the failure context instead of creating another task. Closed PRs and MRs do not expose the repair action.

<a id="project-sidebar"></a>

## Use the project sidebar

In **Tasks → left sidebar → Project spaces**, unpinned projects from multiple devices appear under device headings by default, with this device first. A single device needs no heading. Pinned projects stay together at the top.

The sidebar keeps showing the registered name when a remote device goes offline or remote control is turned off. Hover over the heading to read the full name. If the name cannot be determined, the heading reads “Unknown device”.

Drag a project within its device group to change its position. To arrange projects across devices, open **…** next to **Project spaces** and clear **Group by device**. This option appears when there are multiple groups. It takes effect immediately and is saved on this device. Switching views keeps the saved order and leaves code folders in place. Creating a task, editing an existing project or reconnecting a device preserves the relative positions of existing projects.

The **Tasks** section groups unpinned standalone tasks by device by default, with this device first. Delegated tasks stay with their parent even when they run elsewhere. Even a single available device has its own heading. Click **+** beside a device, enter your request and send it to start a standalone task there without selecting a code project. Available local and cloud devices appear even before their first task. This choice leaves your personal default unchanged. Offline devices retain their task history without a **+** button. Open **…** next to **Tasks** and clear **Group by device** for a combined list. The **+** moves to the **Tasks** heading. Click it, choose a device, then enter and send your request. This choice is saved locally and is independent of project grouping. Drag to reorder tasks on the same device.

Select a project name to expand or collapse its runtime tasks. Collapsed projects use a closed-folder icon; expanding a project changes the icon to an open folder so its state is easy to recognize.

New tasks appear immediately at the top of their project's task list. Tasks with a saved drag order continue to follow that manual order; after a new task receives its persisted order, it remains stable within the same project ordering.

<a id="ai-questions"></a>

## Handle AI questions and project work

<!-- ui-source: src/features/notifications/RuntimeInteractionsPage.tsx -->

Open **Pending** in the sidebar or choose **Status bar → Bell → Needs your input**. The list combines work from tasks, projects and assistants. Urgent and high-priority issues come first, followed by approvals and blocking requests, items awaiting a reply or confirmation, then other updates. Newer items come first within each priority. Questions sent separately during task execution replace the issue row and are ranked by request type. If only a project discussion needs your reply, the issue stays in a single row. Urgent and high-priority issues keep their rank. Other issues awaiting a reply appear with the other requests for a decision.

After you choose **Mark all read** on the **Pending** sidebar tab, its badge counts only new items. Open **Pending** to see the list total beside the filter. Widen the sidebar if the total is hidden. When work is waiting and you're outside **Pending**, the strip in the upper left shows a source icon and one item's summary. If the text is too long to fit, it pauses briefly at the start, scrolls horizontally to the end, pauses again and returns to the start. The icon stays in place and short summaries stay still.

Automatic scrolling pauses when you hover over the strip, focus it or scroll manually. Swipe left or right with a trackpad, hold **Shift** while scrolling the mouse wheel, drag the text sideways, or focus the strip and press **←** or **→**. If your system uses reduced motion, only manual scrolling is available. Scrolling keeps the same item in view and leaves its unread status unchanged.

Hover over or focus the strip to preview the first item. The same card opens when you select a pending row. Answer a question, work on an issue or choose **Next** to skip the item for now. Click the strip to open the full context. When you collapse the sidebar with multiple tabs open, the preview stays visible to the right of **Workbenches**. With only one tab open, collapsing the sidebar hides the preview.

From the main desktop window, open **Pending** to select the first item. Click another row to work on it in a popover beside the list. **Next** leaves the current item pending. Choose **View full context** to fill the right pane with details in a temporary tab. Selecting another row now switches the details in that tab.

For project issues, review recent discussion or progress. Reply to the discussion directly or enter instructions and select **Post comment**. When prompted to **Review the result**, check the work before selecting **Confirm complete**. **Completed** on an execution only means that run finished.

When you open a question that requires an answer in the issue, the view scrolls to the original message. If there is enough room, the answer card appears alongside the message in the same view. In a short window, scroll up to review all the options before submitting.

An issue you created may need your attention even if it is not assigned to you. If you see **AI has been idle for** followed by a duration, check the latest result and decide whether to add instructions in the discussion. The duration starts when the last AI run ended.

For a request with several questions, select or type each answer in the card. Check the recipient and select **Submit**. Replies to an issue discussion appear as one comment pairing each question with its answer.

For a single question, choose an answer, review it and select **Send reply**. If the card allows text, you can write your own reply or add a note. If the issue is unavailable, the card may offer only **Copy reply**. Copying does not send a message.

Press **Esc** to close the popover. Click the same row to reopen it. After a successful response, the next item opens automatically. Select **Back** in place of the WeWork title at the upper left to return to your previous page and close the temporary detail tab. Finishing the last item returns you automatically. An initially empty list or the **Handled** view stays open.

Check the recipient before sending. Private replies stay in your original conversation with your assistant. Use **View conversation** to open the private chat or **View discussion** to check the issue thread.

Expand the issue and select **Join discussion** to leave a public comment. Public and private drafts are kept separate. Select **Back to question** to resume editing your unsent private draft. If a request requires the original conversation, select **View full context** to continue. Approvals still require the native approval card.

Select **Move to Handled** to dismiss the reminder on this device without replying or approving anything. When sync confirms that an issue was completed, cancelled or archived, earlier asynchronous business questions from the assistant move to **Handled** with the reason. Later questions, questions with uncertain timing and approvals stay pending. Merging a linked PR alone does not archive a question.

In a wide window, drag the right edge of the pending list or use the arrow keys after focusing the divider to resize it. Drag the divider to the left to hide the list and select **Expand sidebar** in the upper left to restore it. Narrow windows show the list and details separately. Select an item to see its details, then choose **Back to list** to select another item.

Project rows can show the requested action and waiting time. Handled records show when the item was handled. Hover over a timestamp for the full date and time in your local time zone.

To respond to a local task’s command approval, open it in **Needs your input**, review the command, choose a decision and select **Submit**. The card shows progress while sending. If submission fails, the card displays the reason and keeps your selection. You can retry while the request is still valid.

When in-app notifications are enabled for the relevant source, new questions show a reminder while the app is in the foreground. Questions already being viewed in Needs your input do not trigger another reminder. Questions from authorized online devices on the same account appear in Needs your input and produce in-app or system reminders according to your notification settings. You can view and answer another device's question here; the answer is sent to the device and conversation that own it. The reminder shows the question's creation time below the task name: hours and minutes for today, or a date for older questions. Hover over it for the complete date and time. Closing the reminder only hides the popup; the question stays pending. Select a question to read its original conversation or Issue context.

To access another computer's personal tasks, enable **Allow remote access to tasks on this computer** under **Settings → Personal → Cloud connection** on that computer and keep it online. Each computer manages this setting independently. See [Access this computer's tasks from a phone or another computer](devices.md#access-this-computers-tasks-from-a-phone-or-another-computer).

Hover over a row or focus it with the keyboard, then select the check mark **Move to Handled**. In **Pending**, select **Dismiss all** to the left of Refresh above the list to dismiss loaded reminders. At the narrowest widths, use the archive icon. While you submit an answer to a question, **Dismiss all** is disabled. When you post a project comment or thread reply, **Dismiss all** skips that issue and handles the other reminders. Controls are disabled while archiving. Items that cannot be saved remain pending with an error so you can try again. Dismissed items move to **Handled** in the current account’s local storage. Dismissal does not send answers, approve operations, complete or transfer Issues. New questions and later project handoffs still appear normally.

In the original conversation, select **Collapse** or press Esc on a business question card to keep your answers and return to the ordinary message composer. Select **Expand reply** to resume answering. Collapsing never cancels the task or submits an answer. The old card closes after a new message is successfully delivered in the original conversation; failed or queued messages leave the question available to reopen.

If a turn stops after asking an asynchronous question, you can still select an option or type an answer on the pending card. Submitting the answer starts the next turn in the same conversation.

The answer field supports `Shift + Enter` for new lines, `Enter` to submit, and pasting or dropping files and images. Collapsing also preserves attachments. For asynchronous questions, **Skip** only hides the pending card: it sends no message, starts no new reply, and leaves the AI's running state unchanged. Blocking questions receive empty answers to end their wait. Neither action sends the current text or files. A failed skip keeps the question available for retry. Permission approvals and connector authorization do not offer this action.

When you are unsure how to answer a business question, select **Talk it through** on its question card or in the question details in **Needs your input**. Wework opens a **Talk it through** tab in the original task's right sidebar, returning to that task when opened from Needs your input. Discussion sits alongside browser and file tabs instead of taking over the workbench's right side. Switching tasks shows only the destination task's sidebar; returning to the original task or switching sidebar tabs preserves the discussion and unsent message. Opening only prepares an editable question in the composer. Edit it and select Send to begin an independent discussion; opening alone never sends a message. The original question stays open.

After discussing, select the text you want to use and choose **Fill answer** from the selection toolbar. For multiple questions, choose the target at the top of the sidebar first. Review and edit the selected text in the original answer before submitting. Filling a draft never sends an answer or approves an operation. Questions that were handled, cancelled, expired, or whose current state cannot be verified cannot receive a draft. Permission approvals and connector authorization retain their native confirmation flows.

Async business-question replies use the destination task's model configuration and are not blocked by a model catalog still loading in the current view. Model resolution, device connectivity, and native runtime validation still apply. A question becomes handled only after its answer is accepted.

Answering or cancelling a question in its original task or project view automatically synchronizes and archives it. In **Handled**, icons distinguish handled and dismissed records. Select a record to see the full question, handling time, and original conversation or project. Both handled and dismissed records are stored locally for the current account and survive restarts. Already loaded task conversation questions remain available offline and synchronize when the device reconnects. Project handoff questions come from the project inbox. Discovery of questions on a healthy local executor does not depend on its cloud device status.

Wework keeps your unsent reply when a stand-in question is automatically archived because its Issue ended or when you answer the question elsewhere. Open **Needs your input → Handled** and select the original question marked **Draft**. The list shows only the marker. The text appears under **Unsent reply** in the question details. Select **Copy** to paste the text into the original conversation, or **Discard this draft** to delete it. Wework never automatically resends the reply or reopens the question.

Wework stores the draft and question details locally for the current account. You can still find the draft in the same place after restarting the app or when the question falls outside the 100 most recent handled records. If a system notification reply fails while the question is handled in the task view, Wework removes the reply from the native queue only after saving it to disk. A failed write leaves the original reply queued. An explicitly accepted answer in the task conversation can also settle a cached native question when task discovery or history reads fail, without granting the cache reply permission. Issue handoff questions remain owned by their authoritative inbox.

A queued Issue answer does not clear the wait. After confirmed acceptance, local history retains settlement identity scoped to the original project, Issue, Runtime and question. This prevents a stale native snapshot from reappearing after a failed read, device-route alias change or offline restart. The record only reconciles the same question: it grants no reply or device access permission and cannot clear another Issue's question.

<a id="project-pending-work"></a>

### Project work and waiting time

Open **Pending** and select an ordinary item to view and work on the original Issue. When the main desktop window is wide enough, the details open in a popover beside the list and your workspace stays in place on the right. No running task is required and no placeholder task is created. Unassigned work belongs to its creator. Questions match their effective recipient or responsible participant first. Confirmed running agents and stand-ins do not count as ordinary human work, but questions assigned to you remain visible while independent AI steps continue. Opening this page does not expand project permissions.

Once a question's answer is accepted or the question is cancelled, both the question and its Issue entry leave the **Needs your input** list and details. An unfinished Issue, content edits, or later execution completion do not recreate the entry. It returns for another unresolved or new question, or for work explicitly assigned to you after the questions were handled. Queued answers and requests whose settlement cannot yet be verified remain pending verification; reads reconcile automatically after recovery without granting cached questions reply authority.

For one project, open **Collaboration → select project → board**, then select the toolbar's **Needs my action** button and count; select it again to clear. This temporary filter resets when switching projects and does not change saved views. Use **Only issues needing my input** in board view settings for a persistent view; it evaluates the current viewer. Local discovery includes native ownership and explicit assignments to the current verified sign-in identity, without globally merging matching names or IDs. Answers use the session's actual author. If a question still targets another identity, explicitly transfer it to the current name before answering; old recipients and historical authors are never silently rewritten. Cloud authorization always uses the server's current account.

**Needs my action** counts child issues too. When the filter hides a parent, its matching children appear at the top level of the board. After clearing the filter, select the child progress indicator on the parent card to see them again. Filtering preserves the original hierarchy.

**With you for** measures elapsed calendar time since this handoff, not the record date or working time. Older work without reliable evidence shows **Handoff time not recorded**; an update timestamp never invents a wait. See [Issue human handoffs](./personal-stand-in.md#issue-human-handoffs) and [Waiting time and workflow analysis](./personal-stand-in.md#waiting-time-and-workflow-analysis) for transfer, acceptance, offline recovery and analysis limits. Ordinary work currently covers native projects; external-provider projects are not guaranteed to enumerate every Issue. Failed reads retain the last same-scope results and show a retry error, rather than reporting no pending work.

## Use IM notifications

<a id="notification-controls"></a>

Click the bell on the right of the status bar. The **Notifications** panel opens above it. Select **Stand-in alerts** to see assistant messages and Issue results. An unread assignment counts only under Collaboration. Once the assignment is read, new assistant results count under Stand-in alerts. Turning off Task updates leaves Stand-in alerts unchanged.

Under **Notification settings → Stand-in alerts**, you can control in-app and system notifications separately. Turning off in-app notifications marks existing assistant results as read. Turning them back on keeps results received while muted out of the unread count.

| Action         | Steps and limits                                                                                                                                                                        |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browse         | Select task, stand-in, collaboration or general sources and open the original task/project; reading is not handling or approval                                                         |
| Mark all read  | Mark the aggregated notification set read; does not complete tasks or submit outstanding answers                                                                                        |
| Refresh/more   | Refresh and load further records when available; inspect errors and retry without repeating business actions                                                                            |
| Channels       | Bell → Notification settings → configure in-app, system and IM per source. Task/stand-in IM requires the runtime API, not all their channels. Collaboration/general preferences require cloud APIs |
| IM connections | Stand-ins and tasks share existing account IM conversations by default without a target picker; platform authorization is still required                                                |

System notification permission also applies. The center differs from **Needs your input**, which retains business questions and their handling state.

Opening Issue details from a notification reads the project and Issue from their owning local or cloud source and verifies the project association. Inactive tabs do not preload records; reactivation reads them again while an already-loaded detail from the same source can remain visible. Switching accounts or data sources clears the old displayed result. Failed reads can be retried from the detail. Moving to another comment within the same Issue updates comment focus without rereading the project and Issue.

Send `/standin` in an [enrolled bot chat](./personal-stand-in.md#im-conversations) to use assistant mode. Task notification subscriptions are independent.

Both synchronous and asynchronous Codex business questions can be answered in IM. Desktop tasks share existing account IM conversations by default without choosing a recipient. Desktop-task delivery respects an explicit opt-out from IM notifications. When enabled, questions are sent even while the desktop is active. Tasks started from a bound private IM conversation send questions back to that conversation. Question messages identify the task and whether it is waiting for your answer or continuing other work. Quoting a question with text or an option number answers the original task directly. Ordinary messages enter the stand-in conversation, where it considers pending questions and recent chat: clear answers are submitted, unrelated requests are handled normally, and ambiguity is clarified first. A single pending question never automatically consumes an ordinary message. Requests containing several questions ask them one at a time and submit the collected answers to the original task. Quoted question replies take priority over ordinary chat and stand-in routing. Ordinary messages are not consumed by the question reply handler. Task subscriptions control foreground notifications rather than selecting recipients.

Turning off **Task updates → IM** stops proactive desktop-task notifications. Conversations started in a private IM chat still ask and receive answers in that originating chat, independently of the desktop notification switch.

Synchronous answers release the original waiting request. Asynchronous answers steer the original running task or continue its idle conversation, preserving its model and execution configuration. Questions already answered on the desktop, cancelled, or expired cannot be submitted again. Business answers in IM do not replace execution approvals, MCP confirmations, or account authorization.

<a id="task-split-panes"></a>

## Split tasks

In the task title bar, select **More (…) → Split pane** and choose **Split left**, **Split right**, **Split up**, or **Split down**. When multiple panes are open, select **More (…) → Split pane → Close split pane** in the pane you want to close. The other panes stay open.

Drag a task from the sidebar to the top, bottom, left, or right target in the workbench to create a split in that direction. Dropping on the center target replaces the task in the current area. Once the pointer enters the workbench, sidebar sorting and automatic scrolling stop so they cannot take over the split operation. Move the pointer back into the sidebar to resume task reordering.

A split is saved as a conversation group. Tasks in the same group show the same **Split N** badge in the sidebar. Selecting any member restores the complete split group and focuses that task. Selecting a task outside the group switches to a single-task view without replacing a member of the saved split; selecting any member later returns to the group. Multiple split groups can be retained, but a task belongs to only one group at a time. A group dissolves automatically when closing panes leaves only one task.

When a split pane has limited height, an idle composer automatically collapses to a single text line and a smaller send button, hiding attachment, quick-phrase, model, and other feature controls. Selecting or focusing the composer animates it back to the complete input surface; selecting outside collapses it again. The composer remains expanded when attachments, code comments, mode settings, or other pending context must stay visible.

<a id="task-project-picker"></a>

## Start a new task

Open the project menu in the composer to search by project name, path or device. Use the local device label to find projects on this computer. Check the folder and device when names match. Expand a project with multiple device workspaces to see its options.

<a id="conversation-search"></a>

In **Task**, **Assistants** or **Pending**, click the magnifying glass to the right of **WeWork** in the sidebar to search conversations. With multiple tabs open and the sidebar collapsed, you can also select **Search conversations** in the upper left when the queue is empty and you are outside **Pending**. If a new item arrives during a search, the dialog keeps your query. Use the arrow keys to select a result and press Enter to open it. Esc clears any search text first. Press Esc again to close the dialog, or use the close button.

Inside a task or assistant conversation, press `⌘F` (macOS) or `Ctrl+F` (Windows and Linux) to open in-conversation find across current and historical messages. While the find bar is open, move between matches with `Enter` / `Shift+Enter` or `⌘G` / `Shift+⌘G` (`Ctrl+G` / `Shift+Ctrl+G` or `F3` / `Shift+F3` on Windows and Linux), and press `Esc` to close. When the right-side built-in browser is open, `⌘F` / `Ctrl+F` follows the active surface: it opens browser find when focus is inside the browser or when the browser is expanded full-width, and switches back to conversation find when focus returns to the conversation without showing both find bars at once.

The new-task page uses compact suggestion buttons to help choose a task direction. Selecting a direction reveals more specific prompts. Selecting a prompt writes it into the composer, where it can still be edited before sending.

Project selection, message input, quick phrases, and model selection share one composer surface. The composer shows a blue border while focused, and the simplified launcher preserves project, attachment, quick-phrase, and model controls.

After startup, the active task composer receives focus when it becomes available. Returning to the window restores composer focus if no other control holds it. Configured `Command` / `Control` shortcuts remain available while the composer is focused; ordinary text, IME composition, and Option-only text input stay with the editor.

## Use the Popout Window composer

When no task is running, the Wework Popout Window uses a compact composer with a fixed height. After the message exceeds three lines, the text scrolls inside the editor while attachment, model, and send controls remain visible.

## Files and terminals

<a id="file-tree-path-menu-and-ide"></a>

### File tree, path menu and IDE

Click a file in the **Files** sidebar to open it in the current preview. To open a separate tab, hold Cmd (macOS) or Ctrl (Windows, Linux) while clicking the file.

1. Open **Files** in the right workspace. Search names/paths in the tree toolbar, refresh the directory or retry a failed load.
2. Select a file and right-click its path/path-toolbar region for supported actions.

After an assistant or another app changes a file, click **Refresh preview** in the toolbar above the preview to reread the current file while keeping its source or preview mode.

On desktop, use **Previous**, **Next** and **Last** below large text or source files to read the entire file. Large files are read-only. Markdown renders one page at a time. HTML loads in a sandbox and supports paging in source mode. Drag the playback position to seek in media supported by Chromium and the operating system.

Excel workbooks (`.xlsx`, `.xlsm`) store the last calculated result of each formula and chart. When a script changes input cells without recalculating, those saved results are out of date. The preview recalculates common formulas (arithmetic, comparisons, cell and cross-sheet references, `SUM`, `AVERAGE`, `MIN`, `MAX`, `COUNT`, `ABS`, `ROUND` and `IF`) and the chart series that use them, and says so above the sheet. Formulas it cannot recalculate keep the saved result, and the preview shows how many may be out of date. The preview never changes the file; to update the file itself, open it in Excel or WPS, press Ctrl+Alt+Shift+F9 and save.

| Action                         | Result and conditions                                                                                 |
| ------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Open with                      | Choose an available local application for the file/directory; requires a local target and application |
| Open in GitHub/GitLab/Git host | Opens the repository location when repository/file mapping is available                               |
| Save as                        | Save a local file elsewhere; not a directory action or Git commit                                     |
| Copy path                      | Copies the file/directory path; check private-directory details before sharing                        |
| Copy contents                  | Copies supported text; unavailable for binary or unreadable remote content                            |
| Reveal location                | Locate the local file or directory in the system file manager                                         |

In a local workspace, select **More (…) → Open** in the task title bar and choose an app such as VS Code to open the current folder. After the app opens successfully, Wework remembers it as the preferred app for this folder. At the bottom of the menu, **Open folder** opens Finder or File Explorer and leaves your preferred app unchanged.

In a remote workspace, select **More (…) → Open** in the task title bar. Choose **Open project IDE** if the device has it enabled.

### Choose apps and order

On macOS, **Open** in the preview toolbar uses the system default app for the local file. The adjacent dropdown and **Open with** in the file path’s context menu list the apps macOS provides for that file and mark the default.

<!-- ui-source: src/components/settings/WorkspaceOpenersSettingsPage.tsx -->

Choose **Manage open-with apps** just above **Open folder** or go to **Settings → Coding → Open with**. Both actions stay visible as you scroll through the app list. The list includes only applications found locally. Use the arrows to order apps shown in the menu. Hidden apps appear in a separate **Hidden from menu** section and do not take part in reordering. Hiding does not uninstall the application, and showing it again reuses its previous relative position. **Reset** clears visibility and order preferences.

Wework checks for local apps when you expand **More (…) → Open** or visit the **Open with** settings page. When Wework regains focus, it checks again only after the 30-second cooldown. Applications installed or removed during the cooldown may not appear immediately, so use **Refresh** in the settings page for an immediate update. If a listed application was moved or uninstalled, a failed launch refreshes the list and shows a recovery message. The host log records the opener ID, operation, target path and underlying error for investigation in Wework logs and developer tools.

When you switch tasks, the title bar reuses the app list if the last successful check was less than 30 seconds ago. If detection times out or fails, click **Refresh** beside the message. You can still use the apps from the last successful check. Once the check succeeds, the list updates and the message disappears.

macOS presets include VS Code, VSCodium, Cursor, Zed, Neovide, Emacs, MacVim, Sublime Text, Windsurf, IntelliJ IDEA, PyCharm, WebStorm, GoLand, CLion, Rider, PhpStorm, Android Studio, BBEdit, Nova, Rex, Xcode, Terminal, iTerm2, Ghostty, Warp and Finder.

Windows presets include VS Code, VSCodium, Cursor, Zed, Neovide, Emacs, Sublime Text, Windsurf, IntelliJ IDEA, PyCharm, WebStorm, GoLand, CLion, Rider, PhpStorm, Android Studio, Visual Studio 2022, EditPlus, Windows Terminal, CMD, PowerShell and File Explorer. MacVim is macOS-only. The Linux desktop app only offers a file manager entry, with no other preset editors or terminals.

Presets use each application's stable path-opening behavior. Terminal-only TUI tools such as `nvim`, `hx` and `vim` require a terminal host and are not offered as open-with apps here.

The right workspace displays project files, previews, and change reviews. Multi-root projects show a folder selector in the Files tab. Switching folders changes only the file-tree and preview root; it does not change the execution directory used by the task, terminal, or conversation.

In a Markdown preview in the right-side Files tab, click a text link to an image or another file to open its file tab. Select the original Markdown tab to return to the document. Relative paths resolve from the current Markdown document’s directory, such as `./screenshot.png` or `../images/screenshot.png`, and load from the device that owns the tab. A link such as `#features` jumps to a heading in the current preview. A link such as `README.md#features` opens the document at that heading. Encode a literal `#` in a filename as `%23`. Missing files show a read error; retry or select the document again to continue browsing.

Selecting a writable plain text file opens it directly in the editor without a separate **Edit** action. Changes autosave after about three seconds, so the editor does not show a manual **Save** button; switching to or opening another tab saves immediately. If another program changes the file at the same time, the editor keeps your edits and offers **Reload** and **Overwrite with my version**, each after a confirmation. Markdown and HTML files open in rendered preview by default and switch to the editor through **Source**; read-only text and binary files remain in preview mode.

Local file and directory links in an AI response open in the Files tab. Document links with URL-encoded separators in an absolute Windows path are recognized as local references rather than external protocols. File links can jump to referenced lines, while directory links make that directory the file-tree root. In the macOS desktop app, the Files tab's **Open** and **Open location** actions support both files and directories.

Codex file citations appear as clickable filenames for presentations, spreadsheets, PDFs, documents, and code. Source citations appear under **Sources**, while deliverables appear under **Outputs**. Code line references open at the requested lines. Page numbers, slide numbers, worksheet ranges, and object labels appear beside the filename; clicking opens the file but does not yet navigate to an Office artifact's internal location. Legacy `【F:path†Lstart-Lend】` references also support code line navigation.

Citation paths preserve literal filenames, including Unicode, spaces, percent signs, and other special characters. Code examples, user messages, and escaped citation syntax remain literal. Follow-up suggestions display their title; their copy action copies the complete prompt for a subsequent message.

Press `⌘J` on macOS or `Ctrl+J` on Windows to show or hide the bottom panel. Hiding the panel keeps terminal sessions and their commands running. To end a session, click **×** on its terminal tab.

Select **+** in the bottom tab bar to choose **Terminal**, **IDE**, or **Desktop**, depending on the active device's capabilities. IDE opens in the system default browser. When available, Desktop opens in Wework's built-in browser.

Open terminals keep their working directory, running commands, and output when you switch tasks or a task enters or leaves the queue. New terminals start in the current project directory or the task's Git worktree once it is ready. If you opened a terminal in the project directory while the task was queued, select **+** → **Terminal** after the worktree is ready to open another terminal there.

When diagnosing a terminal that does not repaint after a task switch, frontend logs record the terminal type, task and session identifiers, activation phase, xterm row and column count, container dimensions, and hidden state. They never record terminal output, commands, or workspace paths.

To diagnose `[Terminal connection failed]`, correlate `Local terminal start`, `Local terminal connection`, ` Electron local terminal attach`, and `Local terminal close` logs by session identifier. The logs include the host process, child process, task, workspace path, connection stage, and close reason so output-listener, exit-listener, native-attach, missing-session, and intentional-close cases can be distinguished. They never include terminal input, output, executed commands, or environment-variable contents.

## Expand the right workspace

When the conversation and right workspace are side by side, drag the divider or focus it with Tab and use the Left and Right Arrow keys to resize the right workspace. Home and End reach the current minimum and maximum widths.

<a id="native-session"></a>

### Manage a native session

After a reply in a local personal ACP task, choose **More → Native session** in the upper right. This view shows the session bound to this task. If the tool supports listing and replay, select another personal session in the same workspace to view its history. Choose **Next page** for more sessions. Choose **View history** to read messages saved by the tool or **View startup options** to inspect its settings. Available actions depend on the tool.

**Rename** changes the title in the tool only. When the task is idle, choose **Delete native session** and confirm to permanently remove the tool’s session. Task messages remain visible. The next message starts a new session. To branch from the current context with a tool that supports forks, open **Temporary chat** on the right and send a new question.

<a id="temporary-chat"></a>

### Create a temporary chat directly

Open **right workspace → new-tab menu → Temporary chat** to ask a separate question without selecting reply text first. This entry appears when the workbench supports temporary chats. The side chat has its own composer. You can send images without text in your first message or a follow-up. Check drafts before closing or switching panels.

When the main chat is editable, hover over a message you sent or a completed reply in the side chat and choose **Add to main chat draft** next to Copy below the message. To forward just one sentence, select it and choose the same action. The text starts on a new line after any existing draft. Both drafts are preserved. An expanded side chat returns to split view so you can edit the main draft before sending.

In a new Codex temporary chat, asking for a summary keeps it in the side chat. To hand off the work, try “Summarize our decision and ask the main chat to apply it.” When the original chat can be verified and sending is permitted, the side chat sends the conclusions and requested changes back as one message. If a local main chat is busy, the message queues. If a busy platform chat explicitly rejects the message, wait for the current reply to finish and ask the side chat to send it again as a new request. If delivery is uncertain, ask the side chat to check the original request first to avoid duplicates.

With the right workspace open, select **Expand panel** in its title bar to let files, previews, or change reviews fill the main workspace. The task composer is hidden while a non-chat workspace is expanded; an expanded temporary chat keeps only its own composer. The expanded state is saved per conversation.

You can still collapse the left sidebar while the workspace is expanded, leaving only the right workspace visible. Select **Restore panel** in the upper-right corner, or **Latest turn** at the bottom when a conversation is available, to return to the side-by-side conversation and workspace layout. Closing the right workspace or its last tab also exits the expanded state.

## View execution progress

While a task is running, the conversation shows the tools in use and the current progress. Completed tool calls collapse into summaries that can be expanded to inspect commands or changed files.

After a parent agent starts a subagent, the subagent activity remains anchored at its original invocation position. Later status, progress, and result updates appear at that position even if the parent continues producing other output; the activity does not move to the end of the conversation or render a second time.

If you send another message to the main conversation or start the next turn while a subagent is running, its later output still belongs to the original subagent activity and does not appear as the parent agent's prose. When history loads in pages, child content joins its owning activity after that activity loads.

A subagent with its own thread finishes on its own completion event and can keep streaming after the parent reply ends. Later child output does not restart the completed parent reply; the panel loads its complete history after the child finishes.

Click a subagent activity to view its execution in the right workspace. The panel shows model-provided reasoning summaries, progress messages, tool calls, and results in order. Content updates live while the subagent runs, and saved process content remains available after completion or reloading the task.

<a id="conversation-navigation"></a>

## Navigate long conversations

When you scroll up to read earlier messages, a down arrow appears centered above the composer. Select **Scroll to bottom** to return to the latest message and follow new replies.

When a conversation is taller than the current viewport, turn markers appear along the left side of the message area. The navigation stays centered in the conversation viewport instead of scrolling with message content. Select a marker to jump to that turn, or hover over it to preview the user request and assistant response summary.

While an assistant response is still growing, navigation keeps the current turn active until the message area finishes its next layout measurement. This prevents bottom-follow scrolling from briefly clearing the marker or switching it to another turn.

## Switch conversations and restore position

When switching conversations, the desktop workbench saves runtime state, recent messages, right-workspace tabs, and panel state, so returning restores the workspace as it was left. The Files tab restores the selected file and its actual directory, including absolute paths opened from assistant messages outside the workspace root. The Review tab restores the selected review scope and loaded diff. Ordinary conversations do not retain a hidden full-page DOM, which bounds WebView memory growth from long conversations.

Conversation panes with a running Terminal or Wework built-in browser remain mounted. Terminal processes, tabs, and output buffers stay live, while built-in browser pages, addresses, and tab state are preserved. After those resources close, the pane can be released while its restorable panel state remains. Hidden conversations do not handle shortcuts or browser-open events intended for the active conversation.

A conversation opens at its latest message the first time. Conversations that were at the bottom remain at the bottom, while conversations viewed in the middle restore their distance from the bottom. Long conversations mount only messages near the viewport and reuse measured message heights to limit WebView memory growth while scrolling.

Message, scroll-position, and measured-height caches are bounded. Archiving a task evicts its cached state immediately. If an older entry has already been evicted, Wework reloads the complete transcript from the local runtime when it is opened again.

After restoring a conversation, you can answer an existing MCP form or another runtime request that expects a direct response even while the model catalog is loading or the configured model is unavailable. Sending a new chat message still requires an available model.

<a id="message-actions"></a>

## Use selected response text

To copy part of a message, select the text and choose **Copy** in the selection toolbar. You can also press ⌘C (macOS) or Ctrl+C (Windows), or right-click and choose **Copy**. For selections spanning multiple messages, use the shortcut or context menu.

Hover over a message or press Tab to focus **Copy**. The copy icon changes to a checkmark after a successful copy.

If the latest ordinary user message supports editing, select the pencil below the message. After editing, select the **Send** up arrow at the lower right or press Esc to cancel.

If the latest user message was sent as guidance, wait for the response to finish, hover over the guidance, and choose **Revise and continue**. Update the text and select the **Send correction** up arrow to update that guidance in place and continue the next turn from the revised content. No duplicate user message is added below it, and the earlier response remains in chronological order. An attachment-only guidance message also opens the edit form so you can add text or send the attachments again.

Select text in an assistant response to add it to the current conversation composer or ask a follow-up question in the sidebar. These actions remain available while the response is streaming; later content updates do not dismiss an action menu that is already open.

Process text shown above tool calls while a task is running is also selectable response content. Selecting it opens the same action menu and can add the text directly to the current task composer.

## Review and undo changes

### Individual review-toolbar controls

Open **Review** from an assistant reply's changes. Choose unified/split layout, toggle the file tree and word wrap. **Expand/collapse all hunks** changes presentation only. **Copy git apply command** copies a patch-application command without running it; inspect target repository and patch before executing it.

Supported Git tasks show a per-turn change card with file and line counts. Select **Review** to inspect the complete diff in the right workspace. Normal review mode keeps every file diff rendered. Selecting a file in the tree, or opening a specific changed file from an assistant message, scrolls the content to that file instead of hiding the other files. The original execution device must be online.

The review toolbar supports unified and split layouts. The file tree can be shown or hidden; showing it again preserves its filter, selected file, and scroll position. Selecting a file name in a diff heading opens the right-side **Files** tab at that file's first changed line. Selecting an additions-side line number that maps to the current file opens the corresponding source line. Deletion-side line numbers do not map to the current file and therefore do not navigate.

For unstaged changes, use **Stage** or **Revert** on an individual file or hunk. For staged changes, use **Unstage** on an individual file or hunk. These actions affect only the selected file or hunk and leave the other changes from the turn untouched.

Select a code range in the diff to add a comment. The comment returns to the current conversation composer as code context, supporting a review, feedback, AI revision, and re-review loop.

Select **Undo** to reverse only that turn. Wework checks the reverse patch first and will not overwrite conflicting later changes.

Before pushing, review every changed file, run relevant tests, check for temporary or sensitive files, and confirm the commit and target branch. Preserve uncommitted changes before archiving a worktree task.
