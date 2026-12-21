// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `SubtaskInDB` projection for `GET /api/subtasks`
//! (`app/schemas/subtask.py:SubtaskInDB`).
//!
//! The FastAPI handler returns ORM `Subtask` rows through
//! `response_model=SubtaskListResponse`; FastAPI validates each row into the
//! `SubtaskInDB` model, whose field serializers strip the system prompt blocks
//! (`clean_prompt`), render the attached contexts through
//! the nested `SubtaskContextBrief` attributes, and expose the group-chat sender name the
//! store attached. The `attachments` compatibility field has no model
//! attribute and stays its default empty list.
//!
//! Mask nested credentials before serializing result and error fields.
use std::collections::HashMap;

use brz_json::RawJson;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow};
use chrono::NaiveDateTime;
use serde::Serialize;

use crate::TaskViewsState;
use crate::task_detail_api::assembly::{extract_display_prompt, iso_timestamp};
use crate::task_detail_api::repository::{ContextRow, list_contexts};
use crate::task_detail_api::views::context_from_attributes;
use brz_json::OpaqueJson;

/// One `subtasks` row selected with the full projection.
#[derive(Debug)]
pub(super) struct SubtaskDoc {
    pub(super) id: i64,
    pub(super) user_id: i64,
    pub(super) task_id: i64,
    team_id: i64,
    title: String,
    pub(super) bot_ids: OpaqueJson,
    role: String,
    executor_namespace: Option<String>,
    executor_name: Option<String>,
    executor_deleted_at: bool,
    prompt: Option<String>,
    message_id: i64,
    parent_id: Option<i64>,
    status: String,
    progress: i64,
    result: Option<OpaqueJson>,
    error_message: Option<String>,
    created_at: Option<NaiveDateTime>,
    updated_at: Option<NaiveDateTime>,
    completed_at: Option<NaiveDateTime>,
    sender_type: Option<String>,
    pub(super) sender_user_id: i64,
    reply_to_subtask_id: i64,
}

pub(super) fn decode_subtask(row: &MysqlRow) -> MysqlResult<SubtaskDoc> {
    let prefix = row
        .columns()
        .next()
        .and_then(|column| column.strip_suffix("id"))
        .unwrap_or_default();
    let key = |name: &str| format!("{prefix}{name}");
    Ok(SubtaskDoc {
        id: row.get_required(&key("id"))?,
        user_id: row.get_required(&key("user_id"))?,
        task_id: row.get_required(&key("task_id"))?,
        team_id: row.get_required(&key("team_id"))?,
        title: row.get_required(&key("title"))?,
        bot_ids: row.get_required::<Json<OpaqueJson>>(&key("bot_ids"))?.0,
        role: row.get_required(&key("role"))?,
        executor_namespace: row.get(&key("executor_namespace"))?,
        executor_name: row.get(&key("executor_name"))?,
        executor_deleted_at: row.get_required::<i8>(&key("executor_deleted_at"))? != 0,
        prompt: row.get(&key("prompt"))?,
        message_id: row.get_required(&key("message_id"))?,
        parent_id: row.get(&key("parent_id"))?,
        status: row.get_required(&key("status"))?,
        progress: row.get_required(&key("progress"))?,
        result: row
            .get::<Json<OpaqueJson>>(&key("result"))?
            .map(|json| json.0),
        error_message: row.get(&key("error_message"))?,
        created_at: row.get(&key("created_at"))?,
        updated_at: row.get(&key("updated_at"))?,
        completed_at: row.get(&key("completed_at"))?,
        sender_type: row.get(&key("sender_type"))?,
        sender_user_id: row.get_required(&key("sender_user_id"))?,
        reply_to_subtask_id: row.get_required(&key("reply_to_subtask_id"))?,
    })
}

/// `SubtaskInDB` (the `SubtaskListResponse` item).
#[derive(Debug, Serialize)]
pub(crate) struct SubtaskInDb {
    task_id: i64,
    team_id: i64,
    title: String,
    bot_ids: RawJson,
    role: String,
    prompt: Option<String>,
    executor_namespace: Option<String>,
    executor_name: Option<String>,
    message_id: i64,
    parent_id: Option<i64>,
    status: String,
    progress: i64,
    pub(super) result: RawJson,
    error_message: Option<String>,
    id: i64,
    user_id: i64,
    created_at: Option<String>,
    updated_at: Option<String>,
    completed_at: Option<String>,
    executor_deleted_at: bool,
    contexts: Vec<RawJson>,
    attachments: Vec<RawJson>,
    sender_type: Option<String>,
    sender_user_id: i64,
    sender_user_name: Option<String>,
    reply_to_subtask_id: i64,
}

impl SubtaskInDb {
    pub(super) fn from_doc(
        doc: &SubtaskDoc,
        contexts: &[ContextRow],
        sender_names: &HashMap<i64, String>,
    ) -> Self {
        Self::render(
            doc,
            contexts,
            sender_names.get(&doc.sender_user_id).cloned(),
            false,
        )
    }

