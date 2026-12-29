//! Cached IDs are hints only. Authorization and bindings come from the same live read.
use super::*;
use brz_redis::{Redis, RedisService};
use std::{
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::sync::{OnceCell, Semaphore};
use tokio::time::{Instant, error::Elapsed, timeout};

const CANDIDATES: &str = "SELECT id FROM loop_items
    WHERE resource_type='project'
      AND JSON_CONTAINS(JSON_EXTRACT(metadata,'$.projectCoordination.*.userId'), CAST(? AS JSON))
      AND JSON_CONTAINS(JSON_EXTRACT(metadata,'$.projectCoordination.*'),
                        JSON_OBJECT('userId', ?, 'enabled', CAST('true' AS JSON)))";

fn authorized_bindings(actor: i32, ids: &[i64]) -> String {
    let visible =
        crate::cloud_projects::collaboration_access::access_sql_for_project_ids(actor, ids);
    format!(
        "SELECT loop_items_id AS id,
                JSON_EXTRACT(loop_items_metadata,'$.projectCoordination') AS bindings
             FROM ({visible}) AS visible
             WHERE anon_1_priority<=2 AND (loop_items_deleted_at IS NULL OR
                  loop_items_deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))"
    )
}

const REDIS_BUDGET: Duration = Duration::from_millis(150);
// One key holds either the IDs (including []) or a short-lived refill token.
// EVAL reads the primary. A committed DEL revokes any in-flight refill token.
pub(super) const READ_OR_RESERVE: &str = "
    local value = redis.call('GET', KEYS[1])
    if value then return value end
    redis.call('SETEX', KEYS[1], 30, ARGV[1])
    return ARGV[1]";
pub(super) const PUBLISH: &str = "
    if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
    redis.call('SETEX', KEYS[1], 86400, ARGV[2])
    return 1";

pub(super) fn key(user: i64) -> String {
    format!("project-coordination:candidates:v1:{user}")
}

// Each receipt has its own ID: acknowledging an earlier commit must never
// remove an invalidation queued by a concurrent write to the same user.
#[derive(FromMysqlRow)]
pub(super) struct Pending {
    id: String,
    metadata: Json<[Option<i64>; 2]>,
    created_at: chrono::NaiveDateTime,
}

pub(super) async fn enqueue(
    tx: &mut impl MysqlTransaction,
    previous: &Value,
    binding: &Value,
) -> brz_mysql::MysqlResult<Pending> {
    let users = [previous["userId"].as_i64(), binding["userId"].as_i64()];
    let created_at = store::database_timestamp(Utc::now().naive_utc());
    let id = store::insert(tx, "coord_cache_invalidation", json!({"metadata": users})).await?;
    Ok(Pending {
        id,
        metadata: Json(users),
        created_at,
    })
}

pub(super) async fn invalidate(mysql: &MysqlService, redis: &RedisService, pending: Vec<Pending>) {
    if pending.is_empty() {
        return;
    }
    let keys = pending
        .iter()
        .flat_map(|item| item.metadata.0)
        .flatten()
        .map(key)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    if !matches!(timeout(REDIS_BUDGET, redis.del_many(keys)).await, Ok(Ok(_))) {
        tracing::warn!("Coordinator cache invalidation pending recovery");
        return;
    }
    cleanup(mysql, pending).await;
}

async fn cleanup(mysql: &MysqlService, pending: Vec<Pending>) {
    if pending.is_empty() {
        return;
    }
    let sql = format!(
        "DELETE FROM loop_items WHERE resource_type='coord_cache_invalidation' AND id IN ({})",
        vec!["?"; pending.len()].join(",")
    );
    let ids = pending
        .into_iter()
        .map(|item| crate::sql_support::StatementArg::Str(item.id))
        .collect::<Vec<_>>();
    if let Err(error) = mysql.execute(sql, ids).await {
        tracing::warn!(%error,"Coordinator cache invalidation receipt pending cleanup");
    }
}

pub(crate) async fn recover(mysql: &MysqlService, redis: Option<&RedisService>) {
    // Use the parent/type/created index for both nullable and sentinel schemas.
    // Read oldest first so recent receipts cannot starve expired ones.
    const OLDEST: &str = "(SELECT id,metadata,created_at FROM loop_items
        WHERE parent_id IS NULL AND resource_type='coord_cache_invalidation'
        ORDER BY created_at LIMIT 64)
        UNION ALL
        (SELECT id,metadata,created_at FROM loop_items
        WHERE parent_id='' AND resource_type='coord_cache_invalidation'
        ORDER BY created_at LIMIT 64)
        ORDER BY created_at LIMIT 64";
    let result = mysql.fetch_all::<_, _, Pending>(OLDEST, ()).await;
    let rows = match result {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "Coordinator cache invalidation recovery failed");
            return;
        }
    };
    // Allow a full hour beyond the 24h TTL for commit and the 30s refill lease.
    let cutoff = store::database_timestamp(Utc::now().naive_utc()) - chrono::Duration::hours(25);
    let (expired, live) = rows.into_iter().partition(|row| row.created_at < cutoff);
    cleanup(mysql, expired).await;
    if let Some(redis) = redis {
        invalidate(mysql, redis, live).await;
    }
}

