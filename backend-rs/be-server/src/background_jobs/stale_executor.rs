//! Explicit inactivity cleanup of one task's executors, with archive safeguards.
use crate::executor_manager::ExecutorManager;
use crate::task_store::TaskStore;
use anyhow::{Context, Result, bail};
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlCol, Json, MysqlRow};
use chrono::{Local, NaiveDateTime};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use wegent_task_store::task_store_delete::{INPROCESS_CHAT_EXECUTORS, INPROCESS_CHAT_NAMESPACE};

fn task<T: FromMysqlCol>(row: &MysqlRow, name: &str) -> Result<T> {
    Ok(row.get_at(crate::task_store::task_column_index(name).context("Unknown task field")?)?)
}

pub struct ExecutorCleanup {
    pub mysql: MysqlService,
    pub task_store: Arc<dyn TaskStore>,
    pub attachment_http: brz_http::Client,
    pub executor_manager: ExecutorManager,
}

struct Executor {
    namespace: String,
    name: String,
    ids: Vec<i64>,
    updated: NaiveDateTime,
}

#[derive(Default)]
struct ExecutorRefs {
    groups: BTreeMap<(String, String), Executor>,
    latest: Option<NaiveDateTime>,
}

impl ExecutorRefs {
    fn record(&mut self, namespace: String, name: String, id: i64, at: NaiveDateTime) {
        // In-process Chat counts as activity but has no executor Pod to archive or delete.
        self.latest = self.latest.max(Some(at));
        if namespace == INPROCESS_CHAT_NAMESPACE
            && INPROCESS_CHAT_EXECUTORS.contains(&name.as_str())
        {
            return;
        }
        let group = self
            .groups
            .entry((namespace.clone(), name.clone()))
            .or_insert(Executor {
                namespace,
                name,
                ids: Vec::new(),
                updated: at,
            });
        group.updated = group.updated.max(at);
        group.ids.push(id);
    }

    fn skip_reason(&self) -> Option<&'static str> {
        // Missing references allow callers to attempt orphan Pod deletion.
        if !self.groups.is_empty() {
            None
        } else if self.latest.is_some() {
            Some("inprocess_chat")
        } else {
            Some("executor_not_found")
        }
    }
}

