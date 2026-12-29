// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Task/subtask/kind reads for `GET /api/v1/responses/{response_id}`.
//!
//! Mirrors the source call chain of
//! `app.api.endpoints.openapi_responses.get_response`:
//! `task_kinds_service.get_task_by_id`
//! (`TaskStore.get_active_non_deleted_task` +
//! `TaskAccessStore.is_member` +
//! `converters.convert_to_task_dict`), `subtask_store
//! .list_by_task_for_user_ordered`, and `task_store.get_task_by_states`
//! — all through the configured task/subtask repository. Public startup maps
//! the route keys to base tables; the private startup maps them to physical
//! shard tables.
//!
//! The source SQLAlchemy session renders every one of these reads as one
//! text `COM_QUERY` with the full mapped-column projection labeled
//! `{table}_{column}` and scalar filters inlined as literals; the target uses
//! unqualified column names and `?` placeholders. The statements themselves
//! belong to [`crate::task_store`]; this module decodes their rows.
use brz_json::OpaqueJson;
use brz_mysql::{Json, Mysql, MysqlResult, MysqlRow};
use chrono::NaiveDateTime;
use serde_json::Value;

/// One `tasks`/`tasks_{:04}` row projection used by the response flow.
#[derive(Debug)]
pub struct TaskRow {
    pub id: i64,
    pub user_id: i32,
    pub json: Json<OpaqueJson>,
    /// Row `created_at` (naive local `DATETIME`), fallback for `created_at`.
    pub created_at: Option<NaiveDateTime>,
    /// Row `project_id` (the task's project group), `None` when NULL.
    pub project_id: Option<i64>,
}

impl TaskRow {
    /// Decode one row of the unqualified task projection.
    fn from_row(row: &MysqlRow) -> MysqlResult<Self> {
        Ok(Self {
            id: row.get_required("id")?,
            user_id: row.get_required("user_id")?,
            json: row.get_required("json")?,
            created_at: row.get("created_at")?,
            project_id: row.get("project_id")?,
        })
    }

    /// Transactional task-store reads alias columns with the physical table name.
    pub(super) fn from_labeled_row(row: &MysqlRow) -> MysqlResult<Self> {
        let position = |column| {
            crate::task_store::task_column_index(column).expect("column in the task projection")
        };
        Ok(Self {
            id: row.get_at(position("id"))?,
            user_id: row.get_at(position("user_id"))?,
            json: row.get_at(position("json"))?,
            created_at: row.get_at(position("created_at"))?,
            project_id: row.get_at(position("project_id"))?,
        })
    }
}

/// One `subtasks`/`subtasks_{:04}` row projection used for output items.
#[derive(Debug)]
pub struct SubtaskRow {
    pub id: i64,
    #[allow(dead_code)]
    pub user_id: i32,
    #[allow(dead_code)]
    pub task_id: i64,
    /// Role enum text (`USER` / `ASSISTANT`).
    pub role: String,
    /// Status enum text (`PENDING` / `RUNNING` / ...).
    pub status: String,
    /// `result` JSON column kept as the raw document: SQL NULL stays `None`
    /// and any present value (object or not) is retained, so the builder can
    /// apply the source's `isinstance(result, dict)` guard itself.
    pub result: Option<Json<Value>>,
}

impl SubtaskRow {
    /// Decode one row of the unqualified subtask projection.
    fn from_row(row: &MysqlRow) -> MysqlResult<Self> {
        Ok(Self {
            id: row.get_required("id")?,
            user_id: row.get_required("user_id")?,
            task_id: row.get_required("task_id")?,
            role: row.get_required("role")?,
            status: row.get_required("status")?,
            result: row.get("result")?,
        })
    }

    /// Decode one row of the labeled (`{table}_{column}`) subtask projection.
    ///
    /// The label prefix is the physical table name, which a routed store only
    /// resolves at execution time (a sharded deployment renders
    /// `subtasks_0025_id`, …), so the fields are read by projection position:
    /// `id`, `user_id`, `task_id`, `role` (index 6), `status` (13), `result`
    /// (15), following the `subtasks` column order.
    pub(super) fn from_labeled_row(row: &MysqlRow) -> MysqlResult<Self> {
        Ok(Self {
            id: row.get_at::<i64>(0)?,
            user_id: row.get_at::<i32>(1)?,
            task_id: row.get_at::<i64>(2)?,
            role: row.get_at::<String>(6)?,
            status: row.get_at::<String>(13)?,
            result: row.get_at::<Option<Json<Value>>>(15)?,
        })
    }
}

/// One `kinds` row projection (Team lookup).
#[derive(Debug)]
pub struct KindRow {
    #[allow(dead_code)]
    pub id: i64,
    #[allow(dead_code)]
    pub json: Json<OpaqueJson>,
}

