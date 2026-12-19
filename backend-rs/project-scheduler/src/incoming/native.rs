// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The hybrid deployment leaves ordinary events with their existing consumer.
//! Match the inverse of Python's _python_can_claim on durable rows. Redis
//! messages are only wake-ups, never permission to consume arbitrary events.

use super::{
    COLUMNS, LIVE, Node, PROCESSING_LEASE_SECONDS, Scheduler, claim, process_claimed, store,
};
use anyhow::Result;
use brz_mysql::MysqlTransaction;
use chrono::Utc;
use wegent_backend_persistence::sql_support::StatementArg;

const NATIVE: &str = r#"
    (JSON_EXTRACT(metadata,'$.feedback_handoff_revision') IS NOT NULL
     OR JSON_EXTRACT(metadata,'$.native_dispatch') = true
     OR JSON_EXTRACT(metadata,'$.check_retry') IS NOT NULL
     OR JSON_EXTRACT(metadata,'$.continuation_active') IS NOT NULL
     OR JSON_EXTRACT(metadata,'$.continuation_wait') IS NOT NULL
     OR (source='github' AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.collection_mode'))='webhook'
         AND EXISTS (
             SELECT 1 FROM loop_items r FORCE INDEX (idx_loop_items_project_path)
             WHERE r.cloud_project_id=e.cloud_project_id AND r.resource_type='automation_rule'
               AND r.status='enabled' AND (r.deleted_at IS NULL OR r.deleted_at<='1970-01-01 00:00:01')
               AND r.path=CONCAT(CASE LOWER(TRIM(JSON_UNQUOTE(JSON_EXTRACT(e.metadata,'$.headers."x-github-event"'))))
                   WHEN 'pull_request' THEN 'pr-webhook:conflict:'
                   WHEN 'check_run' THEN 'pr-webhook:check:'
                   WHEN 'check_suite' THEN 'pr-webhook:check:'
                   WHEN 'workflow_run' THEN 'pr-webhook:check:'
               END,e.parent_id)
         )))
"#;

const DUE: &str = "(status IN ('received','queued') OR
    (status IN ('processing','dispatching','failed','retrying') AND due_at>'1970-01-02' AND due_at<=?))";
const TERMINAL: &str = "(status IN ('processed','ignored','unresolved') OR
    (status='failed' AND (due_at IS NULL OR due_at<='1970-01-02')))";

/// Claim exactly one eligible row under the same lock as normal dispatch.
/// Competing delivery, recovery, or another worker can safely win the claim.
pub async fn process_native(state: &Scheduler<'_>, id: &str) -> Result<usize> {
    let claimed = state.mysql.with_transaction(async |tx| {
        let now = Utc::now().naive_utc();
        let event: Option<Node> = tx.fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_items e WHERE id=? AND resource_type='incoming_event' AND {DUE} AND {LIVE} AND {NATIVE} FOR UPDATE SKIP LOCKED"),
            (id,now),
        ).await?;
        let Some(event) = event else { return Ok(None) };
        claim(tx,event,now).await
    }).await?;
    match claimed {
        Some(event) => process_claimed(state, event).await,
        None => Ok(0),
    }
}

// Reuse the unique, nullable storage_prefix index on the receipt. Ready rows
// precede deadlines. Only a live delivery has a key, so completed history
// cannot increase the time to recover a missed wake-up.
const QUEUE: &str = "evt:due:";
// An opaque receipt ID can itself sort after "py:". Its namespace must
// precede the Python range regardless of the characters in the ID.
pub(super) const READY_RECEIPT: &str = "evt:due:0:id:";

pub fn ready_event_key(public_id: &str) -> String {
    format!("{QUEUE}0:public:{public_id}")
}

fn deadline(at: chrono::NaiveDateTime) -> String {
    format!("{QUEUE}1:{:020}", at.and_utc().timestamp_micros())
}

pub(super) fn timed_event_key(at: chrono::NaiveDateTime, id: &str) -> String {
    format!("{}:{id}", deadline(at))
}

#[derive(Default)]
pub struct NativeRecovery {
    after: String,
    reassigned_after: String,
    legacy_after: [String; 3],
}

impl NativeRecovery {
    pub fn has_more(&self) -> bool {
        !self.after.is_empty()
    }

