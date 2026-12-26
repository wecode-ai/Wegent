---
sidebar_position: 89
---

# Measuring Wework growth

Count weekly distinct IDs that copy, apply, run or accept an AI output or complete a delivery. Break out each behavior. Copying is a proxy for adoption. Compare repeat use and delivery with qualitative feedback. The population covers consenting desktop installations whose events arrived. An ID can change or represent one of several devices.

| Decision                | Population and outcome                                                                                                                                                                                                                                                         | Experiment                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| First activation        | Among IDs first observed starting the app, measure output adoption or delivery within 24 hours. Report observation history, sample size and median time to first value.                                                                                                        | Address the largest confirmed loss before first value.                                                                 |
| Creation friction       | Join `conversation_submit_requested` to `conversation_launch_requested` on `launch_id`. Measure the share of valid submissions that reach attachment preparation within 10 minutes. Report preflight failure, cancellation and unknown outcomes separately.                    | Prioritize device selection, workspace preparation or model setup based on the stage where attempts stop.              |
| First-turn execution    | Join `conversation_created` to `conversation_first_turn_settled` on `launch_id`. Among accepted attempts with a full 24-hour window, report first-turn success, failure, cancellation and unknown outcomes. Report P50 and P90 time from submission to confirmed success.      | Compare local and remote completion and latency to find where accepted attempts stall.                                 |
| Output adoption         | Among first-observed IDs with a full 24-hour window, measure the share with `ai_output_action_completed`, `action=copy` and `output_kind=assistant_message`. Break out full-reply copies weekly and label the first version that reports them.                                 | Check whether output presentation changes the likelihood of copying a full reply.                                      |
| Delivery friction       | Measure entry exposure and dialog opens within a telemetry session. Join `delivery_submit_requested` to `delivery_completed` or delivery `operation_failed` on `delivery_attempt_id`. Report success, failure and unknown among submissions with a full 24-hour window.        | Use exposure-to-open loss to evaluate discovery. Use failure stage and asset count to investigate submission friction. |
| Delivery reach          | Join `delivery_completed` and `delivery_detail_viewed` on `delivery_correlation_id`. Among keyed deliveries with a full seven-day window, measure the share with at least one detail view by another collaborator within seven days. Classify unmatched deliveries as unknown. | Check recipient version and telemetry coverage before evaluating delivery notifications or discovery.                  |
| Expansion and retention | Cohort users by first observed value week. Count those using a plugin, Smart App or project collaboration and achieving value again in the following week.                                                                                                                     | Test a contextual recommendation after first value and compare next-week value retention.                              |

The delivery entry must be at least half in view and emits at most once per mount. The preflight funnel starts at a valid new-conversation submission. A composer disabled before submission falls outside the denominator. Main denotes a caller requesting a main-pane launch. Segment by submitting client version, platform, `mode`, `surface`, `has_attachments` and `execution_target`. Acceptance includes queuing. Report the first-turn outcome separately. Repeated runs can include ordinary follow-ups. Use `failed_message_retry_requested` for explicit failed-message retries.

Use only versions that support the relevant events and correlation keys for paired analyses. Select two complete windows of equal length by the starting event's timestamp, deduplicate by correlation key and match each outcome within its observation window. Report numerator, denominator, unknown outcomes and conflicting outcomes by segment. After rollout, check correlation-key coverage by event and version and duplicates by correlation key and event name. First-turn correlation is held in the desktop process. A restart or unobserved terminal event can leave the outcome unknown. Delivery reach covers keyed cloud deliveries and measures observed detail views. It depends on recipient version, consent and entry point.

Segment navigation_link_opened by entry and destination to study return paths. Native denotes completed navigation via the OS link queue; in_app denotes completed navigation via an in-app link. Compare subsequent value actions within the session and repeat use the following week. These events carry no URL, referrer or resource ID and cannot attribute an invitation to an individual sender.

## Guest issue reach

`invited_issue_detail_viewed` records a visible issue detail panel for a guest with detail access, at most once per opening. Reopening can produce another event. Cohort distinct IDs by their first observed guest detail view in a calendar week. Measure the share with a subsequent desktop value action within seven days and compare two consecutive weekly cohorts after both have had seven days of follow-up. Project member invitations and issue guest access are different grants, so sender-side member invitations cannot supply the denominator for this metric.

## Check copy event coverage

Compare successful copies by platform, build version and output kind. Older desktop builds can omit the kind and can attribute copies from shared Markdown surfaces to chat. These kinds cover task-backed main chats, ordinary temporary chats with a task address, and task execution details. Temporary chats without a task address and assistant-only views are excluded. The coverage query retains missing kinds. To measure desktop assistant copy adoption, compare supported builds and restrict the numerator to copies with output_kind equal to assistant_message, code_block or table. Repeated copies are legitimate actions. Distinct IDs measure reach, while raw event counts alone cannot identify duplicate delivery.

For mobile, cohort opted-in, sampled installation IDs by their first observed mobile_app_installed on a supported build. Once each installation has 24 hours of follow-up, measure the fraction with a subsequent successful assistant output copy within 24 hours. Mobile covers full replies and code blocks. Report mobile and desktop separately.

