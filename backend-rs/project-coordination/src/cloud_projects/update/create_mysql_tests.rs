//! Exercise parallel project creation against real InnoDB membership indexes.
use super::*;
use brz_mysql::MysqlService;
use wegent_backend_test_support::unique_database_name;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by Backend Rust CI"]
async fn parallel_projects_in_distinct_workspaces() {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback());
    let url = |name: &str| format!("mysql://root@{address}/{name}?ssl-mode=disabled");
    let admin = MysqlService::connect(&url("mysql")).await.unwrap();
    let database = unique_database_name("project_create");
    admin
        .execute(format!("CREATE DATABASE {database}"), ())
        .await
        .unwrap();
    let mysql = MysqlService::connect(&url(&database)).await.unwrap();
    let result = tokio::spawn(verify(mysql.clone())).await;
    mysql.close().await;
    admin
        .execute(format!("DROP DATABASE {database}"), ())
        .await
        .unwrap();
    admin.close().await;
    result.unwrap();
}

async fn verify(mysql: MysqlService) {
    let schema: Value =
        serde_json::from_str(include_str!("../../../../migrations/schema.json")).unwrap();
    for name in [
        "resource_members",
        "kinds",
        "projects",
        "tasks",
        "users",
        "loop_items",
    ] {
        let table = schema["tables"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["table"] == name)
            .unwrap();
        for sql in table["statements"].as_array().unwrap() {
            mysql.execute(sql.as_str().unwrap(), ()).await.unwrap();
        }
    }

    mysql.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES (171,1,'CollaborationWorkspace','A','default',JSON_OBJECT(),1,NOW(),NOW()),(172,1,'CollaborationWorkspace','B','default',JSON_OBJECT(),1,NOW(),NOW())",()).await.unwrap();
    mysql.execute("INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,user_id,`role`,status,requested_at,created_at,updated_at)
        VALUES ('Workspace',171,'user','1',1,'Maintainer','approved',NOW(),NOW(),NOW()),
               ('Workspace',172,'user','1',1,'Maintainer','approved',NOW(),NOW(),NOW())",()).await.unwrap();
    for n in 0..20 {
        let args = |id: i64| {
            parse(
                &json!({"workspace_id":id,"name":"Test","project_key":format!("P{id}X{n}")}),
                "",
            )
            .unwrap()
        };
        let (a, b) = tokio::join!(
            create_in_db(&mysql, 1, args(171)),
            create_in_db(&mysql, 1, args(172))
        );
        assert_ne!(a.unwrap(), b.unwrap());
    }
    let counts: (i64,i64,i64) = mysql.fetch_one("SELECT
        (SELECT COUNT(*) FROM loop_items WHERE resource_type='project'),
        (SELECT COUNT(*) FROM resource_members WHERE resource_type='CloudProject'),
        (SELECT COUNT(*) FROM resource_members WHERE resource_type='Workspace' AND `role`='Maintainer')",()).await.unwrap();
    assert_eq!(counts, (40, 80, 2));

    // A collision must not require decoding the existing project's VARCHAR id.
    mysql
        .with_transaction(async |tx| {
            assert!(project_key_exists(tx, "P171X0").await?);
            assert!(!project_key_exists(tx, "P171X20").await?);
            Ok(())
        })
        .await
        .unwrap();

    // An owner can repair a missing or inactive membership. Other users cannot.
    mysql
        .execute(
            "DELETE FROM resource_members WHERE resource_type='Workspace' AND resource_id=171",
            (),
        )
        .await
        .unwrap();
    mysql.execute("UPDATE resource_members SET status='pending' WHERE resource_type='Workspace' AND resource_id=172", ()).await.unwrap();
    for id in [171, 172] {
        let args = || parse(&json!({"workspace_id":id,"name":"Repair"}), "").unwrap();
        assert!(
            matches!(create_in_db(&mysql, 2, args()).await, Err(MysqlError::InvalidQuery { reason }) if reason == "Workspace not found")
        );
        create_in_db(&mysql, 1, args()).await.unwrap();
    }
    let roles: Vec<String> = mysql.fetch_all("SELECT `role` FROM resource_members WHERE resource_type='Workspace' AND status='approved' ORDER BY resource_id", ()).await.unwrap();
    assert_eq!(roles, ["Developer", "Maintainer"]);
}
