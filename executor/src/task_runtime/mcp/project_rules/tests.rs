// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn fixture() -> (tempfile::TempDir, TaskRuntime, LoopItem, String) {
    let directory = tempfile::tempdir().unwrap();
    let store =
        crate::task_runtime::LocalTaskStore::open(directory.path().join("rules.sqlite")).unwrap();
    let project = store
        .create_project(serde_json::from_value(json!({"name":"Dogfood"})).unwrap())
        .unwrap();
    let agent = store.create_chat_agent(&project.id, serde_json::from_value(json!({
        "name":"Product","runtime":"codex","execution_mode":"auto",
        "execution_policy":{"mode":"project_pool"},
        "model_policy":{"mode":"fixed","model":{"runtime":"codex","provider":"test","model_id":"model-a"}}
    })).unwrap()).unwrap();
    (
        directory,
        TaskRuntime::new(store).unwrap(),
        project,
        agent.id,
    )
}

#[test]
fn existing_direct_rules_keep_their_target_while_new_rules_resolve_the_responsible_agent() {
    let (_directory, runtime, project, agent) = fixture();
    let call = |name: &str, args: Value| local(&runtime, &project.id, name, &args, None);
    let event = call(CREATE, json!({"rule":{
        "name":"Feedback","prompt":"Triage this issue","trigger_type":"event","event_type":"task.created",
        "target_kind":"agent","target_id":agent
    }})).unwrap();
    let current = runtime.get_project(&project.id).unwrap();
    runtime.update_project(&project.id,ProjectUpdate{
        version: current.version,
        collaboration_groups: Some(json!([{
            "id":"roles","name":"Product roles","leader":{"kind":"agent","id":agent},"members":[]
        }])),
        ..Default::default()
    }).unwrap();
    let pause = json!({"automation_id":event["id"],"expected_version":1,"rule":{"enabled":false}});
    let paused = call(UPDATE, pause.clone()).unwrap();
    assert_eq!(paused["version"], 2);
    assert!(call(UPDATE, pause)
        .unwrap_err()
        .contains("version_conflict"));

    let schedule = call(
        CREATE,
        json!({"rule":{
            "name":"Metrics","prompt":"Review metrics","trigger_type":"schedule",
            "cron_expression":"0 0,12 * * *","target_kind":"agent","target_id":agent
        }}),
    )
    .unwrap();
    let rules = call(LIST, json!({})).unwrap();
    let rows = rules["items"].as_array().unwrap();
    let direct = rows.iter().find(|rule| rule["id"] == event["id"]).unwrap();
    assert_eq!(direct["target_id"], agent);
    assert_eq!(direct["enabled"], false);
    assert_eq!(direct["event_type"], "task.created");
    assert!(direct.get("assignment_id").is_none());
    assert!(direct.get("prompt").is_none());
    let delegated = rows
        .iter()
        .find(|rule| rule["id"] == schedule["id"])
        .unwrap();
    assert_eq!(delegated["assignment_id"], "roles");
    assert_eq!(delegated["target_kind"], "agent");
    assert_eq!(delegated["target_id"], agent);
    assert_eq!(
        delegated["event_config"]["execution_target"],
        "create_issue"
    );
    let edited = call(
        UPDATE,
        json!({"automation_id":schedule["id"],"expected_version":1,
        "rule":{"cron_expression":"0 1,13 * * *"}}),
    )
    .unwrap();
    assert_eq!(edited["version"], 2);
    let stored = runtime.get_project(&project.id).unwrap();
    let schedule = &stored.metadata["automatic_processing_rules"][1];
    assert_eq!(schedule["eventConfig"]["execution_target"], "create_issue");
    assert_eq!(schedule["targetId"], "roles");
    assert_eq!(schedule["prompt"], "Review metrics");
}

#[test]
fn external_events_require_a_subscription_and_continue_only_a_bound_task() {
    let mut args = json!({"space":{"project_store":"backend","space_id":"1"},"expected_version":1,
        "rule":{"trigger_type":"event","event_type":"change_request.checks_failed"}});
    let old = json!({"triggerType":"schedule","eventConfig":{"execution_target":"create_issue"}});
    assert!(patch::write_body(&args, Some(&old), None).is_err());
    args["rule"]["event_config"] = json!({"subscription_id":"123","target_branches":["main"]});
    let body = patch::write_body(&args, Some(&old), None).unwrap();
    assert_eq!(body["eventConfig"]["execution_target"], "continue_binding");
    assert!(body["eventConfig"].get("require_head_match").is_none());
    let switch = json!({"space":args["space"],"expected_version":2,"rule":{"event_type":"change_request.checks_completed"}});
    let existing = patch::write_body(&switch, Some(&body), None).unwrap();
    assert_eq!(existing["eventConfig"]["subscription_id"], "123");
    assert_eq!(existing["eventConfig"]["target_branches"], json!(["main"]));
    args["rule"]["event_type"] = json!("change_request.checks_completed");
    let completed = patch::write_body(&args, Some(&old), None).unwrap();
    assert_eq!(completed["eventConfig"]["require_head_match"], true);
    assert_eq!(
        completed["eventConfig"]["execution_target"],
        "continue_binding"
    );
    args["rule"]["event_config"]["require_head_match"] = json!(false);
    assert!(patch::write_body(&args, Some(&old), None).is_err());
    args["rule"]["event_type"] = json!("change_request.merge_conflict");
    args["rule"]["event_config"]["require_head_match"] = json!(true);
    let conflict = patch::write_body(&args, Some(&old), None).unwrap();
    assert_eq!(conflict["eventConfig"]["require_head_match"], true);
    let patch = json!({"expected_version":2,"rule":{"enabled":false}});
    let paused = patch::write_body(&patch, Some(&body), None).unwrap();
    assert_eq!(paused, json!({"version":2,"enabled":false}));
    args["rule"]["event_config"]["execution_target"] = json!("create_issue");
    assert!(patch::write_body(&args, Some(&old), None).is_err());
    args["space"]["project_store"] = json!("local");
    args["rule"]["event_config"]["execution_target"] = json!("continue_binding");
    assert!(patch::write_body(&args, Some(&old), None).is_err());
}

