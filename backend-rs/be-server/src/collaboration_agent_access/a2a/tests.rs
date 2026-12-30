// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::collaboration_agent_access::tests::session;
use members::Targets;

fn request(address: &str) -> Value {
    json!({"jsonrpc":"2.0","id":"request","method":"SendMessage","params":{"message":{
        "role":"ROLE_USER","messageId":"message","parts":[{"text":"Select documents for this period"},{"data":{"deviceId":"sender",
            "targets":[{"kind":"assistant","userId":"8","address":address,"groupId":"81001",
            "capability":{"kind":"publishedReferences","start":"2026-12-14T00:00:00Z","end":"2026-12-21T00:00:00Z",
            "source":{"knowledgeBaseId":91001}}}]
        }}]
    }}})
}

fn conversation(address: &str) -> Value {
    let mut body = request(address);
    let parts = body["params"]["message"]["parts"].as_array_mut().unwrap();
    parts[1]["data"]["targets"][0]
        .as_object_mut()
        .unwrap()
        .remove("capability");
    parts[0] = json!({"text":"Hello"});
    body
}

#[test]
fn routing_and_disclosure_are_independent_of_message_data() {
    let mut body = conversation("address");
    let data = json!({"data":{"targets":[],"capability":{"kind":"publishedReferences"}}});
    let parts = body["params"]["message"]["parts"].as_array_mut().unwrap();
    parts.insert(1, data.clone());
    let message = parse(body.clone()).unwrap();
    assert_eq!(message.parts.content, json!([{"text":"Hello"}, data]));
    assert_eq!(
        serde_json::to_value(&message.parts.route).unwrap()["targets"],
        json!([{"kind":"assistant","groupId":"81001","userId":"8","address":"address"}])
    );

    body["params"]["message"]["parts"][2]["data"]["targets"] = json!([{
        "kind":"external","projectId":"1","agentId":"service","approvedText":"Hello"
    }]);
    assert!(
        parse(body).is_err(),
        "text approval must not cover additional parts"
    );
}

#[test]
fn external_addresses_preserve_large_project_ids() {
    let mut target = json!({"kind":"external","agentId":"service",
        "projectId":"9007199254740993","approvedText":"Check staging"});
    let parsed: Target = serde_json::from_value(target.clone()).unwrap();
    assert_eq!(
        parsed.address().unwrap().identity(),
        "external:9007199254740993:service"
    );
    assert_eq!(serde_json::to_value(parsed).unwrap(), target);
    target["projectId"] = json!(9007199254740992_i64);
    assert!(serde_json::from_value::<Target>(target).is_err());
}

#[test]
fn only_valid_routes_and_authorized_capability_shapes_are_accepted() {
    assert!(
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)().iter())
            .any(
                |route| route.path == "/api/v1/collaboration-agents/a2a" && route.methods == 1 << 5
            )
    );
    let mut coordinated = request("address");
    let route = &mut coordinated["params"]["message"]["parts"][1]["data"];
    route["requireAllPeers"] = json!(true);
    assert!(parse(coordinated.clone()).is_err());
    let route = &mut coordinated["params"]["message"]["parts"][1]["data"];
    route["peers"] = route["targets"].take();
    route["targets"] = json!([{"kind":"agent","teamId":1,"instanceId":"instance"}]);
    assert!(parse(coordinated).is_ok());

    for (path, value) in [
        (
            "/params/message/parts/1/data/targets/0/capability",
            Value::Null,
        ),
        (
            "/params/message/parts/1/data/targets/0/capability",
            json!({"kind":"publishedReferences"}),
        ),
        (
            "/params/message/parts/1/data/targets/0/capability/kind",
            json!("privateChat"),
        ),
        (
            "/params/message",
            json!({"role":"ROLE_USER","messageId":"x","parts":[{"text":"read history"}]}),
        ),
        (
            "/params/message/parts/1/data/targets/0/capability/source",
            json!({"knowledgeBaseId":1,"repository":"a/b"}),
        ),
        (
            "/params/message/parts/1/data/targets/0/capability/source",
            json!({"privateConversationId":"x"}),
        ),
        (
            "/params/message/parts/1/data/targets/0/groupId",
            json!("081001"),
        ),
        (
            "/params/message/parts/1/data/targets/0/capability/end",
            json!("2026-12-01T00:00:00Z"),
        ),
    ] {
        let mut body = request("address");
        *body.pointer_mut(path).unwrap() = value;
        assert!(parse(body).is_err(), "{path}");
    }
}

