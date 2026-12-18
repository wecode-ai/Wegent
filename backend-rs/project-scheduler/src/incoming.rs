// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Incoming-event claims, bounded retries and subscription health projection.

use anyhow::{Result, bail};
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use chrono::{Duration, NaiveDateTime, Utc};
use serde_json::{Value, json};

use super::Scheduler;
use super::{
    events,
    store::{self, COLUMNS, LIVE, Node, UNSET, iso},
};
use wegent_project_polling::sources;

const MAX_ATTEMPTS: i64 = 5;

const PROCESSING_LEASE_SECONDS: i64 = 300;

struct ClaimedEvent {
    event: Node,
    internal_id: Option<String>,
}

async fn claim(
    tx: &mut impl MysqlTransaction,
    mut event: Node,
    now: NaiveDateTime,
) -> MysqlResult<Option<ClaimedEvent>> {
    let Some(metadata) = claim_metadata(&event, now) else {
        if event.metadata.0["attempt_count"].as_i64().unwrap_or(0) >= MAX_ATTEMPTS
            && !matches!(event.status.as_str(), "processed" | "ignored")
        {
            tx.execute(
                "UPDATE loop_items SET status='failed', due_at=? WHERE id=?",
                (UNSET, event.id.as_str()),
            )
            .await?;
        }
        return Ok(None);
    };
    event.metadata = Json(metadata);
    event.status = "processing".into();
    event.version += 1;
    let internal_id = if event.metadata.0["collection_mode"] == "internal" {
        let expires = now + Duration::seconds(PROCESSING_LEASE_SECONDS);
        event.due_at = Some(expires);
        tx.execute("UPDATE loop_items SET status='processing', due_at=?, metadata=?, version=version+1, updated_at=UTC_TIMESTAMP(6) WHERE id=?", (expires,Json(&event.metadata.0),event.id.as_str())).await?;
        // The hook and event can both have been created in the Issue transaction.
        let row: Option<(String,)> = tx.fetch_optional(
            format!("SELECT public_id FROM loop_items WHERE id=? AND resource_type='incoming_event' AND parent_id IN (SELECT id FROM loop_items WHERE id=? AND resource_type='incoming_hook' AND {LIVE})"),
            (event.id.as_str(), event.parent_id.as_str()),
        ).await?;
        row.map(|(id,)| id)
    } else {
        tx.execute("UPDATE loop_items SET status='processing', metadata=?, version=version+1, updated_at=UTC_TIMESTAMP(6) WHERE id=?", (Json(&event.metadata.0),event.id.as_str())).await?;
        None
    };
    Ok(Some(ClaimedEvent { event, internal_id }))
}

fn claim_metadata(event: &Node, now: NaiveDateTime) -> Option<Value> {
    let mut metadata = event.meta();
    let attempts = metadata["attempt_count"].as_i64().unwrap_or(0);
    if matches!(event.status.as_str(), "processed" | "ignored") || attempts >= MAX_ATTEMPTS {
        return None;
    }
    metadata["attempt_count"] = json!(attempts + 1);
    metadata["processing_started_at"] = json!(iso(now));
    Some(metadata)
}

pub(super) fn retry_at(attempts: i64, now: NaiveDateTime) -> Option<NaiveDateTime> {
    (attempts < MAX_ATTEMPTS).then(|| {
        now + Duration::seconds((60 * 2i64.pow((attempts - 1).clamp(0, 20) as u32)).min(3600))
    })
}

pub async fn process(state: &Scheduler<'_>, event_id: &str) -> Result<usize> {
    let claimed = state
        .mysql
        .with_transaction(async |tx| {
            let Some(event) = store::locked(tx, "incoming_event", event_id).await? else {
                return Ok(None);
            };
            let now = Utc::now().naive_utc();
            if event.status == "processing"
                && !(event.metadata.0["collection_mode"] == "internal"
                    && event
                        .due_at
                        .is_some_and(|at| at.and_utc().timestamp() > 1 && at <= now))
            {
                return Ok(None);
            }
            claim(tx, event, now).await
        })
        .await?;
    if let Some(event) = claimed {
        process_claimed(state, event).await
    } else {
        Ok(0)
    }
}

