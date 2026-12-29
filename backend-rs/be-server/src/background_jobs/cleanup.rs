//! Cursor-based executor maintenance with archive-before-delete safeguards.

use crate::executor_manager::ExecutorManager;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Duration,
};

use crate::sql_support::{StatementArg, render_source_text};
use anyhow::{Context, Result};
use brz_collections::BrzHashSet;
use brz_mysql::{Json, MysqlRow};
use brz_redis::{Redis, RedisBytes};
use chrono::{Local, NaiveDateTime};
use futures_util::TryStreamExt;
use serde_json::{Value, json};
use wegent_task_store::task_store_maintenance::EXECUTOR_COLUMNS;

use super::{BackgroundJobRegistry, JobContext, with_lock_watchdog};
use crate::{task_store_maintenance::MaintenanceScan, task_view_state::CompletionHooks};

const JOB: &str = "executor_cleanup";
const CURSOR: &str = "executor_cleanup_cursor";
pub(crate) const COMPLETION_CLEANUP: &str = "completion_executor_cleanup";

// Keep completion retries separate from the migrated executor cleanup scan.
pub(super) fn register_native(
    registry: &mut BackgroundJobRegistry,
    state: Arc<CompletionHooks>,
) -> Result<()> {
    registry.register(COMPLETION_CLEANUP, move |context, _| {
        let state = state.clone();
        async move {
            Ok(with_lock_watchdog(
                &state.background_jobs,
                &context,
                "wegent:lock:completion_cleanup_cursor",
                Duration::from_secs(30),
                || async {
                    crate::internal_callback::completion::SubscriptionCleanupJob::retry_pending(
                        &state,
                    )
                    .await?;
                    Ok(json!({"status":"ok"}))
                },
            )
            .await?
            .unwrap_or_else(|| json!({"skipped":"lock_busy"})))
        }
    })?;
    registry.interval(COMPLETION_CLEANUP, Duration::from_secs(60), true)?;
    Ok(())
}

pub(super) fn register(
    registry: &mut BackgroundJobRegistry,
    state: Arc<CompletionHooks>,
) -> Result<()> {
    registry.register(JOB, move |context, _| {
        let state = state.clone();
        async move {
            let views = &state.mutations.views;
            if let Ok(Some(saved)) = read_cursor(views.redis.as_ref()).await {
                let interval =
                    i64::try_from(number("TASK_EXECUTOR_CLEANUP_INTERVAL_SECONDS", 600)?)?;
                let now = Local::now().naive_local();
                if recently_executed(&saved, now, interval) {
                    return Ok(json!({"skipped":"recently_executed"}));
                }
            }
            Ok(with_lock_watchdog(
                &state.background_jobs,
                &context,
                "wegent:lock:executor_cleanup_lock",
                Duration::from_secs(300),
                || {
                    cleanup(
                        &views.mysql,
                        views.redis.as_ref(),
                        &views.task_store,
                        &views.attachment_http,
                        &state.mutations.executor_manager,
                        &context,
                    )
                },
            )
            .await?
            .unwrap_or_else(|| json!({"skipped":"lock_busy"})))
        }
    })?;
    registry.max_failures(JOB, 1)?;
    registry.timeout(JOB, None)?;
    registry.startup(JOB, Duration::ZERO)?;
    registry.interval(
        JOB,
        Duration::from_secs(number("TASK_EXECUTOR_CLEANUP_INTERVAL_SECONDS", 600)?),
        false,
    )
}

struct Settings {
    chat_hours: i64,
    code_hours: i64,
    stale_hours: i64,
    primary_batch: usize,
    lookback_hours: i64,
    lookback_limit: usize,
}

impl Settings {
    fn load() -> Result<Self> {
        Ok(Self {
            chat_hours: i64::try_from(number("CHAT_TASK_EXECUTOR_DELETE_AFTER_HOURS", 2)?)?,
            code_hours: i64::try_from(number("CODE_TASK_EXECUTOR_DELETE_AFTER_HOURS", 24)?)?,
            stale_hours: i64::try_from(number(
                "STALE_NON_TERMINAL_TASK_EXECUTOR_DELETE_AFTER_HOURS",
                24,
            )?)?,
            primary_batch: usize::try_from(number(
                "TASK_EXECUTOR_CLEANUP_PRIMARY_SCAN_BATCH_SIZE",
                2000,
            )?)?,
            lookback_hours: i64::try_from(number("TASK_EXECUTOR_CLEANUP_LOOKBACK_HOURS", 96)?)?,
            lookback_limit: usize::try_from(number(
                "TASK_EXECUTOR_CLEANUP_LOOKBACK_SCAN_LIMIT",
                500,
            )?)?,
        })
    }
}

