// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::task_runtime::{LocalTaskStore, TaskProviderKind};

fn fixture() -> (
    tempfile::TempDir,
    TaskRuntime,
    SpaceMcpRequestContext,
    Value,
) {
    let directory = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap())
            .unwrap();
    let project = runtime
        .create_project(ProjectCreate {
            name: "Development".into(),
            project_key: Some("DEV".into()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let mut request = ExecutionRequest {
        device_id: Some("development-device".into()),
        ..Default::default()
    };
    request.extra.insert("user_id".into(), json!(7));
    let context = project_space_request_context(&request).unwrap();
    let space =
        json!({"space_id":project.id,"project_store":"local","device_id":"development-device"});
    (directory, runtime, context, space)
}

#[tokio::test]
async fn cloud_iteration_previews_only_the_selected_webhook_and_classified_candidates() {
    use axum::{routing::get, Json, Router};
    use std::collections::BTreeSet;
    let app=Router::new()
        .route("/api/v1/cloud-projects/42/chat-agents",get(||async{Json(json!([]))}))
        .route("/api/v1/cloud-projects/42/incoming-hooks",get(||async{Json(json!([
            {"id":"27","projectId":"42","name":"Delivery","collectionMode":"webhook","status":"active","sourceType":"github"},
            {"id":"19","projectId":"42","name":"Legacy","collectionMode":"hybrid","status":"active","sourceType":"github"}
        ]))}));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/api/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let project = Project::Backend(BackendToolContext {
        backend_url: &url,
        auth_token: "unit-token",
        project_id: "42",
        grant: None,
        collaboration_dispatcher: None,
        comment_origin: None,
    });
    let mut args = json!({"space":{"project_store":"backend","space_id":"42"},"github":{"subscription_id":"19","repository":"example/agent"}});
    assert!(
        iteration::run(&project, iteration::PREVIEW, &args, || panic!(
            "preview cannot write"
        ))
        .await
        .is_err()
    );
    args["github"]["subscription_id"] = json!("27");
    let schema = &iteration::tools()[0]["inputSchema"];
    args["posthog"] = json!({"project_id":123,"dashboard_id":456,"token":"private"});
    assert!(batch::validate(schema, &args).is_err());
    args["posthog"] = json!({"project_id":123,"dashboard_id":456});
    batch::validate(schema, &args).unwrap();
    let result = iteration::run(&project, iteration::PREVIEW, &args, || {
        panic!("preview cannot write")
    })
    .await
    .unwrap();
    let rules = result["rule_drafts"].as_array().unwrap();
    let mut events = BTreeSet::new();
    let mut cron = BTreeSet::new();
    for rule in rules {
        assert_eq!(rule["enabled"], false);
        let analytics = matches!(
            rule["cron_expression"].as_str(),
            Some("0 9,21 * * *" | "0 8 * * 1")
        );
        let prompt = rule["prompt"].as_str().unwrap();
        assert_eq!(prompt.contains("123") && prompt.contains("456"), analytics);
        match rule["event_type"].as_str() {
            None => {
                cron.insert(rule["cron_expression"].as_str().unwrap());
            }
            Some("task.created") => {
                assert_eq!(rule["event_config"]["tags"], json!(["feedback-candidate"]))
            }
            Some(event) => {
                events.insert(event);
                let config = &rule["event_config"];
                assert_eq!(config["subscription_id"], "27");
                assert_eq!(config["require_head_match"], true);
                assert_eq!(config["execution_target"], "continue_binding");
                assert_eq!(config["repositories"], json!(["example/agent"]));
            }
        }
    }
    assert_eq!(rules.len(), 7);
    assert_eq!(
        events,
        BTreeSet::from([
            "change_request.checks_completed",
            "change_request.checks_failed",
            "change_request.merge_conflict"
        ])
    );
    assert_eq!(
        cron,
        BTreeSet::from(["0 9,21 * * *", "0 8 * * *", "0 8 * * 1"])
    );
    server.abort();
}

async fn invoke(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    name: &str,
    args: Value,
) -> Value {
    let result = call_tool_with_context(runtime, name, args, context).await;
    assert_eq!(result["isError"], false, "{name}: {result}");
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn template_preflight_is_read_only_and_applying_it_preserves_the_project_and_human_gates() {
    for locale in ["zh-CN", "en"] {
        let (_dir, runtime, context, space) = fixture();
        let preview = json!({"space":space,"locale":locale});
        let planned = invoke(
            &runtime,
            &context,
            "preview_project_iteration",
            preview.clone(),
        )
        .await;
        assert_eq!(planned["status"], "preview");
        assert_eq!(planned["new_agents"].as_array().unwrap().len(), 4);
        assert!(runtime
            .list_chat_agents(space["space_id"].as_str().unwrap())
            .unwrap()
            .is_empty());

        let mut apply = preview.clone();
        apply["operation_key"] = json!("set-up-iteration");
        let created = invoke(&runtime, &context, "create_project_iteration", apply).await;
        assert_eq!(created["status"], "configured", "{created}");
        let ids = &created["agent_ids"];
        let detail = invoke(
            &runtime,
            &context,
            "list_project_agents",
            json!({
                "space":space,"agent_id":ids["product"]
            }),
        )
        .await;
        let assignment = &detail["items"][0]["assignments"][0];
        assert_eq!(assignment["assignment_id"], created["assignment_id"]);
        assert_eq!(assignment["roles"].as_array().unwrap().len(), 3);
        let stages = assignment["stages"].as_array().unwrap();
        assert_eq!(stages.len(), 7);
        let owner = |key: &str| {
            &stages
                .iter()
                .find(|stage| stage["stage_id"] == key)
                .unwrap()["agent_id"]
        };
        assert_eq!(owner("investigate"), &ids["analytics"]);
        assert_eq!(owner("verify"), &ids["testing"]);
        assert_eq!(owner("review"), &ids["engineering"]);
        assert!(owner("handoff").is_null());
        let rules = invoke(
            &runtime,
            &context,
            "list_project_automations",
            json!({"space":space}),
        )
        .await;
        assert_eq!(rules["items"], json!([]));
        for draft in created["rule_drafts"].as_array().unwrap() {
            assert_eq!(draft["enabled"], false);
            assert_eq!(draft["target_id"], ids["product"]);
            let create = tools()
                .iter()
                .find(|spec| spec["name"] == "create_project_automation")
                .unwrap();
            batch::validate(
                &create["inputSchema"],
                &json!({"space":space,"rule":draft,"operation_key":"candidate"}),
            )
            .unwrap();
        }
        let conflict = invoke(&runtime, &context, "preview_project_iteration", preview).await;
        assert_eq!(conflict["status"], "conflict");
        assert_eq!(conflict["conflicts"].as_array().unwrap().len(), 4);
    }
}

#[tokio::test]
async fn a_project_agent_can_coordinate_three_roles_without_exposing_storage_targets() {
    let (_dir, runtime, context, space) = fixture();
    let mut ids = Vec::new();
    for name in ["Product", "Development", "QA", "Analytics"] {
        let args = json!({"space":space,"operation_key":name,"agent":{"name":name,"system_prompt":"Private instructions"}});
        let created = invoke(&runtime, &context, "create_project_agent", args.clone()).await;
        assert_eq!(created["execution_policy"]["mode"], "user_select");
        assert_eq!(created["model_policy"]["mode"], "user_select");
        ids.push(created["id"].clone());
        let repeated =
            call_tool_with_context(&runtime, "create_project_agent", args, &context).await;
        assert_eq!(repeated["isError"], true);
        assert!(repeated["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("operation_already_submitted"));
    }
    let agents = invoke(
        &runtime,
        &context,
        "list_project_agents",
        json!({"space":space}),
    )
    .await;
    assert_eq!(agents["items"].as_array().unwrap().len(), 4);
    assert!(!agents.to_string().contains("Private instructions"));
    let roles=invoke(&runtime,&context,"configure_project_agent_roles",json!({
        "space":space,"operation_key":"product-roles","agent_id":ids[0],"expected_version":0,"name":"Development workflow",
        "roles":[
            {"name":"Engineering","agent_id":ids[1],"responsibility":"Implement"},
            {"name":"QA","agent_id":ids[2],"responsibility":"Verify independently"},
            {"name":"Data","agent_id":ids[3],"responsibility":"Collect evidence"}
        ]
    })).await;
    assert_eq!(roles["roles"].as_array().unwrap().len(), 3);
    let rule = invoke(
        &runtime,
        &context,
        "create_project_automation",
        json!({
            "space":space,"operation_key":"half-day","rule":{
                "name":"Half-day analysis","prompt":"Evaluate evidence","trigger_type":"schedule",
                "cron_expression":"0 8,20 * * *","timezone":"Asia/Shanghai",
                "target_kind":"agent","target_id":ids[0],"enabled":false
            }
        }),
    )
    .await;
    let saved = invoke(
        &runtime,
        &context,
        "list_project_automations",
        json!({"space":space}),
    )
    .await;
    let saved = &saved["items"][0];
    assert_eq!(saved["id"], rule["id"]);
    assert_eq!(saved["target_kind"], "agent");
    assert_eq!(saved["target_id"], ids[0]);
    assert_eq!(saved["assignment_id"], roles["assignment_id"]);
    assert_eq!(saved["enabled"], false);
    assert!(!saved.to_string().contains("collaboration_group"));
}

#[tokio::test]
async fn automatic_and_delegated_calls_cannot_discover_or_invoke_project_configuration() {
    let (_dir, runtime, owner, space) = fixture();
    let visible = |context: &SpaceMcpRequestContext| {
        visible_tools(context)
            .iter()
            .any(|tool| tool["name"] == "list_project_agents")
    };
    assert!(visible(&owner));
    let mut personal = ExecutionRequest::default();
    personal.extra.insert(
        "origin".into(),
        json!({"type":"board_task","cloudProjectId":"42","loopItemId":"f1"}),
    );
    assert!(visible(&project_space_request_context(&personal).unwrap()));
    let args = json!({"space":space});
    for (key, value) in [
        ("automation_info", json!({"id":"timer"})),
        ("standInSchedule", json!({"id":"review"})),
        ("standInDelegation", json!({"sourceTaskId":"primary"})),
        ("origin", json!({"type":"connection_work"})),
        ("origin", json!({"type":"project_automation"})),
        (
            "origin",
            json!({"type":"board_task","cloudProjectId":"42","loopItemId":"f1","run_id":"root"}),
        ),
        (
            "origin",
            json!({"type":"board_task","cloudProjectId":"42","loopItemId":"f1","executionId":5}),
        ),
        (
            "origin",
            json!({"type":"board_comment","cloudProjectId":"42","loopItemId":"f1"}),
        ),
        (
            "origin",
            json!({"type":"stand_in_identity","initiatedBy":"stand_in_identity"}),
        ),
    ] {
        let mut request = ExecutionRequest {
            device_id: Some("development-device".into()),
            ..Default::default()
        };
        request.extra.insert(key.into(), value);
        let restricted = project_space_request_context(&request).unwrap();
        assert!(!visible(&restricted), "{key}");
        assert!(owner.reuse_authority(false) != restricted.reuse_authority(false));
        let result =
            call_tool_with_context(&runtime, "list_project_agents", args.clone(), &restricted)
                .await;
        assert_eq!(result["isError"], true);
    }
    let mut other = space;
    other["device_id"] = json!("wrong-device");
    let denied = call_tool_with_context(
        &runtime,
        "list_project_agents",
        json!({"space":other}),
        &owner,
    )
    .await;
    assert!(denied["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("another device"));
    for id in ["..", "../another", "%2e%2e", "a?b", "a#b", "", "a\\b"] {
        assert!(valid_segment(id).is_err(), "{id}");
    }
}
