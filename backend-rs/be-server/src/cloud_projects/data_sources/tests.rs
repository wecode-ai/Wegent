// SPDX-License-Identifier: Apache-2.0
use super::*;
#[allow(dead_code)]
#[path = "../../../tests/support/assignments_fixture.rs"]
mod data;
#[allow(dead_code)]
#[path = "../../../tests/support/responses_mysql.rs"]
mod fixture;

fn handle(
    state: &AppState,
    project: i64,
    actor: i32,
    body: Value,
) -> std::pin::Pin<Box<impl std::future::Future<Output = Result<Value>> + '_>> {
    Box::pin(super::handle(state, project, actor, body))
}

#[test]
fn post_registered() {
    let routes =
        brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
            .into_iter()
            .flat_map(|entry| (entry.0.routes)());
    assert!(
        routes
            .filter(
                |route| route.path == "/api/v1/cloud-projects/:project_id/data-sources"
                    && route.methods & (1 << 5) != 0
            )
            .count()
            == 1
    );
}
fn config() -> Value {
    json!({"name":"Review","url":"https://example.com/list","method":"GET","interval":2,"format":"json","enabled":true,"importExisting":false,"transform":{"list":"data.items","key":"id","title":"details.name"}})
}
#[test]
fn transform_is_isolated_and_validates_keys() {
    let mut c = config();
    let mapping = Config::parse(c.clone()).unwrap();
    assert_eq!(
        mapping
            .convert(br#"{"data":{"items":[{"id":10,"details":{"name":"Review"}}]}}"#.to_vec())
            .unwrap()[0]["title"],
        "Review"
    );
    assert!(
        mapping
            .convert(
                br#"{"data":{"items":[{"id":9007199254740992,"details":{"name":"x"}}]}}"#.to_vec()
            )
            .is_err()
    );
    assert!(
        mapping
            .normalize(&json!({"data":{"items": vec![0;transform::MAX_ROWS+1]}}))
            .is_err()
    );
    c["format"] = json!("hex");
    c["transform"] = json!("bytes => [{key:bytes, title: typeof process + typeof fetch}]");
    let got = Config::parse(c.clone())
        .unwrap()
        .convert(vec![0, 128, 255])
        .unwrap();
    assert_eq!(
        got,
        json!([{"key":"0080ff","title":"undefinedundefined","description":""}])
            .as_array()
            .unwrap()
            .clone()
    );
    c["url"] = json!("https://example.com/list?token=secret");
    assert!(Config::parse(c).is_err());
}
#[tokio::test]
#[ignore = "requires disposable loopback MySQL"]
async fn project_sources_mysql() {
    Box::pin(project_sources_scenario()).await
}
async fn project_sources_scenario() {
    let fixture = fixture::Fixture::new().await;
    let mysql = &fixture.mysql;
    data::seed(mysql).await;
    let schema: Value =
        serde_json::from_str(include_str!("../../../../migrations/schema.json")).unwrap();
    for name in ["wework_notifications", "loop_item_executions"] {
        let table = schema["tables"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["table"] == name)
            .unwrap();
        for ddl in table["statements"].as_array().unwrap() {
            let statement = ddl.as_str().unwrap();
            // Begin with the pre-grant schema so the online index upgrade runs here too.
            if !statement.starts_with("CREATE INDEX idx_exec_item_project_latest ") {
                mysql.execute(statement, ()).await.unwrap();
            }
        }
    }
    mysql.execute("UPDATE loop_items SET project_key='AUTH',next_item_number=1,name='Board' WHERE id='1001'", ()).await.unwrap();
    mysql
        .execute(
            "CREATE TABLE alembic_version(version_num VARCHAR(32) PRIMARY KEY)",
            (),
        )
        .await
        .unwrap();
    mysql
        .execute("INSERT INTO alembic_version VALUES('a48dce2fe173')", ())
        .await
        .unwrap();
    wegent_database_migrations::upgrade(mysql).await.unwrap();
    let index_count = "SELECT COUNT(DISTINCT INDEX_NAME) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND INDEX_NAME IN ('idx_exec_item_project_latest','idx_loop_items_runtime_task')";
    assert_eq!(
        {
            let (count,): (i64,) = mysql.fetch_one(index_count, ()).await.unwrap();
            count
        },
        2
    );
    let state = crate::app_test_support::app(mysql.clone());
    verify_project_connections(&state).await;
    let input = Config::parse(config()).unwrap();
    let key = save(&state, 1001, 7, "", 0, &input).await.unwrap();
    assert_eq!(
        handle(&state, 1001, 7, json!({"action":"list"}))
            .await
            .unwrap()["items"][0]["id"],
        key
    );
    assert!(
        handle(&state, 1001, 9, json!({"action":"list"}))
            .await
            .is_err()
    );
    let mut src = claim(&state, 1001, &key, true).await.unwrap();
    assert!(claim(&state, 1001, &key, true).await.is_err());
    let mut rows = vec![json!({"key":"existing","title":"Old","description":""})];
    assert_eq!(
        Box::pin(records::ingest(&state, &src, &input, &rows))
            .await
            .unwrap()["created"],
        0
    );
    src.initialized = 1;
    rows.push(json!({"key":"new","title":"New","description":"ticket"}));
    assert_eq!(
        Box::pin(records::ingest(&state, &src, &input, &rows))
            .await
            .unwrap()["created"],
        1
    );
    assert_eq!(
        Box::pin(records::ingest(&state, &src, &input, &rows))
            .await
            .unwrap()["created"],
        0
    );
    mysql.execute("UPDATE project_data_sources SET progress=JSON_OBJECT('cursor','continue'),lease=NULL,lease_until=NULL WHERE id=?",(key.as_str(),)).await.unwrap();
    let mut renamed = config();
    renamed["name"] = json!("Renamed");
    save(&state, 1001, 7, &key, 1, &Config::parse(renamed).unwrap())
        .await
        .unwrap();
    let (progress,): (Json<Value>,) = mysql
        .fetch_one(
            "SELECT progress FROM project_data_sources WHERE id=?",
            (key.as_str(),),
        )
        .await
        .unwrap();
    assert_eq!(progress.0["cursor"], "continue");
    // Both rules match. The configured rule must reach the existing task.created queue exactly once.
    for rule in ["alpha", "beta"] {
        let hook = format!("hook-{rule}");
        mysql.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,source,status,description,created_at,updated_at) VALUES (?,'incoming_hook','1001','wework','active','',NOW(),NOW())",(hook.as_str(),)).await.unwrap();
        let metadata = json!({"trigger_type":"event","event_type":"task.created","event_config":{"subscription_id":hook},"dispatch_target":{"kind":"agent","id":"team"}});
        mysql.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,status,metadata,description,created_at,updated_at,created_by_user_id) VALUES (?,'automation_rule','1001','enabled',?,'',NOW(),NOW(),7)",(rule,Json(metadata))).await.unwrap();
    }
    let mut push = config();
    push["automationRuleId"] = json!("beta");
    push["method"] = json!("PUSH");
    push["url"] = json!("");
    let saved = handle(&state, 1001, 7, json!({"action":"save","config":push}))
        .await
        .unwrap();
    let delivery = json!({"action":"deliver","id":saved["id"],"payload":{"data":{"items":[{"id":"p1","details":{"name":"New item"}},{"id":"missing-title"}]}}});
    assert!(handle(&state, 1001, 9, delivery.clone()).await.is_err());
    let report = handle(&state, 1001, 7, delivery.clone()).await.unwrap();
    assert_eq!(report["rejected"], 1);
    Box::pin(records::tick(&state)).await.unwrap();
    let lookup = json!({"action":"lookup","id":saved["id"],"key":"p1"});
    let linked = handle(&state, 1001, 7, lookup.clone()).await.unwrap();
    assert!(linked["record"]["issueId"].is_string());
    let replay = handle(&state, 1001, 7, delivery).await.unwrap();
    assert_eq!(replay["pending"], false);
    Box::pin(records::tick(&state)).await.unwrap();
    assert_eq!(handle(&state, 1001, 7, lookup).await.unwrap(), linked);
    let events:Vec<(String,Json<Value>)>=mysql.fetch_all("SELECT parent_id,metadata FROM loop_items WHERE resource_type='incoming_event' AND title='task.created' AND metadata->>'$.normalized_events[0].subject.id'=?",(text(&linked["record"]["issueId"]),)).await.unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, "hook-beta");
    assert_eq!(events[0].1.0["automation_id"], "beta");
    // Missing targets are handled by the normal automation run, without reimporting the issue.
    let runs:Vec<(String,String)>=mysql.fetch_all("SELECT parent_id,status FROM loop_items WHERE resource_type='automation_run' AND task_id=?",(text(&linked["record"]["issueId"]),)).await.unwrap();
    assert_eq!(runs, vec![("beta".into(), "failed".into())]);
    let failures = handle(
        &state,
        1001,
        7,
        json!({"action":"failures","id":saved["id"]}),
    )
    .await
    .unwrap();
    let bad = &failures["items"][0];
    assert_eq!(bad["key"], "missing-title");
    let detail = handle(
        &state,
        1001,
        7,
        json!({"action":"failure","id":saved["id"],"failure":bad["id"]}),
    )
    .await
    .unwrap();
    assert_eq!(detail["row"]["key"], "missing-title");
    let retry = json!({"action":"retry","revision":1,"id":saved["id"],"failure":bad["id"],"row":{"key":"missing-title","title":"Repaired"}});
    handle(&state, 1001, 7, retry.clone()).await.unwrap();
    assert!(handle(&state, 1001, 7, retry).await.is_err());
    Box::pin(records::tick(&state)).await.unwrap();
    assert!(
        handle(
            &state,
            1001,
            7,
            json!({"action":"lookup","id":saved["id"],"key":"missing-title"})
        )
        .await
        .unwrap()["record"]["issueId"]
            .is_string()
    );
    let stale = claim_inner(true, &state, 1001, text(&saved["id"]), true)
        .await
        .unwrap();
    assert_eq!(stale.due, None);
    let (due,): (Option<i64>,) = mysql
        .fetch_one(
            "SELECT due FROM project_data_sources WHERE id=?",
            (stale.id.as_str(),),
        )
        .await
        .unwrap();
    assert_eq!(due, None);
    wegent_database_migrations::downgrade(mysql, "a48dce2fe173")
        .await
        .unwrap();
    assert_eq!(
        {
            let (count,): (i64,) = mysql.fetch_one(index_count, ()).await.unwrap();
            count
        },
        0
    );
    fixture.close().await;
}

