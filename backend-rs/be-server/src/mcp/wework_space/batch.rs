// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Bounded board edits. Each successful mutation and its snapshot share one
//! commit. A failed edit rolls back before recording the failure separately.
mod creation;
mod receipt;
use super::*;
use crate::user_reader::UserByIdReader;
use crate::{
    http_compat::FastApiError,
    issue_assignment::board::{Board, BoardAssignment, Publication},
};
use brz_mysql::MysqlTransactionService as Tx;
use creation::{CreateEntry, Deferred};
use std::collections::HashSet;
use std::sync::Arc;
use wegent_backend_persistence::transaction_outcome::{Completion, run};

pub(super) const READ: &str = "get_board_operation";

pub(super) async fn read(
    scan: &QueueScan,
    user_reader: &Arc<dyn UserByIdReader>,
    actor: &UserRow,
    context: &Context,
    raw: &Value,
) -> ToolResult<Value> {
    let caller = Caller {
        scan,
        user_reader,
        actor,
        context,
    };
    receipt::read(&caller, raw).await
}

pub(super) const CREATE_NAME: &str = "batch_create_board_items";
pub(super) const NAME: &str = "batch_update_board_items";

pub(super) const ASSIGN_NAME: &str = "batch_assign_board_items";

pub(super) const COMMENT_NAME: &str = "batch_add_board_item_comments";
mod comments;
pub(super) fn scope(labels: &Value) -> Value {
    let label = |key: &str| {
        if crate::json_compat::python_truthy(&labels[key]) {
            crate::json_compat::python_str(&labels[key])
        } else {
            String::new()
        }
    };
    json!({"source":label("source"),"space_id":label("weworkSpaceProjectId"),"item_id":label("weworkSpaceTaskId"),"project_automation_run_id":label("projectAutomationRunId"),"dispatch_id":label("dispatchId"),"dispatch_task_id":label("taskId"),"dispatch_role":label("dispatchRole"),"manager_agent_id":label("managerAgentId")})
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Arguments {
    operation_key: String,
    items: Vec<Entry>,
    #[serde(default)]
    preview: bool,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Entry {
    Comment(comments::Comment),
    Create(CreateEntry),
    Edit(Edit),
}
#[derive(Deserialize)]
struct Edit {
    request_id: String,
    target: Target,
    expected_version: i64,
    #[serde(flatten)]
    change: Change,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Change {
    Assign(BoardAssignment),
    Update(Update),
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    patch: serde_json::Map<String, Value>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    space: BoardSpace,
    item_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BoardSpace {
    project_store: String,
    space_id: String,
    device_id: Option<String>,
}

impl Arguments {
    fn parse(name: &str, raw: &Value) -> Result<Self, &'static str> {
        let invalid = if name == COMMENT_NAME {
            "Invalid board comment arguments"
        } else if name == CREATE_NAME {
            "Invalid board creation arguments"
        } else if name == ASSIGN_NAME {
            "Invalid board assignment arguments"
        } else {
            "Invalid board update arguments"
        };
        let values: Self = serde_json::from_value(raw.clone()).map_err(|_| invalid)?;
        if !(1..=200).contains(&values.operation_key.chars().count())
            || !(1..=50).contains(&values.items.len())
        {
            return Err("Invalid batch size or operation key");
        }
        let mut seen = HashSet::new();
        for entry in &values.items {
            let (request_id, space) = match entry {
                Entry::Comment(c) if name == COMMENT_NAME && c.valid() => {
                    (&c.request_id, &c.target.space)
                }
                Entry::Create(create) if name == CREATE_NAME && create.valid() => {
                    wegent_protocol::issue_creation::creation_assignee(&create.item)?;
                    (&create.request_id, &create.space)
                }
                Entry::Edit(edit)
                    if !edit.target.item_id.is_empty()
                        && edit.expected_version >= 1
                        && match (&edit.change, name) {
                            (Change::Update(update), NAME) => !update.patch.contains_key("version"),
                            (Change::Assign(assignment), ASSIGN_NAME) => assignment.valid(),
                            _ => false,
                        } =>
                {
                    (&edit.request_id, &edit.target.space)
                }
                _ => return Err(invalid),
            };
            if request_id.is_empty()
                || space.space_id.is_empty()
                || !(matches!(space.project_store.as_str(),"backend" if space.device_id.is_none())
                    || matches!(space.project_store.as_str(),"local" if space.device_id.as_ref().is_some_and(|v|!v.is_empty())))
            {
                return Err(invalid);
            }
            if !seen.insert(request_id) {
                return Err("request_id must be unique within a batch");
            }
        }
        Ok(values)
    }
}

struct Caller<'a> {
    scan: &'a QueueScan,
    user_reader: &'a Arc<dyn UserByIdReader>,
    actor: &'a UserRow,
    context: &'a Context,
}

impl Caller<'_> {
    fn board(&self, target: &Target) -> Result<Board<'_>, FastApiError> {
        if self.context.executor
            && self
                .context
                .board_scope
                .as_ref()
                .and_then(|s| s["item_id"].as_str())
                != Some(&target.item_id)
        {
            return Err(FastApiError::not_found("Target is unavailable"));
        }
        self.project(&target.space)
    }
    fn board_space(&self, space: &BoardSpace) -> Result<Board<'_>, FastApiError> {
        if self.context.executor {
            return Err(FastApiError::forbidden(
                "Executor cannot call management or discovery tools",
            ));
        }
        self.project(space)
    }
    fn project(&self, space: &BoardSpace) -> Result<Board<'_>, FastApiError> {
        if space.project_store != "backend" {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "This MCP server cannot access local devices",
            ));
        }
        let project = self
            .context
            .project_id(&space.space_id)
            .map_err(FastApiError::not_found)?;
        Ok(Board {
            lookup: self.scan.queue.resource_lookup(),
            actor: self.actor,
            project,
        })
    }

    async fn apply(
        &self,
        tx: &mut Tx,
        entry: &Entry,
        key: Option<&str>,
        raw: &Value,
        schema: Option<&Arc<crate::issue_write_schema::LoopNodeSchema>>,
    ) -> Result<(Value, Option<Deferred>), FastApiError> {
        if !self.context.executor
            && let Some(project) = self.context.project.as_deref()
        {
            let parent = match entry {
                Entry::Create(_) => &raw["item"]["parent_id"],
                Entry::Edit(_) => &raw["patch"]["parent_id"],
                Entry::Comment(_) => &Value::Null,
            };
            crate::issue_assignment::hierarchy::require_scope(
                &mut &mut *tx,
                project,
                parent.as_str(),
            )
            .await?;
        }
        let entry = match entry {
            Entry::Comment(c) => return Box::pin(c.apply(self, tx, raw, key)).await,
            Entry::Edit(_) if self.context.executor => {
                return Err(FastApiError::forbidden(
                    "Executor cannot call management or discovery tools",
                ));
            }
            Entry::Create(create) => return Box::pin(create.apply(self, tx, raw, schema)).await,
            Entry::Edit(edit) => edit,
        };
        let preview = schema.is_none();
        let board = self.board(&entry.target)?;
        let id = &entry.target.item_id;
        let (result, publication) = match &entry.change {
            Change::Update(_) => (
                board
                    .update(
                        tx,
                        self.user_reader,
                        id,
                        entry.expected_version,
                        &raw["patch"],
                        schema.map(AsRef::as_ref),
                    )
                    .await?,
                None,
            ),
            Change::Assign(assignment) => {
                Box::pin(board.assign(
                    tx,
                    self.user_reader,
                    &self.scan.queue.erp,
                    id,
                    entry.expected_version,
                    assignment,
                    schema,
                ))
                .await?
            }
        };
        let outcome = if preview {
            json!({"request_id":entry.request_id,"state":"validated","committed":false,"observed_version":result.version,"business_validation":"revalidated_at_commit","requested_change":raw})
        } else {
            json!({"request_id":entry.request_id,"target":raw["target"],"state":"succeeded","committed":true,"item_version":result.version,"result":result})
        };
        Ok((outcome, publication.map(Box::new).map(Deferred::Assignment)))
    }
}

