use super::*;

#[tokio::test]
async fn backlog_review_preserves_the_live_window_and_fences_suggestion_mode() {
    let (_directory, handler, store, payload, _) = fixture();
    let project = payload["projectId"].as_str().unwrap();
    let stopped = store
        .set_project_coordination_binding(
            project,
            "group",
            7,
            "runner-a",
            &json!({"enabled":false,"expectedGeneration":payload["input"]["generation"]}),
        )
        .unwrap();
    let binding = store
        .set_project_coordination_binding(
            project,
            "group",
            7,
            "runner-a",
            &json!({"enabled":true,"expectedGeneration":stopped["generation"],"initiative":{
                "mode":"suggest","reviewIntervalMinutes":240,"maxConcurrentWork":3,
                "allowCreateIssue":false,"includeExistingIssues":true
            }}),
        )
        .unwrap();
    let target = target("local", project, "group", &binding, "runner-a");
    store.register_project_router_target(&target).unwrap();
    let new_issue = store
        .create_task(
            project,
            serde_json::from_value(json!({"title":"New"})).unwrap(),
        )
        .unwrap();
    let context = json!({"contextId":context_id(&target),"revision":binding["generation"]});
    let snapshot = handler
        .project_router_rpc(&store, "runtime.coordination.snapshot", &context)
        .await
        .unwrap();
    let events = snapshot["events"].as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert!(events
        .iter()
        .any(|event| event["issueId"] == new_issue.id && event["processingMode"] == "silent"));
    let old = events
        .iter()
        .find(|event| event["issueId"] == payload["input"]["issueId"])
        .unwrap();
    assert_eq!(old["kind"], "planning_candidate");
    let id = snapshot["id"].as_str().unwrap();
    store.commit_project_router_plan(&target,&json!({"snapshotId":id,"planningId":snapshot["planning"]["id"],"actions":[{"kind":"assess","eventIds":[old["id"]]}],"assessmentInstructions":"Assess"})).unwrap();
    let mut output = json!({"review":{"kind":"idle","reason":"Waiting for input"},"decisions":[{"kind":"dispatch_issue","issueId":old["issueId"],"eventIds":[old["id"]],"reason":"Ready"}]});
    assert!(store
        .finish_project_router_assessment(&target, id, &output)
        .is_err());
    output["decisions"][0]["kind"] = json!("ask");
    store
        .finish_project_router_assessment(&target, id, &output)
        .unwrap();
    store.settle_project_router_batch(&target).unwrap();
    let reopened = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    reopened.project_router_wake(&target).unwrap();
    let next = handler
        .project_router_rpc(&reopened, "runtime.coordination.snapshot", &context)
        .await
        .unwrap();
    assert_eq!(next["events"].as_array().unwrap().len(), 1);
    assert_eq!(next["events"][0]["issueId"], new_issue.id);
}