/// The 9-column `Kind` projection, labeled `kinds_{column}`.
fn kind_columns() -> String {
    [
        "id",
        "user_id",
        "kind",
        "name",
        "namespace",
        "json",
        "is_active",
        "created_at",
        "updated_at",
    ]
    .iter()
    .map(|column| format!("kinds.{column} AS kinds_{column}"))
    .collect::<Vec<_>>()
    .join(", ")
}

/// `TaskStore.get_active_non_deleted_task`: state filter plus the
/// application-side JSON `status.status != 'DELETE'` exclusion.
pub async fn get_active_non_deleted_task(
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
) -> MysqlResult<Option<TaskRow>> {
    let row = task_store.get_active_task(task_id).await?;
    Ok(row
        .as_ref()
        .map(TaskRow::from_row)
        .transpose()?
        .filter(|task| !json_status_is_delete(&task.json.0)))
}

/// `TaskAccessStore.is_member` -> `_get_accessible_task`
/// (`task_store.get_active_task`): the same active-state task lookup.
pub async fn get_accessible_task(
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
) -> MysqlResult<Option<TaskRow>> {
    let row = task_store.get_active_task(task_id).await?;
    row.as_ref().map(TaskRow::from_row).transpose()
}

/// `SqlAlchemyTaskAccessStore.is_member` member check: approved
/// `resource_members` row (entity_id is the stringified user id). Only
/// issued when the viewer is not the task owner.
pub(super) async fn is_approved_member<M>(
    mysql: &M,
    task_id: i64,
    user_id: i32,
) -> MysqlResult<bool>
where
    M: Mysql,
{
    let row: Option<MysqlRow> = mysql
        .fetch_optional(
            "SELECT resource_members.id AS resource_members_id \nFROM resource_members \n\
             WHERE resource_members.resource_type = 'Task' \
             AND resource_members.resource_id = ? \
             AND resource_members.entity_type = 'user' \
             AND resource_members.entity_id = ? \
             AND resource_members.status = 'approved' \
             AND resource_members.copied_resource_id = 0 \n LIMIT 1",
            (task_id, user_id.to_string()),
        )
        .await?;
    Ok(row.is_some())
}

/// `task_access_store.is_member` (the configured task repository).
pub async fn is_member(
    task_store: &dyn crate::task_store::TaskStore,
    mysql: &brz_mysql::MysqlService,
    task_id: i64,
    user_id: i32,
) -> MysqlResult<bool> {
    let task = get_accessible_task(task_store, task_id).await?;
    let Some(task) = task else {
        return Ok(false);
    };
    if task.user_id == user_id {
        return Ok(true);
    }
    is_approved_member(mysql, task_id, user_id).await
}

/// `task_store.get_workspace_by_ref` (`convert_to_task_dict`). The public
/// policy uses the base table; the private migration policy additionally
/// probes the owner's routed table before the base-table fallback.
pub async fn get_workspace_by_ref(
    task_store: &dyn crate::task_store::TaskStore,
    owner_user_id: i64,
    name: &str,
    namespace: &str,
) -> MysqlResult<bool> {
    Ok(task_store
        .get_workspace_by_ref(owner_user_id, name, namespace)
        .await?
        .is_some())
}

/// `resolve_task_ref_team`: when the CRD `spec.teamRef.user_id` is set, the
/// Team kind row is selected by owner/kind/namespace/name; otherwise
/// `kindReader.get_by_name_and_namespace` resolves it by viewer.
pub async fn resolve_team<M>(
    mysql: &M,
    task: &TaskRow,
    viewer_user_id: i32,
) -> MysqlResult<Option<KindRow>>
where
    M: Mysql,
{
    let task_crd = crate::crd::CrdDocument::project_opaque(&task.json.0);
    let Some(team_ref) = task_crd
        .spec
        .as_ref()
        .and_then(|spec| spec.team_ref.as_ref())
    else {
        return Ok(None);
    };
    let name = team_ref.name();
    let namespace = team_ref.namespace();
    let columns = kind_columns();
    // All resolution paths render the same labeled `kinds` lookup with the
    // owner/viewer/group selector. The recorded source COM_QUERY inlines the
    // selector as an unquoted integer literal (`kinds.user_id = 89`), so the
    // prepared-statement parameter must bind as an integer, never a string.
    let owner = team_owner_id(&task_crd, namespace, viewer_user_id);
    let row: Option<MysqlRow> = mysql
        .fetch_optional(
            &format!(
                "SELECT {columns} \nFROM kinds \nWHERE kinds.user_id = ? \
                 AND kinds.kind = 'Team' AND kinds.namespace = ? \
                 AND kinds.name = ? AND kinds.is_active = true \n LIMIT 1"
            ),
            (owner, namespace, name),
        )
        .await?;
    Ok(row.as_ref().map(|row| KindRow {
        id: row.get_required("kinds_id").unwrap_or_default(),
        json: row
            .get_required("kinds_json")
            .unwrap_or_else(|_| Json(serde_json::from_str("null").unwrap())),
    }))
}

