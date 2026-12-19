---
sidebar_position: 12
---

# Creating an Issue in Collaboration

New Issue opens a content-first composer. Its project picker stays inside the top of the composer. Hovering or focusing a sidebar project reveals New conversation, which opens this composer with that project selected. Clicking the project name still opens its board.

- `@` selects a person or agent in this project. An agent with collaborators appears under the lead’s name. The first valid mention becomes the owner automatically. The bottom control displays the selected name.
- Use the searchable owner popup to change or clear ownership. Manual selection takes precedence over mentions. Mentioning multiple people does not create multiple owners.
- `#` references another Issue in the current project without changing ownership.
- Plugin, plan-mode, and slash-command menus from Tasks are unavailable here. Creation opens the new Issue in its project.
- After switching projects, remove or replace references belonging to the previous project.

Local projects from Tasks appear automatically under Local workspace. Reloading does not duplicate them. Remote code projects are excluded, and archived collaboration projects are not restored by synchronization. Separate project identities remain separate even when their names match.

To archive a cloud project, choose **Archive project** in its menu and confirm. The project leaves the collaboration list, automation rules are disabled, and queued tasks are cancelled. The system requests cancellation of dispatched tasks without waiting for offline devices. Tasks may continue until the device confirms cancellation. Local code directories are preserved.

The Executor stores local ownership. The backend stores cloud ownership. Selecting a lead with collaborators preserves the project’s role assignments. Recording the owner alone does not run every stage.

When a project has no execution environment, the New Issue page and creation dialog show no environment notice. You can still create and handle Issues manually. Offline devices and failed environment checks retain their notices and configuration, viewing, or retry actions.

## Web collaboration home

Open **Collaboration → Home** on the web to see **My work**. In **Record issue**, pick the collaboration project and record the Issue. Switching to **Create task** keeps the text and attachments and lets you select an available device workspace and model. Recording opens the Issue details beside the list. In a narrow window, select **Back to issues** to return to the same list. The list defaults to **Needs my action**. You can switch to **Participating** or change its sort and completion filter.

## Create a collaboration project

New local and cloud collaboration projects include only the current user by default. Agents are added only when you select them through the collaborator picker. You can also create the project first and add Agents from its settings. Importing a local code project does not automatically add the current-device Agent.

When you create an Issue in an older native cloud project, the system restores any missing prefix or counter before assigning the new Issue number. Existing Issue numbers stay the same.

## Change an existing Issue's owner

In a cloud project, you can assign an Issue to a Wegent Agent enabled for the project that you have permission to use. Project administrators can also select an authorized workspace Agent in Issue details. Saving the assignment binds the Agent to the project. Chat Shell runs Chat Agents. Agents that include a Dify or Agno Bot appear in the catalog, but you cannot bind them to a project or use them to run collaboration tasks.

After selecting or clearing an owner in Issue details, select **Save assignment** beside the owner. The header does not show a duplicate save action. Saving also submits other pending detail edits. If saving fails, the draft and save action remain available for correction and resubmission.

The `collaboration-local-agent-dispatch` desktop regression checks that the owner state row contains exactly one save action, that it disappears after saving, and that the assigned agent actually starts work.

## Assign directly from a discussion

The **Assign to** selector sits immediately to the left of Send and defaults to **Keep current**. Search for the next member, write a comment, and select **Send and assign**. With no comment, select **Assign**; this creates no empty comment. Selecting a person takes effect only after submission.

Selecting users through `@` automatically chooses the first eligible user mentioned in the draft. Agent mentions do not trigger a human handoff. A manual selection, including **Keep current**, takes precedence over subsequent mention edits. Automatic selection resumes after a successful submission.

If the comment fails to send, its draft and selected assignee remain. If the comment succeeds but assignment fails, the selector and error remain so you can retry **Assign** without posting the saved comment again. This control preserves existing assignment permissions, notifications, and activity history.

The `collaboration-issue-assignment-activity` desktop regression verifies first-mention selection, persisted comments and ownership, assignment without a comment, and assignment history. Focused component tests cover manual overrides, permissions, duplicate submission, and failure recovery.

