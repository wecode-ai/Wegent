//! Verify the workbench lifecycle against the actual pre-existing resource schema.
use super::*;
use brz_mysql::MysqlService;
use wegent_backend_test_support::unique_database_name;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; invoked by Backend Rust CI"]
async fn workbench_uses_existing_resources_and_revokes_immediately() {
    let address: std::net::SocketAddr = std::env::var("WEGENT_TEST_MYSQL_ADDRESS")
        .unwrap()
        .parse()
        .unwrap();
    assert!(address.ip().is_loopback());
    let url = |name: &str| format!("mysql://root@{address}/{name}?ssl-mode=disabled");
    let admin = MysqlService::connect(&url("mysql")).await.unwrap();
    for required in [false, true] {
        let database = unique_database_name("workbench");
        admin
            .execute(format!("CREATE DATABASE {database}"), ())
            .await
            .unwrap();
        let mysql = MysqlService::connect(&url(&database)).await.unwrap();
        let result = tokio::spawn(verify(mysql.clone(), required)).await;
        mysql.close().await;
        admin
            .execute(format!("DROP DATABASE {database}"), ())
            .await
            .unwrap();
        result.unwrap();
    }
    admin.close().await;
}

async fn seed(mysql: &MysqlService, required: bool) {
    let schema: Value =
        serde_json::from_str(include_str!("../../../../../migrations/schema.json")).unwrap();
    for name in [
        "kinds",
        "projects",
        "tasks",
        "users",
        "smart_apps",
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
    if required {
        // Legacy tables use an empty project ID and have no project self-reference.
        mysql
            .execute(
                "ALTER TABLE loop_items
            DROP FOREIGN KEY loop_items_ibfk_1,
            MODIFY cloud_project_id VARCHAR(64) NOT NULL DEFAULT '',
            MODIFY name VARCHAR(255) NOT NULL DEFAULT '',
            MODIFY path VARCHAR(700) NOT NULL DEFAULT ''",
                (),
            )
            .await
            .unwrap();
    }
    mysql
        .execute(
            "INSERT INTO loop_items(id,resource_type,description,created_at,updated_at)
        VALUES ('101','project','',NOW(),NOW()),('102','project','',NOW(),NOW())",
            (),
        )
        .await
        .unwrap();
    mysql
        .execute(
            "INSERT INTO smart_apps(owner_user_id,name,display_name,status,visibility)
        VALUES (7,'demo','Demo','draft','private')",
            (),
        )
        .await
        .unwrap();
}

async fn summary(mysql: &MysqlService, project: i64) -> Vec<Candidate> {
    let q = Query {
        summary: Some(1),
        ..Default::default()
    };
    mysql
        .fetch_all(
            installation_query(&q, false),
            (8, project, false, None::<String>, project),
        )
        .await
        .unwrap()
}

async fn verify(mysql: MysqlService, required: bool) {
    seed(&mysql, required).await;
    assert!(summary(&mysql, 101).await.is_empty());
    let (build, scan) = scan::inspect(json!({
        "manifest":{"version":"1","schemaVersion":1,"protocolMajor":1,"surface":"project",
        "runtime":"web","entry":"dist/index.html","required":[]},
        "files":{"dist/index.html":"PGgxPkhlbGxvPC9oMT4="}
    }))
    .await
    .unwrap();
    let grant = json!({"appId":"1"});
    let installation = mysql
        .with_transaction(async |tx| {
            let release = management::store_release(tx, 1, &build, &scan).await?;
            management::grant(tx, 7, 101, &grant, true).await?;
            let app = json!({"releaseId":release,"name":"Demo","approved":[],"settings":{}});
            let id = management::install(tx, 101, &app, "install").await?;
            management::preference(tx, 101, &json!({"installationId":id}), "default").await?;
            Ok(id)
        })
        .await
        .unwrap();
    assert!(summary(&mysql, 102).await.is_empty());
    let rows = summary(&mysql, 101).await;
    assert_eq!(rows[0].entry.as_ref().unwrap().0["id"], installation);
    for (session, issue) in [("normal", None), ("panel", Some("123"))] {
        mysql
            .execute(
                sessions::INSERT_SESSION,
                (
                    session,
                    installation.as_str(),
                    7,
                    1,
                    1,
                    chrono::Utc::now().timestamp() + 300,
                    issue,
                ),
            )
            .await
            .unwrap();
        let stored: String = mysql
            .fetch_one(
                "SELECT COALESCE(name,'') FROM loop_items WHERE id=?",
                (session,),
            )
            .await
            .unwrap();
        assert_eq!(stored, issue.unwrap_or_default());
    }
    verify_data(&mysql, &installation).await;
    verify_upgrade(&mysql, &installation, build).await;
    for user in [7, 8] {
        let apps = market_rows(&mysql, user, Some(101), None).await.unwrap();
        assert_eq!(market_page(apps, false).0.len(), 2);
    }
    mysql
        .with_transaction(async |tx| management::grant(tx, 7, 101, &grant, false).await)
        .await
        .unwrap();
    assert!(summary(&mysql, 101).await.is_empty());
    assert!(
        market_rows(&mysql, 8, Some(101), None)
            .await
            .unwrap()
            .is_empty()
    );
}

async fn verify_data(mysql: &MysqlService, id: &str) {
    let scope = storage::prefix("d", [id, "project", "items"]);
    let put = json!({"key":"A","value":{"name":"first"}});
    data::access(mysql, id, &scope, "data.put", &put)
        .await
        .unwrap();
    assert!(
        data::access(mysql, id, &scope, "data.put", &put)
            .await
            .is_err()
    );
    let second = json!({"key":"a","value":"second"});
    data::access(mysql, id, &scope, "data.put", &second)
        .await
        .unwrap();
    let page = data::access(mysql, id, &scope, "data.list", &json!({"limit":1}))
        .await
        .unwrap();
    assert_eq!(page["nextCursor"], "A");
    let next = data::access(
        mysql,
        id,
        &scope,
        "data.list",
        &json!({"cursor":page["nextCursor"]}),
    )
    .await
    .unwrap();
    assert_eq!(next["items"][0]["value"], "second");
    let personal = storage::prefix("d", [id, "user:7", "items"]);
    assert_eq!(
        data::access(mysql, id, &personal, "data.get", &put)
            .await
            .unwrap(),
        Value::Null
    );
}

async fn verify_upgrade(mysql: &MysqlService, id: &str, mut build: Value) {
    build["manifest"]["version"] = json!("2");
    let (build, scan) = scan::inspect(build).await.unwrap();
    mysql.with_transaction(async |tx|{
        let release=management::store_release(tx,1,&build,&scan).await?;
        let input=json!({"installationId":id,"revision":1,"releaseId":release,"name":"New","approved":[]});
        management::install(tx,101,&input,"upgrade").await
    }).await.unwrap();
    let rows = summary(mysql, 101).await;
    assert_eq!(rows[0].entry.as_ref().unwrap().0["release"]["version"], "2");
    mysql
        .with_transaction(async |tx| {
            management::install(
                tx,
                101,
                &json!({"installationId":id,"revision":2}),
                "rollback",
            )
            .await
        })
        .await
        .unwrap();
    let rows = summary(mysql, 101).await;
    let entry = &rows[0].entry.as_ref().unwrap().0;
    assert_eq!(entry["name"], "Demo");
    assert_eq!(entry["release"]["version"], "1");
    let page = market_rows(mysql, 8, Some(101), Some("-1:1"))
        .await
        .unwrap();
    let (releases, _) = market_page(page, false);
    assert_eq!(releases.len(), 1);
    assert_eq!(releases[0]["version"], "2");
}
