// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Full Issue entity reads, including primary reads after shadow creation.

use super::{
    CLOUD_CONTEXT_COLUMNS, LoopItemRepository, Mysql, MysqlResult, RawLoopItemRow, TaskItemFullRow,
};

impl<M: Mysql> LoopItemRepository<'_, M> {
    /// `db.get(LoopItem, item_id)` (`find_cloud_context`'s item lookup and
    /// `response_values`'s task row): the active `resource_type='task'` row
    /// with the source's full labeled projection.
    pub async fn get_task_item_full(&self, item_id: &str) -> MysqlResult<Option<TaskItemFullRow>> {
        self.mysql
            .fetch_optional(
                &format!(
                    "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
                     WHERE loop_items.id = '{item_id}' \
                     AND loop_items.resource_type IN ('task')",
                ),
                (),
            )
            .await
    }

    /// The same labeled `loop_items` point read as
    /// [`Self::get_task_item_full`], kept for the execution authority checks:
    /// they read the raw `metadata` document (which the typed task row only
    /// decodes into known fields) and can address any resource type.
    pub async fn get_loop_item_raw(
        &self,
        item_id: &str,
        resource_type: &str,
    ) -> MysqlResult<Option<RawLoopItemRow>> {
        self.mysql
            .fetch_optional(
                &format!(
                    "SELECT id, cloud_project_id, created_by_user_id, assignee_user_id, metadata \nFROM loop_items \n\
                     WHERE loop_items.id = '{item_id}' \
                     AND loop_items.resource_type IN ('{resource_type}')",
                ),
                (),
            )
            .await
    }

    /// `LoopItemService._get_item_row`: the full entity projection for one
    /// non-deleted task row. `Ok(None)` maps to the source's 404. The source
    /// driver inlines the item id, so the statement carries no bind
    /// parameters.
    pub async fn get_task_item_entity(
        &self,
        item_id: &str,
    ) -> MysqlResult<Option<TaskItemFullRow>> {
        // The shadow may have committed immediately before this read. A
        // transaction uses the writer even when the replica is behind.
        self.mysql
            .with_transaction(async |tx| get_task_item_entity_on(&mut &mut *tx, item_id).await)
            .await
    }

    /// Read direct neighbors using the parent and primary keys. Session
    /// callers must authorize other projects separately before projection.
    pub async fn related_task_items(
        &self,
        item: &TaskItemFullRow,
        include_other_projects: bool,
    ) -> MysqlResult<Vec<TaskItemFullRow>> {
        // Legacy personal Issues use the empty sentinel. Nullable schemas
        // persist NULL for the same scope. Neither can cross into a project.
        let scope = if item.cloud_project_id.is_empty() {
            "(loop_items.cloud_project_id IS NULL OR loop_items.cloud_project_id = '')".to_owned()
        } else if include_other_projects {
            // An external provider's shadow cannot supply its Issue details.
            format!(
                "loop_items.cloud_project_id <> '' AND (loop_items.cloud_project_id = {} OR EXISTS (\
                 SELECT 1 FROM loop_items p WHERE p.id = loop_items.cloud_project_id AND p.resource_type = 'project' \
                 AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(p.metadata,'$.task_provider')),'local') NOT IN ('github','gitlab','dingtalk_aitable')))",
                quote_literal(&item.cloud_project_id)
            )
        } else {
            format!(
                "loop_items.cloud_project_id = {}",
                quote_literal(&item.cloud_project_id)
            )
        };
        let item_id = quote_literal(&item.id);
        let parent_predicate = match item.parent_id.as_deref() {
            Some(parent) => format!("loop_items.id = {}", quote_literal(parent)),
            None => "loop_items.id IS NULL".to_string(),
        };
        let columns = if include_other_projects {
            crate::loop_tasks::loop_columns::HIERARCHY_COLUMNS
        } else {
            CLOUD_CONTEXT_COLUMNS
        };
        let sql = format!(
            "SELECT {columns} \nFROM loop_items \n\
             WHERE {scope} \
             AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
             ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
             AND (loop_items.parent_id = {item_id} OR {parent_predicate}) \
             AND loop_items.resource_type IN ('task') \
             ORDER BY loop_items.created_at, loop_items.id",
        );
        if include_other_projects {
            let project = item.cloud_project_id.as_str();
            self.mysql.fetch_all(sql, (project, project)).await
        } else {
            self.mysql.fetch_all(sql, ()).await
        }
    }
}

pub(super) async fn get_task_item_entity_on(
    query: &mut impl brz_mysql::MysqlExecutor,
    item_id: &str,
) -> MysqlResult<Option<TaskItemFullRow>> {
    query
        .fetch_optional(
            &format!(
                "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
                     WHERE loop_items.id = {} AND (loop_items.deleted_at IS NULL OR \
                     loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
                     AND loop_items.resource_type IN ('task') \n LIMIT 1",
                quote_literal(item_id),
            ),
            (),
        )
        .await
}

/// SQLAlchemy inlines the string literal; single quotes double inside it.
fn quote_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}
