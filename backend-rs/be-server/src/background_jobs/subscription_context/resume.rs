//! Continue a subscription on a verified task, keeping the history, executor
//! handoff and new message pair on the same writer transaction.
use super::*;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::responses::create::continuation;
use crate::task_store::TaskStore;
use anyhow::ensure;
use brz_mysql::MysqlRow;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_task_store::{
    message_pair::{next_message_ids, subtask_rows},
    task_store::{self, AssistantExecutor, CreateSubtasksRequest, MessageEditTables},
    task_store_edit::TaskLookup,
    task_store_statements::{
        active_task_owned_labeled_statement, max_subtask_message_id_statement, subtask_projection,
    },
    task_store_subscription_reads::{session_start_message_id, set_session_start_message_id},
};

struct Turn {
    tables: MessageEditTables,
    lookup: Option<TaskLookup>,
    task: i64,
    owner: i64,
}

impl Turn {
    // Legacy ids may have been copied from the index into an owner's shard.
    // Revalidate the selected model at each store boundary before using it.
    async fn check(&self, tx: &mut MysqlTransactionService, filter: bool) -> Result<()> {
        if let Some(lookup) = self.lookup {
            ensure!(
                lookup(self.task, self.owner, filter)
                    .matches(tx, &self.tables.tasks)
                    .await?,
                "subscription task storage changed"
            );
        } else if filter
            && matches!(
                self.tables.ownership,
                task_store::MessageEditOwnership::OwnershipProbe
            )
        {
            let sql = task_store::owner_matches_task_id_labeled_statement(&self.tables.tasks)
                .replacen('?', &self.task.to_string(), 1)
                .replacen('?', &self.owner.to_string(), 1);
            let owner: Option<MysqlRow> = tx.fetch_optional(sql, ()).await?;
            ensure!(owner.is_some(), "subscription task no longer owned");
        }
        Ok(())
    }

    async fn read_task(&self, tx: &mut MysqlTransactionService) -> Result<MysqlRow> {
        let table = &self.tables.tasks;
        let task = self.task;
        let sql = active_task_owned_labeled_statement(table)
            .replacen('?', &task.to_string(), 1)
            .replacen('?', &self.owner.to_string(), 1);
        if let Some(row) = tx.fetch_optional(sql, ()).await? {
            return Ok(row);
        }
        // Hidden subscription tasks are accessible only to their owner.
        let active = |t: &str| {
            task_store::active_task_projection_statement(t).replace('?', &task.to_string())
        };
        if self.lookup.is_some()
            || matches!(
                self.tables.ownership,
                task_store::MessageEditOwnership::OwnershipProbe
            )
        {
            let index_table = if self.lookup.is_some() {
                "tasks"
            } else {
                table
            };
            let index: MysqlRow = tx.fetch_one(active(index_table), ()).await?;
            ensure!(
                task_column::<i64>(&index, "user_id") == Some(self.owner),
                "subscription index owner changed"
            );
            self.check(tx, false).await?;
        }
        let row = tx.fetch_one(active(table), ()).await?;
        ensure!(
            task_column::<i64>(&row, "user_id") == Some(self.owner),
            "subscription task owner changed"
        );
        Ok(row)
    }

    async fn ancestors(
        task_store: &Arc<dyn TaskStore>,
        tx: &mut MysqlTransactionService,
        task: i64,
        doc: &Value,
    ) -> Result<Vec<(Turn, i64)>> {
        use wegent_chat_history::chat_repository::TaskForkSpec;
        let mut seen = std::collections::HashSet::from([task]);
        let mut parents = Vec::new();
        let mut link = TaskForkSpec::from_task_json(doc);
        while let Some(fork) = link {
            ensure!(
                seen.len() < wegent_task_store::MAX_FORK_DEPTH as usize,
                "subscription fork chain too deep"
            );
            let task = fork.source_task_id;
            ensure!(seen.insert(task), "cycle in subscription fork history");
            let tables = task_store.message_edit_tables(task).await?;
            // Only follow persisted fork links. Resolve each parent's own owner and storage.
            let row: MysqlRow = tx
                .fetch_one(
                    task_store::active_task_projection_statement(&tables.tasks)
                        .replace('?', &task.to_string()),
                    (),
                )
                .await?;
            let owner = task_column::<i64>(&row, "user_id").context("missing fork owner")?;
            link = TaskForkSpec::from_task_json(&task_document(&row, owner)?);
            parents.push((
                Turn {
                    tables,
                    lookup: task_store.task_lookup(task),
                    task,
                    owner,
                },
                fork.after_message_id,
            ));
        }
        Ok(parents)
    }

