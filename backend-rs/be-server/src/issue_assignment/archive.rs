// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Archive project Issues under the same row locks as content edits.
mod restore;
mod upstream;
use super::*;
use crate::background_jobs::robot::{QueueScan, cancel_binding};
use brz_mysql::MysqlTransactionService;
use wegent_project_coordination::loop_item_pages::IssuePageCache;
use wegent_project_coordination::{
    loop_item_executions::{
        CancellationPublication, ExecutionCancellations, ExecutionRow, cancel_archived,
    },
    project_execution::Execution,
};

struct Binding {
    owner: i64,
    route: String,
    device: String,
    task: String,
}
#[derive(Default)]
pub(super) struct Effects {
    project: bool,
    assignee: Option<i32>,
    bindings: Vec<Binding>,
    terminal: Vec<CancellationPublication>,
    runtime: Vec<Execution>,
}
impl Effects {
    pub(super) async fn publish(self, scan: &QueueScan) {
        if self.assignee.is_some() {
            push::assignments_changed(
                scan.queue.redis.as_ref(),
                scan.queue.socketio_redis.as_ref(),
                [self.assignee, None],
            )
            .await;
        }
        for event in self.terminal {
            if event.await.is_err() {
                tracing::warn!("Archived Issue cancellation projection notification failed");
            }
        }
        if !self.runtime.is_empty() {
            scan.publish_runtime(&self.runtime).await;
        }
        let mut seen = BTreeSet::new();
        for binding in self.bindings {
            if seen.insert((binding.owner, binding.route.clone(), binding.task.clone())) {
                let _ = cancel_binding(
                    &scan.attachment_http,
                    &scan.internal_chat,
                    binding.owner,
                    &binding.route,
                    &binding.device,
                    &binding.task,
                )
                .await;
            }
        }
    }
    async fn cancel(
        &mut self,
        tx: &mut MysqlTransactionService,
        callbacks: &dyn ExecutionCancellations,
        runs: Vec<Execution>,
    ) -> MysqlResult<()> {
        self.cancel_with_note(
            tx,
            callbacks,
            runs,
            wegent_project_coordination::project_execution::stop_reason::ARCHIVED,
        )
        .await
    }
    async fn cancel_with_note(
        &mut self,
        tx: &mut MysqlTransactionService,
        callbacks: &dyn ExecutionCancellations,
        runs: Vec<Execution>,
        note: &str,
    ) -> MysqlResult<()> {
        for row in runs {
            let Some((current, terminal)) = cancel_archived(tx, row, note).await? else {
                continue;
            };
            if terminal {
                self.terminal
                    .push(callbacks.terminal_on(tx, &current, note).await?);
            }
            if current.status != "cancel_requested"
                || current.runtime_device_id.is_empty()
                || current.runtime_task_id.is_empty()
            {
                continue;
            }
            let device = if current.execution_device_id.is_empty() {
                &current.runtime_device_id
            } else {
                &current.execution_device_id
            };
            if let Some(resolved) = crate::device_identity::resolve_owned_device_alias_on(
                &mut &mut *tx,
                current.executor_owner_user_id,
                device,
            )
            .await?
            {
                let route = crate::device_identity::runtime_device_id(&resolved);
                self.bindings.retain(|b| {
                    b.owner != current.executor_owner_user_id
                        || b.route != route
                        || b.task != current.runtime_task_id
                });
            }
            self.runtime.push(current);
        }
        Ok(())
    }
}

use brz_collections::{BrzHashSet, CPythonHash};
use brz_http_server::Response;
use brz_mysql::{MysqlRow, MysqlTransaction};
use std::collections::BTreeSet;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as quote,
    transaction_outcome::{Completion, run},
};
use wegent_project_coordination::{
    loop_item_executions::queue_targets::execution_columns,
    loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS,
};

const LIVE: &str = "(loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";
const LINKED: &str = "(loop_items.unlinked_at IS NULL OR loop_items.unlinked_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))";