## Work on an Issue assigned to me

On the project board, choose **Assignee** as the grouping field, then select yourself in the adjacent filter to see your assigned Issues. Clear the filter to show all assignees again. Grouping is a personal preference for the current account and project and persists across reloads. Members and viewers can use it without changing the shared board configuration. Shared status columns and card display settings remain managed by project administrators.

When grouped by tag, an Issue can appear in multiple columns. Dropping within the same column leaves tags unchanged. Moving between columns replaces only the source tag and preserves other tags; moving into the untagged column clears all tags.

Open an assigned native cloud Issue from Inbox or its project board. Wework sends a desktop notification when another member assigns it.

Users with editing permission can start, complete, or restart an Issue directly through the detail status selector or board dragging. Status changes require no additional information or submission form. Communicate progress, results, and feedback through comments, replies, and attachments. Status history records each change.

For AI assistance, use **New task** in Issue details to create a linked task. The task retains its assignment binding. View its Delivery from the linked task; AI does not change the Issue status on the person's behalf.

When you resume a desktop conversation, the app keeps its assigned execution device. If an older conversation only recorded a local alias, the app looks up the device automatically. If the device is offline, you can resend your message when it reconnects.

If authorization is revoked during a run, the system requests a stop. The project marks the run as cancelled even if the device later reports success. The device keeps its run record. The project does not publish the result or advance the Issue.

## Start a task assigned by the lead from the activity timeline

When the lead assigns work to a collaborator, that member becomes the current Issue owner. For an assignment to you, select **Let AI help me → Create task**, or choose **Reply and create a new task** under your assignment activity. The reply is saved as a comment before a new personal task panel opens. Its instructions contain the Issue reference and assignment, without acknowledgement replies such as “Received.” Sending after selecting the device, model, and workspace starts execution. The task retains its assignment binding so Delivery reports back to the round coordinator.

When every member in a round has delivered, ownership returns to the lead, who checks the results and assigns the next round or submits the Issue for confirmation. Local and cloud projects use the same handoff. The lead’s next run appears in Issue activity. If the lead needs business information, open that activity’s conversation and answer the question to continue the same run.

## Archive Issues

Every editable Issue can be archived through **More information → Archive issue** in its details, regardless of status. This entry also works on tag-organized boards without a Completed column. Read-only users do not receive an archive action.

- Single archive: open Issue details and select **More information → Archive issue**. Completed Issues retain their existing card and table shortcuts.
- Batch archive: select **Archive completed issues** in the board's **Completed** column header.
- Browse and restore: open the project's **Archived Issues** drawer to page through archived records and restore them individually. A restored Issue returns to the active list in its original project.

Archiving a parent Issue also archives its child Issues so the active task tree cannot retain orphaned children. Restoring that parent from the archive restores the full subtree. Restoring a child that was archived independently restores only that Issue. Native cloud projects, local projects, and GitHub/GitLab-backed projects share the same interaction. For external projects, archive and restore close and reopen the external Issue respectively.

Archiving first stops linked active runs in the subtree and cancels executions that have not started. A failure to confirm termination blocks archiving and can be addressed before resubmission. Cancelling the confirmation leaves the tree unchanged. Restoration preserves status, dates, and parent relationships.

Before archiving or restoring a subtree, the server checks edit permission for every affected Issue. Any denial rejects the whole operation without changing Issues or cancelling queued executions. Project administrators retain access to all descendants.

## Gantt task hierarchy

The Gantt chart indents parents, children, and grandchildren and expands them initially. Use the arrow beside a parent title to collapse or expand its subtree. Reopening a parent preserves previously collapsed children. The arrows remain usable when the task column is collapsed.

Scheduled tasks matching the filters and date window retain their readable ancestors. Undated, out-of-window, or filtered ancestors provide context without fabricated bars or dates derived from children. Grouping applies to roots, keeping each subtree together. Unscheduled tasks use an independent drag overlay that remains visible above the bottom scrolling list.

## Regression verification