/// `SubtaskStore.list_by_task_for_user_ordered`: the configured routed table
/// filtered by `task_id` and `user_id`, ordered by `message_id`.
pub async fn list_subtasks_for_user_ordered(
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
    user_id: i32,
) -> MysqlResult<Vec<SubtaskRow>> {
    let rows = task_store.list_subtasks_for_user(task_id, user_id).await?;
    rows.iter().map(SubtaskRow::from_row).collect()
}

/// `subtask_store.list_by_task_for_user_ordered` for the queued/background
/// response render (`openapi_responses._query_subtasks`): the Source issues
/// the labeled task/user-scoped list read ordered by `message_id`, not the
/// id-page batch behind [`list_subtasks_for_user_ordered`].
pub async fn list_subtasks_for_user_ordered_labeled(
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
    user_id: i32,
) -> MysqlResult<Vec<SubtaskRow>> {
    let rows = task_store
        .list_subtasks_for_user_ordered_labeled(task_id, user_id)
        .await?;
    rows.iter().map(SubtaskRow::from_labeled_row).collect()
}

/// Model string from a task row's CRD team reference:
/// `{team_namespace}#{team_name}` plus `#{model_id}` when the `modelId` label
/// is set; `unknown` when the row is absent or has no team reference. Shared
/// by `get_response` and `cancel_response`, both of which rebuild it from the
/// task they resolved (`_task_to_response_object`'s `model_string` argument).
pub fn model_string_for(task_kind: Option<&TaskRow>) -> String {
    let Some(task_kind) = task_kind else {
        return "unknown".to_string();
    };
    let task_crd = crate::crd::CrdDocument::project_opaque(&task_kind.json.0);
    let Some(team_ref) = task_crd
        .spec
        .as_ref()
        .and_then(|spec| spec.team_ref.as_ref())
    else {
        return "unknown".to_string();
    };
    let team_name = team_ref.name();
    let team_namespace = team_ref.namespace();
    let model_id = task_crd
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.labels.as_ref())
        .and_then(|labels| labels.model_id.as_ref())
        .and_then(brz_json::OpaqueJson::project::<String>);
    match model_id {
        Some(model_id) => format!("{team_namespace}#{team_name}#{model_id}"),
        None => format!("{team_namespace}#{team_name}"),
    }
}

/// `task_store.get_task_by_states(states=[STATE_ACTIVE],
/// owner_user_id=user_id)` for the model-string reconstruction.
pub async fn get_task_by_states_active_owned(
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
    owner_user_id: i32,
) -> MysqlResult<Option<TaskRow>> {
    let row = task_store
        .get_active_task_owned(task_id, owner_user_id)
        .await?;
    row.as_ref().map(TaskRow::from_row).transpose()
}

/// [`get_task_by_states_active_owned`] on the caller's request transaction:
/// the source resolves the `previous_response_id` Task on the request's own
/// session, before team and model resolution.
pub async fn get_task_by_states_active_owned_on(
    sql: &mut dyn crate::request_sql::RequestSql,
    task_store: &dyn crate::task_store::TaskStore,
    task_id: i64,
    owner_user_id: i32,
) -> MysqlResult<Option<TaskRow>> {
    let row = task_store
        .get_active_task_owned_on(sql, task_id, owner_user_id)
        .await?;
    row.as_ref().map(TaskRow::from_labeled_row).transpose()
}

/// `resolve_task_ref_team` owner selector: an explicit `teamRef.user_id`
/// (non-null, numeric) selects the direct owner query; otherwise the source
/// `resolve_task_ref_team` runs only when the ref carries a user id, so the
/// fallback keeps the recorded viewer/group selector shape
/// (`get_personal` for `default`, `get_group` otherwise) as an integer id.
fn team_owner_id(task_crd: &crate::crd::CrdDocument, namespace: &str, viewer_user_id: i32) -> i64 {
    task_crd
        .spec
        .as_ref()
        .and_then(|spec| spec.team_ref.as_ref())
        .and_then(|team_ref| team_ref.user_id.as_ref())
        .and_then(|id| id.integer())
        .unwrap_or_else(|| {
            if namespace == "default" {
                i64::from(viewer_user_id)
            } else {
                0
            }
        })
}