    async fn history(
        &self,
        tx: &mut MysqlTransactionService,
        ancestors: &[(Turn, i64)],
        through: Option<i64>,
        limit: i64,
        memory: bool,
    ) -> Result<Vec<MysqlRow>> {
        if limit <= 0 {
            return Ok(Vec::new());
        }
        let mut candidates = Vec::new();
        for (turn, cutoff) in
            std::iter::once((self, through)).chain(ancestors.iter().map(|(t, c)| (t, Some(*c))))
        {
            turn.check(tx, true).await?;
            let t = &turn.tables.subtasks;
            let mut filter = cutoff
                .map(|c| format!(" AND {t}.message_id <= {c}"))
                .unwrap_or_default();
            if memory {
                filter.push_str(&format!(
                    " AND {t}.status IN ('COMPLETED') AND {t}.`role` IN ('USER', 'ASSISTANT')"
                ));
            }
            let statement = format!(
                "SELECT id, message_id, created_at FROM {t} WHERE task_id = {}{filter} ORDER BY message_id DESC, created_at DESC, id DESC LIMIT {limit}",
                turn.task
            );
            let rows: Vec<(i64, Option<i64>, Option<chrono::NaiveDateTime>)> =
                tx.fetch_all(statement, ()).await?;
            candidates.extend(
                rows.into_iter()
                    .map(|(id, message, created)| ((message, created, id), turn.task, t.as_str())),
            );
        }
        // Bound payload reads across the whole chain, including forks with overlapping ids.
        candidates.sort_by_key(|item| std::cmp::Reverse(item.0));
        candidates.truncate(limit as usize);
        if !memory {
            candidates.reverse();
        }
        let mut selected = std::collections::BTreeMap::new();
        for ((_, _, id), task, t) in &candidates {
            selected
                .entry((*task, *t))
                .or_insert_with(Vec::new)
                .push(id.to_string());
        }
        let mut by_id = std::collections::HashMap::new();
        for ((task, t), ids) in selected {
            let list = ids.join(",");
            let rows: Vec<MysqlRow> = tx
                .fetch_all(
                    format!(
                        "SELECT {} FROM {t} WHERE task_id={task} AND id IN ({list})",
                        subtask_projection(t)
                    ),
                    (),
                )
                .await?;
            for row in rows {
                ensure!(row.get_at::<i64>(2)? == task, "history task changed");
                by_id.insert((task, row.get_at::<i64>(0)?), row);
            }
        }
        Ok(candidates
            .into_iter()
            .filter_map(|((_, _, id), task, _)| by_id.remove(&(task, id)))
            .collect())
    }

