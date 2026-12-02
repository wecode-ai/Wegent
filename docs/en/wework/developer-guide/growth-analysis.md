---
sidebar_position: 89
---
# Measuring Wework growth

Count weekly distinct IDs that copy, apply, run or accept an AI output or complete a delivery. Break out each behavior. Copying is a proxy for adoption. Compare repeat use and delivery with qualitative feedback. The population covers consenting desktop installations whose events arrived. An ID can change or represent one of several devices.

| Decision | Population and outcome | Experiment |
| --- | --- | --- |
| First activation | Among IDs first observed starting the app, measure output adoption or delivery within 24 hours. Report observation history, sample size and median time to first value. | Address the largest confirmed loss before first value. |
| Creation friction | Join conversation_launch_requested to conversation_created or conversation_launch_failed on launch_id. Report unresolved attempts separately. Segment by mode, surface, has_attachments, execution_target and version. | Compare attachment acceptance and first value after fixing a preparation failure. |
| Collaboration adoption | Measure unique IDs passing delivery_entry_shown, delivery_dialog_opened, delivery_submit_requested and delivery_completed in order in the same telemetry session. Break out `operation_failed (operation = delivery)` by failure_stage. | Test clearer discovery when exposed users rarely open the dialog. Investigate errors when submitters rarely finish. |
| Expansion and retention | Cohort users by first observed value week. Count those using a plugin, Smart App or project collaboration and achieving value again in the following week. | Test a contextual recommendation after first value and compare next-week value retention. |

The delivery entry must be at least half in view and emits at most once per mount. Launch attempts begin at attachment preparation and exclude earlier input validation and device selection. Main denotes a caller requesting a main-pane launch. Exclude versions lacking launch_id from paired funnels. Repeated runs can include ordinary follow-ups. Use failed_message_retry_requested for explicit failed-message retries.

Segment navigation_link_opened by entry and destination to study return paths. Native denotes completed navigation via the OS link queue; in_app denotes completed navigation via an in-app link. Compare subsequent value actions within the session and repeat use the following week. These events carry no URL, referrer or resource ID and cannot attribute an invitation to an individual sender.

## Weekly cohort query

Use the following HogQL to count previous-week creators, first-window adopters, repeat adopters and newly observed adopters. Fix the cutoff, timezone and versions for reproducible reports. Include only cohorts with a full observation window.

```sql
SELECT count() AS creators,
       countIf(first_value > 0) AS adopted,
       countIf(first_value > 0 AND next_value > 0) AS repeated,
       countIf(first_value = 0 AND next_value > 0) AS newly_observed
FROM (
  SELECT distinct_id,
         countIf(event = 'conversation_created' AND timestamp < now() - INTERVAL 7 DAY) AS creates,
         countIf(value_action AND timestamp < now() - INTERVAL 7 DAY) AS first_value,
         countIf(value_action AND timestamp >= now() - INTERVAL 7 DAY) AS next_value
  FROM (
    SELECT distinct_id, event, timestamp,
           (event = 'delivery_completed' OR (event = 'ai_output_action_completed'
             AND properties.action IN ('copy','apply','run','accept'))) AS value_action
    FROM events WHERE timestamp >= now() - INTERVAL 14 DAY AND timestamp < now()
  )
  GROUP BY distinct_id HAVING creates > 0
)
```

For each proposal report the opportunity, affected population, funnel loss, alternative explanations, experiment population, primary outcome and guardrails. Segment by platform, version and first-observed week. Show absolute counts and rates and flag small samples. Use a concurrent control to estimate causal effects. Current events can record member invitations but cannot attribute recipient activation, acquisition channel, revenue or consumption by a delivery recipient.