/// None means the task is absent or is not a Task resource. Inactivity is the
/// sole eligibility gate; a stale RUNNING status does not pin resources.
pub async fn cleanup_stale_task_executor(
    state: &ExecutorCleanup,
    task_id: i64,
    inactive: i64,
    mut max_inactive: i64,
) -> Result<Option<Value>> {
    if inactive <= 0 || max_inactive <= 0 {
        bail!("Executor inactivity windows must be positive");
    }
    if max_inactive < inactive.saturating_mul(3) {
        max_inactive = 168.max(inactive.saturating_mul(3));
    }
    let Some(row) = state.task_store.get_task(task_id).await? else {
        return Ok(None);
    };
    if task::<String>(&row, "kind")? != "Task" {
        return Ok(None);
    }
    let owner: i64 = task(&row, "user_id")?;
    let payload: Json<Value> = task(&row, "json")?;
    let updated: NaiveDateTime = task(&row, "updated_at")?;
    let response = |reason: &str| json!({"task_id":task_id,"deleted":reason=="executor_deleted","skipped":reason!="executor_deleted","reason":reason,"inactive_hours":inactive,"max_inactive_hours":max_inactive,"dry_run":false});
    let mut refs = ExecutorRefs::default();
    let mut after_id = 0;
    loop {
        let rows = state
            .task_store
            .list_executor_reference_page_on(&mut &state.mysql, task_id, after_id)
            .await?;
        if rows.is_empty() {
            break;
        }
        after_id = rows.last().unwrap().get_required("id")?;
        for subtask in rows {
            if subtask.get::<bool>("executor_deleted_at")?.unwrap_or(false) {
                continue;
            }
            let name = subtask.get::<String>("executor_name")?.unwrap_or_default();
            if name.is_empty() {
                continue;
            }
            if name.starts_with("device-") {
                return Ok(Some(response("device_executor")));
            }
            let namespace = subtask
                .get::<String>("executor_namespace")?
                .unwrap_or_default();
            let at = subtask.get_required::<NaiveDateTime>("updated_at")?;
            refs.record(namespace, name, subtask.get_required("id")?, at);
        }
    }
    if let Some(reason) = refs.skip_reason() {
        return Ok(Some(response(reason)));
    }
    if payload.0["metadata"]["labels"]["preserveExecutor"] == "true" {
        return Ok(Some(response("preserve_executor")));
    }
    if !valid_payload(&payload.0) {
        return Ok(Some(response("invalid_task_payload")));
    }
    let now = Local::now().naive_local();
    let latest = updated.max(refs.latest.unwrap_or(updated));
    if latest > now - chrono::Duration::hours(inactive) {
        return Ok(Some(response("not_stale")));
    }
    let mut deleted = Vec::new();
    let mut failed_archive = Vec::new();
    for executor in refs.groups.into_values() {
        if let Err(error) = crate::archive_task_workspace(
            &state.task_store,
            &state.attachment_http,
            &state.executor_manager,
            task_id,
            owner,
            &executor.name,
            &executor.namespace,
        )
        .await
        {
            if executor.updated.max(updated) > now - chrono::Duration::hours(max_inactive) {
                tracing::warn!(task_id,%error,"Retaining inactive executor after archive failure");
                failed_archive.push(
                    json!({"executor_name":executor.name,"executor_namespace":executor.namespace}),
                );
                continue;
            }
            tracing::warn!(task_id,%error,"Force deleting executor past maximum inactivity after archive failure");
        }
        if let Err(error) = state
            .executor_manager
            .delete_executor_task(&executor.name, &executor.namespace)
            .await
        {
            let detail = error.to_string().to_lowercase();
            if !(detail.contains("pod") && detail.contains("not found")) {
                return Err(error);
            }
        }
        state
            .task_store
            .mark_maintenance_executor_deleted(task_id, owner, &executor.ids)
            .await?;
        deleted
            .push(json!({"executor_name":executor.name,"executor_namespace":executor.namespace}));
    }
    let mut result = response(if deleted.is_empty() && !failed_archive.is_empty() {
        "archive_failed"
    } else {
        "executor_deleted"
    });
    result["executors"] = json!(if deleted.is_empty() {
        failed_archive
    } else {
        deleted
    });
    Ok(Some(result))
}

fn valid_payload(value: &Value) -> bool {
    value["metadata"].is_object()
        && value["spec"].is_object()
        && value["metadata"]["name"].is_string()
        && value["metadata"]["namespace"].is_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inprocess_chat_protects_mixed_history_without_becoming_a_cleanup_target() {
        let mut refs = ExecutorRefs::default();
        assert_eq!(refs.skip_reason(), Some("executor_not_found"));
        let recent = NaiveDateTime::default();
        let old = recent - chrono::Duration::hours(200);
        refs.record("standalone".into(), "inprocess-chat".into(), 1, recent);
        refs.record("standalone".into(), "inprocess_chat".into(), 2, old);
        assert_eq!(refs.skip_reason(), Some("inprocess_chat"));

        refs.record("worker".into(), "inprocess-chat".into(), 3, old);
        assert_eq!(refs.skip_reason(), None);
        assert_eq!(refs.latest, Some(recent));
        assert_eq!(refs.groups.len(), 1);
        assert_eq!(refs.groups.values().next().unwrap().ids, [3]);
    }

    #[test]
    fn malformed_task_payload_is_not_eligible_for_destructive_cleanup() {
        assert!(!valid_payload(&json!({"metadata":{},"spec":{}})));
        assert!(valid_payload(
            &json!({"metadata":{"name":"task","namespace":"default"},"spec":{}})
        ));
    }
}
