use super::*;
use brz_mysql::{MysqlArgs, MysqlExecution};

fn largest_actual_rows(plan: &str) -> usize {
    plan.lines()
        .filter_map(|line| line.split("actual time=").nth(1))
        .filter_map(|line| line.split("rows=").nth(1))
        .filter_map(|line| line.split_whitespace().next()?.parse::<usize>().ok())
        .max()
        .expect("EXPLAIN ANALYZE has actual row measurements")
}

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
    // Nullable and non-boolean historical partitions must be complete as well.
    for (id, active) in [(110001_i64, "false"), (110002, "NULL"), (110003, "-7")] {
        mysql.execute(format!("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (?,?,'InstalledPlugin',?,'default',JSON_OBJECT('spec',JSON_OBJECT('enabled',false,'updatePolicy','manual','installState','uninstalled')),{active})"),(id,user_id,name.as_str())).await.unwrap();
    }
    let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
    assert!(
        history_cache::load(&mut &observed, user_id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        observed.take_reads().len(),
        1,
        "cold request reads metadata only"
    );
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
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
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.creationRevisions.unrelated',?,'$.spec.historyMembershipRevisions.unrelated',?,'$.spec.historyMembershipRevision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)+1,'$.spec.historyMembershipTrackedRevision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipTrackedRevision')) AS SIGNED),0)+1,'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(count,count,user_id)).await.unwrap();
        let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
        let warm = history_cache::load(&mut &observed, user_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            warm.ids.len(),
            3,
            "unrelated name slots keep a valid complete cache"
        );
        assert_eq!(warm.rows.len(), 3);
        assert!(
            !warm
                .rows
                .iter()
                .find(|row| row.id == 110002)
                .unwrap()
                .is_active,
            "null history stays inactive"
        );
        assert!(
            warm.rows
                .iter()
                .all(|row| row.json.0.to_value()["spec"]["updatePolicy"] == "manual")
        );
        assert_eq!(
            observed.take_reads().len(),
            2,
            "one fixed projection and one primary-key read"
        );
        let warm_plan: String = mysql
            .fetch_one(
                format!("EXPLAIN ANALYZE {}", history_cache::rows_statement()),
                (brz_mysql::Json([110001_i64, 110002, 110003]), user_id),
            )
            .await
            .unwrap();
        assert!(
            warm_plan.contains("Single-row index lookup on kinds")
                && largest_actual_rows(&warm_plan) == 3,
            "{warm_plan}"
        );
        for cursor in [None, Some(9_000_000_000_000_i64)] {
            let (sql, args) = history_cache::refresh::page_statement(user_id, Some(0), cursor, &[]);
            let plan: String = mysql
                .fetch_one(format!("EXPLAIN ANALYZE {sql}"), args)
                .await
                .unwrap();
            println!("builtin_history_page distribution={count} cursor={cursor:?}: {plan}");
            // Check the access path and row budget independently of physical index names.
            let access = plan.to_ascii_lowercase();
            assert!(
                (access.contains("index range scan on kinds")
                    || access.contains("index lookup on kinds"))
                    && !access.contains("table scan on kinds"),
                "{plan}"
            );
            assert!(
                largest_actual_rows(&plan) <= history_cache::refresh::PAGE_SIZE,
                "bounded indexed page: {plan}"
            );
        }
    }
    history_cache::invalidate(
        &mut &*mysql,
        user_id,
        &BTreeSet::from(["unrelated-rename".into()]),
    )
    .await
    .unwrap();
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_some(),
        "unrelated rename slots preserve builtin membership"
    );
    history_cache::invalidate(&mut &*mysql, user_id, &BTreeSet::from([name.clone()]))
        .await
        .unwrap();
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_none(),
        "a relevant rename makes the complete IDs unavailable"
    );
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let stale = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    legacy_create(mysql, user_id, name, 210004).await;
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_none(),
        "released writers' creation slots invalidate even without the new membership map"
    );
    assert!(
        history_cache::publish(mysql, Some(redis), user_id, &stale)
            .await
            .is_err(),
        "stale publication cannot hide a legacy create"
    );
    let rejected = mysql
        .with_transaction(async |tx| {
            tx.execute("UPDATE kinds SET is_active=true WHERE id=110001", ())
                .await?;
            history_cache::commit(&mut &mut *tx, user_id, &stale, &[]).await
        })
        .await;
    assert!(rejected.is_err());
    let active: bool = mysql
        .fetch_one("SELECT is_active FROM kinds WHERE id=110001", ())
        .await
        .unwrap();
    assert!(
        !active,
        "a changed creation slot rolls back parent mutation"
    );
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let fresh = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fresh.ids.len(), 4);
    super::super::super::plugin_sync_protocol::touch_desired_state(&mut &*mysql, user_id)
        .await
        .unwrap();
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_some(),
        "ordinary ACK/global changes preserve the complete ID cache"
    );
    mysql
        .execute("DELETE FROM kinds WHERE id=210004", ())
        .await
        .unwrap();
    let observed = crate::plugins_installed::test_support::ObservedMysql::new(mysql.clone());
    assert!(
        history_cache::load(&mut &observed, user_id)
            .await
            .unwrap()
            .is_none(),
        "missing IDs defer instead of scanning in a request"
    );
    assert_eq!(observed.take_reads().len(), 2);
    // Rebuild the cold cache on a legacy schema without the account index.
    mysql
        .execute("DROP INDEX ix_kinds_user_kind_ns_active ON kinds", ())
        .await
        .unwrap();
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    assert_eq!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .unwrap()
            .ids,
        BTreeSet::from([110001, 110002, 110003])
    );
    empty_legacy_writer(mysql, redis).await;
    active_move_snapshot(mysql, redis).await;
    old_rust_writer_without_scoped_versions(mysql, redis).await;
}

