// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! External Issue reads create a local shadow only after provider authorization.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use brz_mysql::{Json, MysqlRow, MysqlService, MysqlTransaction};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::super::assignments::ensure_shadow;

#[path = "feedback_submission_tests.rs"]
mod feedback;

struct Provider {
    base: String,
    calls: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

impl Provider {
    async fn start(provider: &str, concurrent: bool) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let captured = calls.clone();
        let board = Arc::new(tokio::sync::Mutex::new(issue(provider, 186)));
        let provider = provider.to_owned();
        let barrier = concurrent.then(|| Arc::new(tokio::sync::Barrier::new(2)));
        let task = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let calls = captured.clone();
                let board = board.clone();
                let provider = provider.clone();
                let barrier = barrier.clone();
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    while !request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                        let mut chunk = [0; 2048];
                        let count = socket.read(&mut chunk).await.unwrap();
                        assert!(count > 0);
                        request.extend_from_slice(&chunk[..count]);
                    }
                    let (request, mut body) = {
                        let end = request.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
                        let body = request.split_off(end + 4);
                        (String::from_utf8(request).unwrap(), body)
                    };
                    let path = request
                        .lines()
                        .next()
                        .unwrap()
                        .split_whitespace()
                        .nth(1)
                        .unwrap();
                    let number: i64 = path.rsplit('/').next().unwrap().parse().unwrap();
                    calls.fetch_add(1, Ordering::SeqCst);
                    if let Some(barrier) = barrier {
                        barrier.wait().await;
                    }
                    let status = match number {
                        10 => 404,
                        13 => 503,
                        _ => 200,
                    };
                    let body = if number == 186 {
                        let mut current = board.lock().await;
                        if request.starts_with("PUT ") {
                            let len = request
                                .lines()
                                .find_map(|line| {
                                    let (key, value) = line.split_once(':')?;
                                    key.eq_ignore_ascii_case("content-length")
                                        .then(|| value.trim().parse::<usize>().unwrap())
                                })
                                .unwrap();
                            let received = body.len();
                            body.resize(len, 0);
                            socket.read_exact(&mut body[received..]).await.unwrap();
                            let update: Value = serde_json::from_slice(&body).unwrap();
                            if let Some(labels) = update["labels"].as_str() {
                                current["labels"] = json!(labels.split(',').collect::<Vec<_>>());
                            } else {
                                let labels = current["labels"].as_array_mut().unwrap();
                                labels.retain(|l| *l != update["remove_labels"]);
                                labels.push(update["add_labels"].clone());
                            }
                        }
                        current.to_string()
                    } else {
                        issue(&provider, number).to_string()
                    };
                    socket.write_all(format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()
                    ).as_bytes()).await.unwrap();
                });
            }
        });
        Self { base, calls, task }
    }
}

