// SPDX-License-Identifier: Apache-2.0

use super::{AppState, DateTime, FastApiError, References, Targets, Utc, json};
use crate::{cloud_projects::internal_error, knowledge_documents_content::access};

// Seek within a single knowledge base and bound the physical page before
// filtering by creator. Truncation refers to the caller's source window.
const WINDOW: usize = 128;

pub(super) async fn references(
    state: &AppState,
    actor: i32,
    targets: &Targets<'_>,
    base: i32,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
) -> Result<(References, bool), FastApiError> {
    let unavailable = || FastApiError::not_found("Knowledge base unavailable");
    let kb = access::knowledge_base_record(&state.mysql, base.into())
        .await
        .map_err(internal_error)?
        .ok_or_else(unavailable)?;
    if !access::scoped_knowledge_base_access(
        &state.mysql,
        state.redis.as_ref(),
        &state.entity_resolvers,
        &kb,
        actor.into(),
    )
    .await
    .map_err(|_| FastApiError::internal())?
    {
        return Err(unavailable());
    }
    let rows: Vec<(i64, i32, String, chrono::NaiveDateTime, i32)> = state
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
            (base, start.naive_utc(), end.naive_utc()),
        )
        .await
        .map_err(internal_error)?;
    let truncated = rows.len() > WINDOW;
    let mut items = References::new();
    for (id, creator, name, created, eligible) in rows.into_iter().take(WINDOW) {
        if eligible == 1 && targets.contains_key(&creator) {
            items.entry(creator).or_default().push(json!({
                "kind":"knowledgeDocument", "knowledgeBaseId":base, "documentId":id,
                "title":name, "createdAt":created.and_utc(),
            }));
        }
    }
    Ok((items, truncated))
}
