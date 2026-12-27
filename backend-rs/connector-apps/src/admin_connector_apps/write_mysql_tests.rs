// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{USER_ID, connect, disconnect, seed_connector_user};
use crate::admin_connector_apps::{create, delete, patch};
use brz_http_server::StatusCode;

#[tokio::test]
#[ignore = "requires disposable loopback MySQL; included by the existing Rust CI job"]
async fn admin_mutations_preserve_ownership_and_grant_boundaries() {
    let address = std::env::var("WEGENT_TEST_MYSQL_ADDRESS").unwrap();
    assert!(address.starts_with("127.0.0.1:"));
    let (admin, mysql, name) = connect(&address).await;
    let db = mysql.clone();
    let result = tokio::spawn(async move {
        seed_connector_user(&db).await;
        check_mutations(&db, USER_ID).await;
        crate::oauth::grant::tests::check_pending_authorization(&db, USER_ID).await;
    })
    .await;
    disconnect(admin, mysql, &name).await;
    result.unwrap();
}

async fn check_mutations(mysql: &brz_mysql::MysqlService, admin_id: i64) {
    use crate::apps_installed::db::find_connector_app_by_slug;
    const BODY: &[u8] = br#"{"slug":"ap-old","name":"Example","mcp_url":"https://old.example","auth_type":"oauth2"}"#;
    let (first, second) =
        tokio::join!(create(mysql, admin_id, BODY), create(mysql, admin_id, BODY));
    let (app, conflict) = if first.is_ok() {
        (first, second)
    } else {
        (second, first)
    };
    let id = app.unwrap().id;
    assert_eq!(conflict.unwrap_err().status(), StatusCode::CONFLICT);

    // An ordinary application can share the ap- prefix. A separate
    // suspended profile remains managed even without its deployment file.
    let managed = mysql
        .execute(
            "INSERT INTO kinds (user_id, kind, name, namespace, json, created_at, updated_at) \
         VALUES (0, 'ConnectorApp', 'ap-managed', 'system', CAST(? AS JSON), NOW(), NOW())",
            (r#"{"spec":{"enabled":true,"oauthClientEpoch":"piece-v1:old:epoch"}}"#,),
        )
        .await
        .unwrap()
        .last_insert_id as i64;
    for result in [
        patch(mysql, managed, br#"{"enabled":false}"#)
            .await
            .map(|_| ()),
        delete(mysql, managed).await,
    ] {
        assert_eq!(result.unwrap_err().status(), StatusCode::CONFLICT);
    }
    let row = find_connector_app_by_slug(mysql, "ap-managed")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(row.kinds_json.0.to_value()["spec"]["enabled"], true);

    mysql.execute(
        "INSERT INTO kinds (user_id, kind, name, namespace, json, created_at, updated_at) VALUES \
         (1, 'ConnectorConnection', 'ap-old', 'system', '{}', NOW(), NOW()), \
         (2, 'ConnectorConnection', 'ap-old', 'system', '{}', NOW(), NOW()), \
         (1, 'ConnectorConnection', 'other', 'system', '{}', NOW(), NOW()), \
         (0, 'ConnectorOAuthRegistration', ?, 'system', JSON_OBJECT('spec', JSON_OBJECT('appId', ?)), NOW(), NOW()), \
         (0, 'ConnectorOAuthRegistration', ?, 'system', JSON_OBJECT('spec', JSON_OBJECT('appId', ?)), NOW(), NOW())",
        (format!("dcr:{id}:one"), id, format!("dcr:{id}:unrelated"), managed)
    ).await.unwrap();
    let edit = patch(
        mysql,
        id,
        br#"{"name":"New name","oauthClientEpoch":"piece-v1:fake","pieceProfile":{}}"#,
    )
    .await
    .unwrap();
    assert_eq!(edit.name, "New name");
    assert_eq!(edit.connection_count, 2);
    assert_eq!(edit.managed, None);
    let edit = patch(mysql, id, br#"{"mcp_url":"https://new.example"}"#)
        .await
        .unwrap();
    assert_eq!(edit.connection_count, 0);
    let row = find_connector_app_by_slug(mysql, "ap-old")
        .await
        .unwrap()
        .unwrap();
    let document = row.kinds_json.0.to_value();
    assert_eq!(document["metadata"]["displayName"], "New name");
    assert_eq!(document["spec"]["createdBy"], admin_id);
    assert!(document["spec"]["pieceProfile"].is_null());
    assert!(document["spec"]["oauthClientEpoch"].is_string());
    delete(mysql, id).await.unwrap();
    assert_eq!(
        delete(mysql, id).await.unwrap_err().status(),
        StatusCode::NOT_FOUND
    );
    let rows: Vec<brz_mysql::MysqlRow> = mysql
        .fetch_all("SELECT name FROM kinds ORDER BY id", ())
        .await
        .unwrap();
    let remaining: Vec<String> = rows
        .iter()
        .map(|row| row.get_required("name").unwrap())
        .collect();
    assert_eq!(
        remaining,
        ["ap-managed", "other", &format!("dcr:{id}:unrelated")]
    );
}