#[test]
fn readback_limits_nested_configuration_and_execution_metadata() {
    let rule = json!({"id":"1","name":"Review","prompt":"private","targetKind":"agent","targetId":"lead",
        "eventConfig":{"execution_target":"continue_binding","subscription_id":"12","webhook_url":"private"},
        "runnerSelection":{"execution_policy":{"mode":"project_pool","secret":"private"},
            "model":{"model_id":"native","api_key":"private","cloud_model":{"credential":"private"}}}});
    let rules = views::rules(vec![rule], None, None, &json!({}));
    assert_eq!(rules["items"][0]["event_config"]["subscription_id"], "12");
    assert_eq!(
        rules["items"][0]["runner_selection"]["model"]["model_id"],
        "native"
    );
    assert!(!rules.to_string().contains("private"));
    let history = views::runs(vec![
        json!({"status":"failed","error":"private","eventConfig":{"token":"private"},"event":{"payload":"private"}}),
    ]);
    assert_eq!(history["items"][0]["has_error"], true);
    assert!(!history.to_string().contains("private"));
}

#[test]
fn feedback_handoff_is_a_cloud_issue_creation_destination_without_client_grants() {
    let schema = tools()
        .into_iter()
        .find(|tool| tool["name"] == UPDATE)
        .unwrap();
    let old = json!({"eventType":"task.created","triggerType":"event","eventConfig":{
        "execution_target":"existing_issue","feedback_handoff":{"project_id":"22","automation_id":"accept"}
    }});
    let mut args = json!({
        "space":{"project_store":"backend","space_id":"11"},
        "automation_id":"source","expected_version":3,
        "rule":{"event_config":{"feedback_handoff":{"project_id":"22","automation_id":"next"}}}
    });
    batch::validate(&schema["inputSchema"], &args).unwrap();
    let update = patch::write_body(&args, Some(&old), None).unwrap();
    assert_eq!(
        update["eventConfig"]["feedback_handoff"]["automation_id"],
        "next"
    );
    let handoff = &mut args["rule"]["event_config"]["feedback_handoff"];
    handoff["grant"] = json!("spoof");
    assert!(batch::validate(&schema["inputSchema"], &args).is_err());
    args["rule"]["event_config"]["feedback_handoff"] = Value::Null;
    batch::validate(&schema["inputSchema"], &args).unwrap();
    let removed = patch::write_body(&args, Some(&old), None).unwrap();
    assert_eq!(
        removed["eventConfig"].get("feedback_handoff"),
        Some(&Value::Null)
    );
    args["rule"]["event_type"] = json!("task.status_changed");
    assert!(patch::write_body(&args, Some(&old), None).is_err());
    args["space"]["project_store"] = json!("local");
    args["rule"]["event_type"] = json!("task.created");
    assert!(patch::write_body(&args, Some(&old), None).is_err());
    args["rule"]["event_config"] = json!({"tags":["feedback-candidate"]});
    assert!(patch::write_body(&args, Some(&old), None).is_err());
    args["space"]["project_store"] = json!("backend");
    let candidate = patch::write_body(
        &args,
        Some(&json!({"triggerType":"event","eventType":"task.created"})),
        None,
    )
    .unwrap();
    assert_eq!(
        candidate["eventConfig"]["tags"],
        json!(["feedback-candidate"])
    );
    assert_eq!(
        candidate["eventConfig"]["execution_target"],
        "existing_issue"
    );
}

#[test]
fn local_human_assignment_requires_the_current_principal_and_preserves_pause() {
    let (_directory, runtime, project, _agent) = fixture();
    let args = json!({"rule":{
        "name":"Review","prompt":"Make a decision","trigger_type":"event","event_type":"task.created",
        "target_kind":"human","target_id":"7"
    }});
    for principal in [None, Some(8)] {
        assert!(local(&runtime, &project.id, CREATE, &args, principal).is_err());
    }
    let result = local(&runtime, &project.id, CREATE, &args, Some(7)).unwrap();
    let pause = json!({"automation_id":result["id"],"expected_version":1,"rule":{"enabled":false}});
    assert_eq!(
        local(&runtime, &project.id, UPDATE, &pause, None).unwrap()["enabled"],
        false
    );
}
