// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::issue_notification::api::{Sender, send as create};
pub(super) async fn send(
    state: &AppState,
    user: &UserRow,
    c: &Context,
    a: &Value,
) -> ToolResult<Value> {
    let space = a["space_id"].as_str().unwrap_or_default();
    let project = if c.project.is_some() || !space.is_empty() {
        Some(c.project_id(space)?)
    } else {
        None
    };
    let item = a["item_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| c.board_scope.as_ref()?["item_id"].as_str());
    let body = json!({"project_id":project,"item_id":item,"recipient_user_id":a["recipient_user_id"],"title":a["title"],"body":a["body"],"url":a["url"]});
    let ctx = brz_http_server::Context::current();
    create(
        state.attachment_http.with_context(&ctx),
        state,
        Sender::Board(user),
        body,
    )
    .await
    .map_err(|_| "Notification could not be sent")
}
