//! First discovery is scoped to one connector; unrelated accounts do not grow its read set.
use super::*;

#[derive(brz_mysql::FromMysqlRow)]
struct Document {
    json: Value,
}

pub(super) async fn verify(
    api: &Api,
    token: &str,
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let slug = "target-lookup";
    let id = seed(
        mysql,
        slug,
        json!({"protocolVersion":1,"credentialType":"bearer","adapter":"auth.py"}),
    )
    .await?;
    let connection = enroll(api, token, id, slug, json!({"token":"lookup-fixture"})).await;
    let original: Document = mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER, connection["id"].as_str().unwrap())).await?;
    // Existing credentials must survive both directions of this access-index migration.
    crate::migrations::downgrade(mysql, "d91c4a7e2b50").await?;
    let (count,): (i64,) = mysql.fetch_one("SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kinds' AND INDEX_NAME='idx_plugin_auth_target'", ()).await?;
    assert_eq!(count, 0);
    let (columns,): (i64,) = mysql.fetch_one("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kinds' AND COLUMN_NAME='plugin_auth_target_hash'", ()).await?;
    assert_eq!(columns, 0);
    crate::migrations::upgrade(mysql).await?;
    let (extra,): (String,) = mysql.fetch_one("SELECT EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kinds' AND COLUMN_NAME='plugin_auth_target_hash'", ()).await?;
    assert!(extra.contains("VIRTUAL GENERATED"));
    let preserved: Document = mysql.fetch_one("SELECT json FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER, connection["id"].as_str().unwrap())).await?;
    assert_eq!(preserved.json, original.json);

    let source = original.json["spec"]["sourceIdentity"].as_str().unwrap();
    let thumbprint = original.json["spec"]["localGrants"]
        .as_object()
        .unwrap()
        .keys()
        .next()
        .unwrap();
    let grant_path = format!("$.spec.localGrants.{}", serde_json::to_string(thumbprint)?);
    let status = json!({"installed_plugin_id":id,"connector_slug":slug,"action":"status"});
    let mut previous = 0;
    for total in [1, 64, 256] {
        mysql.execute("INSERT INTO kinds(user_id,kind,namespace,name,json,is_active,created_at,updated_at) WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?) SELECT ?,'ConnectorConnection','plugin-auth',CONCAT('lookup-unrelated-',n),JSON_SET(CAST(? AS JSON),'$.spec.sourceIdentity',CONCAT('unrelated-',n)),1,NOW(),NOW() FROM seq WHERE n>?", (total, OWNER, original.json.clone(), previous)).await?;
        previous = total;
        let projected = api
            .call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
            .await;
        assert_eq!(projected["status"], "ok");
        assert_eq!(projected["connection_id"], connection["id"]);
        let examined = explain(mysql, source, slug, &grant_path).await?;
        assert!(
            examined <= 4,
            "unrelated connection count {total} changed the target read set"
        );
    }
    verify_collations(mysql, source, slug, &grant_path).await?;
    for (position, source) in [
        "{\"pluginKey\":\"路径:alpha\\beta\"}",
        r#"{"pluginKey":"escaped:\\path:\"quote"}"#,
    ]
    .into_iter()
    .enumerate()
    {
        let name = format!("lookup-encoding-{position}");
        mysql.execute("INSERT INTO kinds(user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (?,'ConnectorConnection','plugin-auth',?,JSON_SET(CAST(? AS JSON),'$.spec.sourceIdentity',?),1,NOW(),NOW())", (OWNER, name.clone(), original.json.clone(), source)).await?;
        assert!(explain(mysql, source, slug, &grant_path).await? <= 4);
        mysql.execute("DELETE FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER, name)).await?;
    }
    // Multiple accounts for this connector remain supported; discovery reports ambiguity.
    mysql.execute("INSERT INTO kinds(user_id,kind,namespace,name,json,is_active,created_at,updated_at) VALUES (?,'ConnectorConnection','plugin-auth','lookup-second-account',JSON_SET(CAST(? AS JSON),'$.spec.accountId','second'),1,NOW(),NOW())", (OWNER, original.json.clone())).await?;
    assert!(explain(mysql, source, slug, &grant_path).await? <= 4);
    let ambiguous = api
        .call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
        .await;
    assert_eq!(
        ambiguous["reasonCode"],
        "plugin_auth_account_selection_required"
    );
    for total in [64, 256] {
        mysql.execute("DELETE FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name LIKE 'lookup-target-account-%'", (OWNER,)).await?;
        mysql.execute("INSERT INTO kinds(user_id,kind,namespace,name,json,is_active,created_at,updated_at) WITH RECURSIVE seq(n) AS (SELECT 3 UNION ALL SELECT n+1 FROM seq WHERE n<?) SELECT ?,'ConnectorConnection','plugin-auth',CONCAT('lookup-target-account-',n),JSON_SET(CAST(? AS JSON),'$.spec.accountId',CONCAT('account-',n)),1,NOW(),NOW() FROM seq", (total, OWNER, original.json.clone())).await?;
        assert!(explain(mysql, source, slug, &grant_path).await? <= 4);
        assert_eq!(
            api.call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
                .await["reasonCode"],
            "plugin_auth_account_selection_required"
        );
        // Only strict true grants count. Numeric/string lookalikes and other devices
        // must not force a scan or hide the sole authorized account at the end.
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.localGrants',JSON_OBJECT('another-device',CAST('true' AS JSON)),?,CASE MOD(id,4) WHEN 0 THEN CAST('false' AS JSON) WHEN 1 THEN CAST('null' AS JSON) WHEN 2 THEN CAST('1' AS JSON) ELSE CAST('\"true\"' AS JSON) END) WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND (name LIKE 'lookup-target-account-%' OR name='lookup-second-account')", (grant_path.clone(), OWNER)).await?;
        assert!(explain(mysql, source, slug, &grant_path).await? <= 4);
        assert_eq!(
            api.call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
                .await["connection_id"],
            connection["id"]
        );
    }
    mysql.execute("DELETE FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name LIKE 'lookup-target-account-%'", (OWNER,)).await?;
    let selected = api.call(token, "plugin.auth.local_lifecycle", json!({"installed_plugin_id":id,"connector_slug":slug,"action":"status","connection_id":connection["id"]}), 200).await;
    assert_eq!(selected["status"], "ok");
    assert_eq!(selected["connection_id"], connection["id"]);
    mysql.execute("UPDATE kinds SET json=JSON_REMOVE(json,'$.spec.localGrants') WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name='lookup-second-account'", (OWNER,)).await?;
    assert_eq!(
        api.call(token, "plugin.auth.local_lifecycle", status.clone(), 200)
            .await["status"],
        "ok"
    );
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.status','disconnected') WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND name=?", (OWNER, connection["id"].as_str().unwrap())).await?;
    assert_eq!(
        api.call(token, "plugin.auth.local_lifecycle", status, 200)
            .await["reasonCode"],
        "plugin_auth_disconnected"
    );
    mysql.execute("DELETE FROM kinds WHERE user_id=? AND kind='ConnectorConnection' AND namespace='plugin-auth' AND (name LIKE 'lookup-unrelated-%' OR name='lookup-second-account')", (OWNER,)).await?;
    Ok(())
}

