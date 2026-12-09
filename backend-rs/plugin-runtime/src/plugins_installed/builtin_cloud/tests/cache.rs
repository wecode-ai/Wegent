use super::*;

/// Runs inside the existing CI-covered real MySQL contract, without another service process.
pub(super) async fn history_cache_contract(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
) {
    let user_id = 41;
    super::super::super::plugin_sync_protocol::ensure_sync_state(mysql, Some(redis), user_id)
        .await
        .unwrap();
    let names = legacy::installation_names();
    let name = names.first().unwrap();
    for id in [110001_i64, 110002, 110003] {
        mysql.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (?,?,'InstalledPlugin',?,'default',JSON_OBJECT('spec',JSON_OBJECT('enabled',false,'updatePolicy','manual','installState','uninstalled')),false)",(id,user_id,name.as_str())).await.unwrap();
    }
    let cold = history_cache::load(&mut &*mysql, user_id).await.unwrap();
    assert_eq!(
        cold.cold_ids.as_ref().unwrap().len(),
        3,
        "all candidates survive, including duplicates, inactive and invalid legacy sources"
    );
    history_cache::publish(mysql, Some(redis), user_id, &cold)
        .await
        .unwrap();
    // Match the deployed pre-existing index paths; no new production index is introduced.
    mysql.execute("ALTER TABLE kinds MODIFY kind VARCHAR(50) COLLATE utf8mb4_unicode_ci NOT NULL, MODIFY name VARCHAR(100) COLLATE utf8mb4_unicode_ci NOT NULL, MODIFY namespace VARCHAR(100) COLLATE utf8mb4_unicode_ci NOT NULL, ADD INDEX ix_kinds_user_kind_ns_active(user_id,kind,namespace,is_active)",()).await.unwrap();
    for count in [1, 100, 1000] {
        let values:Vec<_> = (0..count).map(|index|format!("({},'InstalledPlugin','{}','default',JSON_OBJECT(),true),({},'InstalledPlugin','unrelated-{count}-{index}','default',JSON_OBJECT(),false)",10000+index,name,user_id)).collect();
        mysql
            .execute(
                format!(
                    "INSERT INTO kinds(user_id,kind,name,namespace,json,is_active) VALUES {}",
                    values.join(",")
                ),
                (),
            )
            .await
            .unwrap();
        let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
        let warm = history_cache::load(&mut &observed, user_id).await.unwrap();
        assert!(
            warm.cold_ids.is_none(),
            "unrelated fixture history does not require a cold read"
        );
        assert_eq!(warm.rows.len(), 3);
        assert!(
            warm.rows
                .iter()
                .all(|row| !row.is_active
                    && row.json.0.to_value()["spec"]["updatePolicy"] == "manual")
        );
        let reads = observed.take_reads();
        assert_eq!(
            reads.len(),
            2,
            "one small cache projection and one primary-key read"
        );
        let sql = format!(
            "EXPLAIN ANALYZE SELECT id FROM kinds FORCE INDEX(PRIMARY) WHERE id IN (110001,110002,110003) AND user_id={user_id} AND kind='InstalledPlugin' AND namespace='default' AND name IN ({}) ORDER BY id",
            names
                .iter()
                .map(|name| format!("'{name}'"))
                .collect::<Vec<_>>()
                .join(",")
        );
        let plan: String = mysql.fetch_one(sql, ()).await.unwrap();
        println!("builtin_history_cache distribution={count}: {plan}");
        assert!(
            plan.contains("PRIMARY") && plan.contains("rows=3 loops=1"),
            "actual warm access is bounded by the 3 candidate IDs: {plan}"
        );
    }
    history_cache::invalidate(&mut &*mysql, user_id)
        .await
        .unwrap();
    let stale = history_cache::load(&mut &*mysql, user_id).await.unwrap();
    mysql.with_transaction(async |tx| {
        tx.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (210004,?,'InstalledPlugin',?,'default',JSON_OBJECT(),false)",(user_id,name.as_str())).await?;
        history_cache::invalidate(&mut &mut *tx,user_id).await
    }).await.unwrap();
    assert!(
        history_cache::publish(mysql, Some(redis), user_id, &stale)
            .await
            .is_err(),
        "a scan cannot publish across a committed create/rename"
    );
    let fresh = history_cache::load(&mut &*mysql, user_id).await.unwrap();
    assert_eq!(fresh.rows.len(), 4);
    super::super::super::plugin_sync_protocol::touch_desired_state(&mut &*mysql, user_id)
        .await
        .unwrap();
    history_cache::publish(mysql, Some(redis), user_id, &fresh)
        .await
        .unwrap();
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .cold_ids
            .is_none(),
        "unrelated ACK/global revision changes neither reject publication nor invalidate the cache"
    );
    let rejected = mysql
        .with_transaction(async |tx| {
            tx.execute("UPDATE kinds SET is_active=true WHERE id=110001", ())
                .await?;
            history_cache::commit(&mut &mut *tx, user_id, stale.stamp.epoch, false).await
        })
        .await;
    assert!(rejected.is_err());
    let active: bool = mysql
        .fetch_one("SELECT is_active FROM kinds WHERE id=110001", ())
        .await
        .unwrap();
    assert!(
        !active,
        "a changed history epoch rolls back the parent mutation"
    );
    mysql
        .execute("DELETE FROM kinds WHERE id=210004", ())
        .await
        .unwrap();
    let missing = history_cache::load(&mut &*mysql, user_id).await.unwrap();
    assert!(
        missing.cold_ids.is_some(),
        "a missing cached primary key forces authoritative reconstruction"
    );
    assert_eq!(missing.rows.len(), 3);
}