fn number(name: &str, default: u64) -> Result<u64> {
    let value = crate::config::env_or_dotenv(name)
        .map(|value| value.parse::<u64>())
        .transpose()?
        .unwrap_or(default);
    if value == 0 {
        anyhow::bail!("{name} must be positive");
    }
    Ok(value)
}

#[derive(Clone)]
struct Subtask {
    id: i64,
    task_id: i64,
    status: String,
    namespace: String,
    executor: String,
    deleted: bool,
    updated: NaiveDateTime,
}

impl Subtask {
    fn read(row: MysqlRow) -> Result<Self> {
        Ok(Self {
            id: row.get_required("id")?,
            task_id: row.get_required("task_id")?,
            status: row.get_required("status")?,
            namespace: row.get::<String>("executor_namespace")?.unwrap_or_default(),
            executor: row.get::<String>("executor_name")?.unwrap_or_default(),
            deleted: row.get::<bool>("executor_deleted_at")?.unwrap_or(false),
            updated: row.get_required("updated_at")?,
        })
    }

    fn eligible(&self, cutoff: NaiveDateTime) -> bool {
        matches!(
            self.status.as_str(),
            "PENDING" | "COMPLETED" | "FAILED" | "CANCELLED"
        ) && self.updated <= cutoff
            && !self.executor.is_empty()
            && !self.executor.starts_with("device-")
            && !self.deleted
    }
}

struct Task {
    id: i64,
    owner: i64,
    payload: Value,
    updated: NaiveDateTime,
}

impl Task {
    fn read(row: MysqlRow) -> Option<Self> {
        use wegent_task_store::projection::task_column;
        let kind = task_column::<String>(&row, "kind")?;
        let active = task_column::<i8>(&row, "is_active")?;
        let payload = task_column::<Json<Value>>(&row, "json")?.0;
        if kind != "Task" || ![1, 2].contains(&active) || !valid_task_payload(&payload) {
            return None;
        }
        Some(Self {
            id: task_column(&row, "id")?,
            owner: task_column(&row, "user_id")?,
            updated: task_column(&row, "updated_at")?,
            payload,
        })
    }

    fn eligible(
        &self,
        subtask: &Subtask,
        settings: &Settings,
        now: NaiveDateTime,
        chat_cutoff: NaiveDateTime,
    ) -> bool {
        let labels = &self.payload["metadata"]["labels"];
        if labels["preserveExecutor"] == "true" {
            return false;
        }
        let status = self.payload["status"]["status"]
            .as_str()
            .unwrap_or("PENDING");
        if !matches!(status, "PENDING" | "COMPLETED" | "FAILED" | "CANCELLED")
            && self.updated > now - chrono::Duration::hours(settings.stale_hours)
        {
            return false;
        }
        if labels["taskType"] == "code"
            && subtask.updated > now - chrono::Duration::hours(settings.code_hours)
        {
            return false;
        }
        labels["type"] == "subscription" || self.updated <= chat_cutoff
    }
}

fn valid_task_payload(value: &Value) -> bool {
    value.get("metadata").is_some_and(Value::is_object)
        && value.get("spec").is_some_and(Value::is_object)
        && value["metadata"].get("name").is_some_and(Value::is_string)
        && value["metadata"]
            .get("namespace")
            .is_some_and(Value::is_string)
}

async fn cleanup_now() -> Result<NaiveDateTime> {
    Ok(chrono::DateTime::<Local>::from(std::time::SystemTime::now()).naive_local())
}

/// Both database scans use one wall-clock sample. Age checks on already
/// delivered rows use the same instant in their data's clock domain.
#[derive(Clone, Copy)]
struct CleanupTimes {
    database: NaiveDateTime,
    records: NaiveDateTime,
}

impl CleanupTimes {
    async fn sample() -> Result<Self> {
        let database = Local::now().naive_local();
        let records = database;
        Ok(Self { database, records })
    }

