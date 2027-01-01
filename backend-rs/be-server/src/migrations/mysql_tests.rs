//! Real MySQL migration checks use a newly created schema, never a developer DB.

use std::collections::BTreeSet;

use super::*;
use anyhow::{Result, ensure};
use brz_mysql::{FromMysqlRow, MysqlService, MysqlTransaction};
use wegent_database_migrations::test_support::{VERSION_TABLE, expected_tables, migrate};

#[derive(FromMysqlRow)]
struct Name {
    name: String,
}

#[path = "historical_tests.rs"]
mod historical;

#[path = "plugin_publication.rs"]
mod plugin_publication;

#[path = "project_check_signals.rs"]
mod project_check_signals;

#[path = "feedback_handoff.rs"]
mod feedback_handoff;

#[path = "../task_continuation_mysql_tests.rs"]
mod task_continuation;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn watchdog_distinguishes_private_work_from_empty_retries() -> Result<()> {
    isolated(async |mysql| {
        seed_collaboration(mysql).await?;
        crate::background_jobs::robot::verify_stall_guard(mysql).await
    })
    .await
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn human_round_tracks_the_latest_delivery_across_active_bindings() -> Result<()> {
    use serde_json::json;
    use wegent_project_coordination::loop_item_executions::{
        manager_round_finished, manager_round_outcomes,
    };

    isolated(async |mysql| {
        seed_collaboration(mysql).await?;
        mysql.execute(
            "INSERT INTO project_chat_messages(message_id,project_id,task_id,content,metadata)
             VALUES ('batch','1001','root','',JSON_OBJECT('dispatch_assignments',JSON_ARRAY(
                JSON_OBJECT('human_assignment_id','human-A'),JSON_OBJECT('human_assignment_id','human-a'))))",
            (),
        ).await?;
        mysql.execute(
            "INSERT INTO loop_items(id,resource_type,cloud_project_id,loop_item_id,description,metadata,created_at,updated_at)
             VALUES ('device1','execution','1001','root','',JSON_OBJECT('human_assignment_id','human-A'),NOW(),NOW()),
                    ('device2','execution','1001','root','',JSON_OBJECT('human_assignment_id','human-A'),NOW(),NOW())",
            (),
        ).await?;
        let (waiting, items) = manager_round_outcomes(mysql, "1001", "root", "batch").await?;
        assert!(waiting);
        assert_eq!(items[0]["status"], "running");
        assert_eq!(items[1]["status"], "queued");
        mysql.execute(
            "INSERT INTO loop_items(id,resource_type,loop_item_id,source_task_binding_id,status,description,delivered_at,created_at,updated_at)
             VALUES ('old','delivery','root','device1','delivered','',NOW() - INTERVAL 1 DAY,NOW(),NOW()),
                    ('new','delivery','root','device2','delivered','',NOW(),NOW(),NOW())",
            (),
        ).await?;
        let (waiting, items) = manager_round_outcomes(mysql, "1001", "root", "batch").await?;
        assert!(waiting);
        assert_eq!(items[0]["status"], "completed");
        assert_eq!(items[0]["deliveryId"], "new");
        assert_eq!(items[1]["status"], "queued");

        let server = json!({"dispatch_protocol_version": 2});
        let finished = async |entries| {
            let batch = json!({"dispatch_assignments": entries});
            manager_round_finished(mysql, "1001", "root", &batch, &server).await
        };
        let delivered = json!({"human_assignment_id": "human-A"});
        let pending = json!({"human_assignment_id": "human-a", "status":"completed"});
        assert!(!finished(json!([])).await?);
        assert!(finished(json!([delivered])).await?);
        assert!(!finished(json!([delivered, pending])).await?);
        assert!(!finished(json!([{"assignee_type":"agent","status":"completed"}])).await?);
        Ok(())
    }).await
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; uses an isolated schema"]
async fn issue_reply_projection_reauthorizes_the_exact_late_completion() -> Result<()> {
    isolated(async |mysql| {
        seed_collaboration(mysql).await?;
        // The projection rejects grants on query errors. Exercise the actual
        // permission SQL separately so a collation error cannot be mistaken
        // for a revoked grant, especially after the final scenario.
        let statement =
            wegent_project_coordination::cloud_projects::project_permission_statement(8, 1001);
        let access: Option<(i64, i64)> = mysql.fetch_optional(&statement, ()).await?;
        assert_eq!(access, Some((2001, 2)), "approved Developer");
        crate::socketio::project_chat_messages::verify_comment_receipt(mysql).await?;
        wegent_runtime_execution::runtime_projection::verify_public_reply(mysql).await?;
        let revoked: Option<(i64, i64)> = mysql.fetch_optional(&statement, ()).await?;
        assert_eq!(revoked, None, "revoked Developer");
        wegent_project_coordination::loop_item_executions::verify_revocation_scope(mysql).await?;
        crate::cloud_projects::issue_creation::tests::verify_legacy_project_creation(mysql).await?;
        Ok(())
    })
    .await
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; creates and drops an isolated migration_test_* schema"]
async fn fresh_schema_and_historical_upgrade_round_trip() -> Result<()> {
    isolated(verify).await
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; uses an isolated schema"]
async fn personal_assistant_native_models_respect_account_device_bindings() -> Result<()> {
    isolated(async |mysql| {
        upgrade(mysql).await?;
        crate::stand_in_account::verify_concurrent_initialization(mysql).await
    })
    .await
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; uses an isolated schema"]
async fn assistant_shares_preserve_cross_account_boundaries() -> Result<()> {
    isolated(async |mysql| {
        upgrade(mysql).await?;
        crate::assistant_shares::mysql_tests::verify(mysql).await
    })
    .await
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; uses an isolated schema"]
async fn deleted_templates_require_a_new_creation_identity() -> Result<()> {
    isolated(async |mysql| {
        seed_collaboration(mysql).await?;
        mysql.execute(
            "UPDATE users SET git_info=JSON_OBJECT(),created_at=NOW(),updated_at=NOW() WHERE id IN (7,8)",
            (),
        ).await?;
        crate::collaboration_templates::tests::verify_recreation(mysql).await
    })
    .await
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; uses an isolated schema"]
async fn collaboration_agent_access_is_scoped_to_the_active_owner() -> Result<()> {
    isolated(async |mysql| {
        seed_collaboration(mysql).await?;
        crate::collaboration_agent_access::tests::verify(mysql).await
    })
    .await
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; uses an isolated schema"]
async fn connector_authorization_resolves_an_alternate_published_slug() -> Result<()> {
    use wegent_connector_apps::{ConnectorAppAvailability, connector_app_availability};

    isolated(async |mysql| {
        upgrade(mysql).await?;
        crate::initialization::connectors(mysql).await?;
        mysql.execute(
            "UPDATE kinds SET name='published-ai-table', json=JSON_SET(json,'$.spec.mcpUrl','https://MCP-GW.DINGTALK.COM/oauth/server/aitable/') WHERE kind='ConnectorApp' AND namespace='system' AND user_id=0 AND name='dingtalk_aitable'",
            (),
        ).await?;
        assert!(matches!(
            connector_app_availability(mysql, "dingtalk_aitable", "user").await?,
            ConnectorAppAvailability::OAuth { slug } if slug == "published-ai-table"
        ));
        assert!(matches!(
            connector_app_availability(mysql, "dingtalk_sheet", "user").await?,
            ConnectorAppAvailability::OAuth { slug } if slug == "dingtalk_sheet"
        ));
        mysql.execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.spec.visibility','roles','$.spec.allowedRoles',JSON_ARRAY('admin')) WHERE kind='ConnectorApp' AND namespace='system' AND user_id=0 AND name='published-ai-table'",
            (),
        ).await?;
        assert!(matches!(
            connector_app_availability(mysql, "dingtalk_aitable", "user").await?,
            ConnectorAppAvailability::Unavailable
        ));
        mysql.execute(
            "UPDATE kinds SET json=JSON_SET(json,'$.spec.mcpUrl','https://mcp-gw.dingtalk.com/oauth/server/AITABLE','$.spec.visibility','all') WHERE kind='ConnectorApp' AND namespace='system' AND user_id=0 AND name='published-ai-table'",
            (),
        ).await?;
        assert!(matches!(
            connector_app_availability(mysql, "dingtalk_aitable", "user").await?,
            ConnectorAppAvailability::Missing
        ));
        Ok(())
    })
    .await
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; creates an isolated migration_test_* schema"]
async fn production_migration_check_reports_missing_stale_and_current_revisions() -> Result<()> {
    isolated(async |mysql| {
        let missing = check(mysql).await.unwrap_err();
        assert!(missing.to_string().contains("current={}"));

        mysql.execute(VERSION_TABLE, ()).await?;
        mysql
            .execute("INSERT INTO alembic_version VALUES ('stale_revision')", ())
            .await?;
        let stale = check(mysql).await.unwrap_err();
        assert!(stale.to_string().contains("stale_revision"));

        let head = graph::Graph::load()?.head;
        mysql
            .execute(
                "UPDATE alembic_version SET version_num = ?",
                (head.as_str(),),
            )
            .await?;
        check(mysql).await?;

        mysql.execute("DROP TABLE alembic_version", ()).await?;
        mysql
            .execute("CREATE TABLE revision_data (version_num VARCHAR(32))", ())
            .await?;
        mysql
            .execute(
                "CREATE VIEW alembic_version AS SELECT version_num FROM revision_data",
                (),
            )
            .await?;
        mysql.execute("DROP TABLE revision_data", ()).await?;
        let invalid_view = check(mysql).await.unwrap_err();
        assert_eq!(
            invalid_view
                .downcast_ref::<brz_mysql::MysqlError>()
                .and_then(brz_mysql::MysqlError::database_code),
            Some(1356)
        );
        Ok(())
    })
    .await
}

pub(crate) async fn isolated(test: impl AsyncFnOnce(&MysqlService) -> Result<()>) -> Result<()> {
    // Share the existing service without multiplying simultaneous DDL workloads.
    static DATABASE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = DATABASE.acquire().await?;
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")?;
    ensure!(
        address.starts_with("127.0.0.1:"),
        "test fixture must use loopback"
    );
    let admin = super::connect(&format!("mysql://root@{address}/mysql?ssl-mode=disabled")).unwrap();
    let schema = format!(
        "migration_test_{}",
        wegent_database_migrations::test_support::uuid().replace('-', "")
    );
    admin
        .with_transaction(async |tx| {
            tx.execute(
                format!(
                    "CREATE DATABASE {schema} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
                ),
                (),
            )
            .await?;
            Ok(())
        })
        .await?;
    let mysql = super::connect(&format!(
        "mysql://root@{address}/{schema}?ssl-mode=disabled"
    ))
    .unwrap();
    let outcome = test(&mysql).await;
    mysql.close().await;
    admin
        .with_transaction(async |tx| {
            tx.execute(format!("DROP DATABASE {schema}"), ()).await?;
            Ok(())
        })
        .await?;
    outcome
}

async fn verify_tables(mysql: &MysqlService) -> Result<()> {
    let tables: Vec<Name> = mysql.fetch_all("SELECT CAST(TABLE_NAME AS CHAR) AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()", ()).await?;
    let tables: BTreeSet<_> = tables.into_iter().map(|row| row.name).collect();
    assert_eq!(tables, expected_tables()?);
    assert!(!tables.contains("plugin_local_sync_operations"));
    assert!(!tables.contains("plugin_sync_outbox"));
    Ok(())
}

async fn verify_status_index(mysql: &MysqlService) -> Result<()> {
    const PARENT: &str = "e58a37b2904c";
    const INDEXES: &str =
        "SELECT CAST(INDEX_NAME AS CHAR) AS name FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='loop_items' AND COLUMN_NAME='status'
        AND SEQ_IN_INDEX=1";
    // Roll back the untouched bootstrap schema before installing custom indexes.
    downgrade(mysql, PARENT).await?;
    let names: Vec<Name> = mysql.fetch_all(INDEXES, ()).await?;
    assert_eq!(names.len(), 1);
    assert_eq!(names[0].name, "ix_loop_items_status");
    upgrade(mysql).await?;

    // MySQL ignores trailing spaces in string comparisons. Only exact markers
    // belong to this migration, even if a pre-existing comment looks similar.
    mysql
        .execute(
            "ALTER TABLE loop_items DROP INDEX idx_loop_items_status,
         ADD INDEX idx_loop_items_status (status) COMMENT 'a48dce2fe173:added '",
            (),
        )
        .await?;
    downgrade(mysql, PARENT).await?;
    upgrade(mysql).await?;
    downgrade(mysql, PARENT).await?;
    let names: Vec<Name> = mysql.fetch_all(INDEXES, ()).await?;
    assert_eq!(names.len(), 1);
    assert_eq!(names[0].name, "idx_loop_items_status");

    mysql
        .execute(
            "ALTER TABLE loop_items DROP INDEX idx_loop_items_status,
             ADD INDEX ix_loop_items_status (status)",
            (),
        )
        .await?;
    for original in [Some("ix_loop_items_status"), None] {
        upgrade(mysql).await?;
        let names: Vec<Name> = mysql.fetch_all(INDEXES, ()).await?;
        assert_eq!(names.len(), 1);
        assert_eq!(names[0].name, "idx_loop_items_status");
        downgrade(mysql, PARENT).await?;
        let names: Vec<Name> = mysql.fetch_all(INDEXES, ()).await?;
        assert_eq!(
            names
                .iter()
                .map(|row| row.name.as_str())
                .collect::<Vec<_>>(),
            original.as_slice()
        );
        if original.is_some() {
            mysql
                .execute("DROP INDEX ix_loop_items_status ON loop_items", ())
                .await?;
        }
    }
    upgrade(mysql).await
}

async fn verify(mysql: &MysqlService) -> Result<()> {
    upgrade(mysql).await?;
    check(mysql).await?;
    verify_tables(mysql).await?;
    verify_status_index(mysql).await?;
    upgrade(mysql).await?;
    // Exercise JSON/permission, plugin-publication, merge, notification and transcript migrations.
    downgrade(mysql, "d47dd270f4b6").await?;
    upgrade(mysql).await?;
    check(mysql).await?;
    verify_tables(mysql).await?;
    verify_initialization(mysql).await?;
    verify_permission_data(mysql).await?;
    crate::socketio::issue_timestamp_tests::verify(mysql).await?;
    crate::socketio::project_chat_messages::verify_source_resolution(mysql).await?;
    crate::background_jobs::robot::authority::verify_revocation_sweep(mysql).await?;
    crate::background_jobs::robot::verify_issue_activity_projection(mysql).await?;
    crate::socketio::verify_reconnect_projection(mysql).await?;
    crate::socketio::verify_late_human_reply_projection(mysql).await?;
    crate::stand_in_issue_events::verify_mentions(mysql).await?;
    crate::assistant_messages::verify_mysql(mysql).await?;
    crate::stand_in_account::verify_concurrent_initialization(mysql).await?;
    Ok(())
}

async fn verify_initialization(mysql: &MysqlService) -> Result<()> {
    use brz_mysql::Json;
    use serde_json::{Value, json};
    crate::initialization::yaml(mysql).await?;
    verify_connector_failure_recovery(mysql).await?;
    crate::initialization::connectors(mysql).await?;
    verify_connector_initialization(mysql).await?;
    #[derive(FromMysqlRow)]
    struct Count {
        n: i64,
    }
    let count:Count=mysql.fetch_one("SELECT COUNT(*) AS n FROM kinds WHERE kind='Skill' AND user_id=0 AND namespace='default' AND is_active=1",()).await?;
    let skill_dirs = std::fs::read_dir(crate::initialization::resource_directory().join("skills"))?
        .filter_map(std::result::Result::ok)
        .filter(|p| p.path().join("SKILL.md").is_file())
        .count();
    assert_eq!(
        count.n, skill_dirs as i64,
        "every bundled Skill must initialize successfully"
    );
    #[derive(FromMysqlRow)]
    struct Config {
        value: String,
    }
    let config:Config=mysql.fetch_one("SELECT config_value AS value FROM system_configs WHERE config_key='admin_password_initialized'",()).await?;
    assert_eq!(
        serde_json::from_str::<Value>(&config.value)?,
        json!({"completed":false})
    );
    #[derive(FromMysqlRow)]
    struct Skill {
        payload: Json<Value>,
        package_bytes: Vec<u8>,
    }
    let before:Skill=mysql.fetch_one("SELECT k.json AS payload,b.binary_data AS package_bytes FROM kinds k JOIN skill_binaries b ON b.kind_id=k.id WHERE k.user_id=0 AND k.namespace='default' AND k.kind='Skill' AND k.name='wegent-knowledge'",()).await?;
    assert!(before.payload.0["spec"]["mcpServers"].is_object());
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(&before.package_bytes))?;
    use std::io::Read;
    let mut text = String::new();
    archive
        .by_name("wegent-knowledge/SKILL.md")?
        .read_to_string(&mut text)?;
    assert!(!text.contains("mcpServers"));
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.testUserEdit',true) WHERE kind='Shell' AND name='Codex' AND user_id=0 AND namespace='default'",()).await?;
    crate::initialization::yaml(mysql).await?;
    #[derive(FromMysqlRow)]
    struct Payload {
        payload: Json<Value>,
    }
    let shell:Payload=mysql.fetch_one("SELECT json AS payload FROM kinds WHERE kind='Shell' AND name='Codex' AND user_id=0 AND namespace='default' LIMIT 1",()).await?;
    assert_eq!(shell.payload.0["spec"]["testUserEdit"], json!(true));
    let after:Skill=mysql.fetch_one("SELECT k.json AS payload,b.binary_data AS package_bytes FROM kinds k JOIN skill_binaries b ON b.kind_id=k.id WHERE k.user_id=0 AND k.namespace='default' AND k.kind='Skill' AND k.name='wegent-knowledge'",()).await?;
    assert_eq!(before.payload.0, after.payload.0);
    assert_eq!(before.package_bytes, after.package_bytes);
    Ok(())
}

async fn verify_connector_initialization(mysql: &MysqlService) -> Result<()> {
    use brz_mysql::Json;
    use serde_json::{Value, json};
    #[derive(FromMysqlRow)]
    struct App {
        name: String,
        payload: Json<Value>,
    }
    let read = async || -> Result<Vec<App>> {
        Ok(mysql.fetch_all("SELECT name,json AS payload FROM kinds WHERE kind='ConnectorApp' AND namespace='system' AND user_id=0 ORDER BY name", ()).await?)
    };
    let before = read().await?;
    assert_eq!(before.len(), 4);
    for app in &before {
        assert_eq!(app.payload.0["spec"]["enabled"], true);
        assert_eq!(app.payload.0["spec"]["authType"], "oauth2");
        assert_eq!(app.payload.0["spec"]["toolLoadingMode"], "lazy");
    }
    crate::initialization::verify_admin_edits_during_backfill(mysql).await?;
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.enabled',false,'$.spec.toolLoadingMode','static','$.spec.keywords',JSON_ARRAY('custom')) WHERE kind='ConnectorApp' AND namespace='system' AND user_id=0 AND name='dingtalk_docs'", ()).await?;
    crate::initialization::connectors(mysql).await?;
    let after = read().await?;
    assert_eq!(after.len(), 4);
    let docs = after
        .iter()
        .find(|app| app.name == "dingtalk_docs")
        .unwrap();
    assert_eq!(docs.payload.0["spec"]["enabled"], false);
    assert_eq!(docs.payload.0["spec"]["toolLoadingMode"], "static");
    assert_eq!(docs.payload.0["spec"]["keywords"], json!(["custom"]));
    mysql.execute("DELETE FROM kinds WHERE kind='ConnectorApp' AND namespace='system' AND user_id=0 AND name='dingtalk_docs'", ()).await?;
    crate::initialization::connectors(mysql).await?;
    let deleted = read().await?;
    assert_eq!(deleted.len(), 3);
    assert!(deleted.iter().all(|app| app.name != "dingtalk_docs"));
    // A new bootstrap still scopes catalog identity to the system owner.
    mysql
        .execute(
            "DELETE FROM system_configs WHERE config_key='builtin_connector_apps_initialized'",
            (),
        )
        .await?;
    mysql.execute("INSERT INTO kinds (kind,name,namespace,user_id,json,is_active,created_at,updated_at) VALUES ('ConnectorApp','dingtalk_docs','system',7,?,1,NOW(),NOW())", (Json(json!({"spec":{"mcpUrl":"https://foreign.example/mcp"}})),)).await?;
    crate::initialization::connectors(mysql).await?;
    let restored = read().await?;
    assert_eq!(restored.len(), 4);
    let docs = restored
        .iter()
        .find(|app| app.name == "dingtalk_docs")
        .unwrap();
    assert_eq!(docs.payload.0["spec"]["enabled"], true);
    assert_eq!(docs.payload.0["spec"]["toolLoadingMode"], "lazy");
    Ok(())
}

async fn verify_connector_failure_recovery(mysql: &MysqlService) -> Result<()> {
    #[derive(FromMysqlRow)]
    struct Count {
        n: i64,
    }
    // Fail the third app after two inserts to verify the production rollback.
    mysql.execute("CREATE TRIGGER reject_builtin_connector BEFORE INSERT ON kinds FOR EACH ROW BEGIN IF NEW.kind='ConnectorApp' AND NEW.name='dingtalk_aitable' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test connector publication failure'; END IF; END", ()).await?;
    assert!(crate::initialization::connectors(mysql).await.is_err());
    let count: Count = mysql.fetch_one("SELECT COUNT(*) AS n FROM kinds WHERE kind='ConnectorApp' AND namespace='system' AND user_id=0", ()).await?;
    assert_eq!(count.n, 0);
    let marker: Count = mysql.fetch_one("SELECT COUNT(*) AS n FROM system_configs WHERE config_key='builtin_connector_apps_initialized'", ()).await?;
    assert_eq!(marker.n, 0);
    mysql
        .execute("DROP TRIGGER reject_builtin_connector", ())
        .await?;
    crate::initialization::verify_concurrent_completion(mysql).await?;
    let marker: Count = mysql.fetch_one("SELECT COUNT(*) AS n FROM system_configs WHERE config_key='builtin_connector_apps_initialized' AND JSON_EXTRACT(config_value,'$.completed')=true", ()).await?;
    assert_eq!(marker.n, 1);
    Ok(())
}

async fn verify_permission_data(mysql: &MysqlService) -> Result<()> {
    use brz_mysql::Json;
    use serde_json::{Value, json};
    mysql.execute("INSERT INTO loop_items (id,resource_type,description,metadata,created_at,updated_at) VALUES ('101','project','',?,NOW(),NOW())",(Json(json!({"visibility":"public_restricted","default_issue_security":"open"})),)).await?;
    for (id, metadata) in [
        ("102", json!({})),
        ("103", json!({"security_level":"private"})),
    ] {
        mysql.execute("INSERT INTO loop_items (id,resource_type,cloud_project_id,description,metadata,created_at,updated_at) VALUES (?,'task','101','',?,NOW(),NOW())",(id,Json(metadata))).await?;
    }
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,role,status,user_id,requested_at,created_at,updated_at) VALUES ('CloudProject',101,'user','7','Reporter','pending',7,NOW(),NOW(),NOW())",()).await?;
    mysql
        .with_transaction(async |tx| {
            wegent_database_migrations::test_support::project_permissions(tx, false).await
        })
        .await?;
    #[derive(FromMysqlRow)]
    struct Item {
        id: String,
        payload: Json<Value>,
    }
    let nodes:Vec<Item>=mysql.fetch_all("SELECT id,metadata AS payload FROM loop_items WHERE id IN ('101','102','103') ORDER BY id",()).await?;
    assert_eq!(
        nodes.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        ["101", "102", "103"]
    );
    assert!(nodes[0].payload.0.get("visibility").is_none());
    assert_eq!(
        nodes[0].payload.0["default_issue_security"],
        json!("related")
    );
    assert_eq!(nodes[1].payload.0["security_level"], json!("related"));
    assert_eq!(nodes[2].payload.0["security_level"], json!("private"));
    #[derive(FromMysqlRow)]
    struct Member {
        role: String,
        status: String,
    }
    let member:Member=mysql.fetch_one("SELECT role,status FROM resource_members WHERE resource_type='CloudProject' AND resource_id=101 AND entity_type='user' AND entity_id='7'",()).await?;
    assert_eq!(
        (member.role.as_str(), member.status.as_str()),
        ("Viewer", "pending")
    );
    let grant:Member=mysql.fetch_one("SELECT role,status FROM resource_members WHERE resource_type='CloudProject' AND resource_id=101 AND entity_type='authenticated_users' AND entity_id='*'",()).await?;
    assert_eq!(
        (grant.role.as_str(), grant.status.as_str()),
        ("Viewer", "approved")
    );
    mysql
        .with_transaction(async |tx| {
            wegent_database_migrations::test_support::project_permissions(tx, true).await
        })
        .await?;
    let nodes:Vec<Item>=mysql.fetch_all("SELECT id,metadata AS payload FROM loop_items WHERE id IN ('101','102','103') ORDER BY id",()).await?;
    assert_eq!(
        nodes[0].payload.0,
        json!({"visibility":"public_restricted","default_issue_security":"open"})
    );
    assert_eq!(nodes[1].payload.0, json!({}));
    assert_eq!(nodes[2].payload.0, json!({"security_level":"private"}));
    let member:Member=mysql.fetch_one("SELECT role,status FROM resource_members WHERE resource_type='CloudProject' AND resource_id=101 AND entity_type='user' AND entity_id='7'",()).await?;
    assert_eq!(
        (member.role.as_str(), member.status.as_str()),
        ("Reporter", "pending")
    );
    #[derive(FromMysqlRow)]
    struct Count {
        n: i64,
    }
    let grants:Count=mysql.fetch_one("SELECT COUNT(*) AS n FROM resource_members WHERE resource_type='CloudProject' AND resource_id=101 AND entity_type='authenticated_users' AND entity_id='*'",()).await?;
    assert_eq!(grants.n, 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; uses an isolated schema"]
async fn replacing_a_legacy_assignment_revokes_only_its_live_managers() -> Result<()> {
    isolated(verify_replaced_assignment).await
}

async fn verify_replaced_assignment(mysql: &MysqlService) -> Result<()> {
    use crate::background_jobs::project::{groups, store};
    use wegent_project_coordination::loop_item_executions::REVOCATION_NOTE_PREFIX;

    seed_collaboration(mysql).await?;
    let scope = groups::manual_scope("root", "old");
    let other = seed_legacy_managers(mysql, &scope).await?;
    // The automation scope can also contain an unrelated dispatch for this Issue.
    mysql.execute(
        "INSERT INTO loop_item_executions(loop_item_id,cloud_project_id,execution_scope,status,
             execution_payload,error_message,execution_note)
         SELECT loop_item_id,cloud_project_id,'project_robot:root','queued',execution_payload,'','prior'
         FROM loop_item_executions WHERE execution_scope=? AND status IN ('queued','running') ORDER BY id",
        (scope.as_str(),),
    ).await?;
    let peer = project_mysql(mysql).await?;
    let result = mysql
        .with_transaction_options(store::automation_write_options(), async |tx| {
            let issue = store::locked(tx, "task", "root").await?.unwrap();
            assert!(
                groups::replace_dispatch_on(tx, "1001", "root", &issue.metadata.0, Some("new"), None)
                    .await?
            );
            tx.execute("SET SESSION innodb_lock_wait_timeout=1", ()).await?;
            peer.with_transaction_options(store::automation_write_options(), async |independent| {
                let (id,): (i64,) = independent
                    .fetch_one(
                        "SELECT id FROM loop_item_executions WHERE id=? FOR UPDATE NOWAIT",
                        (other,),
                    )
                    .await?;
                assert_eq!(id, other);
                // The neighbor also needs to insert its new scope/status index entry.
                independent.execute("SET SESSION innodb_lock_wait_timeout=1", ()).await?;
                let change = independent.execute(
                    "UPDATE loop_item_executions SET status='cancelled' WHERE id=? AND status='pending_approval'",
                    (other,),
                ).await?;
                assert_eq!(change.rows_affected, 1);
                // Exercise the opposite direction while the next scope is locked.
                // The new assignment has no predecessor to find or lock.
                verify_fresh_assignment(tx, &issue).await?;
                Ok(())
            })
            .await
        })
        .await;
    peer.close().await;
    result?;
    let rows: Vec<(String, String, i64, i64)> = mysql
        .fetch_all(
            "SELECT status,execution_note,version,
                    cancel_requested_at='2026-01-01 00:00:00' AS unchanged
             FROM loop_item_executions WHERE execution_scope=? ORDER BY id",
            (scope.as_str(),),
        )
        .await?;
    let revoked = format!("{REVOCATION_NOTE_PREFIX}issue_assignment_changed");
    let cancelled = ("cancelled".to_owned(), revoked.clone(), 2, 1);
    let mut expected = vec![
        cancelled.clone(),
        ("cancel_requested".into(), revoked.clone(), 2, 0),
        ("cancel_requested".into(), revoked, 2, 1),
        ("running".into(), "prior".into(), 1, 1),
        ("completed".into(), "prior".into(), 1, 1),
    ];
    expected.extend(std::iter::repeat_n(cancelled, 32));
    assert_eq!(rows, expected);
    let auto: Vec<(String, i64)> = mysql.fetch_all(
        "SELECT status,version FROM loop_item_executions WHERE execution_scope='project_robot:root' ORDER BY id",
        (),
    ).await?;
    assert_eq!(
        auto,
        vec![
            ("cancelled".into(), 2),
            ("cancelled".into(), 2),
            ("queued".into(), 1)
        ]
    );
    Ok(())
}

async fn verify_fresh_assignment(
    tx: &mut impl MysqlTransaction,
    issue: &crate::background_jobs::project::store::Node,
) -> brz_mysql::MysqlResult<()> {
    use crate::background_jobs::project::{groups, queue};
    use serde_json::json;

    let scope = groups::manual_scope("root", "replacement");
    let plan = queue::Admission {
        owner: 7,
        assigner: 7,
        agent_id: "manager".into(),
        team_id: 0,
        environment: "local".into(),
        device_id: "test".into(),
        context: json!({"assignment_key":"replacement","dispatch_kind":"collaboration_group"}),
        runtime_selection: json!({"executor_kind":"collaboration_group_dispatch"}),
        config: json!({}),
        requires_approval: true,
        waiting_runtime: false,
    };
    let execution =
        queue::enqueue_intent_on(tx, issue, None, queue::IntentScope::Fresh(&scope), &plan).await?;
    let row: (String, String, i64, i64) = tx.fetch_one(
        "SELECT execution_scope,status,attempt_no,previous_execution_id FROM loop_item_executions WHERE id=?",
        (execution.id,),
    ).await?;
    assert_eq!(row, (scope, "pending_approval".into(), 1, 0));
    Ok(())
}

async fn seed_legacy_managers(mysql: &MysqlService, scope: &str) -> Result<i64> {
    use serde_json::json;
    use wegent_backend_persistence::sql_support::StatementArg::Str;

    let metadata = json!({
        "collaboration_group":{"id":"101"},
        "collaboration_group_assignment_key":"old"
    });
    mysql
        .execute(
            "UPDATE loop_items SET metadata=? WHERE id='root'",
            (metadata.to_string(),),
        )
        .await?;
    // Older retries left multiple live managers, even before a terminal attempt.
    let intent = |key: &str| {
        json!({"origin_context":{
            "dispatch_kind":"collaboration_group", "assignment_key":key,
            "collaboration_group":{"id":"101"}, "collaboration_group_id":"101"
        }})
        .to_string()
    };
    let (old, other) = (intent("old"), intent("other"));
    let states = [
        ("queued", &old),
        ("running", &old),
        ("cancel_requested", &old),
        ("running", &other),
        ("completed", &old),
    ];
    let mut values = Vec::new();
    let mut args = Vec::new();
    let pending = std::iter::repeat_n(("pending_approval", &old), 32);
    for (state, payload) in states.into_iter().chain(pending) {
        values.push("('root','1001',?,?,?,'','prior','2026-01-01 00:00:00')");
        args.extend([Str(scope.into()), Str(state.into()), Str(payload.clone())]);
        // Interleave primary keys densely enough to expose a cross-project scan.
        if state == "pending_approval" {
            values.push(
                "('other','1002','peer','pending_approval','{}','','','2026-01-01 00:00:00')",
            );
        }
    }
    let insert = format!(
        "INSERT INTO loop_item_executions(
             loop_item_id,cloud_project_id,execution_scope,status,
             execution_payload,error_message,execution_note,cancel_requested_at
         ) VALUES {}",
        values.join(",")
    );
    mysql.execute(insert, args).await?;
    let (id,): (i64,) = mysql
        .fetch_one(
            "SELECT id FROM loop_item_executions WHERE execution_scope='peer' ORDER BY id LIMIT 1",
            (),
        )
        .await?;
    Ok(id)
}

async fn project_mysql(mysql: &MysqlService) -> Result<MysqlService> {
    // The migration connection is deliberately single-writer. Real project
    // dispatch compiles the runtime profile on a separate connection, and
    // the concurrent receipt tests need independent writer transactions.
    let (schema,): (String,) = mysql.fetch_one("SELECT DATABASE()", ()).await?;
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")?;
    let service = MysqlService::connect_lazy_with_options(
        &format!("mysql://root@{address}/{schema}?ssl-mode=disabled"),
        crate::startup::mysql::pool_options().with_max_connections(3),
    )?;
    Ok(service)
}

/// Exercise collaboration writes against the checked-in deployment schema.
pub(crate) async fn seed_collaboration(mysql: &MysqlService) -> Result<()> {
    upgrade(mysql).await?;
    mysql.execute("INSERT INTO users (id,user_name,password_hash,role,auth_source,preferences,is_active) VALUES (7,'qa-owner','fixture','user','local','{}',true),(8,'qa-observer','fixture','user','local','{}',true)", ()).await?;
    mysql.execute("INSERT INTO kinds (id,user_id,name,kind,namespace,json,is_active) VALUES (2001,7,'qa-space','CollaborationWorkspace','default',JSON_OBJECT(),true)", ()).await?;
    mysql.execute("INSERT INTO loop_items (id,resource_type,description,status,metadata,created_at,updated_at) VALUES ('1001','project','','active',JSON_OBJECT('membership_mode','direct'),NOW(),NOW()),('root','task','','pending',JSON_OBJECT('security_level','open'),NOW(),NOW())", ()).await?;
    mysql
        .execute(
            "UPDATE loop_items SET cloud_project_id='1001',created_by_user_id=7 WHERE id='root'",
            (),
        )
        .await?;
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,role,status,requested_at,created_at,updated_at) VALUES ('CloudProject',1001,'workspace','2001','Owner','approved',NOW(),NOW(),NOW()),('CloudProject',1001,'user','7','Maintainer','approved',NOW(),NOW(),NOW()),('CloudProject',1001,'user','8','Developer','approved',NOW(),NOW(),NOW())", ()).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires WEGENT_TEST_MYSQL_ADDRESS; uses an isolated schema"]
async fn fresh_schema_can_roll_back_past_team_assignee_sentinels() -> Result<()> {
    isolated(async |mysql| {
        upgrade(mysql).await?;
        // Fresh schemas already contain the named assignee FK restored by
        // a3b4c5d6e7f8. The next downgrade needs to remove it exactly once.
        downgrade(mysql, "c4d5e6f7a8b9").await?;
        assert_eq!(
            current(mysql).await?,
            BTreeSet::from(["c4d5e6f7a8b9".into()])
        );
        upgrade(mysql).await?;
        check(mysql).await
    })
    .await
}

#[path = "delegated_oauth.rs"]
mod delegated_oauth;

#[path = "external_oauth.rs"]
mod external_oauth;

#[path = "impersonation.rs"]
mod impersonation;

#[path = "share_members.rs"]
mod share_members;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL"]
async fn resume_preserves_checkpoint_until_every_previous_manager_stops() -> Result<()> {
    isolated(verify_pending_resume).await
}

async fn verify_pending_resume(mysql: &MysqlService) -> Result<()> {
    use crate::background_jobs::project::{groups, store};
    use serde_json::json;
    seed_collaboration(mysql).await?;
    let scope = groups::manual_scope("root", "old");
    seed_legacy_managers(mysql, &scope).await?;
    let project = store::get(mysql, "project", "1001").await?.unwrap();
    let mut issue = store::get(mysql, "task", "root").await?.unwrap();
    let original = issue.metadata.0.clone();
    issue.metadata.0["collaboration_group_assignment_key"] = json!("new");
    let next = groups::GroupAssignment {
        issue,
        group: json!({"id":"101"}),
        key: "new".into(),
        actor: 7,
        admission: None,
        automation: json!({}),
    };
    // The repeated call before any confirmation must preserve both pending stops.
    for (expected, acknowledge) in [(2, false), (2, true), (1, true), (0, false)] {
        let stopping = mysql
            .with_transaction_options(store::automation_write_options(), async |tx| {
                groups::resume_assignment_on(tx, &project, &next).await
            })
            .await?;
        assert_eq!(stopping.len(), expected);
        let current = store::get(mysql, "task", "root").await?.unwrap();
        if expected == 0 {
            assert_eq!(
                current.metadata.0["collaboration_group_assignment_key"],
                "new"
            );
            break;
        }
        assert_eq!(current.metadata.0, original);
        assert_eq!(current.version, next.issue.version);
        let (pending,): (i64,) = mysql.fetch_one("SELECT COUNT(*) FROM loop_item_executions WHERE status='cancel_requested' AND execution_scope=? AND version=2",(scope.as_str(),)).await?;
        assert_eq!(pending, expected as i64);
        if acknowledge {
            assert!(stopping.iter().all(|row| row.status == "cancel_requested"));
            mysql.execute("UPDATE loop_item_executions SET status='cancelled',observed_state='cancelled' WHERE id=?",(stopping[0].id,)).await?;
            assert!(groups::stopped(mysql, &stopping[..1]).await?);
        }
    }
    Ok(())
}