async fn explain(
    mysql: &brz_mysql::MysqlService,
    source: &str,
    slug: &str,
    grant: &str,
) -> anyhow::Result<usize> {
    let query = wegent_plugin_runtime::test_support::status_discovery_query();
    let before = fetched(mysql).await?;
    let (plan,): (String,) = mysql
        .fetch_one(
            format!("EXPLAIN ANALYZE {query}"),
            (OWNER, source, slug, principal(grant)?, grant),
        )
        .await?;
    let examined = fetched(mysql).await? - before;
    assert!(plan.contains("idx_plugin_auth_local_grant"), "{plan}");
    eprintln!("native status physical Kind reads: {examined}\n{plan}");
    Ok(examined as usize)
}

fn principal(grant: &str) -> anyhow::Result<String> {
    Ok(serde_json::from_str(
        grant.strip_prefix("$.spec.localGrants.").unwrap(),
    )?)
}

async fn fetched(mysql: &brz_mysql::MysqlService) -> anyhow::Result<u64> {
    let (count,): (u64,) = mysql.fetch_one("SELECT CAST(COALESCE(SUM(COUNT_FETCH),0) AS UNSIGNED) FROM performance_schema.table_io_waits_summary_by_table WHERE OBJECT_SCHEMA=DATABASE() AND OBJECT_NAME='kinds'", ()).await?;
    Ok(count)
}

async fn verify_collations(
    mysql: &brz_mysql::MysqlService,
    source: &str,
    slug: &str,
    grant: &str,
) -> anyhow::Result<()> {
    let principal = principal(grant)?;
    for collation in [
        "utf8mb4_unicode_ci",
        "utf8mb4_general_ci",
        "utf8mb4_0900_ai_ci",
    ] {
        let query = wegent_plugin_runtime::test_support::status_discovery_query();
        let (plan,): (String,) = mysql
            .with_transaction(async |tx| {
                let (original,): (String,) =
                    tx.fetch_one("SELECT @@collation_connection", ()).await?;
                tx.execute("SET SESSION collation_connection=?", (collation,))
                    .await?;
                let result = tx
                    .fetch_one(
                        format!("EXPLAIN ANALYZE {query}"),
                        (OWNER, source, slug, principal.clone(), grant),
                    )
                    .await;
                tx.execute("SET SESSION collation_connection=?", (original,))
                    .await?;
                result
            })
            .await?;
        assert_eq!(
            plan.contains("idx_plugin_auth_local_grant"),
            true,
            "client collation changed target lookup: {collation}"
        );
    }
    Ok(())
}