fn parse(body: Value) -> Result<Message> {
    let req: Request = serde_json::from_value(body).map_err(|_| invalid())?;
    let params: SendParams = serde_json::from_value(req.params).map_err(|_| invalid())?;
    params.message.validate()?;
    Ok(params.message)
}

async fn ask(state: &AppState, address: &str) -> Result<Value> {
    send(state, request(address)).await
}

async fn send(state: &AppState, body: Value) -> Result<Value> {
    let actor = session(state, "qa-owner").await.into();
    let message = parse(body)?;
    let route = &message.parts.route;
    let recipients = registry::resolve(
        state.resource_lookup(),
        &state.auth,
        &state.decision_http,
        &actor,
        route,
    )
    .await?;
    let results = route
        .targets
        .iter()
        .zip(recipients)
        .map(|(t, r)| {
            let Target::Assistant { user_id, .. } = t else {
                panic!("expected assistant")
            };
            match r.policy {
                ReplyPolicy::PublishedReferences { items, .. } => {
                    json!({"userId":user_id,"items":items})
                }
                ReplyPolicy::Message => json!({"userId":user_id}),
            }
        })
        .collect::<Vec<_>>();
    Ok(json!({"results":results}))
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
         FROM (SELECT 'First' AS title,8 AS creator,'text' AS source_kind,'2026-12-14 08:00:00' AS created
               UNION ALL SELECT 'Before',8,'text','2026-12-14 07:59:59'
               UNION ALL SELECT 'Next',8,'text','2026-12-21 08:00:00'
               UNION ALL SELECT 'Other',7,'file','2026-12-15'
               UNION ALL SELECT 'External',8,'external','2026-12-16') fixtures", ()
    ).await?;
    Ok(())
}