    fn cutoff(self, settings: &Settings) -> NaiveDateTime {
        self.database - chrono::Duration::hours(settings.chat_hours)
    }

    fn lookback(self, settings: &Settings) -> MaintenanceScan {
        MaintenanceScan::CleanupLookback {
            after: self.database - chrono::Duration::hours(settings.lookback_hours),
            cutoff: self.cutoff(settings),
            limit: settings.lookback_limit,
        }
    }
}

async fn read_cursor(optional_redis: Option<&RedisService>) -> Result<Option<Value>> {
    let redis = optional_redis.context("executor cleanup requires persisted Redis cursor")?;
    let saved = redis
        .get::<_, RedisBytes>(CURSOR)
        .await?
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes.as_ref()).ok());
    Ok(saved)
}

fn recently_executed(saved: &Value, now: NaiveDateTime, interval: i64) -> bool {
    saved["updated_at"]
        .as_str()
        .and_then(|value| NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f").ok())
        .is_some_and(|at| now - at < chrono::Duration::seconds(interval))
}

async fn cleanup(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    attachment_http: &brz_http::Client,
    executor_manager: &ExecutorManager,
    context: &JobContext,
) -> Result<Value> {
    let settings = Settings::load()?;
    let times = CleanupTimes::sample().await?;
    let now = times.records;
    // Re-read under the lease. A competing worker may have advanced the cursor.
    let saved = read_cursor(redis).await?;
    let mut last_id = match saved.and_then(|value| value["last_scanned_subtask_id"].as_i64()) {
        Some(id) => id.max(0),
        None => initial_cursor(task_store, times.database).await?,
    };
    let cutoff = times.cutoff(&settings);
    let mut scanned = 0;
    let mut deleted = 0;
    for _ in 0..50 {
        check_cancel(context)?;
        if deleted >= 2000 {
            break;
        }
        let rows = task_store
            .scan_maintenance_subtasks(&MaintenanceScan::CleanupPrimary {
                last_id,
                cutoff,
                limit: settings.primary_batch,
            })
            .await?;
        if rows.is_empty() {
            break;
        }
        let rows = rows
            .into_iter()
            .map(Subtask::read)
            .collect::<Result<Vec<_>>>()?;
        scanned += rows.len();
        last_id = rows.last().context("nonempty cleanup batch")?.id;
        write_cursor(redis, last_id, now).await?;
        deleted += cleanup_batch(
            mysql,
            task_store,
            attachment_http,
            executor_manager,
            context,
            rows,
            &settings,
            now,
        )
        .await?;
    }
    if deleted < 2000 {
        let rows = task_store
            .scan_maintenance_subtasks(&times.lookback(&settings))
            .await?;
        scanned += rows.len();
        deleted += cleanup_batch(
            mysql,
            task_store,
            attachment_http,
            executor_manager,
            context,
            rows.into_iter().map(Subtask::read).collect::<Result<_>>()?,
            &settings,
            now,
        )
        .await?;
    }
    Ok(json!({"scanned":scanned,"deleted":deleted,"last_scanned_subtask_id":last_id}))
}

async fn initial_cursor(task_store: &Arc<dyn TaskStore>, now: NaiveDateTime) -> Result<i64> {
    let recent = task_store
        .scan_maintenance_subtasks(&MaintenanceScan::CursorRecent {
            created_after: now - chrono::Duration::days(7),
        })
        .await?;
    if let Some(row) = recent.first() {
        return Ok(row.get_required::<i64>("id")?.saturating_sub(1).max(0));
    }
    let latest = task_store
        .scan_maintenance_subtasks(&MaintenanceScan::CursorLatest)
        .await?;
    Ok(latest
        .first()
        .map(|row| row.get_required::<i64>("id"))
        .transpose()?
        .unwrap_or(0)
        .max(0))
}

async fn write_cursor(
    redis: Option<&RedisService>,
    last_id: i64,
    now: NaiveDateTime,
) -> Result<()> {
    redis.context("executor cleanup Redis cursor unavailable")?.set(CURSOR, json!({
        "last_scanned_subtask_id":last_id, "updated_at":now.format("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
    }).to_string()).await?;
    Ok(())
}

#[derive(Default)]
struct Group {
    tasks: Vec<i64>,
    subtasks: BTreeMap<i64, BTreeSet<i64>>,
    latest: Option<NaiveDateTime>,
    blocked: bool,
}

impl Group {
    fn add(&mut self, subtask: &Subtask) {
        self.subtasks
            .entry(subtask.task_id)
            .or_default()
            .insert(subtask.id);
        self.latest = Some(
            self.latest
                .map_or(subtask.updated, |value| value.max(subtask.updated)),
        );
    }
}

fn task_bindings(table: &str, task_id: i64) -> String {
    format!(
        "SELECT {EXECUTOR_COLUMNS} \nFROM {table} \nWHERE {table}.task_id = {task_id} \
         AND {table}.executor_name IS NOT NULL AND {table}.executor_name != '' \
         AND {table}.executor_deleted_at = false",
    )
}

/// The shared-executor check uses the base mapper and first-seen key order.
/// Keep dynamic values in the driver's literal encoder, outside the projection.
fn shared_bindings(keys: &[(String, String)]) -> Result<String> {
    let mut filters = Vec::with_capacity(keys.len());
    for (namespace, name) in keys {
        filters.push(render_source_text(
            "coalesce(subtasks.executor_namespace, ?) = ? AND subtasks.executor_name = ?",
            &[
                StatementArg::Str(String::new()),
                StatementArg::Str(namespace.clone()),
                StatementArg::Str(name.clone()),
            ],
        )?);
    }
    let mut condition = filters.join(" OR ");
    if filters.len() > 1 {
        condition = format!("({condition})");
    }
    Ok(format!(
        "SELECT {EXECUTOR_COLUMNS} \nFROM subtasks \nWHERE subtasks.executor_name IS NOT NULL \
         AND subtasks.executor_name != '' AND subtasks.executor_deleted_at = false AND {condition}",
    ))
}

type Key = (String, String);

#[derive(Default)]
struct Bindings {
    keys: Vec<Key>,
    groups: BTreeMap<Key, Group>,
}

impl Bindings {
    async fn load_task(&mut self, mysql: &MysqlService, table: &str, id: i64) -> Result<()> {
        let mut rows = std::pin::pin!(mysql.fetch(task_bindings(table, id), ()));
        while let Some(row) = rows.try_next().await? {
            let subtask = Subtask::read(row)?;
            if subtask.executor.is_empty() || subtask.deleted {
                continue;
            }
            let key = (subtask.namespace.clone(), subtask.executor.clone());
            let group = self.groups.entry(key).or_insert_with_key(|key| {
                self.keys.push(key.clone());
                Group::default()
            });
            if !group.subtasks.contains_key(&id) {
                group.tasks.push(id);
            }
            group.add(&subtask);
        }
        Ok(())
    }

    fn check_shared(&mut self, key: Key, task_id: i64, id: i64, updated: NaiveDateTime) {
        if let Some(group) = self.groups.get_mut(&key) {
            if let Some(ids) = group.subtasks.get_mut(&task_id) {
                ids.insert(id);
                group.latest = Some(group.latest.map_or(updated, |at| at.max(updated)));
            } else {
                group.blocked = true;
            }
        }
    }

    fn remove_index_rows(&mut self, resolved: &BTreeMap<i64, String>) {
        for group in self.groups.values_mut() {
            group.tasks.retain(|id| !resolved.contains_key(id));
            group.subtasks.retain(|id, _| !resolved.contains_key(id));
        }
    }

    /// The base mapper's result alone cannot establish exclusive use when
    /// runtime bindings can also live in other tables. Revalidate before any
    /// archive or deletion. Every read failure aborts the entire batch.
    async fn verify_shards(
        &mut self,
        mysql: &MysqlService,
        task_store: &Arc<dyn TaskStore>,
        context: &JobContext,
        indirect: Vec<i64>,
    ) -> Result<()> {
        let tables = task_store.subtask_tables();
        if tables.len() == 1 {
            return Ok(());
        }
        let mut resolved = BTreeMap::new();
        for id in indirect {
            let pair = task_store.message_edit_tables(id).await?;
            if pair.subtasks != task_store.cleanup_subtask_table(id) {
                resolved.insert(id, pair.subtasks);
            }
        }
        if !resolved.is_empty() {
            self.remove_index_rows(&resolved);
            for (&id, table) in &resolved {
                self.load_task(mysql, table, id).await?;
            }
        }
        if self.keys.is_empty() {
            return Ok(());
        }
        // A narrow, streaming read checks the other models without retaining
        // their prompts/results. Include the base again for newly resolved keys.
        let names = self
            .keys
            .iter()
            .map(|(_, name)| render_source_text("?", &[StatementArg::Str(name.clone())]))
            .collect::<brz_mysql::MysqlResult<Vec<_>>>()?
            .join(", ");
        for table in tables {
            if table == "subtasks" && resolved.is_empty() {
                continue;
            }
            check_cancel(context)?;
            let statement = format!(
                "SELECT id, task_id, executor_namespace, executor_name, updated_at FROM {table} \
                 WHERE executor_deleted_at = false AND executor_name IN ({names})"
            );
            type Binding = (i64, i64, Option<String>, String, NaiveDateTime);
            let mut rows = std::pin::pin!(mysql.fetch::<_, _, Binding>(statement, ()));
            while let Some((id, task_id, ns, executor, updated)) = rows.try_next().await? {
                let key = (ns.unwrap_or_default(), executor);
                if resolved.get(&task_id).is_some_and(|live| live != &table) {
                    // A stale index row cannot authorize mutation of the copy.
                    if let Some(group) = self.groups.get_mut(&key)
                        && !group
                            .subtasks
                            .get(&task_id)
                            .is_some_and(|ids| ids.contains(&id))
                    {
                        group.blocked = true;
                    }
                    continue;
                }
                self.check_shared(key, task_id, id, updated);
            }
        }
        Ok(())
    }
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn cleanup_batch(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    attachment_http: &brz_http::Client,
    executor_manager: &ExecutorManager,
    context: &JobContext,
    rows: Vec<Subtask>,
    settings: &Settings,
    now: NaiveDateTime,
) -> Result<usize> {
    let cutoff = now - chrono::Duration::hours(settings.chat_hours);
    let candidates = rows
        .into_iter()
        .filter(|row| row.eligible(cutoff))
        .collect::<Vec<_>>();
    if candidates.is_empty() {
        return Ok(0);
    }
    let ids = candidates
        .iter()
        .map(|row| row.task_id)
        .collect::<BrzHashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let tasks = task_store
        .list_cleanup_tasks(&ids)
        .await?
        .into_iter()
        .filter_map(Task::read)
        .map(|task| (task.id, task))
        .collect::<BTreeMap<_, _>>();
    // Chat uses the scan cutoff, while stale and code ages are evaluated
    // after loading the candidate task projections.
    let filtered_at = cleanup_now().await?;
    let valid = candidates
        .iter()
        .filter(|row| {
            tasks
                .get(&row.task_id)
                .is_some_and(|task| task.eligible(row, settings, filtered_at, cutoff))
        })
        .map(|row| row.task_id)
        .collect::<BrzHashSet<_>>();
    let mut bindings = Bindings::default();
    let mut indirect = Vec::new();
    for id in valid {
        check_cancel(context)?;
        if task_store.task_lookup(id).is_some() {
            indirect.push(id);
        }
        let table = task_store.cleanup_subtask_table(id);
        bindings.load_task(mysql, &table, id).await?;
    }
    // Release the read before resolving additional tables or doing archive I/O.
    if !bindings.keys.is_empty() {
        let mut shared = std::pin::pin!(mysql.fetch(shared_bindings(&bindings.keys)?, ()));
        while let Some(row) = shared.try_next().await? {
            let subtask = Subtask::read(row)?;
            bindings.check_shared(
                (subtask.namespace, subtask.executor),
                subtask.task_id,
                subtask.id,
                subtask.updated,
            );
        }
    }
    bindings
        .verify_shards(mysql, task_store, context, indirect)
        .await?;
    let mut deleted = 0;
    let Bindings { keys, mut groups } = bindings;
    for key in keys {
        let group = groups
            .remove(&key)
            .expect("group indexed on first insertion");
        let (namespace, executor) = key;
        check_cancel(context)?;
        if group.tasks.is_empty() || group.blocked || executor.starts_with("device-") {
            continue;
        }
        match delete_group(
            task_store,
            attachment_http,
            executor_manager,
            context,
            &tasks,
            &group,
            &namespace,
            &executor,
            now,
        )
        .await
        {
            Ok(true) => deleted += 1,
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(%error, executor, namespace, "executor cleanup group failed")
            }
        }
    }
    Ok(deleted)
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
async fn delete_group(
    task_store: &Arc<dyn TaskStore>,
    attachment_http: &brz_http::Client,
    executor_manager: &ExecutorManager,
    context: &JobContext,
    tasks: &BTreeMap<i64, Task>,
    group: &Group,
    namespace: &str,
    executor: &str,
    now: NaiveDateTime,
) -> Result<bool> {
    let mut latest = group.latest;
    let mut archive_failed = false;
    for id in &group.tasks {
        let task = tasks
            .get(id)
            .context("cleanup task disappeared from snapshot")?;
        latest = Some(latest.map_or(task.updated, |value| value.max(task.updated)));
        check_cancel(context)?;
        if let Err(error) = crate::archive_task_workspace(
            task_store,
            attachment_http,
            executor_manager,
            *id,
            task.owner,
            executor,
            namespace,
        )
        .await
        {
            tracing::warn!(%error, task_id=*id, "workspace archive failed before executor cleanup");
            archive_failed = true;
            break;
        }
    }
    // All task activity must be included even when one archive failed early.
    for id in &group.tasks {
        if let Some(task) = tasks.get(id) {
            latest = Some(latest.map_or(task.updated, |value| value.max(task.updated)));
        }
    }
    if archive_failed && latest.is_none_or(|at| at > now - chrono::Duration::days(7)) {
        return Ok(false);
    }
    check_cancel(context)?;
    if let Err(error) = executor_manager
        .delete_executor_task(executor, namespace)
        .await
    {
        let detail = error.to_string().to_ascii_lowercase();
        if !(detail.contains("pod") && detail.contains("not found")) {
            return Err(error);
        }
    }
    for (task_id, ids) in &group.subtasks {
        let owner = tasks
            .get(task_id)
            .context("executor group contains an unapproved task")?
            .owner;
        task_store
            .mark_maintenance_executor_deleted(
                *task_id,
                owner,
                &ids.iter().copied().collect::<Vec<_>>(),
            )
            .await?;
    }
    Ok(true)
}

fn check_cancel(context: &JobContext) -> Result<()> {
    if context.cancellation.is_cancelled() {
        anyhow::bail!("executor cleanup cancelled");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_bounds_share_one_database_instant_across_midnight() {
        let database =
            NaiveDateTime::parse_from_str("2025-01-01 00:00:00.123456", "%F %T%.f").unwrap();
        let times = CleanupTimes {
            database,
            records: database - chrono::Duration::days(35),
        };
        let mut config = settings();
        config.chat_hours = 24;
        config.lookback_hours = 96;
        let MaintenanceScan::CleanupLookback { after, cutoff, .. } = times.lookback(&config) else {
            panic!("expected lookback scan")
        };
        assert_eq!(cutoff, times.cutoff(&config));
        assert_eq!(cutoff.to_string(), "2024-12-31 00:00:00.123456");
        assert_eq!(after.to_string(), "2024-12-28 00:00:00.123456");
        assert_ne!(
            cutoff,
            times.records - chrono::Duration::hours(config.chat_hours)
        );
        config.chat_hours = 2;
        assert_eq!(
            times.cutoff(&config).to_string(),
            "2024-12-31 22:00:00.123456"
        );
    }

    #[tokio::test]
    async fn ordinary_cleanup_uses_one_sample_for_both_domains() {
        {
            let times = CleanupTimes::sample().await.unwrap();
            assert_eq!(times.database, times.records);
        }
    }

    #[test]
    fn cleanup_queries_select_executor_bindings_in_first_seen_order() {
        let sql = task_bindings("subtasks_0004", 12);
        assert!(sql.contains("FROM subtasks_0004"));
        assert!(!sql.contains("result"));
        assert!(sql.contains("WHERE subtasks_0004.task_id = 12"));
        assert!(!sql.contains("LIMIT"));
        let keys = vec![("second".into(), "a'b".into()), ("".into(), "x".into())];
        let shared = shared_bindings(&keys).unwrap();
        assert!(shared.ends_with(
            r#"AND (coalesce(subtasks.executor_namespace, '') = 'second' AND subtasks.executor_name = 'a\'b' OR coalesce(subtasks.executor_namespace, '') = '' AND subtasks.executor_name = 'x')"#
        ));
        assert!(
            !shared_bindings(&keys[..1])
                .unwrap()
                .contains("AND (coalesce")
        );
    }

    #[test]
    fn stale_indexes_and_other_tasks_never_authorize_deletion() {
        let now = Local::now().naive_local();
        let sub = subtask(now);
        let key = (sub.namespace.clone(), sub.executor.clone());
        let mut bindings = Bindings::default();
        let mut group = Group::default();
        group.tasks.push(sub.task_id);
        group.add(&sub);
        bindings.groups.insert(key.clone(), group);
        bindings.check_shared(key.clone(), sub.task_id, 13, now);
        assert!(!bindings.groups[&key].blocked);
        bindings.check_shared(key.clone(), 44, 15, now);
        assert!(bindings.groups[&key].blocked);
        bindings.remove_index_rows(&BTreeMap::from([(sub.task_id, "subtasks_0007".to_owned())]));
        assert!(bindings.groups[&key].tasks.is_empty());
        assert!(bindings.groups[&key].subtasks.is_empty());
    }

    #[test]
    fn cleanup_cursor_skips_only_within_interval() {
        let now = NaiveDateTime::parse_from_str("2026-01-02 00:05:00", "%F %T").unwrap();
        assert!(recently_executed(
            &json!({"updated_at":"2026-01-01T23:55:00.1"}),
            now,
            600
        ));
        assert!(!recently_executed(
            &json!({"updated_at":"2026-01-01T23:55:00"}),
            now,
            600
        ));
        assert!(!recently_executed(&json!({"updated_at":"bad"}), now, 600));
        assert!(!recently_executed(&Value::Null, now, 600));
    }

    fn settings() -> Settings {
        Settings {
            chat_hours: 2,
            code_hours: 24,
            stale_hours: 24,
            primary_batch: 2000,
            lookback_hours: 96,
            lookback_limit: 500,
        }
    }
    fn subtask(now: NaiveDateTime) -> Subtask {
        Subtask {
            id: 1,
            task_id: 2,
            status: "COMPLETED".into(),
            namespace: "default".into(),
            executor: "executor-1".into(),
            deleted: false,
            updated: now - chrono::Duration::hours(3),
        }
    }
    fn task(now: NaiveDateTime, labels: Value, status: &str) -> Task {
        Task {
            id: 2,
            owner: 7,
            updated: now - chrono::Duration::hours(3),
            payload: json!({"metadata":{"labels":labels},"status":{"status":status}}),
        }
    }

    #[test]
    fn preserves_device_and_active_subtask_executors() {
        let now = Local::now().naive_local();
        let mut subtask = subtask(now);
        assert!(subtask.eligible(now - chrono::Duration::hours(2)));
        subtask.executor = "device-local".into();
        assert!(!subtask.eligible(now - chrono::Duration::hours(2)));
        subtask.executor = "executor-1".into();
        subtask.status = "RUNNING".into();
        assert!(!subtask.eligible(now - chrono::Duration::hours(2)));
    }

    #[test]
    fn preserve_label_and_code_inactivity_threshold_block_cleanup() {
        let now = Local::now().naive_local();
        let subtask = subtask(now);
        assert!(
            !task(now, json!({"preserveExecutor":"true"}), "COMPLETED").eligible(
                &subtask,
                &settings(),
                now,
                now - chrono::Duration::hours(2)
            )
        );
        assert!(
            !task(now, json!({"taskType":"code"}), "COMPLETED").eligible(
                &subtask,
                &settings(),
                now,
                now - chrono::Duration::hours(2)
            )
        );
        assert!(task(now, json!({}), "COMPLETED").eligible(
            &subtask,
            &settings(),
            now,
            now - chrono::Duration::hours(2)
        ));
    }

    #[test]
    fn stale_running_parent_and_subscription_activity_follow_distinct_rules() {
        let now = Local::now().naive_local();
        let subtask = subtask(now);
        let mut running = task(now, json!({}), "RUNNING");
        assert!(!running.eligible(&subtask, &settings(), now, now - chrono::Duration::hours(2)));
        running.updated = now - chrono::Duration::hours(25);
        assert!(running.eligible(&subtask, &settings(), now, now - chrono::Duration::hours(2)));
        let mut subscription = task(now, json!({"type":"subscription"}), "PENDING");
        subscription.updated = now;
        assert!(subscription.eligible(
            &subtask,
            &settings(),
            now,
            now - chrono::Duration::hours(2)
        ));
    }
}
