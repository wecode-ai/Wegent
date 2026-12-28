//! One cancellable, consistent account scan; every indexed page is bounded.
use super::*;
use brz_redis::Redis;
use std::time::Duration;

pub(in crate::plugins_installed::builtin_cloud) const PAGE_SIZE: usize = 128;

#[derive(FromMysqlRow)]
struct Candidate {
    id: i64,
    candidate: bool,
}

#[derive(FromMysqlRow)]
struct ActivePartition {
    value: i64,
}

#[derive(FromMysqlRow)]
struct PluginId {
    id: i64,
}

pub(in crate::plugins_installed::builtin_cloud) fn page_statement(
    user_id: i64,
    active: Option<i64>,
    cursor: Option<i64>,
    plugin_ids: &[i64],
) -> (String, Vec<StatementArg>) {
    let names = legacy::installation_names();
    let keys = builtin_plugin_names();
    let mut args = names
        .iter()
        .cloned()
        .map(Str)
        .chain(keys.iter().cloned().map(Str))
        .chain(plugin_ids.iter().copied().map(Int))
        .collect::<Vec<_>>();
    let active_filter = match active {
        Some(value) => format!("is_active={value}"),
        None => "is_active IS NULL".to_owned(),
    };
    // A synthetic lower bound competes with the account lookup on dense pages.
    let seek = if let Some(after) = cursor {
        args.push(Int(after));
        " AND id>?"
    } else {
        ""
    };
    let names = vec!["?"; names.len()].join(",");
    let keys = vec!["?"; keys.len()].join(",");
    let plugins = if plugin_ids.is_empty() {
        "NULL".to_owned()
    } else {
        vec!["?"; plugin_ids.len()].join(",")
    };
    // MySQL 8.0.25 sorts the full range for parameterized equality prefixes.
    // Only typed i64 index-prefix values are literals; the cursor stays bound.
    // Candidate tests are projections, never residual filters before LIMIT.
    (
        format!(
            "SELECT id,COALESCE(name IN ({names}) OR JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.source.pluginKey')) IN ({keys}) OR CAST(JSON_UNQUOTE(JSON_EXTRACT(json,'$.spec.pluginId')) AS SIGNED) IN ({plugins}),false) AS candidate FROM (SELECT id FROM kinds WHERE user_id={user_id} AND kind='InstalledPlugin' AND namespace='default' AND {active_filter}{seek} ORDER BY id LIMIT {PAGE_SIZE}) page STRAIGHT_JOIN kinds USING(id) ORDER BY id"
        ),
        args,
    )
}

async fn bounded<Q: MysqlExecutor, R: Redis, T: FromMysqlRow + Send>(
    query: &mut Q,
    lease: &mut PluginWriteLease<'_, R>,
    statement: (String, Vec<StatementArg>),
) -> MysqlResult<Vec<T>> {
    lease.renew_background().await?;
    let result = tokio::time::timeout_at(lease.deadline, query.fetch_all(statement.0, statement.1))
        .await
        .map_err(|_| coordination_error("plugin_write_busy"))??;
    lease.renew_background().await?;
    Ok(result)
}

/// The stamp read starts the RR snapshot before any mutable active partitions move.
pub(in crate::plugins_installed::builtin_cloud) async fn scan<Q: MysqlExecutor, R: Redis>(
    query: &mut Q,
    lease: &mut PluginWriteLease<'_, R>,
    user_id: i64,
) -> MysqlResult<History> {
    lease.renew_background().await?;
    let stamp = tokio::time::timeout_at(lease.deadline, stamp(query, user_id))
        .await
        .map_err(|_| coordination_error("plugin_write_busy"))??;
    let keys = builtin_plugin_names();
    let plugin_ids: Vec<PluginId> = bounded(query, lease, (format!(
        "SELECT id FROM plugins WHERE owner_user_id=0 AND catalog_namespace='wework-official' AND slug IN ({})",
        vec!["?";keys.len()].join(",")
    ),keys.iter().cloned().map(Str).collect())).await?;
    let plugin_ids = plugin_ids
        .into_iter()
        .map(|plugin| plugin.id)
        .collect::<Vec<_>>();
    let started = Instant::now();
    let mut returned_rows = 0usize;
    let mut pages = 0usize;
    let mut ids = BTreeSet::new();
    let mut active = None;
    loop {
        let mut cursor = None;
        loop {
            let page: Vec<Candidate> = bounded(
                query,
                lease,
                page_statement(user_id, active, cursor, &plugin_ids),
            )
            .await?;
            let Some(last) = page.last() else { break };
            cursor = Some(last.id);
            pages += 1;
            returned_rows += page.len();
            ids.extend(
                page.into_iter()
                    .filter(|row| row.id > 0 && row.candidate)
                    .map(|row| row.id),
            );
        }
        let (filter, args) = match active {
            Some(value) => ("is_active>?", vec![Int(value)]),
            None => ("is_active IS NOT NULL", Vec::new()),
        };
        let partitions: Vec<ActivePartition> = bounded(query, lease, (format!(
            "SELECT CAST(is_active AS SIGNED) AS value FROM kinds WHERE user_id={user_id} AND kind='InstalledPlugin' AND namespace='default' AND {filter} ORDER BY is_active LIMIT 1"
        ),args)).await?;
        let Some(next) = partitions.first() else {
            break;
        };
        active = Some(next.value);
    }
    tracing::info!(
        user_id,
        pages,
        returned_rows,
        candidate_count = ids.len(),
        elapsed_ms = started.elapsed().as_millis() as u64,
        "builtin_history_scan_completed"
    );
    Ok(History {
        rows: Vec::new(),
        stamp,
        ids,
    })
}

pub(in crate::plugins_installed::builtin_cloud) async fn refresh<M: Mysql, R: Redis>(
    mysql: &M,
    redis: Option<&R>,
    user_id: i64,
) -> MysqlResult<bool> {
    super::super::super::plugin_sync_protocol::ensure_sync_state(mysql, redis, user_id).await?;
    let mut lease = match PluginWriteLease::acquire_names_wait(
        redis,
        user_id,
        vec!["@builtin-history".into()],
        Duration::ZERO,
    )
    .await
    {
        Ok(lease) => lease,
        Err(brz_mysql::MysqlError::InvalidQuery { reason }) if reason == "plugin_write_busy" => {
            return Ok(false);
        }
        Err(error) => return Err(error),
    };
    let outcome = async {
        lease.renew_background().await?;
        if tokio::time::timeout_at(lease.deadline, load(&mut &*mysql, user_id))
            .await
            .map_err(|_| coordination_error("plugin_write_busy"))??
            .is_some()
        {
            return Ok(true);
        }
        let history = mysql
            .with_transaction_options(
                MysqlTransactionOptions::default()
                    .with_isolation_level(MysqlIsolationLevel::RepeatableRead),
                async |tx| scan(&mut &mut *tx, &mut lease, user_id).await,
            )
            .await?;
        lease.renew_background().await?;
        tokio::time::timeout_at(lease.deadline, publish(mysql, redis, user_id, &history))
            .await
            .map_err(|_| coordination_error("plugin_write_busy"))??;
        lease.verify_owned().await?;
        Ok(true)
    }
    .await;
    lease.release().await;
    outcome
}
