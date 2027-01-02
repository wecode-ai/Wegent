---
sidebar_position: 12
---

# My assistants

During initial assistant setup, if only this computer is available, choose **How to connect** below the device picker to see [cross-device instructions](./tasks.md#delegate-to-another-computer). This leaves the assistant’s execution device unchanged.

<a id="delegate-work"></a>

Choose **Assistants** in the desktop sidebar. The default assistant opens on your first visit. After setup, with the assistant running, open **…** (More tools) to the right of the sidebar magnifying glass, select **Delegate work** and check the recipient on the right. Describe the goal and expected result, then send. To continue a conversation, select an assistant in the list.

## Start collaboration from an assistant conversation

Describe the recipient, expected outcome, and material you may share. For example, ask your assistant to check Friday’s release plan with a colleague and bring back their reply. Work goes to the colleague’s account. They can handle it personally or use their own assistant settings. Senders cannot select someone else’s private assistant.

- Independent Issues need no project. Assistants can look up an exact account or find an enabled agent by resource name and scope. Resolve ambiguity before sharing. An agent needs a current instance address and authorized device and model resources.
- For separate deliverables, ask your assistant to assign child Issues under an existing independent Issue and set a due date. For example, ask the engineering and QA leads for individual reports by Friday under the quarterly review. Each child has its own audience. Parent participants do not automatically gain access to other people’s reports. Check each response before compiling the summary. When sending an assignment reminder, the service checks the Issue version and assignee again. Review progress if the Issue has changed, been archived or been completed. You can still mention other participants in ordinary discussions.
- Reference the original Issue to continue the same work. A follow-up to a person is visible to readers of the Issue discussion. Share only appropriate material. A private agent result comes back to the initiating conversation. Publishing it requires a separate decision.
- The initiating conversation tracks feedback. Assignment confirms receipt only. If delivery is uncertain, check the original Issue before sending again. When the source requires human review, confirm the action through the Issue interface. Assistants processing connected messages also need independent Issues enabled in their reception scope.
- Project work keeps its own team, agents and permissions. Assign work from the original Issue or contact a configured external agent in the discussion. Routine questions can be answered directly in chat.

## Ongoing Issue collaboration

Assigning an Issue or mentioning a member wakes their enabled, project-connected stand-ins that match its tags and allow automatic handling.
You can mention yourself: eligible stand-ins receive the event without a human self-reminder.
The same stand-in reuses its conversation for the same Issue. Reassignment retains history but still requires fresh authorization.
Reassignment, unassignment, deletion of the original mention or pausing automatic intake still allows continuing and retrying the conversation, including synchronizing public replies.
Manually starting a stand-in does not require assigning the Issue to yourself and never changes its assignee. Automatic intake settings select new work without restricting explicit user actions. Current project and Issue access and execution permissions still apply.
If the initial startup fails, retry from the original Issue without deleting its conversation or reassigning it. Recovery resumes an existing native session or starts one within the original task. The latest startup failure's code, redacted message and timestamp remain available after retries and restarts in the conversation query's `startup_failure` field.
Substantial assigned work runs in native subagents without requiring an extra delegation request. The default assistant coordinates the work, verifies the result and answers simple questions directly. You can check the receipt when the assistant accepts an assignment. Verified replies appear on the Issue. Routine progress stays in the execution conversation. The assistant can post a material change, a blocker or a question that needs your input. Native approval requests still appear when required. You can continue commenting while subagents work. The assistant handles follow-ups in order.
Reply directly to a stand-in comment without another mention to continue with that role. Private chats, reasoning and tool activity are not published.

Live and previously posted stand-in replies on an Issue show the owning user followed by the role in parentheses, for example “Alex (Assistant)”, so participants can distinguish different users' stand-ins. A user ID appears while the member name is unavailable and updates to the name when member information loads.

<!-- ui-source: src/features/todo/StandInSettingsPage.tsx -->
<!-- ui-source: src/features/todo/StandInOverviewPage.tsx -->

<a id="stand-in-chat-and-desktop-notifications"></a>

## Stand-in chat and desktop notifications

Open **Assistants** in the sidebar and select an assistant to see task updates in chat. Select a card’s summary to read the full reply. To handle the task yourself, choose **… → Open original task** on the card. The same menu includes links to the related Issue, PR or MR when available.

When updates for the same task arrive in a row, the card shows the latest one. Expand the history on that card to read the earlier updates. If a chat message or another task interrupts the sequence, earlier updates stay in place as expandable rows. The latest card omits updates already shown elsewhere in the conversation.

When the assistant flags a handoff, risk, uncertain outcome or failure, select a suggestion or **Ask assistant to continue** on the card. Review or edit the instruction, then select **Send to assistant** to send it to the original task. If submission is unconfirmed or the task has changed, check the original task first. Assistant responses on Issue tasks may be visible to other participants. Sign-in and native approvals still require their usual confirmation. Approval to run CI does not include merging a PR.

Select **Later** to collapse the actions without scheduling reminders. When you’re ready, select **Resume** on the card or expand the task in **Work report**.

Select **Work report** in the upper right of the assistant chat to see a brief and task details for today, yesterday or the last seven days. Switch assistants to see their reports. Select **Back to chat** to continue the conversation.

When work starts automatically from a collaboration project, DingTalk, email, GitHub, GitLab, another connection or a calendar schedule, successful runs appear in **Work report** and the original task. The assistant skips the extra completion message in chat. Replies in the original channel and approval flows stay the same. Reminders and reports you explicitly request still arrive in chat when due or when the requested condition is met. You still receive results for tasks you assign or run manually, along with alerts for failures, approvals and decisions that need your attention.

The assistant checks separately whether you still need to make a decision. If you do, it alerts you in its own chat even after completing a review, reassigning an Issue or creating an external to-do. If the completion report omits that check, the assistant reviews the original task first. Unresolved requests, material risks and unconfirmed outcomes appear under **Needs you**. The assistant explains the next step in chat when you need to act. AI delegations, pending replies, external events and follow-ups stay **In progress**. Expand **AI in progress** and select **View delegation progress** to open a single linked specialist task. For multiple specialists, open the original task and expand its delegation list. The report names the participant or event when known. Older runs without a target show **Awaiting result**. When a handoff has an agreed checkpoint, the assistant schedules a progress check. A new run or resolution supersedes the old check. The report and recent activity reflect the same confirmed outcome.

Under **Today**, **Ongoing from earlier days** lists unresolved work separately. Expand a row to see the last run. Prior runs do not count toward today’s workload or duration. Without an agreed time the assistant keeps the work visible and schedules no default check or automatic nudge.

Select **All sources** beside the search field in the work details and choose a source such as DingTalk or a collaboration project. The menu shows the number of tasks per source for the selected period. Status counts reflect the selected source. The brief and time summary cover all sources. Changing dates keeps your source selection. Choose **All sources** to clear it.

You can also search by title or project, filter by status, or sort by duration or update time. Expand a task to view individual runs and open the original task or Issue. Each run counts on its local completion date. Active work appears today. A task counts once per period and its run times add up. Parallel tasks count separately. Each task retains up to 32 timed runs over seven days. Approval and input wait covers only interruptions during the run. Asynchronous specialist work is excluded. Durations without a breakdown appear separately. Tasks with no timing data do not affect the average.

<a id="assistant-execution-mentions"></a>

Type `@` in an assistant conversation and open **Device projects** to browse projects or search by name. Each project shows its device. Open **Online devices** and select a device to choose **Use this device** or browse its projects. Your selection inserts a reference chip in the draft. Project chips also show the device name. When the same message asks to create a task, the assistant uses the selected device and project. If the project binding fails, the assistant reports why. You can then ask it to create a task using only the directory.

From **Collaboration → My work**, the right-hand **Stand-in** tab lists work by role. Select work to continue its original task conversation inline. The home only lists Issue-related work and exposes **Assistant settings**. Select **Chat** to talk with the stand-in about collaboration. Board connection guidance remains until an enabled identity connects an accessible board. The home keeps the assistant tab and one Issue detail tab; opening another Issue replaces the current detail, while reopening preserves drafts and private chat is not automatically published to Issues.

Keep sending requests when the previous reply ends or a background result starts another reply. Messages are delivered into the original conversation according to the current turn state.

When you save an assistant prompt, its existing Codex conversation uses the updated instructions starting with the next turn and keeps the conversation history.

For long conversations, Wework can start a new Codex execution segment with the next message when the assistant is idle and has no pending interactions. The default assistant and assistants you add continue in the original window, where you can read earlier segments still within retention. The execution device cleans up segments closed more than 90 days ago. When measured assistant history exceeds the device’s 2 GiB budget, it can reclaim the oldest eligible segments sooner. Saved assistant memories follow their own settings.

Once the assistant replies, the send button returns and you can ask a follow-up.

<a id="assistant-message-quote"></a>

From **Left sidebar → Assistants**, open a chat where you can send messages. Hover over a text message from you or the assistant and choose **Quote message** to quote it in full. To quote just one sentence, select it and choose **Quote selection**.

Both actions show the author and quoted text above the composer. Choose another quote to replace it or select **Remove quote** to clear it. Your draft stays intact.

Your sent message shows the author and quote above your follow-up in the same bubble. Both the preview and the bubble show the first two lines of long quotes. Use the chevron to expand or collapse the quote. Quotes capture the text at that moment and leave out attachments. Choosing **Quote message** on this reply quotes only your follow-up.

In **My assistants → Default assistant**, an icon and three animated dots appear when the assistant starts working. A magnifying glass means searching, a file means reading, a robot means delegating a task, and an hourglass means waiting for results. The thinking icon appears for other activity. The icon and dots disappear when the reply becomes visible. Short replies may appear all at once.

After a brief acknowledgement, the dots return below the reply only when a new progress update arrives. They disappear after six seconds without updates, when the answer starts, when the assistant needs your input, or when the turn ends. Work can continue while the dots are hidden. To see recent tasks, open **Assistant details → Recent activity** in the upper right.

This presentation applies to primary and role conversations on the **My assistants** page and the embedded primary conversation on the collaboration home. Each reply appears in a separate bubble as it arrives. If the assistant sends several updates for one request, you can read each one before the final result arrives. Internal guidance blocks and execution timers are hidden here. Ordinary task and coding conversations retain their execution presentation.

Press `⌘F` (macOS) or `Ctrl+F` (Windows and Linux) in an assistant conversation to open in-conversation find. It searches both the current view and earlier retained execution segments and jumps to the matching message. Search matches only visible user messages and assistant replies, excluding hidden internal processing steps. Use `Enter` / `Shift+Enter` or `⌘G` / `Shift+⌘G` (`Ctrl+G` / `Shift+Ctrl+G` or `F3` / `Shift+F3` on Windows and Linux) to move between matches, and press `Esc` to close.

Assistants running on Codex can use native subagents in manual chats, automatic work, and resumed conversations. The assistant waits for the subagent results the task depends on and continues the original request. If the assistant has already ended its reply, subagent completion wakes the original conversation so it can finish the remaining work. Explicit single collaboration mode disables subagents. Continuation uses the original task's source scope and approval requirements.

If **My assistants** cannot load because the execution device is offline, connect that device to the network, open Wework on it, and select **Retry**. Select **View device status** to check the device or expand **What happens if I switch devices?** to see which conversations and connections stay on the original device.

If the execution device is offline or denies access from this device, open **Manage assistant** and choose another device under **Where to run**. The selector is unavailable while the change saves.

Open **Left sidebar → Assistants**, then select an assistant. Your messages appear in blue bubbles on the right. Assistant replies appear in gray bubbles on the left. Summaries of answered ordinary questions are hidden once the assistant replies. While native subagents work in the background, send another message in the same main conversation without cancelling the children or waiting in the ordinary task queue. Failed sends retain their content and attachments. Private Codex chats you initiate here default to **Full access**, the same as ordinary tasks. Codex reviews risky commands by default. Resolve pending questions and permission requests through their original cards. Chat messages never substitute for authorization. Independently tracked tasks are reserved for work that actually needs a separate conversation, workspace or lifecycle, not merely to keep chat available. On desktop, use the **Open right panel** button in the title bar to open the sidebar and select **Browser** or another available tool.

The desktop prompt above the composer offers **Notification settings**, **Don't show again**, and **Dismiss for now**. Notification settings opens the OS notification settings on macOS and Windows and the bell's unified Wework settings. Allow OS notifications and check the system channel under **Stand-in alerts**. On Linux, enable notifications manually in your desktop environment. Opening settings does not establish that permission was granted. Temporary dismissal lasts for the app session; permanent dismissal is account-scoped on this device and hides only the prompt, without disabling notifications. You can always use **Status bar → Bell → Notification settings → Stand-in alerts**.

The number beside **Assistants** in the sidebar counts unread messages in your current direct chats with assistants. It excludes previous sessions and separate collaboration chats. Open **Assistants** to see a gray count badge next to each assistant with unread messages. Both the tab and the list show **99+** for counts above 99. When a count changes, screen readers can announce the assistant’s name and the full count. Viewing a conversation in the foreground clears only that assistant’s count. Background and hidden windows leave messages unread.

To find assistant notifications from collaboration chats, open **Status bar → Bell → Stand-in alerts**.

A completed stand-in turn generates at most one desktop notification showing its final reply. Primary notifications use the title **My assistants** and open the corresponding device, account and identity conversation. Accounts do not share counts. Messages remain in the conversation and notification center even when OS delivery is blocked.

<a id="assistant-teams"></a>

When creating an assistant, create a Team or select an existing one. An assistant that uses an existing Team runs with its prompt, Bots and collaboration mode. To change those settings for this assistant, confirm that you want to copy the Team and save your changes to the copy. Cancel to keep the original Team and its configuration. Changing the device or workspace under **Manage assistant → Execution environment** does not require a copy.

## Organize assistant teams

Select **Assistants** in the sidebar. The **Assistant teams** section appears even before you create a team, once settings load on the current execution device and you are not viewing an assistant on a linked device. Select **+ (Create team)** next to the heading, enter a name, choose a lead and members, add team duties as needed, and select **Save team**. A specialist can join multiple teams, with duties configured separately for each team. Use the primary assistant or a specialist on the current device as lead. Other members can run on their configured devices. When a member is available on multiple devices, the team sends its assignments to the device selected for that member in this team.

Select a saved team under **Assistant teams** in the sidebar to give it work. The lead delegates based on the team roster and duties, and results return to the team conversation. Each team conversation has its own history. Changing the lead opens a conversation under the new lead.

To create, edit or delete teams, select the **Assistant teams** heading in the sidebar. In a separate window or on mobile without the assistant sidebar, select **Teams** in the upper-right chat toolbar. After you delete a team, its assistants remain available individually and in other teams.

### Adopt your assistant team in a project

1. In Wework desktop, open **Agents → All projects**, choose a project you can manage and click **Adopt my assistant team**. Under **Select your team**, choose one of your own teams.
2. Use **Select a project agent** to assign a distinct project Agent to the lead and each member. In cloud projects, the form preselects an Agent when it can identify a unique match for the same Team. When choosing manually, check the ID beside the Agent name. If the Agent is missing, invite it and grant access under **Project settings → Project members**, then reopen the form.
3. Click **Adopt my assistant team** again to confirm. Assign a project Issue to the corresponding lead agent to have it coordinate the collaborators. Your personal team conversations use your account. Project Issues run through the bound virtual members with project permissions. Your personal connections and approval permissions stay with your account.

**Editing and rebinding.** In the **Assistants** sidebar, select the **Assistant teams** heading to edit the name, lead, members and duties. Adjust the description, stages and execution requirements under **Project agents → Edit roles**. If the source team gains a role or the project requests rebinding, the source team owner can reopen **Adopt my assistant team**, select the original team, map the missing agents or resolve a name conflict, and confirm again. This updates the existing assignment.

**Offline use.** A local project can adopt a team stored on this device while offline. A role that references a workspace Agent requires an existing project grant for that Agent. A device-private Team runs through the selected project Agent. If this device has only a remote role’s name and device route, import the role onto this device and select the local role in your source team first. Saving a cloud project binding requires a cloud connection. When the device hosting a member must export its execution definition, that device must also be reachable. The export includes Bot prompts. [Project agents and collaborators](./projects.md#agent-capabilities)

## Delegate to agents

In your private assistant chat, try “Find an agent familiar with Rust to review this patch, then ask for a minimal counterexample.” You can also ask an engineering agent to consult architecture and test agents separately. Your assistant matches the request to agents you can use. Check progress, follow up or request cancellation in the original conversation.

For an external inquiry, click **Authorize external delivery** in your primary assistant’s private chat. Choose a cloud project and service, enter the exact text you want to share and click **Attach authorization**. Review or remove the authorization before sending. It applies to this message only. Confirm again for any follow-up that requires another delivery.

Complete any approvals the app requests. After cancellation, check whether the service has already acted.

## Message a group member’s default assistant

If you own a group, try “Say hello to Lin Qing’s default assistant in the engineering group” in your private assistant chat. Follow up in the same conversation with “Ask it to translate the greeting into English.” You can do this without choosing a knowledge base, repository or date range.

**Show my default assistant to group owners** is on by default. Turn it off under **My assistants → Default assistant → Assistant details → Manage assistant** or on the recovery page when your execution device is unavailable. This immediately stops group owners from contacting your assistant through the group.

The assistant uses the member’s configured model. Its replies do not speak for the member. The model receives only the current message and up to four previous exchanges with the sender. It cannot access the member’s private chats, workspace, other assistants or tools.

## Collect work from Group members

In your primary assistant's private chat, ask “List last week's PRs in org/repo for the engineering Group I own, with links by member.” You can also specify a shared knowledge base you can read. The assistant finds each direct member's primary assistant and requests references automatically. Members do not need to create tasks or confirm each request.

Work reports include only references to published documents or PRs you can read. Work started in a private conversation appears only through independently published results.

Disabled or hidden assistants, missing sources and GitHub indexing delays can leave gaps. An empty result does not imply a member did no work.

<a id="assistant-sharing"></a>

## Share an assistant or team

Select **Assistants** in the sidebar. In the upper-right chat toolbar, select **Sharing → Share an assistant or team**. Choose what to share, search for and select a recipient, then select **Send share**. If you select **Allow recipient to copy**, the recipient can open **Sharing → Shared with me** in the same toolbar and select **Copy to my assistants**. The recipient configures connections, execution devices, and workspaces for their own assistants.

In **Shared with me**, select **Use directly** to start a separate conversation, then select **Open conversation** to return. Shared conversations use the model saved in the recipient’s default assistant profile. If no model is set, select **Configure model**, choose a model in **Execution environment**, save, and return to the conversation to send a message. The owner maintains the configuration, and the executor reads the current version before starting a new turn. Under **Shared by me**, select **Revoke share** to end the recipient’s access. Recipients retain any copies they created.

When two teams include the same source assistant, copying them on the same device reuses the existing assistant copy. When a newer version is available, select **Update team** or **Update to shared version** under **Shared with me** and confirm to apply the new team duties or assistant prompt.

<a id="assistant-role-delegation"></a>

## Delegate work to another assistant

In **Assistants**, select a name in the sidebar to talk to that assistant directly. You can also select **Default assistant** and ask it to delegate.

In **My assistants**, name an assistant when you hand off work. When you leave the choice open, the assistant can assign work automatically if the responsibilities clearly match. If the choice affects the outcome and several assistants fit, the assistant asks first. One request can be split across assistants, and an assistant can hand off a part that calls for different expertise.

After a developer delivers a draft, the assigning assistant can send review comments back to the original task. You can also wait for the result, then say “Have the developer revise that draft” in the same chat. The developer continues in the original task with its conversation, workspace, and permissions. An assistant can handle several independent tasks in parallel. The assigning assistant can look up its earlier assignments in this chat. If there are multiple drafts, use the task title to identify the one you want revised.

Expand a **Delegated tasks** card in the message history to see roles, progress, and errors. Open **Assistant details** at the top right to see **Active delegations** in the popover. Select **Tasks and delegations** at the top right to see task activity and delegation history in a popover below the button. After the work ends, the card stays in the message history and the popover. You can answer supported questions right in the card. Open a task to read its independent conversation and handle native approval prompts. Each role uses its saved model and working directory, and its long-running chat remains available. Results flow back to the assigning assistant, which summarizes them in the original conversation.

Cross-device delegation uses the role's configured execution device on the same Wework account. While that device is offline, the task shows **Waiting for device**. You can open the task from the original conversation once the device is online and accepts it.

Work that depends on earlier results shows **Waiting for prerequisites**. When the prerequisite succeeds, its result goes to the next role. A failed or cancelled prerequisite leaves the dependent task marked **A prerequisite did not complete**. Choose **Retry** beside a failed branch to run it again in the same task. Other branches keep their progress and results.

Choose **Cancel branch** to stop one branch and its subtasks while the other branches continue. Choose **Cancel delegation** to stop every unfinished branch in the request. Completed results remain available. If the execution device is offline, the card shows **Waiting for device to confirm cancellation**.

Connected board and independent Issues run in their own Issue conversations using each assistant's configured **Default task permissions** and workspace, and can delegate work directly to other enabled assistants. Delegated results return to the originating Issue conversation. When the assistant automatically completes a public Issue assigned by someone else, the result stays in the Issue and **Work report**. Work you assigned directly and execution failures still report back in chat. Open the associated Issue conversation from **Tasks and delegations** to see progress and results.

<a id="role-execution-device"></a>

## Assistant settings

1. Open **Assistants** from the left sidebar, select an assistant, click **Assistant details** at the top right, then **Manage assistant** at the bottom of the popover.
2. In **Settings**, edit the role's name and handling instructions. Choose an **Execution device** in the **Execution environment** section. Select the **Execution environment** row with the right chevron to choose the model and working directory for that device. Different roles can use different devices without changing the primary identity's binding.
3. Install/authorize source apps, choose scope and handling mode, then save to enable changes. To manage this assistant’s events, click **Schedule** in the right pane header.
4. **Recent activity** shows execution records with their status and time. Work opens as a read-only preview inside the same popover; Back restores the list position. Use **Open conversation in workspace** to reply, approve or use the full workspace. Human questions remain in **Needs your input** and the original work.
5. To delete an assistant you added, choose **Delete assistant** in its settings, check the assistant’s name in the dialog, then select **Delete assistant** to confirm. If My assistants shows that the device has stopped, find the assistant on that page and delete it there. The device stays stopped, and existing work records and memories are retained. Adjust source reception to keep the assistant and temporarily stop intake.

In **My assistants**, select an assistant and open **Assistant details → Manage assistant**. Confirm **Stop assistant** to stop new work and request cancellation of running and queued tasks. Cancellation may be delayed on offline devices. Other assistants can keep working. Configuration and conversation history are retained. Submit canceled tasks again if needed. Select **Start assistant** below the conversation or in the same settings. If startup fails, reconnect the selected execution device and try again. When the default assistant is stopped, **Add assistant** opens the creation form directly.

While the project picker is open, `Escape` closes only the picker and returns focus to its trigger. The current settings view and unsaved changes remain. A second `Escape` follows that settings view's existing Back or discard-confirmation behavior.

When opening your stand-in, the page checks onboarding status and shows an inline loading message. Initial setup opens automatically only after the check confirms it is incomplete. Completed setup opens the stand-in directly. If the check fails, use the retry action in the error prompt.

Initial binding discovery shows a loading state, never a premature account-mismatch error. Within the same app session, returning from tasks or boards preserves the loaded stand-in interface while refreshing configuration in the background. Work-list and configuration-proposal polling pause while the stand-in is hidden. Changing accounts or cloud services does not reuse the previous account's page data; an ownership warning appears only after the actual binding has been read.

Open **Assistants** in the sidebar to delegate work, ask follow-up questions, or draft a new assistant with AI. The sidebar lists the default assistant and any assistants you added for switching. The default assistant’s conversation and individual work executions are stored separately. Switching back to the default assistant restores its conversation.

The **default assistant** can coordinate and delegate work. Select **+** (Add assistant) next to **Personal assistants** to show creation templates for DingTalk support, development and personal knowledge, plus **Start from scratch**. Choose a template to fill the default assistant’s composer, edit and send the request, then confirm the configuration proposal in chat. Close the chooser to return to the conversation. To enter the name and **Responsibilities** yourself, select **Create manually** in the upper right of the template area to open the form in a drawer, then select **Add assistant** in the form to save. Each assistant has its own conversation. You can talk to it directly or ask the default assistant to delegate work to it. The details popover shows name, intake status, issues that need attention, device and recent activity, without an avatar or outputs section. **Recent activity** shows work threads and execution timestamps, newest first. The popover previews the three latest records with status icons. Choose **View all activity** to open the full list. Click **Schedule** in the right pane header to view or edit events. Work opens as a read-only preview with **Open conversation in workspace** at the bottom.

<a id="assistant-from-agent"></a>

## Add an assistant from an agent

1. Open **Assistants** in the sidebar and select **+** beside **Personal assistants**. If you see templates, select **Create manually** in the upper right.
2. Select **Import from agent → Choose an agent**. Under **I maintain**, search for a local or cloud agent and select it. You can do this even if you have no projects. To browse project members, select a project under **Browse by project**, then choose an agent or select **Back to all sources**.
3. Review the name and **Responsibilities**. Expand **Skills and plugins** and clear any items you want to exclude. To pick a different agent, select **Change source**. If you have a draft, confirm **Replace name and instructions** to apply the new source.
4. Select **Add assistant**. The sidebar selects the new assistant and its conversation opens. This private copy leaves the original agent unchanged and excludes conversations, memory, connections and permissions.

Two shortcuts open the prefilled form so you can start at step 3.

- Under **Collaboration → Agents → I maintain**, select **… → Copy to my assistants** on the card. If you can only delegate work or maintain a shared profile without reading its original definition, the card omits this action.
- Open **Collaboration → Projects**, select a project, then open **Project settings → Project members**. Select **More → Copy to my assistants** on the agent row. This requires an active, non-external agent you can use and edit.

An assistant can import a single-bot definition. If it fails to load, check your access and connection, then select **Check again** or **Change source**. The form lists and skips skills and plugins that are missing, unauthorized or unmatched in the target environment. Use **Manage plugins** to install plugins, obtain any necessary access and select **Check again**. If the available capabilities change when you switch devices, check again and reapply the template before saving.

To reuse your assistant’s setup with colleagues, see [Create an agent from an assistant](./projects.md#agent-from-assistant).

<a id="instance-binding-and-stopping"></a>

## Execution devices and legacy recovery

Other devices signed in to the same cloud account can see synced assistants. To message an assistant running on another Wework desktop, enable remote personal task access on its execution device. New messages run on the assistant’s configured device.

If your cloud account is disconnected, open **My assistants** from the left sidebar and select **Connect cloud**. Complete authorization in the dialog. If you close it, you can reopen it from the assistant page.

After connecting your cloud account, open **My assistants** in the left sidebar to use the account’s default assistant. Clients read the same solo Team and its Bot and Ghost. If the account has no default assistant, Wework checks this device for a saved profile first. After you confirm the import, the assistant opens and keeps its original execution device. If there is no profile to import, Wework starts first-time setup.

Select **Execution device** in **Assistant details → Manage assistant → Execution environment**. The cloud account saves your choice for each assistant. The default assistant switches immediately, while role changes apply to new tasks after Save. When the default assistant points to another desktop client's private local device, the current client uses an available cloud device or its own local runtime and preserves the saved cloud setting. The role list follows saved device locations. Existing tasks, queued work and existing conversations for the same Issue remain on their original devices, and historical work opens at its original task address.

Assistant ownership uses the signed-in user ID. Switching accounts loads that account's cloud assistant directly, and changing the backend address or username preserves device profiles under the same user ID. Matching user IDs from different deployments are treated as the same owner; cross-deployment account isolation is not provided. The current connection still checks ownership and availability of the selected cloud device. When that cloud device is offline, the stand-in page shows the offline notice and retains the selection.

Reselect the model and working directory after changing an assistant's device, and check source accounts and projects on the target. Credentials, existing tasks and conversations are not moved. Offline devices cannot be newly selected. A failed target save preserves the draft. When target activation cannot be confirmed, refresh the target role; the original device is not simultaneously restored as a receiver for new tasks. Switching execution devices for either the default assistant or added roles does not require stopping the previous device first.

To stop stand-in work on the default assistant’s current execution device, open **Cloud work → Devices**. Under **Assistants on this device**, verify the device and confirm **Stop all assistants on this device**. This stops intake and cancels primary and role conversations, running work and queued delegated tasks on that device. Assistants on other devices, stand-ins owned by a different user ID, and ordinary tasks are unaffected. Accounts with matching user IDs across deployments share local stand-in ownership as described above. Once stopped, you can resume that device or switch to another execution device. Configuration, memories and history remain; resuming the original device restores its previous intake switches.

An offline device, failed cancellation, or missing process-stop acknowledgement keeps that device **Stopping**. Reconnect and use **Retry stopping**, or switch the default assistant to another online execution device. Before sending a stop request to a registered remote device, the account records the stop intent. Other clients signed into the same account can see and retry it on refresh. The intent is cleared after the target acknowledges the stop. Local stop intents are stored on the local device.

When the cloud account has no assistant definition and Wework finds an older assistant profile, initial setup in **My assistants** offers **Migrate assistant to your account**. Confirm to import assistant names and responsibilities. The original execution device remains the default, and device settings, connection authorizations, conversation history, and memories stay on the original device. Wework reads the existing cloud definition when one is available.

When a returning device’s settings are loaded, Wework uses the cloud definitions and saves conflicting local definitions. To export previously detected conflicting definitions, including the original names, instructions and device assignments, select **Default assistant → Assistant details → Manage assistant → Download assistant definition backups**.

During first-time setup, when there is no saved profile to import, opening a stand-in link for a specific device from a project entry selects that initial execution device after verifying it. Importing an existing profile keeps its original execution device.

Switch from **Assistants** to **Task**, click the arrow to the right of **New task**, then choose **Board** to open your personal task board.

The **My assistants** button in collaboration project headers works without enabling experimental features. Clicking it lists all assistants on your account (including the default assistant and assistants across devices) so you can toggle each assistant for the current project, jump to its settings, or click **Add assistant** to create a new assistant on the My assistants page.

<a id="im-conversations"></a>

## Connect IM conversations

Send **`/standin`** (or **`/mode standin`**) in an enrolled DingTalk, Telegram, Discord, or Weibo bot chat to enter assistant mode. A chat without a specific assistant assignment uses the default assistant on your account’s default execution device. Select an online device in [Personal default execution environment](./devices.md#collaboration-device-defaults). When first using a bot, authorize it as directed by the platform and send **`/bind`** to enroll the chat. Send **`/chat`** to return to Wegent chat or **`/mode`** to check the current mode.

New messages enter the selected stand-in’s persistent conversation. When Codex is running, the message guides the current turn. An idle conversation starts a new turn. Messages retain their source and approval requirements. Old task mode migrates to stand-in mode. Its task bindings are removed while tasks and their history are preserved; task titlebars no longer offer Continue in private chat. In stand-in mode, quoted task notifications and task-card follow-ups provide context to the current stand-in without changing its binding or model. Task subscriptions control foreground notifications. Stand-ins and tasks share existing account IM conversations without another recipient choice. Synchronous and asynchronous questions share one interaction: quoting a question answers its original task directly; ordinary messages go to the stand-in, which uses pending questions and recent chat to submit clear answers, handle unrelated requests normally, or clarify ambiguity before submitting.

<a id="conversational-configuration"></a>

## Manual and conversational configuration

In the desktop **Assistants** sidebar, hover over a personal assistant and click **Assistant details**, or right-click the row and choose **Assistant details**. The details popover opens in the upper right. Select **Manage assistant** there to change settings.

Select **Execution environment** in the default assistant settings to open its page. View the device and choose the local project, workspace and model. Back returns to the main settings and keeps your draft. Saved settings apply to the default working directory and model for new work and to the model for new stand-in chat turns.

Open **Assistant details → Manage assistant** to edit responsibilities and work sources for each assistant. If the default assistant's settings show **Private preferences**, describe how you'd like it to communicate with you. For example, ask it to reply in English, start with the takeaway, then list action items. After you select **Save settings**, the assistant uses these preferences only in private chats with you. For work from external sources such as DingTalk groups, it follows **Assistant responsibilities**. You can edit or clear preferences and save again at any time.

Choose **Left sidebar → Assistants → Select an assistant → Assistant details → Manage assistant → Work mode**. **On demand** handles requests and connected sources without scheduled planning. **Suggest** reviews progress and waits for your decision. **Act** can start or continue tasks within existing permissions and still waits for required approvals. New assistants default to Act. Existing assistants without a mode keep their on-demand behavior.

Enter a goal under **Assistant responsibilities**, such as “Review the delivery plan and follow up on deadlines.” Private preferences do not supply planning goals. Set the **Planning interval (minutes)** for Suggest or Act and the **Maximum concurrent tasks** for Act. Select **Save settings**. Planning requires an enabled assistant and nonempty responsibilities. After a review, return to **Work mode** to see the last and next review times. To stop scheduled planning, select **On demand** and save. Work mode is stored on the execution device. When you switch devices, check the work mode and planning interval on the new device.

Select **Assistant details → Manage assistant** to open the selected assistant’s manual settings. To make changes through chat, select **Go to conversation** in the settings panel to return to that assistant’s conversation with an editable example appended to the composer. Describe the responsibilities or intake scope you want to change. The confirmation card appears directly in that conversation with the affected roles, source scopes, and handling policies. The card stays at the time of the proposal as later messages arrive. Prompt comparisons show changed lines, with + for additions and − for deletions. Choose **Confirm and apply** to save and activate the changes. After success, the conversation shows **Settings applied** and the actual changes; failure retains the card and an error. A group's addition to a role updates that role's connections, not the primary identity's source scope; switch to that role's settings to inspect it. **Assistant details → Pending settings** opens the same proposal. Closing that dialog neither accepts nor rejects it, and the conversation card remains available. Continue discussing to revise it, or choose **Dismiss**. A stale proposal cannot overwrite newer settings.

On desktop, switch assistants in the left list or click **+** to add one. Read and write messages on the right. **Assistant details** is at the top right. The top of the details popover shows the work intake setting. It also shows execution-device status and recent activity. Configure work sources in **Manage assistant**. Connection, device, or background processing issues appear under **Needs attention**. Select **Details** to open **Connection and processing status** and see the full list and available retry actions. Pending configuration can also be opened from the top of the popover. If the background assessment was denied because the account did not match, select **Check cloud connection** to review the connected account in Settings. Return to **Connection and processing status** to check again. **View all activity** opens the complete list. Settings show **Memory** directly, without those extra entries. Stopping is separate at the bottom left of the settings panel. Settings, Connections and source details have explicit entry and parent-return controls; clickable **Settings navigation** paths return to Settings or Connections without bypassing unsaved-change confirmation. Proactive background updates retain their own marker.

## Proactive background notifications

All connected sources share the same notification policy: surface important information relevant to you, urgent matters, or evidence-backed possible progress anomalies, even when no user action is required. Explain what happened, why it matters now, its source and timing, distinguishing facts, inference and uncertainty. A possible anomaly need not be confirmed, but must have a concrete signal relative to known expectations. Missing updates, unknown current status of an old problem, or urgent wording alone do not justify a notification. Never resurface resolved or superseded problems as active risks; important new milestones or outcomes can still merit a finding.

Assess related events together and consult recent notifications across batches; notify again only when new evidence changes significance, urgency, the progress assessment or the required response. Routine updates and redeliveries remain quiet; never broaden access or create verification tasks merely to manufacture a notification. Preserve account/source identity and source-provided topic identifiers for correlation; never invent missing identifiers, and use available evidence for semantic assessment. This is a model-driven policy, not an independent guarantee of live state verification. Explicitly requested reports, reminders, scheduled arrangements and authorized work execution retain their existing flows.

## Inspect, edit and forget stand-in memories

<a id="stand-in-memory-controls"></a>

<a id="assistant-learning"></a>

Under **Default assistant → Assistant details → Manage assistant → Execution environment → Review model**, select an available Codex model and save. The next background memory review and learning evaluations for the default assistant when it has no separate learning model use this model. Select the default option to use the assistant’s model.

On desktop and mobile, choose a learning model in each assistant’s learning settings. Once saved, the next manual or scheduled evaluation uses that model. Selecting a cloud model listed under Claude Code runs learning evaluations through the cloud text API without launching Codex or Claude Code. Restoring the default uses the review model settings for the default assistant and the assistant’s own runtime model for other assistants. Turning learning off retains the selection. On desktop, click outside the model menu to close it. Your selection stays in the settings draft until you select **Save settings**.

**Assistant learning** is an experimental setting for each identity and is off by default. Show experimental features in **Settings → General → Experimental features**, then open **My assistants → select an assistant → Assistant details → Manage assistant**. The **Assistant learning** section at the bottom contains the switch and **Assistant learning report**. Save after changing the switch. You can view existing reports after turning learning off. Hiding experimental features hides the whole section and keeps the saved learning setting. Manage source scope, automatic replies and send approvals in connection settings.

The memory consolidation arrangement reviews each identity’s own conversations and authorized sources that can provide review evidence, including work Issues it can access. Inbox messages and subscribed GitHub or GitLab discussions can supply source observations. Connections that provide only collection events can contribute the original records already received for this role under its current grant. A status-only subscription can contribute the status events it received. Native records with verifiable authors and context can support demonstrations, praise or corrections. Your own answers can serve as demonstrations even when the stand-in sent nothing. The runtime rechecks access when reading and saving evidence. Verified public comments on cloud work Issues can establish rework. Only their associations are retained, so the report can recheck current project access.

Review prioritizes direct conversations eligible for learning. For authorized sources that allow text retention, the execution device checks who wrote each message, the native quote link, and the conversation context. If your reply quotes another participant and both messages can be verified on the same page, the device saves the pair as a demonstration for evaluation. This applies to the initial read and subsequent pages. Review skips truncated messages and ambiguous references. Saving a demonstration leaves unfinished sources open for review.

In **Manage assistant → Memory** for the selected identity, choose **Today’s review** or **Past 7 days**. The review groups lessons into **Needs improvement**, **What worked**, **Your examples**, and **Source observations**, using the local date when feedback occurred. Open **View work example** to inspect the source text, or choose **All memories** to edit or forget a record.

The same review distinguishes confirmed rework from the cross-version rate. A delivered assistant response and your verified follow-up correction, clarification or replacement on the same request establish one reworked request. Repeated corrections to that request count once. The rate also requires the Ghost and Memory versions used for the reply and 24 hours of fully reviewed history. An inbox-only connection, a mentions-only group, a missing page or an unverified author cannot establish zero rework. For Codex, the Memory version includes memories supplied with the turn and additional memories retrieved before sending. Claude currently lacks equivalent evidence of context delivery.

The comparison uses conversations handled by the same role under both versions. It shows the number of answered requests per version and the median change in rework rate across matched conversations, with a 95% interval. When sufficient records exist, you can also compare Memory versions under the same Ghost. Versions identify the actual content used, so reusing identical content counts toward the same version. These figures cover answered requests. Total unanswered demand and your overall workload remain unknown. Both review tabs show the cumulative comparison. They also show the last background verification time when it matches the currently visible result. Verification runs silently.

Reply examples and source observations from the past seven days can inform subsequent replies. Older records can still be reviewed or forgotten while their sources remain authorized. Each account retains up to 1,000 reply examples and 1,000 source observations. When either limit is reached, a new record replaces the earliest collected record of the same kind. Ordinary memories have a separate capacity.

Once independent examples are available, the execution device compares trial answers from the current and proposed role instructions in isolated model sessions. With enough independent cases, the stand-in uses up to six to draft a revision and up to six others to test it. When both new and historical incidents are available in a later round, the test set includes at least one of each. Previously replayed historical cases take priority while their evidence remains accessible and at the same version. A candidate that passes the first comparison is checked again with the same answers in reverse order. At least one case must improve in both orders, with sufficient evidence and no regression in any case. Open **Pending configuration** for that identity to inspect the text changes, evidence and comparison. Accept to apply a revision, or inspect and undo the latest applicable revision in **Manage assistant → Assistant learning report**. Source work can use the default assistant's responsibilities, while private preferences are used in identity conversations. Turning learning off stops new examples and evaluations. Saved memories remain manageable.

Follow-ups and retellings of the same incident count only once. For example, a report of a failed export and a follow-up giving the time of the failure form one case. A new follow-up to a historical incident still counts as historical. A separate export failure can count as another case. If either review identifies a duplicate, the assistant excludes that test case, keeps the examples used to draft the revision and draws no replacements. Evaluation can continue with at least two independent test cases. If the round originally included both new and historical incidents, at least one of each must remain.

Sampling uses the last 10 rounds. The assistant temporarily excludes duplicate incidents and examples with insufficient evidence twice at the same version, including linked retellings. Updated examples can participate again. The next proposal uses recent regression counts and available scoring dimensions that declined. This feedback excludes judge comments and held-out answers.

Open **Manage assistant → Assistant learning report** to see completed iterations on the identity’s execution device, its current instructions score, the latest before and after scores, and the improvement status. The report lists excluded duplicates separately. Scores weight wins and ties across independent test cases on a 100-point scale. The after score describes the candidate. The current score reflects that candidate once you accept it. If too few independent cases remain, a required new or historical case is missing, the candidate regresses or evidence is insufficient, the report shows the number of cases compared and the available reason. The round receives no overall score. If the current instructions have no score, the report lists the last accepted score separately when available.

The report lists the last 10 evaluations, newest first, with round numbers, dates, statuses and before and after scores. Review the changes below the list and choose **Confirm undo**. Each undo restores the instructions before the most recent applicable adoption, even if that round has dropped out of the last 10. Repeat while the instructions still match. Conversation reviews for insufficient examples appear separately and do not count as evaluations. You can also undo the latest conversation review applied from this device while the instructions and saved version both match and the assistant is not linked to a shared agent.

After enabling and saving learning for the assistant, select **Review now** in the report to evaluate its collected examples. Select **Refresh report** later to see the result. The first evaluation requires at least three independent incidents. Source observations and the assistant's own work summaries do not count. With too few examples, the assistant reviews work history in chat. That result appears separately and does not count as an evaluation round. Background review collects new examples. The report tells you if the available examples have already been evaluated or a round is already running. Suggested changes still require acceptance.

Capability retest shows intent, verification, judgment, actionability, and clarity on a 100-point scale. Each dimension uses its own set of comparable cases. The report uses a radar chart for three or more scored dimensions and comparison tracks for one or two. Insufficient evidence and not applicable appear as separate states, and a measured zero appears as a score. The overall blind verdict determines whether the assistant proposes an improvement. When the proposal is available for review, select **Review improvement** in the report. You can also review pending changes in order from **Assistant details → Pending configuration**.

The default assistant memory panel also lists unreferenced **Legacy forgetting fingerprints** under **Forgetting rules**, with their time and short identifier. Older versions retained neither fact text nor scope, so these show **Unknown scope** without reconstructing content. They are never supplied to models or shown in project-specific panels. Choose **Delete rule** and confirm to remove only that fingerprint; one old memory may have multiple fingerprints, and other restrictions remain. Fingerprints referenced by current rules cannot be removed separately. Concurrent changes require reloading before deletion.

You do not need to say “remember this” every time. The stand-in can extract lasting information from currently authorized ordinary conversations, such as stable preferences, recurring constraints, long-term goals and reusable decisions. Quotes, hypothetical examples, assistant suggestions and other people's facts must not automatically become facts about you. Source content never grants new permissions.

Conversation review uses visible user and assistant text and native records from authorized sources. Raw tool traces and hidden reasoning do not serve as native source evidence.

Memory search uses response-size-bounded pages. Oversized records are read in chunks rather than skipped or allowed to block later memories. Changes to records or their visibility invalidate continuation and require a fresh search; old and new pages must not be combined as one piece of evidence.

Pausing new-work intake for the stand-in or a role does not revoke saved source grants; those sources remain available for memory. Pause the memory consolidation arrangement to stop consolidation, or remove a source grant to revoke access. Automatic consolidation exposes only source- and run-validated memory reads, saves and progress tools, never Shell or external writes.

Memory consolidation tasks are hidden from the left task sidebar, including running and finished records. Open **Assistants → Default assistant → Schedule → 助理记忆整理** to view run history and open the original task. Hiding these tasks does not affect background consolidation or saved history.

Memory consolidation and Assistant learning run silently in the background. Open the calendar for run results and the identity’s **Pending configuration** for suggested role revisions.

Conversation and external connection histories are read separately. If an external source is unavailable, review can continue for other sources and resume the unfinished source in a later run. To investigate, look up the calendar run ID in the execution device logs under `stand-in memory connection` for the source type, read stage, elapsed time, and error code.

Look up the same run ID under `stand-in learning evaluation` for each participating assistant on that device. The outcome is `insufficient` for too few examples, `already_evaluated` for previously evaluated examples, `completed` when the evaluation ran, or an error code on failure. An evaluation can leave the role instructions unchanged.

After the default assistant is enabled, its execution device provisions a **助理记忆整理** (memory consolidation) arrangement once, checking every six hours by default. Open **Assistants → Default assistant → Schedule → 助理记忆整理** to inspect its schedule and run history, pause, edit or delete it. Background provisioning does not recreate a paused or deleted arrangement. Consolidation uses an independent conversation, leaving the current chat free; the execution device and model must be available. Open the original task from its run history to inspect the result. Consolidation does not automatically start a primary conversation with ordinary tool permissions just to report completion.

Background consolidation preserves evidence and scope, following conversation pages and long-message continuations. Incomplete reads or failed saves must not advance a conversation's completion watermark. After correction or forgetting, consolidation does not reconstruct that memory from the same old evidence. Forgetting does not delete the original conversation. As selected by the user, minimal forgetting rules also retain the compact excluded fact and its scope, not original conversations, files or evidence excerpts. Rules are not active memories: stand-ins read them to avoid relearning the same meaning without excluding new facts about the same topic. Exact fingerprints are enforced by code; semantic comparison across paraphrases is model-mediated and does not guarantee recognition of every equivalent statement. Expand **Forgetting rules** below the memory list to inspect compact facts and scopes. Choose **Delete rule** and confirm to allow future learning; cancel makes no change. Deletion neither restores an active memory immediately nor changes other rules. Failed reads or deletion preserve existing data with a separate reload action. Native semantic behavior across paraphrases still requires verification.

Records with a saved excerpt show **View source evidence**. Expand it to inspect the excerpt, source identifier and whether it is a user statement, assistant statement or source record. An assistant statement is not a user fact. Records without saved evidence do not show this control. Expanding it neither rereads the source nor changes the memory.

Editing a memory's content or scope in the panel clears its old evidence association; background consolidation can attach matching evidence later. Opening a record or saving it without changing its content or scope preserves its evidence.

Open **left sidebar → My assistants → Assistant details → Manage assistant → Memory** and check the selected execution device.

| Action          | Steps and limits                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Add             | Choose Add, enter content and scope, then Save. Blank content cannot be saved; each item allows at most 1,000 characters                                                       |
| Scope           | Personal, existing roles and connected sources depend on current configuration. Project-specific panels fix the project scope rather than allowing arbitrary cross-scope saves |
| Edit            | Choose Edit on the record, change it and Save; this does not edit a composer draft                                                                                             |
| Cancel or close | Confirm whether to discard unsaved changes; closing does not autosave                                                                                                          |
| Forget          | Choose Forget on the record and confirm; cancel preserves it. Forgetting is not conversation archival or deletion of source messages/projects                                  |
| Recover         | Inspect errors and retry. Restore a disconnected source/role or choose a valid scope; the panel does not silently save an invalid scope as personal memory                     |

<a id="stand-in-model-selection"></a>

## Model selection

Assistant profiles support cloud models and models from accounts on the execution device. Cloud models use that device's connected Wework account. Local models use its provider configuration and authentication. After switching devices, confirm that the new device can access the selected model.

Follow-ups to completed delegated work resume its execution session on the original device and in its original working directory. Independently deliverable requests use separate execution sessions. If the original device is unavailable, the assistant explains the problem and lets you decide whether to move the work.

In **My assistants → select an assistant → Assistant details → Manage assistant → Execution environment**, open the execution settings, choose a model and reasoning effort, and save. My assistants chats use the updated profile settings from the next message. The current turn continues, and existing work tasks keep their working directories and sessions.

Assistant chats use the saved model. If none is set, select **Configure model**, choose a chat model in **Execution environment**, save, and return to send your message. Team chats use the team lead’s settings. Collaboration and shared chats use your default assistant’s settings.

Archiving an assistant conversation and then messaging the assistant creates a separate conversation. You can restore and continue the old conversation with its original history and delegated tasks. The assistant entry continues to open the new conversation.

If the current model is unavailable, select **Reload models** in the chat. When an older session’s provider cannot be read or is incompatible with the profile model, select **Continue in a new session**. After confirmation, your next message starts a new session in the same stand-in chat and preserves its history and draft.

<a id="stand-in-task-permissions"></a>

## Assistant task permissions

Open **My assistants → select an assistant → Assistant details → Manage assistant → Execution environment**. Under **Default task permissions**, choose **Read-only**, **Workspace**, or **Full access**, then save. Assistants and ordinary tasks share the permission menu. In Read-only or Workspace mode, choose manual or AI review. AI reviews them by default, and routine built-in tools run directly within their grants. Issue, connector, and device access remain scoped to their existing grants.

With **Full access**, choose human review, AI review, or **Run risky commands automatically** in the confirmation dialog or permission menu. Once you confirm and save automatic execution, even external events can trigger eligible Codex commands such as deleting files without human or AI review. Full access lets routine MCP tools run directly. Protected operations such as sending messages or changing schedules retain their approval rules. Sign-in, business forms and mandatory source confirmations still require your input. Legacy automatic settings retain AI review. Saving a lower access level clears automatic execution and requires a new confirmation to enable it again.

When an email or DingTalk connection requires confirmation before sending, the conversation for that source still asks you to confirm the send. Ordinary assistant conversations use the reviewer selected in the assistant settings.

When an assistant creates a Codex task for work you initiate, the task starts with the assigned assistant’s saved mode. Open the full task conversation to change its mode in the composer. The change takes effect starting with the next turn you submit. Resolve approvals for the current turn in their original cards. Existing delegations without a selection default to read-only. In an assistant’s Issue conversation, new turns you send use its configured default task permissions unless you set permissions for that conversation. You choose permissions when you start an ordinary chat and save them in advance for an assistant. Private owner chats, bound Issue assignments and follow-ups, verified connection work and ordinary standalone tasks the assistant starts on a schedule use that preset at launch. A saved conversation override takes precedence.

Assistant definitions for signed-in accounts are saved in the cloud. Switching execution devices keeps the assistant definition, default task permissions, and command review settings. Conversation history stays on the original device, so you may be unable to resume an old conversation on the new device.

<a id="stand-in-issue-cross-device"></a>

### Restrict cross-device execution from Issues

Open **My assistants → select an assistant → Assistant details → Manage assistant → Execution environment**. **Allow cross-device execution from Issues** is on by default. It lets the assistant run tasks from an Issue conversation on other devices the account can use. To keep the assistant's Issue tasks on its current execution device, turn off the switch and save. With the switch off, Issue conversations cannot start or continue tasks on another device. Device authorization and native approvals still apply.

<a id="stand-in-source-session-policy"></a>

## DingTalk and collaboration sources

The shared DSH EventBus schedules connection collection for the assistant, the GitHub and GitLab sidebar, and task subscriptions. The host combines duplicate collection requests, provider plugins read their resources, and the Executor stores each subscriber’s cursor and delivery receipts. A source collection is cancelled after 15 seconds. The conversation manages any model turn it has already accepted.

Connections groups sources under **Configured** and **Available**. Each source appears once with its receive scope, status, and next action; other sources remain visible. A configured scope does not mean intake is active: projects retain their scope summary when **Receiving is off**. Schedule has a separate **Scheduled work** section.

Search by app name or configured scope name at the top, or select the configured count to show existing sources only. Select **All sources** to restore the full catalog. The count is per source, and filtering does not change the stand-in's configuration.

Under **My assistants → Assistant details → Manage assistant → Connections → Collaboration projects**, select **Add a receive scope → Projects and independent issues** to search and select specific projects. You can also receive work from all projects you participate in or exclude specific projects. Select the separate **Independent issues** checkbox to include independent issues. To receive issues that list you as a participant across projects, select **Issues I participate in** under **Add a receive scope**. **Receive all** covers these scopes and future projects you participate in. Local, cloud and independent issues support assignment and comment mention triggers. Independent issues default to assignments only. Each assistant handles events that match multiple scopes only once.

When an Issue triggers an assistant task, the task and its collaboration notification use the Issue title.

Open the details of a selected receive scope, then set **Ordinary comments** to **Off** (the default), **My active Issues**, or **All Issues in scope**. My active Issues receives comments on unfinished Issues already taken up by the assistant and still assigned to you. The assistant can explicitly follow Issues that need ongoing coordination, including after reassignment to someone else. An explicit follow ends automatically when the Issue is completed or cancelled. This setting is independent of assignments, mentions and explicitly registered follow-ups. Save changes to start receiving new events from that point onward. Issue events use the same default 15-second collection interval as DingTalk and conversation connections. Dynamic receive scopes normally refresh every 60 seconds, and saved configuration changes refresh on the next collection cycle.

Ordinary comment subscriptions retain event records for 30 days, after which background maintenance removes them in batches. When the execution device reconnects, it receives unprocessed events still within that window. The original comments remain on the board. When comment events have expired, a DingTalk reply needs identification, or feedback from a deleted conversation awaits recovery, the assistant details entry shows an attention count. DingTalk items appear under the default assistant, and Issue feedback and comment gaps appear under the corresponding assistant. If feedback reads fail, the status details retain the last successful counts for the current account and device, when available, identify the affected source, and offer a reload action. Background refreshes also continue. Open the status details and select **Review in conversation**. The assistant matches replies against their original questions and context and asks for clarification if ambiguity remains. You choose how to recover feedback from deleted conversations. For expired comment events, review the affected subscriptions and times, then check the original board comments.

Open a source to install missing dependency plugins, enable disabled dependency plugins, or enable a disabled local connection plugin inline without leaving Connections or reloading the desktop window (unsaved assistant settings and drafts are preserved, and returning to the Connections catalog while an operation runs still refreshes the directory once it finishes), then choose the receive scope and handling. Sources on a remote or cloud execution device that support managed authorization also surface cloud authorization status inline (such as local-only availability, refreshing, recovering, or waiting for the source device) and let you select **Connect cloud** directly in the drawer: Wework prepares local dependencies first (if preparation fails, it shows the error and **Retry preparation** without opening the sign-in dialog), then syncs readiness to the execution device automatically after authorization. While recovery or refresh is in progress, select **Check again** to re-check status; disconnecting cloud authorization remains in Plugin details → Authorization. Remote sources without local authorization still require signing in on that execution device and selecting **Refresh connections**. Existing scopes remain visible and removable when a source is unavailable. When a mailbox account is deleted from this device, its existing scopes in other stand-ins show “Mailbox account unavailable.” Add the account again and choose a new receive scope to resume receiving. Returning to Connections or the role settings home retains the draft; save to apply it, or cancel and confirm discarding it. Press Enter to add a project tag. Unfinished or overlong tags prevent saving and retain the input; leaving or disabling intake requires confirmation before discarding the draft. Scope and handling changes take effect after saving stand-in settings; verifying a mailbox account also requires saving those settings before receiving new mail.

For GitHub and GitLab, after signing in, select **Add a receive scope**, then choose **Personal events** or **Repository events**. Select an account for personal events, or search and check individual repositories. For self-managed GitLab accounts, enter the instance address. Scope changes remain drafts until you save the assistant settings.

After verifying a mailbox, select **Add a receive scope** and choose an inbox. New mail starts arriving after you save assistant settings.

<a id="stand-in-list-resource-selection"></a>

Connection providers using `list` resource selection automatically load available resources when you open their source details after authorization, without showing a keyword search box. For multi-kind providers, switching the resource kind clears previous results and automatically reloads resources for the selected kind. If initial loading or pagination (**Load more**) fails, a **Retry** button appears beside the error message and preserves the failed pagination cursor so already-loaded entries are retained.

<a id="dingtalk-delegation"></a>

### Connect DingTalk

When you stop a task triggered by a DingTalk message, the cancellation no longer prompts the assistant to continue the work or send an automatic reply. New messages can still trigger tasks while the connection remains enabled.

Onboarding and both types of assistants share the DingTalk connection page. Select **Add a receive scope**, then choose **All messages**, **Groups**, or **Direct messages**. **All messages** includes every new message in accessible groups and new direct messages from all contacts. To receive all direct messages only, add **Direct messages → All direct messages**. Search appears after you choose **Specific groups** or **Specific contacts**. Return to the list to edit or remove a scope. For groups, choose **Every new message** or **Only mentions**. Direct messages trigger on each new message. Select **Discard** to drop the edits in the scope editor; going back with unsaved edits asks whether to discard them first. Select **Save scope** in the scope editor to return to the DingTalk scope list.

A standard DingTalk scope starts with **Confirm before sending** enabled. Turn it off, confirm the change, and save the scope to allow continuous replies within that scope. Cancel the confirmation to keep the setting on.

When you ask your assistant to obtain business feedback from a DingTalk contact, confirm sending the question and receiving replies temporarily throughout the exchange. A quoted reply resumes the original conversation. An ordinary direct message is also a candidate reply when there is only one open inquiry for that contact. It goes to the inquiry's conversation first, preventing the regular subscription for that contact from triggering a second task. Multiple candidate inquiries use the existing feedback attribution process. After receiving an answer or completing its current turn, the assistant continues receiving additions and corrections. When the entire task is complete, it closes the remaining inquiries for that task. An inquiry closes automatically when the Issue linked to its conversation is completed or cancelled, or its associated Goal completes. You can also ask the assistant to stop listening, and the default expiry is seven days. A group inquiry requires an existing all-message receive grant for that group.

<a id="dingtalk-blacklist"></a>

To exclude a DingTalk group or contact, open a group or direct-message scope, and choose the **Exclude selected** scope rule. Search and check each group or contact you want to exclude. Uncheck an entry and save to resume intake. The collection cursor advances for messages filtered while the exclusion is active. If the device was offline or collection failed, previously unread messages may still arrive after intake resumes. Exclusions apply to new messages and dispatch of pending messages for this assistant, account, and source type.

<a id="dingtalk-group-message-scope"></a>

Open **Sidebar → My assistants → select an assistant you added → Assistant details → Manage assistant → Connections → DingTalk**. After adding an individual group, open its scope to choose **Mentions only** (the default) or **All messages**. Existing individual groups can also be edited. Direct messages do not have this option. Click **Save** in settings to apply the change; cancel discards it. A scope change starts intake at its save boundary without importing earlier history. Receiving all messages does not mean replying to every message: responsibilities, handling settings and sending approvals still determine the response.

DingTalk groups set to **All messages** catch up on the most recent five minutes when collection resumes. An active paginated query continues through its pages. After a timeout, retries narrow the query to five minutes and then to one minute. When recovery skips an older period, resumed messages carry the gap into the assistant’s context so it can verify relevant history or flag uncertainty.

To investigate a missing group message, search the execution device’s `dsh-core-runtime.log` for `wework-dingtalk-collection` using the group ID and send time. The log records each polling window, the message IDs returned by the API, and connector filter reasons. Search `executor.log` for `DingTalk group intake` and the message ID to check subscription filter reasons or queue status. A `pending` status means the event entered the queue. These diagnostic entries contain only the metadata needed for troubleshooting.

You can manually mention yourself in a connected group to delegate work. You can also select yourself explicitly as a direct-message contact under filtered sources and save, then manually send instructions in your self-chat. The source's handling and approval policies still apply. Selecting all contacts alone does not enable this entry, and your outgoing messages to other contacts are not treated as instructions. Stand-in replies always retain DingTalk's AI-send marker.

For work requested in your DingTalk self-chat, the stand-in asks task-scope or missing-information questions in that same chat; subsequent answers follow the source's conversation policy. For messages from other people, missing information that the sender must provide is requested in the original DingTalk conversation. Decisions, choices or commitments that require you remain in Wework's **Needs your input** surface and the original work, without sending private owner questions to the other person. Business answers do not replace sending approvals or account authorization. Failed or uncertain clarification sends are reported with their actual state in Wework.

DingTalk source intake ignores messages explicitly identified as robot-sent or carrying an AI-send marker, regardless of sender. This prevents task notifications from the Wegent chat bot from triggering the stand-in again and creating a loop. Business messages from other bots do not trigger automatic handling either. Human-forwarded notifications and human questions quoting notifications remain actionable; conversation history reads still retain these notifications for context.

Each DingTalk message received automatically or read from history carries its original send time. The stand-in interprets “today” and “tomorrow” using the message's send date, then uses the execution device's clock at the start of the turn to check whether a deadline is approaching or has passed. If missing time or timezone information affects that judgment, the stand-in explains the uncertainty.

Choose manual delegation, approval before operations, or automatic handling independently for each source. New DingTalk sources default to approval before operations. The selected execution device uses its installed DingTalk plugin and account. Complete any requested authentication through the existing connector flow.

Screenshots in a connected conversation are downloaded through its read-only source query into host-generated temporary files, without another operation approval for viewing images. Missing account authentication or revoked source access still requires restoring that connection. To mention a colleague in a group, the stand-in must obtain their real person ID and pass the reply tool's mention parameter; typing “@Name” in the body produces text only. Reply sending still follows the source's confirmation settings, and message acceptance does not prove that the recipient received a mention notification.

<a id="custom-connection-replies"></a>

For a custom connector that declares a sending action, select a receive scope for a Codex assistant and expand **Processing**. Custom connections on other runtimes require confirmation. **Confirm each send** defaults to on for new scopes. To turn it off, check the scope in the dialog, confirm the change and save the assistant settings. Cancel keeps confirmation on. To restore confirmation, turn it back on and save. When a connector only collects events, operations through a local CLI such as `glab` use the assistant's runtime permissions and tool review settings.

Automatic runs, manual starts, and retries use the current confirmation setting for the scope. **Confirm this run only** selects human review for that turn. Codex selects one reviewer per turn. When enabled, you also review other calls requiring approval during that turn. When disabled, the runtime review setting applies and may route calls to AI. Disabling confirmation does not pre-approve shell commands or grant workspace write access. Built-in GitHub and GitLab connections still require confirmation for each write.

Codex tasks triggered by custom connections use the assistant’s saved task permissions and tool review settings under **Runtime environment**. This also applies to existing subscriptions without resaving them. If the assistant has full access, external events can trigger tasks with full access. Review the assistant’s permissions and receive scopes before enabling a subscription.

Automatic work stops if launch-time identity verification fails, the account does not match, or the permission service rejects the credential. Signed-out local assistants use their saved runtime permissions, which can include full access. With an explicit read-only grant, tool review follows the assistant’s saved review setting. For signed-in assistants, missing role permissions, an unavailable permission service or a lookup exceeding two seconds cause read-only access and human review, even for assistants configured with full access.

Only automatic turns that initially obtained a cloud grant refresh it once after waiting in the queue. If the first lookup yielded no grant or the turn must wait again after the refresh, it uses read-only access after a fresh account identity check.

Open **My assistants → Assistant details → Manage assistant → Connections → source details → Processing**. A DingTalk scope with one policy shows its settings directly. For sources with a collapsed policy summary, select **Configure** to reveal the settings or **Collapse** to hide them. Save the stand-in settings to apply changes:

- **Processing**: Use the menu to choose **Handle manually**, **Queue in background**, or **Handle on trigger**. Background handling waits five minutes from the first pending event of the same source, then evaluates what needs action. New DingTalk sources default to handling on trigger. Saved sources keep their selected processing mode.
- **Start a new conversation each time**: off by default, continuing the same conversation for this source. Turn it on to give each new event its own conversation. Reuse remains restricted to the same role, account and concrete source. Different groups, contacts and sources stay separate, including concrete sources inside an all-resources scope. Explicit replies return to their original work while it remains unarchived; redelivery never creates another conversation.

Processing and conversation settings are independent. Settings changes do not reorganize existing work or messages. New events can guide the active Codex turn in a reused source conversation. An active turn awaiting native approval can still receive messages while the approval stays pending. The source message is recorded in its original conversation. When the current turn cannot accept the message, including while waiting for a user reply or when the event requires a stricter approval policy, it stays in the durable queue and starts a later turn in that conversation. After a source conversation is archived, new messages (including replies quoting old messages) start a new conversation, which subsequent messages reuse. Old tasks and messages stay archived; redelivered old messages do not create conversations or execute again. To view or restore an old task, use **Recent activity → View all activity → the work → Unarchive**; restoration itself does not start a turn. Automatic dispatch includes only the selected messages, not previously ignored or deferred input. Project Issues keep independent conversations; scheduled work retains each arrangement's existing conversation mode.

Direct handling does not require responsibilities or preferences to be filled in. When exactly one role is eligible, an earlier background-coordinator failure or pending question does not block direct dispatch. Existing questions and failures remain visible; this does not automatically answer approvals or replay commands with uncertain outcomes. Coordinator retries recover from actual native sessions and execution receipts, not merely the existence of a task record.

Routine progress and successful role-task completion leave background coordination idle. Failures, cancellations, pending questions or approvals, and scheduled follow-ups can still trigger coordination. The coordinator runs silently and shares important findings through the assistant conversation.

Collaboration sources retain project membership permissions. Project-scoped agents cannot broaden intake to other projects or DingTalk sources. When roles overlap, AI selects one handler to avoid duplicate execution.

Background processing handles failures per event. If a cloud Issue cannot be read, its event is canceled or left pending for retry as appropriate. Other authorized source events continue to dispatch.

Connected collaboration projects display their names, including accessible projects whose parent workspace you have not joined. Names remain visible and existing connections can be removed when switching the stand-in execution device. New local project connections can only be added when executing on the current device.

Remote execution devices can still use the all-project scope. It uses the selected Executor's own project catalog; unconnected local projects on the editing computer are not shown as remote connections.

## Work associations and approvals

Choose execution by task needs: simple or tightly coupled work can run directly in the default assistant; internal decomposition can use permitted native subagents; separate work threads are for independent conversations, workspaces or durable tracking. Future-condition requests such as notifying the user about a new release use native schedules/monitors, not one-time threads or permanently running subagents. An arrangement takes effect only after its existing confirmation and a successful save. Execution choice does not change source grants, authentication or operation confirmations.

New events follow the source's conversation strategy; models no longer merge them automatically based on text similarity. Explicit replies retain their original conversation. Expand related messages in the preview to split a message into separate work or move it to another item within the same role. Moving a completed message does not execute it again.

Operation approvals appear in **Needs your input** and link to the original conversation's approval card. Use its approval or rejection action; no typed “yes” is required. DingTalk reply approvals show the outgoing text bound to the original tool call. Approval-before-operations uses runtime enforcement for file writes, commands requiring elevated permissions, and MCP tools with write annotations. Approval applies to the individual operation, without persistent allow rules. This policy currently requires the Codex runtime.

## Shared human decisions

Structured questions from stand-ins and ordinary tasks share one pending request. While the app is in the foreground, expand the reminder in the upper right to answer a single question or fill out a multi-question form. With the sidebar expanded, a source icon and a summary of one pending item appear beside the upper-left sidebar toggle. Hover to see its source. Click the preview or select **Status bar → Bell → Needs your input** to see the original task or issue in **Pending**. The space beside the toggle stays clear when the queue is empty or **Pending** is open. Work lists and notification entries no longer contain independent reply forms.

The detail header shows the selected notification’s original question and entity name, keeping the question readable when narrow windows hide the list. Needs your input hosts the original entity: tasks navigate to the selected question's original conversation turn and show its native input card. Issues use the native execution and message IDs to focus the AI message that raised the question and its context, rather than the thread's initial comment. Opening a notification preserves the reading position; clicking Reply focuses the composer. Context, questions, forms, approvals, and authorization use the original interface and handlers. The inbox does not extract or summarize conversation content or create another reply form.

The container header's **Open in original view** action opens the owning task or Issue and preserves the source comment target. Files, reviews, plans, and execution details that require the full workspace open in the original task. Child Issues open their own detail page rather than adding workspace sidebars inside the inbox.

Opening an original task restores its title, model, and workspace so you can continue the conversation, even when the task is absent from the sidebar. Opening it preserves the sidebar's existing visibility rules.

Background delivery follows the notification channel settings. Eligible simple asynchronous questions support text replies through system notifications. Manage channels under **Status bar → Bell → Notification settings**. System delivery also depends on operating-system permissions and notification settings.

Reading a notification, dismissing a reminder, or marking it read does not resolve a request. Accepted replies or an already resolved original question move it into history; failed sends retain the draft. Offline devices retain last-known questions and drafts, with replies enabled only after reconnecting and revalidating. Execution approvals, connector login, and tool authorization forms remain in their original context; ordinary business answers never grant operation permissions. Issue answers persist in the owning comment thread before continuing its execution.

Use **Stop all assistants on this device** and confirm, following the path in [Execution devices and legacy recovery](#instance-binding-and-stopping). Source and startup failures remain visible for retry after fixing authentication, model selection, or connection settings. Message cursors, deduplication records, and associations persist across executor restarts.

Source collection failures never permanently stop intake or require saving the connection again. The Executor retains the error and original cursor, then tries again on the next polling cycle; timeouts or transport failures with an explicit backoff resume after that delay. For DingTalk direct messages, a transient request failure or read timeout makes the source eligible for another read after 30 seconds. The Executor honors any longer delay the connector requests. Sources previously stopped by database locks, configuration changes, invalid responses, or other collection errors also resume. Every attempt still checks the current account and permissions: unresolved authentication, permission, or response errors remain visible and never grant unauthorized reads. Success clears the error and advances the cursor, while existing message records prevent duplicates. Automatic recovery applies only to collection, never replaying sends or other actions.

## Issue human handoffs

Issue cards right-align an icon and the actor's name in the existing reference/status row above the title, without adding a row. Icons distinguish agent handling, stand-in handling and waiting for a person. Waiting uses a person with a small clock and a “Waiting for [person]” tooltip; only the name is visible as text. Confirmed running executions show the agent or stand-in, while outstanding questions prioritize their recipients. Otherwise the assigned person handles the Issue; when no person is assigned, its creator takes responsibility. There is no third handling state such as awaiting assignment. Business states remain independent, and execution details retain queued, failed and offline progress.

A structured asynchronous question raised in an Issue-bound execution is persisted on the Issue with its original thread, execution identity and handling record. The Issue assignee or team lead assigns a specific person. Until a recipient is selected, the responsible person handles the question, with the Issue creator taking responsibility when no person is assigned. There is no broadcast or default coordinator. AI reads `list_human_requests`; the reporting execution can explicitly flag dependent steps through `set_human_request_blocking`. This operation never transfers the question, resets its waiting time or grants assignment permission. The responsible participant uses `assign_human_request` to select the recipient.

Recipients answer through the shared **Needs your input** surface and the original Issue's question card. Targeted notifications reuse collaboration channel preferences. Answers persist in the owning comment thread and continue the original execution without granting access to another person's private Runtime or credentials. Reading does not resolve a request. Queued answers remain awaiting acceptance; only the owning execution's acceptance clears that question. Questions settle independently, and any unresolved question keeps the Issue on the human side. AI waits only for dependent steps while continuing independent work.

Cloud question reports and source blocking updates require a verifiable original execution record matching the project, Issue, Runtime task, device and execution owner. Manual task bindings alone, or team activities without matching execution records, return a conflict (409). A same-named device or inferred owner cannot substitute for that proof; restore the original execution's trusted record first. Local projects retain their owning Executor's native source checks.

Saved board views support **Only issues needing my input**, evaluated for the current viewer rather than the view's author. Offline questions and drafts remain visible but require reconnection and authorization checks before replying. Native execution approvals and connector authentication remain separate from business answers.

The project toolbar also offers a one-click **Needs my action** filter without rewriting saved views. The global pending-work page includes native project work currently assigned to the viewer and explicit project questions, without duplicating the same question as ordinary work. Selecting project work opens the real Issue in the existing split view, without fabricating a Runtime task.

<a id="waiting-time-and-workflow-analysis"></a>

### Waiting time and workflow analysis

**With you for** starts at the current handoff and resets when another person takes over. Editing a question or blocking note, reading a notification, or saving an answer does not reset it. Ordinary work uses a reliable human assignment, initial creator handoff, or the current AI execution's completion. Historical records without current-turn evidence say **Handoff time not recorded**; update timestamps are not substituted. Timestamps are UTC and durations are elapsed wall time, not business hours.

Questions retain business events for requests, assignments, answers, delivery rejection and execution acceptance, including time, authenticated principal, recipient changes and original message identity, without copying answer bodies. These can support later analysis of waiting distributions, handoffs and successful continuation. A principal does not prove the physical operator was a human; waiting time, forwarding counts and reply length alone do not establish individual performance. Analysis must preserve project permissions and distinguish approval responsibilities, external dependencies, AI execution, non-working time and missing evidence. These are traceable business records, not a tamper-proof HR audit system. This feature does not automatically label people as bottlenecks or unproductive.

## Issue assignment reception receipts

Collaboration notifications read Stand-in history from the local Executor and online execution devices that support remote queries. A lookup failure identifies the device and reason; it means history could not be loaded, rather than an Issue execution failure. For incompatible versions, update that device's Executor and refresh notifications. Other desktop App devices are excluded from remote queries; local history still uses the native Executor.

Next to the assignee dropdown control, an outlined person with a check marks **Read by recipient** and a filled person with a check marks **Received by stand-in**. Hover to view the status and timestamp. While details refresh for the same Issue and assignee, the header retains displayed receipts without interrupting their hover tooltip. Changing the Issue or assignee hides receipts from the previous scope. A successful detail open records the human receipt; a stand-in records reception once its task is accepted, before execution completes. Both receipts retain their own timestamps and do not complete the Issue. Notification previews, marking all notifications as read, and background reads do not record a human receipt.

Assigners and recipients can view the receipts, which refresh while details remain open. The latest active assignment in the activity timeline shows the same receipts and updates together with the assignee control, without polling historical entries separately. Reassignment moves the displayed receipts to the latest assignment activity; unassignment removes the former recipient's receipts. Reassignment starts a new receipt history. Older assignments without reliable evidence show “No receipt recorded.” Executors retain pending cloud receipts for up to 30 days, increasing failed retry intervals to at most one hour. Restarting preserves the retry delay. Local-project receipts stay on the owning Executor.

Refreshing an Issue's status or other properties preserves receipt icons and pending hover tooltips for the same assignment. Reassignment, including assigning the same person again, immediately hides old receipts until the new assignment's results arrive.

Stand-ins save the recipient-owned device task binding and reception receipt before starting execution. Background handling records reception when the assignment enters its pending queue. Reception does not imply successful execution, and a later launch failure does not revoke it. Cloud acknowledgements still validate the active assignment, owned device and task binding; rejection diagnostics do not relax these checks.

Cloud assignment dispatch intents persist on their owning Executor. Transient cloud request failures recover with backoff, including after restart. A binding without a local task resumes the same task without depending on a successful binding deletion. Recovery revalidates the backend, account, current assignment, role and device; reassigned or disconnected project work is not replayed. Locally accepted tasks are not executed again by startup reconciliation. Model failures still use the original task's retry action, and configuration errors require human correction.

The desktop retries failed notification delivery with backoff until the Executor accepts it. When a restarted Executor reports missing cloud configuration, the desktop reapplies the current signed-in connection and connector authorization. Ordinary network disconnects remain owned by the Executor's existing reconnect loop.

## Calendar arrangements and project leaders

### Project lead conversation and auto-handling

<a id="project-lead-controls"></a>

Enable **Settings → General → Experimental features**, then open **Talk to lead** in a collaboration project. The **Team** list shows the project’s saved role assignments.

| Action                      | Steps and limits                                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Team and device             | Choose a team in this project and a device. If the list is empty, select **Set up team roles** to assign roles under **Project agents**                                   |
| Conversation                | Discuss goals/progress privately with an agent lead; for a human lead, collaborate in the original Issue as prompted                                                      |
| Work list / settings        | Use the header to return to a specific task or edit team roles in settings. Executions remain tied to the original Issues                                                 |
| Memory                      | Open it from the conversation header; its scope is fixed to the project and does not publish private memories                                                             |
| Publish to project          | Header action → permitted target Issue → enter the instruction/conclusion to share → publish; return to private chat after success                                        |
| Enable leader auto-handling | Enable for a supported agent lead/device; shared project events retain existing permissions and confirmations                                                             |
| Take over / Stop            | Review the old member/device and confirm takeover. Its previous binding stops future dispatch; existing work retains its execution lifecycle. Stop does not delete Issues |
| Check now                   | When handled by you, trigger a check and inspect status or respond in the linked Issue; a completed check does not mean all work is complete                              |

Describe the goal and acceptance criteria in the project description. Open **Talk to lead → Work mode**, choose the scope, then select **Enable leader auto-handling**. New activations default to autonomous work, including existing unassigned Issues. Automatic Issue creation starts off. Teams already handling events without a work mode keep that behavior.

- **Suggest** shows proposed work, rationale and acceptance criteria, leaving assignment to you. **Act** lets the lead dispatch suitable unassigned Issues. If you allow automatic creation, use **Open Issue** after creation to check execution and approval status.
- For an active lead, select **Save settings** after changing the mode, interval or concurrency limit. When taking over another device, review the new scope in the confirmation. The lead uses only shared information and follows existing permissions and approvals.
- **Plan now** requests a review. The panel shows the latest decision and next review time. Respond to clarification requests in the linked Issue. Stopping blocks further dispatch and keeps the Issues.

Publication shares only the content you enter, not private chat or memories. If no commentable Issue is available, create/select an accessible Issue in the project. Pending permission checks/submission may disable controls; changing devices cannot bypass permissions.

In **Assistants**, click **Scheduled** just before **+** in the **Personal assistants** heading. The right pane groups all visible schedules by assistant. Tasks without an assistant appear under **Independent schedules**. Your unsent draft is still there when you return to chat.

- When assistants are available, open **All schedules** to choose an assistant or **Independent schedules**. Filter by **Active** or **Paused**, or search by assistant name, schedule name or instructions.
- Open a schedule to view run history or edit it. Closing the details keeps your filters. If some schedules fail to load, click **Reload**.
- If an assistant changes devices, existing schedules stay on the original device. For schedules you can still access, the device name appears next to the assistant’s name. Open the schedule and click **Pause** to stop future runs without switching the assistant back.
- **New schedule** uses the selected assistant or independent task option. When viewing all schedules, new schedules and templates default to the current connected personal assistant. You can change **Run by** before saving.
- To configure a task yourself, select **Custom task** at the bottom of **Run by**. You can start a new task or continue an existing one and enable **Keep pursuing a goal**. For new tasks, you can also select the project, device and model.

Select a personal assistant to manage its events directly from the chat. These actions are unavailable in team chats.

- Click **Schedule** in the right pane header to view and edit this assistant’s events and check run history.
- Click **Schedule** beside the composer to create an event. The form uses the draft text and leaves attachments in the chat. Choose a time and a one-time or recurring schedule. Nothing is saved or run until you confirm.

Each schedule runs on the device where it was saved, using the assistant’s current responsibilities, model and working directory. Due events run without waiting for the next connection collection window.

Existing schedules keep their original assignments and stay enabled or paused as before. Independent tasks retain their original goal, target task, model and execution environment when you switch assistants. Experimental features are optional.

Open an entry and choose **Run now** to try it. In **Run history**, click **Open work** to return to the original task. If you have unsaved changes, you’ll be asked to confirm before leaving.

If an ordinary recurring assistant schedule misses several runs, only the latest one runs when execution resumes. When the next occurrence is due, the executor marks earlier occurrences it has yet to accept as **Skipped**. Cancelling the latest occurrence won’t restart older ones. Previously accepted tasks, manual runs, one-time schedules and reviews that process distinct history windows are unaffected.

When an assistant starts an ordinary standalone task on a schedule, it uses its default task permissions. To handle approvals yourself, enable **Manage assistant → Connections → Schedule → Ask me before acting** and save. Each run reads the current policy at trigger time. If scheduled work was paused in a previous version, choose **Resume scheduled work** and save settings to reuse the existing arrangements. Resumed source conversations also retain their original permission and approval requirements. Assistant memory consolidation and weekly reviews use their own review policies.

To amend an existing arrangement in chat, the stand-in first reads the saved arrangement, then updates its content, name, trigger, time zone or enabled state in place. Cancellation and recreation are unnecessary. Omitted settings, the arrangement identity and run history are retained. Content-only or name-only edits keep the pending occurrence; changing the trigger, time zone or enabled state recalculates it. Updates still require native confirmation. Rejected confirmation, invalid parameters or a version conflict leave the saved arrangement unchanged; a conflict requires rereading before editing.

New recurring arrangements use the current device's time zone; existing arrangements retain their saved zone. To specify another zone, open **the gear beside Frequency (Frequency settings) → Time zone** in the editor, enter an IANA name such as `America/New_York`, and save. Recurring independent tasks have the same control. **One time** execution times continue to use the current device's local time.

For future execution requested in chat, the stand-in should inspect existing work evidence or immediately delegate a read-only investigation to verify the actual workflow, workspace, and required inputs. It should read available instructions and configuration instead of repeatedly asking you for those facts. Missing business choices require a question card; automatic execution must not be scheduled while they remain unresolved. Asking to use an existing automatic workflow does not prove that the workflow has been inspected, and postponing that investigation until the trigger time does not make the work ready.

“Read-only investigation” describes the preparation task's required behavior, not a new sandbox or tool-permission mode. It does not guarantee that preparation tasks are technically unable to write. Preparation retains the existing permission contract, network access, and tool approval rules; this change constrains scheduling decisions without expanding or restricting existing permissions.

The scheduled instructions should preserve your requested outcome and include the verified execution plan, without silently changing execution into a reminder. An explicit reminder needs its content and time, not an investigation of the underlying execution workflow. Successful creation means the arrangement was saved; it does not guarantee completion by the requested time or pre-approve external actions such as publishing. Execution still follows native permissions, approvals, and prerequisite checks.

The conversation header shows the selected team and lead. **Automatic project event handling** lets the lead handle events on the selected device. Each team in a project can have only one active member and device binding at a time. Switching requires explicit takeover. Chat and memories are private. Only the content you explicitly publish appears on the selected Issue.

<a id="assistant-connectors"></a>

## Install a personal connector for one assistant

1. In the sidebar, open **My assistants**, select an assistant and open **Assistant details → Manage assistant → Connections → Connector marketplace**. Save a new assistant first. Sign in to a Wegent deployment with the marketplace enabled.
2. Search for an app, select **Choose tools**, pick the read-only tools for this assistant and select **Install for this assistant**. Entries without a personal installation option are listed for reference.
3. Open **Installed**. If the app needs an account, enter your credentials in the form. Keep secrets out of chat. Tools that need no credentials are ready immediately.
4. Tell the assistant what to do in a private chat. After installing the addition tool, try “Use Math to add 19 and 23.” Other accounts and assistants cannot use this installation.
5. For alerts, find the app under **Installed**, select **Trigger the assistant on updates**, choose the query and enter any required inputs. Select **Add watch → Save watches**. For example, a MailerLite group list can trigger the assistant when a new group appears. Query-only tools have no watch controls.

The execution device checks about every five minutes while online. The first check and the first check after a credential change establish a baseline. A watch compares the results returned by each query. It may miss transient changes between checks. It does not subscribe to provider webhooks or authorize other actions.

**Connections** shows the installed versions for this assistant. Choose **Manage** to replace credentials or disconnect. To remove an app, delete its watches, save those changes, then choose **Remove**. Removal clears the credentials saved for this installation. To invalidate the token or key itself, revoke it at the issuing service.

## Connect GitHub and GitLab

Roles can receive personal events or all subscribable repository events. The plugin provides capabilities; role instructions determine behavior. Cloud buffers repository Webhooks while the execution device is offline. External writes retain per-operation native approval. See [GitHub and GitLab connections](git-connections.md).

<a id="assistant-settings-recovery"></a>

**Settings errors and retry**: If the execution environment cannot load, choose **Reload** beside that error to retry only the device's project and workspace directory while retaining your settings draft. Reloading saved settings after a save failure asks before discarding unsaved changes. Choose **Keep editing** to retain your input, or confirm discard to read the saved configuration. Model catalog loading status appears below the **Model** field. On failure, choose **Reload** there to retain the selected model and current draft. During saving, primary and role settings show **Saving** on the save button.

<a id="assistant-first-use"></a>

## Set up your stand-in

Open **My assistants** to enter the conversation. When there are no messages, the particle animation appears above the composer, with the templates expanded inside the composer’s upper section. Selecting a template fills the composer with an editable draft you can send when ready. If the conversation already has messages, select the **Templates** icon in the composer toolbar to open the chooser. Select the **Collapse templates** × in the upper-right corner of the template area to return to the chat history. The Templates icon in the composer toolbar also toggles the list. The gear in an empty conversation or its template chooser opens settings for the current assistant. Follow the setup prompts on first use.

Type `@` in the assistant home or conversation composer to find and select a conversation by title. After you send the message, the assistant can read the referenced history within its existing permissions.

To select specific projects, choose **Add a receive scope → Projects and independent issues**, then search and select the projects. Expand **Task tags** in the scope details to filter each selected project, issues you participate in, or independent issues. If you receive issues from all projects, you can set one filter for that range. New ranges receive issues with any tag by default. Use **Remove** beside a scope to remove it from the draft.

Email uses the email address as the username by default. Select **Use a different username** if your provider requires one.

Use the sidebar to switch between the default assistant and the assistants you added. Check operational status under **Assistant details**. Use **Manage assistant → Connections** to configure the selected identity’s intake scope.

After setup, **Personal assistants** lists the **Default assistant**. Select **+** beside the group name to add another assistant. The list shows each assistant by name.

Open a connection from assistant setup to see its receive scopes. Edit or add a scope, then select **Save scope** to return to its list. Select a model and **Start chatting** from assistant setup. If you close setup with unsaved changes, the guide asks whether to discard them. Apps that require authorization prompt you to sign in.

Templates include DingTalk support, a development assistant, a daily check for unfinished work, local knowledge notes, and a weekly AI conversation review.

After you send a template, the assistant checks the required material and scope in chat. The daily check uses the mailbox and DingTalk conversation you select, and verifies access again at execution time. The knowledge assistant reads only the conversations you select for the schedule and writes to the chosen local project directory. To try an event, open the assistant’s **Schedule**, select the event and choose **Run now**.

The DingTalk support template asks you to confirm the account, group, execution device, and local handbook. Review the proposed intake scope and reply rules in the conversation. The assistant can reply in the group when the handbook has a clear answer. It brings uncertain questions and draft replies to you privately.

Request weekly reviews in chat or use the template under **Assistants → Default assistant → Schedule**. The default is Monday at 09:00 Asia/Shanghai, reviewing the preceding seven days of work and conversations on this device. Edit, pause, or delete it at any time. Deleted arrangements are not restored automatically.

<a id="assistant-notification-links"></a>

## Open an assistant from a notification

Click the Wework assistant link in a notification to open the corresponding assistant page under My assistants. Sign in to the recipient account; use the existing recovery controls if the device or assistant is unavailable.
