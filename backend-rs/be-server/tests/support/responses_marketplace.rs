// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{sync::Arc, time::Duration};

use brz_mysql::{Json, MysqlService};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_rs::{
    build_app_state, migrations, task_store::DefaultTaskStore, user_reader::PublicUserReader,
};

use super::{fixture::Fixture, http_e2e};

const MODEL: &str = "default#responses-market-agent";
const CALLER_KEY: &str = "wg-fixture-market-caller";
const OTHER_KEY: &str = "wg-fixture-market-other";
const SERVICE_KEY: &str = "wg-fixture-market-service";

pub(super) async fn verify(fixture: &Fixture) {
    http_e2e::require_loopback_services();
    let mysql = &fixture.mysql;
    migrations::upgrade(mysql).await.unwrap();
    seed(mysql).await;

    let mut state = build_app_state().await.unwrap();
    state.mysql = mysql.clone();
    state.entity_resolvers = wegent_access::permissions::EntityResolvers::public(mysql.clone());
    state.task_store = Arc::new(DefaultTaskStore::new(mysql.clone()));
    state.user_reader = Arc::new(PublicUserReader::new(mysql.clone()));
    let (callback, stop, server) = http_e2e::start_callback_server(state).await;
    let url = callback.replace("/api/internal/callback", "/api/v1/responses");
    let client = brz_http::Client::builder()
        .timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(8))
        .build()
        .unwrap();
    let create = async |key: &str, model: &str, previous: Option<&str>| {
        let response = client
            .post(&url)
            .unwrap()
            .header("X-API-Key", key)
            .header("Wegent-Username", "marketplace-caller")
            .json(&json!({"model": model, "input": "Hello", "previous_response_id": previous}))
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        let body: Value = response.json().await.unwrap();
        (status, body)
    };

    assert_eq!(create(SERVICE_KEY, MODEL, None).await.0, 404);
    assert_eq!(
        create(CALLER_KEY, "default#Responses-Market-Agent", None)
            .await
            .0,
        404
    );
    let (status, first) = create(CALLER_KEY, MODEL, None).await;
    assert_eq!(status, 200, "{first}");
    let previous = first["id"].as_str().unwrap();
    let id: i64 = previous.strip_prefix("resp_").unwrap().parse().unwrap();
    let stored: Json<Value> = mysql
        .fetch_one("SELECT json FROM tasks WHERE id = ? AND user_id = 7", (id,))
        .await
        .unwrap();
    assert_eq!(
        stored.0["metadata"]["labels"]["responsesMarketplaceTeamId"],
        "101"
    );
    assert_eq!(stored.0["spec"]["teamRef"]["user_id"], 8);
    assert_eq!(stored.0["spec"]["currentStage"], 0);

    complete_fixture_turn(mysql, id).await;
    assert_eq!(create(OTHER_KEY, MODEL, Some(previous)).await.0, 404);
    let (status, continuation) = create(CALLER_KEY, MODEL, Some(previous)).await;
    assert_eq!(status, 200, "{continuation}");
    assert_eq!(continuation["id"], previous);
    complete_fixture_turn(mysql, id).await;

    let members: i64 = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM resource_members WHERE resource_type='Team' AND resource_id=101",
            (),
        )
        .await
        .unwrap();
    let installs: i64 = mysql
        .fetch_one(
            "SELECT install_count FROM marketplace_resources WHERE kind_id=101",
            (),
        )
        .await
        .unwrap();
    assert_eq!((members, installs), (0, 0));

    for value in ["false", "null"] {
        mysql.execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.spec.capability.allowPersonalInstall',CAST(? AS JSON))
             WHERE id=101", (value,),
        ).await.unwrap();
        assert_eq!(create(CALLER_KEY, MODEL, Some(previous)).await.0, 404);
        assert_eq!(create(CALLER_KEY, MODEL, None).await.0, 404);
    }
    mysql.execute(
        "UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.capability.allowPersonalInstall') WHERE id=101", (),
    ).await.unwrap();
    mysql.execute(
        "INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active,created_at,updated_at)
         SELECT 102,9,kind,name,namespace,json,true,NOW(),NOW() FROM kinds WHERE id=101", (),
    ).await.unwrap();
    mysql.execute(
        "INSERT INTO marketplace_resources (kind_id,owner_user_id,resource_type) VALUES (102,9,'agent')", (),
    ).await.unwrap();
    assert_eq!(create(CALLER_KEY, MODEL, None).await.0, 409);
    let (status, continuation) = create(CALLER_KEY, MODEL, Some(previous)).await;
    assert_eq!(status, 200, "{continuation}");
    assert_eq!(continuation["id"], previous);
    complete_fixture_turn(mysql, id).await;
    mysql
        .execute("DELETE FROM marketplace_resources WHERE kind_id=101", ())
        .await
        .unwrap();
    assert_eq!(create(CALLER_KEY, MODEL, Some(previous)).await.0, 404);

    mysql.execute(
        "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,user_id,role,status,requested_at,created_at,updated_at)
         VALUES ('Team',101,'user','7',7,'Reporter','approved',NOW(),NOW(),NOW())", (),
    ).await.unwrap();
    let (status, granted) = create(CALLER_KEY, MODEL, Some(previous)).await;
    assert_eq!(status, 200, "{granted}");
    assert_eq!(granted["id"], previous);
    complete_fixture_turn(mysql, id).await;

    // An independent grant inherited through nested namespaces must authorize
    // the pinned Team using the same single-connection transaction.
    mysql
        .execute(
            "DELETE FROM resource_members WHERE resource_type='Team'
             AND resource_id=101 AND entity_type='user' AND entity_id='7'",
            (),
        )
        .await
        .unwrap();
    mysql.execute(
        "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,user_id,role,status,requested_at,created_at,updated_at)
         VALUES ('Team',101,'namespace','302',0,'Reporter','approved',NOW(),NOW(),NOW())", (),
    ).await.unwrap();
    let (status, granted) = create(CALLER_KEY, MODEL, Some(previous)).await;
    assert_eq!(status, 200, "{granted}");
    assert_eq!(granted["id"], previous);
    confirm_bound_pipeline(mysql, &client, &url, id).await;
    let _ = stop.send(());
    server.await.unwrap();
}