// CPython's compiler folds the set literal to a frozenset. SET_UPDATE into
// the empty result reserves 16 slots for seven values, whereas incremental
// insertion into a fresh set grows to 32. Use the same linear probes and
// perturbation as set_insert_clean for this final copy.
fn cancellable() -> String {
    let folded: BrzHashSet<_> = [
        "pending_approval",
        "queued",
        "waiting_runtime",
        "waiting_device",
        "claimed",
        "running",
        "cancel_requested",
    ]
    .into_iter()
    .collect();
    let mut slots = [None; 16];
    for status in folded {
        let mut perturb = status.cpython_hash() as usize;
        let mut slot = perturb & 15;
        loop {
            let end = if slot + 9 < 16 { slot + 10 } else { slot + 1 };
            if let Some(empty) = slots[slot..end].iter_mut().find(|entry| entry.is_none()) {
                *empty = Some(status);
                break;
            }
            perturb >>= 5;
            slot = (slot * 5 + 1 + perturb) & 15;
        }
    }
    slots
        .into_iter()
        .flatten()
        .map(quote)
        .collect::<Vec<_>>()
        .join(", ")
}

fn archive_version(body: &[u8]) -> Result<Option<i64>, FastApiError> {
    use serde_json::json;
    use wegent_http_compat::validation::{Issue, Rule, required, validate};
    if body.is_empty() {
        return Ok(None);
    }
    let mut input: Value = serde_json::from_slice(body).map_err(|error| {
        let detail = crate::json_decode_error::describe(&String::from_utf8_lossy(body), &error);
        FastApiError::request_validation([json!({
            "type":"json_invalid","loc":["body",detail.position],"msg":"JSON decode error",
            "input":{},"ctx":{"error":detail.message}
        })])
    })?;
    if input.is_null() {
        return Ok(None);
    }
    let version = Rule::After(&Rule::Integer, |value| {
        if value.as_i64().is_some_and(|v| v >= 1) {
            Ok(())
        } else {
            Err(Issue::new(
                "greater_than_equal",
                "Input should be greater than or equal to 1",
            )
            .context(json!({"ge":1})))
        }
    });
    validate(&mut input, &[required("version", version)])?;
    Ok(input["version"].as_i64())
}

