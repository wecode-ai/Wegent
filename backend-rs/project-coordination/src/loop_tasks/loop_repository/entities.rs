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

    /// `LoopItemService.detail_values`'s related read: the other side of the
    /// parent/child relation inside the item's project. SQLAlchemy renders the
    /// stored `parent_id` (an empty string for a root issue) into the second
    /// `or_` branch, so a null parent filters `id IS NULL` and an empty parent
    /// filters `id = ''`.
    pub async fn related_task_items(
        &self,
        item: &TaskItemFullRow,
    ) -> MysqlResult<Vec<TaskItemFullRow>> {
        // Legacy personal Issues use the empty sentinel. Nullable schemas
        // persist NULL for the same scope. Neither can cross into a project.
        let scope = if item.cloud_project_id.is_empty() {
            "(loop_items.cloud_project_id IS NULL OR loop_items.cloud_project_id = '')".to_owned()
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
        self.mysql
            .fetch_all(
                &format!(
                    "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \n\
                     WHERE {scope} \
                     AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN \
                     ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
                     AND (loop_items.parent_id = {item_id} OR {parent_predicate}) \
                     AND loop_items.resource_type IN ('task') \
                     ORDER BY loop_items.created_at, loop_items.id",
                ),
                (),
            )
            .await
    }
}

pub(super) async fn get_task_item_entity_on(
    query: &mut impl wegent_backend_persistence::mysql_query::MysqlQuery,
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