async fn confirm_bound_pipeline(
    mysql: &MysqlService,
    client: &brz_http::Client,
    url: &str,
    source_task_id: i64,
) {
    // Use a separate completed stage so a queued turn from an earlier request
    // cannot change the confirmation status. This fixture's pool has one
    // connection, so admission must reuse the transaction's Team grant.
    const TASK_ID: i64 = 9001;
    mysql
        .execute(
            "UPDATE kinds SET json=JSON_ARRAY_APPEND(
            json,
            '$.spec.members',JSON_EXTRACT(json,'$.spec.members[0]')) WHERE id=101",
            (),
        )
        .await
        .unwrap();
    mysql.execute(
        "INSERT INTO tasks (id,user_id,kind,name,namespace,json,is_active,created_at,updated_at,project_id,is_group_chat)
         SELECT ?,user_id,kind,'marketplace-pipeline-confirm','default',
            JSON_SET(json,'$.spec.currentStage',0,'$.status.status','PENDING_CONFIRMATION'),
            true,NOW(),NOW(),project_id,is_group_chat FROM tasks WHERE id=?",
        (TASK_ID, source_task_id),
    ).await.unwrap();
    let response = client
        .post(url)
        .unwrap()
        .header("X-API-Key", CALLER_KEY)
        .json(&json!({"model": MODEL, "input": "Confirm",
            "previous_response_id": format!("resp_{TASK_ID}"),
            "wegent_options": {"action": "pipeline:confirm"}}))
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["id"], format!("resp_{TASK_ID}"));
    let task: Json<Value> = mysql
        .fetch_one("SELECT json FROM tasks WHERE id=?", (TASK_ID,))
        .await
        .unwrap();
    assert_eq!(task.0["spec"]["currentStage"], 1);
}

