// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub fn tools() -> Vec<Value> {
    let space = project_config::space_schema();
    let id = json!({"type":"string","minLength":1});
    vec![
        tool(
            LIST,
            "Read this project's automation rules, their target, current versions and schedules before changing them. Only request include_instructions when reviewing prompts. Reuse matching rules, as ambiguous Issue events can skip dispatch.",
            object(json!({"space":space,"include_instructions":{"type":"boolean"}}), &["space"]),
        ),
        tool(
            CREATE,
            "Create a project rule. Use event with task.created for real-time feedback on new Issues. A schedule creates one Issue per occurrence with the prompt as its description. A responsible agent with collaborators coordinates its roles. For existing-Issue events, put required coordination instructions in the agent's roles. Supply a runnable runner_selection when delegated policies require it. Set enabled=false to stage.",
            object(json!({"space":space,"rule":rule_schema(true)}), &["space","rule"]),
        ),
        tool(
            UPDATE,
            "Patch a project rule at its current version. Use rule.enabled=false to pause or true to resume. Omitted target fields preserve the exact existing assignment. Provide both target_kind and target_id to change it. Supply the new event_type or cron_expression when changing trigger_type.",
            object(json!({
                "space":space,"automation_id":id,"expected_version":{"type":"integer","minimum":1},
                "rule":rule_schema(false)
            }), &["space","automation_id","expected_version","rule"]),
        ),
        tool(
            RUNS,
            "Read execution history and statuses for one project rule. Local projects support before_run_id from next_before_run_id. When status is indexing, the page is unavailable. Keep the same cursor for a later read and do not report an empty history. Backend returns a recent window of up to 100 runs. Event payloads, prompts and raw error text are omitted.",
            object(json!({"space":space,"automation_id":id,
                "limit":{"type":"integer","minimum":1,"maximum":100},
                "before_run_id":{"type":"string","minLength":1,"description":"Local only. Use the previous page's next_before_run_id."}
            }), &["space","automation_id"]),
        ),
        tool(
            SUBSCRIPTIONS,
            "Read active code-host webhooks in a Backend project. Use their IDs for PR checks or merge conflict events. Only a unique existing project task binding can resume. No webhook URLs or credentials are returned.",
            object(json!({"space":space}), &["space"]),
        ),
        tool(
            RUNNERS,
            "List project execution environments. For a Backend project, repeat with one listed environment_id to read its native models, optionally filtered by runtime. For a local project, use list_models on the owning device if available. Choose an execution_policy and compatible model only for user_select fields. This does not bind or run anything.",
            object(json!({
                "space":space,
                "environment_id":id,
                "runtime":project_team::model_identity_schema()["properties"]["runtime"]
            }), &["space"]),
        ),
    ]
}

fn object(properties: Value, required: &[&str]) -> Value {
    let mut schema = json!({"type":"object","required":required,"additionalProperties":false});
    schema["properties"] = properties;
    schema
}

fn rule_schema(create: bool) -> Value {
    let strings = json!({"type":"array","items":{"type":"string","minLength":1},"minItems":1});
    let config = object(
        json!({
            "tags":{ "type":"array","items":{"type":"string","minLength":1},"minItems":1,"description":"Match a tag on a new Backend Issue (task.created) or one newly added tag (task.tag_added). Leave out the filter to match all new Issues." },
            "statuses":strings,"transition":{"enum":["entered_processing","any"]},
            "execution_target":{"enum":["create_issue","existing_issue","continue_binding"],"description":"Schedules use create_issue. Issue events use existing_issue. PR events use continue_binding."},
            "subscription_id":{"type":"string","minLength":1,"description":"Required for PR events. Use a same-project ID from list_project_automation_subscriptions."},
            "repositories":strings,"target_branches":strings,
            "require_head_match":{"const":true,"description":"Checks completed always requires a matching current commit. Opt into the same check for checks_failed or merge_conflict."},
            "feedback_handoff":{
                "description":"Backend task.created only. Hand classified feedback to one enabled task.created rule of another native project where you have write access. For untagged Issues, instruct the source agent to triage and use classify_current_feedback in the dispatched task. Omit to preserve or set null to remove.",
                "oneOf":[
                    object(json!({
                        "project_id":{"type":"string","minLength":1},
                        "automation_id":{"type":"string","minLength":1,"maxLength":64}
                    }), &["project_id","automation_id"]),
                    {"type":"null"}
                ]
            }
        }),
        &[],
    );
    let selection = object(
        json!({
            "execution_policy":project_team::execution_policy_schema(),
            "model":project_team::model_identity_schema(),
        }),
        &[],
    );
    let required: &[&str] = if create {
        &["name", "prompt", "trigger_type", "target_kind", "target_id"]
    } else {
        &[]
    };
    object(
        json!({
            "name":{"type":"string","minLength":1,"maxLength":255},
            "prompt":{"type":"string","minLength":1,"maxLength":100000,"description":"Instructions for the project. Never include credentials or private notes."},
            "trigger_type":{"enum":["event","schedule"]},
            "event_type":{"enum":["task.created","task.tag_added","task.status_changed","change_request.checks_failed","change_request.checks_completed","change_request.merge_conflict","change_request.review_submitted","change_request.comment_created"]},
            "event_config":config,
            "cron_expression":{"type":"string","minLength":1,"maxLength":100},
            "timezone":{"type":"string","minLength":1,"maxLength":64,"description":"IANA time zone. Defaults to Asia/Shanghai."},
            "workday_only":{"type":"boolean","description":"Apply the mainland China statutory workday calendar to a schedule."},
            "target_kind":{"enum":["agent","human"]},
            "target_id":{"type":"string","minLength":1,"maxLength":128,"description":"Project agent ID or human member ID."},
            "assignment_id":{"type":"string","minLength":1,"description":"Choose a role configuration when the responsible agent has multiple assignments."},
            "runner_selection":{"oneOf":[selection,{"type":"null"}],"description":"Resolve policies delegated to the user with list_project_runner_options. Explicit null clears the selection."},
            "enabled":{"type":"boolean","description":"Defaults to true."}
        }),
        required,
    )
}
