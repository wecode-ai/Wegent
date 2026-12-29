// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::task_runtime::{LocalTaskStore, ProjectUpdate, TaskProviderKind};

#[test]
fn project_role_edits_preserve_native_stages_routing_and_other_participants() {
    let dir = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap()).unwrap();
    let project = runtime
        .create_project(ProjectCreate {
            name: "Roles".into(),
            project_key: Some("ROLES".into()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let call = |name: &str, mut args: Value| {
        args["space"] = json!({"project_store":"local","space_id":project.id,"device_id":"work"});
        local(&runtime, &project.id, name, &args, Some(7))
    };
    let invalid_binding = json!({"agent":{"name":"Product","execution_policy":{"mode":"fixed","environment_id":"device:work"}}});
    assert!(call(CREATE_AGENT, invalid_binding).is_err());
    let leader = call(
        CREATE_AGENT,
        json!({"agent":{
            "name":"Product","execution_policy":{"mode":"fixed","environment_id":"work"}
        }}),
    )
    .unwrap();
    let worker = call(CREATE_AGENT, json!({"agent":{"name":"Engineering"}})).unwrap();
    let qa = call(CREATE_AGENT, json!({"agent":{"name":"Quality"}})).unwrap();
    let renamed = call(UPDATE_AGENT,json!({
        "agent_id":leader["id"],"expected_version":leader["version"],"agent":{"name":"Product owner"}
    })).unwrap();
    assert_eq!(renamed["execution_policy"]["environment_id"], "work");
    assert_eq!(renamed["model_policy"]["mode"], "user_select");
    let first = json!({
        "agent_id":leader["id"],"expected_version":0,"leader_responsibility":"Coordinate",
        "required_tags":["development"],
        "stages":[{"stage_id":"review","name":"Review","description":"Review changes","agent_id":worker["id"]}],
        "roles":[
        {"agent_id":worker["id"],"name":"Implement","responsibility":"Build"},
        {"agent_id":qa["id"],"name":"Verify","responsibility":"Test"}
    ]});
    let mut invalid = first.clone();
    invalid["stages"][0]["agent_id"] = leader["id"].clone();
    assert!(call(CONFIGURE_ROLES, invalid).is_err());
    let assignment = call(CONFIGURE_ROLES, first.clone()).unwrap();
    assert_eq!(assignment["leader_responsibility"], "Coordinate");
    assert_eq!(assignment["required_tags"][0], "development");
    assert_eq!(assignment["stages"][0]["agent_id"], worker["id"]);
    assert!(call(CONFIGURE_ROLES, first).is_err());
    let mut saved = runtime.get_project(&project.id).unwrap();
    let mut rows = saved.metadata["collaboration_groups"].take();
    let model = json!({"runtime":"codex","provider":"internal","model_id":"pinned"});
    let mut review = rows[0]["stages"][0].clone();
    assert_eq!(review["id"], "review");
    assert_eq!(review["assignee"]["responsibility"], "Build");
    rows[0]["members"][1]["model_override"] = model.clone();
    runtime
        .update_project(
            &project.id,
            ProjectUpdate {
                version: saved.version,
                collaboration_groups: Some(rows),
                ..Default::default()
            },
        )
        .unwrap();
    let mut patch = json!({
        "agent_id":leader["id"],"expected_version":assignment["version"],
        "roles":[{"role_id":assignment["roles"][0]["role_id"],"agent_id":worker["id"],"name":"Implement","responsibility":"Build and document"}]
    });
    let mut reset = patch.clone();
    reset["stages"] = json!([]);
    assert!(call(CONFIGURE_ROLES, reset).is_err());
    let changed = call(CONFIGURE_ROLES, patch.clone()).unwrap();
    assert_eq!(changed["version"], 2);
    assert!(call(CONFIGURE_ROLES, patch.clone()).is_err());
    let saved = runtime.get_project(&project.id).unwrap();
    let row = &saved.metadata["collaboration_groups"][0];
    review["assignee"]["responsibility"] = json!("Build and document");
    assert_eq!(row["stages"][0], review);
    assert_eq!(row["members"][1]["model_override"], model);
    assert!(row["stages"][1]["assignee"].get("model_override").is_none());
    assert_eq!(row["members"][2]["responsibility"], "Test");
    patch["expected_version"] = json!(2);
    patch["roles"][0]["agent_id"] = qa["id"].clone();
    assert!(call(CONFIGURE_ROLES, patch)
        .unwrap_err()
        .contains("model override"));
    let detail = call(LIST_AGENTS, json!({"agent_id":leader["id"]})).unwrap();
    assert_eq!(detail["items"][0]["assignments"][0], changed);

    // Independent member and stage instructions from the advanced editor
    // must survive a role rename through the public tool.
    let mut rows = saved.metadata["collaboration_groups"].clone();
    rows[0]["members"][1]["responsibility"] = json!("Maintain both editions");
    rows[0]["stages"][0]["assignee"]["responsibility"] = json!("Compare editions");
    rows[0]["stages"][1]["assignee"]["responsibility"] = json!("Document changes");
    runtime
        .update_project(
            &project.id,
            ProjectUpdate {
                version: saved.version,
                collaboration_groups: Some(rows.clone()),
                ..Default::default()
            },
        )
        .unwrap();
    let renamed = call(
        CONFIGURE_ROLES,
        json!({
            "agent_id":leader["id"], "expected_version":2,
            "roles":[{"role_id":assignment["roles"][0]["role_id"],"agent_id":worker["id"],
                "name":"Deliver","responsibility":"Build and document"}]
        }),
    )
    .unwrap();
    assert_eq!(renamed["roles"][0]["name"], "Deliver");
    let saved = runtime.get_project(&project.id).unwrap();
    let row = &saved.metadata["collaboration_groups"][0];
    rows[0]["stages"][1]["name"] = json!("Deliver");
    assert_eq!(row["members"], rows[0]["members"]);
    assert_eq!(row["stages"], rows[0]["stages"]);
}

#[test]
fn local_roles_require_an_explicit_project_binding_for_workspace_agents() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite");
    let runtime = TaskRuntime::new(LocalTaskStore::open(&path).unwrap()).unwrap();
    let store = runtime.stand_in_store();
    let project = store
        .create_project(ProjectCreate {
            name: "Scoped".into(),
            project_key: Some("SCOPED".into()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let agent = store
        .create_chat_agent(
            "default-work-items",
            serde_json::from_value(json!({
                "name":"Private","created_by_user_id":project.created_by_user_id
            }))
            .unwrap(),
        )
        .unwrap();
    let names = || {
        store
            .project_agent_names(&project.id, &[&agent.id])
            .unwrap()
    };
    let call = |name: &str, args: Value| local(&runtime, &project.id, name, &args, Some(7));
    let worker = call(CREATE_AGENT, json!({"agent":{"name":"Developer"}})).unwrap();
    // This is the numeric reference used by projects created before the
    // project editor began writing local chat-agent IDs.
    rusqlite::Connection::open(path)
        .unwrap()
        .execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.wegent_team_id',
                CASE WHEN id=?1 THEN 42 ELSE 43 END) WHERE id IN (?1,?2)",
            [agent.id.as_str(), worker["id"].as_str().unwrap()],
        )
        .unwrap();
    store
        .update_project(
            &project.id,
            ProjectUpdate {
                version: project.version,
                collaboration_groups: Some(json!([{
                    "id":"legacy","version":1,"name":"Original",
                    "leader":{"kind":"agent","id":"42"},
                    "members":[{"kind":"agent","id":"42"},{"kind":"agent","id":"43","name":"Developer"}]
                }])),
                ..Default::default()
            },
        )
        .unwrap();
    let assignments = || {
        let mut saved = runtime.get_project(&project.id).unwrap();
        Assignments::local(&runtime, &mut saved).unwrap()
    };
    assert!(names().is_empty());
    assert_eq!(assignments().leader("legacy"), None);
    let bound = store.bind_chat_agent(&project.id, &agent.id).unwrap();
    assert_eq!(names()[&agent.id], "Private");
    let resolved = assignments();
    assert_eq!(
        resolved.leader("legacy"),
        Some(("agent", agent.id.as_str()))
    );
    assert_eq!(
        resolved.resolve("agent", &agent.id, None).unwrap(),
        Some("legacy")
    );
    let detail = call(LIST_AGENTS, json!({"agent_id":agent.id})).unwrap();
    let existing = &detail["items"][0]["assignments"][0];
    assert_eq!(existing["agent_id"], agent.id);
    assert_eq!(existing["roles"][0]["agent_id"], worker["id"]);
    let mut patch = json!({
        "agent_id":agent.id,"expected_version":0,
        "roles":[{"role_id":existing["roles"][0]["role_id"],"agent_id":worker["id"],"name":"Implement","responsibility":"Build"}]
    });
    assert!(call(CONFIGURE_ROLES, patch.clone())
        .unwrap_err()
        .contains("version conflict"));
    patch["expected_version"] = json!(1);
    patch["assignment_id"] = json!("legacy");
    let saved = call(CONFIGURE_ROLES, patch.clone()).unwrap();
    assert_eq!(saved["agent_id"], agent.id);
    assert_eq!(saved["assignment_id"], "legacy");
    let stored = assignments();
    assert_eq!(stored.rows.len(), 1);
    assert_eq!(stored.rows[0]["leader"]["id"], "42");
    assert_eq!(stored.rows[0]["members"].as_array().unwrap().len(), 2);
    assert_eq!(stored.rows[0]["members"][1]["id"], "43");
    assert_eq!(stored.rows[0]["stages"][0]["assignee"]["id"], "43");
    store
        .archive_chat_agent(&project.id, &agent.id, bound.version)
        .unwrap();
    assert!(names().is_empty());
    assert_eq!(assignments().leader("legacy"), None);
    patch["expected_version"] = json!(2);
    assert!(call(CONFIGURE_ROLES, patch)
        .unwrap_err()
        .contains("binding"));
}

#[tokio::test]
async fn single_issue_delegation_requires_a_current_assignment_for_the_selected_lead() {
    let dir = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap()).unwrap();
    let project = runtime
        .create_project(ProjectCreate {
            name: "Development".into(),
            project_key: Some("DEV".into()),
            description: String::new(),
            task_provider: TaskProviderKind::Local,
            provider_config: json!({}),
        })
        .unwrap();
    let context = SpaceMcpRequestContext {
        direct_configuration: true,
        current_device_id: Some("desktop".into()),
        ..Default::default()
    };
    let configure =
        |name: &str, input: Value| local(&runtime, &project.id, name, &input, Some(7)).unwrap();
    let lead = configure(CREATE_AGENT, json!({"agent":{"name":"Product"}}));
    let worker = configure(CREATE_AGENT, json!({"agent":{"name":"Engineering"}}));
    let roles = configure(
        CONFIGURE_ROLES,
        json!({
            "agent_id":lead["id"],"expected_version":0,
            "roles":[{"agent_id":worker["id"],"name":"Implement","responsibility":"Build"}]
        }),
    );
    let issue = |name: &str| {
        runtime.create_task(
            &project.id,
            serde_json::from_value(json!({"title":name})).unwrap(),
        )
    };
    let solo = issue("Solo").await.unwrap();
    let shared = issue("Shared").await.unwrap();
    let selected = issue("Selected").await.unwrap();
    let direct = json!({"space_id":project.id,"item_id":solo.id,"assignee_type":"agent","assignee_id":lead["id"]});
    let assign =
        |args: Value| call_tool_with_context(&runtime, "assign_board_item", args, &context);
    let result = assign(direct.clone()).await;
    assert_eq!(result["isError"], false, "{result}");
    let solo = runtime.get_task(&project.id, &solo.id).await.unwrap();
    assert_eq!(solo.assignee_agent_id.as_deref(), lead["id"].as_str());
    assert!(solo.metadata["collaboration_group"].is_null());

    let mut input = direct;
    input["item_id"] = json!(shared.id);
    input["with_collaborators"] = json!(true);
    for (key, value) in [
        ("assignee_type", json!("user")),
        ("assignee_id", worker["id"].clone()),
        ("assignment_id", json!("removed")),
        ("assignment_id", json!(" ")),
        ("assignment_id", json!(null)),
        ("with_collaborators", json!("true")),
        ("device_id", json!("other")),
        ("project_store", json!("backend")),
    ] {
        let mut invalid = input.clone();
        invalid[key] = value;
        assert_eq!(assign(invalid).await["isError"], true, "{key}");
    }
    let mut unconfirmed = input.clone();
    unconfirmed["with_collaborators"] = json!(false);
    unconfirmed["assignment_id"] = roles["assignment_id"].clone();
    assert_eq!(assign(unconfirmed.clone()).await["isError"], true);
    unconfirmed["with_collaborators"] = json!(true);
    unconfirmed["assignee_id"] = worker["id"].clone();
    assert_eq!(assign(unconfirmed).await["isError"], true);
    let role = SpaceContextRole::Manager;
    let dispatched = SpaceMcpRequestContext {
        grant: Some(SpaceContextGrant {
            role: Some(role),
            categories: role_categories(role).iter().copied().collect(),
            ..Default::default()
        }),
        ..context.clone()
    };
    let denied =
        call_tool_with_context(&runtime, "assign_board_item", input.clone(), &dispatched).await;
    assert_eq!(denied["isError"], true);
    assert_eq!(
        runtime
            .get_task(&project.id, &shared.id)
            .await
            .unwrap()
            .version,
        shared.version
    );
    let result = assign(input.clone()).await;
    assert_eq!(result["isError"], false, "{result}");
    let saved = runtime.get_task(&project.id, &shared.id).await.unwrap();
    assert_eq!(
        saved.metadata["collaboration_group"]["id"],
        roles["assignment_id"]
    );
    assert_eq!(
        saved.metadata["collaboration_group"]["leader"]["id"],
        lead["id"]
    );
    assert!(saved.assignee_agent_id.is_none());

    let current = runtime.get_project(&project.id).unwrap();
    let first = &current.metadata["collaboration_groups"][0];
    let mut alternate = first.clone();
    alternate["id"] = json!("alternate");
    alternate["name"] = json!("Alternate");
    runtime
        .update_project(
            &project.id,
            ProjectUpdate {
                version: current.version,
                collaboration_groups: Some(json!([first, alternate])),
                ..Default::default()
            },
        )
        .unwrap();
    input["item_id"] = json!(selected.id);
    assert_eq!(assign(input.clone()).await["isError"], true);
    input["assignment_id"] = json!("alternate");
    let result = assign(input.clone()).await;
    assert_eq!(result["isError"], false, "{result}");
    let saved = runtime.get_task(&project.id, &selected.id).await.unwrap();
    assert_eq!(saved.metadata["collaboration_group"]["id"], "alternate");
    runtime
        .stand_in_store()
        .archive_chat_agent(
            &project.id,
            worker["id"].as_str().unwrap(),
            worker["version"].as_i64().unwrap(),
        )
        .unwrap();
    input["assignment_id"] = roles["assignment_id"].clone();
    assert_eq!(assign(input).await["isError"], true);
    assert_eq!(
        runtime
            .get_task(&project.id, &selected.id)
            .await
            .unwrap()
            .version,
        saved.version
    );
}

#[tokio::test]
async fn cloud_catalog_resolves_project_bindings_without_exporting_protected_configuration() {
    use axum::{
        http::HeaderMap,
        routing::{get, post},
        Json, Router,
    };

    let app=Router::new()
        .route("/api/v1/cloud-projects/42/chat-agents",get(|headers:HeaderMap| async move {
            assert_eq!(headers["authorization"],"Bearer unit-token");
            Json(json!([{
                "id":"a","name":"Shared","status":"active","canEdit":false,"canUse":false,
                "unavailableReason":"resource_authorization_revoked",
                "executionPolicy":{"mode":"user_select","credentials":"hidden"},
                "modelPolicy":{"mode":"fixed","model":{"runtime":"codex","model_id":"agent","api_key":"hidden"}},
                "mcpServers":{"private":"hidden"},"modelOptions":{"credential":"hidden"},"systemPrompt":"hidden"
            },{"id":"b","name":"Leader","status":"active","canUse":true,"wegentTeamId":221},
            {"id":"c","name":"Reviewer","status":"active","canUse":true,"wegentTeamId":222}]))
        }))
        .route("/api/v1/cloud-projects/42/collaboration-groups",get(|headers:HeaderMap| async move {
            assert_eq!(headers["authorization"],"Bearer unit-token");
            Json(json!({"items":[
                {"id":"1","owner_type":"workspace","leader":{"kind":"agent","id":"221"},
                    "members":[{"kind":"agent","id":"221"},{"kind":"agent","id":"222"}]},
                {"id":"2","owner_type":"project","leader":{"kind":"agent","id":"b"},
                    "members":[{"kind":"agent","id":"b"},{"kind":"agent","id":"a"}]}
            ]}))
        }))
        .route("/api/v1/loop-items/issue",get(|headers:HeaderMap|async move{
            assert_eq!(headers["authorization"],"Bearer unit-token");
            Json(json!({"id":"issue","version":5}))
        }))
        .route("/api/v1/cloud-projects/42/loop-items/issue/assign",post(|headers:HeaderMap,Json(body):Json<Value>|async move{
            assert_eq!(headers["authorization"],"Bearer unit-token");
            Json(body)
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_url = format!("http://{}/api/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let context = BackendToolContext {
        backend_url: &backend_url,
        auth_token: "unit-token",
        project_id: "42",
        grant: None,
        collaboration_dispatcher: None,
        comment_origin: None,
    };
    let assignments = Assignments::catalog(&context, &json!({"include_instructions":true}))
        .await
        .unwrap();
    let agent = &assignments.agents["a"];
    assert_eq!(agent["can_use"], false);
    assert_eq!(
        agent["unavailable_reason"],
        "resource_authorization_revoked"
    );
    assert!(!agent.to_string().contains("hidden"));
    assert_eq!(agent["model_policy"]["model"]["model_id"], "agent");
    assert!(assignments.agent_name("a").is_none());
    assert!(assignments.resolve("agent", "a", None).is_err());
    assert_eq!(assignments.leader("1"), Some(("agent", "b")));
    Assignments::require_agent(&context, "b").await.unwrap();
    assert!(Assignments::require_agent(&context, "a").await.is_err());
    assert!(assignments.resolve("agent", "b", None).is_err());
    assert!(assignments.resolve("agent", "other", Some("1")).is_err());
    assert_eq!(
        assignments.resolve("agent", "b", Some("2")).unwrap(),
        Some("2")
    );
    let dir = tempfile::tempdir().unwrap();
    let runtime =
        TaskRuntime::new(LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap()).unwrap();
    let owner = SpaceMcpRequestContext {
        backend_url: Some(backend_url),
        auth_token: Some("unit-token".into()),
        direct_configuration: true,
        ..Default::default()
    };
    let mut args = json!({"space_id":"42","item_id":"issue","assignee_type":"agent","assignee_id":"b",
        "with_collaborators":true,"assignment_id":"2","notify_assignee":false});
    let blocked = call_tool_with_context(&runtime, "assign_board_item", args.clone(), &owner).await;
    assert_eq!(blocked["isError"], true);
    assert!(blocked["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("unavailable project agent"));
    args["assignment_id"] = json!("1");
    let result = call_tool_with_context(&runtime, "assign_board_item", args, &owner).await;
    server.abort();
    assert_eq!(result["isError"], false, "{result}");
    let sent: Value = serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(
        sent,
        json!({"assignee_type":"group","assignee_id":"1","version":5,"notify_self":true,"notify_assignee":false})
    );
}
