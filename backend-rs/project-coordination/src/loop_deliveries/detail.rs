// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Read the delivery and its ordered assets before fetching the content.
use super::{
    DeliveryResponse, DeliveryRow, FastApiError, FlexibleUser, LOOP_ITEMS_COLUMNS, ProjectState,
    StatusCode, delivery_response, internal_error,
};
use crate::loop_tasks::{
    http_error::HttpError, item_access::require_item_access, loop_repository::TaskItemFullRow,
};
use brz_mysql::{Mysql, MysqlResult};
use serde::Serialize;
use serde_json::Value;
use wegent_backend_persistence::sql_support::quote_sql_literal;

#[derive(Serialize)]
struct DeliveryDetail {
    #[serde(flatten)]
    delivery: DeliveryResponse,
    markdown: String,
    chat: Option<serde_json::Map<String, Value>>,
}

async fn find_delivery(mysql: &impl Mysql, id: &str) -> MysqlResult<Option<DeliveryRow>> {
    let id = quote_sql_literal(id);
    mysql
        .fetch_optional(
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
        WHERE loop_items.id = {id} AND loop_items.resource_type IN ('delivery') \n LIMIT 1"
            ),
            (),
        )
        .await
}

async fn content(state: &ProjectState, key: &str, limit: usize) -> Result<Vec<u8>, FastApiError> {
    let bytes = crate::delivery_storage::read_object(&state.attachment_http, key)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    if bytes.len() > limit {
        return Err(FastApiError::unhandled());
    }
    Ok(bytes)
}

#[brz_http_server::get("/api/v1/deliveries/:delivery_id", group = project_coordination)]
async fn get_delivery(
    #[inject(state)] state: &ProjectState,
    delivery_id: &str,
    #[auth] user: FlexibleUser,
) -> Result<DeliveryDetail, FastApiError> {
    let mysql = &state.mysql;
    let row = find_delivery(mysql, delivery_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Delivery not found"))?;
    // The delivery access check reads the task by id without a deletion filter.
    let item_id = quote_sql_literal(
        row.loop_item_id
            .as_deref()
            .ok_or_else(HttpError::todo_not_found)?,
    );
    let item: TaskItemFullRow = mysql
        .fetch_optional(
            format!(
                "SELECT {LOOP_ITEMS_COLUMNS} \nFROM loop_items \n\
        WHERE loop_items.id = {item_id} AND loop_items.resource_type IN ('task') \n LIMIT 1"
            ),
            (),
        )
        .await
        .map_err(internal_error)?
        .ok_or_else(HttpError::todo_not_found)?;
    require_item_access(mysql, &item, user.id).await?;
    let delivery = delivery_response(mysql, &row).await?;
    let key = row
        .markdown_object_key
        .as_deref()
        .ok_or_else(FastApiError::unhandled)?;
    let markdown = String::from_utf8(content(state, key, 2 * 1024 * 1024).await?)
        .map_err(|_| FastApiError::unhandled())?;
    let chat = match row.chat_object_key.as_deref().filter(|key| !key.is_empty()) {
        Some(key) => serde_json::from_slice(&content(state, key, 10 * 1024 * 1024).await?)
            .map_err(|_| FastApiError::unhandled())?,
        None => None,
    };
    Ok(DeliveryDetail {
        delivery,
        markdown,
        chat,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;

    #[tokio::test]
    async fn detail_allows_drafts_and_reads_one_delivery_by_id() {
        let mysql = KindQueryCapture::default();
        assert!(find_delivery(&mysql, "d1").await.unwrap().is_none());
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert!(queries[0].sql.ends_with(
            "WHERE loop_items.id = 'd1' AND loop_items.resource_type IN ('delivery') LIMIT 1"
        ));
    }
}