pub(in crate::collaboration_agent_access) async fn verify(state: &AppState) -> anyhow::Result<()> {
    seed(state).await?;
    assert_eq!(
        registry::source_page(&state.mysql, 7, 0).await.unwrap(),
        json!({"items":[{"knowledgeBaseId":91001,"name":"shared"}],"nextCursor":null})
    );
    let members = async || {
        directory::page(&state.mysql, 7, Some(81001), 0)
            .await
            .unwrap()
    };
    assert!(
        directory::page(&state.mysql, 8, Some(81001), 0)
            .await
            .is_err()
    );
    assert!(members().await["items"][0]["address"].is_null());
    crate::stand_in_account::verify_group_visibility(&state.mysql, 8, false).await;
    let page = members().await;
    let address = page["items"][0]["address"].as_str().unwrap();
    assert_eq!(
        page["items"],
        json!([{"userId":"8","name":"qa-observer","address":address}])
    );
    assert!(ask(state, "different").await.is_err());
    let reply = ask(state, address).await.unwrap();
    let data = &reply;
    assert_eq!(data["results"][0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(data["results"][0]["items"][0]["title"], "First");
    assert_eq!(
        data["results"][0]["items"][0]["createdAt"],
        "2026-12-14T00:00:00Z"
    );
    assert!(!reply.to_string().contains("private"));
    verify_windows(state, address).await;
    verify_portable_settings(state, address).await?;
    verify_batch(state, address).await?;
    state.mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='KnowledgeBase' AND resource_id=91001", ()).await?;
    assert_eq!(
        registry::source_page(&state.mysql, 7, 0).await.unwrap()["items"],
        json!([])
    );
    assert_eq!(
        ask(state, address).await.unwrap_err().status(),
        StatusCode::NOT_FOUND
    );
    // Revoking a source changes only the capability that requires it.
    assert_eq!(
        send(state, conversation(address)).await.unwrap(),
        json!({"results":[{"userId":"8"}]})
    );
    crate::stand_in_account::verify_group_visibility(&state.mysql, 8, true).await;
    assert_eq!(
        send(state, conversation(address))
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert!(members().await["items"][0]["address"].is_null());
    assert!(
        directory::require_targets(&state.mysql, 7, 81001, &Targets::from([(8, address)]))
            .await
            .is_err()
    );
    verify_source_paging(state).await?;
    crate::external_agents::a2a::verify_directory(state).await
}

async fn verify_source_paging(state: &AppState) -> anyhow::Result<()> {
    // An unreadable page must not expose names or hide later direct shares.
    state
        .mysql
        .execute(
            "INSERT INTO kinds(id,user_id,kind,name,namespace,is_active,json,created_at,updated_at)
         WITH RECURSIVE seq AS (SELECT 1 n UNION ALL SELECT n+1 FROM seq WHERE n<65)
         SELECT 92000+n,8,'KnowledgeBase',CONCAT('base-',n),'default',TRUE,
             CASE n
                 WHEN 1 THEN JSON_OBJECT('spec',JSON_OBJECT('ksReplica',JSON_OBJECT('nativeHidden',TRUE)))
                 WHEN 2 THEN JSON_OBJECT()
                 ELSE JSON_OBJECT('spec',JSON_OBJECT('directAccessRequirement','edit','name','Design')) END,
             NOW(),NOW() FROM seq",
            (),
        )
        .await?;
    state.mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,`role`,status,
             invited_by_user_id,requested_at,created_at,updated_at)
         SELECT IF(id=92065,'KNOWLEDGE_BASE','KnowledgeBase'),id,'user','7',
             CASE id WHEN 92002 THEN 'RestrictedAnalyst' WHEN 92065 THEN 'Developer' ELSE 'Reporter' END,
             'approved',8,NOW(),NOW(),NOW() FROM kinds WHERE id BETWEEN 92001 AND 92065 ORDER BY id", ()
    ).await?;
    let page = registry::source_page(&state.mysql, 7, 0).await.unwrap();
    assert_eq!(page["items"], json!([]));
    let after = directory::positive_id(page["nextCursor"].as_str().unwrap()).unwrap();
    assert_eq!(
        registry::source_page(&state.mysql, 7, after).await.unwrap(),
        json!({"items":[{"knowledgeBaseId":92065,"name":"Design"}],"nextCursor":null})
    );
    Ok(())
}

async fn verify_windows(state: &AppState, address: &str) {
    let window = |start: &str, end: &str| {
        let mut body = request(address);
        let data = &mut body["params"]["message"]["parts"][1]["data"]["targets"][0]["capability"];
        data["start"] = json!(start);
        data["end"] = json!(end);
        send(state, body)
    };
    for (start, end, title, created) in [
        (
            "2026-12-07T00:00:00Z",
            "2026-12-14T00:00:00Z",
            "Before",
            "2026-12-13T23:59:59Z",
        ),
        (
            "2026-12-14T08:00:00+08:00",
            "2026-12-21T08:00:00+08:00",
            "First",
            "2026-12-14T00:00:00Z",
        ),
        (
            "2026-12-14T00:00:00.000000001Z",
            "2026-12-21T00:00:00.000000001Z",
            "Next",
            "2026-12-21T00:00:00Z",
        ),
    ] {
        let reply = window(start, end).await.unwrap();
        let items = &reply["results"][0]["items"];
        assert_eq!(items.as_array().unwrap().len(), 1, "{start}");
        assert_eq!(items[0]["title"], title);
        assert_eq!(items[0]["createdAt"], created);
    }
    for (start, end) in [
        ("0999-12-31T15:59:59Z", "0999-12-31T16:00:00Z"),
        ("9999-12-31T15:59:59Z", "9999-12-31T16:00:00Z"),
    ] {
        assert_eq!(
            window(start, end).await.unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}

async fn verify_portable_settings(state: &AppState, address: &str) -> anyhow::Result<()> {
    // The initial successful request used a primary without portable settings.
    for (settings, enabled) in [
        (json!({"preferences":"private"}), false),
        (json!({"enabled":false}), false),
        (json!({"enabled":true}), true),
    ] {
        state.mysql.execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.spec.identities[0].settings',CAST(? AS JSON))
             WHERE user_id=8 AND kind='PersonalAssistantSettings' AND namespace='personal-assistant'
               AND name='primary' AND is_active=TRUE AND json->>'$.spec.identities[0].roleId'='@primary'",
            (settings.to_string(),)
        ).await?;
        let page = directory::page(&state.mysql, 7, Some(81001), 0)
            .await
            .unwrap();
        let published = &page["items"][0]["address"];
        if enabled {
            assert_eq!(published, address);
            ask(state, address).await.unwrap();
        } else {
            assert_eq!(page["items"][0]["userId"], "8");
            assert!(published.is_null());
            assert_eq!(
                ask(state, address).await.unwrap_err().status(),
                StatusCode::NOT_FOUND
            );
        }
    }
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
    crate::stand_in_account::verify_group_visibility(&state.mysql, 91009, false).await;
    let page = directory::page(&state.mysql, 7, Some(81001), 0)
        .await
        .unwrap();
    let mut body = request(address);
    let targets = body["params"]["message"]["parts"][1]["data"]["targets"]
        .as_array_mut()
        .unwrap();
    let mut second = targets[0].clone();
    second["userId"] = json!("91009");
    second["address"] = page["items"][1]["address"].clone();
    targets.insert(0, second);
    let batch = || send(state, body.clone());
    let reply = batch().await.unwrap();
    let results = &reply["results"];
    assert_eq!(results[0]["userId"], "91009");
    assert_eq!(results[0]["items"], json!([]));
    assert_eq!(results[1]["userId"], "8");
    assert_eq!(results[1]["items"][0]["title"], "First");
    state.mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='Namespace' AND resource_id=81001 AND entity_type='user' AND entity_id='91009'", ()).await?;
    assert_eq!(batch().await.unwrap_err().status(), StatusCode::NOT_FOUND);
    Ok(())
}

#[tokio::test]
#[ignore = "requires separate local Redis writer and stale reader"]
async fn a2a_receipt_observes_creation_and_cancellation_on_primary() -> anyhow::Result<()> {
    use brz_redis::Redis;

    let writer = std::env::var("WEGENT_TEST_REDIS_ADDRESS")?;
    let reader = std::env::var("WEGENT_TEST_REDIS_REPLICA_ADDRESS")?;
    anyhow::ensure!(
        writer.starts_with("127.0.0.1:") && reader.starts_with("127.0.0.1:") && writer != reader
    );
    let redis = RedisService::noshard(writer, [reader]).await?;
    let id = wegent_identity::wework_auth_tokens::uuid4_hex().unwrap();
    let key = format!("a2a:{{7}}:task:{id}");
    let mut receipt =
        json!({"digest":"test","context":"test","scope":"test","status":"TASK_STATE_WORKING"});
    redis.set_ex(key.as_str(), 60, receipt.to_string()).await?;
    assert!(redis.get::<_, String>(key.as_str()).await?.is_none());
    tasks::active(Some(&redis), 7, &id).await.unwrap();

    receipt["status"] = json!("TASK_STATE_CANCELED");
    redis.set_ex(key.as_str(), 60, receipt.to_string()).await?;
    assert_eq!(
        tasks::active(Some(&redis), 7, &id)
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    Ok(())
}