// Keep only weak references so the last waiter releases the snapshot. A token
// from before a committed DEL cannot supply a later reservation, even locally.
struct Flight {
    database: usize,
    actor: i32,
    token: String,
    ids: OnceCell<Arc<[i64]>>,
}

fn flight(mysql: &MysqlService, actor: i32, token: &str) -> Arc<Flight> {
    static SLOTS: [Mutex<Weak<Flight>>; 64] = [const { Mutex::new(Weak::new()) }; 64];
    let database = std::ptr::from_ref(mysql).addr();
    let mut slot = SLOTS[(actor as usize) % SLOTS.len()]
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(current) = slot.upgrade()
        && current.actor == actor
        && current.database == database
        && current.token == token
    {
        return current;
    }
    let pending = Arc::new(Flight {
        database,
        actor,
        token: token.into(),
        ids: OnceCell::new(),
    });
    *slot = Arc::downgrade(&pending);
    pending
}

async fn load(mysql: &MysqlService, actor: i32, token: &str) -> brz_mysql::MysqlResult<Arc<[i64]>> {
    let request = flight(mysql, actor, token);
    request
        .ids
        .get_or_try_init(|| scan(mysql, actor))
        .await
        .cloned()
}

async fn scan(mysql: &MysqlService, actor: i32) -> brz_mysql::MysqlResult<Arc<[i64]>> {
    // Limit concurrent unindexed JSON scans even when Redis is unavailable.
    static SCANS: Semaphore = Semaphore::const_new(4);
    let _permit = timeout(Duration::from_secs(2), SCANS.acquire())
        .await
        .map_err(|_| brz_mysql::MysqlError::PoolTimedOut)?
        .expect("static semaphore stays open");
    // Never populate a day-long cache from a lagging replica.
    let rows: Vec<(String,)> = mysql
        .with_transaction(async |tx| tx.fetch_all(CANDIDATES, (actor.to_string(), actor)).await)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(id,)| canonical_id(&id).ok())
        .collect())
}

fn eval_result<T>(
    operation: &'static str,
    result: Result<brz_redis::RedisResult<T>, Elapsed>,
) -> Option<T> {
    // A Redis outage can affect every poll. Limit each failure class independently.
    static TIMEOUT: Mutex<Option<Instant>> = Mutex::new(None);
    static REDIS_ERROR: Mutex<Option<Instant>> = Mutex::new(None);
    let (window, reason, kind) = match result {
        Ok(Ok(value)) => return Some(value),
        Ok(Err(error)) => (&REDIS_ERROR, "redis_error", Some(error.kind())),
        Err(_) => (&TIMEOUT, "timeout", None),
    };
    let mut last = window.try_lock().ok()?;
    let now = Instant::now();
    if last.is_some_and(|time| now.duration_since(time) < Duration::from_secs(60)) {
        return None;
    }
    *last = Some(now);
    drop(last);
    let request_id = wegent_http_compat::fallback::request_log_context().and_then(|(_, id)| id);
    tracing::warn!(
        operation,
        reason,
        error_kind = kind.map(tracing::field::debug),
        budget_ms = REDIS_BUDGET.as_millis(),
        request_id = request_id.as_deref(),
        "Coordinator candidate cache EVAL unavailable"
    );
    None
}

async fn cached(
    mysql: &MysqlService,
    redis: &RedisService,
    actor: i32,
) -> brz_mysql::MysqlResult<Arc<[i64]>> {
    let key = key(actor.into());
    let token = notifications::uuid();
    let read = redis.eval::<_, _, _, String>(READ_OR_RESERVE, [key.as_str()], [token.as_str()]);
    let Some(value) = eval_result("read_or_reserve", timeout(REDIS_BUDGET, read).await) else {
        return load(mysql, actor, "").await;
    };
    if value != token {
        return match serde_json::from_str::<Vec<i64>>(&value) {
            Ok(ids) => Ok(Arc::from(ids)),
            Err(_) => load(mysql, actor, &value).await,
        };
    }
    let ids = load(mysql, actor, &token).await?;
    if let Ok(payload) = serde_json::to_string(ids.as_ref()) {
        let publish =
            redis.eval::<_, _, _, i64>(PUBLISH, [key.as_str()], [token.as_str(), payload.as_str()]);
        let _ = eval_result("publish", timeout(REDIS_BUDGET, publish).await);
    }
    Ok(ids)
}

pub(super) async fn authorized(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    actor: i32,
) -> brz_mysql::MysqlResult<Vec<OwnedProject>> {
    let ids = match redis {
        Some(redis) => cached(mysql, redis, actor).await?,
        None => load(mysql, actor, "").await?,
    };
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let sql = authorized_bindings(actor, &ids);
    mysql
        .with_transaction(async |tx| tx.fetch_all(sql, ()).await)
        .await
}