#[tokio::test]
async fn sources_reject_local_and_untrusted_private_hosts() {
    use wegent_network_policy::public_download::source;
    for (url, ip) in [
        ("https://127.0.0.1/", None),
        ("https://10.0.0.1/", None),
        ("https://api.example.org/", Some("169.254.169.254")),
        ("https://127.0.0.1/", Some("10.0.0.1")),
    ] {
        assert!(
            source(url, 1024, None, None, ip.map(|v| v.parse().unwrap()))
                .await
                .is_err()
        );
    }
}

async fn verify_project_connections(state: &AppState) {
    use super::super::connections::manage;
    state.mysql.execute("INSERT INTO kinds VALUES (201,7,'Device','test-executor','default',JSON_OBJECT('spec',JSON_OBJECT('deviceType','Remote')),1,NOW(),NOW())",()).await.unwrap();
    let body = json!({"action":"add","device":"test-executor","source":{"name":"Room","kind":"room","id":"42","providerId":"example/chat","profile":"work","policy":{"automatic":true}}});
    assert!(manage(state, 1001, 8, body.clone()).await.is_err());
    let mut wrong = body.clone();
    wrong["device"] = json!("unowned");
    assert!(manage(state, 1001, 7, wrong).await.is_err());
    let granted = manage(state, 1001, 7, body.clone()).await.unwrap();
    assert!(manage(state, 1001, 7, body.clone()).await.is_err());
    let page = manage(state, 1001, 7, json!({"action":"list"}))
        .await
        .unwrap();
    assert_eq!(page["items"][0]["id"], granted["id"]);
    assert_eq!(page["items"][0]["allowSend"], 0);
    let key = granted["id"].as_str().unwrap();
    let (stored,): (Json<Value>,) = state
        .mysql
        .fetch_one(
            "SELECT resource FROM project_connections WHERE id=?",
            (key,),
        )
        .await
        .unwrap();
    assert!(stored.0.get("policy").is_none());
    let remove = json!({"action":"remove","id":key});
    assert!(manage(state, 1001, 8, remove.clone()).await.is_err());
    super::super::connections::verify_runtime_grant(state, key).await;
    assert!(
        manage(state, 1001, 7, json!({"action":"list"}))
            .await
            .unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_ne!(manage(state, 1001, 7, body).await.unwrap()["id"], key);
}
