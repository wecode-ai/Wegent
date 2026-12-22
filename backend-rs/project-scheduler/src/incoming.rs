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
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_project_polling::sources;

pub(super) mod native;

// Some schemas expose the unique, nonempty queue key through a generated
// column. Only use it for lookups. Writes always target the base column.
const GENERATED_PREFIX: &str = "SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='loop_items'
    AND COLUMN_NAME='unique_storage_prefix' AND GENERATION_EXPRESSION<>'' LIMIT 1";

pub(super) async fn prefix_lookup(state: &Scheduler<'_>) -> MysqlResult<&'static str> {
    let cache = state.host.generated_queue_prefix();
    let generated = match cache.and_then(|cell| cell.get()) {
        Some(&value) => value,
        None => {
            let row: Option<(i64,)> = state.mysql.fetch_optional(GENERATED_PREFIX, ()).await?;
            let value = row.is_some();
            if let Some(cell) = cache {
                let _ = cell.set(value);
            }
            value
        }
    };
    Ok(if generated {
        "unique_storage_prefix"
    } else {
        "storage_prefix"
    })
}

const MAX_ATTEMPTS: i64 = 5;

pub(super) const PROCESSING_LEASE_SECONDS: i64 = 300;

// All waiters for a session share the head's deadline and a global index
// prefix. Their own project and subscription remain unchanged. The same
// entries are visible to ordinary lease recovery if the worker exits.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ContinuationQueue {
    pub key: String,
    pub deadline: NaiveDateTime,
}

impl ContinuationQueue {
    pub fn waiting(receipt: &Node) -> Option<Self> {
        let waiting = &receipt.metadata.0["continuation_wait"];
        Some(Self {
            key: waiting["key"].as_str()?.to_owned(),
            deadline: chrono::DateTime::from_timestamp_micros(waiting["deadline"].as_i64()?)?
                .naive_utc(),
        })
    }

    pub fn for_task(receipt: &Node, key: String) -> Self {
        let now = Utc::now().naive_utc();
        // Roll a long backlog onto a new deadline before the remaining
        // lease is shorter than one device acknowledgement window.
        if let Some(queue) = Self::waiting(receipt)
            && queue.key == key
            && queue.deadline > now + Duration::seconds(PROCESSING_LEASE_SECONDS / 2)
        {
            return queue;
        }
        Self {
            key,
            deadline: now + Duration::seconds(PROCESSING_LEASE_SECONDS),
        }
    }

    fn prefix(&self) -> String {
        native::timed_event_key(self.deadline, &format!("wait:{}:", self.key))
    }

    pub async fn park(&self, tx: &mut impl MysqlTransaction, receipt: &Node) -> MysqlResult<()> {
        let now = Utc::now().timestamp_micros();
        let token = format!("{}{:020}:{}", self.prefix(), now, receipt.id);
        let attempts = receipt.metadata.0["attempt_count"].as_i64().unwrap_or(1) - 1;
        tx.execute(
            "UPDATE loop_items SET path=?,due_at=?,storage_prefix=?,
             metadata=JSON_SET(JSON_REMOVE(metadata,'$.continuation_active'),'$.attempt_count',?,
                '$.continuation_wait',JSON_OBJECT('key',?,'deadline',?)),
             version=version+1,updated_at=UTC_TIMESTAMP(6)
             WHERE id=? AND status='processing' AND version=?",
            (
                format!("evt:wait:{}", self.key),
                self.deadline,
                token,
                attempts,
                self.key.as_str(),
                self.deadline.and_utc().timestamp_micros(),
                receipt.id.as_str(),
                receipt.version,
            ),
        )
        .await?;
        Ok(())
    }