    pub(super) fn render(
        doc: &SubtaskDoc,
        contexts: &[ContextRow],
        sender_user_name: Option<String>,
        history: bool,
    ) -> Self {
        let contexts = contexts
            .iter()
            .filter(|context| context.subtask_contexts_subtask_id == doc.id)
            .map(|context| {
                let brief = if history {
                    crate::task_detail_api::views::context_brief_fields(context)
                } else {
                    context_from_attributes(context)
                };
                brz_json::to_raw_value(&brief).expect("context brief serializes")
            })
            .collect();
        Self {
            task_id: doc.task_id,
            team_id: doc.team_id,
            title: doc.title.clone(),
            bot_ids: doc.bot_ids.to_raw_value(),
            role: doc.role.clone(),
            prompt: extract_display_prompt(doc.prompt.as_deref()),
            executor_namespace: doc.executor_namespace.clone(),
            executor_name: doc.executor_name.clone(),
            message_id: doc.message_id,
            parent_id: doc.parent_id,
            status: doc.status.clone(),
            progress: doc.progress,
            result: {
                let mut result = doc
                    .result
                    .as_ref()
                    .map(OpaqueJson::to_value)
                    .unwrap_or_default();
                if history {
                    result = crate::task_detail_api::assembly::sanitize_client_payload(result);
                }
                super::mask::result(&mut result);
                brz_json::to_raw_value(&result).expect("masked result serializes")
            },
            error_message: doc.error_message.as_deref().map(super::mask::text),
            id: doc.id,
            user_id: doc.user_id,
            created_at: doc.created_at.map(iso_timestamp),
            updated_at: doc.updated_at.map(iso_timestamp),
            completed_at: doc.completed_at.map(iso_timestamp),
            executor_deleted_at: doc.executor_deleted_at,
            contexts,
            attachments: Vec::new(),
            // `validate_sender_type`: the stored empty string renders as null.
            sender_type: doc.sender_type.clone().filter(|value| !value.is_empty()),
            sender_user_id: doc.sender_user_id,
            sender_user_name,
            reply_to_subtask_id: doc.reply_to_subtask_id,
        }
    }
}

/// Build the response items for one loaded subtask page: the batch context
/// load and the batched sender-name lookup, then the projection.
pub(crate) async fn build_items(
    state: &TaskViewsState,
    rows: &[MysqlRow],
) -> MysqlResult<Vec<SubtaskInDb>> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let docs = rows
        .iter()
        .map(decode_subtask)
        .collect::<MysqlResult<Vec<_>>>()?;
    let ids: Vec<i64> = docs.iter().map(|doc| doc.id).collect();
    let contexts = { list_contexts(&state.mysql, &ids).await? };
    let sender_names = sender_user_names(&state.mysql, &docs).await?;
    Ok(docs
        .iter()
        .map(|doc| SubtaskInDb::from_doc(doc, &contexts, &sender_names))
        .collect())
}

/// ORM attachment uses full context columns for both history and detail.
pub(super) async fn attached_contexts(
    state: &TaskViewsState,
    ids: &[i64],
) -> MysqlResult<Vec<ContextRow>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let list = ids
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let sql = wegent_task_store::task_store_listing::attached_subtask_contexts_statement();
    state.mysql.fetch_all(sql.replacen('?', &list, 1), ()).await
}

/// `_attach_sender_user_names`: the user names of the page's group-chat
/// senders (`sender_user_id > 0`).
pub(super) async fn sender_user_names(
    mysql: &brz_mysql::MysqlService,
    docs: &[SubtaskDoc],
) -> MysqlResult<HashMap<i64, String>> {
    let mut ids: Vec<i64> = Vec::new();
    for doc in docs {
        if doc.sender_user_id > 0 && !ids.contains(&doc.sender_user_id) {
            ids.push(doc.sender_user_id);
        }
    }
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let list = ids
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    #[derive(FromMysqlRow)]
    struct SenderName {
        users_id: i64,
        users_user_name: String,
    }
    let columns = { "users.id AS users_id, users.user_name AS users_user_name" };
    let rows: Vec<SenderName> = mysql
        .fetch_all(
            format!(
                "SELECT {columns} \n\
                 FROM users \nWHERE users.id IN ({list})"
            ),
            (),
        )
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| (row.users_id, row.users_user_name))
        .collect())
}

#[cfg(test)]
pub(super) fn sample_doc() -> SubtaskDoc {
    SubtaskDoc {
        id: 7,
        user_id: 5,
        task_id: 4,
        team_id: 2,
        title: "sample".into(),
        bot_ids: OpaqueJson::from_serializable(Vec::<i64>::new()),
        role: "USER".into(),
        executor_namespace: None,
        executor_name: None,
        executor_deleted_at: false,
        prompt: None,
        message_id: 3,
        parent_id: None,
        status: "COMPLETED".into(),
        progress: 100,
        result: Some(OpaqueJson::from_serializable(
            serde_json::json!({"nested":{"polling_url":"internal","value":"ready"}}),
        )),
        error_message: None,
        created_at: None,
        updated_at: None,
        completed_at: None,
        sender_type: None,
        sender_user_id: 0,
        reply_to_subtask_id: 0,
    }
}
