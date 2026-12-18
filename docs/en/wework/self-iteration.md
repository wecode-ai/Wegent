---
sidebar_position: 3.1
---

# Develop Wework with Wework

The product agent decides which problems merit work. Engineering implements the change, testing verifies it independently, and analytics measures its effect. Each of the four agents can own an Issue independently. To involve collaborators, delegate the Issue to the product agent with its saved roles.

## Configure the roles

For a new project, choose **Discover templates → Wework self-iteration → Configure collaborators**. In an existing project, add roles or edit responsibilities on the lead project agent.

In a direct owner conversation with project configuration tools, name the development project and ask for a preview. `preview_project_iteration` makes no changes. Review the proposed agents, name conflicts, seven stages and draft rules. Use explicit project agent IDs to reuse agents. Inspect an existing lead's collaborators before changing the assignment.

After confirmation, `create_project_iteration` creates the missing agents and sets up collaborators on the product lead. The project lead, board, existing rules and reused agents' device and model settings stay in place. After an incomplete result, use `list_project_agents` to verify the existing IDs and preview again. Avoid repeating an uncertain write with a fresh request key.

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

The times are editable suggestions. The template starts no schedules. Check for existing rules in project settings or with `list_project_automations`. Verify the runner, model, repository, analytics access and lead. Save disabled rules with `create_project_automation`, then enable reviewed rules with `update_project_automation` and the current version. Confirm execution with `list_project_automation_runs`. New scheduled rules create an Issue per occurrence. Event rules can continue an existing Issue.

Use `list_project_runner_options` to check project environments. For a cloud project, select an `environment_id` to read that device's reported native models. Check availability and online status. A local project uses the current device ID and can consult `wework_control.list_models` where available. Listing a device or model grants no permission to use it.

For an existing PostHog dashboard, supply the same numeric `posthog.project_id` and `posthog.dashboard_id` during preview and creation. The half-day analysis and dashboard maintenance drafts reference these IDs. Verify both IDs and permissions on the project's authorized instance before use. Omit keys and login URLs.

### Transfer only classified feedback

Both projects must use native cloud boards. First check the destination `task.created` rule in the development project. It should match only `feedback-candidate`. Configure `event_config.feedback_handoff` on the creation event in the feedback project with the destination `project_id` and `automation_id`. The configuring account needs permission to manage the source rule and create Issues in the destination. Delivery rechecks authorization and the rule. The receiving rule cannot forward feedback again.

For example, an Issue tagged `feedback:area:execution`, `feedback:symptom:blocked` and `feedback:evidence:log` produces a candidate about blocked task execution with log evidence. The title, conversation, logs, screenshots, links and user identities stay in the source project.

Customer service can keep creating untagged Issues. In the feedback project, assign a triage agent and include these instructions in its responsibilities. Check the current report against known issues. If the evidence warrants action, use `classify_current_feedback` to choose an area, symptom and evidence type. Only the active task dispatched by the creation event can use this tool. The rule controls the destination. Keep support questions, duplicates and unsubstantiated reports in the source project. The development project still needs to reproduce the problem or verify the metrics independently.

Use `list_project_automation_runs` in the source project to inspect each run. Its `triage_latency_ms` measures the time from Issue creation to the first observed execution start. A missing or inconsistent timestamp leaves the latency unknown. Check `feedback_handoff_status` on the same run. Delivery confirms only that the destination received a candidate.

### Keep personal review private

Use `list_assistants` in the owner's conversation to check for duplicates. Submit a proposed independent assistant with `propose_assistant` and review it in **My Assistant → Default assistant**. Read back the enabled role ID. Check `list_assistant_schedules` before adding an entry with `create_assistant_schedule`. For the times above use `30 8,20 * * *` in `Asia/Shanghai`. Check the assistant, instructions, times and scope in the native confirmation dialog.

Review requires Codex running on this device. At creation, authorize `history_window_hours` of 12 explicitly. A run considers up to 64 recent candidates and samples at most 12 ordinary conversations belonging to the owner. It reads up to 20 messages from the latest page of each conversation within the time window, subject to a text size limit. Project work, external inputs and the assistant's own scheduled tasks are excluded. Record gaps in coverage.

Omit `review_project_id` to keep the review private. Approving one native cloud project allows at most one fixed classification after reading evidence. The project receives no conversation text. Pause with `update_assistant_schedule` and check `list_assistant_schedule_runs`. A different history scope or destination requires a new grant.

## From evidence to human merge

1. Product checks existing work and prioritizes the experience of developing Wework in Wework and evidenced defects. Skip selection when evidence is weak. AI reviews routine work. People decide major tradeoffs, access changes and schema changes.
2. Engineering makes and tests the change in an authorized repository. Testing independently verifies the same commit and provides redacted screenshots, recordings or performance comparisons where relevant. Investigate any failure before retesting.
3. After verification, engineering opens or updates one PR. In the linked task use `create_delivery` and `finalize_delivery` with a `pull_request` fulfillment and the full current `head_commit`. Update the binding after each push. A link in a comment alone cannot resume the task.
4. Use `list_project_automation_subscriptions` to find an active project GitHub webhook. Providing `github.subscription_id` and `github.repository` in preview and creation adds drafts for failed checks, completed checks and conflicts. Events must match the bound project, repository, PR and commit. Recheck all required checks after a success event. CodeRabbit is advisory. People merge and release.
5. After a confirmed release, compare equivalent periods through the authorized PostHog API. Record sample sizes, denominators and missing coverage. Validate queries, preserve the previous dashboard configuration and read back changes. Projects do not inherit credentials from the local Keychain. Record missing access without copying keys into prompts, Issues, dashboards or logs.