The existing `pnpm --filter wework e2e:desktop --segment collaboration-parent-board` checkpoint additionally verifies these user stories with real local persistence:

1. A planner sees three indented generations, collapses subtrees, preserves nested collapse state, and operates arrows with the task column collapsed.
2. A member filtering by a grandchild's status retains ancestor context without a fabricated parent bar.
3. A planner drags an undated task above the scrolling list, sees the overlay, drops on a date, and observes a persisted start/end range and Gantt bar.
4. An editor opens an unfinished parent's archive action from a tag board. Cancel receives initial focus, Tab and Shift+Tab stay inside the dialog, and cancelling returns focus to the more menu without mutation. Confirming then removes the entire subtree from active storage.
5. A member restores the parent through the archive drawer, verifies original statuses and relationships, and sees the grandchild return to the Gantt chart.

These cases reuse the existing CI checkpoint, build, and services. Fixtures remain inside the isolated Executor home and are cleaned up with the runner. Focused tests cover permission denial, cloud statuses, and external-provider protocol behavior separately.

`pnpm --filter wework e2e:desktop --segment collaboration-shared-core` uses isolated Electron, the real backend, and the local Executor. Only model services are simulated. Added checks cover:

1. Icon-free project labels, stable row height, and project-specific new conversation navigation.
2. Mentioning a person, a standalone agent and a lead with collaborators in separate Issues, then checking saved ownership and role assignments through the API.
3. Issue-only `#` suggestions, distinct reference icons, and saved references.
4. Manual ownership changes and clearing without native selects; no task slash menu.
5. Seeding a local project through the real Tasks project API, reloading twice, and verifying one imported project with a working collaboration entry.
6. Filtering a member's assigned Issues, combining search, and clearing the filter; retaining personal grouping after reload and isolating preferences between projects. Viewer and administrator grouping changes also leave the shared board configuration and version unchanged.

Cloud fixtures are archived by the checkpoint cleanup. Local fixtures live only in the test Executor home. Failures retain runner logs; tests do not skip or retry to hide failures.

`pnpm --filter wework e2e:desktop --segment collaboration-issue-archive` uses a real local project to verify completed-Issue card shortcuts, single archive and restore, batch archive, and archive-drawer updates.

`pnpm --filter wework e2e:desktop --segment collaboration-human-round-resume` covers concurrent human and AI assignment, Delivery returning to the coordinator, replies to the current human assignment opening a new task without acknowledgement text in its prompt.

## Web project views

Projects support Board, Calendar, Gantt, Table, Files, and Project settings. Calendar and Gantt selections persist in the URL across reloads and opening or closing Issue details. Project board cards and their drag previews display no unread dot or unread highlight.

When task progress is available only in the PC app, the web board shows a notice on the card. Click the card to open the Issue and read its description and comments.

Each lane on a native project board has a **Sort by** control in its header. Lanes default to highest priority first. Combine ascending or descending rules for priority, creation time, and update time, then move rules up or down or remove them. Rules apply from top to bottom: each subsequent rule breaks ties, and manual order breaks any remaining ties. Choose **Manual order** to reorder cards within status, priority, assignee, or tag lanes, or insert a card into another lane at a specific position. Non-status lanes can mix Issues with different statuses; reordering within a lane preserves status, assignee, and tags. Manual positions use the project’s shared order across groupings. Preferences are saved in the current browser by user, project, grouping, and lane, restore separately after reloads or account switches, and do not affect other members. Drop onto the blank space at the end of a lane to append a card. Group fields and position are saved together; a failed save commits neither. Changes to different lane preferences in multiple tabs are retained independently and synchronized to open boards.

The collaboration sidebar no longer includes My Work or Run Center. Their former URLs return to collaboration home. Open Issues that need action or review from Inbox or the project board.

Web regression: `pnpm --dir frontend exec playwright test collaboration/collaboration-project-views.spec.ts --project=chromium`. The existing Chromium CI suite includes this file. It uses real workspaces, projects, and unread Issues created by another member, then archives its fixtures.
