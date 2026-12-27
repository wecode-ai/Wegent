// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) async fn start(
    mysql: &MysqlService,
    public: bool,
) -> (String, tokio::task::JoinHandle<()>) {
    let mut state = crate::app_test_support::app(mysql.clone());
    Arc::get_mut(&mut state).unwrap().public_feedback_channel = public;
    let app = crate::Application::build(state.clone()).await.unwrap();
    let server = crate::http_server::Server::bind_with_authenticator(
        "127.0.0.1:0".parse().unwrap(),
        Arc::new(app.routes),
        crate::auth::AppAuthenticator::new(state.authentication_services()),
    )
    .await
    .unwrap();
    let url = format!("http://{}/api/v1", server.local_addr().unwrap());
    (
        url,
        tokio::spawn(async move { server.serve_until(std::future::pending()).await.unwrap() }),
    )
}

pub(super) fn token(actor: i32) -> String {
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &json!({"sub":format!("assignment-e2e-{actor}"),"exp":chrono::Utc::now().timestamp()+300}),
        &jsonwebtoken::EncodingKey::from_secret(b"attachment-contract-test-key"),
    )
    .unwrap()
}

async fn get(url: &str, path: &str, actor: i32) -> Value {
    let response = brz_http::Client::new()
        .get(format!("{url}/{path}"))
        .unwrap()
        .bearer_auth(token(actor))
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let value = response.json::<Value>().await.unwrap();
    assert_eq!(status, 200, "{path}: {value}");
    value
}

pub(super) async fn assert_handoff(url: &str, issue: &str, expected: usize) -> Value {
    let detail = get(url, &format!("loop-items/{issue}"), 7).await;
    assert_eq!(detail["assignee_user_id"], 7);
    let binding = &detail["human_task_binding"];
    let assignments = get(url, &format!("loop-items/{issue}/assignments"), 7).await;
    let active = assignments["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["status"] == "active")
        .collect::<Vec<_>>();
    assert_eq!(active.len(), 1);
    assert_eq!(binding["assignmentId"], active[0]["id"]);
    assert_eq!(binding["dispatchRoundId"], "direct");
    assert!(binding["humanAssignmentId"].is_string());
    let inbox = get(url, "stand-in-issue-events", 7).await;
    let events = inbox["events"].as_array().unwrap();
    assert_eq!(events.len(), expected, "{issue}: {events:?}");
    assert_eq!(
        events.last().unwrap()["payload"],
        json!({
            "projectId":"1001", "itemId":issue, "assignmentId":binding["assignmentId"]
        })
    );
    detail
}

pub(super) async fn verify_review_assignment(db: &MysqlService) {
    use crate::background_jobs::project::AutomationGateway;
    use wegent_project_coordination::project_store as store;
    use wegent_project_scheduler::{AssignmentTarget, AutomationHost};

    db.execute(crate::app_test_support::WEWORK_NOTIFICATIONS_DDL, ())
        .await
        .unwrap();
    db.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,task_id,status,description,created_by_user_id,metadata,created_at,updated_at) VALUES
        ('review','automation_run','1001','EXT-186','pending','',7,?,NOW(),NOW()),
        ('review-rule','automation_rule','1001',NULL,'enabled','',7,JSON_OBJECT(),NOW(),NOW())",
       (Json(json!({"event":{"type":"task.status_changed","subject_id":"EXT-186","payload":{"status":"in_review"}}})),)).await.unwrap();
    let state = crate::app_test_support::app(db.clone());
    let gateway = AutomationGateway::new(&state);
    let project = store::get(db, "project", "1001").await.unwrap().unwrap();
    let rule = store::get(db, "automation_rule", "review-rule")
        .await
        .unwrap()
        .unwrap();
    let run = store::get(db, "automation_run", "review")
        .await
        .unwrap()
        .unwrap();
    for _ in 0..2 {
        gateway
            .assign(
                &project,
                &rule,
                &run,
                AssignmentTarget::Human(7),
                json!({}),
                "",
            )
            .await
            .unwrap();
    }
    let (url, server) = start(db, false).await;
    let detail = assert_handoff(&url, "EXT-186", 1).await;
    assert_eq!(detail["status"], "in_review");
    let notices: Vec<(Json<Value>,)> = db.fetch_all(
        "SELECT payload FROM wework_notifications WHERE user_id=7 AND kind='issue_dispatch_assignment'",
        (),
    ).await.unwrap();
    let [(Json(notice),)] = notices.as_slice() else {
        panic!(
            "expected one assignment notification, got {}",
            notices.len()
        );
    };
    for key in ["assignmentId", "humanAssignmentId"] {
        assert_eq!(notice[key], detail["human_task_binding"][key]);
    }
    let read = async |viewer| get(&url, "loop-items/EXT-186", viewer).await;
    assert!(read(8).await["human_task_binding"].is_null());
    // A pre-maintenance index cannot establish the identity of a current assignment.
    let version = "UPDATE loop_items SET version=? WHERE parent_id='EXT-186' AND resource_type='assignment_index'";
    db.execute(version, (1,)).await.unwrap();
    assert!(read(7).await["human_task_binding"].is_null());
    db.execute(version, (2,)).await.unwrap();
    // A change at the provider must invalidate the original notification even
    // while the local assignment index still points to the previous owner.
    let issue = store::get(db, "task", "EXT-186").await.unwrap().unwrap();
    assert!(
        wegent_project_coordination::project_issues::assign_external(
            &state.project_issues(),
            &project,
            &issue,
            "human",
            "8",
            None
        )
        .await
        .unwrap()
    );
    for viewer in [7, 8] {
        let detail = read(viewer).await;
        assert_eq!(detail["assignee_user_id"], 8);
        assert!(detail["human_task_binding"].is_null());
    }
    server.abort();
}