async fn legacy_create(mysql: &brz_mysql::MysqlService, user_id: i64, name: &str, id: i64) {
    let path = history_cache::version_path("creationRevisions", name);
    mysql.with_transaction(async|tx|{
        tx.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (?,?,'InstalledPlugin',?,'default',JSON_OBJECT('spec',JSON_OBJECT('enabled',false,'updatePolicy','manual','installState','uninstalled')),false)",(id,user_id,name)).await?;
        tx.execute("UPDATE kinds SET json=JSON_SET(json,?,COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,?)) AS SIGNED),0)+1,'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(path.as_str(),path.as_str(),user_id)).await?;
        Ok(())
    }).await.unwrap();
}

async fn empty_legacy_writer(mysql: &brz_mysql::MysqlService, redis: &brz_redis::RedisService) {
    let user = 43;
    assert!(
        history_cache::refresh(mysql, Some(redis), user)
            .await
            .unwrap()
    );
    assert!(
        history_cache::load(&mut &*mysql, user)
            .await
            .unwrap()
            .unwrap()
            .ids
            .is_empty()
    );
    let name = super::super::super::auto_update::kind_name(
        OFFICIAL_CATALOG,
        builtin_plugin_names().first().unwrap(),
    );
    legacy_create(mysql, user, &name, 310001).await;
    assert!(
        load_snapshot(&mut &*mysql, user).await.unwrap().is_none(),
        "an old empty cache cannot be interpreted as authoritative absence after an old-version write"
    );
    assert!(
        history_cache::refresh(mysql, Some(redis), user)
            .await
            .unwrap()
    );
    let snapshot = load_snapshot(&mut &*mysql, user).await.unwrap().unwrap();
    assert_eq!(snapshot.history.ids, BTreeSet::from([310001]));
    assert!(
        plan(&snapshot).unwrap().0.is_empty(),
        "the retained uninstall is not created again"
    );
}

/// Inject a real concurrent uninstall exactly after the inactive partition was scanned.
struct MoveAfterInactive<'a, Tx: MysqlTransaction> {
    transaction: &'a mut Tx,
    mysql: &'a brz_mysql::MysqlService,
    moved: bool,
}
impl<Tx: MysqlTransaction> MysqlExecutor for MoveAfterInactive<'_, Tx> {
    async fn fetch_one<S: AsRef<str> + Send, A: MysqlArgs + Send, T: FromMysqlRow + Send>(
        &mut self,
        sql: S,
        args: A,
    ) -> MysqlResult<T> {
        MysqlTransaction::fetch_one(self.transaction, sql, args).await
    }

    fn fetch<'a, S, A, T>(
        &'a mut self,
        sql: S,
        args: A,
    ) -> impl futures_util::Stream<Item = MysqlResult<T>> + Send + 'a
    where
        S: AsRef<str> + Send + 'a,
        A: MysqlArgs + Send + 'a,
        T: FromMysqlRow + Send + 'a,
    {
        MysqlTransaction::fetch(self.transaction, sql, args)
    }

    async fn fetch_all<S, A, T>(&mut self, sql: S, args: A) -> MysqlResult<Vec<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        if !self.moved && sql.as_ref().contains("AND is_active>? ORDER BY is_active") {
            self.moved = true;
            self.mysql
                .execute("UPDATE kinds SET is_active=false WHERE id=320002", ())
                .await?;
        }
        MysqlTransaction::fetch_all(self.transaction, sql, args).await
    }
    async fn fetch_optional<S, A, T>(&mut self, sql: S, args: A) -> MysqlResult<Option<T>>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
        T: FromMysqlRow + Send,
    {
        MysqlTransaction::fetch_optional(self.transaction, sql, args).await
    }
    async fn execute<S, A>(&mut self, sql: S, args: A) -> MysqlResult<MysqlExecution>
    where
        S: AsRef<str> + Send,
        A: MysqlArgs + Send,
    {
        MysqlTransaction::execute(self.transaction, sql, args).await
    }
}