impl Drop for Provider {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn issue(provider: &str, number: i64) -> Value {
    let mut labels = vec![
        "wegent:creator:7:Owner".to_owned(),
        "wegent:status:in_progress".to_owned(),
        "wegent:priority:high".to_owned(),
        "topic".to_owned(),
    ];
    if number == 186 {
        labels[1] = "wegent:status:inbox".into();
    }
    if matches!(number, 11 | 12) {
        labels.push("wegent:security:related".into());
    }
    if number == 12 {
        labels.push("wegent:assignee:user:8:Viewer".into());
    }
    let mut issue = json!({
        "title":"External task", "state":"opened", "labels":labels,
        "created_at":"2026-11-01T00:00:00Z", "updated_at":"2026-11-02T00:00:00Z",
    });
    if provider == "github" {
        issue["number"] = json!(number);
        issue["body"] = json!("  Requirements\nWegent-Parent: EXT-1\nMore details  ");
    } else {
        issue["iid"] = json!(number);
        issue["description"] = json!("  Requirements\nWegent-Parent: EXT-1\nMore details  ");
    }
    issue
}

struct Fixture {
    admin: MysqlService,
    mysql: MysqlService,
    database: String,
}

impl Fixture {
    async fn new(provider: &str, base: &str) -> Self {
        let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
            .expect("disposable loopback MySQL required")
            .parse()
            .unwrap();
        assert!(address.ip().is_loopback());
        let admin =
            MysqlService::connect(&format!("mysql://root@{address}/mysql?ssl-mode=disabled"))
                .await
                .unwrap();
        let database = format!(
            "shadow_{}",
            crate::wework_auth_tokens::uuid4_hex()
                .unwrap()
                .replace('-', "")
        );
        // Match assignment_access.sql for joins between runs and executions.
        admin
            .execute(
                format!(
                    "CREATE DATABASE {database} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
                ),
                (),
            )
            .await
            .unwrap();
        let mysql = MysqlService::connect(&format!(
            "mysql://root@{address}/{database}?ssl-mode=disabled"
        ))
        .await
        .unwrap();
        mysql
            .execute(wegent_backend_test_support::LOOP_ITEMS_NULLABLE_SQL, ())
            .await
            .unwrap();
        for sql in include_str!("../../tests/fixtures/assignment_access.sql")
            .split(';')
            .map(str::trim)
            .filter(|sql| !sql.is_empty())
        {
            mysql.execute(sql, ()).await.unwrap();
        }
        mysql.execute(
            "INSERT INTO loop_items(id,resource_type,project_key,name,description,status,created_by_user_id,metadata,created_at,updated_at) VALUES ('1001','project','EXT','External project','','active',7,?,NOW(),NOW())",
            (Json(json!({"task_provider":provider,"default_issue_security":"open","provider_config":provider_config(provider, base)})),),
        ).await.unwrap();
        let columns = super::super::loop_repository::EXECUTION_COLUMNS
            .split(',')
            .map(|column| {
                let column = column
                    .trim()
                    .split(" AS ")
                    .next()
                    .unwrap()
                    .rsplit('.')
                    .next()
                    .unwrap();
                let data_type = match column {
                    "executor_owner_user_id" | "assigner_user_id" | "team_id" => {
                        "INT NOT NULL DEFAULT 0"
                    }
                    // Admission relies on the schema to seed the optimistic lock.
                    "version" | "attempt_no" => "INT NOT NULL DEFAULT 1",
                    "status" => "VARCHAR(24) NOT NULL DEFAULT 'queued'",
                    "execution_scope" => "VARCHAR(160) NOT NULL DEFAULT ''",
                    name if name.ends_with("_at") => "DATETIME",
                    _ => "TEXT",
                };
                format!("`{column}` {data_type}")
            })
            .collect::<Vec<_>>()
            .join(",");
        mysql
            .execute(format!("CREATE TABLE loop_item_executions ({columns})"), ())
            .await
            .unwrap();
        Self {
            admin,
            mysql,
            database,
        }
    }

