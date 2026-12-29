//! Bounded maintenance of the comment journal. Canonical comments and stream
//! heads survive expiry so offline consumers can observe the lost prefix.

use anyhow::{Context, Result};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlService, MysqlTransaction};
use brz_redis::Redis;
use brz_redis::RedisService;
use chrono::{Duration, NaiveDateTime, Utc};
use serde_json::{Value, json};
use wegent_project_coordination::project_store::{database_timestamp, utc_timestamp};

use super::RetentionGap;
use crate::background_jobs::JobContext;

const STREAM_LIMIT: usize = 128;
const EVENT_LIMIT: usize = 256;
const SWEEP_CURSOR: &str = "stand_in_comment_retention_cursor";
const SWEEP_INTERVAL_SECONDS: i64 = 60;

#[derive(FromMysqlRow)]
struct Publication {
    sequence: i64,
    created_at: NaiveDateTime,
}

#[derive(FromMysqlRow)]
pub(super) struct StreamScan {
    pub(super) id: String,
    pub(super) oldest_created_at: Option<NaiveDateTime>,
}

const PUBLICATIONS: &str =
    "SELECT CAST(sort_order AS SIGNED) AS sequence, created_at FROM loop_items
     WHERE parent_id=? AND resource_type='stand_in_comment_event' ORDER BY sort_order";

async fn scan_streams(mysql: &MysqlService, cursor: &str) -> MysqlResult<Vec<StreamScan>> {
    // The derived page bounds the correlated indexed lookups. One round trip
    // checks all stream heads; caught-up streams need no cleanup transaction.
    mysql
        .fetch_all(
            "SELECT s.id, (SELECT e.created_at FROM loop_items e
            WHERE e.parent_id=s.id AND e.resource_type='stand_in_comment_event'
            ORDER BY e.sort_order LIMIT 1) AS oldest_created_at
         FROM (SELECT id FROM loop_items WHERE resource_type='stand_in_comment_stream'
            AND id>? ORDER BY id LIMIT ?) s ORDER BY s.id",
            (cursor, STREAM_LIMIT as i64),
        )
        .await
}

#[cfg(test)]
pub(super) async fn test_scan(mysql: &MysqlService) -> Vec<StreamScan> {
    scan_streams(mysql, "").await.unwrap()
}

pub(crate) async fn prune(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    context: &JobContext,
) -> Result<Value> {
    let redis = optional_redis.context("Comment retention requires a sweep cursor")?;
    let saved = redis
        .get::<_, String>(SWEEP_CURSOR)
        .await?
        .and_then(|value| serde_json::from_str::<Value>(&value).ok())
        .unwrap_or(Value::Null);
    let now = Utc::now();
    if saved["checkedAt"]
        .as_i64()
        .is_some_and(|last| now.timestamp().saturating_sub(last) < SWEEP_INTERVAL_SECONDS)
    {
        return Ok(json!({"skipped":"recently_executed"}));
    }
    let streams = scan_streams(mysql, saved["cursor"].as_str().unwrap_or_default()).await?;
    let cutoff = database_timestamp((now - Duration::days(30)).naive_utc());
    let mut removed = 0;
    for stream in &streams {
        if context.cancellation.is_cancelled() {
            anyhow::bail!("Comment retention cancelled");
        }
        if stream
            .oldest_created_at
            .is_some_and(|oldest| oldest < cutoff)
        {
            removed += prune_stream(mysql, &stream.id, cutoff).await?;
        }
    }
    // A failed pass never advances the sweep cursor. Previously committed
    // stream transactions are safe to repeat.
    let next = if streams.len() < STREAM_LIMIT {
        ""
    } else {
        streams.last().expect("full stream batch").id.as_str()
    };
    redis
        .set(
            SWEEP_CURSOR,
            json!({"cursor":next,"checkedAt":now.timestamp()}).to_string(),
        )
        .await?;
    Ok(json!({"streams":streams.len(),"removed":removed}))
}

pub(super) async fn prune_stream(
    mysql: &MysqlService,
    stream: &str,
    cutoff: NaiveDateTime,
) -> MysqlResult<usize> {
    mysql
        .with_transaction(async |tx| prune_prefix(tx, stream, cutoff).await)
        .await
}

async fn prune_prefix(
    tx: &mut impl MysqlTransaction,
    stream: &str,
    cutoff: NaiveDateTime,
) -> MysqlResult<usize> {
    // Writers lock the stream before adding a publication. Never lock two
    // streams in one cleanup transaction or take an Issue lock here.
    let Some((metadata,)): Option<(Option<Json<Value>>,)> = tx
        .fetch_optional(
            "SELECT metadata FROM loop_items WHERE id=? AND resource_type='stand_in_comment_stream' FOR UPDATE",
            (stream,),
        )
        .await?
    else {
        return Ok(0);
    };
    let publications: Vec<Publication> = tx
        .fetch_all(
            format!("{PUBLICATIONS} LIMIT ? FOR UPDATE"),
            (stream, EVENT_LIMIT as i64),
        )
        .await?;
    // Clock adjustments must not delete a later sequence past a retained
    // publication: one prefix watermark describes exactly what is unavailable.
    let expired = publications
        .iter()
        .take_while(|publication| publication.created_at < cutoff)
        .collect::<Vec<_>>();
    let Some(last) = expired.last() else {
        return Ok(0);
    };
    let previous: Option<RetentionGap> = metadata
        .and_then(|metadata| serde_json::from_value(metadata.0["retentionGap"].clone()).ok());
    let newest_time = expired
        .iter()
        .map(|publication| utc_timestamp(publication.created_at).and_utc())
        .max()
        .expect("nonempty expired prefix");
    let gap = RetentionGap {
        through_cursor: last.sequence,
        through_created_at: previous
            .map_or(newest_time, |old| old.through_created_at.max(newest_time)),
    };
    tx.execute(
        "UPDATE loop_items SET metadata=JSON_SET(COALESCE(metadata,JSON_OBJECT()),'$.retentionGap',
         JSON_OBJECT('throughCursor',?,'throughCreatedAt',?))
         WHERE id=? AND resource_type='stand_in_comment_stream'",
        (
            gap.through_cursor,
            gap.through_created_at.to_rfc3339(),
            stream,
        ),
    )
    .await?;
    tx.execute(
        "DELETE FROM loop_items WHERE parent_id=? AND resource_type='stand_in_comment_event' AND sort_order<=?",
        (stream, last.sequence),
    ).await?;
    Ok(expired.len())
}
