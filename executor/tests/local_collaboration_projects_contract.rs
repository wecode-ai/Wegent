use serde_json::{json, Value};
use wegent_executor::local::app_ipc::AppIpcServer;

#[tokio::test]
async fn listing_preserves_existing_projects_without_importing_local_directories() {
    let home = tempfile::tempdir().unwrap();
    let codex_home = tempfile::tempdir().unwrap();
    std::env::set_var("WEGENT_EXECUTOR_HOME", home.path());
    std::env::set_var("CODEX_HOME", codex_home.path());
    let server = AppIpcServer::new();
    let existing = server
        .dispatch("projects.create", json!({"name":"Existing"}))
        .await
        .unwrap();
    std::fs::write(codex_home.path().join(".codex-global-state.json"), json!({
        "local-projects": {
            "product": {"name":"Product"},
            "other": {"name":"Product"},
            "bound": {"name":"Bound", "defaultProjectSpace": {
                "projectStore":"local", "projectId":existing["id"]
            }}
        },
        "project-writable-roots": {
            "product":[{"path":"/work/product"}, {"path":"/work/shared"}],
            "other":[{"path":"/work/other"}],
            "bound":[{"path":"/work/bound"}]
        },
        "remote-projects": [{"id":"remote", "label":"Remote", "hostId":"server-1", "remotePath":"/remote"}]
    }).to_string()).unwrap();
    let initial = server.dispatch("projects.list", json!({})).await.unwrap();
    assert_eq!(initial.as_array().unwrap().len(), 2);
    assert!(initial
        .as_array()
        .unwrap()
        .iter()
        .all(|project| project["metadata"]["code_project_key"].is_null()));
    for (key, roots) in [
        ("product", vec!["/work/product", "/work/shared"]),
        ("other", vec!["/work/other"]),
    ] {
        seed_existing_project(&server, key, &roots).await;
    }
    let projects = server.dispatch("projects.list", json!({})).await.unwrap();
    let imported: Vec<&Value> = projects
        .as_array()
        .unwrap()
        .iter()
        .filter(|project| project["metadata"]["code_project_key"].is_string())
        .collect();
    assert_eq!(imported.len(), 2);
    assert_ne!(imported[0]["id"], imported[1]["id"]);
    let product = imported
        .iter()
        .find(|project| project["metadata"]["code_project_key"] == "product")
        .unwrap();
    assert_eq!(
        product["metadata"]["workspace_roots"],
        json!(["/work/product", "/work/shared"])
    );
    assert!(!projects
        .as_array()
        .unwrap()
        .iter()
        .any(|project| project["name"] == "Remote"));
    assert_eq!(projects.as_array().unwrap().len(), 4);
    let repeated = server.dispatch("projects.list", json!({})).await.unwrap();
    assert_eq!(projects, repeated);
    let first = imported[0];
    let issue = server.dispatch("todos.create", json!({
        "project_id":first["id"], "todo":{"title":"Real issue", "description":"Preserve this"}
    })).await.unwrap();
    assert!(issue["id"].is_string());
    let assigned = server
        .dispatch(
            "todos.update",
            json!({
                "project_id":first["id"], "task_id":issue["id"],
                "todo":{"version":issue["version"], "assignee_user_id":7}
            }),
        )
        .await
        .unwrap();
    assert_eq!(assigned["assignee_user_id"], 7);
    let persisted = server
        .dispatch(
            "todos.get",
            json!({
                "project_id":first["id"], "task_id":issue["id"]
            }),
        )
        .await
        .unwrap();
    assert_eq!(persisted["assignee_user_id"], 7);
    let cleared = server
        .dispatch(
            "todos.update",
            json!({
                "project_id":first["id"], "task_id":issue["id"],
                "todo":{"version":persisted["version"], "assignee_user_id":null}
            }),
        )
        .await
        .unwrap();
    assert!(cleared["assignee_user_id"].is_null());
    let catalog = server.dispatch("projects.list", json!({})).await.unwrap();
    let project_version = catalog
        .as_array()
        .unwrap()
        .iter()
        .find(|project| project["id"] == first["id"])
        .unwrap()["version"]
        .clone();
    server
        .dispatch(
            "projects.update",
            json!({"project_id": first["id"], "project": {
                "version": project_version, "collaboration_groups": [{
                    "id":"squad-1",
                    "name":"Delivery team",
                    "leader":{"kind":"human", "id":"7"},
                    "members":[{"kind":"human", "id":"7"}]
                }]
            }}),
        )
        .await
        .unwrap();
    let grouped = server
        .dispatch(
            "todos.update",
            json!({"project_id":first["id"], "task_id":issue["id"], "todo":{
                "version":cleared["version"], "assignee_group_id":"squad-1"
            }}),
        )
        .await
        .unwrap();
    assert_eq!(grouped["metadata"]["collaboration_group"]["id"], "squad-1");
    assert!(grouped["assignee_user_id"].is_null());
    let invalid = server
        .dispatch(
            "todos.update",
            json!({"project_id":first["id"], "task_id":issue["id"], "todo":{
                "version":grouped["version"], "assignee_group_id":"other-project-group"
            }}),
        )
        .await;
    assert!(invalid.is_err());
    let restored = server
        .dispatch(
            "todos.update",
            json!({"project_id":first["id"], "task_id":issue["id"], "todo":{
                "version":grouped["version"], "assignee_user_id":7
            }}),
        )
        .await
        .unwrap();
    assert!(restored["metadata"]["collaboration_group"].is_null());
    assert_eq!(restored["assignee_user_id"], 7);
    server.dispatch("projects.list", json!({})).await.unwrap();
    let issues = server
        .dispatch("todos.list", json!({"project_id":first["id"]}))
        .await
        .unwrap();
    assert_eq!(issues[0]["id"], issue["id"]);
    let current = server.dispatch("projects.list", json!({})).await.unwrap();
    let first = current
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == first["id"])
        .unwrap();
    let archived_key = first["metadata"]["code_project_key"].clone();
    let archived_name = first["name"].clone();
    let archived_roots = first["metadata"]["workspace_roots"].clone();
    server
        .dispatch(
            "projects.archive",
            json!({"project_id":first["id"], "version":first["version"]}),
        )
        .await
        .unwrap();
    let remaining = server.dispatch("projects.list", json!({})).await.unwrap();
    assert!(!remaining
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == first["id"]));
    let restored = server
        .dispatch(
            "projects.import_code_project",
            json!({
                "project_key":archived_key,
                "name":archived_name,
                "roots":archived_roots
            }),
        )
        .await
        .unwrap();
    assert_eq!(restored["id"], first["id"]);
    assert!(restored["deleted_at"].is_null());
    assert_eq!(
        restored["metadata"]["collaboration_groups"],
        json!([{
            "id":"squad-1",
            "name":"Delivery team",
            "leader":{"kind":"human", "id":"7"},
            "members":[{"kind":"human", "id":"7"}]
        }])
    );
    server
        .dispatch(
            "projects.archive",
            json!({"project_id":restored["id"], "version":restored["version"]}),
        )
        .await
        .unwrap();

    // Reproduce a directory imported before it became part of a named project.
    let state_path = home.path().join("runtime-work/project-state.json");
    std::fs::write(
        &state_path,
        json!({
            "electron-saved-workspace-roots": ["/work/repo"]
        })
        .to_string(),
    )
    .unwrap();
    seed_existing_project(&server, "/work/repo", &["/work/repo"]).await;
    let before = server.dispatch("projects.list", json!({})).await.unwrap();
    let alias = before
        .as_array()
        .unwrap()
        .iter()
        .find(|project| project["metadata"]["code_project_key"] == "/work/repo")
        .unwrap();
    let alias_id = alias["id"].clone();
    let alias_issue = server
        .dispatch(
            "todos.create",
            json!({
                "project_id": alias_id, "todo": {"title":"Keep existing issue"}
            }),
        )
        .await
        .unwrap();
    std::fs::write(
        &state_path,
        json!({
            "electron-saved-workspace-roots": ["/work/repo"],
            "project-order": ["multi-root", "old-name", "/work/repo"],
            "local-projects": {
                "multi-root": {"name":"Main project"},
                "old-name": {"name":"Old project"}
            },
            "project-writable-roots": {
                "multi-root": [{"path":"/work/repo"}, {"path":"/work/video"}],
                "old-name": [{"path":"/work/repo/"}]
            }
        })
        .to_string(),
    )
    .unwrap();
    seed_existing_project(&server, "multi-root", &["/work/repo", "/work/video"]).await;
    seed_existing_project(&server, "old-name", &["/work/repo/"]).await;
    let catalog = server.dispatch("projects.list", json!({})).await.unwrap();
    assert!(!catalog
        .as_array()
        .unwrap()
        .iter()
        .any(|project| project["id"] == alias_id
            || project["metadata"]["code_project_key"] == "old-name"));
    let main = catalog
        .as_array()
        .unwrap()
        .iter()
        .find(|project| project["metadata"]["code_project_key"] == "multi-root")
        .unwrap();
    assert_eq!(
        main["metadata"]["workspace_roots"],
        json!(["/work/repo", "/work/video"])
    );
    let preserved = server
        .dispatch(
            "todos.get",
            json!({
                "project_id": alias_id, "task_id": alias_issue["id"]
            }),
        )
        .await
        .unwrap();
    assert_eq!(preserved["title"], "Keep existing issue");
    assert!(catalog
        .as_array()
        .unwrap()
        .iter()
        .any(|project| project["id"] == existing["id"]));
    verify_comment_child_request_idempotency(&server).await;
}

async fn verify_comment_child_request_idempotency(server: &AppIpcServer) {
    let project = server
        .dispatch("projects.create", json!({"name":"Idempotent children"}))
        .await
        .unwrap();
    let request = json!({"project_id":project["id"],"todo":{"title":"Comment child","request_id":"child-operation"}});
    let first = server
        .dispatch("todos.create", request.clone())
        .await
        .unwrap();
    let repeated = server.dispatch("todos.create", request).await.unwrap();
    assert_eq!(first["id"], repeated["id"]);
    let next = server
        .dispatch(
            "todos.create",
            json!({"project_id":project["id"],"todo":{"title":"Next"}}),
        )
        .await
        .unwrap();
    assert_eq!(
        next["sequence_number"].as_i64().unwrap(),
        first["sequence_number"].as_i64().unwrap() + 1
    );
}

async fn seed_existing_project(server: &AppIpcServer, key: &str, roots: &[&str]) {
    server
        .dispatch(
            "projects.import_code_project",
            json!({"project_key": key, "name":key, "roots":roots}),
        )
        .await
        .unwrap();
}
