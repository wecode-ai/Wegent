---
sidebar_position: 4
---

# Working with AI

<a id="delegate-to-another-computer"></a>

## Delegate to another computer

When AI checks devices in a desktop task and only this computer is connected, **How to connect** may appear below the reply. Sign in to Wework with the same account on the other computer and [enable remote access](./devices.md). Keep it online, then ask AI to run a task there, for example “Run the tests on my office computer.” Expanding or dismissing the tip does not send tasks or change permissions.

The tip appears once per task. Tasks and assistant setup share a limit of three impressions per account on this computer, at least 14 days apart or 30 days after dismissal.

<a id="task-controls"></a>

<a id="device-overview"></a>

## Device overview and resource management

In Wegent on desktop, open **My devices** at the top of a chat or device task to see online, busy and offline devices. Busy devices count as online. When the list is empty, you can download Wework. The link icon on your own device task or an Issue activity task card copies its web address without granting access.

In the Wework desktop composer, open the project and device picker and choose **Manage devices** for cloud connections. When models and a settings action are available, choose **Manage models** in the model picker to open model settings.

## Individual composer controls

When a red error notice appears above the task composer, select **Dismiss notice** on its right. Dismissing it leaves the draft and task run in place. If a plugin login check fails, the notice identifies the plugin to check.

