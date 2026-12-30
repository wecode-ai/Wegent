---
sidebar_position: 3.1
---

# Develop Wework with Wework

The product agent decides which problems merit work. Engineering implements the change, testing verifies it independently, and analytics measures its effect. Each of the four agents can own an Issue independently. To involve collaborators, delegate the Issue to the product agent with its saved roles.

## Start with an empty project

Use one evidenced problem to try the workflow in an empty project. It comes with no preconfigured development workflow. Choose roles, stages, data sources and timing for your project. Consider saving a template only after repeated runs demonstrate reliable deduplication, recovery, delivery quality and human oversight.

1. Open **Project settings → Project members** to check existing agents. In a cloud project, select **New agent** to enter a name, description and instructions. In a direct owner conversation, use `list_project_agents` and inspect assignments by agent ID. Preserve existing device, model and workspace settings.
2. When using a direct owner conversation, call `create_project_agent` separately for each missing member. Supply a distinct, stable `operation_key` and instructions. Keep each returned ID. In this example product assesses requests, engineering implements them, testing verifies them independently and analytics measures impact. Each agent can work independently. Read the project back if a creation result is uncertain.
3. Indentation under the project lead shows the project hierarchy. Configure collaborators separately. Edit the product agent and open the **Assistants** tab. Under **Collaborators**, select **Add collaborator**, enter a role name and deliverables, and choose the default assignee. With tools, call `configure_project_agent_roles` using the lead’s `agent_id` and the three collaborators’ IDs and responsibilities. For initial setup use `expected_version: 0` and a separate `operation_key`. For edits use the current assignment ID and version.
4. Optionally specify `stages` during setup. Assign verification to the testing agent and leave the human decision stage unassigned with `agent_id: null`. Repository and release permissions still control who can merge and publish.
5. Read the members, roles and stages back with `list_project_agents`. In a direct owner conversation, assign a test Issue using `assign_board_item` with `assignee_type: "agent"` and the lead’s ID as `assignee_id`. The agent works alone by default. To include collaborators, set `with_collaborators: true` and specify `assignment_id` if several assignments exist. Inspect deliverables, failure handling and human decisions before choosing which steps to automate.

## Choose where and when work runs

| Work                          | Location                                        | Suggested trigger in Asia/Shanghai                            |
| ----------------------------- | ----------------------------------------------- | ------------------------------------------------------------- |
| Customer feedback             | Feedback project                                | Issue creation, without polling                               |
| Candidate review              | Development project                             | Creation of an Issue tagged `feedback-candidate`              |
| Private development review    | Independent assistant's calendar on this device | At 08:30 and 20:30 each day, reviewing the preceding 12 hours |
| Usage and missed feedback     | Development project                             | Daily at 09:00 and 21:00                                      |
| Industry developments         | Development project                             | Daily at 08:00                                                |
| PostHog dashboard maintenance | Development project                             | Mondays at 08:00                                              |
| PR follow-up                  | Development project                             | GitHub webhook events for check results and conflicts         |

These times are examples. Check for existing rules in project settings or with `list_project_automations`. Verify the runner, model, repository, analytics access and lead. In the project settings dialog, clear **Enable after creation** before saving a rule. When using tools, explicitly set `enabled: false` when saving each draft with `create_project_automation`, then enable reviewed rules with `update_project_automation` and the current version. Confirm execution with `list_project_automation_runs`. New scheduled rules create an Issue per occurrence. Event rules can continue an existing Issue.

Selecting an agent runs it alone by default. Include the saved `assignment_id` in a rule to involve collaborators. An explicitly assigned Issue skips automatic assignment at creation.

- In a cloud project, creation returns a list of candidates when multiple rules match. Review the list and submit the Issue with one `automation_rule_id`.
- In a local project, the Issue stays unassigned if several assignment rules match. Check the run history under **Project settings → Automatic processing** and retry one rule, or assign the Issue manually.
- Local projects using GitHub, GitLab or DingTalk AI Tables boards can only save Issue event rules and schedules that create Issues as disabled drafts. You cannot run those schedules manually. Existing schedules that process open Issues continue to work.

Use `list_project_runner_options` to check project environments. For a cloud project, select an `environment_id` to read that device's reported native models. Check availability and online status. A local project uses the current device ID and can consult `wework_control.list_models` where available. Listing a device or model grants no permission to use it.

When using PostHog, verify the project and dashboard IDs on the authorized instance. Describe the metrics, target dashboard and permitted actions separately in the analysis and maintenance rules. Validate queries before deciding whether to edit the dashboard. Keep credentials in the authorized execution environment.