    async fn executor(
        &self,
        tx: &mut MysqlTransactionService,
        before: &Value,
        document: &mut Value,
        switched: bool,
    ) -> Result<AssistantExecutor> {
        self.check(tx, false).await?;
        let locked: MysqlRow = tx
            .fetch_one(
                task_store::task_for_update_first_statement(&self.tables.tasks)
                    .replace('?', &self.task.to_string()),
                (),
            )
            .await?;
        ensure!(
            task_column::<i64>(&locked, "user_id") == Some(self.owner)
                && matches!(task_column::<i64>(&locked, "is_active"), Some(1 | 2)),
            "subscription task no longer active"
        );
        ensure!(
            &task_document(&locked, self.owner)? == before,
            "subscription task was concurrently updated"
        );
        let consumed = task_store::consume_executor_reference(document);
        if let Some(stripped) = consumed.stripped_json {
            *document = stripped;
        }
        if switched {
            return Ok(AssistantExecutor::default());
        }
        if !consumed.executor.name.is_empty() {
            return Ok(consumed.executor);
        }
        self.check(tx, false).await?;
        let table = &self.tables.subtasks;
        let previous: Option<MysqlRow> = if let Some(first) = session_start_message_id(document) {
            tx.fetch_optional(
                task_store::latest_assistant_executor_since_statement(table),
                (self.task, first),
            )
            .await?
        } else {
            tx.fetch_optional(
                task_store::latest_assistant_executor_statement(&self.tables.subtasks)
                    .replace('?', &self.task.to_string()),
                (),
            )
            .await?
        };
        let Some(row) = previous else {
            return Ok(AssistantExecutor::default());
        };
        Ok(AssistantExecutor {
            namespace: row.get_at::<Option<String>>(0)?.unwrap_or_default(),
            name: row.get_at::<Option<String>>(1)?.unwrap_or_default(),
            deleted_at: i64::from(row.get_at::<Option<bool>>(2)?.unwrap_or(false)),
        })
    }

    async fn reserve(
        &self,
        task_store: &Arc<dyn TaskStore>,
        tx: &mut MysqlTransactionService,
    ) -> Result<Option<(i64, i64)>> {
        if let Some(lookup) = self.lookup {
            if self.tables.tasks == "tasks" {
                return Ok(None);
            }
            let plan = lookup(self.task, self.owner, false);
            let index = plan.checks.first().context("missing legacy owner lookup")?;
            let (owner,): (i64,) = tx.fetch_one(&index.sql, ()).await?;
            ensure!(
                owner == self.owner,
                "legacy owner changed during allocation"
            );
            return Ok(Some(
                task_store
                    .reserve_owner_turn_ids(owner)
                    .await?
                    .context("missing shard allocator")?,
            ));
        }
        Ok(task_store.reserve_new_turn_ids(self.task, true).await?)
    }
}

pub(super) async fn refresh_task(
    tx: &mut MysqlTransactionService,
    tables: &MessageEditTables,
    id: i64,
) -> Result<Option<MysqlRow>> {
    Ok(tx
        .fetch_optional(
            task_store::task_by_id_refresh_statement(&tables.tasks).replace('?', &id.to_string()),
            (),
        )
        .await?)
}

pub(super) async fn refresh_subtask(
    tx: &mut MysqlTransactionService,
    tables: &MessageEditTables,
    id: i64,
) -> Result<Option<MysqlRow>> {
    let t = &tables.subtasks;
    let columns = subtask_projection(t)
        .split(", ")
        .map(|item| item.split(" AS ").next().unwrap_or(item))
        .collect::<Vec<_>>()
        .join(", ");
    Ok(tx
        .fetch_optional(format!("SELECT {columns} FROM {t} WHERE {t}.id = {id}"), ())
        .await?)
}