async fn active_move_snapshot(mysql: &brz_mysql::MysqlService, redis: &brz_redis::RedisService) {
    let user = 44;
    super::super::super::plugin_sync_protocol::ensure_sync_state(mysql, Some(redis), user)
        .await
        .unwrap();
    let name = legacy::installation_names().first().unwrap().clone();
    let key = builtin_plugin_names().first().unwrap();
    mysql.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (320001,?,'InstalledPlugin',?,'default',JSON_OBJECT(),false),(320002,?,'InstalledPlugin','historical-arbitrary-name','default',JSON_OBJECT('spec',JSON_OBJECT('source',JSON_OBJECT('pluginKey',?))),true)",(user,name,user,key.as_str())).await.unwrap();
    let mut lease = PluginWriteLease::acquire_names_wait(
        Some(redis),
        user,
        vec!["@builtin-history".into()],
        std::time::Duration::ZERO,
    )
    .await
    .unwrap();
    let history=mysql.with_transaction_options(
        MysqlTransactionOptions::default().with_isolation_level(MysqlIsolationLevel::RepeatableRead),
        async|tx|{
            let mut moved=MoveAfterInactive{transaction:tx,mysql,moved:false};
            let history=history_cache::refresh::scan(&mut moved,&mut lease,user).await?;
            assert!(moved.moved,"the writer moved an active candidate into the already-scanned inactive partition");
            Ok(history)
        }
    ).await.unwrap();
    assert_eq!(
        history.ids,
        BTreeSet::from([320001, 320002]),
        "one RR snapshot retains the concurrently uninstalled arbitrary-name candidate"
    );
    history_cache::publish(mysql, Some(redis), user, &history)
        .await
        .unwrap();
    lease.release().await;
    let warm = history_cache::load(&mut &*mysql, user)
        .await
        .unwrap()
        .unwrap();
    assert!(
        warm.rows.iter().all(|row| !row.is_active),
        "current status is reread rather than cached from the RR snapshot"
    );
}

