// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[tokio::test]
async fn backend_edits_fetch_only_the_requested_configuration_and_reject_stale_versions() {
    use axum::{
        http::Uri,
        routing::{get, patch},
        Json, Router,
    };

    let app = Router::new()
        .route(
            "/api/v1/cloud-projects/42/automations",
            get(|uri: Uri| async move {
                assert_eq!(
                    uri.query(),
                    Some("automation_id=r%2B1&include_history=false")
                );
                Json(json!([{"id":"r+1","version":3,"triggerType":"schedule",
                "eventConfig":{"execution_target":"create_issue"}}]))
            }),
        )
        .route(
            "/api/v1/cloud-projects/42/automations/r+1",
            patch(|Json(body): Json<Value>| async move {
                assert_eq!(body, json!({"version":3,"cronExpression":"0 9 * * *"}));
                Json(json!({"id":"r+1","version":4}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/api/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let context = BackendToolContext {
        backend_url: &url,
        auth_token: "unit-token",
        project_id: "42",
        grant: None,
        collaboration_dispatcher: None,
        comment_origin: None,
    };
    let mut args = json!({"space":{"project_store":"backend","space_id":"42"},
        "automation_id":"r+1","expected_version":2,"rule":{"cron_expression":"0 9 * * *"}});
    let stale = backend(&context, UPDATE, &args).await.unwrap_err();
    assert!(stale.contains("version_conflict"));
    args["expected_version"] = json!(3);
    let updated = backend(&context, UPDATE, &args).await.unwrap();
    assert_eq!(updated, json!({"id":"r+1","version":4}));
    server.abort();
}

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
fn direct_and_collaborative_rules_keep_their_selected_target() {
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

    let solo = call(
        CREATE,
        json!({"rule":{
            "name":"Solo","prompt":"Triage","trigger_type":"event","event_type":"task.created",
            "target_kind":"agent","target_id":agent,"enabled":false
        }}),
    )
    .unwrap();
    let schedule = call(
        CREATE,
        json!({"rule":{
            "name":"Metrics","prompt":"Review metrics","trigger_type":"schedule",
            "cron_expression":"0 0,12 * * *","target_kind":"agent","target_id":agent,
            "assignment_id":"roles"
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
    let solo = rows.iter().find(|rule| rule["id"] == solo["id"]).unwrap();
    assert_eq!(solo["target_id"], agent);
    assert!(solo.get("assignment_id").is_none());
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
    let saved = &stored.metadata["automatic_processing_rules"][2];
    assert_eq!(saved["eventConfig"]["execution_target"], "create_issue");
    assert_eq!(saved["targetId"], "roles");
    assert_eq!(saved["prompt"], "Review metrics");
    call(
        UPDATE,
        json!({"automation_id":schedule["id"],"expected_version":2,
        "rule":{"target_kind":"agent","target_id":agent}}),
    )
    .unwrap();
    let stored = runtime.get_project(&project.id).unwrap();
    let saved = &stored.metadata["automatic_processing_rules"][2];
    assert_eq!(saved["targetKind"], "agent");
    assert_eq!(saved["targetId"], agent);
}

#[test]
fn ordinary_pr_rules_default_to_creation_and_exact_checks_require_a_binding() {
    let mut args = json!({"space":{"project_store":"backend","space_id":"1"},"expected_version":1,
        "rule":{"trigger_type":"event","event_type":"change_request.checks_failed"}});
    let old = json!({"triggerType":"schedule","eventConfig":{"execution_target":"create_issue"}});
    assert!(patch::write_body(&args, Some(&old), None).is_err());
    args["rule"]["event_config"] = json!({"subscription_id":"123","target_branches":["main"]});
    let body = patch::write_body(&args, Some(&old), None).unwrap();
    assert_eq!(body["eventConfig"]["execution_target"], "create_issue");
    assert!(body["eventConfig"].get("require_head_match").is_none());
    let switch = json!({"space":args["space"],"expected_version":2,"rule":{"event_type":"change_request.checks_completed"}});
    let existing = patch::write_body(&switch, Some(&body), None).unwrap();
    assert_eq!(existing["eventConfig"]["subscription_id"], "123");
    assert_eq!(
        existing["eventConfig"]["execution_target"],
        "continue_binding"
    );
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
fn editing_pr_filters_and_switching_events_preserves_scope_and_execution_target() {
    let space = json!({"project_store":"backend","space_id":"1"});
    let mut old = json!({"triggerType":"event","eventType":"change_request.comment_created",
        "eventConfig":{"executionTarget":"create_issue","subscriptionId":"hook","sources":["github"],
            "targetBranches":["stable"],"repositories":["acme/repo"]}});
    let edit = json!({"space":space,"expected_version":2,"rule":{"event_config":{"target_branches":["release"]}}});
    let mut expected = json!({"execution_target":"create_issue","subscription_id":"hook","sources":["github"],
        "target_branches":["release"],"repositories":["acme/repo"]});
    for target in ["create_issue", "continue_binding"] {
        old["eventConfig"]["executionTarget"] = json!(target);
        expected["execution_target"] = json!(target);
        let patch = patch::write_body(&edit, Some(&old), None).unwrap();
        assert_eq!(patch, json!({"version":2,"eventConfig":expected}));
        let switch = json!({"space":space,"expected_version":2,"rule":{"event_type":"change_request.checks_failed"}});
        let switched = patch::write_body(&switch, Some(&old), None).unwrap();
        let mut original_scope = expected.clone();
        original_scope["target_branches"] = json!(["stable"]);
        assert_eq!(switched["eventConfig"], original_scope);
        let listed = views::rules(vec![old.clone()], None, None, &json!({}));
        assert_eq!(listed["items"][0]["event_config"], original_scope);
        for enabled in [true, false] {
            let toggle = json!({"space":space,"expected_version":2,"rule":{"enabled":enabled}});
            assert_eq!(
                patch::write_body(&toggle, Some(&old), None).unwrap(),
                json!({"version":2,"enabled":enabled})
            );
        }
    }
}

#[test]
fn issue_filters_cannot_silently_disable_or_broaden_pr_rules() {
    let old = json!({"triggerType":"event","eventType":"change_request.checks_completed",
        "eventConfig":{"subscription_id":"hook","repositories":["org/repo"]}});
    for field in ["tags", "priorities"] {
        let filter = json!({field:["high"]});
        assert!(event::merge("task.created", &filter, &Value::Null, true).is_ok());
        assert!(event::merge("change_request.checks_completed", &filter, &old, true).is_err());
        let mut legacy = old.clone();
        legacy["eventConfig"][field] = json!(["high"]);
        assert!(event::merge("change_request.checks_failed", &json!({}), &legacy, true).is_err());
        let cleared = event::merge(
            "change_request.checks_failed",
            &json!({field:[]}),
            &legacy,
            true,
        )
        .unwrap();
        assert_eq!(cleared[field], json!([]));
        assert_eq!(cleared["repositories"], json!(["org/repo"]));
    }
}

#[test]
fn check_app_exclusions_follow_checks_and_can_be_cleared_without_losing_other_filters() {
    let schema = tools()
        .into_iter()
        .find(|tool| tool["name"] == UPDATE)
        .unwrap();
    let mut args = json!({"space":{"project_store":"backend","space_id":"1"},"automation_id":"r","expected_version":2,
        "rule":{"event_config":{"excluded_check_apps":["review-app"],"sources":["github"],
            "target_branches":["release"]}}});
    let current = json!({"triggerType":"event","eventType":"change_request.checks_failed",
        "eventConfig":{"subscription_id":"h","execution_target":"continue_binding","repositories":["org/tool"],
            "require_head_match":true}});
    batch::validate(&schema["inputSchema"], &args).unwrap();
    let patch = patch::write_body(&args, Some(&current), None).unwrap();
    let mut saved = current.clone();
    saved["eventConfig"] = patch["eventConfig"].clone();
    let listed = views::rules(vec![saved.clone()], None, None, &json!({}));
    assert_eq!(listed["items"][0]["event_config"], saved["eventConfig"]);
    args["rule"] = json!({"event_type":"change_request.checks_completed"});
    let switched = patch::write_body(&args, Some(&saved), None).unwrap();
    assert_eq!(
        switched["eventConfig"]["excluded_check_apps"],
        json!(["review-app"])
    );
    args["rule"] = json!({"event_type":"change_request.merge_conflict"});
    let conflict = patch::write_body(&args, Some(&saved), None).unwrap();
    assert!(conflict["eventConfig"].get("excluded_check_apps").is_none());
    assert_eq!(conflict["eventConfig"]["require_head_match"], true);
    args["rule"]["event_config"] = json!({"excluded_check_apps":["review-app"]});
    assert!(patch::write_body(&args, Some(&saved), None).is_err());
    args["rule"] = json!({"event_config":{"require_head_match":false,"execution_target":"create_issue",
        "excluded_check_apps":[]}});
    batch::validate(&schema["inputSchema"], &args).unwrap();
    let reset = patch::write_body(&args, Some(&saved), None).unwrap();
    assert_eq!(reset["eventConfig"]["excluded_check_apps"], json!([]));
    assert_eq!(reset["eventConfig"]["execution_target"], "create_issue");
    assert_eq!(reset["eventConfig"]["target_branches"], json!(["release"]));
    args["rule"]["event_config"]["excluded_check_apps"] = json!([" "]);
    assert!(patch::write_body(&args, Some(&saved), None).is_err());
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
        json!({"status":"failed","error":"private","eventConfig":{"token":"private"},"event":{"payload":"private"},"startLatencyMs":107}),
    ]);
    assert_eq!(history["items"][0]["has_error"], true);
    assert_eq!(history["items"][0]["start_latency_ms"], 107);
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
        "rule":{"event_config":{"feedback_handoff":{"project_id":"22","automation_id":"next","profile":"general","locale":"en"}}}
    });
    batch::validate(&schema["inputSchema"], &args).unwrap();
    let update = patch::write_body(&args, Some(&old), None).unwrap();
    assert_eq!(
        update["eventConfig"]["feedback_handoff"]["automation_id"],
        "next"
    );
    let listed = views::rules(vec![update], None, None, &json!({}));
    assert_eq!(
        listed["items"][0]["event_config"]["feedback_handoff"],
        args["rule"]["event_config"]["feedback_handoff"]
    );
    for field in ["profile", "locale"] {
        let mut invalid = args.clone();
        invalid["rule"]["event_config"]["feedback_handoff"][field] = json!("unknown");
        assert!(batch::validate(&schema["inputSchema"], &invalid).is_err());
    }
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
    args["rule"]["event_config"] = json!({
        "tags":["feedback-candidate"],
        "feedback_handoff":old["eventConfig"]["feedback_handoff"]
    });
    assert!(patch::write_body(&args, Some(&old), None).is_err());
    args["rule"]["event_config"] = json!({"tags":["feedback-candidate"]});
    for store in ["local", "backend"] {
        args["space"]["project_store"] = json!(store);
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
}

#[test]
fn clearing_statuses_keeps_the_transition_and_other_issue_filters() {
    let schema = tools()
        .into_iter()
        .find(|tool| tool["name"] == UPDATE)
        .unwrap();
    let current = json!({"triggerType":"event","eventType":"task.status_changed",
        "eventConfig":{"statuses":["inbox"],"transition":"any","tags":["来館者"],"sources":["wework"]}});
    let mut args = json!({"space":{"project_store":"backend","space_id":"1"},"automation_id":"r",
        "expected_version":2,"rule":{"event_config":{"transition":"entered_processing"}}});
    let patch = patch::write_body(&args, Some(&current), None).unwrap();
    assert_eq!(patch["eventConfig"]["statuses"], json!(["inbox"]));
    args["rule"]["event_config"]["statuses"] = json!([]);
    batch::validate(&schema["inputSchema"], &args).unwrap();
    let cleared = patch::write_body(&args, Some(&current), None).unwrap();
    assert_eq!(
        cleared["eventConfig"],
        json!({"execution_target":"existing_issue",
        "transition":"entered_processing","tags":["来館者"],"sources":["wework"]})
    );
}

#[test]
fn local_human_assignment_requires_the_current_principal_and_preserves_pause() {
    let (_directory, runtime, project, _agent) = fixture();
    let args = json!({"rule":{
        "name":"Review","prompt":"Make a decision","trigger_type":"event","event_type":"task.created",
        "event_config":{"tags":["review","proof"],"priorities":["high"],"sources":["custom","local","wework"]},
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
    for (version, event) in [(2, "task.tag_added"), (3, "task.status_changed")] {
        let change = json!({"automation_id":result["id"],"expected_version":version,"rule":{"event_type":event}});
        local(&runtime, &project.id, UPDATE, &change, None).unwrap();
        let rules = local(&runtime, &project.id, LIST, &json!({}), None).unwrap();
        let rule = &rules["items"][0];
        assert_eq!(rule["event_type"], event);
        assert_eq!(rule["enabled"], false);
        assert_eq!(rule["event_config"]["sources"], json!(["custom", "wework"]));
        for key in ["tags", "priorities"] {
            assert_eq!(rule["event_config"][key], args["rule"]["event_config"][key]);
        }
    }
}