    pub async fn wake_next(&self, state: &Scheduler<'_>) -> Result<()> {
        let prefix = self.prefix();
        let key = prefix_lookup(state).await?;
        let next = state
            .mysql
            .with_transaction_options(store::automation_write_options(), async |tx| {
                let next: Option<(String,)> = tx
                    .fetch_optional(
                        format!(
                            "SELECT id FROM loop_items FORCE INDEX (PRIMARY)
                 WHERE id=(SELECT id FROM loop_items
                           WHERE {key}>? AND {key}<? ORDER BY {key} LIMIT 1)
                 AND storage_prefix>? AND storage_prefix<? AND resource_type='incoming_event'
                 AND status='processing' FOR UPDATE"
                        ),
                        (
                            prefix.as_str(),
                            format!("{prefix}z"),
                            prefix.as_str(),
                            format!("{prefix}z"),
                        ),
                    )
                    .await?;
                let Some((id,)) = next else { return Ok(None) };
                tx.execute(
                "UPDATE loop_items SET status='queued',path='',due_at=?,storage_prefix=CONCAT(?,id),
                 version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
                (UNSET, native::READY_RECEIPT, id.as_str()),
            ).await?;
                Ok(Some(id))
            })
            .await?;
        if let Some(id) = next {
            state.host.wake_continuation(id);
        }
        Ok(())
    }
}

pub struct ClaimedEvent {
    event: Node,
    internal_id: Option<String>,
}

// Called under the receipt lock on takeover or failure. The command might
// have reached the device, so release only the reservation, never the run ID.
async fn release_interrupted(tx: &mut impl MysqlTransaction, event: &mut Node) -> MysqlResult<()> {
    let Some(active) = event
        .metadata
        .0
        .as_object_mut()
        .and_then(|metadata| metadata.remove("continuation_active"))
    else {
        return Ok(());
    };
    if let (Some(id), Some(version), Some(key)) = (
        active["id"].as_str(),
        active["version"].as_i64(),
        active["key"].as_str(),
    ) {
        tx.execute(
            "UPDATE loop_items SET storage_prefix=DEFAULT
             WHERE id=? AND version=? AND storage_prefix=? AND resource_type='automation_run'
             AND status='running' AND metadata->>'$.continuation.receipt_id'=?
             AND metadata->'$.continuation.version'=?",
            (id, version, key, event.id.as_str(), event.version),
        )
        .await?;
    }
    Ok(())
}