/// The previous cloud writer advanced only the legacy epoch, not name slots.
async fn old_rust_writer_without_scoped_versions(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
) {
    let user_id = 45;
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let ancient = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    assert!(ancient.ids.is_empty());
    let name = super::super::super::auto_update::kind_name(
        OFFICIAL_CATALOG,
        builtin_plugin_names().first().unwrap(),
    );
    old_rust_create(mysql, user_id, &name, 330001).await;
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_none(),
        "an old Rust create must invalidate even an empty cache without name-slot updates"
    );
    history_cache::invalidate(
        &mut &*mysql,
        user_id,
        &BTreeSet::from(["unrelated-new-writer".into()]),
    )
    .await
    .unwrap();
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_none(),
        "a later tracked writer cannot wash out an unknown writer's difference"
    );
    assert!(
        history_cache::publish(mysql, Some(redis), user_id, &ancient)
            .await
            .is_err()
    );
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let first = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first.stamp.legacy_revision, 1);
    assert_eq!(first.ids, BTreeSet::from([330001]));
    assert!(!first.rows[0].is_active);
    assert_eq!(
        first.rows[0].json.0.to_value()["spec"]["updatePolicy"],
        "manual"
    );
    history_cache::publish(mysql, Some(redis), user_id, &first)
        .await
        .unwrap();
    let counters = legacy_counters(mysql, user_id).await;
    assert_eq!(
        (counters.epoch, counters.tracked),
        (2, 1),
        "publication does not reset the tracked contribution or the legacy difference"
    );
    assert!(
        history_cache::publish(mysql, Some(redis), user_id, &ancient)
            .await
            .is_err(),
        "a pre-write scan never becomes valid again after cache publication"
    );

    old_rust_create(mysql, user_id, &name, 330002).await;
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_none()
    );
    let rejected = mysql
        .with_transaction(async |tx| {
            tx.execute("UPDATE kinds SET is_active=true WHERE id=330001", ())
                .await?;
            history_cache::commit(&mut &mut *tx, user_id, &first, &[]).await
        })
        .await;
    assert!(
        rejected.is_err(),
        "a stale difference also fences parent writes"
    );
    let active: bool = mysql
        .fetch_one("SELECT is_active FROM kinds WHERE id=330001", ())
        .await
        .unwrap();
    assert!(!active);
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let current = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.stamp.legacy_revision, 2);
    assert_eq!(current.ids, BTreeSet::from([330001, 330002]));
    assert!(
        history_cache::publish(mysql, Some(redis), user_id, &ancient)
            .await
            .is_err()
    );
    assert!(
        history_cache::publish(mysql, Some(redis), user_id, &first)
            .await
            .is_err(),
        "neither old difference can reappear through an ABA reset"
    );
    let other = legacy::installation_names()
        .iter()
        .find(|candidate| **candidate != name)
        .unwrap()
        .clone();
    mysql.with_transaction(async|tx|{
        tx.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (330003,?,'InstalledPlugin',?,'default',JSON_OBJECT(),false)",(user_id,other.as_str())).await?;
        history_cache::commit(&mut &mut *tx,user_id,&current,&[(other.clone(),330003)]).await
    }).await.unwrap();
    let created = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        created.stamp.legacy_revision, 2,
        "a tracked create preserves the monotonic unknown-writer count"
    );
    assert_eq!(
        created.ids,
        BTreeSet::from([330001, 330002, 330003]),
        "new IDs join the ready cache atomically"
    );
    let counters = legacy_counters(mysql, user_id).await;
    assert_eq!((counters.epoch, counters.tracked), (4, 2));
    v1_cache_isolation(mysql, redis).await;
    invalid_legacy_counters(mysql, redis).await;
    rename_counter_boundaries(mysql, redis).await;
}

async fn old_rust_create(mysql: &brz_mysql::MysqlService, user_id: i64, name: &str, id: i64) {
    mysql.with_transaction(async|tx|{
        tx.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (?,?,'InstalledPlugin',?,'default',JSON_OBJECT('spec',JSON_OBJECT('pluginId',9001,'enabled',false,'updatePolicy','manual','installState','uninstalled')),false)",(id,user_id,name)).await?;
        tx.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.historyMembershipRevision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0)+1,'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1),updated_at=NOW() WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account' AND is_active=true",(user_id,)).await?;
        Ok(())
    }).await.unwrap();
}