### Transfer only classified feedback

Both projects must use native cloud boards. First check the destination `task.created` rule in the development project. It should match only `feedback-candidate`. Configure `event_config.feedback_handoff` on the creation event in the feedback project with the destination `project_id` and `automation_id`. The configuring account needs permission to manage the source rule and create Issues in the destination. Delivery rechecks authorization and the rule. The receiving rule cannot forward feedback again.

The optional `profile` and `locale` in `feedback_handoff` default to the `general` catalog and Simplified Chinese (`zh-CN`). You can select the `wework` catalog and English (`en`). Both `local` and `wework` in `sources` match native Issue creation. Single and batch creation notify the worker after commit. A retry checks the original grant again and records failure if it no longer applies.

For example, an Issue tagged `feedback:area:execution`, `feedback:symptom:blocked` and `feedback:evidence:log` produces a candidate about blocked task execution with log evidence. The title, conversation, logs, screenshots, links and user identities stay in the source project.

Customer service can keep creating untagged Issues. In the feedback project, assign a triage agent and include these instructions in its responsibilities. Check the current report against known issues. If the evidence warrants action, use `classify_current_feedback` to choose an area, symptom and evidence type. Only the active task dispatched by the creation event can use this tool. The rule controls the destination. Keep support questions, duplicates and unsubstantiated reports in the source project. The development project still needs to reproduce the problem or verify the metrics independently.

Use `list_project_automation_runs` in the source project to inspect each run. Its `start_latency_ms` measures the time from Issue creation to the first observed execution start. A missing or inconsistent timestamp leaves the latency unknown. Check `feedback_handoff_status` on the same run. Delivery confirms only that the destination received a candidate.

The default Rust job `project_native_events` recovers stored feedback and GitHub revision checks after missed notifications. With a custom `WEGENT_RS_JOB_ALLOWLIST`, include this job in both the scheduler and the worker, or use the existing full project event processor. Python and Rust must share Redis and the database. Recovery reads committed events without polling external boards or GitHub.

### Upgrading an existing deployment

Upgrade the Rust service that handles collaboration templates before updating the Web and Wework clients. Older servers reject the new fields. Keep local drafts. If an older client tries to create a template under a deleted name, the updated service returns HTTP 409 to prevent a delayed upload from restoring the template. Upgrade the client and create a new template to reuse the name, or save under another name on the older client. Upgrade before deleting across devices because older clients omit the deletion revision.

Updated clients reuse the same draft identifier for the initial upload and its retries. Edits check the original record ID and revision. Deletion checks the revision selected for confirmation. If the upload is unconfirmed, check connectivity and local storage, then retry sync before deleting. If another device submitted a new revision, review the cloud version and save a copy of the conflicting draft if needed. Discarding that draft affects only this device.

Apply database migration `e58a37b2904c` before starting the updated project event workers. It adds only the `idx_exec_runtime_continuation` composite index on `loop_item_executions`. Workers use it to find the latest execution per device when resuming a task. The index requires additional storage and adds write overhead. When rolling back, switch to the previous workers before dropping the index.

The updated executor creates the SQLite index `ix_comment_execution` for undeleted comments linked to executions the first time it opens the local task database. Building the index reads existing comments, so a long history can increase the first open time. The index uses additional storage and adds overhead to writes for these comments. It leaves columns and comment content unchanged, preserves deletions and is reused on subsequent opens.

During a rolling upgrade, complete the following steps before enabling new feedback handoffs, Issue source filters or GitHub revision checks.

1. Route all receipt list requests to the new API and verify that old replicas no longer serve reads. Older list endpoints return HTTP 500 when they encounter the new queue, dispatch or retry states.
2. Upgrade all Python and Rust event workers. Stop old workers from claiming new work, let them finish in-flight tasks and retire them. They can still claim existing `received` receipts and due `failed` retries, potentially missing `local` rules or skipping GitHub revision checks.
3. Switch all writers that create Issues, accept webhooks, register PR bindings or retry events, including MCP. Old writers can still produce legacy states. Wait for their in-flight requests to finish and let the new workers process outstanding receipts under the current rules before enabling new rules.

If reads and writes cannot switch separately, you can pause affected writes until all new readers and workers are ready. For Issue creation and GitHub webhooks, the API maps internal `queued`, `dispatching` and `retrying` states to `received`, `processing` and `failed`, respectively. Updated Python workers can still process ordinary events. If a worker goes offline, keep pending receipts and verify the run history and destination Issues when it returns. Resubmitting the source content can create duplicate Issues.