async fn claim(
    tx: &mut impl MysqlTransaction,
    mut event: Node,
    now: NaiveDateTime,
) -> MysqlResult<Option<ClaimedEvent>> {
    if event.status == "processing" {
        release_interrupted(tx, &mut event).await?;
    }
    let Some(metadata) = claim_metadata(&event, now) else {
        if event.metadata.0["attempt_count"].as_i64().unwrap_or(0) >= MAX_ATTEMPTS
            && !matches!(event.status.as_str(), "processed" | "ignored")
        {
            if let Some(retry) = event
                .metadata
                .0
                .get("check_retry")
                .or_else(|| event.metadata.0.get("feedback_retry"))
            {
                reject_retry(tx, &event, retry).await?;
            }
            tx.execute(
                "UPDATE loop_items SET status='failed', due_at=?, storage_prefix=DEFAULT,
                 metadata=JSON_REMOVE(metadata,'$.continuation_active') WHERE id=?",
                (UNSET, event.id.as_str()),
            )
            .await?;
        }
        return Ok(None);
    };
    event.metadata = Json(metadata);
    event.version += 1;
    let internal = event.metadata.0["collection_mode"] == "internal";
    let github = event.source == "github" && event.metadata.0["collection_mode"] == "webhook";
    // Legacy workers claim expired internal processing leases without
    // checking ownership. Keep native work isolated through its full lifetime.
    event.status = if internal
        && (event.title == "task.created"
            || event.metadata.0.get("feedback_handoff_revision").is_some()
            || event.metadata.0["native_dispatch"] == true)
    {
        "dispatching"
    } else {
        "processing"
    }
    .into();
    let internal_id = if internal || github || event.metadata.0.get("continuation_wait").is_some() {
        let expires = now + Duration::seconds(PROCESSING_LEASE_SECONDS);
        event.due_at = Some(expires);
        tx.execute(
            "UPDATE loop_items SET status=?, due_at=?, metadata=?, \
             storage_prefix=?, path=IF(path LIKE 'evt:wait:%','',path),
             version=version+1, updated_at=UTC_TIMESTAMP(6) WHERE id=?",
            (
                event.status.as_str(),
                expires,
                Json(&event.metadata.0),
                native::timed_event_key(expires, &event.id),
                event.id.as_str(),
            ),
        )
        .await?;
        if !internal {
            return Ok(Some(ClaimedEvent {
                event,
                internal_id: None,
            }));
        }
        // The hook and event can both have been created in the Issue transaction.
        let row: Option<(String,)> = tx.fetch_optional(
            format!("SELECT public_id FROM loop_items WHERE id=? AND resource_type='incoming_event' AND parent_id IN \
                (SELECT id FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='incoming_hook' \
                 AND source='wework' AND status='active' AND {LIVE})"),
            (event.id.as_str(), event.parent_id.as_str(), event.cloud_project_id.as_str()),
        ).await?;
        row.map(|(id,)| id)
    } else {
        tx.execute("UPDATE loop_items SET status='processing', metadata=?, path=IF(path LIKE 'evt:wait:%','',path), version=version+1, updated_at=UTC_TIMESTAMP(6) WHERE id=?", (Json(&event.metadata.0),event.id.as_str())).await?;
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
    let claimed = transaction_outcome::run(
        state.mysql,
        async |tx| claim_on(tx, event_id).await,
        || anyhow::anyhow!("project event claim transaction failed"),
    )
    .await?;
    if let Some(event) = claimed {
        process_claimed(state, event).await
    } else {
        Ok(0)
    }
}

/// A skipped claim keeps the current snapshot available to the caller.
/// Exhausted retry handling can write a failure even without dispatch.
pub async fn claim_on(
    tx: &mut brz_mysql::MysqlTransactionService,
    event_id: &str,
) -> Result<Completion<Option<ClaimedEvent>>> {
    let Some(event) = store::locked(tx, "incoming_event", event_id).await? else {
        return Ok(Completion::Rollback(None));
    };
    let now = Utc::now().naive_utc();
    let leased = event.metadata.0["collection_mode"] == "internal"
        || event.metadata.0.get("continuation_wait").is_some()
        || (event.source == "github" && event.metadata.0["collection_mode"] == "webhook");
    if matches!(
        event.status.as_str(),
        "processing" | "dispatching" | "retrying"
    ) && !(leased
        && event
            .due_at
            .is_some_and(|at| at.and_utc().timestamp() > 1 && at <= now))
    {
        return Ok(Completion::Rollback(None));
    }

    if matches!(event.status.as_str(), "processed" | "ignored") {
        return Ok(Completion::Rollback(None));
    }
    Ok(Completion::Commit(claim(tx, event, now).await?))
}

pub async fn pending(state: &Scheduler<'_>) -> Result<usize> {
    let mut processed = 0;
    let now = Utc::now().naive_utc();
    for _ in 0..100 {
        let claimed = state.mysql.with_transaction(async |tx| {
            let event: Option<Node> = tx.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='incoming_event' AND (status IN ('received','queued') OR (status IN ('failed','retrying') AND due_at>'1970-01-02' AND due_at<=?) OR (status IN ('processing','dispatching') AND (JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.collection_mode'))='internal' OR path LIKE 'evt:wait:%' OR (source='github' AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.collection_mode'))='webhook')) AND due_at>'1970-01-02' AND due_at<=?)) AND {LIVE} ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED"), (now,now)).await?;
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

pub async fn process_claimed(state: &Scheduler<'_>, claimed: ClaimedEvent) -> Result<usize> {
    let ClaimedEvent { event, internal_id } = claimed;
    let id = event.id.as_str();
    // Keep the provider-specific dispatch futures out of every parent
    // future, including the HTTP and deferred recovery call stacks.
    match Box::pin(apply(state, &event, internal_id)).await {
        Ok((count, observed)) => {
            if observed {
                health(state, event.parent_id.as_str(), None).await?;
            }
            Ok(count)
        }
        Err(error) => {
            tracing::error!(event_id=id, error=%error, "project incoming event processing failed");
            let error = error.to_string();
            let claim_version = event.version;
            let failed = state.mysql.with_transaction(async |tx| {
                let Some(mut event) = store::locked(tx, "incoming_event", id).await? else { return Ok(false) };
                if claim_version != event.version || !matches!(event.status.as_str(), "processing" | "dispatching") {
                    return Ok(false);
                }
                release_interrupted(tx, &mut event).await?;
                let mut metadata = event.meta();
                metadata.as_object_mut().unwrap().remove("continuation_wait");
                let attempts = metadata["attempt_count"].as_i64().unwrap_or(1);
                if attempts >= MAX_ATTEMPTS && let Some(retry) = metadata.get("check_retry").or_else(||metadata.get("feedback_retry")) {
                    reject_retry(tx, &event, retry).await?;
                }
                metadata["last_error"] = json!(error); metadata["reason"] = json!(error);
                let retry = retry_at(attempts, Utc::now().naive_utc());
                let due_at = retry.map(|v| v.format("%Y-%m-%d %H:%M:%S%.f").to_string()).unwrap_or(UNSET.into());
                let key = retry.map(|at| native::timed_event_key(at, id));
                let reserved = event.status == "dispatching"
                    || (event.source == "github" && metadata["collection_mode"] == "webhook");
                let status = if retry.is_some() && reserved { "retrying" } else { "failed" };
                tx.execute(
                    "UPDATE loop_items SET status=?, description=?, due_at=?, metadata=?, \
                     storage_prefix=IF(NULLIF(storage_prefix,'') IS NULL,storage_prefix,COALESCE(?,DEFAULT(storage_prefix))), version=version+1, updated_at=UTC_TIMESTAMP(6) WHERE id=?",
                    (status,error.as_str(),due_at,Json(metadata),key.as_deref(),id),
                ).await?;
                Ok(true)
            }).await?;
            if failed && let Some(queue) = ContinuationQueue::waiting(&event) {
                queue.wake_next(state).await?;
            }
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
        let Some(public_id) = internal_id else {
            finish(
                state,
                event,
                "ignored",
                metadata["normalized_events"]
                    .as_array()
                    .map_or(&[], Vec::as_slice),
                &[],
                Some("Internal event subscription is no longer active"),
            )
            .await?;
            return Ok((0, false));
        };
        return internal(state, event, public_id)
            .await
            .map(|count| (count, false));
    }
    let hook: Option<Node> = state.mysql.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE id=? AND resource_type='incoming_hook' AND {LIVE}"), (event.parent_id.as_str(),)).await?;
    let resuming = metadata.get("continuation_wait").is_some();
    if hook.is_none() && (resuming || metadata.get("check_retry").is_some()) {
        finish(
            state,
            event,
            "processed",
            &[],
            &[],
            Some("The event subscription was removed"),
        )
        .await?;
        return Ok((0, false));
    }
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
    } else if metadata.get("check_retry").is_some()
        || (resuming
            && (hook.status != "active"
                || hook.cloud_project_id != event.cloud_project_id
                || source != event.source
                || metadata["collection_mode"] != hook.metadata.0["collection_mode"]))
    {
        // A disabled or changed subscription cannot turn a resumed task into
        // a new event on a different route.
        Vec::new()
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
        let Some((matched, awaiting_binding)) = events::process(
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
            event,
            github_hook.then_some(&hook.metadata.0["resource"]),
        )
        .await?
        else {
            return Ok((0, false));
        };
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

// Internal transport and Issue provider are independent. Only trust the
// provider captured during rule selection, never a field inside the Issue.
fn internal_source<'a>(event_type: &str, metadata: &'a Value) -> &'a str {
    match (event_type, metadata["creation_source"].as_str()) {
        ("task.created", Some(provider @ ("github" | "gitlab"))) => provider,
        _ => "wework",
    }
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
    let event_type = item["event_type"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Internal event type missing"))?;
    let event = events::AutomationEvent {
        project_id: row.cloud_project_id.clone(),
        event_type: event_type.into(),
        subject_id: sources::identity(&subject["id"]),
        subject_type: subject["type"].as_str().unwrap_or("task").into(),
        source: internal_source(event_type, metadata).into(),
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
    let Some((runs, _)) = events::process(state, &event, row, None).await? else {
        return Ok(0);
    };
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
        // Match the classifier's run-before-rule order and preserve delivered
        // results when the classifier wins a race with automatic triage.
        state.mysql.with_transaction_options(store::automation_write_options(), async |tx| {
            let pending: Option<(String,)> = tx.fetch_optional(
                "SELECT id FROM loop_items WHERE id=? AND parent_id=? AND resource_type='automation_run' \
                 AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.feedback_handoff_status')),'') \
                 NOT IN ('delivered', ?) FOR UPDATE",
                (run.id.as_str(), rule, status),
            ).await?;
            if pending.is_none() {
                return Ok(());
            }
            tx.execute(
                "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.last_feedback_handoff_status',?) \
                 WHERE id=? AND resource_type='automation_rule' \
                 AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.feedback_handoff_grant.revision'))=?",
                (status, rule, revision),
            ).await?;
            tx.execute(
                "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.feedback_handoff_status',?) WHERE id=?",
                (status, run.id.as_str()),
            ).await?;
            Ok(())
        }).await?;
        result.map_err(|_| anyhow::anyhow!("Could not deliver the feedback candidate"))?;
        reason = Some(status);
    }
    let ids: Vec<_> = runs.into_iter().map(|run| run.id).collect();
    finish(state, row, "processed", normalized, &ids, reason).await?;
    Ok(ids.len())
}

async fn reject_retry(
    tx: &mut impl MysqlTransaction,
    event: &Node,
    retry: &Value,
) -> MysqlResult<()> {
    tx.execute(
        "UPDATE loop_items SET status='failed',description='The original event, rule or task binding is no longer current', \
         version=version+1,completed_at=UTC_TIMESTAMP(6),updated_at=UTC_TIMESTAMP(6) \
         WHERE id=? AND parent_id=? AND cloud_project_id=? AND resource_type='automation_run' \
         AND status='pending' AND version=?",
        (sources::text(&retry["run_id"]), sources::text(&retry["rule_id"]),
         event.cloud_project_id.as_str(),retry["version"].as_i64().unwrap_or_default()),
    ).await?;
    Ok(())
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
    let fields = metadata.as_object_mut().unwrap();
    fields.remove("continuation_wait");
    let retry = fields
        .remove("check_retry")
        .or_else(|| fields.remove("feedback_retry"));
    if retry.is_none() {
        metadata["normalized_events"] = json!(normalized);
        metadata["matched_runs"] = json!(runs);
    }
    metadata["reason"] = json!(reason);
    metadata["processed_at"] = json!(iso(Utc::now().naive_utc()));
    metadata.as_object_mut().unwrap().remove("last_error");

    // A binding change or a new lease may already own this receipt. Never
    // acknowledge the new version or reject its retry from an old claimant.
    let clear_path = event.source == "github"
        && event.metadata.0["collection_mode"] == "webhook"
        && status != "unresolved";
    let sql = "UPDATE loop_items SET status=?, description=?, metadata=?, due_at=?, storage_prefix=DEFAULT, \
        path=IF(?,'',path),version=version+1,updated_at=UTC_TIMESTAMP(6) \
        WHERE id=? AND resource_type='incoming_event' AND status=? AND version=?";
    let args = (
        status,
        reason.unwrap_or(""),
        Json(metadata),
        UNSET,
        clear_path,
        event.id.as_str(),
        event.status.as_str(),
        event.version,
    );
    let finished = if let Some(retry) = retry.filter(|_| runs.is_empty()) {
        state
            .mysql
            .with_transaction(async |tx| {
                if tx.execute(sql, args).await?.rows_affected == 1 {
                    reject_retry(tx, event, &retry).await?;
                    return Ok(true);
                }
                Ok(false)
            })
            .await?
    } else {
        state.mysql.execute(sql, args).await?.rows_affected == 1
    };
    // A queued receipt can lose its authorization or resolve to an existing
    // run. The next receipt must still be woken if no device call was made.
    if finished && let Some(queue) = ContinuationQueue::waiting(event) {
        queue.wake_next(state).await?;
    }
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
mod write_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn internal_creation_preserves_provider_without_trusting_the_issue() {
        let mut metadata = json!({"payload":{"creation_source":"github","source":"github"}});
        assert_eq!(internal_source("task.created", &metadata), "wework");
        for provider in ["github", "gitlab"] {
            metadata["creation_source"] = json!(provider);
            assert_eq!(internal_source("task.created", &metadata), provider);
            assert_eq!(internal_source("task.status_changed", &metadata), "wework");
        }
    }

    #[test]
    fn retries_back_off_and_stop_after_the_fifth_attempt() {
        let now =
            NaiveDateTime::parse_from_str("2026-10-23 00:00:00", "%Y-%m-%d %H:%M:%S").unwrap();
        assert_eq!(retry_at(1, now), Some(now + Duration::seconds(60)));
        assert_eq!(retry_at(4, now), Some(now + Duration::seconds(480)));
        assert_eq!(retry_at(5, now), None);
    }
}