pub(super) async fn create(
    lookup: ResourceLookup<'_>,
    task_store: &Arc<dyn TaskStore>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    kind_cache_redis: Option<&RedisService>,
    data: &mut ContextData,
) -> Result<(
    session::ChatSessionSetup,
    resolution::TeamBots,
    resolution::KindRow,
)> {
    let task = data.bound_task;
    let owner = data.subscription.user_id;
    let turn = Turn {
        tables: task_store.message_edit_tables(task).await?,
        lookup: task_store.task_lookup(task),
        task,
        owner,
    };
    let (setup, bots, bot, cold_dialogue) = transaction_outcome::run(
        lookup.mysql,
        async |tx| {
            let row = turn.read_task(tx).await?;
            let hidden = task_column::<i64>(&row, "is_active") == Some(2);
            let raw_project_id = task_column::<i64>(&row, "project_id").filter(|id| *id > 0);
            let before = task_document(&row, owner)?;
            ensure!(
                !matches!(
                    before["status"]["status"].as_str(),
                    Some("PENDING" | "RUNNING" | "CANCELLING")
                ),
                "subscription task has another active turn"
            );
            let mut doc = before.clone();
            let (bots, bot) = super::super::execution::bots(
                lookup.mysql,
                lookup.entity_resolvers,
                erp,
                kind_cache_redis,
                data,
            )
            .await?;
            let pending = chrono::Local::now();
            continuation::mark_pending(&mut doc, &model::iso(pending.naive_local()));
            let mut updated = chrono::Local::now();
            if let (Some(model), force_override) = task_model(&data.spec) {
                materialize_task_defaults(&mut doc);
                continuation::apply_request_labels(&mut doc, Some(model), force_override, None);
                updated = chrono::Local::now();
            }
            let ancestors = Turn::ancestors(task_store, tx, task, &before).await?;
            let existing_subtasks = turn
                .history(tx, &ancestors, None, data.history_limit(), false)
                .await?;
            let memory_history = turn
                .history(
                    tx,
                    &ancestors,
                    None,
                    model::setting("MEMORY_CONTEXT_MESSAGES", 3).saturating_sub(1) as i64,
                    true,
                )
                .await?;
            turn.check(tx, true).await?;
            let t = &turn.tables.subtasks;
            let (maximum,): (Option<i64>,) = tx
                .fetch_one(
                    max_subtask_message_id_statement(t).replace('?', &task.to_string()),
                    (),
                )
                .await?;
            let ids = next_message_ids(maximum.max(ancestors.first().map(|(_, cutoff)| *cutoff)));
            let starts_session =
                apply_execution_target(&mut doc, data.device.as_deref(), ids.next_message_id);
            if session_start_message_id(&doc).is_some() {
                doc["metadata"]["labels"]["backgroundExecutionId"] =
                    json!(data.execution.id.to_string());
            }
            // Resolve the storage used by each member of the pair before taking
            // the executor lock. Both must still refer to the same physical task.
            turn.check(tx, false).await?;
            turn.check(tx, false).await?;
            let executor = turn.executor(tx, &before, &mut doc, starts_session).await?;
            let reserved = turn.reserve(task_store, tx).await?;
            let at = |time: chrono::DateTime<chrono::Local>| {
                time.format("%Y-%m-%d %H:%M:%S%.6f").to_string()
            };
            let user_done = at(chrono::Local::now());
            let assistant_done = at(chrono::Local::now());
            let bot_ids = python_dumps(&json!(&bots.bot_ids));
            let (mut user_subtask, mut assistant_subtask) = subtask_rows(
                owner,
                task,
                data.team.id,
                &bot_ids,
                &data.execution.prompt,
                &user_done,
                ids,
            );
            assistant_subtask.completed_at = &assistant_done;
            if let Some((user, assistant)) = reserved {
                user_subtask.id = user;
                assistant_subtask.id = assistant;
            }
            let tasks = &turn.tables.tasks;
            let update = render_source_text(
                &format!("UPDATE {tasks} SET json=?, updated_at=? WHERE {tasks}.id = ?"),
                &[
                    StatementArg::Str(python_dumps(&doc)),
                    StatementArg::DateTime(updated.naive_local()),
                    StatementArg::Int(task),
                ],
            )?;
            tx.execute(update, ()).await?;
            let inserted = task_store::create_subtask_pair_with_resolved_executor(
                tx,
                t,
                reserved.is_some(),
                &CreateSubtasksRequest {
                    user_subtask,
                    assistant_subtask,
                },
                &executor,
            )
            .await?;
            let mut setup = session::ChatSessionSetup {
                task_id: task,
                workspace_id: 0,
                user_subtask_id: inserted.user_subtask_id,
                assistant_subtask_id: inserted.assistant_subtask_id,
                assistant_message_id: ids.next_message_id + 1,
                user_message_id: ids.next_message_id,
                assistant_executor_name: inserted.executor.name,
                assistant_executor_namespace: inserted.executor.namespace,
                assistant_executor_deleted: false,
                assistant_created_at: inserted.assistant_created_at,
                existing_subtasks,
                memory_history: Some(memory_history),
                workspace_project_id: session::resumed_project_id(raw_project_id, &doc),
                raw_project_id,
                task_json: doc,
            };
            let cold_dialogue =
                finish_creation(tx, lookup.redis, data, &mut setup, &turn.tables, hidden).await?;
            Ok(Completion::Commit((setup, bots, bot, cold_dialogue)))
        },
        || anyhow::anyhow!("subscription continuation failed"),
    )
    .await?;
    data.cold_dialogue = cold_dialogue;
    Ok((setup, bots, bot))
}