```sql
SELECT event, properties.app_version AS version, properties.output_kind AS kind,
       count() AS copies, uniqExact(distinct_id) AS identifiers
FROM events
WHERE ((event = 'ai_output_action_completed' AND properties.action = 'copy')
       OR event = 'mobile_ai_output_copied')
  AND timestamp >= toStartOfDay(now()) - INTERVAL 7 DAY
  AND timestamp < toStartOfDay(now())
GROUP BY event, version, kind
ORDER BY version, copies DESC
```

## Weekly cohort query

Use the following HogQL to count previous-week creators, first-window adopters, repeat adopters and newly observed adopters. Fix the cutoff, timezone and versions for reproducible reports. Include only cohorts with a full observation window.

```sql
SELECT count() AS creators,
       countIf(first_value > 0) AS adopted,
       countIf(first_value > 0 AND next_value > 0) AS repeated,
       countIf(first_value = 0 AND next_value > 0) AS newly_observed
FROM (
  SELECT distinct_id,
         countIf(event = 'conversation_created' AND timestamp < toStartOfDay(now()) - INTERVAL 7 DAY) AS creates,
         countIf(value_action AND timestamp < toStartOfDay(now()) - INTERVAL 7 DAY) AS first_value,
         countIf(value_action AND timestamp >= toStartOfDay(now()) - INTERVAL 7 DAY) AS next_value
  FROM (
    SELECT distinct_id, event, timestamp,
           (event = 'delivery_completed' OR (event = 'ai_output_action_completed'
             AND properties.action IN ('copy','apply','run','accept'))) AS value_action
    FROM events WHERE timestamp >= toStartOfDay(now()) - INTERVAL 14 DAY AND timestamp < toStartOfDay(now())
  )
  GROUP BY distinct_id HAVING creates > 0
)
```

For each proposal report the opportunity, affected population, funnel loss, alternative explanations, experiment population, primary outcome and guardrails. Segment by platform, version and first-observed week. Show absolute counts and rates and flag small samples. Use a concurrent control to estimate causal effects. Member invitation events cover sender actions. Recipient activation, acquisition channel, revenue and business acceptance of deliveries still lack linked evidence.

## First-turn entry and delivery content reuse

Desktop new-task submission, launch, acceptance and launch failure events share `entry_point`. The declared execution origin takes precedence (`project_chat`, `board_comment`, `board_task`, `issue_dispatch`, or `project_automation`). Other launches record their creation entry (`composer`, `temporary_chat`, or `project_task`). Group submissions by entry and use distinct `launch_id` values as the denominator. Join successful `conversation_first_turn_settled` outcomes within 24 hours on the same ID. Use mature cohorts, keep missing outcomes separate, and group older builds with missing entries separately.

When a recipient other than the author successfully copies a code block or table using its copy control in a desktop delivery detail, `delivery_content_copied` records only `delivery_correlation_id` and `output_kind` (`code_block` or `table`). Count distinct deliveries copied within seven days of their first recipient view, divided by distinct viewed deliveries with a full observation window. Plain-text and attachment-only deliveries are included in that denominator. This measures one observable reuse action. Business acceptance requires a separate measure.

## Collaboration conversion

Check coverage by app version and release channel first. Older builds cannot backfill missing events. Use the same time window and active ID population for each path. People can enter directly from task sharing or deep links without selecting the collaboration tab.

| Observation | Interpretation |
| --- | --- |
| Entry | `entry_visible` and `assignment_visible` represent a foreground view of the tab label and a positive assignment badge respectively. The badge can include self-assignments and does not establish delivery. Use `collaboration_view_opened` for pages. |
| Initiation | Count explicit cloud handoffs to another account using `handoff_requested`, `handoff_succeeded` and `handoff_failed`. Use `handoff_unconfirmed` for successful requests without a verified recipient. Task shares and direct creation in a project return only a reference to the issue. Verify recipients in server records before counting these handoffs as successful. Exclude private saves, agent-only and project-only destinations. |
| Response | `peer_issue_opened` indicates a visible detail for an issue created by another account. `peer_comment_succeeded` follows comment persistence. `peer_status_succeeded` and `peer_completed` require the returned history to confirm the current account's status change. Completion alone cannot establish acceptance. |
| Setup | `project_started` can be followed by `template_selected`. Separate `project_validation_failed` and `project_setup_failed` from successful `project_configured` or `template_configured`. For templates requesting automatic routing, record `routing_enabled` or `routing_disabled` only from the saved rule. Check run history for actual dispatch. |

These steps use the `step` and `source` properties of `collaboration_funnel` with existing consent and common metadata. Event-specific fields exclude account, project and issue identifiers, content and raw errors. Basic operation outcomes remain in `collaboration_action`.

Count distinct active IDs with a successful handoff or a comment or status change on another account's issue. Use the union, counting the overlap once. Break out status changes without a comment. Test and automation exclusions require trusted business records. These client events alone cannot establish assignment to a specific respondent, a shared source issue, a second independent job or a verified resolution.
