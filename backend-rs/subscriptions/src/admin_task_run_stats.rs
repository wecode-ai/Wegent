// SPDX-License-Identifier: Apache-2.0
//! Read approximate run totals and exact failure counters over non-overlapping
//! Redis time buckets. Only the bounded recent IDs are expanded from MySQL.
use crate::{
    SubscriptionState, admin_subscription_monitor_errors::parse_i64, auth::AdminUser,
    http_compat::FastApiError,
};
use brz_http_server::{Query, StatusCode};
use brz_mysql::{Json, MysqlResult, MysqlRow};
use brz_redis::{Redis, RedisResult, RedisService, pipe};
use chrono::{Duration, Local, NaiveDateTime, Timelike};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use wegent_execution_runtime::task_run_metrics::{
    KEY_PREFIX, failure_message, normalize_failure_reason,
};
use wegent_task_store::task_store::{subtask_projection, task_projection};

#[derive(Default, Deserialize)]
struct Params {
    hours: Option<String>,
    failure_reason_limit: Option<String>,
    recent_failure_limit: Option<String>,
}
fn buckets(start: NaiveDateTime, end: NaiveDateTime) -> Vec<String> {
    let mut out = Vec::new();
    let mut cursor = start.date().and_hms_opt(start.hour(), 0, 0).unwrap();
    while cursor < end {
        if cursor.hour() == 0 && cursor >= start && cursor + Duration::days(1) <= end {
            out.push(cursor.format("day:%Y%m%d").to_string());
            cursor += Duration::days(1);
        } else {
            out.push(cursor.format("hour:%Y%m%d%H").to_string());
            cursor += Duration::hours(1);
        }
    }
    out
}
#[derive(Default)]
struct Metrics {
    total: i64,
    failed: i64,
    counts: Vec<(String, i64)>,
    labels: HashMap<String, String>,
    recent: Vec<(i64, f64)>,
    as_of: Option<NaiveDateTime>,
}
// RESP2 returns alternating values, whereas RESP3 uses maps or nested tuples.
// Preserve Redis iteration order for stable ties in the frequency ranking.
fn pairs<K: brz_redis::FromRedisValue, V: brz_redis::FromRedisValue>(
    reply: brz_redis::Value,
) -> RedisResult<Vec<(K, V)>> {
    use brz_redis::{FromRedisValue, Value as Reply};
    match reply {
        Reply::Map(items) => items
            .iter()
            .map(|(key, value)| Ok((K::from_redis_value(key)?, V::from_redis_value(value)?)))
            .collect(),
        Reply::Array(items) if !matches!(items.first(), Some(Reply::Array(_))) => items
            .chunks(2)
            .map(|pair| <(K, V)>::from_redis_value(&Reply::Array(pair.to_vec())))
            .collect(),
        other => Vec::<(K, V)>::from_redis_value(&other),
    }
}
async fn read(redis: &RedisService, buckets: &[String], limit: i64) -> RedisResult<Metrics> {
    let keys = buckets
        .iter()
        .map(|b| format!("{KEY_PREFIX}:total:{b}"))
        .collect::<Vec<_>>();
    let mut m = Metrics {
        total: redis.pfcount(keys).await?,
        ..Default::default()
    };
    let days = buckets
        .iter()
        .map(|b| &b.split_once(':').unwrap().1[..8])
        .collect::<BTreeSet<_>>();
    let mut requests = pipe();
    for b in buckets {
        requests.hgetall(format!("{KEY_PREFIX}:failed:{b}"))?;
    }
    for b in buckets {
        requests.zrevrange_with_scores(format!("{KEY_PREFIX}:failed-recent:{b}"), 0, limit - 1)?;
    }
    for day in &days {
        requests.hgetall(format!("{KEY_PREFIX}:failure-reasons:{day}"))?;
    }
    requests.get(format!("{KEY_PREFIX}:as-of"))?;
    let mut replies = redis.pipe(requests).await?;
    let mut reasons = HashMap::new();
    for _ in buckets {
        let fields: Vec<(String, i64)> = pairs(replies.take().await?)?;
        for (key, count) in fields {
            if key == "total" {
                m.failed += count
            }
            if count > 0
                && let Some(reason) = key.strip_prefix("reason:")
            {
                let pos = *reasons.entry(reason.to_owned()).or_insert_with(|| {
                    m.counts.push((reason.to_owned(), 0));
                    m.counts.len() - 1
                });
                m.counts[pos].1 += count;
            }
        }
    }
    m.counts.sort_by_key(|item| std::cmp::Reverse(item.1));
    let mut seen = HashMap::new();
    for _ in buckets {
        let entries: Vec<(i64, f64)> = pairs(replies.take().await?)?;
        for (id, score) in entries {
            let pos = *seen.entry(id).or_insert_with(|| {
                m.recent.push((id, score));
                m.recent.len() - 1
            });
            m.recent[pos].1 = m.recent[pos].1.max(score);
        }
    }
    m.recent.sort_by(|a, b| b.1.total_cmp(&a.1));
    m.recent.truncate(limit as usize);
    for _ in days {
        m.labels
            .extend(pairs::<String, String>(replies.take().await?)?);
    }
    let raw: Option<String> = replies.take().await?;
    m.as_of = raw
        .and_then(|s| s.parse::<f64>().ok())
        .and_then(|t| chrono::DateTime::from_timestamp_micros((t * 1e6).round_ties_even() as i64))
        .map(|dt| dt.with_timezone(&Local).naive_local());
    Ok(m)
}
fn stamp(dt: NaiveDateTime) -> String {
    let fmt = if dt.nanosecond() < 1000 {
        "%Y-%m-%dT%H:%M:%S"
    } else {
        "%Y-%m-%dT%H:%M:%S%.6f"
    };
    dt.format(fmt).to_string()
}
fn percent(count: i64, total: i64) -> f64 {
    if total == 0 {
        0.
    } else {
        format!("{:.1}", count as f64 * 100. / total as f64)
            .parse()
            .unwrap()
    }
}
fn detail(row: &MysqlRow, s: &str, t: &str) -> MysqlResult<(i64, Value)> {
    let sub = |field: &str| format!("{s}_{field}");
    let task = |field: &str| format!("{t}_{field}");
    let id: i64 = row.get_required(&sub("id"))?;
    let task_id: i64 = row.get_required(&task("id"))?;
    let doc: Json<Value> = row.get_required(&task("json"))?;
    let name: String = row.get_required(&task("name"))?;
    let title = doc.0["spec"]["title"]
        .as_str()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            doc.0["metadata"]["displayName"]
                .as_str()
                .filter(|v| !v.is_empty())
        })
        .or_else(|| (!name.is_empty()).then_some(name.as_str()))
        .map(str::to_string)
        .unwrap_or_else(|| format!("Task #{task_id}"));
    let error: Option<String> = row.get(&sub("error_message"))?;
    let result: Option<Json<Value>> = row.get(&sub("result"))?;
    let msg = failure_message(error.as_deref(), result.as_ref().map(|v| &v.0));
    Ok((
        id,
        json!({"subtask_id":id,"task_id":task_id,"task_title":title,"user_id":row.get_required::<i64>(&sub("user_id"))?,"user_name":row.get::<String>("users_user_name")?,"client_origin":row.get_required::<String>(&task("client_origin"))?,"error_message":normalize_failure_reason(msg.as_deref()),"created_at":stamp(row.get_required(&sub("created_at"))?),"updated_at":stamp(row.get_required(&sub("updated_at"))?)}),
    ))
}
async fn recent(state: &SubscriptionState, ordered: &[(i64, f64)]) -> MysqlResult<Vec<Value>> {
    let mut groups = vec![("subtasks".to_owned(), Vec::<i64>::new())];
    let mut indices = HashMap::from([("subtasks".to_owned(), 0)]);
    for &(id, _) in ordered {
        let s = state.task_store.cleanup_subtask_table(id);
        let i = *indices.entry(s.clone()).or_insert_with(|| {
            groups.push((s, vec![]));
            groups.len() - 1
        });
        groups[i].1.push(id);
    }
    let mut by_id = HashMap::new();
    for (s, ids) in groups {
        if ids.is_empty() {
            continue;
        }
        let t = s.replacen("subtasks", "tasks", 1);
        let ids = ids
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT {}, {}, users.user_name AS users_user_name FROM {s} INNER JOIN {t} ON \
                 {t}.id = {s}.task_id LEFT OUTER JOIN users ON users.id = {s}.user_id WHERE \
                 {s}.id IN ({ids}) AND {s}.status = 'FAILED' AND {t}.kind = 'Task'",
            subtask_projection(&s),
            task_projection(&t)
        );
        let rows: Vec<MysqlRow> = state.mysql.fetch_all(sql, ()).await?;
        for row in rows {
            let (id, value) = detail(&row, &s, &t)?;
            by_id.insert(id, value);
        }
    }
    Ok(ordered
        .iter()
        .filter_map(|(id, _)| by_id.remove(id))
        .collect())
}
fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Task run metrics are temporarily unavailable",
    )
}
#[brz_http_server::get("/api/admin/task-runs/stats")]
async fn get_admin_task_run_stats(
    #[inject(state)] state: &SubscriptionState,
    #[auth] _admin: AdminUser,
    query: Query<Params>,
) -> Result<Value, FastApiError> {
    let hours = parse_i64(query.hours.as_deref(), "hours", 24, 1, 720)?;
    let limit = parse_i64(
        query.failure_reason_limit.as_deref(),
        "failure_reason_limit",
        10,
        1,
        50,
    )?;
    let recent_limit = parse_i64(
        query.recent_failure_limit.as_deref(),
        "recent_failure_limit",
        20,
        1,
        100,
    )?;
    let end = Local::now().naive_local();
    let start = end - Duration::hours(hours);
    let redis = state.redis.as_ref().ok_or_else(unavailable)?;
    let m = read(redis, &buckets(start, end), recent_limit)
        .await
        .map_err(|_| unavailable())?;
    let reasons=m.counts.iter().take(limit as usize).map(|(key,count)|json!({"reason":m.labels.get(key).filter(|x|!x.is_empty()),"count":count,"percentage":percent(*count,m.failed)})).collect::<Vec<_>>();
    let failures = recent(state, &m.recent)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok(
        json!({"hours":hours,"window_start":stamp(start),"window_end":stamp(end),"total_runs":m.total,"total_is_approximate":true,"failed_runs":m.failed,"failure_rate":percent(m.failed,m.total),"failure_reasons":reasons,"recent_failures":failures,"data_as_of":m.as_of.map(stamp)}),
    )
}
#[test]
fn window_uses_whole_days_and_overlapping_boundary_hours() {
    let start = chrono::NaiveDate::from_ymd_opt(2026, 1, 31)
        .unwrap()
        .and_hms_opt(23, 30, 0)
        .unwrap();
    assert_eq!(
        buckets(start, start + Duration::hours(25)),
        ["hour:2026013123", "day:20260201", "hour:2026020200"]
    );
    assert_eq!(percent(2, 3), 66.7);
    assert_eq!(percent(1, 0), 0.);
}
#[test]
fn preserves_order_for_flat_and_nested_redis_replies() {
    use brz_redis::Value::{Array, Int, Map};
    for response in [
        Array(vec![Int(9), Int(1), Int(4), Int(1)]),
        Array(vec![
            Array(vec![Int(9), Int(1)]),
            Array(vec![Int(4), Int(1)]),
        ]),
        Map(vec![(Int(9), Int(1)), (Int(4), Int(1))]),
    ] {
        assert_eq!(pairs::<i64, i64>(response).unwrap(), [(9, 1), (4, 1)]);
    }
}
