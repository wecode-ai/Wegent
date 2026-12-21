//! Real permission and reference constraints for project Agent removal.
use super::agent_deletion::remove;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use std::time::{SystemTime, UNIX_EPOCH};

async fn verify(mysql: &MysqlService) {
    let columns = super::LOOP_ITEMS_COLUMNS
        .split(", ")
        .map(|column| {
            let name = column
                .split(" AS ")
                .next()
                .unwrap()
                .trim_start_matches("loop_items.");
            let kind = match name {
                "id" => "VARCHAR(64) PRIMARY KEY",
                "metadata" => "JSON",
                "version" => "BIGINT DEFAULT 1",
                "created_by_user_id" | "sequence_number" | "next_item_number" | "user_id" => {
                    "BIGINT"
                }
                "created_at" | "updated_at" | "deleted_at" => "DATETIME(6)",
                _ => "TEXT",
            };
            format!("{name} {kind}")
        })
        .collect::<Vec<_>>();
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
        .execute(
            "CREATE TABLE users (id INT PRIMARY KEY,user_name TEXT,is_active BOOL)",
            (),
        )
        .await
        .unwrap();
    mysql.execute("INSERT INTO users VALUES (7,'Owner',true),(8,'Viewer',true),(9,'Outsider',true),(10,'Maintainer',true)", ()).await.unwrap();
    mysql
        .execute(
            "CREATE TABLE namespace (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE, is_active BOOL)",
            (),
        )
        .await
        .unwrap();
    mysql.execute("CREATE TABLE kinds (id BIGINT PRIMARY KEY,user_id INT,kind VARCHAR(50),name TEXT,namespace VARCHAR(100),json JSON,is_active BOOL,created_at DATETIME,updated_at DATETIME)", ()).await.unwrap();
    mysql.execute("CREATE TABLE resource_members (id BIGINT PRIMARY KEY AUTO_INCREMENT,resource_type VARCHAR(50),resource_id BIGINT,entity_type VARCHAR(50),entity_id VARCHAR(100),role VARCHAR(50),status VARCHAR(50),
        entity_display_name TEXT,user_id INT,invited_by_user_id INT,share_link_id INT,reviewed_by_user_id INT,
        reviewed_at DATETIME,copied_resource_id INT,requested_at DATETIME,created_at DATETIME,updated_at DATETIME,
        UNIQUE(resource_type,resource_id,entity_type,entity_id))", ()).await.unwrap();
    mysql.execute("INSERT INTO kinds (id,user_id,kind,name,namespace,json,is_active) VALUES (2001,7,'CollaborationWorkspace','Space','default',JSON_OBJECT(),true),(3001,7,'CollaborationGroup','Group','default',JSON_OBJECT('spec',JSON_OBJECT()),true),(4001,7,'Team','Shared source','default',JSON_OBJECT(),true)", ()).await.unwrap();
    mysql.execute("INSERT INTO loop_items (id,resource_type,name,status,metadata,version,created_by_user_id) VALUES ('1001','project','Project','active',JSON_OBJECT(),1,7),('agent','chat_agent','Reviewer','active',JSON_OBJECT('visibility','public','wegent_team_id',4001),1,7),('issue','task','Preserved work','in_progress',JSON_OBJECT(),1,7)", ()).await.unwrap();
    mysql.execute("UPDATE loop_items SET cloud_project_id='1001',assignee_agent_id='agent' WHERE id IN ('agent','issue')", ()).await.unwrap();
    mysql.execute("INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,role,status) VALUES ('CloudProject',1001,'workspace','2001','Maintainer','approved'),('CloudProject',1001,'user','8','Viewer','approved'),('CloudProject',1001,'user','10','Maintainer','approved'),('CollaborationGroup',3001,'project','1001','Maintainer','approved')", ()).await.unwrap();
    assert_eq!(
        remove(mysql, "1001", "agent", 9, 1)
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        remove(mysql, "1001", "agent", 8, 1)
            .await
            .unwrap_err()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        remove(mysql, "1001", "agent", 7, 2)
            .await
            .unwrap_err()
            .status(),
        StatusCode::CONFLICT
    );
    mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.visibility','private') WHERE id='agent'",()).await.unwrap();
    assert_eq!(
        remove(mysql, "1001", "agent", 10, 1)
            .await
            .unwrap_err()
            .status(),
        StatusCode::FORBIDDEN
    );
    mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.visibility','public') WHERE id='agent'",()).await.unwrap();
    for reference_id in ["agent", "4001"] {
        for field in ["leader", "member", "stage"] {
            let spec = match field {
                "leader" => serde_json::json!({"leader":{"kind":"agent","id":reference_id}}),
                "member" => serde_json::json!({"members":[{"kind":"agent","id":reference_id}]}),
                _ => {
                    serde_json::json!({"stages":[{"assignee":{"kind":"agent","id":reference_id}}]})
                }
            };
            mysql
                .execute(
                    "UPDATE kinds SET json=JSON_OBJECT('spec',CAST(? AS JSON)) WHERE id=3001",
                    (spec.to_string(),),
                )
                .await
                .unwrap();
            let error = remove(mysql, "1001", "agent", 7, 1).await.unwrap_err();
            assert_eq!(error.status(), StatusCode::CONFLICT);
            assert!(
                error
                    .detail_message()
                    .unwrap()
                    .starts_with("PROJECT_AGENT_IN_USE")
            );
        }
    }
    mysql
        .execute(
            "UPDATE kinds SET json=JSON_OBJECT('spec',JSON_OBJECT()) WHERE id=3001",
            (),
        )
        .await
        .unwrap();
    verify_project_leader(mysql).await;
    verify_revocation_candidates(mysql).await;
    verify_last_binding_grants(mysql).await;
    let deleted: Option<(i64,)> = mysql
        .fetch_optional(
            "SELECT version FROM loop_items WHERE id='agent' AND deleted_at IS NOT NULL",
            (),
        )
        .await
        .unwrap();
    assert_eq!(deleted, Some((2,)));
    assert!(mysql.fetch_optional::<_,_,(i64,)>("SELECT version FROM loop_items WHERE id='issue' AND assignee_agent_id='agent' AND deleted_at IS NULL",()).await.unwrap().is_some());
    assert!(
        mysql
            .fetch_optional::<_, _, (i64,)>(
                "SELECT id FROM kinds WHERE id=4001 AND is_active=true",
                ()
            )
            .await
            .unwrap()
            .is_some()
    );
}