    /// Older producers may still commit unkeyed receipts during a rolling
    /// upgrade. Advance one bounded page per phase on every recovery pass,
    /// wrapping at the end so rows inserted behind the cursor are covered.
    pub async fn index_outstanding(&mut self, state: &Scheduler<'_>) -> Result<usize> {
        let mut repaired = 0;
        for (after, status) in
            self.legacy_after
                .iter_mut()
                .zip(["received", "processing", "failed"])
        {
            let (count, next) = index_page(state, status, after).await?;
            repaired += count;
            *after = next.unwrap_or_default();
        }
        Ok(repaired)
    }

    pub async fn ready(&mut self, state: &Scheduler<'_>) -> Result<Vec<String>> {
        Self::page(state, &mut self.after, false).await
    }

    /// GitHub deliveries initially owned by Python can change owners when a
    /// project enables a rule. Revisit one page without delaying native work.
    pub async fn reassigned(&mut self, state: &Scheduler<'_>) -> Result<Vec<String>> {
        Self::page(state, &mut self.reassigned_after, true).await
    }

    async fn page(
        state: &Scheduler<'_>,
        after: &mut String,
        reassigned: bool,
    ) -> Result<Vec<String>> {
        const PAGE: usize = 64;
        // Same ranges as PendingEventCursor. The separate seeks keep a large
        // Python backlog out of both native wake-up and deadline recovery.
        const SHARED: &str = "evt:due:0:py:";
        const TIMED: &str = "evt:due:1:";
        let scope = if reassigned {
            String::new()
        } else {
            format!("AND (storage_prefix<'{SHARED}' OR storage_prefix>='{TIMED}')")
        };
        let query = format!(
            "SELECT storage_prefix, CASE WHEN resource_type='incoming_event' AND {DUE} AND {LIVE} AND {NATIVE}
                THEN id ELSE NULL END AS ready, IF(resource_type='incoming_event' AND {TERMINAL},1,0) AS finished
             FROM loop_items e FORCE INDEX (storage_prefix)
             WHERE storage_prefix>? AND storage_prefix<? {scope} ORDER BY storage_prefix LIMIT {PAGE}"
        );
        let now = Utc::now().naive_utc();
        let start = if after.is_empty() {
            if reassigned { SHARED } else { QUEUE }
        } else {
            after.as_str()
        };
        let end = if reassigned {
            TIMED.to_owned()
        } else {
            deadline(now + chrono::Duration::microseconds(1))
        };
        let page: Vec<(String, Option<String>, i64)> = state
            .mysql
            .fetch_all(query, (now, start, end.as_str()))
            .await?;
        *after = if page.len() == PAGE {
            page[PAGE - 1].0.clone()
        } else {
            String::new()
        };
        let mut ready = Vec::new();
        let mut finished = Vec::new();
        for (key, id, terminal) in page {
            ready.extend(id);
            if terminal != 0 {
                finished.push(StatementArg::Str(key));
            }
        }
        // An older worker can finish a receipt without clearing a key put
        // there by the new worker. A concurrent requeue must win.
        if !finished.is_empty() {
            let sql = format!(
                "UPDATE loop_items SET storage_prefix=NULL WHERE storage_prefix IN ({})
                 AND resource_type='incoming_event' AND {TERMINAL}",
                vec!["?"; finished.len()].join(",")
            );
            state.mysql.execute(sql, finished).await?;
        }
        Ok(ready)
    }
}

