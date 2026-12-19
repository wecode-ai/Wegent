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
            "Create a project rule. Use task.created for new Issues. A schedule creates one Issue per occurrence. Choose an agent alone or specify assignment_id to use its collaborators. Supply a runnable runner_selection when delegated policies require it. Set enabled=false to stage.",
            object(json!({"space":space,"rule":rule_schema(true)}), &["space","rule"]),
        ),
        tool(
            UPDATE,
            "Patch a project rule at its current version. Use rule.enabled=false to pause or true to resume. Omit all target fields to preserve the current assignment. To change it provide target_kind and target_id, adding assignment_id for collaboration. Omitted compatible filters and PR execution targets are preserved. Supply the new event_type or cron_expression when changing trigger_type.",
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
            "Read active repository webhooks in a Backend project. Match the subscription ID, repository and source_type to the PR event before configuring a rule. Exact commit checks require a compatible webhook and a unique bound task. Webhook URLs and credentials are omitted.",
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
    let strings = json!({"type":"array","items":{"type":"string","minLength":1}});
    let mut config = object(
        json!({
            "tags":{"type":"array","items":{"type":"string","minLength":1},"description":"Issue events match any listed tag. task.tag_added requires at least one tag and matches only newly added tags."},
            "sources":{"type":"array","items":{"type":"string","minLength":1},"description":"Local Issue events use wework. Only task.created also accepts local as an alias."},
            "priorities":strings,
            "statuses":strings,"transition":{"enum":["entered_processing","any"]},
            "execution_target":{"enum":["create_issue","existing_issue","continue_binding"],"description":"Schedules create an Issue. Issue events use existing_issue. Ordinary PR events default to create_issue and can use continue_binding to resume a unique bound task. Exact commit checks require continue_binding."},
            "subscription_id":{"type":"string","minLength":1,"description":"Required for PR events. Use an existing same-project subscription. list_project_automation_subscriptions lists active webhooks."},
            "repositories":strings,"target_branches":strings,
            "require_head_match":{"type":"boolean","description":"Always true for checks_completed. Set true on checks_failed or merge_conflict to require an exact GitHub webhook commit and continue_binding."},
            "excluded_check_apps":{"type":"array","items":{"type":"string","minLength":1},"description":"GitHub checks_failed and checks_completed only. Ignore listed app slugs case-insensitively. Omit to preserve, or send [] to clear."},
            "feedback_handoff":{
                "description":"Backend task.created only. Hand classified feedback to one enabled task.created rule of another native project where you have write access. For untagged Issues, instruct the source agent to triage and use classify_current_feedback in the dispatched task. Omit to preserve or set null to remove.",
                "oneOf":[
                    object(json!({
                        "project_id":{"type":"string","minLength":1},
                        "automation_id":{"type":"string","minLength":1,"maxLength":64},
                        "profile":{"enum":wegent_protocol::feedback::profile_ids(),"description":"Built-in classification vocabulary. Defaults to general."},
                        "locale":{"enum":wegent_protocol::feedback::locale_ids(),"description":"Language for the candidate Issue. Defaults to zh-CN."}
                    }), &["project_id","automation_id"]),
                    {"type":"null"}
                ]
            }
        }),
        &[],
    );
    if create {
        config["properties"]["statuses"]["minItems"] = json!(1);
    } else {
        config["properties"]["statuses"]["description"] =
            json!("Omit to retain selected statuses. Send [] to clear them without removing the transition filter.");
    }
    config["description"] = json!("All specified Issue filters must match. Omit compatible filters to retain them. An empty sources, priorities, tags, repositories or target_branches array clears that filter. task.tag_added always requires tags.");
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
            "assignment_id":{"type":"string","minLength":1,"description":"Use a saved assignment from list_project_agents for collaboration. Selecting an agent without this ID runs it alone."},
            "runner_selection":{"oneOf":[selection,{"type":"null"}],"description":"Resolve policies delegated to the user with list_project_runner_options. Explicit null clears the selection."},
            "enabled":{"type":"boolean","description":"Defaults to true. Local projects backed by GitHub, GitLab or DingTalk AI Table do not emit Issue events or support create_issue schedules. Save task.* rules and create_issue schedules there with enabled=false. These schedules cannot run manually either."}
        }),
        required,
    )
}