    async fn close(self) {
        self.mysql.close().await;
        self.admin
            .execute(format!("DROP DATABASE {}", self.database), ())
            .await
            .unwrap();
        self.admin.close().await;
    }
}

fn provider_config(provider: &str, base: &str) -> Value {
    use aes_gcm::{
        Aes256Gcm,
        aead::{Aead, KeyInit, Payload},
    };
    use base64::Engine as _;
    use sha2::{Digest, Sha256};

    let context = format!("{provider}:provider.invalid:example/repo");
    let key = Sha256::digest(b"wegent-cloud-project-provider:attachment-contract-test-key");
    let nonce = [0u8; 12];
    let ciphertext = Aes256Gcm::new_from_slice(&key)
        .unwrap()
        .encrypt(
            (&nonce).into(),
            Payload {
                msg: b"fixture-token",
                aad: context.as_bytes(),
            },
        )
        .unwrap();
    json!({"domain":"provider.invalid","repository":"example/repo","api_base":base,"credential":{
        "version":2,"algorithm":"aes-256-gcm","context":context,
        "nonce":base64::engine::general_purpose::STANDARD.encode(nonce),
        "ciphertext":base64::engine::general_purpose::STANDARD.encode(ciphertext),
    }})
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by the Backend Rust CI job"]
async fn external_shadow_creation_preserves_provider_access_and_replays() {
    for provider in ["github", "gitlab"] {
        let server = Provider::start(provider, false).await;
        let fixture = Fixture::new(provider, &server.base).await;
        let state = crate::app_test_support::app(fixture.mysql.clone());
        ensure_shadow(&state, "EXT-9", 7).await.unwrap();
        let row: MysqlRow = fixture.mysql.fetch_one("SELECT id,title,description,parent_id,status,priority,metadata FROM loop_items WHERE id='EXT-9'", ()).await.unwrap();
        assert_eq!(
            row.get_required::<String>("title").unwrap(),
            "External task"
        );
        assert_eq!(
            row.get_required::<String>("description").unwrap(),
            "Requirements\nMore details"
        );
        assert_eq!(row.get_required::<String>("parent_id").unwrap(), "EXT-1");
        assert_eq!(row.get_required::<String>("status").unwrap(), "in_progress");
        assert_eq!(row.get_required::<String>("priority").unwrap(), "high");
        assert_eq!(
            row.get_required::<Json<Value>>("metadata").unwrap().0,
            json!({"tags":["topic"],"external_shadow":true})
        );
        fixture.mysql.execute("UPDATE loop_items SET title='Preserved',version=9,metadata=JSON_OBJECT('local',true) WHERE id='EXT-9'", ()).await.unwrap();
        ensure_shadow(&state, "EXT-9", 7).await.unwrap();
        assert_eq!(server.calls.load(Ordering::SeqCst), 1);
        let row: (String, i64, Json<Value>) = fixture
            .mysql
            .fetch_one(
                "SELECT title,version,metadata FROM loop_items WHERE id='EXT-9'",
                (),
            )
            .await
            .unwrap();
        assert_eq!(row, ("Preserved".into(), 9, Json(json!({"local":true}))));
        fixture.close().await;
    }
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by the Backend Rust CI job"]
async fn shadow_creation_rejects_invisible_missing_and_unrelated_issues() {
    let provider = Provider::start("gitlab", false).await;
    let fixture = Fixture::new("gitlab", &provider.base).await;
    let state = crate::app_test_support::app(fixture.mysql.clone());

    let error = ensure_shadow(&state, "EXT-9", 9).await.unwrap_err();
    assert_eq!(error.status(), brz_http_server::StatusCode::NOT_FOUND);
    assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
    for (item, user) in [("EXT-10", 7), ("EXT-11", 8), ("missing-local", 7)] {
        let error = ensure_shadow(&state, item, user).await.unwrap_err();
        assert_eq!(error.status(), brz_http_server::StatusCode::NOT_FOUND);
    }
    let error = ensure_shadow(&state, "EXT-13", 7).await.unwrap_err();
    assert_eq!(error.status(), brz_http_server::StatusCode::BAD_GATEWAY);
    let count: i64 = fixture
        .mysql
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type='task'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(count, 0);

    ensure_shadow(&state, "EXT-12", 8).await.unwrap();
    let assignee: i32 = fixture
        .mysql
        .fetch_one(
            "SELECT assignee_user_id FROM loop_items WHERE id='EXT-12'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(assignee, 8);
    fixture.mysql.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,description,created_by_user_id,created_at,updated_at) VALUES ('local-item','task','1001','Local task',7,NOW(),NOW())", ()).await.unwrap();
    let calls = provider.calls.load(Ordering::SeqCst);
    ensure_shadow(&state, "local-item", 7).await.unwrap();
    assert_eq!(provider.calls.load(Ordering::SeqCst), calls);
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by the Backend Rust CI job"]
async fn shadow_creation_preserves_legacy_unset_columns() {
    let provider = Provider::start("gitlab", false).await;
    let fixture = Fixture::new("gitlab", &provider.base).await;
    fixture
        .mysql
        .execute(
            "UPDATE loop_items SET assignee_user_id=0, deleted_at='1970-01-01 00:00:01'",
            (),
        )
        .await
        .unwrap();
    fixture.mysql.execute("ALTER TABLE loop_items MODIFY assignee_user_id INT NOT NULL DEFAULT 0, MODIFY deleted_at DATETIME NOT NULL DEFAULT '1970-01-01 00:00:01'", ()).await.unwrap();
    let state = crate::app_test_support::app(fixture.mysql.clone());

    ensure_shadow(&state, "EXT-9", 7).await.unwrap();
    ensure_shadow(&state, "EXT-12", 8).await.unwrap();

    let row: (i32, String, i64) = fixture.mysql.fetch_one("SELECT assignee_user_id, CAST(deleted_at AS CHAR), (public_id IS NULL AND project_key IS NULL AND storage_prefix IS NULL) FROM loop_items WHERE id='EXT-9'", ()).await.unwrap();
    assert_eq!(row, (0, "1970-01-01 00:00:01".into(), 1));
    assert!(
        super::super::loop_repository::LoopItemRepository::new(&fixture.mysql)
            .get_task_item_entity("EXT-9")
            .await
            .unwrap()
            .is_some()
    );
    fixture.close().await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by the Backend Rust CI job"]
async fn simultaneous_shadow_creation_keeps_one_row() {
    let provider = Provider::start("gitlab", true).await;
    let fixture = Fixture::new("gitlab", &provider.base).await;
    let state = crate::app_test_support::app(fixture.mysql.clone());

    let (first, second) = tokio::join!(
        ensure_shadow(&state, "EXT-9", 7),
        ensure_shadow(&state, "EXT-9", 7),
    );

    first.unwrap();
    second.unwrap();
    assert_eq!(provider.calls.load(Ordering::SeqCst), 2);
    let count: i64 = fixture
        .mysql
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE id='EXT-9' AND resource_type='task'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(count, 1);
    fixture.close().await;
}

fn split_mysql(writer: &Fixture, reader: &Fixture) -> MysqlService {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    MysqlService::connect_lazy_read_write_named_with_options(
        &format!(
            "mysql://root@{address}/{}?ssl-mode=disabled",
            writer.database
        ),
        &format!(
            "mysql://root@{address}/{}?ssl-mode=disabled",
            reader.database
        ),
        "external-shadow-test",
        brz_mysql::MysqlServiceOptions::default(),
    )
    .unwrap()
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by the Backend Rust CI job"]
async fn bind_new_item_returns_persisted_binding_before_replication() {
    use super::super::bind_task::bind_task;

    let writer = Fixture::new("local", "").await;
    let reader = Fixture::new("local", "").await;
    let mysql = split_mysql(&writer, &reader);
    let state = crate::app_test_support::app(mysql.clone());
    writer.mysql.execute(
        "INSERT INTO loop_items(id,resource_type,cloud_project_id,created_by_user_id,description,created_at,updated_at) \
         VALUES ('EXT-1','task','1001',7,'',NOW(),NOW())",
        (),
    ).await.unwrap();
    let input = serde_json::from_value(json!({"deviceId":"device","taskId":"session"})).unwrap();

    let binding = bind_task(&state, "EXT-1", 7, &input).await.unwrap();
    let response = crate::json_contract_tests::serialized(binding).unwrap();
    let id: String = writer.mysql.fetch_one(
        "SELECT id FROM loop_items WHERE resource_type='execution' AND loop_item_id='EXT-1' AND task_id='session'",
        (),
    ).await.unwrap();
    assert_eq!(response["id"], id);
    assert_eq!(response["loop_item_id"], "EXT-1");
    mysql.close().await;
    writer.close().await;
    reader.close().await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by the Backend Rust CI job"]
async fn shadow_reads_observe_the_primary_before_replication() {
    let provider = Provider::start("gitlab", false).await;
    let writer = Fixture::new("gitlab", &provider.base).await;
    let reader = Fixture::new("gitlab", &provider.base).await;
    let mysql = split_mysql(&writer, &reader);
    let state = crate::app_test_support::app(mysql.clone());

    ensure_shadow(&state, "EXT-9", 7).await.unwrap();
    let item = super::super::loop_repository::LoopItemRepository::new(&mysql)
        .get_task_item_entity("EXT-9")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(item.id, "EXT-9");
    super::super::assignments::require_issue_read_for_user(&state, "EXT-9", 7)
        .await
        .unwrap();
    let count: i64 = reader
        .mysql
        .fetch_one("SELECT COUNT(*) FROM loop_items WHERE id='EXT-9'", ())
        .await
        .unwrap();
    assert_eq!(
        count, 0,
        "reader stays behind the primary throughout the test"
    );
    mysql.close().await;
    writer.close().await;
    reader.close().await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by the Backend Rust CI job"]
async fn automation_reads_its_external_issue_before_replication() {
    use wegent_project_coordination::{project_issues, project_store};

    let provider = Provider::start("gitlab", false).await;
    let writer = Fixture::new("gitlab", &provider.base).await;
    let reader = Fixture::new("gitlab", &provider.base).await;
    let mysql = split_mysql(&writer, &reader);
    let state = crate::app_test_support::app(mysql.clone());
    let project = project_store::get(&mysql, "project", "1001")
        .await
        .unwrap()
        .unwrap();
    let issues = state.project_issues();

    let created = project_issues::load(&issues, &project, "EXT-9", 7)
        .await
        .unwrap();
    assert_eq!(created.id, "EXT-9");
    assert_eq!(created.status, "in_progress");
    assert_eq!(created.metadata.0["tags"], json!(["topic"]));

    // Only the writer has the current assignment. Refreshing provider fields must preserve it.
    writer.mysql.execute(
        "UPDATE loop_items SET status='pending',metadata=JSON_SET(metadata,'$.collaboration_group_assignment_key','current') WHERE id='EXT-9'",
        (),
    ).await.unwrap();
    let refreshed = project_issues::load(&issues, &project, "EXT-9", 7)
        .await
        .unwrap();
    assert_eq!(refreshed.status, "in_progress");
    assert_eq!(
        refreshed.metadata.0["collaboration_group_assignment_key"],
        "current"
    );
    assert!(
        project_store::get(&reader.mysql, "task", "EXT-9")
            .await
            .unwrap()
            .is_none()
    );
    mysql.close().await;
    writer.close().await;
    reader.close().await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by the Backend Rust CI job"]
async fn external_creation_dispatches_one_manager_and_replays_the_provider_receipt() {
    use crate::background_jobs::project::{groups, queue};
    use wegent_project_coordination::{project_issues, project_store as store};
    let provider = Provider::start("gitlab", false).await;
    let writer = Fixture::new("gitlab", &provider.base).await;
    let reader = Fixture::new("gitlab", &provider.base).await;
    let mysql = split_mysql(&writer, &reader);
    let state = crate::app_test_support::app(mysql.clone());
    let db = &writer.mysql;
    db.execute(crate::app_test_support::PROJECT_CHAT_MESSAGES_DDL, ())
        .await
        .unwrap();
    db.execute("ALTER TABLE loop_item_executions MODIFY id BIGINT AUTO_INCREMENT PRIMARY KEY, ADD INDEX idx_exec_scope_status(execution_scope,status)",()).await.unwrap();
    db.execute("INSERT INTO loop_items(id,resource_type,cloud_project_id,task_id,status,description,metadata,created_at,updated_at) VALUES ('run','automation_run','1001','EXT-186','pending','',?,NOW(),NOW()),('rule','automation_rule','1001',NULL,'enabled','',JSON_OBJECT(),NOW(),NOW())",
       (Json(json!({"event":{"type":"task.created","subject_id":"EXT-186","payload":{"assignee_user_id":null,"assignee_group_id":null}}})),)).await.unwrap();
    let project = store::get(db, "project", "1001").await.unwrap().unwrap();
    let run = store::get(db, "automation_run", "run")
        .await
        .unwrap()
        .unwrap();
    let rule = store::get(db, "automation_rule", "rule")
        .await
        .unwrap()
        .unwrap();
    let issues = state.project_issues();
    // Adjacent, not-yet-indexed Issues used to take conflicting gap locks.
    // Concurrent discovery of the same ID must also return one primary row
    // even when all preflight reads go to a replica without these tasks.
    let load = |id| project_issues::load(&issues, &project, id, 7);
    let (first, second, third, duplicate) = tokio::join!(
        load(&run.task_id),
        load("EXT-187"),
        load("EXT-188"),
        load(&run.task_id),
    );
    let mut issue = first.unwrap();
    assert_eq!(second.unwrap().id, "EXT-187");
    assert_eq!(third.unwrap().id, "EXT-188");
    assert_eq!(duplicate.unwrap().id, issue.id);
    let (count,): (i64,) = db
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE id IN ('EXT-186','EXT-187','EXT-188') AND resource_type='task' AND cloud_project_id='1001'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(count, 3);
    assert_eq!(issue.status, "inbox");
    // Simulate a lost provider response before committing the prepared manager admission.
    let sync = |target| {
        project_issues::assign_external(&issues, &project, &issue, "group", target, Some(&run))
    };
    assert!(sync("101").await.unwrap());
    assert!(!sync("102").await.unwrap());
    use wegent_project_coordination::project_execution::dispatch as envelope;
    let group = json!({"id":"101","name":"Team","leader":{"kind":"agent","id":"leader"},
        "instructions":"核验😀".repeat(10000),
        "members":[{"kind":"agent","id":"dev"},{"kind":"agent","id":"diagnosis"},{"kind":"agent","id":"qa"}]});
    issue.metadata.0["collaboration_group"] = json!({"id":"101","name":"Team"});
    issue.metadata.0["collaboration_group_assignment_key"] = json!("key");
    let admission = queue::Admission {
        owner: 7,
        assigner: 7,
        agent_id: "leader".into(),
        team_id: 0,
        environment: "cloud".into(),
        device_id: "runner".into(),
        context: json!({"dispatch_protocol_version":2,"dispatch_role":"manager","dispatch_id":"collaboration-group:101:key","assignment_key":"key","collaboration_group":envelope::group_reference(&group)}),
        runtime_selection: json!({"executor_kind":"collaboration_group_dispatch"}),
        config: json!({}),
        requires_approval: false,
        waiting_runtime: false,
    };
    let plan = groups::GroupAssignment {
        automation: Value::Null,
        issue,
        group,
        key: "key".into(),
        actor: 7,
        admission: Some(admission),
    };
    groups::dispatch_prepared(&state, &project, &rule, &run, "101", plan, false)
        .await
        .unwrap();
    let queued = store::get(db, "automation_run", "run")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(queued.status, "queued");
    assert_eq!(queued.metadata.0["provider_group_intent"], "1:101");
    let rows:Vec<(String,String,String)>=db.fetch_all("SELECT agent_id,status,runtime_task_id FROM loop_item_executions WHERE automation_run_id='run'",()).await.unwrap();
    assert_eq!(
        rows,
        vec![("leader".into(), "queued".into(), "codex-queue-1".into())]
    );
    check_dispatch_storage(&mysql, db).await;
    let current = store::get(db, "task", "EXT-186").await.unwrap().unwrap();
    assert_eq!(current.status, "in_progress");
    assert_eq!(
        current.metadata.0["collaboration_group_assignment_key"],
        "key"
    );
    assert!(
        !project_issues::assign_external(&issues, &project, &current, "group", "101", Some(&run))
            .await
            .unwrap()
    );
    let board = project_issues::load(&issues, &project, "EXT-186", 7)
        .await
        .unwrap();
    assert_eq!(board.status, "in_progress");
    assert_eq!(board.metadata.0["tags"], json!(["topic"]));
    assert_eq!(board.metadata.0["collaboration_group"]["id"], "101");
    verify_manager_handoff(db, &board).await;
    verify_question_audience(db).await;
    // A manager can wait longer than the dispatch lease for its member.
    // A successful decision must settle the receipt and clear the stale error.
    db.with_transaction(async |tx| {
        use wegent_project_coordination::project_execution::{COLUMNS, Execution};
        tx.execute(
            "UPDATE loop_item_executions SET status='claimed',sync_state='stale',error_message='lease expired' WHERE id=1",
            (),
        ).await?;
        let row: Execution = tx.fetch_one(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=1 FOR UPDATE"),
            (),
        ).await?;
        crate::issue_assignment::complete_manager_dispatch(tx, &state, &row, Some("awaiting PR")).await?;
        let (status, sync, error, note, run): (String, String, String, String, String) = tx.fetch_one(
            "SELECT e.status,e.sync_state,e.error_message,e.execution_note,r.status FROM loop_item_executions e \
             JOIN loop_items r ON r.id=e.automation_run_id WHERE e.id=1",
            (),
        ).await?;
        assert_eq!([status, sync, error, note, run], ["completed", "in_sync", "", "awaiting PR", "succeeded"]);
        Ok(())
    }).await.unwrap();
    use wegent_project_coordination::{
        board_snapshot::repository::ProjectRow, cloud_projects::LOOP_ITEMS_COLUMNS,
        loop_item_pages::GitLabManagerStatus,
    };
    let p: ProjectRow = db
        .fetch_one(
            format!("SELECT {LOOP_ITEMS_COLUMNS} FROM loop_items WHERE loop_items.id='1001'"),
            (),
        )
        .await
        .unwrap();
    let ctx = brz_http_server::Context::current();
    let http = state.attachment_http.with_context(&ctx);
    let update = GitLabManagerStatus {
        item: "EXT-186",
        group: "101",
        previous: "in_progress",
        target: "in_review",
    };
    let sync = || update.sync(&http, &state.auth.jwt_key, db, &p, "Owner", 7);
    let start = provider.calls.load(Ordering::SeqCst);
    sync().await.unwrap();
    sync().await.unwrap();
    assert_eq!(provider.calls.load(Ordering::SeqCst), start + 3);
    for (group, previous) in [("102", "in_review"), ("101", "in_progress")] {
        let rejected = GitLabManagerStatus {
            group,
            previous,
            target: "completed",
            ..update
        };
        assert!(
            rejected
                .sync(&http, &state.auth.jwt_key, db, &p, "Owner", 7)
                .await
                .is_err()
        );
    }
    let after = project_issues::load(&issues, &project, "EXT-186", 7)
        .await
        .unwrap();
    assert_eq!(after.status, "in_review");
    assert_eq!(after.metadata.0["tags"], json!(["topic"]));
    assert_eq!(after.metadata.0["collaboration_group"]["id"], "101");
    dispatch_storage::verify_review_assignment(db).await;
    mysql.close().await;
    writer.close().await;
    reader.close().await;
}

#[path = "external_shadow_dispatch_tests.rs"]
mod dispatch_storage;
use dispatch_storage::check_dispatch_storage;

async fn verify_manager_handoff(
    db: &MysqlService,
    issue: &wegent_project_coordination::project_store::Node,
) {
    use wegent_project_coordination::{
        loop_item_executions::{
            manager_round_finished, manager_round_outcomes, manager_round_waiting,
        },
        project_group_access::{coordination_key, current_dispatch_id},
    };
    let device = json!({"dispatch_protocol_version":1});
    let server = json!({"dispatch_protocol_version":2});
    let mut local = json!({"dispatch_assignments":[{"assignee_type":"agent","status":"running"}]});
    assert!(
        !manager_round_finished(db, "1001", &issue.id, &local, &device)
            .await
            .unwrap()
    );
    local["dispatch_assignments"][0]["status"] = json!("completed");
    assert!(
        manager_round_finished(db, "1001", &issue.id, &local, &device)
            .await
            .unwrap()
    );
    let dispatch = current_dispatch_id(&issue.metadata.0).unwrap();
    let root = coordination_key("issue_coordination", &["1001", &issue.id, &dispatch]);
    let (Json(coord),): (Json<Value>,) = db
        .fetch_one(
            "SELECT metadata FROM project_chat_messages WHERE message_id=? AND status='active'",
            (root,),
        )
        .await
        .unwrap();
    assert_eq!(coord["assignment_key"], "key");
    let batch = coordination_key("manager_assignment", &["1001", &issue.id, &dispatch, "1"]);
    // Stand in for the two agents. Use persisted execution state for the manager's resume decision.
    db.execute("INSERT INTO loop_item_executions(id,loop_item_id,cloud_project_id,execution_scope,status,execution_payload) VALUES(2,'EXT-186','1001','member-1','running','{}')",()).await.unwrap();
    let data = json!({"activity_type":"manager_assignment","dispatch_id":dispatch,"coordination_round_id":"1","manager_runtime_task_id":"codex-queue-1-manager-initial","dispatch_assignments":[{"assignment_id":"review","execution_id":2,"assignee_type":"agent","assignee_id":"dev","agent_id":"dev","task_title":"verify","instructions":"长任务".repeat(9000)}]});
    db.execute("INSERT INTO project_chat_messages(message_id,project_id,task_id,status,metadata,content) VALUES(?,'1001','EXT-186','completed',?,'')",(batch.as_str(),Json(data.clone()))).await.unwrap();
    assert!(
        !manager_round_finished(db, "1001", &issue.id, &data, &server)
            .await
            .unwrap()
    );
    let member = json!({"dispatch_id":dispatch,"coordination_round_id":"1","assignment_index":0,
        "workflow_task_title":"verify","dispatch_role":"member","assignment_id":"review"});
    let body = wegent_project_coordination::project_execution::dispatch::assignment_instruction(
        db, "1001", &issue.id, "dev", &member,
    )
    .await
    .unwrap();
    assert!(body.ends_with(&"长任务".repeat(9000)));
    let report = "verified😀".repeat(7000);
    db.with_transaction(async |tx| {
        tx.execute(
            "UPDATE loop_item_executions SET status='completed' WHERE id=2",
            (),
        )
        .await?;
        wegent_project_coordination::project_store::save_member_result(
            tx, "1001", &issue.id, 2, &report,
        )
        .await
    })
    .await
    .unwrap();
    assert!(
        manager_round_finished(db, "1001", &issue.id, &data, &server)
            .await
            .unwrap()
    );
    let (waiting, results) = manager_round_outcomes(db, "1001", &issue.id, &batch)
        .await
        .unwrap();
    assert!(!waiting);
    assert_eq!(results[0]["executionId"], 2);
    assert_eq!(results[0]["result"], report);

    // Polling, board projection and manager admission must agree when the
    // asking turn is terminal but the underlying assignment is not.
    let mut pending = data;
    pending["dispatch_assignments"][0]["pending_reply"] =
        json!({"execution_id":2,"question_id":10});
    let verify = async |metadata: &Value, waiting: bool, id: i64, status: &str| {
        db.execute(
            "UPDATE project_chat_messages SET metadata=? WHERE message_id=?",
            (Json(metadata.clone()), batch.as_str()),
        )
        .await
        .unwrap();
        assert_eq!(
            manager_round_finished(db, "1001", &issue.id, metadata, &server)
                .await
                .unwrap(),
            !waiting
        );
        let (blocked, items) = manager_round_outcomes(db, "1001", &issue.id, &batch)
            .await
            .unwrap();
        assert_eq!(blocked, waiting);
        assert_eq!(
            manager_round_waiting(db, "1001", &issue.id, &batch)
                .await
                .unwrap(),
            waiting
        );
        assert_eq!(items[0]["executionId"], id);
        assert_eq!(items[0]["status"], status);
        if waiting {
            assert!(items[0].get("result").is_none());
        }
        items
    };
    verify(&pending, true, 2, "waiting_for_reply").await;
    db.execute("INSERT INTO loop_item_executions(id,loop_item_id,cloud_project_id,execution_scope,status,execution_payload)
        VALUES(3,'EXT-186','1001','comment:answer','running','{}')",()).await.unwrap();
    pending["dispatch_assignments"][0]
        .as_object_mut()
        .unwrap()
        .remove("pending_reply");
    pending["dispatch_assignments"][0]["continuation_execution_id"] = json!(3);
    verify(&pending, true, 3, "running").await;
    db.execute("UPDATE loop_item_executions SET status='completed',execution_payload=JSON_OBJECT('assignment_result','answer') WHERE id=3",()).await.unwrap();
    let results = verify(&pending, false, 3, "completed").await;
    assert_eq!(results[0]["result"], "answer");
}

async fn verify_question_audience(db: &MysqlService) {
    use wegent_project_coordination::{
        cloud_projects::members::mention_members_on, project_group_access::can_answer_on,
    };
    let recipients = std::collections::HashSet::from([7, 8]);
    let eligible = async |role: &str| {
        let members = mention_members_on(&mut &*db, 1001, Some(101), "direct", &recipients, role)
            .await
            .unwrap();
        members
            .keys()
            .copied()
            .collect::<std::collections::BTreeSet<_>>()
    };
    assert_eq!(eligible("Viewer").await, [7, 8].into());
    assert_eq!(eligible("Developer").await, [7].into());
    db.execute(
        "UPDATE resource_members SET role='Developer' WHERE id=3",
        (),
    )
    .await
    .unwrap();
    let users = eligible("Developer").await;
    assert_eq!(users, [7, 8].into());
    db.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,created_by_user_id,status,description,metadata,created_at,updated_at) VALUES
        ('leader','chat_agent','1001',7,'active','',JSON_OBJECT('visibility','private','wegent_team_id',5678),NOW(),NOW()),
        ('dev','chat_agent','1001',7,'active','',JSON_OBJECT('visibility','public'),NOW(),NOW())",()).await.unwrap();
    let group =
        json!({"leader":{"kind":"agent","id":"leader"},"members":[{"kind":"agent","id":"dev"}]});
    assert!(
        can_answer_on(&mut &*db, "1001", &group, "dev", &[7].into())
            .await
            .unwrap()
    );
    assert!(
        !can_answer_on(&mut &*db, "1001", &group, "dev", &users)
            .await
            .unwrap()
    );
    let mut legacy = group.clone();
    legacy["leader"]["id"] = json!(5678);
    assert!(
        !can_answer_on(&mut &*db, "1001", &legacy, "dev", &users)
            .await
            .unwrap()
    );
    db.execute(
        "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.visibility','public') WHERE id='leader'",
        (),
    )
    .await
    .unwrap();
    assert!(
        can_answer_on(&mut &*db, "1001", &group, "dev", &users)
            .await
            .unwrap()
    );
    assert!(
        can_answer_on(&mut &*db, "1001", &legacy, "dev", &users)
            .await
            .unwrap()
    );
}