async fn verify_revocation_candidates(mysql: &MysqlService) {
    use crate::loop_item_executions::revocation::deleted_agent_candidates;
    mysql.execute("CREATE TABLE loop_item_executions (id BIGINT PRIMARY KEY, cloud_project_id VARCHAR(64),
      agent_id VARCHAR(64), team_id BIGINT, status VARCHAR(32),
      INDEX idx_exec_agent_status(agent_id,status), INDEX idx_exec_team_status(team_id,status))",()).await.unwrap();
    mysql
        .execute(
            "INSERT INTO loop_item_executions VALUES
      (1,'1001','agent',NULL,'pending_approval'),(2,'1001','agent',4001,'running'),
      (3,'1001','4001',NULL,'claimed'),(4,'1001',NULL,4001,'queued'),
      (5,'1002','agent',4001,'running'),(6,'1001','other',4002,'running'),
      (7,'1001','agent',4001,'cancelled'),(8,'1001','agent',NULL,'waiting_runtime'),
      (9,'1001','agent',4001,'cancel_requested')",
            (),
        )
        .await
        .unwrap();
    let affected = async |team| {
        let ids = deleted_agent_candidates(1001, "agent", team);
        mysql
            .fetch_all::<_, _, (i64,)>(
                format!("SELECT id FROM ({ids}) matched_ids ORDER BY id"),
                (),
            )
            .await
            .unwrap()
    };
    assert_eq!(affected(None).await, [(1,), (2,), (8,), (9,)]);
    assert_eq!(
        affected(Some(4001)).await,
        [(1,), (2,), (3,), (4,), (8,), (9,)]
    );
}

