// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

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