pub async fn pending(state: &Scheduler<'_>) -> Result<usize> {
    let mut processed = 0;
    let now = Utc::now().naive_utc();
    for _ in 0..100 {
        let claimed = state.mysql.with_transaction(async |tx| {
            let event: Option<Node> = tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='incoming_event' AND (status='received' OR (status='failed' AND due_at>'1970-01-02' AND due_at<=?) OR (status='processing' AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.collection_mode'))='internal' AND due_at>'1970-01-02' AND due_at<=?)) AND {LIVE} ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED"), (now,now)).await?;
            let Some(event) = event else { return Ok(None) };
            claim(tx,event,now).await.map(Some)
        }).await?;
        let Some(event) = claimed else { break };
        if let Some(event) = event {
            processed += process_claimed(state, event).await?;
        }
    }
    Ok(processed)
}

async fn process_claimed(state: &Scheduler<'_>, claimed: ClaimedEvent) -> Result<usize> {
    let ClaimedEvent { event, internal_id } = claimed;
    let id = event.id.as_str();
    match apply(state, &event, internal_id).await {
        Ok((count, observed)) => {
            if observed {
                health(state, event.parent_id.as_str(), None).await?;
            }
            Ok(count)
        }
        Err(error) => {
            tracing::error!(event_id=id, error=%error, "project incoming event processing failed");
            let error = error.to_string();
            let claim_version = (event.source == "github"
                && event.metadata.0["collection_mode"] == "webhook")
                .then_some(event.version);
            state.mysql.with_transaction(async |tx| {
                let Some(event) = store::locked(tx, "incoming_event", id).await? else { return Ok(()) };
                if claim_version.is_some_and(|version| version != event.version || event.status != "processing") {
                    return Ok(());
                }
                let mut metadata = event.meta();
                let attempts = metadata["attempt_count"].as_i64().unwrap_or(1);
                metadata["last_error"] = json!(error); metadata["reason"] = json!(error);
                let due_at = retry_at(attempts, Utc::now().naive_utc()).map(|v|v.format("%Y-%m-%d %H:%M:%S%.f").to_string()).unwrap_or(UNSET.into());
                tx.execute("UPDATE loop_items SET status='failed', description=?, due_at=?, metadata=?, version=version+1, updated_at=UTC_TIMESTAMP(6) WHERE id=?", (error.as_str(),due_at,Json(metadata),id)).await?;
                Ok(())
            }).await?;
            health(state, event.parent_id.as_str(), Some(&error)).await?;
            Ok(0)
        }
    }
}

async fn apply(
    state: &Scheduler<'_>,
    event: &Node,
    internal_id: Option<String>,
) -> Result<(usize, bool)> {
    let metadata = event.meta();
    if !metadata["payload"].is_object() {
        bail!("Incoming event payload is unavailable")
    }
    if metadata["collection_mode"] == "internal" {
        return internal(
            state,
            event,
            internal_id.ok_or_else(|| anyhow::anyhow!("Event subscription is unavailable"))?,
        )
        .await
        .map(|count| (count, false));
    }
    let hook: Option<Node> = state.mysql.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE id=? AND resource_type='incoming_hook' AND {LIVE}"), (event.parent_id.as_str(),)).await?;
    let hook = hook.ok_or_else(|| anyhow::anyhow!("Event subscription is unavailable"))?;
    let source = hook.metadata.0["source_type"]
        .as_str()
        .unwrap_or(&hook.source);
    let github_hook = source == "github"
        && event.source == "github"
        && hook.status == "active"
        && hook.cloud_project_id == event.cloud_project_id
        && metadata["collection_mode"] == "webhook"
        && hook.metadata.0["collection_mode"] == "webhook"
        && sources::github_revision_source(&metadata["payload"], &metadata["headers"]);
    let received = if github_hook {
        sources::github_webhook(&metadata["payload"], &metadata["headers"])
    } else {
        sources::normalize(source, &metadata["payload"], &metadata["headers"])
    };
    let normalized: Vec<_> = received
        .into_iter()
        .filter(|item| {
            hook.metadata.0["resource"].is_object()
                && sources::resource_matches(&hook.metadata.0["resource"], &item.resource)
        })
        .collect();
    if normalized.is_empty() {
        finish(
            state,
            event,
            "ignored",
            &[],
            &[],
            Some("No supported event matched the observed resource"),
        )
        .await?;
        return Ok((0, false));
    }
    let mut runs = Vec::new();
    let mut reasons = Vec::new();
    for item in &normalized {
        let mut payload = item.payload.clone();
        payload["resource"] = item.resource.clone();
        payload["subject"] = item.subject.clone();
        let (matched, awaiting_binding) = events::process(
            state,
            &events::AutomationEvent {
                event_type: item.event_type.clone(),
                project_id: event.cloud_project_id.clone(),
                subject_id: sources::identity(&item.subject["id"]),
                subject_type: item.subject["type"].as_str().unwrap_or("unknown").into(),
                source: item.source_type.clone(),
                actor_user_id: hook.created_by_user_id,
                payload,
                event_id: format!("{}:{}", hook.id, item.identity()),
                subscription_id: hook.id.clone(),
            },
            None,
            github_hook.then_some((&hook.metadata.0["resource"], event)),
        )
        .await?;
        if awaiting_binding && reasons.is_empty() {
            reasons
                .push("No current task binding confirms this exact change request revision".into());
        }
        runs.extend(matched);
    }
    let ids: Vec<_> = runs.iter().map(|run| run.id.clone()).collect();
    for run in &runs {
        if run.status == "skipped"
            && run.description.to_lowercase().contains("binding")
            && !reasons.contains(&run.description)
        {
            reasons.push(run.description.clone());
        }
    }
    let reason = if !reasons.is_empty() {
        Some(reasons.join("; "))
    } else if ids.is_empty() {
        Some("No automation rule matched".into())
    } else {
        None
    };
    let values:Vec<_> = normalized.iter().map(|item|json!({"event_type":item.event_type,"resource":item.resource,"subject":item.subject})).collect();
    finish(
        state,
        event,
        if reasons.is_empty() {
            "processed"
        } else {
            "unresolved"
        },
        &values,
        &ids,
        reason.as_deref(),
    )
    .await?;
    Ok((ids.len(), true))
}

async fn internal(state: &Scheduler<'_>, row: &Node, public_id: String) -> Result<usize> {
    let metadata = &row.metadata.0;
    let normalized = metadata["normalized_events"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Missing normalized events"))?;
    let item = normalized
        .first()
        .ok_or_else(|| anyhow::anyhow!("Missing normalized event"))?;
    let subject = &item["subject"];
    let event = events::AutomationEvent {
        project_id: row.cloud_project_id.clone(),
        event_type: item["event_type"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Internal event type missing"))?
            .into(),
        subject_id: sources::identity(&subject["id"]),
        subject_type: subject["type"].as_str().unwrap_or("task").into(),
        source: "wework".into(),
        actor_user_id: metadata["actor_user_id"].as_i64().unwrap_or_default(),
        subscription_id: row.parent_id.clone(),
        payload: metadata["payload"].clone(),
        event_id: public_id,
    };
    if event.event_type == "task.status_changed" {
        let issue:Option<(String,Json<Value>)>=state.mysql.fetch_optional(format!("SELECT status,metadata FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='task' AND {LIVE}"),(event.subject_id.as_str(),event.project_id.as_str())).await?;
        let valid = issue.is_some_and(|(status, doc)| {
            event.payload["status"] == status
                && (event.payload["status_history_length"].is_null()
                    || event.payload["status_history_length"]
                        == doc.0["status_history"].as_array().map_or(0, Vec::len))
        });
        if !valid {
            finish(
                state,
                row,
                "ignored",
                normalized,
                &[],
                Some("Issue has left this status transition"),
            )
            .await?;
            return Ok(0);
        }
    }
    let (runs, _) =
        events::process(state, &event, metadata["automation_id"].as_str(), None).await?;
    let mut reason = runs.is_empty().then_some("No automation rule matched");
    if let (Some(rule), Some(revision), [run]) = (
        metadata["automation_id"].as_str(),
        metadata["feedback_handoff_revision"].as_str(),
        runs.as_slice(),
    ) && event.event_type == "task.created"
        && run.parent_id == rule
    {
        let result = state.host.handoff_feedback(&event, rule, revision).await;
        let status = result.as_ref().map_or("failed", |value| value.status());
        // A stale grant can still mark its own run, never a newer editor's
        // rule. A late dispatch cannot erase a committed delivery.
        state.mysql.execute(
            "UPDATE loop_items AS r LEFT JOIN loop_items AS a ON a.id=r.parent_id AND a.resource_type='automation_rule' \
             AND JSON_UNQUOTE(JSON_EXTRACT(a.metadata,'$.feedback_handoff_grant.revision'))=? \
             SET r.metadata=JSON_SET(r.metadata,'$.feedback_handoff_status',?), \
                 a.metadata=JSON_SET(a.metadata,'$.last_feedback_handoff_status',?) \
             WHERE r.id=? AND r.parent_id=? AND r.resource_type='automation_run' \
             AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(r.metadata,'$.feedback_handoff_status')),'')<>'delivered'",
            (revision,status,status,run.id.as_str(),rule),
        ).await?;
        result.map_err(|_| anyhow::anyhow!("Could not deliver the feedback candidate"))?;
        reason = Some(status);
    }
    let ids: Vec<_> = runs.into_iter().map(|run| run.id).collect();
    finish(state, row, "processed", normalized, &ids, reason).await?;
    Ok(ids.len())
}

async fn finish(
    state: &Scheduler<'_>,
    event: &Node,
    status: &str,
    normalized: &[Value],
    runs: &[String],
    reason: Option<&str>,
) -> Result<()> {
    let mut metadata = event.meta();
    metadata["normalized_events"] = json!(normalized);
    metadata["matched_runs"] = json!(runs);
    metadata["reason"] = json!(reason);
    metadata["processed_at"] = json!(iso(Utc::now().naive_utc()));
    metadata.as_object_mut().unwrap().remove("last_error");
    if event.source == "github" && event.metadata.0["collection_mode"] == "webhook" {
        // Only the original claimant may acknowledge this delivery. An exact
        // binding may already have moved it back to received during lookup.
        state
            .mysql
            .execute(
                "UPDATE loop_items SET status=?, description=?, metadata=?, due_at=?, \
             path=IF(?='unresolved',path,''), version=version+1,updated_at=UTC_TIMESTAMP(6) \
             WHERE id=? AND resource_type='incoming_event' AND status='processing' AND version=?",
                (
                    status,
                    reason.unwrap_or(""),
                    Json(metadata),
                    UNSET,
                    status,
                    event.id.as_str(),
                    event.version,
                ),
            )
            .await?;
        return Ok(());
    }
    state.mysql.execute("UPDATE loop_items SET status=?, description=?, metadata=?, due_at=?, version=version+1, updated_at=UTC_TIMESTAMP(6) WHERE id=? AND resource_type='incoming_event'",(status,reason.unwrap_or(""),Json(metadata),UNSET,event.id.as_str())).await?;
    Ok(())
}

async fn health(state: &Scheduler<'_>, hook_id: &str, error: Option<&str>) -> Result<()> {
    state.mysql.with_transaction(async |tx| {
        let Some(hook)=store::locked(tx,"incoming_hook",hook_id).await? else {return Ok(())};
        let mut metadata=hook.meta(); let now=iso(Utc::now().naive_utc());
        let mut health=metadata["health"].as_object().cloned().unwrap_or_default();
        health.insert("status".into(),json!(if error.is_some(){"error"}else{"healthy"}));health.insert("checked_at".into(),json!(now));
        if let Some(error)=error {health.insert("last_error".into(),json!(error));} else {health.remove("last_error");}
        metadata["health"]=Value::Object(health);metadata["last_event_at"]=json!(now);
        tx.execute("UPDATE loop_items SET metadata=?, version=version+1, updated_at=UTC_TIMESTAMP(6) WHERE id=?",(Json(metadata),hook_id)).await?;
        Ok(())
    }).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retries_back_off_and_stop_after_the_fifth_attempt() {
        let now =
            NaiveDateTime::parse_from_str("2026-10-23 00:00:00", "%Y-%m-%d %H:%M:%S").unwrap();
        assert_eq!(retry_at(1, now), Some(now + Duration::seconds(60)));
        assert_eq!(retry_at(4, now), Some(now + Duration::seconds(480)));
        assert_eq!(retry_at(5, now), None);
    }
}