#[derive(FromMysqlRow)]
struct LegacyCounters {
    epoch: i64,
    tracked: i64,
}
async fn legacy_counters(mysql: &brz_mysql::MysqlService, user_id: i64) -> LegacyCounters {
    mysql.fetch_one("SELECT COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipRevision')) AS SIGNED),0) AS epoch,COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.historyMembershipTrackedRevision')) AS SIGNED),0) AS tracked FROM kinds WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(user_id,)).await.unwrap()
}

async fn v1_cache_isolation(mysql: &brz_mysql::MysqlService, redis: &brz_redis::RedisService) {
    let user_id = 46;
    super::super::super::plugin_sync_protocol::ensure_sync_state(mysql, Some(redis), user_id)
        .await
        .unwrap();
    let old_cache = json!({"version":1,"epoch":0,"names":legacy::installation_names(),"ids":[]});
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.builtinCloudHistory',CAST(? AS JSON)) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(old_cache.to_string(),user_id)).await.unwrap();
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_none(),
        "v2 never falls back to the old cache format"
    );
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let preserved:String=mysql.fetch_one("SELECT CAST(JSON_EXTRACT(json,'$.spec.builtinCloudHistory') AS CHAR CHARACTER SET utf8mb4) FROM kinds WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(user_id,)).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&preserved).unwrap(),
        old_cache,
        "v2 publication leaves the rollback cache untouched"
    );
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.builtinCloudHistory',CAST(? AS JSON),'$.spec.revision',COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.revision')) AS SIGNED),0)+1) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(old_cache.to_string(),user_id)).await.unwrap();
    assert!(
        history_cache::load(&mut &*mysql, user_id)
            .await
            .unwrap()
            .is_some(),
        "old cache publishers cannot overwrite the separate ready v2 cache"
    );
}

async fn invalid_legacy_counters(mysql: &brz_mysql::MysqlService, redis: &brz_redis::RedisService) {
    let user_id = 47;
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    for (epoch, tracked) in [(-1, -1), (0, 1), (1, -1), (i64::MAX, 0)] {
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.historyMembershipRevision',?,'$.spec.historyMembershipTrackedRevision',?) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(epoch,tracked,user_id)).await.unwrap();
        assert!(
            history_cache::load(&mut &*mysql, user_id).await.is_err(),
            "invalid physical counters cannot masquerade as a valid difference"
        );
    }
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.historyMembershipRevision',?,'$.spec.historyMembershipTrackedRevision',0) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(i64::MAX-1,user_id)).await.unwrap();
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let boundary = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    let name = legacy::installation_names().first().unwrap().clone();
    let rejected=mysql.with_transaction(async|tx|{
        tx.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (340001,?,'InstalledPlugin',?,'default',JSON_OBJECT(),false)",(user_id,name.as_str())).await?;
        history_cache::commit(&mut &mut *tx,user_id,&boundary,&[(name.clone(),340001)]).await
    }).await;
    assert!(
        rejected.is_err(),
        "counter exhaustion rejects and rolls back a structural write atomically"
    );
    let count: i64 = mysql
        .fetch_one("SELECT COUNT(*) FROM kinds WHERE id=340001", ())
        .await
        .unwrap();
    assert_eq!(count, 0);
    assert_eq!(legacy_counters(mysql, user_id).await.epoch, i64::MAX - 1);
}