| Feature                          | UI steps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Conditions and result                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Photos and files                 | Composer + → add photos/files → choose → review attachments                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Removing an attachment does not delete its source file                                                                                                                                                                                                                                                                                                                                                                      |
| Drawing attachment               | + → Draw → draw → Add to chat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Before sending, open the thumbnail, choose **Edit drawing**, and then choose **Save drawing**. To reuse a sent drawing, open its thumbnail in the conversation, choose **Edit drawing**, and use **Add to chat** to insert the edited copy into the current draft                                                                                                                                                           |
| Skill / plugin                   | Type / for a Skill or select an enabled plugin in the capability picker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Installation and external app authorization remain separate                                                                                                                                                                                                                                                                                                                                                                 |
| Plan mode                        | Choose + → Plan mode, or type `/plan` to open the command menu and select **Plan mode** by clicking it or pressing Enter. Then type and send your request. Close the plan-mode pill to exit.                                                                                                                                                                                                                                                                                                                                                                                  | Requests planning (switches Antigravity sessions to native `plan` mode), not scheduled execution                                                                                                                                                                                                                                                                                                                            |
| Swarm mode                       | Available only when the selected execution tool is Antigravity. Choose + → Swarm mode, or type `/swarm` in the slash menu and select **Swarm mode**. Enter your request and send to run parallel multi-agent collaboration; close the pill to cancel, or send to reset automatically.                                                                                                                                                                                                                                                                                         | Shown only for new or existing Antigravity conversations; hidden for other execution tools                                                                                                                                                                                                                                                                                                                                  |
| Goal                             | Choose + → Set a goal, or type `/goal` to open the command menu and select **Pursue goal** by clicking it or pressing Enter. Then draft and send your objective.                                                                                                                                                                                                                                                                                                                                                                                                              | Available for Codex, Claude Code, and Antigravity conversations (hidden for OpenCode); a persistent objective, not a task title; explicitly state any intended budget rather than assuming a separate budget form                                                                                                                                                                                                           |
| Supervision                      | + → Set up supervision → configure in the panel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Does not replace native tool approvals                                                                                                                                                                                                                                                                                                                                                                                      |
| Model, reasoning and permissions | Select model and supported effort; use the permission icon to change mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Varies by model/device; permission mode is not app authorization                                                                                                                                                                                                                                                                                                                                                            |
| Persistent mode                  | Enable **Persistent mode** in [Settings → Personal → General → AI assistance](./settings.md#general-controls). It is off by default. Select a supported model such as GPT-6.3 Astra. Click **∞** or drag the pointer past **∞** from the white thumb. You can start directly at the highest effort, such as Ultra. The thumb moves toward **∞** as you drag. Once **∞** starts to fill, hold for about a second and release when full. Pull back or release early to cancel. Click **∞** again to restore the previous effort, or drag it left and release at another effort. | The picker shows **Persistent** in purple. Follow-ups guide the running turn directly. The send button hides the queue menu. The **∞** timer shows elapsed time, counts down during sleep, resumes from the original start time on wake and disappears at completion. Reduced motion keeps the timer icon still. The choice applies to this chat only and may use more quota. Tool approvals and permissions stay the same. |
| Goals and Persistent mode        | **+ → Goal** always opens the goal editor. Selecting `/goal` opens the same editor when the setting is off or no compatible model is available.                                                                                                                                                                                                                                                                                                                                                                                                                               | With the setting on and a compatible model available, select `/goal` or `/persistent` to activate Persistent mode. If the current model lacks support, choose from compatible models first. Existing goals stay intact.                                                                                                                                                                                                     |
| Voice                            | Microphone → record → stop and transcribe → review → send                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | First prepare a model and OS microphone access                                                                                                                                                                                                                                                                                                                                                                              |
| Queue, guide and pause           | Use the running-task send actions; pause to interrupt the current reply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Message queues, execution queues and persistent goals are separate                                                                                                                                                                                                                                                                                                                                                          |

If a queued message fails to send, the row above the task composer shows the reason. Resolve the problem and select **Retry** on that row to queue the original text and attachments again. This keeps your current draft and lets the active reply finish.

### Edit the last message in a local Claude Code conversation

After Claude Code finishes replying in a local personal conversation, look for **Edit** beside your last message. Edit and resubmit it. When the new reply succeeds, the conversation shows the revised message and reply and keeps the earlier turns. If the edit fails, the original message and reply stay visible. Use the action in the error message to reopen the editor and retry.

<a id="sequential-messages"></a>

### Send messages in order

In a new or existing personal Codex, Claude Code, OpenCode, or Antigravity conversation, open **Quick phrases** in the composer toolbar and select **Send in order…** at the bottom of the menu. If the entire draft is an ordered or unordered list, each nonempty top-level item fills one message in list order and nested lists stay with their parent item. Other drafts fill the first message. Edit each message and attach files separately. Use the up and down arrows to adjust the order. Codex and Claude Code message groups support Normal, Plan, and Goal. OpenCode and Antigravity message groups use Normal. If a saved group contains Plan or Goal messages, switch the marked items to Normal before sending.

While the group is open, the regular input is hidden. In each message, use `/` for commands, `@` for references, or that message’s **Quick phrases** button to insert a single phrase. You can send while attachments are loading. The group enters the queue, and each attachment stays with its message. If an attachment fails before submission, select it again in that message or remove it to enable sending. If it fails after the group is queued, retry the failed message to reopen the picker and keep the other messages and attachments. Select **Back to composer** to return to your original draft. To reopen the group, select **Quick phrases → Continue editing message group…**.

Choose **Send message group**. Pending messages share one queue above the composer. Individual messages you queue while the conversation is busy join the end of that queue. A message leaves the pending list once the executor confirms its turn has started. A Normal or Plan message releases the next item after its turn succeeds. A Goal can span several turns. The next item waits until the Goal is complete and its last turn has settled. After a failure or cancellation, the queue shows the failed item and holds the following messages. Retry the current message, or remove it and resume manually.

While a Goal waits for a subscribed event, subsequent messages stay queued. After the event wakes the Goal, the queue advances once the Goal finishes.

Choose **Edit** from a pending message's menu to change its text in the composer. Saving updates the message in its current queue position. Saving or canceling restores your previous draft.

Select **Save as quick phrase** and name the group to reuse it. Choose the group from **Quick phrases** in the composer toolbar to review it before sending. Existing single-message phrases still populate the composer directly.

The execution device keeps the queue when you switch conversations. Work resumes when an offline executor returns. If delivery is uncertain after a restart, the queue stops at that message for review.

### Persistent-goal status and controls

When you send a goal draft with images, a Codex model that supports image input receives them in the goal's first turn.

After creating a Goal, inspect its status bar near the composer. Hover or focus it for **Edit goal** and **Delete goal**. The right-side action offers **Pause goal** or **Start goal**, depending on status. Pause a persistent goal explicitly, then decide whether the current reply also needs interruption; stopping one reply does not mean the persistent goal is paused.

Goals may be active, paused, blocked, budget/usage-limited or complete. Exhausted budgets, tool failures and disconnections are not completion evidence. Resolve the reported condition before continuing. Deleting a goal differs from deleting its conversation.

After restarting the app, start a stopped Goal in its original conversation. Wework restores the conversation’s execution configuration before continuing the original Goal, preserving its objective, budget and recorded usage.

### Task recovery after quitting Wework

When Wework reopens on the same device, it queues interrupted local Codex work, including ordinary tasks and active Goals. Ordinary tasks continue from the saved execution history in the original conversation, with one copy of the user message. Completed and cancelled tasks stay settled. Work whose native start cannot be confirmed remains available for review.

### Model overload and quota recovery

Local Codex tasks automatically retry an overloaded model after 10 seconds, 30 seconds, 2 minutes and 5 minutes. The countdown appears in the conversation. Recovery continues the original conversation and model with completed tool history preserved.

When subscription usage is exhausted, the task waits in the queue and releases its execution slot. The composer shows the reset countdown. At that time, Wework checks usage again and continues with the original model, including a persistent goal stopped by the usage limit. If no reset time is available, it checks once per minute. Waiting records survive a Wework restart on the same device; execution requires the application to be running.

Click **Cancel automatic recovery** beside the composer countdown to stop recovery. Pausing, editing or deleting its goal, or sending new task input, invalidates the old wait. Changed account, model configuration or conversation requires a new execution request. An exhausted task budget still requires a budget adjustment before continuing.

<a id="sidebar-task-management"></a>

### Sidebar task management

On desktop, click a task conversation in the left sidebar to view it in the current window. To keep your current page open, right-click another conversation and choose **Open in new window**. This option is disabled when the workspace is unavailable.

The new window shows just the task title, conversation, and composer. Double-clicking a conversation also opens a focused window. For tabs, the sidebar, and workspace tools, click **Full workspace** in the new window’s title bar. Your task and unsent draft stay in the same window.

On desktop, hover over a task in the left sidebar, then move to the row you want in the preview and click its copy icon. You get the full value even when the text is truncated or a path starts with `~`. To copy just part of a value, select the text and press `Command+C` on macOS or `Ctrl+C` on Windows.

With the keyboard, focus the task and wait for the preview. Press Tab to move through the task's inline actions and then the copy buttons. Press Shift+Tab to move back.

The preview shows the task title. Other rows depend on the task and device.

- The project name appears when available. If the repository has the same name, only the project name appears.
- The branch and working directory each have a copy button when available, even when both appear.
- Device details appear only when a device name is available. If the device ID differs from the name, use the ID row to copy the full ID without its label. If they match, copy the device name.

Hover over an available conversation and click the **Rename chat** pencil, or right-click and choose **Rename chat**. Enter a name and press Enter to save or Esc to cancel.

During the initial task load, the desktop sidebar shows **Loading tasks…** below the **Tasks** heading. A failed load shows an error and **Retry** in the same position. In priority view, the status appears above the priority list. Background refreshes do not show a loading indicator.

| Feature                          | Steps and limits                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Search                           | Click the magnifying glass, enter keywords, select with arrow keys and Enter or click a result; close with X                                                                                                                                                                                                                                                                                                                                                              |
| Show more / Show less            | Expand a project, then use **Show more** at the bottom of its task list to reveal up to 10 more tasks per click, or **Show less** to return to the default list. **Show more** appears only while eligible tasks remain hidden; **Show less** appears after the visible limit is expanded beyond the initial five. Running and queued tasks remain visible outside the five-task limit, and pinned tasks also remain visible. Neither action changes task execution state |
| Running projects                 | A collapsed project shows one spinner beside its name until the last running task ends. Expand the project to see running indicators on individual task rows                                                                                                                                                                                                                                                                                                              |
| Priority / collapse read / board | Use the task-view dropdown to choose an action, then click the main icon to execute it; expand read conversations from the menu after collapsing them                                                                                                                                                                                                                                                                                                                     |
| Queued executions                | Hover for up/down actions; use the right-click menu to move to the front. Force-start requests immediate execution, so consider resource usage                                                                                                                                                                                                                                                                                                                            |
| Pin, unread and archive          | Use the task-row actions to pin/unpin, mark read/unread or archive; restore from Archived tasks in settings                                                                                                                                                                                                                                                                                                                                                               |
| Delegated conversations          | Assistant-delegated child conversations in the same list indent beneath their parent conversation with curved status connectors. Use the leading chevron to expand or collapse a parent's delegated conversations independently; clicking a parent row collapses other expanded delegation groups. Collapsed parents show a segmented progress ring and count, and automatically expand when a new child starts running or waits for confirmation                         |

<a id="share-conversation-as-issue"></a>

### Share a conversation as an issue

Select text in a task conversation and choose **Share with others** in the selection popover to open the same flow with that text already selected. Confirm participants, assignee and content, then save. Sign in if prompted.

The full source message is shown with the selection highlighted. Only highlighted text is shared by default. Select the expand icon at the top right of the message (**Share whole message**) to include its full content. Select the shrink icon (**Share selected text only**) to switch back. You can also select other messages and load earlier history.

Messages retain transcript order. An empty checkbox means excluded, a minus means only the selected fragment, and a check means the whole message. Click a message to deselect or reselect it. Use the button in its top right to switch between the selected fragment and the whole message.

In a desktop task, select **Share as issue** above the composer. It opens the same creation view as the collaboration sidebar. Edit the title at the top. On the left, choose participants, assign the issue and optionally link a project. On the right, choose what to share and enter a **Description**. Sign in to your team's Wework service if prompted.

You start as the assignee. The first person you invite directly becomes the assignee. If you remove them, the next person in invitation order takes over. When no invitees remain other than groups or agents, the assignment returns to you. Choosing or clearing the assignee manually overrides this default for the rest of the draft. Removing a manually chosen assignee leaves the issue unassigned.

Tasks in the same local project preselect the last project you chose for sharing, even if you canceled. Choose the independent issue option to clear that preference.

- Leave participants and the project blank and select **Create Issue** to keep the issue private. Select colleagues and choose **Create and share** to notify them.
- Choose a project to place the issue on its board under the project's default issue visibility.
- **Content to share** lists conversation excerpts from oldest to newest. Choose **Select all** on the right side of the header to select all displayed messages, or select messages individually. An existing highlighted excerpt stays selected as text. When history is collapsed, the header shows how many selected messages are outside the preview. Choose **Add attachment** or **+** at the left of the attachment row to upload local files. Select attachments in a single row, scroll with the arrows at either end, and open a preview from the top right of a card. Select up to 100 attachments.
- Check who can see the issue in the footer before submitting.
- Expand **More settings** on the left side of the dialog footer to set the status, priority, due date and runtime environment. The issue keeps a snapshot of the submitted content.

When issues shared from this task are available, the **Linked issues** button shows a link icon and a count to the left of **Share as issue**. Select it and choose a title to open the issue. The newest issues appear first. In a small window, scroll within the list to see the remaining titles.

<a id="conversation-interactions"></a>

### Interact inside a conversation

In a task conversation, select a cloud project issue reference in a user message or an AI reply to open **Issue details** in the right workspace. Close the details tab to return to the conversation.

The same capability applies to finding conversations, restoring archived items and selecting targets for operations. Standalone tasks are conversations: ask AI to find a task you accidentally removed, including archived candidates, without first providing its exact title or the time of the action. Describe your goal in the **Codex conversation composer**, then use the buttons, lists or forms in the reply. The interface is generated for your request. To recover an archived conversation, select **Restore** in the candidate list, then use **Open conversation** after restoration succeeds. Permanent deletion differs from archiving; the restoration tool handles conversations that are still archived. When no operation tool exists, a button can open an existing feature. Existing permissions still apply; navigation itself does not perform the operation.

The interface height follows its content, and saved interaction state is restored when you reopen the conversation. You can scroll the conversation with the pointer over a card. Scrollable controls consume wheel movement first, then pass remaining movement to the conversation at their boundary. Use **Expand** for more space and return to the message afterwards. This capability requires personal control access in a Codex conversation and does not grant extra authority to delegated executions.

<a id="inline-web-preview"></a>

### View a web page in a conversation

In a desktop task conversation, two buttons appear at the top right when a local HTML preview in an AI reply loads.

- Choose **Expand preview** and use **−** and **+** to adjust the zoom. Select the percentage to reset to 100%. Choose **Collapse preview** or press Esc to return to the message with your input intact.
- Select the globe icon, **Open in the browser on the right**, to open the original HTML file in a new tab in the task’s built-in browser. This also works from the expanded view and closes it. The tab loads independently, so temporary input stays in the conversation and styles that depend on the conversation theme may look different.

<a id="connection-event-waits"></a>

To resume this conversation later, ask “Check this task again in 5 minutes.” The built-in timer connector (`wework/timer`) starts when the subscription is armed. It accepts fractional minutes and rounds up to whole seconds. The original conversation receives one `timer.elapsed` event when the delay elapses. Delivery requires the executor to be running. If a question is pending, work resumes after you answer.

Connection event subscriptions wait for 30 minutes by default. The model can set `timeout_seconds` when subscribing. On expiry the original conversation receives `connection.wait_timeout` and checks the current source state. If it still needs to wait, it can subscribe again with a fresh `subscription_key` and a new duration.

Select **Wait condition** on the event status row above the composer to expand the full effective condition, including alternatives such as checks passing or failing in one subscription. The left task sidebar indicates waiting, received or monitoring error status and returns to the running indicator when execution resumes.

### Ask AI to wait for connection events

Follow-up turns in Codex conversations receive a summary of subscriptions still waiting for events. The next turn receives an empty list after the last wait ends. The summary reflects the state at turn submission, and AI can query the subscription tool for the latest state. When the conversation has a bound PR or MR, the context includes its link and prompts AI to verify the current commit and use an event subscription if it needs to wait.

A matching event starts a new turn in an idle Codex conversation or guides the current turn in a running conversation. Sending a message also resumes a Goal that is waiting on an event subscription. Events wait for pending questions and approvals to be resolved before delivery.

When a registered event wakes a local conversation, the Executor delivers and deduplicates it locally without fetching the cloud account profile again.

In the **task conversation composer**, ask AI to continue here when a document or another connected resource changes. AI discovers installed connection providers, selects the resource and saves a subscription through tools. No manual schedule setup is required. Ordinary conversations and Goals both support this; available events depend on the provider and account permissions. The device executor must advertise event protocol support. Older devices retain ordinary chat and existing PR status queries; unavailable event actions show an upgrade hint.

A signal icon in the composer and task sidebar marks connection event waits, such as waiting for GitHub checks to finish. The waiting icon in the task sidebar pulses gently and stays still when Reduce Motion is enabled. Above the composer, **Waiting for events; resumes automatically** identifies the source. Triggered events appear as short attributed receipts rather than full model continuation instructions. A Goal also shows **Waiting for events**. The host collects events without repeated model turns. Matching new events continue the original conversation with its model, permissions and workspace. Each subscription delivers one batch; AI can subscribe again when more input is needed. Local tasks require Wework to remain running; remote tasks require their device to be online. Recreating a Remote Docker device requires preserving its executor data volumes and native session directory to recover the original conversation's wait and Goal. No model calls run while the device is offline; the source determines which missed historical events remain available.

After an event arrives and before execution starts, **Event received; waiting for this conversation to continue** explains the pending delivery. An unresolved question or approval takes priority and shows **Event received; waiting for your answer or approval**. The Goal shows **Waiting to continue**, without asking you to start it again. Events never answer human requests or authorize external actions. Click **Cancel watch** on the source status row to cancel that subscription directly without a model call, or ask AI to cancel it. Cancellation also removes the subscription’s queued continuation. Work already started can finish, and a waiting Goal still requires a continuation. If the device is offline, reconnect before cancelling; a failed cancellation retains the watch and offers retry. For a waiting Goal, **Pause goal** also stops automatic recovery; paused, cleared or replaced Goals are never resumed by an old wait.

**Preparing event wait** means setup is still in progress. A setup failure shows **Event wait is not ready; ask AI to check and retry**. If **Connection needs authorization** appears, authorize that connection again. **Reconnecting to resume event monitoring** means Wework retries automatically. For Git sign-in or CLI issues on the local device, select **Open Git hosting settings** on the same row, then return and select **Retry sync**. On an online device with event refresh support, **Retry sync** requests a fresh collection when automatic recovery is unavailable. While Wework is retrying automatically, wait for it to reconnect. **Event continuation needs attention; check this conversation** points to an execution problem; inspect the failure in the conversation. Cancelling a subscription does not resume its waiting Goal; explicitly request continuation when wanted.

AI sets the wake condition, and the connection filters events before starting a model turn. For example, “notify me when the PR can merge” should wait for the aggregate merge state; individual E2E completions should update the connection without waking the model. If all checks must pass, use the aggregate check result as well. Ordinary messages and Goals share this filtering. Instructions for what to do after waking are not event conditions. Unsupported conditions must be explained rather than silently replaced with every-change wakeups.

PR status in the interface shares connector collection with conversation subscriptions. A visible PR continues to update when no conversation subscription exists or its batch has already been delivered. Closing the related views or hiding the window releases that UI observation. Manual refresh uses the same collection path without waking the model. Views on the same device share PR state, while event handling records remain specific to each conversation.

<a id="personal-schedules"></a>

### Personal scheduled tasks

In the **Codex conversation composer**, describe an operation such as “Create a task for today at 18:00”. The AI can generate an interactive interface inside the message for that scenario, prefill known values and let you complete missing fields in its form. Submitting calls real tools and displays their results in place. New schedules inherit the current conversation’s model, workspace and execution settings; Wework must remain running on the owning device.

<!-- ui-source: dsh/ui-automations/src/AutomationsPage.tsx -->

1. In the sidebar, open **Assistants → Personal assistants → Scheduled**. The right pane groups schedules by assistant and lists independent tasks under **Independent schedules**. To configure a task yourself, click **New schedule** and choose **Custom task** under **Run by**.
2. Enter a name and instructions. Choose a new task per run or an existing pinned task; enable a persistent goal only when intended and specify it.
3. For a new task, choose the location, device, project, model and available reasoning effort. The model determines the execution tool. A continuation uses the existing task’s tool. Directory, accounts and plugins belong to the selected device. ACP tools currently do not support persistent goals for scheduled tasks.
4. Choose Monday–Friday, daily, weekly, custom or once; set execution time and custom intervals. Recurring Cron schedules offer **Run only on mainland China statutory workdays**. It uses Beijing dates to exclude statutory days off and include make-up working weekends. Choose Daily to cover every make-up workday; Monday–Friday, weekly and custom Cron schedules retain their existing date constraints. Interval and once-only schedules do not offer this option. Notifications support every run, attention-only or none.
5. The workday filter defaults to off, preserving existing Monday–Friday schedules. It works on local and cloud devices without changing execution location. Save and inspect schedule status; save again after editing. Open work from run history to inspect results: a saved schedule does not prove a successful run.
6. Disable to suspend future scheduling or delete after confirmation. Personal tasks and assistant schedules share this list. Manage project board automations in project settings.

Reopen the details to see the saved project. After an Executor restart, a run that cannot resume is marked **Needs attention** and the schedule can continue at its next due time.

Personal schedules using a cloud model revalidate model access and read the current cloud connection credentials on each trigger, including manual runs. Renewing your login token does not require recreating a schedule; both new tasks and existing-task continuations use current credentials. If login has expired, the model was removed or access was revoked, the run fails. Check your cloud connection and model access before retrying.

## Write a useful request

Include the goal, scope, constraints, and acceptance criteria. For complex work, ask AI to investigate and propose a plan before editing.

Add files, images, code locations, or an Appshot to the composer when they clarify the task. Type `/` to select an available Skill.

Type `@` in the composer and select a conversation or Issue to insert a reference chip. Click the chip before sending, or focus it and press Enter/Space, to open the referenced conversation in the current task pane, or to open or reuse the matching project-space board with that Issue selected; the draft is preserved. After sending, click the same reference in the user message to make the same jump. If the reference address cannot be resolved, Wework does not navigate. If it resolves but the target was deleted or is inaccessible, Wework opens the corresponding task or board and shows the load error or unavailable state there.

Conversation references retain completed visible assistant replies. A later tool-record update does not make a reply process text solely because of record order; explicit process messages and text still being generated retain their phase-based handling.

<a id="recover-conversation-history"></a>

If a task's error card says that the model could not process the conversation history, select **Continue in a new conversation** on the card. The new composer includes a reference to the original conversation. Add what you want to continue, then send. The new conversation has its own message history.

After you send a local image, Wework keeps its preview in the message. The image remains available when you reopen Wework or return to the conversation after switching away. If the original local file is deleted, the preview cannot be restored.

<a id="image-preview"></a>

Local images generated by plugins share the native image gallery and viewer, with each image shown once. Images carrying a prompt show it on hover or keyboard focus and appear under **Outputs** in the task summary; selecting an output opens it in the Files panel. Both Git and non-Git workspaces show available outputs and sources, while Git workspaces retain their available Git actions. If Outputs or another section reports **Failed to load**, choose **Retry** in that section; other summaries remain available. Files are read from their execution device. An offline remote device never causes a read from the same path on the viewer's computer. See [Plugin configuration and image generation](./plugins-and-skills.md#plugin-configuration) for service setup.

Open the task summary in the top-right corner to see up to three entries each under **Outputs** and **Sources**. For a longer list, choose **Show N more** within that group, then **Show less** to collapse it again. XLSX and CSV spreadsheets that a reply links as deliverables are also listed under **Outputs**; spreadsheets only changed during the task, without a link in the reply, are not.

In a desktop task, click an image thumbnail in the composer or transcript to open the preview. Point to a detail and scroll the mouse wheel or pinch on a trackpad to zoom. Drag the enlarged image to pan, or choose **Fit** to see the whole image. Use the header to zoom, download, open a local image in its default app, or move the image to the right-hand Files panel and continue editing in the same task. For local images, the **Open with** menu lists installed editors and can reveal the file in the file manager. In tasks where you can send messages, use the bottom toolbar to mark up the image or pin comments. Markup supports pen, text, shapes, selection and movement, erasing, undo and redo. You can add pinned comments alongside markup and add instructions before sending. When editing markup on a composer thumbnail, choose **Save** in the preview or Files panel to replace the draft attachment. Send the draft when ready. In comment mode, choose **Save comment** beside each pin, then **Send** in the bottom toolbar. The sent message includes each comment and its image-relative coordinates. With **Erase**, brush over an area before sending. **Remove BG** or selecting a **Resize** ratio sends an edit request immediately. The task model handles the request and the original image and unsent draft are preserved.

### Voice input

Select the microphone at the bottom of the task composer to start voice input. On first use, follow the prompts to prepare the speech model and grant system microphone permission. You can also click the gear on the left of the status bar, choose **Personal → General** and prepare the model in **Voice input**, below the basic preferences. This section appears when the official voice plugin has loaded and does not require Experimental features. Opening the page does not download a model or start recording.

Start with **INT8 (lightweight)** for everyday dictation to reduce download size and memory use. If it makes frequent recognition errors, try **FP32 (full precision)**, which retains full 32-bit floating-point precision with a larger download and higher memory use. Both the settings page and the first-use setup dialog explain these choices.

While voice input is requesting microphone access, recording, transcribing, or showing feedback, other actions on the left of the composer are hidden and voice controls remain available. Finishing or cancelling restores those actions. Switching conversations also exits voice input.

Stop recording to transcribe. The recognized text is inserted at the position captured when recording started, ready to review, edit, and send. Cancelling leaves the draft unchanged. If you edit the draft during recording, the transcript is retained; select **Insert text** to insert it at the current cursor position.

Voice input reuses the official DSH plugin. Once downloaded, the default local recognition model transcribes on the device.

### Edit Markdown and tables

Pasted Markdown appears as editable content in the composer. Sent messages also render tables, lists, bold text, and code. Use `Shift+Enter` for a new line and `Tab` / `Shift+Tab` to move between table cells.

Hover over a message table to copy its Markdown or expand it; press `Esc` to close the expanded view. Click an HTTP/HTTPS link in the composer to open its actions. Sent links open using your browser preference. Text appended after a pasted link stays separate and does not change its destination.

## Repair a PR from the task sidebar

Click the PR/MR status beside a task and choose **Continue fixing with AI** when an abnormal status is shown. For a running task, the repair request guides the current response. For an idle task, it starts the next turn in the same conversation. If the current response finishes just after you click, the request is sent as the next turn. Delivery failures show an error so you can try sending again.

<a id="task-board-association"></a>

## Add a conversation to a project-space board

When an Issue is linked, the AI uses the conversation for ordinary follow-ups such as confirming a requirement or adding a constraint. It accesses the project space when you explicitly ask it to look up or act on the Issue, or when the current request requires Issue information missing from the conversation.

Runtime task and private conversation titles are independent of the bound Issue title. Runs started from tasks, Issue details, or Collaboration never overwrite an existing Issue title when the conversation title changes. Edit the title in Issue details to rename the Issue.

After enabling Experimental features, open the composer's **+** menu and select **Project space**. Selecting a space opens the **Add to "Project space name"** dialog even before a new task sends its first message. Choose **Create board task** or **Link an existing board task**. Confirmation saves the choice; the first message creates the card or links the selected Issue. Cancelling keeps the previous selection. Select the current space again to change the association choice or target Issue.

The selected destination appears as **Add to board · Project space name** below the composer so you can confirm it before sending. A project space inherited from the local-project automatic-join setting appears through the same control and creates a new board task after the first message by default.

For an existing task, open the right-side **Environment** panel and select **Link project space**. You can link the current project or task to a local or cloud project space, or quickly create a task in that space. Local-space operations remain on the current device; cloud-space operations use shared cloud data.

When creating an issue in Collaboration, enter at least a title or content. If you enter content only, Wework preserves the complete content as the description and generates a title using the same rule as the regular task composer. A manually entered title takes precedence when both fields are present.

After selecting **Let AI handle it** or clicking **New task** under **Linked tasks** in an issue detail, use the task composer to choose a local project, workspace or worktree, branch, and execution tool (such as Codex, Antigravity, or Claude Code) with one of its models before creating a local run linked to the issue. Project spaces and local code projects are separate resources. After a task is created successfully, Wework remembers the most recently used local project and workspace for that project space on the current device. The next task created from the same project space preselects that location, and a successful task created after a temporary selection change updates the mapping. The mapping does not sync to other devices.

When an issue already has linked tasks, the **Linked tasks** section directly shows every running task and the two most recent tasks. If more history is available, use **Expand** and **Collapse** instead of opening a separate task-list view. The action for creating another task appears beside the section heading.

If the task count cannot be read, the task summary above the composer shows **Task count failed. Retry**. Select it to read the current Issue's linked-task count again. A failed refresh preserves the last successful count and does not prevent sending messages.

After a task is linked to a board, select **Change board link** from the task summary above the composer, then choose the destination project space. When changing the link is supported, the entry remains available while project options refresh or are temporarily empty; you can select a destination once the options load. Wework offers two choices:

- **Create board task** creates and links a card using the current task title and execution status.
- **Link an existing board task** searches editable cards in the destination board by task ID or title and links the current task to the selected card without changing that card's status.

When the destination differs from the current board, Wework asks you to confirm the move. After confirmation, the runtime task keeps only one user-selected board link. The original board card remains in place but is no longer linked to the runtime task. A newly created card enters the column that matches the current task state; for example, a settled task awaiting confirmation enters **In review**.

### Review board-task progress

The linked-task progress area does not repeat the runtime task title. While a task is running, the first row shows the latest AI text or thinking state, and a second indented row with a short vertical guide shows the most recent tool or edit action. PR/MR status remains a trailing action. After execution stops, the card shows only the last non-empty line from the final response of the latest turn and never falls back to an older turn. Unread cards use a distinct blue-accent background and border in addition to the unread indicator, then return to the standard card style after they are opened.

Click a card to open a lightweight task workspace without leaving the board. It initially shows the latest user message and AI response, reusing the Task conversation's thinking, tool-call, and file-edit rendering. Longer conversations scroll inside the transcript area, and **Load earlier history** fetches older turns. The composer stays on one line until clicked, then expands with the same quick phrases and actions available in Task conversations. While the composer is active, the preview stays pinned until its top-right close button is clicked. When one board task has several tasks running, the preview initially lists a summary for each one. Selecting an individual task narrows the preview to that task's progress. To open the full Task page, use the corner action that appears at the bottom right of the currently hovered or focused card; the action does not appear on the other cards at the same time.

### Create the first project and hand work to the device assistant

When you enter Collaboration with no projects yet, Wework presents one continuous getting-started path: create a project, create an issue, hand it to an assistant, then review and accept the result. Select **Create project** first, then choose a local or cloud collaboration space; storage location is not split into separate entry points before the project flow begins.

When an executable issue is open in Wework, its detail view shows the **Device assistant**. It represents the default execution environment on the current device and uses the models, plugins, Skills, local files, and desktop capabilities already available there. Selecting **Hand off to Device assistant** opens the task composer. The resulting run stays linked to the current issue so its result can be reviewed and accepted from the issue.

The Device assistant is not a separate cloud Agent that must be created, and it does not synchronize device accounts, files, or system permissions to other devices. To reuse or share a stable prompt, plugin, Skill, or MCP configuration, create an Agent and configure its capability source explicitly; device-specific capabilities still depend on the device that runs it.

## Manage project-space automation

Project spaces provide an **Automation** entry that manages robot members and their execution queue in one place. A robot can be assigned as the owner of a project task: it claims the task, executes it on the local or a selected device, and writes the result or failure back into the task comment thread for human acceptance.

The execution queue shows each robot task's state (pending, queued, claimed, running, failed for retry) and supports keyword search. Completed automation runs remain as comments in the task detail, where a human can accept the result or ask the robot to continue.

Robots in a local project space can only bind to the local executor or a companion App device; cloud devices are reserved for cloud project spaces. The local App claims the queue every 3 seconds, keeps running tasks leased, and automatically requeues runs that were interrupted after their lease expired, so a run can never stay stuck in "running".

### Run a cloud device on this machine (for development testing)

Robots in a cloud project space can execute on cloud devices. During local
development you can register this machine's executor as a `device_type=cloud`
device with the repo script, so the cloud-device dispatch path can be verified
locally:

```bash
bash executor/scripts/dev-cloud-device.sh start    # start and keep online (idempotent)
bash executor/scripts/dev-cloud-device.sh status   # show running/online state
bash executor/scripts/dev-cloud-device.sh restart  # restart manually
bash executor/scripts/dev-cloud-device.sh stop     # stop
```

- The default device id is `cloud-device-dev` (override with `DEVICE_ID`); it
  appears under "cloud devices" in the device list after registration.
- The script builds the latest executor and watches `executor/src`,
  `Cargo.toml`, and `Cargo.lock`; source changes trigger an incremental build
  and dynamic executor restart. It also mints a 30-day token from the
  `backend/.env` secret and uses an isolated executor home and Codex home (it
  never reads personal Codex credentials).
- When creating a robot, choose the "cloud" execution environment and
  `cloud-device-dev` as the device; assigned tasks then execute locally through
  the cloud-device protocol and write back comments and execution records.
- Runtime data and logs live in `~/.wegent-executor-cloud-device/`.

<a id="task-execution-tool"></a>

## Models and devices

The model provides the AI capability; the device determines where files and commands run. Local models run on the local device. Cloud models and devices require a Wegent connection.

On desktop, choose **Tasks → New task** or open a conversation. Click the model picker at the bottom right of the composer. When tool switching is available, the picker shows the tool and model names, for example **Codex · GPT-6.3 Astra · Medium**.

Choose an execution tool, for example **Claude Code**. The picker lists only its available models, grouped by source. **Native models** use the selected tool’s own account or settings. Cloud models carry a **Cloud** badge. If the selected model supports reasoning effort, adjust the slider that appears. Choose **Model list** to go back.

- Search by tool or model name. Click the pin next to a tool to keep it at the top, or click again to unpin it. When you switch back to a tool in a new task, Wework restores the last model you used with it if available.
- In a narrow window, choose a tool first to see its models. If Claude Code offers **Don't specify a model**, select that option to chat using its local configuration.
- New regular tasks start in single-task mode. To send the same message to several tools or models, click the **Multi-select** icon to the right of **All tools** in the left pane. Click **Add task** in the **Parallel tasks** list and choose a tool, then a model. The next time you open the list on the same account and device, Wework restores your selections. See [Run multiple models in split view](./user-guide/model-settings.md#parallel-models).

<a id="workspace-coding-chat"></a>

### Start a coding session

1. In a desktop task, choose a local workspace. Open the bottom panel or right workspace and click **+ → New coding session**. The new chat uses your current working directory. If you start from an existing task’s right workspace and the window supports split panes, the chat opens alongside the task on the right.
2. Open the model picker at the bottom right of the composer and select a tool and model. You can [add a tool](#add-local-tool) here if needed.
3. Type a request such as “Summarize how to start this project” and send it. The reply appears in the conversation. Reopen the task from the sidebar to follow up.

<a id="acp-session-settings"></a>

### Adjust ACP session settings

In an existing regular ACP task, wait for the current reply to finish and select **ACP session settings** on the composer toolbar. Choose a mode, change a selection or toggle a switch, then select **Save**. Changes apply only to this task at the start of the next turn. Reopen the dialog to check saved selections.

Options depend on the agent. Use the existing composer controls for the model and managed approval modes. If settings change, reopen the dialog, review the latest options and save again.

### Use attachments and local tools in an ACP task

Attach a screenshot or audio file in the composer and send your question. When the runner supports the format, Wework includes the content in the message. Each turn has an 8 MiB total budget for inline attachments. Local files beyond that budget are sent as resource links and require file access on the runner.

In an interactive personal task with full access, a runner can ask Wework to read or write workspace files or start a terminal command. Review the path, proposed contents or command arguments in the approval card. Approval applies to one request. A terminal must start in a task workspace, but the approved program runs with your user permissions and may access resources outside that directory.

For web authorization, check the destination before opening it, then follow the instructions on the site. Cancelling the task withdraws pending approvals and stops managed terminals for that turn.

<a id="add-local-tool"></a>

### Connect a local execution tool

Wework automatically detects local execution tools. After installing or removing a tool, reopen the model picker at the bottom right of the composer to see the change.

If Codex is installed on this computer but has no available models, **Set up models** appears next to **Codex** under **All tools**. Click the row to open [Model settings](./user-guide/model-settings.md#model-controls) and sign in to Codex or add a custom model. You can also sign in to Wegent to sync cloud models. Opening settings keeps your current tool selected. Once a model is available, you can select Codex or add it to a parallel task list.

The picker lists command-line tools detected on this computer. Select a row marked **Set up** to open the connection form or Coding tools settings without changing your selection or draft. For tools that were not detected, open **Add execution tool** to see setup options.

Choose this computer as the execution device. Open the model picker at the bottom right of the composer and click **Add execution tool** at the bottom of the tool list. If you’re using another device, connect the tool in [Coding tools settings](./settings.md#local-coding-harnesses) on that device, then return to the composer and reopen the list.

- If you installed an ACP-compatible version of OpenCode, Kimi Code, Gemini CLI, GitHub Copilot, Qwen Code, Cursor, or Grok, choose the corresponding action, such as **Connect Kimi Code**. Sign in to the tool first if required.
- For another compatible tool, click **Add ACP tool** and enter the instance name, executable, and required arguments.
- In either form, click **Connect and use** at the bottom. Once Wework finds an available model, it selects the tool automatically. Your draft stays in the composer until you confirm the model and click Send. If no models appear, check the tool configuration and click **Retry**.
- For Antigravity, choose **Sign in to Antigravity** or **Antigravity · App Key** and finish setup in [Coding tools settings](./settings.md#local-coding-harnesses). If Wework cannot find Claude Code, click **View Claude Code installation guide** for the official instructions. Return to the composer to choose the tool after setup.

### Choose a tool for a collaboration task

Collaboration tasks have a separate tool selector, available with experimental features off.

- **Collaboration → Project → Issue detail → Linked tasks → New task** (or **Let AI handle it**): click **Choose execution tool** or the current tool name in the task composer toolbar (visible for new task drafts without a fixed run configuration).
- **Collaboration → My work** (task composer) or **Collaboration → New item** (when switched to task mode): click **Choose execution tool** or the current tool name in the composer toolbar.

To have a cloud Wegent Agent process project tasks automatically, configure its robot and execution environment under project-space **Automation**.

### Choose a model and reasoning effort

If the tool list fails to load, click **Could not load execution tools. Retry**. If the current tool has no available model, Wework keeps your draft. Choose another tool or open [Model settings](./user-guide/model-settings.md#model-controls) to add a custom model or sign in to sync cloud models.

When a single model supports reasoning effort, the composer shows the current level next to the model name. Check the selection mode before moving the slider.

- **Recommended model set**: each slider position selects a model and reasoning effort combination. Moving the slider can change models. Other model sets display their own names.
- **Fixed model**: after you explicitly select a model, the slider changes only that model's reasoning effort. Use the reset button to restore the default recommended model set.

The model list groups models by local ChatGPT account, cloud models, and custom models. Scroll the list to see more options.

Wework remembers the model, selection mode, and reasoning effort separately for new-task defaults and active tasks. Returning to the page keeps an explicitly fixed model fixed, even when it also belongs to the recommended set:

- With no task open, the composer selection belongs to the current draft and the next new task. Standalone tasks save this selection as the default for later new tasks.
- When a local project follows the global default, a project-composer selection updates the global new-task default used by later standalone tasks and other projects that follow the global default. When a project defines its own model and reasoning effort, a temporary composer change applies only to that task; starting another task restores the project default.
- After a task starts, its model and reasoning effort belong to that task. Sending a follow-up persists the latest selection, so returning to the task restores it without changing the new-task or project default.

After a conversation starts, you can still switch between official GPT/Codex models and third-party models. Wework asks for confirmation when the selected model changes, and the new model applies to the next message.

In an idle regular local task, use the same menu to [switch tools](#portable-handoff). In a bound Issue task, you can only switch between models supported by the current tool.

In Codex tasks using official OAuth, official GPT and third-party models share the same compatibility layer. On a switch, the executor clears encrypted reasoning or compaction state owned by the previous provider. If third-party history stores readable reasoning in `reasoning.content`, the request sent to official GPT promotes it to `summary_text` and clears the restricted `content` array. These changes apply only to the outgoing copy; the original thread history stays intact. Portable messages, tool results, and other context remain available, so switching models does not require a new conversation or a reference to the old one.

## Control a running task

A collapsed project shows one spinner until its last running task ends. In an expanded project, individual task rows show their running status. Expanding or collapsing the task-history list does not change execution state. When you continue a conversation, completion from an earlier turn does not end the new running turn; its indicator clears when the current turn ends.

Context compaction is shown as complete only after its turn succeeds. Plugin synchronization and idle-only process restarts wait during compaction, and a failed or interrupted compaction is not shown as successful.
A response timeout does not mean compaction has stopped. A live compaction retains its activity protection until its native turn ends; use Pause to interrupt it.

While a start request remains unconfirmed, a previous completion snapshot cannot clear its running indicator. Once the executor confirms execution has started, completion of the current turn ends the running state normally.

| Action                  | Shortcut                       | Use it when                             |
| ----------------------- | ------------------------------ | --------------------------------------- |
| Send after the response | `Enter`                        | Queue the next instruction              |
| Steer the response      | `Command/Ctrl + Enter`         | Adjust the current direction            |
| Interrupt and send      | `Command/Ctrl + Shift + Enter` | Stop an incorrect direction immediately |

While a local Codex task is running, you can steer it with text, images, and files, or send attachments alone. If an attachment is unavailable, the message stays in the queue so you can edit it and retry.

Interrupting stops the current response but does not roll back completed file edits or commands.
If a command's exit result arrives after the response stops, its tool entry still updates to show the outcome and any output received.

<a id="subagent-activity"></a>
In a task conversation, lines connect the delegating agent on the left to its subagents on the right. An envelope travels out when work starts and back when it finishes. Each row shows **Working**, **Done**, **Interrupted**, or **Failed**. The lines and labels remain visible when you turn on Reduce Motion. Select a subagent to inspect its tool calls and results on the right.

On desktop, select a multi-agent summary in the conversation to expand the corresponding turn in the **Subagents** panel and focus the relevant subagent. If you see an inline subagent instead of a summary, select it to open its conversation, then select **Back to graph** to see its turn. Only turns with subagents appear. The newest appears first and opens by default. Earlier turns start collapsed. Select a heading such as **Turn 1** to show or hide its graph. The status counts remain visible.

Each turn opens directly to a graph showing all members and nested assignments on one canvas. Lines connect each member to the agent that assigned the work. Dashed lines and moving envelopes indicate work in progress. Drag the background to pan. Use **Zoom out** and **Zoom in** in the lower right. When the avatars are small, use **Choose a subagent** next to the zoom controls to open a conversation by name. Hover or focus an avatar to see the name, status, and assigning agent. Select it to open the conversation. Select **Back to graph** to return to the turn and restore focus to that member.

While a subagent is running, an empty task composer shows the Stop button. Enter a draft to show the Send button and send a follow-up message.
When you reopen a stopped reply, Wework checks the child thread’s execution history. An interrupted subagent shows **Interrupted**. Select it to read the output saved before the interruption.

<a id="question-answers"></a>

### Answer AI questions

When Antigravity asks several questions at once, answer them on the same card. Checkboxes let you select multiple options. You can also type your own answer in the corresponding field. Click **Submit** to continue the task in the same conversation.

Question cards show the full question above the answer field. Long questions wrap, and oversized cards scroll. Questions without options remain visible while you type. Enter your answer in the field labeled “Type your answer”, then click **Submit**.

The pending question stays in the composer as you scroll through the conversation. When you submit a text answer to an asynchronous question, the conversation shows the question and answer together. Later messages appear separately.

Paste or drop files and images into the answer field. Use `Shift + Enter` for a new line and `Enter` to submit. Selecting an option keeps your custom draft; editing it again or pressing Enter in the field submits the custom answer. Selected options survive collapsing and reopening the card. If attachment handling fails, paste again to retry, or close the error after processing finishes to discard the failed attachment and submit text. An attachment alone can answer a question or provide plan feedback.

On business question cards, **Skip** hides asynchronous questions without sending a message or starting another AI reply. Blocking questions receive empty answers to end their wait. **Collapse** preserves the text and attachment drafts. **Talk it through** opens a discussion and lets you fill an answer for review before submitting. Permission approvals and connector authorization keep their existing controls and do not offer business-question skipping.

In an assistant conversation, you can send your next message right after skipping an asynchronous question. The skipped question stays in **Needs your input**. While a question is only collapsed, or a permission request is pending, new messages are blocked. The notice above the composer explains why; select **Go to request** in it to open the item you need to handle first.

<a id="portable-handoff"></a>

## Switch execution tools in the same conversation (Portable Handoff)

In an idle regular local task, open the [model picker](#task-execution-tool) at the bottom right of the composer. Choose the tool that will take over, then a model. Before switching, wait for the current reply to finish and queued messages to send, then resolve any pending approvals or questions.

- **No side effects before sending**: Switching tools updates only the local draft state, refreshes the permission pill to match the target tool's real supported modes, and shows a compact banner above the composer with a **Restore original tool** action.
- **Automatic bounded handoff on send**: Pressing Enter freezes the outgoing segment (preserving its original native `sessionId` permanently) and starts a clean native session on the target tool with bounded handoff context (default 16,000-token cap covering the original goal, workspace Git state, recent turns, and key outcomes; your new prompt is never truncated).
- **Inspect segments and native session IDs**: Expand a handoff divider in the timeline or open the right-side **Environment** panel to view and copy each segment's execution tool and native `sessionId`. Protected Stand-in role tasks, scheduled tasks, and archived conversations keep their original tool binding locked.

## Use the personal supervisor

Open the composer's **+** menu in a new or existing local conversation and select **Personal supervisor**. While the main AI works or after each completed turn, the executor runs an independent read-only background check against your supervision principles (covering plan/spec review, code review, requirement checks, progress monitoring, or general verification) to catch goal drift, missed constraints, destructive actions, and blocked loops. Supervision is a regular feature and does not require **Experimental features**. It does not fork the original task, and checks continue without keeping the task view open.

- **Intervention modes**:
  - **Suggest** shows a correction card above the composer. When you click **Send**, the executor checks the current conversation segment and supervisor settings revision. In a synced personal conversation with a verified account, a suggestion sent while Codex is replying queues for the next turn so other devices can show the full exchange. **Fill as draft** appends the suggestion to your existing draft. You can also **Dismiss** it.
  - **Auto-correct** starts a follow-up when idle. In conversations with personal sync, corrections queue as separate turns. If you switch accounts during a review or the account cannot be verified, the correction stays pending for your confirmation and does not count toward the limit. In other conversations, a correction can steer an active Codex response. The default limit is 3 automatic corrections per user message, adjustable from 1 to 10. At the limit, the conversation switches to **Suggest**. Your next message resets the counter and restores automatic corrections.
- **Trigger modes**:
  - **Periodic interval (≥60s)**: checks on a repeating schedule (fast read-only mode only).
  - **After each turn**: runs automatically whenever the main AI finishes a turn; supports both fast and deep read-only inspection.
  - **Manual only**: runs only when you click **Review now**.
- **Inspection depth & read-only isolation**:
  - **Fast read-only check**: zero tools; sends recent visible progress together with a bounded workspace Git diff (covering commits since the task baseline plus uncommitted changes while excluding untracked files and sensitive paths such as `.env` and private keys by default).
  - **Deep read-only check**: available with isolated **Codex** or **Claude Code** supervisor models, exposing only four host-enforced read-only tools (`read_file`, `search_code`, `read_diff`, `list_files`) under a 24-call / 64 KB per-evaluation cumulative budget with live workspace containment, denylist filtering, and config-revision re-verification before every call. Generic ACP providers are disabled as background supervisors because read-only isolation cannot be guaranteed.
- **Optional focus targets and data sharing**. Enter one workspace-relative path per line. File names can contain commas. You can also specify a Git commit range such as `HEAD~1..HEAD`. Before you save, a notice explains which workspace summaries or read-only tool outputs the supervisor model receives.

With auto-correct enabled (outside manual-only mode), a background task sends its completion notification after the supervisor confirms the latest response needs no correction. Supervision settings belong to the current task and appear in the right-side **Environment** panel with status, next scheduled time (for interval mode), and **Review now**. Default principles can be maintained under **Settings → Context**.

## Inspect failures and retry status

While a reply is retrying, the processing area distinguishes server overload, rate limiting, and reconnection, and shows attempt counts when supplied by the runtime. The status disappears when progress resumes. A terminal failure shows the relevant timeout, connection, or overload message below the reply, with **Retry** and **Switch model and retry** when available. Select **Error details** to expand the original diagnostics, or select it again to collapse them. Internal recovery information such as an app-server restart appears only in these details. A response timeout means no progress arrived within the stated interval; it does not establish that the model provider was slow.

<a id="retry-git-summary"></a>

Select **Toggle summary** in the top-right corner of the task and look under **Environment**. If the workspace is available but Git information fails to load, select **Retry** beside the message to read the branch and change counts again. This leaves the repository unchanged. The counts beside **Changes** stay blank while unavailable. A confirmed count of zero additions and deletions appears as `+0 -0`.

<a id="processing-activity"></a>

## Review the processing timeline

The **Processed** section in an AI response displays tool calls from top to bottom by their actual creation time. Even when executor events arrive out of order, commands, file operations, and other tools created earlier remain above later activity so the timeline reflects the real execution sequence.

Completed processing activity is summarized by type. Terminal commands and Node.js REPL JavaScript calls count as commands, MCP and other capabilities count as tools, and file reads or edits use their own categories. Expand the processing area, then select a row or its chevron to inspect the details. The collapsed row uses a readable short name; the detail view shows the full tool name, invocation input, and returned output. Status-only activity without input or output does not show an empty disclosure control.

Expanding a successful connection event provider lookup shows the total number of providers and how many are ready. Select **Show full result** to view the catalog, including availability and subscription parameters.

A plan generated in Plan mode remains part of the visible response instead of being placed inside the completed **Processed** disclosure. It stays directly visible after restoring a background task or reopening the conversation. Ordinary commands, file operations, and tool calls continue to use the summary and disclosure behavior described above.

## Manage conversations

Conversations can be continued, renamed, [copied to another device](./devices.md#copy-task-to-device), or archived. Project conversations stay under their project. Standalone conversations appear in the conversation list.

You can click Archive on several tasks in succession. The notice at the top names the task and gives you 8 seconds to click **Undo**. The × button dismisses the notice and leaves the archive scheduled. When that window expires, the request joins the same queue as batch archives. Tasks leave the list once they are successfully archived. If you already have Archived tasks open, the list updates automatically.

Right-click a started task and select **Move to project** to place it under another available project on the same device. The task retains its session, history, and execution directory, and remains under the destination project after restarting Wework.

<a id="export-conversation"></a>

### Export a conversation

Click the **Export conversation** icon (an arrow pointing up out of a square) in the conversation title bar, or select **Export conversation** from the conversation item's menu in the sidebar. Choose Markdown or HTML to export the complete conversation. Before exporting, choose whether to include the message body, tool calls and file changes, thinking, images, and other attachments. Included tool calls, file changes, and thinking are collapsed by default in HTML so the conversation remains easy to read.

- **Markdown** includes only the message body by default; images are not selected by default. A text-only export creates an `.md` file. Including images or other attachments creates a ZIP archive whose Markdown file references the packaged assets with relative paths.
- **HTML** includes the message body and images by default. Images are embedded so the HTML file works offline. Including other attachments that must remain separate creates a ZIP archive.

After you choose a save location, the export window continues to show packaging and writing progress. It reports completion only after the background export task finishes and the destination file is confirmed. When replacing an existing file, a failed write leaves the original file intact.

To branch from a completed AI response, move the pointer to its message actions and choose **Continue in new task**. The new task keeps the conversation context through that response and uses the same workspace. The source task and later messages remain unchanged. The action is hidden for streaming, cancelled, or unmappable Codex turns.

When you switch away while viewing the bottom of a conversation, Wework preserves its follow-latest state. Returning to a conversation that continued streaming in the background shows its newest content. If you scrolled upward before switching, Wework restores that reading position instead.