// Do not apply LIMIT after a sparse JSON filter. Each page advances on the
// existing (status, primary key) order even if no receipt on it needs repair.
async fn index_page(
    state: &Scheduler<'_>,
    status: &str,
    after: &str,
) -> Result<(usize, Option<String>)> {
    const PAGE: usize = 128;
    // During rollout an old worker may replace a processing lease with a
    // shorter retry deadline without changing the queue key. Ignore subsecond
    // differences on legacy tables whose DATETIME stores whole seconds.
    let missing = format!(
        "resource_type='incoming_event' AND {LIVE}
         AND (storage_prefix IS NULL
            OR (status='received' AND storage_prefix NOT LIKE '{QUEUE}0:%')
            OR (status='processing' AND (due_at IS NULL OR due_at<='1970-01-02'))
            OR (status IN ('processing','failed') AND due_at>'1970-01-02'
              AND (storage_prefix NOT LIKE '{QUEUE}1:%'
                OR ABS(CAST(SUBSTRING(storage_prefix,11,20) AS SIGNED)
                       - TIMESTAMPDIFF(MICROSECOND,'1970-01-01',due_at))>=1000000)))
         AND (JSON_EXTRACT(metadata,'$.feedback_handoff_revision') IS NOT NULL
           OR JSON_EXTRACT(metadata,'$.native_dispatch')=true
           OR JSON_EXTRACT(metadata,'$.check_retry') IS NOT NULL
           OR JSON_EXTRACT(metadata,'$.continuation_active') IS NOT NULL
           OR JSON_EXTRACT(metadata,'$.continuation_wait') IS NOT NULL
           OR (source='github' AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.collection_mode'))='webhook'))"
    );
    // JSON_UNQUOTE can mark the entire CASE as binary, including empty
    // ready markers. Return a text column for the metadata timestamp.
    let sql = format!(
        "SELECT id, version, (CASE WHEN {missing} THEN
           CASE WHEN status='received' OR due_at>'1970-01-02' THEN ''
                WHEN status='processing' THEN JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.processing_started_at')) END
         END) COLLATE utf8mb4_unicode_ci AS repair
         FROM loop_items FORCE INDEX (ix_loop_items_status)
         WHERE status=? AND id>? ORDER BY id LIMIT {PAGE}"
    );
    let page: Vec<(String, i64, Option<String>)> =
        state.mysql.fetch_all(sql, (status, after)).await?;
    let next = (page.len() == PAGE).then(|| page[PAGE - 1].0.clone());
    let mut ids = Vec::new();
    let mut leases = Vec::new();
    for (id, version, repair) in page {
        let Some(started) = repair else { continue };
        if started.is_empty() {
            ids.push(StatementArg::Str(id));
        } else if let Some(expires) = store::parse_iso_datetime(&started).and_then(|start| {
            start.checked_add_signed(chrono::Duration::seconds(PROCESSING_LEASE_SECONDS))
        }) {
            leases.push((id, version, expires));
        }
    }
    let count = ids.len() + leases.len();
    if !ids.is_empty() {
        let sql = format!(
            "UPDATE loop_items SET storage_prefix=CASE WHEN status='received' THEN CONCAT('{READY_RECEIPT}',id)
             ELSE CONCAT('{QUEUE}1:',LPAD(TIMESTAMPDIFF(MICROSECOND,'1970-01-01',due_at),20,'0'),':',id) END
             WHERE id IN ({}) AND status IN ('received','processing','failed')
             AND (status='received' OR due_at>'1970-01-02') AND {missing}",
            vec!["?";ids.len()].join(",")
        );
        state.mysql.execute(sql, ids).await?;
    }
    if !leases.is_empty() {
        repair_leases(state, &missing, leases).await?;
    }
    Ok((count, next))
}

// Older Python webhook workers only persisted the start. Reconstruct the
// original deadline, never renew an expired lease or shorten a live one.
async fn repair_leases(
    state: &Scheduler<'_>,
    missing: &str,
    leases: Vec<(String, i64, chrono::NaiveDateTime)>,
) -> Result<()> {
    let count = leases.len();
    let sql = format!(
        "UPDATE loop_items SET due_at=CASE id {} ELSE due_at END,
         storage_prefix=CASE id {} ELSE storage_prefix END
         WHERE ({}) AND status='processing' AND (due_at IS NULL OR due_at<='1970-01-02') AND {missing}",
        "WHEN ? THEN ? ".repeat(count), "WHEN ? THEN ? ".repeat(count),
        vec!["(id=? AND version=?)"; count].join(" OR ")
    );
    let mut args = Vec::with_capacity(count * 6);
    for (id, _, due) in &leases {
        args.extend([StatementArg::Str(id.clone()), StatementArg::DateTime(*due)]);
    }
    for (id, _, due) in &leases {
        args.extend([
            StatementArg::Str(id.clone()),
            StatementArg::Str(timed_event_key(*due, id)),
        ]);
    }
    for (id, version, _) in leases {
        args.extend([StatementArg::Str(id), StatementArg::Int(version)]);
    }
    state.mysql.execute(sql, args).await?;
    Ok(())
}