async fn rename_counter_boundaries(
    mysql: &brz_mysql::MysqlService,
    redis: &brz_redis::RedisService,
) {
    let user_id = 48;
    let names = legacy::installation_names();
    let original = names.first().unwrap().clone();
    let target = names.iter().nth(1).unwrap().clone();
    mysql.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,json,is_active) VALUES (350001,?,'InstalledPlugin',?,'default',JSON_OBJECT('spec',JSON_OBJECT('enabled',false,'updatePolicy','manual')),false)",(user_id,original.as_str())).await.unwrap();
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let before = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    let path = history_cache::version_path("historyMembershipRevisions", &target);
    let affected = BTreeSet::from([original.clone(), target.clone()]);
    for invalid in [
        json!(i64::MAX - 1),
        json!(1_u64 << 63),
        json!(u64::MAX),
        json!("0"),
        json!(0.0),
        json!(-1),
        Value::Null,
    ] {
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,?,CAST(? AS JSON)) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(path.as_str(),invalid.to_string(),user_id)).await.unwrap();
        let renamed=mysql.with_transaction(async|tx|{
            tx.execute("UPDATE kinds SET name=? WHERE id=350001 AND user_id=? AND kind='InstalledPlugin' AND namespace='default'",(target.as_str(),user_id)).await?;
            history_cache::invalidate(&mut &mut *tx,user_id,&affected).await
        }).await;
        assert!(
            renamed.is_err(),
            "a malformed or exhausted target slot must reject and roll back rename: {invalid}"
        );
        let name:String=mysql.fetch_one("SELECT name FROM kinds WHERE id=350001 AND user_id=? AND kind='InstalledPlugin' AND namespace='default'",(user_id,)).await.unwrap();
        assert_eq!(name, original);
        assert!(
            history_cache::publish(mysql, Some(redis), user_id, &before)
                .await
                .is_err(),
            "a malformed concurrent slot cannot be accepted through numeric coercion"
        );
        let counters = legacy_counters(mysql, user_id).await;
        assert_eq!((counters.epoch, counters.tracked), (0, 0));
    }
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,?,0) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(path.as_str(),user_id)).await.unwrap();
    for (epoch, tracked) in [
        (json!("0"), json!(0)),
        (json!(0), json!("0")),
        (json!(0.0), json!(0)),
        (json!(u64::MAX), json!(u64::MAX)),
    ] {
        mysql.execute("UPDATE kinds SET json=JSON_SET(json,'$.spec.historyMembershipRevision',CAST(? AS JSON),'$.spec.historyMembershipTrackedRevision',CAST(? AS JSON)) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(epoch.to_string(),tracked.to_string(),user_id)).await.unwrap();
        let renamed=mysql.with_transaction(async|tx|{
            tx.execute("UPDATE kinds SET name=? WHERE id=350001 AND user_id=? AND kind='InstalledPlugin' AND namespace='default'",(target.as_str(),user_id)).await?;
            history_cache::invalidate(&mut &mut *tx,user_id,&affected).await
        }).await;
        assert!(
            renamed.is_err(),
            "legacy counter JSON types must be checked before coercion"
        );
        let name:String=mysql.fetch_one("SELECT name FROM kinds WHERE id=350001 AND user_id=? AND kind='InstalledPlugin' AND namespace='default'",(user_id,)).await.unwrap();
        assert_eq!(name, original);
        assert!(
            history_cache::publish(mysql, Some(redis), user_id, &before)
                .await
                .is_err()
        );
        assert!(
            history_cache::commit(&mut &*mysql, user_id, &before, &[])
                .await
                .is_err()
        );
    }
    mysql.execute("UPDATE kinds SET json=JSON_SET(json,?,CAST(? AS JSON),'$.spec.historyMembershipRevision',0,'$.spec.historyMembershipTrackedRevision',0) WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(path.as_str(),(i64::MAX-2).to_string(),user_id)).await.unwrap();
    let native_type:String=mysql.fetch_one("SELECT CAST(JSON_TYPE(JSON_EXTRACT(json,?)) AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci AS native_type FROM kinds WHERE user_id=? AND kind='PluginSyncState' AND namespace='plugin-sync' AND name='account'",(path.as_str(),user_id)).await.unwrap();
    assert_eq!(native_type, "UNSIGNED INTEGER");
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let supported = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    history_cache::publish(mysql, Some(redis), user_id, &supported)
        .await
        .unwrap();
    history_cache::commit(&mut &*mysql, user_id, &supported, &[])
        .await
        .unwrap();
    mysql.with_transaction(async|tx|{
        tx.execute("UPDATE kinds SET name=? WHERE id=350001 AND user_id=? AND kind='InstalledPlugin' AND namespace='default'",(target.as_str(),user_id)).await?;
        history_cache::invalidate(&mut &mut *tx,user_id,&affected).await
    }).await.unwrap();
    assert!(
        history_cache::refresh(mysql, Some(redis), user_id)
            .await
            .unwrap()
    );
    let last = history_cache::load(&mut &*mysql, user_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        last.stamp.versions[&target][1],
        i64::MAX - 1,
        "the last valid increment remains usable"
    );
}
