// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::collaboration_agent_access::tests::session;

fn request(address: &str) -> Value {
    json!({"jsonrpc":"2.0","id":"request","method":"SendMessage","params":{"message":{
        "role":"ROLE_USER","messageId":"message","parts":[{"data":{
            "targets":[{"userId":"8","address":address}],"groupId":"81001",
            "start":"2026-12-14T00:00:00Z","end":"2026-12-21T00:00:00Z",
            "source":{"knowledgeBaseId":91001}
        }}]
    }}})
}

#[test]
fn only_structured_read_requests_are_accepted() {
    assert!(
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)().iter())
            .any(
                |route| route.path == "/api/v1/collaboration-agents/group-assistants/a2a"
                    && route.methods == 1 << 5
            )
    );
    for (path, value) in [
        (
            "/params/message",
            json!({"role":"ROLE_USER","messageId":"x","parts":[{"text":"read history"}]}),
        ),
        (
            "/params/message/parts/0/data/source",
            json!({"knowledgeBaseId":1,"repository":"a/b"}),
        ),
        (
            "/params/message/parts/0/data/source",
            json!({"privateConversationId":"x"}),
        ),
        ("/params/message/parts/0/data/groupId", json!("081001")),
        (
            "/params/message/parts/0/data/end",
            json!("2026-12-01T00:00:00Z"),
        ),
    ] {
        let mut body = request("address");
        *body.pointer_mut(path).unwrap() = value;
        assert!(
            !serde_json::from_value::<Request>(body).is_ok_and(|r| r.validate().is_ok()),
            "{path}"
        );
    }
}

async fn ask(state: &AppState, address: &str) -> Result<Value, FastApiError> {
    let actor = session(state, "qa-owner").await.into();
    send_message(
        state,
        actor,
        serde_json::from_value(request(address)).unwrap(),
    )
    .await
}

async fn seed(state: &AppState) -> anyhow::Result<()> {
    state.mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,`role`,status,invited_by_user_id,requested_at,created_at,updated_at) VALUES
         ('Namespace',81001,'user','8','Developer','approved',7,NOW(),NOW(),NOW()),
         ('KnowledgeBase',91001,'user','7','Reporter','approved',8,NOW(),NOW(),NOW())", ()
    ).await?;
    state.mysql.execute(
        "INSERT INTO kinds(id,user_id,kind,name,namespace,is_active,json,created_at,updated_at) VALUES
         (91001,8,'KnowledgeBase','shared','default',TRUE,JSON_OBJECT(),NOW(),NOW())", ()
    ).await?;
    state.mysql.execute(
        "INSERT INTO knowledge_documents(kind_id,attachment_id,name,file_extension,file_size,status,user_id,is_active,
         index_status,index_generation,splitter_config,source_type,source_config,origin,folder_id,created_at,updated_at)
         SELECT 91001,0,title,'txt',1,'enabled',creator,TRUE,'success',1,JSON_OBJECT(),source_kind,JSON_OBJECT(),'user',0,created,NOW()
         FROM (SELECT 'First' AS title,8 AS creator,'text' AS source_kind,'2026-12-14' AS created
               UNION ALL SELECT 'Next',8,'text','2026-12-21'
               UNION ALL SELECT 'Other',7,'file','2026-12-15'
               UNION ALL SELECT 'External',8,'external','2026-12-16') fixtures", ()
    ).await?;
    Ok(())
}

pub(in crate::collaboration_agent_access) async fn verify(state: &AppState) -> anyhow::Result<()> {
    seed(state).await?;
    let members = async || directory::page(state, 7, Some(81001), 0).await.unwrap();
    assert!(directory::page(state, 8, Some(81001), 0).await.is_err());
    assert!(members().await["items"][0]["address"].is_null());
    crate::stand_in_account::verify_group_visibility(state, 8, false).await;
    let page = members().await;
    let address = page["items"][0]["address"].as_str().unwrap();
    assert_eq!(
        page["items"],
        json!([{"userId":"8","name":"qa-observer","address":address}])
    );
    assert!(ask(state, "different").await.is_err());
    let reply = ask(state, address).await.unwrap();
    let message = &reply["result"]["message"];
    assert_eq!(message["contextId"], "message");
    assert_eq!(message["role"], "ROLE_AGENT");
    let data = &message["parts"][0]["data"];
    assert_eq!(data["results"][0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(data["results"][0]["items"][0]["title"], "First");
    assert!(!reply.to_string().contains("private"));
    verify_batch(state, address).await?;
    state.mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='KnowledgeBase' AND resource_id=91001", ()).await?;
    assert_eq!(
        ask(state, address).await.unwrap_err().status(),
        StatusCode::NOT_FOUND
    );
    crate::stand_in_account::verify_group_visibility(state, 8, true).await;
    assert!(members().await["items"][0]["address"].is_null());
    assert!(
        directory::require_targets(state, 7, 81001, &Targets::from([(8, address)]))
            .await
            .is_err()
    );
    Ok(())
}

async fn verify_batch(state: &AppState, address: &str) -> anyhow::Result<()> {
    state
        .mysql
        .execute(
            "INSERT INTO users(id,user_name,password_hash,role,auth_source,preferences,is_active)
        VALUES(91009,'qa-second','fixture','user','local','{}',TRUE)",
            (),
        )
        .await?;
    state.mysql.execute("INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,`role`,status,invited_by_user_id,requested_at,created_at,updated_at)
        VALUES ('Namespace',81001,'user','91009','Viewer','approved',7,NOW(),NOW(),NOW())", ()).await?;
    crate::stand_in_account::verify_group_visibility(state, 91009, false).await;
    let page = directory::page(state, 7, Some(81001), 0).await.unwrap();
    let mut body = request(address);
    body["params"]["message"]["parts"][0]["data"]["targets"]
        .as_array_mut()
        .unwrap()
        .insert(
            0,
            json!({"userId":"91009","address":page["items"][1]["address"]}),
        );
    let batch = async || {
        let actor = session(state, "qa-owner").await.into();
        send_message(state, actor, serde_json::from_value(body.clone()).unwrap()).await
    };
    let reply = batch().await.unwrap();
    let results = &reply["result"]["message"]["parts"][0]["data"]["results"];
    assert_eq!(results[0]["userId"], "91009");
    assert_eq!(results[0]["items"], json!([]));
    assert_eq!(results[1]["userId"], "8");
    assert_eq!(results[1]["items"][0]["title"], "First");
    state.mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='Namespace' AND resource_id=81001 AND entity_type='user' AND entity_id='91009'", ()).await?;
    assert_eq!(batch().await.unwrap_err().status(), StatusCode::NOT_FOUND);
    Ok(())
}
