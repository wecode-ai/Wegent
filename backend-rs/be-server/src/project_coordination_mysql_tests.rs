//! Bindings use the real project permission query and row lock, not a fake lease store.
use super::*;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;

pub(crate) async fn seed(mysql: &MysqlService) {
    let integers = [
        "sequence_number",
        "next_item_number",
        "created_by_user_id",
        "updated_by_user_id",
        "assignee_user_id",
        "user_id",
        "added_by_user_id",
        "task_user_id",
        "assignee_team_id",
        "local_project_id",
        "backend_task_id",
        "linked_by_user_id",
        "size_bytes",
        "current_delivery_id",
        "version",
    ];
    let dates = [
        "start_at",
        "due_at",
        "created_at",
        "updated_at",
        "completed_at",
        "delivered_at",
        "deleted_at",
        "linked_at",
        "unlinked_at",
    ];
    let columns: Vec<_> = crate::cloud_projects::LOOP_ITEMS_COLUMNS
        .split(", ")
        .map(|field| {
            let name = field
                .split(" AS ")
                .next()
                .unwrap()
                .trim_start_matches("loop_items.");
            let kind = if name == "id" {
                "VARCHAR(64) PRIMARY KEY"
            } else if name == "metadata" {
                "JSON"
            } else if integers.contains(&name) {
                "BIGINT"
            } else if dates.contains(&name) {
                "DATETIME(6)"
            } else {
                "TEXT"
            };
            format!("{name} {kind}")
        })
        .collect();
    mysql
        .execute(
            format!(
                "CREATE TABLE loop_items ({}) ENGINE=InnoDB",
                columns.join(",")
            ),
            (),
        )
        .await
        .unwrap();
    mysql
        .execute("CREATE TABLE users (id INT PRIMARY KEY,is_active BOOL)", ())
        .await
        .unwrap();
    mysql.execute("CREATE TABLE kinds (id BIGINT PRIMARY KEY,user_id INT,name TEXT,kind VARCHAR(50),is_active BOOL,json JSON)",()).await.unwrap();
    mysql.execute("CREATE TABLE resource_members (id BIGINT PRIMARY KEY AUTO_INCREMENT,resource_type VARCHAR(50),resource_id BIGINT,entity_type VARCHAR(50),entity_id VARCHAR(100),status VARCHAR(50),role VARCHAR(50))",()).await.unwrap();
    mysql
        .execute(
            "INSERT INTO users VALUES (1,true),(7,true),(8,true),(9,true)",
            (),
        )
        .await
        .unwrap();
    mysql
        .execute(
            "INSERT INTO kinds VALUES (2001,1,'Space','CollaborationWorkspace',true,JSON_OBJECT())",
            (),
        )
        .await
        .unwrap();
    for project in ["1001", "1002"] {
        mysql.execute("INSERT INTO loop_items (id,resource_type,status,name,description,metadata,version,created_by_user_id) VALUES (?,'project','active','Project','Preserve shared content',JSON_OBJECT('membership_mode','inherit'),1,1)",(project,)).await.unwrap();
        mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role) VALUES ('CloudProject',?,'workspace','2001','approved','Owner')",(project,)).await.unwrap();
    }
    for (user, role) in [(7, "Developer"), (8, "Developer"), (9, "Viewer")] {
        mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role) VALUES ('Workspace',2001,'user',?,'approved',?)",(user.to_string(),role)).await.unwrap();
    }
}

