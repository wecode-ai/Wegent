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

async fn assert_refused(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    tool: &str,
    args: Value,
    expected: &str,
) {
    let result = call_tool_with_context(runtime, tool, args, context).await;
    assert_eq!(result["isError"], true, "{tool}: {result}");
    assert!(
        result["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains(expected),
        "{tool}: {result}"
    );
}

fn webhook_backend(writes: std::sync::Arc<std::sync::Mutex<Vec<Value>>>) -> axum::Router {
    use axum::{
        routing::{get, post},
        Json, Router,
    };
    Router::new()
        .route(
            "/api/v1/cloud-projects/42/chat-agents",
            get(|| async { Json(json!([
                {"id":"lead","name":"Lead","canUse":true,"status":"active"},
                {"id":"restricted","name":"Restricted","canUse":false,"status":"active"}
            ])) }),
        )
        .route(
            "/api/v1/cloud-projects/42/incoming-hooks",
            get(|| async { Json(json!([
                {"id":"27","projectId":"42","name":"Delivery","collectionMode":"webhook",
                 "status":"active","sourceType":"github","resource":{"path":" /example/agent.git/ "},"webhookUrl":"hidden"},
                {"id":"19","projectId":"42","name":"Legacy","collectionMode":"hybrid",
                 "status":"active","sourceType":"github","resource":{"path":"example/agent"}},
                {"id":"28","projectId":"43","name":"Other","collectionMode":"webhook",
                 "status":"active","sourceType":"github","resource":{"path":"example/agent"}}
            ])) }),
        )
        .route(
            "/api/v1/cloud-projects/42/automations",
            post(move |Json(body): Json<Value>| {
                let writes = writes.clone();
                async move {
                    let receipt = json!({"id":body["eventType"],"enabled":body["enabled"],"version":1});
                    writes.lock().unwrap().push(body);
                    Json(receipt)
                }
            }),
        )
}

async fn check_webhook_rejections(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    args: &Value,
) {
    let tool = "create_project_automation";
    let mut delegated = context.clone();
    delegated.direct_configuration = false;
    assert_refused(runtime, &delegated, tool, args.clone(), "scope_violation").await;
    for (operation, config, error) in [
        ("missing", json!({}), "subscription_id"),
        ("hybrid", json!({"subscription_id":"19"}), "same project"),
        ("foreign", json!({"subscription_id":"28"}), "same project"),
        (
            "mismatch",
            json!({"subscription_id":"27","repositories":["another/repo"]}),
            "repository",
        ),
        (
            "token",
            json!({"subscription_id":"27","token":"private"}),
            "Unknown field",
        ),
    ] {
        let mut invalid = args.clone();
        invalid["operation_key"] = json!(operation);
        invalid["rule"]["event_config"] = config;
        assert_refused(runtime, context, tool, invalid, error).await;
    }
    let mut restricted = args.clone();
    restricted["rule"]["target_id"] = json!("restricted");
    assert_refused(runtime, context, tool, restricted, "unavailable").await;
}

#[tokio::test]
async fn cloud_rules_require_an_explicit_authorized_webhook_for_exact_checks() {
    use std::sync::{Arc, Mutex};
    let writes = Arc::new(Mutex::new(Vec::new()));
    let app = webhook_backend(writes.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let context = SpaceMcpRequestContext {
        backend_url: Some(format!("http://{}/api/v1", listener.local_addr().unwrap())),
        auth_token: Some("unit-token".into()),
        direct_configuration: true,
        ..Default::default()
    };
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (_dir, runtime, _, _) = fixture();
    let space = json!({"project_store":"backend","space_id":"42"});
    let hooks = invoke(
        &runtime,
        &context,
        "list_project_automation_subscriptions",
        json!({"space":space}),
    )
    .await;
    assert_eq!(hooks["items"].as_array().unwrap().len(), 1);
    assert!(!hooks.to_string().contains("hidden"));
    let hook = &hooks["items"][0];
    assert_eq!(hook["id"], "27");
    assert_eq!(hook["repository"], "example/agent");

    let tool = "create_project_automation";
    let base = json!({"space":space,"operation_key":"check","rule":{
        "name":"Review changes","prompt":"Review the current commit","trigger_type":"event",
        "event_type":"change_request.checks_completed","target_kind":"agent","target_id":"lead",
        "event_config":{"subscription_id":hook["id"],"repositories":[hook["repository"]],
            "require_head_match":true,"execution_target":"continue_binding"},
        "enabled":false
    }});
    check_webhook_rejections(&runtime, &context, &base).await;
    assert!(writes.lock().unwrap().is_empty());

    let events = [
        "change_request.merge_conflict",
        "change_request.checks_failed",
        "change_request.checks_completed",
    ];
    for event in events {
        let mut args = base.clone();
        args["operation_key"] = json!(event);
        args["rule"]["event_type"] = json!(event);
        if event != "change_request.merge_conflict" {
            args["rule"]["event_config"]["excluded_check_apps"] =
                json!(["coderabbit", "coderabbitai"]);
        }
        let saved = invoke(&runtime, &context, tool, args).await;
        assert_eq!(saved["id"], event);
        assert_eq!(saved["enabled"], false);
    }
    server.abort();
    check_webhook_writes(&writes.lock().unwrap(), &events);
}

fn check_webhook_writes(sent: &[Value], events: &[&str]) {
    assert_eq!(sent.len(), events.len());
    for (rule, event) in sent.iter().zip(events.iter().copied()) {
        assert_eq!(rule["eventType"], event);
        assert_eq!(rule["targetKind"], "agent");
        assert_eq!(rule["targetId"], "lead");
        assert_eq!(rule["enabled"], false);
        let config = &rule["eventConfig"];
        assert_eq!(config["subscription_id"], "27");
        assert_eq!(config["require_head_match"], true);
        assert_eq!(config["execution_target"], "continue_binding");
        assert_eq!(config["repositories"], json!(["example/agent"]));
        if event == "change_request.merge_conflict" {
            assert!(config.get("excluded_check_apps").is_none());
        } else {
            assert_eq!(
                config["excluded_check_apps"],
                json!(["coderabbit", "coderabbitai"])
            );
        }
    }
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
async fn template_rejects_an_archived_source_before_creating_missing_agents() {
    let (_dir, runtime, context, space) = fixture();
    let store = runtime.stand_in_store();
    let project = runtime
        .get_project(space["space_id"].as_str().unwrap())
        .unwrap();
    let owner = wegent_local_task_store::store::DEFAULT_WORK_ITEM_PROJECT_ID;
    let source = store
        .create_chat_agent(
            owner,
            serde_json::from_value(json!({
                "name":"Shared analyst","created_by_user_id":project.created_by_user_id
            }))
            .unwrap(),
        )
        .unwrap();
    store.bind_chat_agent(&project.id, &source.id).unwrap();
    store
        .archive_chat_agent(owner, &source.id, source.version)
        .unwrap();
    let refused = call_tool_with_context(
        &runtime,
        "apply_project_template",
        json!({
            "space":space,"template_id":"system/research-analysis","operation_key":"archived",
            "agent_ids":{"main-role-2":source.id}
        }),
        &context,
    )
    .await;
    assert_eq!(refused["isError"], true, "{refused}");
    assert!(refused["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("unavailable"));
    assert!(runtime
        .list_chat_agents(&project.id)
        .unwrap()
        .iter()
        .all(|agent| agent.id == source.id));
}

#[tokio::test]
async fn generic_template_reuses_explicit_agents_and_preflights_assignment_collisions() {
    let (_dir, runtime, context, space) = fixture();
    let scope = json!({"space":space,"locale":"en"});
    let templates = invoke(&runtime, &context, "list_project_templates", scope).await;
    let research = templates["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["template_id"] == "system/research-analysis")
        .unwrap();
    assert_eq!(research["agent_keys"].as_array().unwrap().len(), 3);
    let mut args = json!({"space":space,"locale":"en","template_id":research["template_id"]});
    let preview = invoke(&runtime, &context, "preview_project_template", args.clone()).await;
    assert_eq!(preview["status"], "preview");
    assert_eq!(preview["stages"].as_array().unwrap().len(), 4);
    assert_eq!(preview["rule_drafts"].as_array().unwrap().len(), 1);
    assert_eq!(preview["rule_drafts"][0]["event_type"], "task.created");
    let saved = invoke(
        &runtime,
        &context,
        "create_project_agent",
        json!({
            "space":space,"operation_key":"reused","agent":{"name":"Existing analyst"}
        }),
    )
    .await;
    args["agent_ids"] = json!({"main-role-1":saved["id"],"main-role-2":saved["id"]});
    let shared = invoke(&runtime, &context, "preview_project_template", args.clone()).await;
    assert_eq!(shared["new_agents"].as_array().unwrap().len(), 1);
    assert!(shared["stages"][0]["ownerRole"].is_null());
    let stage_role = &shared["stages"][1]["ownerRole"];
    let role = shared["roles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|role| &role["key"] == stage_role)
        .unwrap();
    assert_eq!(
        shared["agent_ids"][role["agentKey"].as_str().unwrap()],
        saved["id"]
    );
    assert_refused(
        &runtime,
        &context,
        "preview_project_template",
        json!({
            "space":space,"template_id":research["template_id"],
            "agent_ids":{"main-role-0":saved["id"],"main-role-1":saved["id"]}
        }),
        "leader cannot execute a delegated role",
    )
    .await;
    assert_refused(
        &runtime,
        &context,
        "preview_project_template",
        json!({
            "space":space,"template_id":research["template_id"],
            "parameters":{"webhook":{"subscription_id":"unrequested"}}
        }),
        "Unknown field: parameters",
    )
    .await;
    args["agent_ids"] = json!({"main-role-2":saved["id"]});
    args["operation_key"] = json!("research-apply");
    let setup = invoke(&runtime, &context, "apply_project_template", args.clone()).await;
    assert_eq!(setup["status"], "configured", "{setup}");
    assert_eq!(setup["agent_ids"]["main-role-2"], saved["id"]);
    let task_rule = &setup["rule_drafts"][0];
    assert_eq!(task_rule["enabled"], false);
    assert_eq!(task_rule["target_id"], setup["agent_ids"]["main-role-0"]);
    assert_eq!(task_rule["assignment_id"], setup["assignment_id"]);
    let count = || {
        runtime
            .list_chat_agents(space["space_id"].as_str().unwrap())
            .unwrap()
            .len()
    };
    assert_eq!(count(), 3);
    let mut alternate = args.clone();
    alternate["name_prefix"] = json!("Another setup");
    assert_refused(
        &runtime,
        &context,
        "apply_project_template",
        alternate,
        "operation_already_submitted",
    )
    .await;
    let other = invoke(
        &runtime,
        &context,
        "create_project_agent",
        json!({
            "space":space,"operation_key":"another-lead","agent":{"name":"Another lead"}
        }),
    )
    .await;
    args["agent_ids"] =
        json!({"main-role-0":other["id"],"main-role-1":setup["agent_ids"]["main-role-1"]});
    args["operation_key"] = json!("research-other-lead");
    let conflict = invoke(&runtime, &context, "apply_project_template", args).await;
    assert_eq!(conflict["status"], "conflict");
    assert_eq!(conflict["new_agents"].as_array().unwrap().len(), 1);
    assert_eq!(conflict["conflicts"][0]["reason"], "assignment_name_in_use");
    assert_eq!(count(), 4);
}

#[tokio::test]
async fn built_in_templates_only_apply_roles_and_leave_task_assignment_disabled() {
    for locale in ["zh-CN", "en"] {
        for (template, agent_count) in [
            ("system/product-lifecycle", 6),
            ("system/research-analysis", 3),
            ("system/content-creation", 3),
            ("system/review-handoff", 3),
            ("system/feedback-decision", 3),
        ] {
            check_template(locale, template, agent_count).await;
        }
    }
}

async fn check_template(locale: &str, template: &str, agent_count: usize) {
    let (_dir, runtime, context, space) = fixture();
    let preview = json!({"space":space,"locale":locale,"template_id":template});
    let planned = invoke(
        &runtime,
        &context,
        "preview_project_template",
        preview.clone(),
    )
    .await;
    assert_eq!(planned["status"], "preview");
    assert_eq!(planned["new_agents"].as_array().unwrap().len(), agent_count);
    assert!(runtime
        .list_chat_agents(space["space_id"].as_str().unwrap())
        .unwrap()
        .is_empty());

    let mut apply = preview.clone();
    apply["operation_key"] = json!("configure-roles");
    let created = invoke(&runtime, &context, "apply_project_template", apply).await;
    assert_eq!(created["status"], "configured", "{created}");
    let ids = &created["agent_ids"];
    let leader = &ids[created["leader_key"].as_str().unwrap()];
    let detail = invoke(
        &runtime,
        &context,
        "list_project_agents",
        json!({"space":space,"agent_id":leader}),
    )
    .await;
    let assignment = &detail["items"][0]["assignments"][0];
    assert_eq!(assignment["assignment_id"], created["assignment_id"]);
    assert_eq!(
        assignment["roles"].as_array().unwrap().len(),
        agent_count - 1
    );
    let roles = planned["roles"]
        .as_array()
        .unwrap()
        .iter()
        .map(|role| {
            (
                role["key"].as_str().unwrap(),
                &ids[role["agentKey"].as_str().unwrap()],
            )
        })
        .collect::<BTreeMap<_, _>>();
    let stages = assignment["stages"].as_array().unwrap();
    let expected = planned["stages"].as_array().unwrap();
    assert_eq!(stages.len(), expected.len());
    for (stage, plan) in stages.iter().zip(expected) {
        assert_eq!(stage["stage_id"], plan["key"]);
        match plan["ownerRole"].as_str() {
            Some(role) => assert_eq!(&stage["agent_id"], roles[role]),
            None => assert!(stage["agent_id"].is_null()),
        }
    }
    let rules = invoke(
        &runtime,
        &context,
        "list_project_automations",
        json!({"space":space}),
    )
    .await;
    assert_eq!(rules["items"], json!([]));
    assert_eq!(created["rule_drafts"].as_array().unwrap().len(), 1);
    let draft = &created["rule_drafts"][0];
    assert_eq!(draft["event_type"], "task.created");
    assert_eq!(draft["enabled"], false);
    assert_eq!(&draft["target_id"], leader);
    assert_eq!(draft["assignment_id"], created["assignment_id"]);
    let staged = invoke(
        &runtime,
        &context,
        "create_project_automation",
        json!({"space":space,"rule":draft,"operation_key":"candidate"}),
    )
    .await;
    assert_eq!(staged["enabled"], false);
    let conflict = invoke(&runtime, &context, "preview_project_template", preview).await;
    assert_eq!(conflict["status"], "conflict");
    let conflicts = conflict["conflicts"].as_array().unwrap();
    assert_eq!(
        conflicts
            .iter()
            .filter(|item| item.get("existing_agent_ids").is_some())
            .count(),
        agent_count
    );
    assert!(conflicts
        .iter()
        .any(|item| item["reason"] == "assignment_name_in_use"));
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
        assert_refused(
            &runtime,
            &context,
            "create_project_agent",
            args,
            "operation_already_submitted",
        )
        .await;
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
    let setup = json!({
        "space":space,"operation_key":"product-roles","agent_id":ids[0],"expected_version":0,
        "name":"Development workflow","leader_responsibility":"Coordinate the work",
        "roles":[
            {"name":"Engineering","agent_id":ids[1],"responsibility":"Implement"},
            {"name":"QA","agent_id":ids[2],"responsibility":"Verify independently"},
            {"name":"Data","agent_id":ids[3],"responsibility":"Collect evidence"}
        ],
        "stages":[
            {"stage_id":"investigate","name":"Research","description":"Check evidence","agent_id":ids[3]},
            {"stage_id":"scope","name":"Scope","description":"Confirm scope with the owner","agent_id":null},
            {"stage_id":"build","name":"Develop","description":"Prepare changes","agent_id":ids[1]},
            {"stage_id":"verify","name":"Verify","description":"Test independently","agent_id":ids[2]},
            {"stage_id":"review","name":"Review","description":"Resolve findings","agent_id":ids[1]},
            {"stage_id":"measure","name":"Measure","description":"Check results","agent_id":ids[3]},
            {"stage_id":"handoff","name":"Handoff","description":"Wait for owner approval","agent_id":null}
        ]
    });
    let mut missing_role = setup.clone();
    missing_role["operation_key"] = json!("missing-role");
    missing_role["roles"].as_array_mut().unwrap().truncate(2);
    assert_refused(
        &runtime,
        &context,
        "configure_project_agent_roles",
        missing_role,
        "non-leader agent with a role",
    )
    .await;
    let roles = invoke(
        &runtime,
        &context,
        "configure_project_agent_roles",
        setup.clone(),
    )
    .await;
    assert_eq!(roles["roles"].as_array().unwrap().len(), 3);
    let detail = invoke(
        &runtime,
        &context,
        "list_project_agents",
        json!({"space":space,"agent_id":ids[0]}),
    )
    .await;
    let assignment = &detail["items"][0]["assignments"][0];
    assert_eq!(assignment["assignment_id"], roles["assignment_id"]);
    assert_eq!(
        assignment["leader_responsibility"],
        setup["leader_responsibility"]
    );
    let members = assignment["roles"].as_array().unwrap();
    assert_eq!(members.len(), 3);
    for (member, role) in members.iter().zip(setup["roles"].as_array().unwrap()) {
        for key in ["name", "agent_id", "responsibility"] {
            assert_eq!(member[key], role[key]);
        }
    }
    let stages = assignment["stages"].as_array().unwrap();
    assert_eq!(stages.len(), 7);
    for (stage, expected) in stages.iter().zip(setup["stages"].as_array().unwrap()) {
        assert_eq!(stage["stage_id"], expected["stage_id"]);
        assert_eq!(stage.get("agent_id"), expected.get("agent_id"));
        if expected["agent_id"].is_null() {
            assert!(stage["assignee_type"].is_null());
        } else {
            assert_eq!(stage["assignee_type"], "agent");
        }
    }
    check_disabled_rules(&runtime, &context, &space, assignment).await;
}

async fn check_disabled_rules(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    space: &Value,
    assignment: &Value,
) {
    let list = json!({"space":space,"include_instructions":true});
    let before = invoke(runtime, context, "list_project_automations", list.clone()).await;
    assert_eq!(before["items"], json!([]));
    let mut drafts = vec![json!({
        "name":"Candidate","prompt":"Review classified feedback","trigger_type":"event",
        "event_type":"task.created","event_config":{"tags":["feedback-candidate"],"execution_target":"existing_issue"}
    })];
    for (name, cron, prompt) in [
        (
            "Half-day analysis",
            "0 9,21 * * *",
            "Review project 123, dashboard 456",
        ),
        ("Daily report", "0 8 * * *", "Summarize recent feedback"),
        (
            "Weekly analysis",
            "0 8 * * 1",
            "Summarize project 123, dashboard 456",
        ),
    ] {
        drafts.push(json!({
            "name":name,"prompt":prompt,"trigger_type":"schedule",
            "cron_expression":cron,"timezone":"Asia/Shanghai",
            "event_config":{"execution_target":"create_issue"}
        }));
    }
    let mut created = BTreeMap::new();
    for mut rule in drafts {
        rule["target_kind"] = json!("agent");
        rule["target_id"] = assignment["agent_id"].clone();
        rule["assignment_id"] = assignment["assignment_id"].clone();
        rule["enabled"] = json!(false);
        let saved = invoke(
            runtime,
            context,
            "create_project_automation",
            json!({
                "space":space,"operation_key":rule["name"],"rule":rule
            }),
        )
        .await;
        assert_eq!(saved["enabled"], false);
        created.insert(saved["id"].as_str().unwrap().to_owned(), rule);
    }
    let saved = invoke(runtime, context, "list_project_automations", list).await;
    let rows = saved["items"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    assert!(!saved.to_string().contains("collaboration_group"));
    for row in rows {
        let draft = created.remove(row["id"].as_str().unwrap()).unwrap();
        for (key, value) in draft.as_object().unwrap() {
            assert_eq!(&row[key], value, "{key}");
        }
    }
    assert!(created.is_empty());
}

#[tokio::test]
async fn generic_project_edits_cannot_change_configuration_or_accept_aliases() {
    let (_dir, runtime, owner, space) = fixture();
    let id = space["space_id"].as_str().unwrap();
    let project = runtime.get_project(id).unwrap();
    let version = project.version;
    let grant = SpaceContextGrant {
        space_id: Some(id.to_owned()),
        item_id: Some("DEV-1".into()),
        ..Default::default()
    };
    let limited = SpaceMcpRequestContext::new(Some(grant), None, None);
    assert!(!allowed(&limited));
    for patch in [
        json!({"project":{"version":version,"name":"Forbidden","automatic_processing_rules":[]}}),
        json!({"version":version,"collaboration_groups":[]}),
        json!({"project":{"version":version,"automaticProcessingRules":[]}}),
        json!({"project":{"version":version},"leader_agent_id":null}),
        json!({"project":{"version":version,"membership_mode":"restricted"}}),
    ] {
        let denied = call_tool_with_context(&runtime, "update_space", patch, &limited).await;
        assert_eq!(denied["isError"], true, "{denied}");
    }
    let unchanged = runtime.get_project(id).unwrap();
    assert_eq!(unchanged.version, version);
    assert_eq!(unchanged.metadata, project.metadata);
    let edited = invoke(
        &runtime,
        &limited,
        "update_space",
        json!({"project":{"version":version,"description":"Published","tags":["alpha"]}}),
    )
    .await;
    assert_eq!(edited["description"], "Published");
    assert_eq!(edited["metadata"]["tags"], json!(["alpha"]));
    let denied = call_tool_with_context(
        &runtime,
        "update_space",
        json!({"space_id":id,"project":{"version":edited["version"],"execution_environment":{}}}),
        &owner,
    )
    .await;
    assert_eq!(denied["isError"], true);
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