After switching the writers, run `uv run python -m scripts.backfill_project_automation_routes` from `backend/` to preview the number of eligible rules and projects. After checking the target database and counts, operators can add `--apply`. The command reads up to 128 rules or projects per page, uses existing tables and leaves rules disabled if they were disabled.

- It populates project and subscription lookups while preserving rule state, version and configuration. It converts positive integer subscription IDs to strings only when building lookup paths. It skips rules that require revision checks, lack an identifiable external subscription or changed after the batch was read.
- For projects with active tasks, the command commits PR lookup records and a completion marker per project. This includes projects without automation rules or PR links and avoids repeated scans of historical tasks when the first binding conflicts. A failed project rolls back independently and is reported. Other projects continue. After fixing the cause, rerun the command and preview the remaining counts.

### Keep personal review private

For an existing independent assistant, open **My assistants → select an assistant → Assistant details → Manage assistant → Connections → Calendar**. Check for existing entries before adding one. Specify the review scope and privacy requirements, then choose one schedule.

- For a recurring interval, choose **Custom → Hourly** and set the interval to **12 hours**.
- For fixed times, choose **Cron expression** and enter `30 8,20 * * *` in `Asia/Shanghai`. Clear **Run only on mainland China statutory workdays** to include weekends.

In a code workspace conversation you start yourself, use `list_assistants` to see your personal assistants on this device. Supply a `role_id` to read the saved prompt and the task permission mode (`task_permission_mode`) if explicitly set. Check the assistant settings for command approval. The private conversation ID is returned only when the assistant is enabled and its conversation is available.

To configure the assistant through a conversation, use an ordinary conversation on the owner's device. If the current conversation is bound to a project, open one outside the project. Check for duplicates with `list_assistants`. Submit a proposed independent assistant with `propose_assistant` and review it in **My Assistant → Default assistant**. Read back the enabled role ID. Check `list_assistant_schedules` before adding an entry with `create_assistant_schedule`. For the times above use `30 8,20 * * *` in `Asia/Shanghai`. Check the assistant, instructions, times and scope in the native confirmation dialog.

Review requires Codex running on this device. The calendar controls frequency. At creation, `history_window_hours` independently grants access to an integer number of hours from 1 to 24. Use 12 in this example. Omitting it grants no history access. A run considers up to 64 recent candidates and samples at most 12 ordinary conversations belonging to the owner. It reads up to 20 messages from the latest page of each conversation within the time window, subject to a text size limit. Project work, external inputs and the assistant's own scheduled tasks are excluded. Record gaps in coverage.

Omit `review_project_id` to keep the review private. Approving one native cloud project allows at most one fixed classification after reading evidence. You may set `review_profile` and `review_locale` for the classification and language. If multiple rules match, select `review_automation_id` in advance and verify it in the native approval dialog. The project receives no conversation text. Pause with `update_assistant_schedule` and check `list_assistant_schedule_runs`. A different history scope, profile, language or destination requires a new grant.

## From evidence to human merge

1. Product checks existing work and prioritizes the experience of developing Wework in Wework and evidenced defects. Skip selection when evidence is weak. AI reviews routine work. People decide major tradeoffs, access changes and schema changes.
2. Engineering makes and tests the change in an authorized repository. Testing independently verifies the same commit and provides redacted screenshots, recordings or performance comparisons where relevant. Investigate any failure before retesting.
3. After verification, engineering opens or updates one PR. In the linked task use `create_delivery` and `finalize_delivery` with a `pull_request` fulfillment and the full current `head_commit`. Update the binding after each push. A link in a comment alone cannot resume the task.
4. Find an active project GitHub webhook with `list_project_automation_subscriptions`. Configure failed checks, completed checks and conflicts separately. Set `event_config.subscription_id` and `event_config.repositories` to the selected subscription and repositories. Set `execution_target: "continue_binding"` and `require_head_match: true`. Events must match the bound project, repository, PR and commit. Recheck all required checks after a success event. For advisory tools such as CodeRabbit, specify the app slug in `excluded_check_apps` on check events as appropriate. People merge and release.
5. After a confirmed release, compare equivalent periods through the authorized PostHog API. Record sample sizes, denominators and missing coverage. Validate queries, preserve the previous dashboard configuration and read back changes. Projects do not inherit credentials from the local Keychain. Record missing access without copying keys into prompts, Issues, dashboards or logs.