async fn verify_project_invitation(mysql: &MysqlService) {
    use crate::board_snapshot::permissions;
    let second = super::agent_writes::create_project_binding(
        mysql,
        serde_json::json!({
            "name":"Reviewer", "runtime":"wegent", "wegentTeamId":4001,
            "shareWithProject":true, "shareWithWorkspace":false
        }),
    )
    .await;
    let persisted = mysql
        .fetch_optional::<_, _, (String,)>(
            "SELECT id FROM loop_items WHERE id=? AND cloud_project_id='1001'
         AND metadata->'$.authorization_version'=3 AND metadata->'$.wegent_team_id'=4001",
            (second.as_str(),),
        )
        .await
        .unwrap();
    assert_eq!(persisted, Some((second.clone(),)));
    assert!(
        permissions::project_team_grant(mysql, 4001, "1001")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        permissions::project_team_grant(mysql, 4001, "1002")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        permissions::team_grant(mysql, 4001, 2001)
            .await
            .unwrap()
            .is_none()
    );
    // Group dispatches store Team ids while project grants belong to the binding.
    use crate::loop_item_executions::runner_eligibility::{
        chat_agent_by_id, require_project_agent, require_project_team,
    };
    let bound = chat_agent_by_id(mysql, &second).await.unwrap().unwrap();
    assert!(
        require_project_team(mysql, "1001", Some(2001), 4001, None)
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        require_project_team(mysql, "1001", Some(2001), 4002, None)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(bound.id, second);
    assert!(
        require_project_agent(mysql, "1001", Some(2001), &bound, 7)
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        require_project_team(mysql, "1002", Some(2001), 4001, None)
            .await
            .unwrap()
            .is_none()
    );
    mysql
        .execute(
            "UPDATE loop_items SET status='disabled' WHERE id=?",
            (second.as_str(),),
        )
        .await
        .unwrap();
    // This Team also has an active legacy binding created by its owner.
    // A group can use that binding, but it cannot authorize the disabled one.
    assert!(
        require_project_team(mysql, "1001", Some(2001), 4001, None)
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        require_project_team(mysql, "1001", Some(2001), 4001, Some(&second))
            .await
            .unwrap()
            .is_none()
    );
    mysql
        .execute(
            "UPDATE loop_items SET status='disabled' WHERE id='agent'",
            (),
        )
        .await
        .unwrap();
    assert!(
        require_project_team(mysql, "1001", Some(2001), 4001, None)
            .await
            .unwrap()
            .is_none()
    );
    mysql
        .execute("UPDATE loop_items SET status='active' WHERE id='agent'", ())
        .await
        .unwrap();
    mysql
        .execute(
            "UPDATE loop_items SET status='active' WHERE id=?",
            (second.as_str(),),
        )
        .await
        .unwrap();
    for (role, allowed) in [("Reporter", false), ("Developer", true)] {
        mysql
            .execute(
                "UPDATE resource_members SET role=? WHERE resource_type='Team' AND resource_id=4001 AND entity_type='project' AND entity_id='1001'",
                (role,),
            )
            .await
            .unwrap();
        assert_eq!(
            require_project_agent(mysql, "1001", Some(2001), &bound, 7)
                .await
                .unwrap()
                .is_some(),
            allowed
        );
    }
    remove(mysql, "1001", &second, 7, 1).await.unwrap();
    assert!(
        require_project_team(mysql, "1001", Some(2001), 4001, Some(&second))
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        require_project_agent(mysql, "1001", Some(2001), &bound, 7)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        permissions::project_team_grant(mysql, 4001, "1001")
            .await
            .unwrap()
            .is_none()
    );
}

async fn verify_last_binding_grants(mysql: &MysqlService) {
    mysql.execute("INSERT INTO resource_members (id,resource_type,resource_id,entity_type,entity_id,role,status) VALUES
        (20,'CollaborationAgent',4001,'project','1001','Developer','approved'),
        (21,'CollaborationAgentDevice',71,'agent_grant','20','Developer','approved'),
        (22,'CollaborationAgentModel',72,'agent_grant','20','Developer','approved'),
        (23,'CollaborationAgent',4001,'project','1002','Developer','approved'),
        (24,'CollaborationAgentModel',72,'agent_grant','23','Developer','approved'),
        (25,'CollaborationAgent',4001,'user','1001','Developer','approved'),
        (26,'CollaborationAgentDevice',71,'agent_grant','25','Developer','approved')",()).await.unwrap();
    let invite = async |id: &str| {
        mysql
            .execute(
                "INSERT INTO loop_items
        (id,resource_type,name,status,metadata,version,created_by_user_id,cloud_project_id)
        VALUES (?,'chat_agent','Reviewer','active',JSON_OBJECT('wegent_team_id',4001),1,7,'1001')",
                (id,),
            )
            .await
            .unwrap()
    };
    let rows = async || {
        mysql
            .fetch_all::<_, _, (i64,)>(
                "SELECT id FROM resource_members WHERE id>=20 ORDER BY id",
                (),
            )
            .await
            .unwrap()
    };
    verify_project_invitation(mysql).await;
    assert_eq!(rows().await.len(), 7);
    remove(mysql, "1001", "agent", 7, 1).await.unwrap();
    invite("reinvited").await;
    assert_eq!(rows().await, [(23,), (24,), (25,), (26,)]);
}

async fn verify_project_leader(mysql: &MysqlService) {
    use super::leader_agent::{Input, save};
    let leader = |version| Input {
        version,
        leader_agent_id: Some("agent".into()),
    };
    let viewer = save(mysql, 1001, 8, "Viewer", leader(1)).await;
    assert_eq!(viewer.err().unwrap().status(), StatusCode::FORBIDDEN);
    for change in [
        "cloud_project_id='1002'",
        "cloud_project_id='1001',status='archived'",
        "status='active',metadata=JSON_SET(metadata,'$.visibility','private')",
    ] {
        mysql
            .execute(
                format!("UPDATE loop_items SET {change} WHERE id='agent'"),
                (),
            )
            .await
            .unwrap();
        let result = save(mysql, 1001, 10, "Maintainer", leader(1)).await;
        assert_eq!(
            result.err().unwrap().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
    mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.visibility','public') WHERE id='agent'",()).await.unwrap();
    let result = save(mysql, 1001, 10, "Maintainer", leader(1))
        .await
        .unwrap();
    let response = serde_json::to_value(result).unwrap();
    assert_eq!(response["leader_agent_id"], "agent");
    assert_eq!(response["version"], 2);
    assert_eq!(
        save(mysql, 1001, 10, "Maintainer", leader(1))
            .await
            .err()
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        remove(mysql, "1001", "agent", 7, 1)
            .await
            .unwrap_err()
            .status(),
        StatusCode::CONFLICT
    );
    let cleared = save(
        mysql,
        1001,
        10,
        "Maintainer",
        Input {
            version: 2,
            leader_agent_id: None,
        },
    )
    .await
    .unwrap();
    assert!(serde_json::to_value(cleared).unwrap()["leader_agent_id"].is_null());
}

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by Backend Rust CI"]
async fn deletion_enforces_permissions_dependencies_and_keeps_history() {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .expect("disposable MySQL address")
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback());
    let url = |database: &str| format!("mysql://root@{address}/{database}?ssl-mode=disabled");
    let admin = MysqlService::connect(&url("mysql")).await.unwrap();
    let database = format!(
        "agent_delete_{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    admin
        .execute(format!("CREATE DATABASE {database}"), ())
        .await
        .unwrap();
    let mysql = MysqlService::connect(&url(&database)).await.unwrap();
    let test_mysql = mysql.clone();
    let result = tokio::spawn(async move { verify(&test_mysql).await }).await;
    mysql.close().await;
    admin
        .execute(format!("DROP DATABASE {database}"), ())
        .await
        .unwrap();
    result.unwrap();
}