#[test]
fn archive_accepts_an_absent_body_but_validates_supplied_versions() {
    assert_eq!(archive_version(b"").unwrap(), None);
    assert_eq!(archive_version(b"null").unwrap(), None);
    assert_eq!(archive_version(br#"{"version":"2"}"#).unwrap(), Some(2));
    for invalid in [
        b"{}".as_slice(),
        br#"{"version":0}"#,
        br#"{"version":null}"#,
        b"{",
    ] {
        assert_eq!(
            archive_version(invalid).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
}

#[brz_http_server::delete("/api/v1/loop-items/:item_id")]
async fn archive(
    #[inject(queue_scan)] scan: &QueueScan,
    #[inject(issue_page_cache)] issue_page_cache: &IssuePageCache,
    #[inject(attachment_http)] http: brz_http::RequestHttp<'_>,
    item_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: &[u8],
) -> Result<Response, FastApiError> {
    let version = archive_version(body)?;
    let mut closed = upstream::Closed::default();
    let outcome = run(
        &scan.queue.mysql,
        async |tx| {
            let actor = session_user_in_transaction(tx, &principal.user_name)
                .await
                .map_err(session_auth_error)?;
            if let Some(project) = find_external_project_on(&mut &mut *tx, item_id)
                .await
                .map_err(assignment_write_error)?
            {
                return Box::pin(upstream::archive(
                    tx,
                    scan,
                    &scan.queue.auth,
                    &http,
                    item_id,
                    actor.id,
                    project,
                    &mut closed,
                ))
                .await;
            }
            archive_on(tx, scan, item_id, actor.id, version).await
        },
        FastApiError::internal,
    )
    .await;
    let effects = match outcome {
        Ok(effects) => {
            closed.invalidate(issue_page_cache);
            effects
        }
        Err(error) => {
            closed
                .compensate(&scan.queue.auth, issue_page_cache, &http)
                .await;
            return Err(error);
        }
    };
    if effects.project {
        repository::refresh_on(&mut &scan.queue.mysql, item_id)
            .await
            .map_err(assignment_write_error)?;
    }
    effects.publish(scan).await;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

fn stale() -> FastApiError {
    FastApiError::json_body(
        StatusCode::CONFLICT,
        serde_json::json!({"detail":{"code":"version_conflict","message":"TODO changed"}}),
    )
}

async fn authorize(
    tx: &mut impl MysqlTransaction,
    item: &Item,
    actor: i32,
) -> Result<(), FastApiError> {
    let access = repository::require_access(&mut &mut *tx, item, actor, None).await?;
    if !access.can_assign() || access.provider() != "local" {
        return Err(HttpError::insufficient_permission().into_fastapi());
    }
    Ok(())
}

async fn archive_on(
    tx: &mut MysqlTransactionService,
    callbacks: &dyn ExecutionCancellations,
    id: &str,
    actor: i32,
    version: Option<i64>,
) -> Result<Completion<Effects>, FastApiError> {
    let root = repository::item_on(&mut &mut *tx, id, true)
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    let project = root.entity.cloud_project_id.clone();
    if project.is_empty() {
        if root.entity.created_by_user_id != Some(actor) {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
        if version.is_none() {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Version is required",
            ));
        }
    } else {
        authorize(tx, &root, actor).await?;
    }
    if version.is_some_and(|v| v != root.entity.version) {
        return Err(stale());
    }
    let archived = chrono::Utc::now().naive_utc();
    let mut items = vec![root];
    let mut effects = Effects {
        assignee: if project.is_empty() {
            items[0].entity.assignee_user_id
        } else {
            None
        },
        project: !project.is_empty(),
        ..Effects::default()
    };
    let mut runs: Vec<Execution> = Vec::new();
    if !project.is_empty() {
        let project = project
            .parse::<i64>()
            .map_err(|_| FastApiError::internal())?;
        let scope = project_scope(project);
        let mut seen = BTreeSet::from([id.to_owned()]);
        let mut parents = vec![quote(id)];
        while !parents.is_empty() {
            let query = format!(
                "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE {scope} AND loop_items.parent_id IN ({}) AND {LIVE} AND loop_items.resource_type IN ('task') ORDER BY loop_items.id FOR UPDATE",
                parents.join(", ")
            );
            let children: Vec<MysqlRow> = tx
                .fetch_all(query, ())
                .await
                .map_err(assignment_write_error)?;
            parents.clear();
            for row in children {
                let item = repository::item_from_row(row).map_err(assignment_write_error)?;
                if !seen.insert(item.entity.id.clone()) {
                    return Err(repository::conflict());
                }
                parents.push(quote(&item.entity.id));
                items.push(item);
            }
        }
        for child in items.iter().skip(1) {
            authorize(tx, child, actor).await?;
        }
        let ids = items
            .iter()
            .map(|item| quote(&item.entity.id))
            .collect::<Vec<_>>()
            .join(", ");
        collect_bindings(tx, &mut effects, project, actor, &ids).await?;
        let rows:Vec<ExecutionRow>=tx.fetch_all(format!("SELECT {} FROM loop_item_executions WHERE loop_item_executions.loop_item_id IN ({ids}) AND loop_item_executions.status IN ({}) FOR UPDATE",execution_columns(),cancellable()),()).await.map_err(assignment_write_error)?;
        runs.extend(rows.into_iter().map(Execution::from));
        for item in &items {
            if (!effects.bindings.is_empty()
                || runs.iter().any(|r| r.loop_item_id == item.entity.id))
                && !repository::require_access(&mut &mut *tx, item, actor, None)
                    .await?
                    .can_execute()
            {
                return Err(HttpError::insufficient_permission().into_fastapi());
            }
        }
    } else {
        if let Some(assignment) = items[0].metadata["assignment_id"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            use sha2::{Digest, Sha256};
            let key = format!(
                "{:x}",
                Sha256::digest(format!("issue-stand-in:{id}:{assignment}"))
            );
            let unlinked = chrono::Utc::now().naive_utc();
            tx.execute(format!("UPDATE loop_items SET unlinked_at=? WHERE loop_items.id = ? AND loop_items.loop_item_id = ? AND {LIVE} AND {LINKED} AND loop_items.resource_type IN ('execution')"),(unlinked,key,id)).await.map_err(assignment_write_error)?;
        }
        tx.execute("UPDATE project_chat_messages SET deleted_at=? WHERE project_chat_messages.project_id = '' AND project_chat_messages.task_id = ? AND (project_chat_messages.deleted_at IS NULL OR project_chat_messages.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01'))",(archived,id)).await.map_err(assignment_write_error)?;
    }
    items.sort_by(|a, b| a.entity.id.cmp(&b.entity.id));
    for item in items {
        tx.execute("UPDATE loop_items SET version=?, updated_at=now(), deleted_at=? WHERE loop_items.id = ?",(item.entity.version+1,archived,item.entity.id)).await.map_err(assignment_write_error)?;
    }
    effects
        .cancel(tx, callbacks, runs)
        .await
        .map_err(assignment_write_error)?;
    Ok(Completion::Commit(effects))
}

#[test]
fn literal_uses_bulk_copy_order() {
    if std::env::var("PYTHONHASHSEED").is_ok_and(|seed| seed != "1") {
        return;
    }
    assert_eq!(
        cancellable(),
        "'claimed', 'waiting_runtime', 'pending_approval', 'queued', 'cancel_requested', 'waiting_device', 'running'"
    );
}

// The project key is stored as text. Numeric comparison loses precision for Snowflake IDs.
fn project_scope(project: i64) -> String {
    format!("loop_items.cloud_project_id = '{project}'")
}

#[test]
fn archive_compares_project_ids_as_text_above_the_exact_double_range() {
    assert_eq!(
        project_scope(9007199254740993),
        "loop_items.cloud_project_id = '9007199254740993'"
    );
}

async fn collect_bindings(
    tx: &mut MysqlTransactionService,
    effects: &mut Effects,
    project: i64,
    actor: i32,
    ids: &str,
) -> Result<(), FastApiError> {
    let scope = project_scope(project);
    let bindings:Vec<MysqlRow>=tx.fetch_all(format!("SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE {scope} AND loop_items.loop_item_id IN ({ids}) AND loop_items.task_user_id = {actor} AND {LINKED} AND {LIVE} AND loop_items.resource_type IN ('execution')"),()).await.map_err(assignment_write_error)?;
    for row in bindings {
        let device = row
            .get::<String>("loop_items_device_id")
            .map_err(assignment_write_error)?
            .unwrap_or_default();
        let task = row
            .get::<String>("loop_items_task_id")
            .map_err(assignment_write_error)?
            .unwrap_or_default();
        let owner = i64::from(actor);
        let Some(resolved) =
            crate::device_identity::resolve_owned_device_alias_on(&mut &mut *tx, owner, &device)
                .await
                .map_err(assignment_write_error)?
        else {
            continue;
        };
        let route = crate::device_identity::runtime_device_id(&resolved);
        if !route.is_empty() && !task.is_empty() {
            effects.bindings.push(Binding {
                owner,
                route,
                device,
                task,
            });
        }
    }
    Ok(())
}

pub(super) async fn cancel_reassigned(
    tx: &mut MysqlTransactionService,
    callbacks: &dyn ExecutionCancellations,
    id: &str,
) -> MysqlResult<Effects> {
    cancel_active(
        tx,
        callbacks,
        id,
        wegent_project_coordination::project_execution::stop_reason::REASSIGNED,
    )
    .await
}

pub(super) async fn cancel_active(
    tx: &mut MysqlTransactionService,
    callbacks: &dyn ExecutionCancellations,
    id: &str,
    note: &str,
) -> MysqlResult<Effects> {
    let rows:Vec<ExecutionRow>=tx.fetch_all(format!("SELECT {} FROM loop_item_executions WHERE loop_item_executions.loop_item_id = ? AND loop_item_executions.status IN ('pending_approval','queued','waiting_runtime','waiting_device','claimed','running','cancel_requested') FOR UPDATE",execution_columns()),(id,)).await?;
    let mut effects = Effects::default();
    effects
        .cancel_with_note(
            tx,
            callbacks,
            rows.into_iter().map(Execution::from).collect(),
            note,
        )
        .await?;
    Ok(effects)
}