fn failure(entry: &Value, error: &FastApiError) -> Value {
    let (code, message) = match error.status() {
        StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => ("not_found", "Target is unavailable"),
        StatusCode::CONFLICT => (
            "version_conflict",
            "Target changed; read it again before submitting",
        ),
        StatusCode::UNPROCESSABLE_ENTITY => (
            "unsupported_operation",
            error.detail_message().unwrap_or("Invalid operation"),
        ),
        _ => ("invalid_operation", "Operation failed"),
    };
    json!({"request_id":entry["request_id"],"target":entry["target"],"state":"failed","committed":false,"error":{"code":code,"message":message,"retryable":false}})
}

pub(super) async fn execute(
    scan: &QueueScan,
    user_reader: &Arc<dyn UserByIdReader>,
    actor: &UserRow,
    context: &Context,
    name: &str,
    raw: Value,
) -> ToolResult<Value> {
    let args = match Arguments::parse(name, &raw) {
        Ok(args) => args,
        Err(reason) => return Ok(member_error("invalid_request", reason)),
    };
    let caller = Caller {
        scan,
        user_reader,
        actor,
        context,
    };
    if args.preview {
        return run(
            &scan.queue.mysql,
            async |tx| {
                let mut results = Vec::new();
                for (i, entry) in args.items.iter().enumerate() {
                    let original = &raw["items"][i];
                    results.push(
                        caller
                            .apply(tx, entry, None, original, None)
                            .await
                            .map(|(outcome, _)| outcome)
                            .unwrap_or_else(|e| failure(original, &e)),
                    );
                }
                Ok(Completion::Rollback(
                    json!({"preview":true,"results":results}),
                ))
            },
            || "Board data unavailable",
        )
        .await;
    }
    if name == COMMENT_NAME
        && context
            .automation_source
            .as_ref()
            .is_some_and(|source| !crate::project_activity_comments::valid_board_source(source))
    {
        return Ok(member_error(
            "invalid_request",
            "Invalid automation publication source",
        ));
    }
    let operation = receipt::Operation::new(&caller, &args.operation_key, name, &raw);
    let schema = match operation.claim(&raw).await? {
        receipt::Claim::Existing(row) => return operation.view(Some(row)).await,
        receipt::Claim::Conflict => {
            return Ok(member_error(
                "idempotency_conflict",
                "Operation key has different content",
            ));
        }
        receipt::Claim::New(schema) => schema,
    };
    let started = tokio::time::Instant::now();
    let mut blocked = HashSet::new();
    for (index, entry) in args.items.iter().enumerate() {
        if started.elapsed().as_secs() >= 35 {
            break;
        }
        let original = &raw["items"][index];
        let target = creation::blocking_key(original);
        if blocked.contains(&target) {
            continue;
        }
        let saved = run(
            &scan.queue.mysql,
            async |tx| {
                if index == 0 {
                    operation.load(tx, false).await?;
                }
                let row = operation.load(tx, true).await?;
                let (outcome, mut publication) = caller
                    .apply(tx, entry, Some(&operation.key), original, Some(&schema))
                    .await?;
                operation.save(tx, row, index, outcome).await?;
                if let Some(Deferred::Created(created)) = &mut publication {
                    created.flush_event(tx, &schema).await?;
                }
                Ok(Completion::Commit(publication))
            },
            FastApiError::internal,
        )
        .await;
        match saved {
            Ok(Some(Deferred::Assignment(publication))) => publication.publish(&scan.queue).await,
            Ok(Some(Deferred::Created(created))) => created.publish(&scan.queue).await,
            Ok(Some(Deferred::Comment(saved))) => {
                saved
                    .publish(
                        &scan.queue.mysql,
                        scan.queue.redis.as_ref(),
                        scan.queue.socketio_redis.as_ref(),
                    )
                    .await
            }
            Ok(None) => {}
            Err(error) => {
                let failed = run(
                    &scan.queue.mysql,
                    async |tx| {
                        let row = operation.load(tx, true).await?;
                        if row.metadata["results"][index]["state"] == "succeeded" {
                            return Ok(Completion::Rollback(false));
                        }
                        operation
                            .save(tx, row, index, failure(original, &error))
                            .await?;
                        Ok(Completion::Commit(true))
                    },
                    FastApiError::internal,
                )
                .await
                .map_err(unavailable)?;
                if failed {
                    blocked.insert(target);
                }
            }
        }
    }
    operation.finish().await?;
    operation.view(None).await
}

#[test]
fn batch_future_fits_worker_stack_budget() {
    fn bytes6<A, B, C, D, E, F, Fut: Future>(_: impl FnOnce(A, B, C, D, E, F) -> Fut) -> usize {
        size_of::<Fut>()
    }

    let size = bytes6(execute);
    assert!(size <= 16 * 1024, "batch execution retains {size} bytes");
}

#[cfg(test)]
mod tests;