async fn complete_fixture_turn(mysql: &MysqlService, id: i64) {
    // The executor is outside this HTTP admission contract; seed a completed
    // turn so the next request exercises the normal continuation path.
    mysql
        .execute(
            "UPDATE tasks SET json=JSON_SET(json,'$.status.status','COMPLETED') WHERE id=?",
            (id,),
        )
        .await
        .unwrap();
}

async fn seed(mysql: &MysqlService) {
    mysql.execute(
        "INSERT INTO users (id,user_name,password_hash,git_info,is_active,role,auth_source,preferences,created_at,updated_at)
         VALUES (7,'marketplace-caller','',JSON_OBJECT(),true,'user','password','{}',NOW(),NOW()),
                (8,'marketplace-owner','',JSON_OBJECT(),true,'user','password','{}',NOW(),NOW()),
                (9,'marketplace-other','',JSON_OBJECT(),true,'user','password','{}',NOW(),NOW())", (),
    ).await.unwrap();
    for (id, user, key, kind) in [
        (1, 7, CALLER_KEY, "personal"),
        (2, 9, OTHER_KEY, "personal"),
        (3, 7, SERVICE_KEY, "service"),
    ] {
        mysql.execute(
            "INSERT INTO api_keys (id,user_id,key_hash,key_prefix,name,key_type,description,expires_at,last_used_at,is_active,created_at,updated_at)
             VALUES (?,?,?,'wg-fixture','marketplace',?,'','2999-01-01',NOW(),true,NOW(),NOW())",
            (id, user, format!("{:x}", Sha256::digest(key.as_bytes())), kind),
        ).await.unwrap();
    }
    for (id, owner, kind, name, spec) in [
        (
            101,
            8,
            "Team",
            "responses-market-agent",
            json!({
                "members": [{"botRef": {"name": "marketplace-fixture-bot", "namespace": "default"}}],
                "collaborationModel": "pipeline",
            "capability": {"visibility": "public", "publishStatus": "published",
                "allowPersonalInstall": true, "allowGroupInstall": true}
            }),
        ),
        (
            201,
            8,
            "Bot",
            "marketplace-fixture-bot",
            json!({
                "shellRef": {"name": "marketplace-fixture-shell", "namespace": "default"},
                "ghostRef": {"name": "marketplace-fixture-ghost", "namespace": "default"},
                "modelRef": {"name": "marketplace-fixture-model", "namespace": "default"}
            }),
        ),
        (
            202,
            8,
            "Ghost",
            "marketplace-fixture-ghost",
            json!({"systemPrompt": "Fixture"}),
        ),
        (
            203,
            0,
            "Shell",
            "marketplace-fixture-shell",
            json!({"shellType": "ClaudeCode"}),
        ),
        (
            204,
            0,
            "Model",
            "marketplace-fixture-model",
            json!({
                "modelType": "llm",
                "modelConfig": {"env": {"model_id": "fixture-model", "api_key": "fixture",
                    "base_url": "http://127.0.0.1:1"}}
            }),
        ),
    ] {
        mysql.execute(
            "INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active,created_at,updated_at)
             VALUES (?,?,?,?,'default',?,true,NOW(),NOW())",
            (id, owner, kind, name, Json(json!({"spec": spec}))),
        ).await.unwrap();
    }
    mysql.execute(
        "INSERT INTO marketplace_resources (kind_id,owner_user_id,resource_type) VALUES (101,8,'agent')", (),
    ).await.unwrap();
    mysql
        .execute(
            "INSERT INTO namespace (id,name,owner_user_id,visibility,description,is_active)
         VALUES (301,'marketplace-child',7,'private','',true),
                (302,'marketplace-parent',8,'private','',true)",
            (),
        )
        .await
        .unwrap();
    mysql.execute(
        "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,user_id,role,status,requested_at,created_at,updated_at)
         VALUES ('Namespace',301,'user','7',7,'Reporter','approved',NOW(),NOW(),NOW()),
                ('Namespace',302,'namespace','301',0,'Reporter','approved',NOW(),NOW(),NOW())", (),
    ).await.unwrap();
}