async fn verify(mysql: &MysqlService) {
    seed(mysql).await;
    let initial = json!({"enabled":true,"expectedGeneration":null});
    let (a, b) = tokio::join!(
        persist_binding(mysql, None, 7, "1001", "101", "device-a", &initial),
        persist_binding(mysql, None, 8, "1001", "101", "device-b", &initial)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let (first, loser) = if let Ok(value) = a {
        (value, b.unwrap_err())
    } else {
        (b.unwrap(), a.unwrap_err())
    };
    assert_eq!(loser.status(), StatusCode::CONFLICT);
    let saved = store::get(mysql, "project", "1001").await.unwrap().unwrap();
    assert_eq!(saved.version, 2);
    assert_eq!(saved.description, "Preserve shared content");
    assert_eq!(saved.metadata.0["membership_mode"], "inherit");
    assert_eq!(saved.metadata.0[FIELD]["101"], first["binding"]);
    // A normal admission read succeeds, then a direct Viewer grant overrides inheritance.
    let (_, role) = crate::cloud_projects::authorized_project(mysql, 1001, 7)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(role, "Developer");
    assert_eq!(
        crate::background_jobs::project::authority::execution_priority(mysql, "1001", 7)
            .await
            .unwrap(),
        2
    );
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role) VALUES ('CloudProject',1001,'user','7','approved','Viewer')",()).await.unwrap();
    assert!(
        crate::background_jobs::project::authority::execution_priority(mysql, "1001", 7)
            .await
            .is_err()
    );
    let takeover =
        json!({"enabled":true,"expectedGeneration":first["binding"]["generation"],"takeover":true});
    let denied = persist_binding(mysql, None, 7, "1001", "101", "device-a", &takeover)
        .await
        .unwrap_err();
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        store::get(mysql, "project", "1001")
            .await
            .unwrap()
            .unwrap()
            .version,
        2
    );
    // A space administrator can stop another member, without assuming their identity.
    let stopped = persist_binding(
        mysql,
        None,
        1,
        "1001",
        "101",
        "device-admin",
        &json!({"enabled":false,"expectedGeneration":first["binding"]["generation"]}),
    )
    .await
    .unwrap();
    assert_eq!(stopped["binding"]["enabled"], false);
    assert_eq!(stopped["binding"]["updatedBy"], 1);
    assert_eq!(stopped["binding"]["userId"], first["binding"]["userId"]);
    assert_ne!(
        stopped["binding"]["generation"],
        first["binding"]["generation"]
    );
    assert_eq!(
        persist_binding(mysql, None, 9, "1002", "101", "viewer", &initial)
            .await
            .unwrap_err()
            .status(),
        StatusCode::FORBIDDEN
    );
    let other = persist_binding(mysql, None, 8, "1002", "101", "device-b", &initial)
        .await
        .unwrap();
    assert_ne!(
        other["binding"]["generation"],
        first["binding"]["generation"]
    );
    let owned = candidates::authorized(mysql, None, 8).await.unwrap();
    assert!(owned.iter().any(|row| row.id == "1002"));
    mysql
        .execute("UPDATE users SET is_active=false WHERE id=8", ())
        .await
        .unwrap();
    assert_eq!(
        persist_binding(
            mysql,
            None,
            8,
            "1002",
            "101",
            "device-b",
            &json!({"enabled":false,"expectedGeneration":other["binding"]["generation"]})
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
async fn execution_bindings_preserve_database_generated_columns() {
    with_schema(1, |mysql| async move {
        mysql.execute(
            "CREATE TABLE loop_items (
                id VARCHAR(64) PRIMARY KEY,
                resource_type VARCHAR(32) NOT NULL,
                public_id VARCHAR(64) NULL,
                project_key VARCHAR(64) NULL,
                storage_prefix VARCHAR(64) NULL,
                unique_public_id VARCHAR(64) GENERATED ALWAYS AS (NULLIF(public_id,'')) STORED UNIQUE,
                unique_project_key VARCHAR(64) GENERATED ALWAYS AS (NULLIF(project_key,'')) VIRTUAL UNIQUE,
                unique_storage_prefix VARCHAR(64) GENERATED ALWAYS AS (NULLIF(storage_prefix,'')) STORED UNIQUE
            ) ENGINE=InnoDB",
            (),
        ).await.unwrap();
        for values in [
            json!({"public_id":"binding","project_key":"project","storage_prefix":"prefix"}),
            json!({}),
            json!({}),
        ] {
            let id = mysql.with_transaction(async |tx| {
                store::insert(tx, "execution", values.clone()).await
            }).await.unwrap();
            let row: brz_mysql::MysqlRow = mysql.fetch_one(
                "SELECT public_id,unique_public_id,project_key,unique_project_key,storage_prefix,unique_storage_prefix FROM loop_items WHERE id=?",
                (id,),
            ).await.unwrap();
            for (source, generated) in [
                ("public_id", "unique_public_id"),
                ("project_key", "unique_project_key"),
                ("storage_prefix", "unique_storage_prefix"),
            ] {
                let expected = values[source].as_str().map(str::to_owned);
                assert_eq!(row.get::<String>(source).unwrap(), expected);
                assert_eq!(row.get::<String>(generated).unwrap(), expected);
            }
        }
        mysql.with_transaction(async |tx| {
            let values = json!({"id":"once","public_id":"once"});
            store::insert_once(tx, "execution", values.clone()).await?;
            store::insert_once(tx, "execution", values).await
        }).await.unwrap();
        let row: brz_mysql::MysqlRow = mysql.fetch_one(
            "SELECT COUNT(*) AS count FROM loop_items WHERE unique_public_id='once'", (),
        ).await.unwrap();
        assert_eq!(row.get_required::<i64>("count").unwrap(), 1);
    }).await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
async fn binding_cas_and_immediate_role_revocation_use_the_project_contract() {
    with_schema(4, |mysql| async move { verify(&mysql).await }).await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
async fn coordination_dispatch_is_atomic_idempotent_and_version_fenced() {
    with_schema(1, |mysql| async move {
        seed(&mysql).await;
        super::dispatch::verify_dispatch_transactions(&mysql).await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
async fn issue_mention_wakeups_are_atomic_deduplicated_and_recipient_owned() {
    with_schema(4, |mysql| async move {
        seed(&mysql).await;
        let first_recipient = (7, "1001", "issue");
        let second_recipient = (8, "1002", "other-issue");
        for (_, project, issue) in [first_recipient, second_recipient] {
            mysql
                .execute(
                    "INSERT INTO loop_items (id,resource_type,cloud_project_id) VALUES (?,'task',?)",
                    (issue, project),
                )
                .await
                .unwrap();
        }
        let first_mentions = tokio::sync::Barrier::new(2);
        let enqueue = async |(user, project, issue): (i64, &str, &str), comment: &str, first| {
            mysql
                .with_transaction(async |tx| {
                    store::locked(tx, "task", issue)
                        .await?
                        .ok_or(brz_mysql::MysqlError::RowNotFound)?;
                    if first {
                        first_mentions.wait().await;
                    }
                    crate::stand_in_issue_events::enqueue_mention_on(
                        tx, user, project, issue, comment,
                    )
                    .await
                })
                .await
                .unwrap();
        };
        // Both first-time recipients start with no inbox in the same index gap.
        let ((), ()) = tokio::join!(
            enqueue(first_recipient, "first", true),
            enqueue(second_recipient, "first", true)
        );
        enqueue(first_recipient, "first", false).await;
        let ((), ()) = tokio::join!(
            enqueue(first_recipient, "second", false),
            enqueue(first_recipient, "third", false)
        );
        let rollback: brz_mysql::MysqlResult<()> = mysql
            .with_transaction(async |tx| {
                crate::stand_in_issue_events::enqueue_mention_on(
                    tx,
                    7,
                    "1001",
                    "issue",
                    "rolled-back-comment",
                )
                .await?;
                Err(brz_mysql::MysqlError::RowNotFound)
            })
            .await;
        assert!(rollback.is_err());
        verify_mention_inbox(&mysql, first_recipient, 3).await;
        verify_mention_inbox(&mysql, second_recipient, 1).await;
        verify_independent_first_inboxes(&mysql).await;
        verify_stale_inbox_snapshot(&mysql).await;
    })
    .await;
}

async fn verify_independent_first_inboxes(mysql: &MysqlService) {
    mysql
        .execute("INSERT INTO users VALUES (10,true)", ())
        .await
        .unwrap();
    let (entered, admitted) = tokio::sync::oneshot::channel();
    let (release, released) = tokio::sync::oneshot::channel();
    let first = mysql.with_transaction(async |tx| {
        crate::stand_in_issue_events::enqueue_mention_on(tx, 9, "1001", "issue", "held").await?;
        entered.send(()).unwrap();
        released.await.unwrap();
        Ok(())
    });
    let independent = async {
        admitted.await.unwrap();
        let result = mysql
            .with_transaction(async |tx| {
                tx.execute("SET SESSION innodb_lock_wait_timeout=1", ())
                    .await?;
                let result = crate::stand_in_issue_events::enqueue_mention_on(
                    tx,
                    10,
                    "1002",
                    "other-issue",
                    "independent",
                )
                .await;
                tx.execute("SET SESSION innodb_lock_wait_timeout=50", ())
                    .await?;
                result
            })
            .await;
        release.send(()).unwrap();
        result
    };
    let (first, independent) = tokio::join!(first, independent);
    first.unwrap();
    independent.expect("a held first inbox must not block another recipient's first inbox");
}

async fn verify_stale_inbox_snapshot(mysql: &MysqlService) {
    mysql
        .execute("INSERT INTO users VALUES (11,true)", ())
        .await
        .unwrap();
    mysql
        .with_transaction(async |tx| {
            let _: (i64,) = tx.fetch_one("SELECT COUNT(*) FROM loop_items", ()).await?;
            mysql
                .with_transaction(async |peer| {
                    crate::stand_in_issue_events::enqueue_mention_on(
                        peer, 11, "1001", "issue", "first",
                    )
                    .await
                })
                .await?;
            crate::stand_in_issue_events::enqueue_mention_on(tx, 11, "1001", "issue", "first")
                .await?;
            crate::stand_in_issue_events::enqueue_mention_on(tx, 11, "1001", "issue", "second")
                .await
        })
        .await
        .unwrap();
    verify_mention_inbox(mysql, (11, "1001", "issue"), 2).await;
}

async fn verify_mention_inbox(
    mysql: &MysqlService,
    (user, project, issue): (i64, &str, &str),
    count: usize,
) {
    let inbox = store::get(
        mysql,
        "stand_in_issue_inbox",
        &format!("stand-in-inbox:{user}"),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(inbox.next_item_number, count as i64 + 1);
    let events: Vec<brz_mysql::MysqlRow> = mysql.fetch_all(
        "SELECT id, CAST(sort_order AS SIGNED) AS sequence, metadata FROM loop_items WHERE resource_type='stand_in_issue_event' AND parent_id=? AND user_id=? ORDER BY sort_order",
        (inbox.id.as_str(), user),
    ).await.unwrap();
    assert_eq!(events.len(), count);
    for (index, event) in events.iter().enumerate() {
        assert_eq!(
            event.get_required::<i64>("sequence").unwrap(),
            index as i64 + 1
        );
        let payload = event.get_required::<Json<Value>>("metadata").unwrap().0;
        assert_eq!(payload["projectId"], project);
        assert_eq!(payload["itemId"], issue);
        assert_ne!(payload["commentId"], "rolled-back-comment");
        let canonical = json!({"commentId":payload["commentId"],"itemId":payload["itemId"],"projectId":payload["projectId"]});
        let expected = crate::hex_sha256(
            format!(
                "stand-in:{user}:{}",
                wegent_python_compat::py_json::python_dumps(&canonical)
            )
            .as_bytes(),
        );
        assert_eq!(event.get_required::<String>("id").unwrap(), expected);
        if user == 7 && payload["commentId"] == "first" {
            // hashlib.sha256 of Python json.dumps(payload, sort_keys=True).
            assert_eq!(
                expected,
                "7403d5fe82dab1af8038a7b94f960b5b6d7a04f1d3ac43b1a2a16b9c237799d8"
            );
        }
    }
}

async fn with_schema<F, Fut>(capacity: u32, verify: F)
where
    F: FnOnce(MysqlService) -> Fut,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .expect("set disposable MySQL fixture address")
        .parse()
        .unwrap();
    assert!(
        address.ip().is_loopback(),
        "use a disposable loopback fixture"
    );
    let url = |name: &str| format!("mysql://root@{address}/{name}?ssl-mode=disabled");
    let admin = MysqlService::connect(&url("mysql")).await.unwrap();
    let name = format!("coordination_{}", notifications::uuid().replace('-', ""));
    admin
        .execute(
            format!("CREATE DATABASE {name} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"),
            (),
        )
        .await
        .unwrap();
    let mysql = MysqlService::connect_with_options(
        &url(&name),
        brz_mysql::MysqlServiceOptions::default().with_max_connections(capacity),
    )
    .await
    .unwrap();
    let outcome = tokio::spawn(verify(mysql)).await;
    admin
        .execute(format!("DROP DATABASE {name}"), ())
        .await
        .unwrap();
    outcome.unwrap();
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
async fn unchanged_catalog_does_not_wait_for_a_heartbeat_lock() {
    with_schema(
        2,
        crate::socketio::device_pull::verify_catalog_during_heartbeat,
    )
    .await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
async fn pull_candidate_selection_preserves_claim_time_revocation() {
    with_schema(1, |mysql| async move {
        seed(&mysql).await;
        crate::socketio::device_pull::verify_candidate_selection(mysql).await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
async fn exact_project_agent_reads_retain_team_grants_and_legacy_identity_priority() {
    use wegent_project_coordination::project_authority as authority;

    with_schema(1, |mysql| async move {
        seed(&mysql).await;
        mysql.execute(
            "CREATE TABLE namespace (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE, is_active BOOL)",
            (),
        ).await.unwrap();
        mysql.execute(
            "ALTER TABLE kinds ADD namespace VARCHAR(64) NOT NULL DEFAULT '',
                ADD created_at DATETIME(6), ADD updated_at DATETIME(6)",
            (),
        ).await.unwrap();
        mysql.execute(
            "INSERT INTO kinds (id,user_id,name,kind,is_active,json)
             VALUES (2010,7,'Team','Team',true,JSON_OBJECT())",
            (),
        ).await.unwrap();
        mysql.execute(
            "INSERT INTO loop_items (id,resource_type,cloud_project_id,status,metadata,created_by_user_id)
             VALUES ('agent-1','chat_agent','1001','active',JSON_OBJECT('wegent_team_id',2010,'authorization_version',1),7),
                    ('2010','chat_agent','1001','active',JSON_OBJECT('wegent_team_id',2010),7),
                    ('agent-2','chat_agent','1002','active',JSON_OBJECT('wegent_team_id',2010,'authorization_version',1),7)",
            (),
        ).await.unwrap();
        assert_eq!(groups::resolve_agent(&mysql, "1001", "2010").await.unwrap().id, "2010");
        assert!(authority::agent(&mysql, "1001", "agent-1", 7, true).await.is_ok());
        assert!(authority::agent(&mysql, "1002", "agent-2", 7, true).await.is_err());
        assert!(authority::agent(&mysql, "1002", "agent-1", 7, true).await.is_err());
        mysql.execute(
            "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role)
             VALUES ('Team',2010,'workspace','2001','approved','Developer')",
            (),
        ).await.unwrap();
        assert!(authority::agent(&mysql, "1002", "agent-2", 7, true).await.is_ok());
        mysql.execute("UPDATE resource_members SET status='pending' WHERE resource_type='Team' AND resource_id=2010", ()).await.unwrap();
        assert!(authority::agent(&mysql, "1001", "agent-1", 7, true).await.is_err());
        assert!(authority::agent(&mysql, "1001", "2010", 7, true).await.is_err());
        mysql.execute("UPDATE loop_items SET status='archived' WHERE id='2010'", ()).await.unwrap();
        assert_eq!(groups::resolve_agent(&mysql, "1001", "2010").await.unwrap().id, "agent-1");

        // A surviving project grant must not resurrect a withdrawn legacy installation.
        mysql.execute("INSERT INTO kinds (id,user_id,name,kind,namespace,is_active,json)
            VALUES (3010,7,'legacy-runner','Device','default',true,JSON_OBJECT())", ()).await.unwrap();
        mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,status,metadata,created_by_user_id)
            VALUES ('legacy','chat_agent','1001','active',JSON_OBJECT('device_id','legacy-runner'),7)", ()).await.unwrap();
        mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role)
            VALUES ('Device',3010,'project','1001','approved','Developer')", ()).await.unwrap();
        let access = authority::execution_access_on(&mut &mysql, "1001", 7).await.unwrap();
        let agent = authority::agent_execution_on(&mut &mysql, "1001", 2001, "legacy", 7).await.unwrap();
        let verify = async |allowed| {
            assert_eq!(authority::execution_environment_ids_on(&mut &mysql, "1001", "legacy").await.unwrap().contains(&3010), allowed);
            assert_eq!(authority::execution_device_on(&mut &mysql, &access, "legacy", agent.as_ref(), 3010).await.unwrap(), allowed);
        };
        verify(true).await;
        mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role)
            VALUES ('Device',3010,'workspace','2001','rejected','Developer')", ()).await.unwrap();
        verify(false).await;
        mysql.execute("UPDATE resource_members SET status='approved' WHERE resource_type='Device' AND resource_id=3010 AND entity_type='workspace'", ()).await.unwrap();
        verify(true).await;

        // Both projects share a workspace. Only one has an explicit v3 definition grant.
        mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,status,metadata,created_by_user_id)
            VALUES ('v3-p','chat_agent','1001','active',JSON_OBJECT('wegent_team_id',2010,'authorization_version',3),7),
                   ('v3-q','chat_agent','1002','active',JSON_OBJECT('wegent_team_id',2010,'authorization_version',3),7)", ()).await.unwrap();
        mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,status,role)
            VALUES ('Team',2010,'project','1001','approved','Developer')", ()).await.unwrap();
        let invited = authority::agent(&mysql, "1001", "v3-p", 7, true).await.unwrap();
        assert!(authority::team_for_agent(&mysql, &invited, 2010).await.is_ok());
        assert!(authority::agent(&mysql, "1002", "v3-q", 7, true).await.is_err());
        assert!(authority::agent(&mysql, "1001", "agent-1", 7, true).await.is_err());
        assert!(authority::agent_execution_on(&mut &mysql, "1001", 2001, "v3-p", 7).await.unwrap().is_some());
        mysql.execute("UPDATE resource_members SET status=IF(entity_type='project','pending','approved') WHERE resource_type='Team' AND resource_id=2010", ()).await.unwrap();
        assert!(authority::agent(&mysql, "1001", "v3-p", 7, true).await.is_err());
        assert!(authority::agent_execution_on(&mut &mysql, "1001", 2001, "v3-p", 7).await.is_err());
        assert!(authority::team_for_agent(&mysql, &invited, 2010).await.is_err());
        mysql.execute("UPDATE loop_items SET status='archived' WHERE id='agent-2'", ()).await.unwrap();
        assert!(authority::team(&mysql, "1002", 2010).await.is_err());
        assert!(authority::team_execution_on(&mut &mysql, "1002", 2001, 2010).await.is_err());
        assert!(authority::agent(&mysql, "1002", "v3-q", 7, true).await.is_err());
        assert!(authority::agent(&mysql, "1001", "agent-1", 7, true).await.is_ok());
        mysql.execute("DELETE FROM resource_members WHERE resource_type='Team' AND entity_type='project'", ()).await.unwrap();
        assert!(authority::agent(&mysql, "1001", "v3-p", 7, true).await.is_err());
    })
    .await;
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; explicitly run by backend Rust CI"]
async fn cross_project_parents_require_independent_access_and_an_acyclic_path() {
    use crate::issue_assignment::hierarchy::{require_parent, require_scope};

    with_schema(2, |mysql| async move {
        crate::assignments_fixture::seed(&mysql).await;
        mysql.execute(
            "INSERT INTO loop_items(id,resource_type,cloud_project_id,parent_id,description,metadata,status,created_at,updated_at)
             VALUES ('1002','project',NULL,NULL,'',JSON_OBJECT('default_issue_security','related'),'active',NOW(),NOW()),
                    ('1003','project',NULL,NULL,'',JSON_OBJECT('task_provider','github'),'active',NOW(),NOW()),
                    ('1004','project',NULL,NULL,'',JSON_OBJECT('task_provider','gitlab'),'active',NOW(),NOW()),
                    ('other','task','1002',NULL,'',JSON_OBJECT(),'pending',NOW(),NOW()),
                    ('child','task','1001','other','',JSON_OBJECT(),'pending',NOW(),NOW()),
                    ('leaf','task','1002','child','',JSON_OBJECT('security_level','open'),'pending',NOW(),NOW())", (),
        ).await.unwrap();
        mysql.execute(
            "INSERT INTO resource_members(id,resource_type,resource_id,entity_type,entity_id,user_id,role,status)
             VALUES (4,'CloudProject',1002,'workspace','101',7,'Owner','approved'),
                    (5,'CloudProject',1002,'user','8',7,'Developer','approved')", (),
        ).await.unwrap();
        mysql.with_transaction(async |tx| {
            assert_eq!(require_parent(tx, 7, "other", None).await.unwrap(), "related");
            let hidden = require_parent(tx, 8, "other", Some("issue-1")).await.unwrap_err();
            assert_eq!(hidden.status(), StatusCode::UNPROCESSABLE_ENTITY);
            let missing = require_parent(tx, 8, "missing", Some("issue-1")).await.unwrap_err();
            assert_eq!(hidden.body_json(), missing.body_json());
            // Exercise a chain deeper than the session limit with just two ancestors.
            tx.execute("SET SESSION cte_max_recursion_depth=1", ()).await?;
            assert_eq!(require_parent(tx, 8, "leaf", Some("issue-1")).await.unwrap(), "open");
            assert_eq!(require_parent(tx, 7, "leaf", Some("other")).await.unwrap_err().status(), StatusCode::UNPROCESSABLE_ENTITY);
            let (limit,): (i64,) = tx.fetch_one("SELECT CAST(@@SESSION.cte_max_recursion_depth AS SIGNED)", ()).await?;
            assert_eq!(limit, 1);
            tx.execute("SET SESSION cte_max_recursion_depth=DEFAULT", ()).await?;
            assert!(require_scope(&mut &mut *tx, "1001", Some("leaf")).await.is_err());
            assert!(require_scope(&mut &mut *tx, "1002", Some("leaf")).await.is_ok());
            assert!(require_scope(&mut &mut *tx, "1001", Some("missing")).await.is_err());
            assert!(require_scope(&mut &mut *tx, "1003", Some("GH-1")).await.is_ok());
            assert!(require_scope(&mut &mut *tx, "1004", Some("GL-1")).await.is_ok());
            Ok(())
        }).await.unwrap();

        mysql.execute(include_str!("../tests/fixtures/issue_executions.sql"), ()).await.unwrap();
        Box::pin(verify_parent_update(&mysql)).await;
        let children = hierarchy_detail(&mysql, 8, true).await;
        assert_eq!(children.len(), 1);
        assert_eq!(children[0]["id"], "leaf");
        assert_eq!(children[0]["parent_id"], "child");
        assert_eq!(children[0]["cloud_project_id"], "1002");
        assert_eq!(children[0]["can_edit"], true);
        assert!(!children[0].as_object().unwrap().contains_key("description"));
        assert_eq!(hierarchy_detail(&mysql, 7, true).await.len(), 2);
        assert!(hierarchy_detail(&mysql, 7, false).await.is_empty());
        mysql.execute("UPDATE resource_members SET status='rejected' WHERE id=5", ()).await.unwrap();
        assert!(hierarchy_detail(&mysql, 8, true).await.is_empty());

        // A simultaneous move cannot commit using a stale ancestor snapshot.
        mysql.with_transaction(async |tx| {
            tx.execute("UPDATE loop_items SET parent_id='issue-1' WHERE id='other'", ()).await?;
            mysql.with_transaction(async |other| {
                // The cycle is already known at child, before the locked ancestor.
                assert_eq!(require_parent(other, 7, "leaf", Some("child")).await.unwrap_err().status(), StatusCode::UNPROCESSABLE_ENTITY);
                assert_eq!(require_parent(other, 7, "leaf", Some("issue-1")).await.unwrap_err().status(), StatusCode::CONFLICT);
                Ok(())
            }).await
        }).await.unwrap();
    }).await;
}

async fn hierarchy_detail(
    mysql: &MysqlService,
    user: i32,
    session: bool,
) -> Vec<serde_json::Value> {
    use wegent_identity::user_reader::PublicUserReader;
    use wegent_project_coordination::{
        LoopItemReads,
        loop_tasks::{
            item_access::require_item_access, item_response::detail_values,
            loop_repository::LoopItemRepository,
        },
    };
    let item = LoopItemRepository::new(mysql)
        .get_task_item_entity("child")
        .await
        .unwrap()
        .unwrap();
    let actor = mysql
        .fetch_one(
            wegent_identity::auth::USER_BY_NAME_QUERY,
            (format!("assignment-e2e-{user}"),),
        )
        .await
        .unwrap();
    let access = require_item_access(mysql, &item, user).await.unwrap();
    let reads = LoopItemReads {
        mysql,
        user_reader: &PublicUserReader::new(mysql.clone()),
    };
    let detail = detail_values(
        &reads,
        item,
        &actor,
        &access.project_facts(1001, "private"),
        access.role.as_deref(),
        session,
    )
    .await
    .unwrap();
    detail
        .related_issues
        .into_iter()
        .map(|issue| serde_json::to_value(issue).unwrap())
        .collect()
}

async fn verify_parent_update(mysql: &MysqlService) {
    let state = crate::app_test_support::app(mysql.clone());
    let actor = mysql
        .fetch_one(
            wegent_identity::auth::USER_BY_NAME_QUERY,
            ("assignment-e2e-7",),
        )
        .await
        .unwrap();
    let board = crate::issue_assignment::board::Board {
        lookup: state.resource_lookup(),
        actor: &actor,
        project: 1001,
    };
    mysql
        .with_transaction(async |tx| {
            let schema = crate::issue_write_schema::LoopNodeSchema::load(tx).await?;
            let unlinked = board
                .update(
                    tx,
                    &state.user_reader,
                    "child",
                    1,
                    &json!({"parent_id":null}),
                    Some(&schema),
                )
                .await
                .unwrap();
            assert_eq!(unlinked.parent_id, None);
            assert_eq!(unlinked.version, 2);
            let linked = board
                .update(
                    tx,
                    &state.user_reader,
                    "child",
                    2,
                    &json!({"status":"pending","parent_id":"other"}),
                    Some(&schema),
                )
                .await
                .unwrap();
            assert_eq!(linked.parent_id.as_deref(), Some("other"));
            assert_eq!(linked.cloud_project_id, "1001");
            assert_eq!(linked.version, 3);
            let updated = board
                .update(
                    tx,
                    &state.user_reader,
                    "child",
                    linked.version,
                    &json!({"status":"in_progress","tags":["ready"]}),
                    Some(&schema),
                )
                .await
                .unwrap();
            assert_eq!(updated.tags, ["ready"]);
            let (event,): (brz_mysql::Json<serde_json::Value>,) = tx
                .fetch_one(
                    "SELECT metadata FROM loop_items WHERE cloud_project_id='1001'
                     AND resource_type='incoming_event' AND title='task.status_changed'",
                    (),
                )
                .await?;
            assert_eq!(event.0["payload"]["tags"], json!(updated.tags));
            Ok(())
        })
        .await
        .unwrap();
}

// This fixture owns one connection, so the session counter covers the entire batch.
pub(super) async fn selects(mysql: &MysqlService) -> u64 {
    let rows: Vec<brz_mysql::MysqlRow> = mysql
        .fetch_all("SHOW SESSION STATUS LIKE 'Com_select'", ())
        .await
        .unwrap();
    rows[0]
        .get_required::<String>("Value")
        .unwrap()
        .parse()
        .unwrap()
}

async fn poll(
    mysql: &MysqlService,
    redis: &RedisService,
    user: i32,
    expected_queries: u64,
) -> Vec<Value> {
    let before = selects(mysql).await;
    let result = own_bindings(mysql, Some(redis), user).await.unwrap();
    assert_eq!(selects(mysql).await - before, expected_queries);
    result["contexts"].as_array().unwrap().clone()
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL and Redis; explicitly run by backend Rust CI"]
async fn binding_candidate_cache_preserves_live_authority() {
    let endpoint: std::net::SocketAddr = std::env::var("WEGENT_TEST_REDIS_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(endpoint.ip().is_loopback());
    let redis = RedisService::single(endpoint.to_string()).await.unwrap();
    let other = RedisService::single(endpoint.to_string()).await.unwrap();
    with_schema(1, |mysql| async move {
        let first = verify_candidate_reads(&mysql, &redis, &other).await;
        verify_candidate_writes(&mysql, &redis, &other, first).await;
        verify_invalidation_recovery(&mysql, &redis).await;
    })
    .await;
}

async fn verify_candidate_reads(
    mysql: &MysqlService,
    redis: &RedisService,
    other: &RedisService,
) -> Value {
    use brz_redis::Redis;
    seed(mysql).await;
    redis
        .del_many([candidates::key(7), candidates::key(8)])
        .await
        .unwrap();
    assert!(poll(mysql, redis, 7, 1).await.is_empty());
    assert!(poll(mysql, other, 7, 0).await.is_empty());
    assert_day_ttl(redis, 7).await;
    let body = json!({"enabled":true,"expectedGeneration":null});
    let first = persist_binding(mysql, Some(redis), 7, "1001", "101", "a", &body)
        .await
        .unwrap();
    assert_eq!(
        poll(mysql, other, 7, 2).await[0]["binding"],
        first["binding"]
    );
    assert_eq!(poll(mysql, redis, 7, 1).await.len(), 1);
    assert_day_ttl(redis, 7).await;
    persist_binding(mysql, Some(redis), 7, "1002", "102", "a", &body)
        .await
        .unwrap();
    assert_eq!(poll(mysql, redis, 7, 2).await.len(), 2);
    assert_eq!(poll(mysql, other, 7, 1).await.len(), 2);
    verify_cached_access(mysql, redis).await;

    first
}

async fn verify_candidate_writes(
    mysql: &MysqlService,
    redis: &RedisService,
    other: &RedisService,
    first: Value,
) {
    use brz_redis::Redis;
    let key = candidates::key(8);
    let token: String = redis
        .eval(candidates::READ_OR_RESERVE, [key.as_str()], ["stale"])
        .await
        .unwrap();
    let input =
        json!({"enabled":true,"takeover":true,"expectedGeneration":first["binding"]["generation"]});
    let taken = persist_binding(mysql, Some(other), 8, "1001", "101", "b", &input)
        .await
        .unwrap();
    let published: i64 = redis
        .eval(candidates::PUBLISH, [key.as_str()], [token.as_str(), "[]"])
        .await
        .unwrap();
    assert_eq!(published, 0);
    assert!(!redis.exists(candidates::key(7)).await.unwrap());
    assert_eq!(
        poll(mysql, redis, 8, 2).await[0]["binding"],
        taken["binding"]
    );
    let change =
        json!({"enabled":true,"takeover":true,"expectedGeneration":taken["binding"]["generation"]});
    let changed = persist_binding(mysql, Some(other), 8, "1001", "101", "c", &change)
        .await
        .unwrap();
    assert_eq!(
        poll(mysql, redis, 8, 2).await[0]["binding"]["deviceId"],
        "c"
    );
    let stop = json!({"enabled":false,"expectedGeneration":changed["binding"]["generation"]});
    persist_binding(mysql, Some(other), 1, "1001", "101", "admin", &stop)
        .await
        .unwrap();
    assert!(poll(mysql, redis, 8, 1).await.is_empty());
    assert!(poll(mysql, redis, 8, 0).await.is_empty());

    // Simulate a lost DEL leaving a positive hint and a Redis read error.
    redis.set_ex(&key, 60, "[1001]").await.unwrap();
    assert!(poll(mysql, redis, 8, 1).await.is_empty());
    redis.del(&key).await.unwrap();
    let _: i64 = redis
        .eval(
            "return redis.call('LPUSH',KEYS[1],ARGV[1])",
            [key.as_str()],
            ["wrong-type"],
        )
        .await
        .unwrap();
    assert!(poll(mysql, redis, 8, 1).await.is_empty());
    redis
        .del_many([candidates::key(7), candidates::key(8)])
        .await
        .unwrap();
}

async fn verify_cached_access(mysql: &MysqlService, redis: &RedisService) {
    mysql
        .execute(
            "UPDATE resource_members SET role='Viewer' WHERE entity_type='user' AND entity_id='7'",
            (),
        )
        .await
        .unwrap();
    assert!(poll(mysql, redis, 7, 1).await.is_empty());
    mysql.execute("UPDATE resource_members SET role='Developer',status='removed' WHERE entity_type='user' AND entity_id='7'",()).await.unwrap();
    assert!(poll(mysql, redis, 7, 1).await.is_empty());
    mysql.execute("UPDATE resource_members SET status='approved' WHERE entity_type='user' AND entity_id='7'",()).await.unwrap();
    mysql
        .execute(
            "UPDATE loop_items SET deleted_at=UTC_TIMESTAMP() WHERE id='1002'",
            (),
        )
        .await
        .unwrap();
    let live = poll(mysql, redis, 7, 1).await;
    assert_eq!(live.len(), 1);
    assert_eq!(live[0]["projectId"], "1001");
}

async fn assert_day_ttl(redis: &RedisService, user: i64) {
    use brz_redis::Redis;
    let mut command = brz_redis::cmd("TTL");
    command.arg(candidates::key(user));
    let ttl: i64 = redis.command(command).await.unwrap();
    assert!((86340..=86400).contains(&ttl));
}

async fn verify_invalidation_recovery(mysql: &MysqlService, redis: &RedisService) {
    use brz_redis::Redis;
    assert!(poll(mysql, redis, 8, 1).await.is_empty());
    // The transaction commits while the writer has no Redis connection.
    let body = json!({"enabled":true,"expectedGeneration":null});
    persist_binding(mysql, None, 8, "1001", "103", "d", &body)
        .await
        .unwrap();
    assert!(redis.exists(candidates::key(8)).await.unwrap());
    verify_receipt_retention(mysql).await;
    candidates::recover(mysql, Some(redis)).await;
    assert_eq!(
        poll(mysql, redis, 8, 2).await[0]["binding"]["deviceId"],
        "d"
    );
    candidates::recover(mysql, Some(redis)).await;
    assert_eq!(poll(mysql, redis, 8, 1).await.len(), 1);
    redis.del(candidates::key(8)).await.unwrap();
    let before = selects(mysql).await;
    let (a, b) = tokio::join!(own_bindings(mysql, None, 7), own_bindings(mysql, None, 7));
    assert_eq!(a.unwrap(), b.unwrap());
    assert_eq!(selects(mysql).await - before, 3);
}

async fn verify_receipt_retention(mysql: &MysqlService) {
    // A stale fill may still have been published during the lease after commit.
    let recent = store::database_timestamp(Utc::now().naive_utc()) - chrono::Duration::hours(24);
    mysql
        .execute(
            "UPDATE loop_items SET created_at=? WHERE resource_type='coord_cache_invalidation'",
            (recent,),
        )
        .await
        .unwrap();
    let seeded = mysql
        .execute(
            "INSERT INTO loop_items(id,resource_type,metadata,created_at)
        SELECT 'expired',resource_type,metadata,created_at - INTERVAL 2 HOUR
        FROM loop_items WHERE resource_type='coord_cache_invalidation' LIMIT 1",
            (),
        )
        .await
        .unwrap();
    assert_eq!(seeded.rows_affected, 1);
    candidates::recover(mysql, None).await;
    let remaining: Vec<(String,)> = mysql
        .fetch_all(
            "SELECT id FROM loop_items WHERE resource_type='coord_cache_invalidation'",
            (),
        )
        .await
        .unwrap();
    assert_eq!(remaining.len(), 1);
    assert_ne!(remaining[0].0, "expired");
}
