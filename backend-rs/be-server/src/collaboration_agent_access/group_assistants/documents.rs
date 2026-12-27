// SPDX-License-Identifier: Apache-2.0

use super::{DateTime, FastApiError, References, Targets, Utc, invalid, json};
use crate::permissions::ResourceLookup;
use crate::{cloud_projects::internal_error, knowledge_documents_content::access};
use chrono::{Datelike, NaiveDateTime, TimeDelta};
use wegent_project_coordination::project_store::{database_timestamp, utc_timestamp};

// Seek within a single knowledge base and bound the physical page before
// filtering by creator. Truncation refers to the caller's source window.
const WINDOW: usize = 128;

// MySQL DATETIME uses the session clock and accepts at most microseconds.
// Round both bounds up to preserve [start, end) for finer input precision.
fn database_bound(value: DateTime<Utc>) -> Result<NaiveDateTime, FastApiError> {
    let nanos = value.timestamp_subsec_nanos();
    if value.year() > 9999 || nanos >= 1_000_000_000 {
        return Err(invalid());
    }
    let adjustment = nanos.div_ceil(1000) * 1000 - nanos;
    let local = database_timestamp(value.naive_utc()) + TimeDelta::nanoseconds(adjustment.into());
    if !(1000..=9999).contains(&local.year()) {
        return Err(invalid());
    }
    Ok(local)
}

pub(super) async fn references(
    lookup: ResourceLookup<'_>,
    actor: i32,
    targets: &Targets<'_>,
    base: i32,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
) -> Result<(References, bool), FastApiError> {
    let start = database_bound(start)?;
    let end = database_bound(end)?;
    let unavailable = || FastApiError::not_found("Knowledge base unavailable");
    let kb = access::knowledge_base_record(lookup.mysql, base.into())
        .await
        .map_err(internal_error)?
        .ok_or_else(unavailable)?;
    if !access::scoped_knowledge_base_access(
        lookup.mysql,
        lookup.redis,
        lookup.entity_resolvers,
        &kb,
        actor.into(),
    )
    .await
    .map_err(|_| FastApiError::internal())?
    {
        return Err(unavailable());
    }
    let rows: Vec<(i64, i32, String, NaiveDateTime, i32)> = lookup
        .mysql
        .fetch_all(
            format!(
                "SELECT id,user_id,name,created_at,
             IF(status='enabled' AND origin='user' AND source_type IN ('file','text'),1,0)
             FROM knowledge_documents FORCE INDEX (ix_knowledge_documents_kind_active_created)
             WHERE kind_id=? AND is_active=TRUE AND created_at>=? AND created_at<?
             ORDER BY created_at DESC,id DESC LIMIT {}",
                WINDOW + 1
            ),
            (base, start, end),
        )
        .await
        .map_err(internal_error)?;
    let truncated = rows.len() > WINDOW;
    let mut items = References::new();
    for (id, creator, name, created, eligible) in rows.into_iter().take(WINDOW) {
        if eligible == 1 && targets.contains_key(&creator) {
            items.entry(creator).or_default().push(json!({
                "kind":"knowledgeDocument", "knowledgeBaseId":base, "documentId":id,
                "title":name, "createdAt":utc_timestamp(created).and_utc(),
            }));
        }
    }
    Ok((items, truncated))
}