/// `ShardedTaskStore._is_json_deleted`.
pub(super) fn json_status_is_delete(payload: &OpaqueJson) -> bool {
    crate::crd::CrdDocument::project_opaque(payload).is_deleted()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task_row(json: serde_json::Value) -> TaskRow {
        TaskRow {
            id: 1,
            user_id: 89,
            json: Json(OpaqueJson::from(json)),
            created_at: None,
            project_id: None,
        }
    }

    #[test]
    fn detects_delete_status() {
        assert!(json_status_is_delete(&OpaqueJson::from(
            serde_json::json!({"status": {"status": "DELETE"}})
        )));
        assert!(!json_status_is_delete(&OpaqueJson::from(
            serde_json::json!({"status": {"status": "RUNNING"}})
        )));
    }

    #[test]
    fn team_owner_selector_binds_team_ref_user_id() {
        let task = task_row(serde_json::json!({
            "spec": {"teamRef": {"name": "example-team", "namespace": "example", "user_id": 1001}},
        }));
        let crd = crate::crd::CrdDocument::project_opaque(&task.json.0);
        assert_eq!(team_owner_id(&crd, "example", 2001), 1001);

        let text_id = task_row(serde_json::json!({
            "spec": {"teamRef": {"name": "t", "namespace": "example", "user_id": "1001"}},
        }));
        let crd = crate::crd::CrdDocument::project_opaque(&text_id.json.0);
        assert_eq!(team_owner_id(&crd, "example", 2001), 1001);

        let unset = task_row(serde_json::json!({
            "spec": {"teamRef": {"name": "t", "namespace": "default"}},
        }));
        let crd = crate::crd::CrdDocument::project_opaque(&unset.json.0);
        assert_eq!(team_owner_id(&crd, "default", 2001), 2001);
        assert_eq!(team_owner_id(&crd, "example", 2001), 0);
    }

    #[tokio::test]
    async fn kinds_owner_parameter_binds_as_integer() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let task = task_row(serde_json::json!({
            "spec": {"teamRef": {"name": "example-team", "namespace": "example", "user_id": 1001}},
        }));
        resolve_team(&mysql, &task, 2001).await.unwrap();
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(
            queries[0].first_integer,
            Some(1001),
            "kinds.user_id must bind as an integer parameter"
        );
    }

    #[tokio::test]
    async fn continuation_decodes_the_task_store_labeled_projection() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as SqlValue};
        use crate::task_store_statements::{TASK_MAPPED_COLUMNS, task_column_index};

        let fixture = MysqlRows::start(|sql| {
            assert!(sql.contains("tasks.id AS tasks_id"), "{sql}");
            let mut row = vec![("unused", SqlValue::Null); TASK_MAPPED_COLUMNS.len()];
            for (column, alias, value) in [
                ("id", "tasks_id", SqlValue::I64(42)),
                ("user_id", "tasks_user_id", SqlValue::I32(7)),
                (
                    "json",
                    "tasks_json",
                    SqlValue::Text(r#"{"status":{"status":"COMPLETED"}}"#.into()),
                ),
            ] {
                row[task_column_index(column).unwrap()] = (alias, value);
            }
            row
        })
        .await;
        let store = crate::task_store::DefaultTaskStore::new(fixture.mysql.clone());
        let task = fixture
            .mysql
            .with_transaction(async |transaction| {
                get_task_by_states_active_owned_on(transaction, &store, 42, 7).await
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!((task.id, task.user_id), (42, 7));
        assert_eq!(task.json.0.to_value()["status"]["status"], "COMPLETED");
        assert!(task.created_at.is_none());
    }
}

#[cfg(test)]
mod sql_tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    #[tokio::test]
    async fn response_queries_keep_their_filters_and_statement_shapes() {
        let mysql = KindQueryCapture::default();
        let store = crate::task_store::DefaultTaskStore::new(mysql.clone());
        get_active_non_deleted_task(&store, 42).await.unwrap();
        get_accessible_task(&store, 42).await.unwrap();
        get_workspace_by_ref(&store, 7, "workspace", "default")
            .await
            .unwrap();
        list_subtasks_for_user_ordered(&store, 42, 7).await.unwrap();
        get_task_by_states_active_owned(&store, 42, 7)
            .await
            .unwrap();
        let queries = mysql.queries();
        assert_eq!(queries.len(), 5);
        assert_eq!(queries[0].sql, queries[1].sql);
        assert_eq!(queries[2].first_integer, Some(7));
        assert!(queries[3].sql.ends_with("ORDER BY message_id ASC"));
        assert!(queries[3].sql.starts_with("SELECT id FROM"));
        assert!(queries[3].sql.contains("WHERE task_id = ? AND user_id = ?"));
        assert_eq!(queries[3].args, 2);
        assert!(queries[4].sql.contains("is_active IN (1) AND user_id = ?"));
    }
}