pub(super) async fn check_dispatch_storage(mysql: &MysqlService, db: &MysqlService) {
    use wegent_project_coordination::project_execution::dispatch;
    let (payload,): (String,) = db
        .fetch_one(
            "SELECT execution_payload FROM loop_item_executions WHERE id=1",
            (),
        )
        .await
        .unwrap();
    let mut intent: Value = serde_json::from_str(&payload).unwrap();
    let context = &intent["origin_context"];
    let instruction = dispatch::assignment_instruction(mysql, "1001", "EXT-186", "leader", context)
        .await
        .unwrap();
    assert!(instruction.contains(&"核验😀".repeat(10000)));
    let request = json!({"message":instruction, "origin":context,"taskId":"codex-queue-1","modelId":"test","projectInstructions":"配置😀".repeat(10000)});
    assert!(request.to_string().len() > 65535);
    dispatch::store_profile(&mut intent, &request);
    let snapshot = dispatch::take_profile(&mut intent, 1).unwrap();
    assert!(snapshot["request"].get("message").is_none());
    db.with_transaction(async |tx| {
        wegent_project_coordination::project_store::save_execution_data(
            tx,
            "1001",
            "EXT-186",
            "execution-profile-1",
            "execution_profile",
            &snapshot,
        )
        .await
    })
    .await
    .unwrap();
    let mut restored = intent["runtime_request"].clone();
    dispatch::hydrate_profile(
        mysql,
        "1001",
        "EXT-186",
        &intent["origin_context"],
        &mut restored,
    )
    .await
    .unwrap();
    assert_eq!(
        restored["projectInstructions"],
        request["projectInstructions"]
    );
    let encoded = dispatch::encode(&intent).unwrap();
    db.execute(
        "UPDATE loop_item_executions SET execution_payload=? WHERE id=1",
        (encoded,),
    )
    .await
    .unwrap();
    let (bytes,valid,Json(kind)):(i64,i64,Json<Value>)=db.fetch_one("SELECT OCTET_LENGTH(execution_payload),JSON_VALID(execution_payload),JSON_EXTRACT(execution_payload,'$.runtime_selection.executor_kind') FROM loop_item_executions WHERE id=1",()).await.unwrap();
    assert!(bytes < 4096);
    assert_eq!(valid, 1);
    assert_eq!(kind, "collaboration_group_dispatch");
    eprintln!(
        "manager instruction {} bytes, persisted {} bytes",
        instruction.len(),
        bytes
    );
    let mut changed = intent["origin_context"].clone();
    changed["assignment_key"] = json!("other");
    assert!(
        dispatch::assignment_instruction(mysql, "1001", "EXT-186", "leader", &changed)
            .await
            .is_err()
    );
    let text = "答复😀".repeat(5000);
    db.execute("INSERT INTO project_chat_messages(message_id,project_id,task_id,sender_type,sender_id,status,metadata,content) VALUES('answer','1001','EXT-186','user','7','completed',JSON_OBJECT(),?)",(text.as_str(),)).await.unwrap();
    let mut reply = json!({"dispatch_protocol_version":2,"comment_prompt":text,"comment_trigger_message_id":"answer","comment_user_id":7});
    dispatch::reference_reply(&mut reply);
    assert!(reply.get("comment_prompt").is_none());
    assert_eq!(
        dispatch::reply(mysql, "1001", "EXT-186", &reply)
            .await
            .unwrap(),
        text
    );
    reply["comment_user_id"] = json!(8);
    assert!(
        dispatch::reply(mysql, "1001", "EXT-186", &reply)
            .await
            .is_err()
    );
}