pub(in crate::background_jobs) async fn reload_history(
    mysql: &MysqlService,
    task_store: &Arc<dyn TaskStore>,
    data: &ContextData,
    setup: &session::ChatSessionSetup,
) -> Result<Vec<MysqlRow>> {
    let task = setup.task_id;
    let turn = Turn {
        tables: task_store.message_edit_tables(task).await?,
        lookup: task_store.task_lookup(task),
        task,
        owner: data.subscription.user_id,
    };
    transaction_outcome::run(
        mysql,
        async |tx| {
            let row = turn.read_task(tx).await?;
            let doc = task_document(&row, turn.owner)?;
            let ancestors = Turn::ancestors(task_store, tx, task, &doc).await?;
            let history = turn
                .history(
                    tx,
                    &ancestors,
                    Some(setup.user_message_id - 1),
                    data.history_limit(),
                    false,
                )
                .await?;
            Ok(Completion::Rollback(history))
        },
        || anyhow::anyhow!("failed to reload subscription history for dispatch"),
    )
    .await
}

pub(in crate::background_jobs) fn target_changed(task: &Value, configured: Option<&str>) -> bool {
    let current = task["spec"]["device_id"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    current != configured
}

fn apply_execution_target(task: &mut Value, configured: Option<&str>, message_id: i64) -> bool {
    if !target_changed(task, configured) {
        // Editing an earlier message can truncate the session's first turn.
        // Start a fresh native session at the newly allocated turn.
        if session_start_message_id(task).is_some_and(|start| start >= message_id) {
            set_session_start_message_id(task, message_id);
            return true;
        }
        return false;
    }

    task["spec"]["device_id"] = json!(configured);
    if configured.is_some() {
        task["metadata"]["labels"]["taskType"] = json!("task");
    } else if task["metadata"]["labels"]["taskType"] == "task"
        && let Some(labels) = task["metadata"]["labels"].as_object_mut()
    {
        labels.remove("taskType");
    }
    set_session_start_message_id(task, message_id);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_device_preserves_history_and_moves_the_native_session_boundary() {
        let mut task = json!({
            "metadata": {"labels": {"taskType": "task"}},
            "spec": {"device_id": "a", "fork": {
                "sourceTaskId": 11, "afterMessageId": 4,
                "runtime": {"sessions": [{"sessionId": "old"}]}
            }}
        });
        assert!(apply_execution_target(&mut task, Some("b"), 17));
        assert_eq!(task["spec"]["device_id"], "b");
        assert_eq!(task["spec"]["fork"]["sourceTaskId"], 11);
        assert_eq!(task["spec"]["fork"]["afterMessageId"], 4);
        assert_eq!(
            task["spec"]["fork"]["runtime"]["sessions"][0]["sessionId"],
            "old"
        );
        assert_eq!(session_start_message_id(&task), Some(17));
        assert!(!apply_execution_target(&mut task, Some("b"), 19));
        assert_eq!(session_start_message_id(&task), Some(17));
        assert!(apply_execution_target(&mut task, None, 19));
        assert!(task["spec"]["device_id"].is_null());
        assert_eq!(session_start_message_id(&task), Some(19));
        assert!(apply_execution_target(&mut task, Some("a"), 21));
        assert_eq!(task["spec"]["device_id"], "a");
        assert_eq!(session_start_message_id(&task), Some(21));
        assert!(apply_execution_target(&mut task, Some("a"), 9));
        assert_eq!(session_start_message_id(&task), Some(9));
        assert!(!apply_execution_target(&mut task, Some("a"), 11));
    }
}
