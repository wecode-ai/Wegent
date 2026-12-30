// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! History pagination loads one extra row, then enriches the visible page only.
use super::handler::dependency_error;
use super::item::{SubtaskDoc, SubtaskInDb, attached_contexts, decode_subtask, sender_user_names};
use super::window::{self, Cursor};
use crate::TaskViewsState;
use crate::task_detail_api::{SubtaskBotResponse, assembly::subtask_bots, repository::ContextRow};
use brz_mysql::{MysqlResult, MysqlRow};
use serde::Serialize;
use wegent_capabilities::kind_store::KindStore;
use wegent_http_compat::FastApiError;
use wegent_task_store::task_store::subtask_projection;

#[derive(Serialize)]
pub(crate) struct HistoryPage {
    items: Vec<HistoryItem>,
    has_more: bool,
}

#[derive(Serialize)]
struct HistoryItem {
    #[serde(flatten)]
    subtask: SubtaskInDb,
    bots: Vec<SubtaskBotResponse>,
    inherited: bool,
    origin_task_id: i64,
    origin_subtask_id: i64,
}

struct Loaded {
    doc: SubtaskDoc,
    sender: Option<String>,
    bot_ids: Vec<i64>,
}

fn groups(selected: &[(String, i64)]) -> Vec<(&str, Vec<i64>)> {
    let mut groups: Vec<(&str, Vec<i64>)> = vec![];
    for (table, id) in selected {
        if let Some((_, ids)) = groups.iter_mut().find(|(name, _)| *name == table) {
            ids.push(*id);
        } else {
            groups.push((table, vec![*id]));
        }
    }
    groups
}

async fn load(
    state: &TaskViewsState,
    selected: &[(String, i64)],
) -> MysqlResult<(Vec<Loaded>, Vec<ContextRow>)> {
    let mut loaded = std::collections::BTreeMap::new();
    let mut contexts = vec![];
    for (table, ids) in groups(selected) {
        let list = ids
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let rows: Vec<MysqlRow> = state
            .mysql
            .fetch_all(
                format!(
                    "SELECT {} FROM {table} WHERE {table}.id IN ({list})",
                    subtask_projection(table)
                ),
                (),
            )
            .await?;
        let docs = rows
            .iter()
            .map(decode_subtask)
            .collect::<MysqlResult<Vec<_>>>()?;
        let returned = docs.iter().map(|d| d.id).collect::<Vec<_>>();
        contexts.extend(attached_contexts(state, &returned).await?);
        let names = if table == "subtasks" {
            Some(sender_user_names(&state.mysql, &docs).await?)
        } else {
            None
        };
        for doc in docs {
            let sender = names
                .as_ref()
                .and_then(|map| map.get(&doc.sender_user_id))
                .cloned();
            let bot_ids = doc.bot_ids.project::<Vec<i64>>().unwrap_or_default();
            loaded.insert(
                (table, doc.id),
                Loaded {
                    doc,
                    sender,
                    bot_ids,
                },
            );
        }
    }
    Ok((
        selected
            .iter()
            .filter_map(|(table, id)| loaded.remove(&(table.as_str(), *id)))
            .collect(),
        contexts,
    ))
}

pub(super) async fn page(
    state: &TaskViewsState,
    viewer: i32,
    task_id: i64,
    cursor: Cursor,
    limit: usize,
) -> Result<HistoryPage, FastApiError> {
    let selected = window::select(state, task_id, viewer, cursor, limit + 1).await?;
    let (mut loaded, mut contexts) = load(state, &selected).await.map_err(dependency_error)?;
    let has_more = loaded.len() > limit;
    if has_more {
        loaded.remove(0);
    }
    contexts.retain(|c| {
        loaded
            .iter()
            .any(|item| item.doc.id == c.subtask_contexts_subtask_id)
    });

    let mut ids = brz_collections::BrzHashSet::new();
    for item in &loaded {
        for &id in &item.bot_ids {
            ids.insert(id);
        }
    }
    let kinds = KindStore {
        mysql: &state.mysql,
        redis: state.redis.as_ref(),
    };
    let ids = ids.into_iter().collect::<Vec<_>>();
    let bots = subtask_bots(state, &kinds, &ids)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    super::detail::filter_conversations(state, &mut contexts, viewer).await?;
    let mut items = loaded
        .into_iter()
        .map(|item| HistoryItem {
            subtask: SubtaskInDb::render(&item.doc, &contexts, item.sender, true),
            bots: item
                .bot_ids
                .iter()
                .filter_map(|id| bots.iter().find(|bot| bot.id == *id).cloned())
                .collect(),
            inherited: item.doc.task_id != task_id,
            origin_task_id: item.doc.task_id,
            origin_subtask_id: item.doc.id,
        })
        .collect::<Vec<_>>();
    let mut results = items
        .iter_mut()
        .map(|item| &mut item.subtask.result)
        .collect::<Vec<_>>();
    state
        .video_result_urls
        .refresh_result_urls(&state.attachment_http, &mut results)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok(HistoryPage { items, has_more })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_flattens_origin_and_renders_only_public_attachment_fields() {
        let doc = super::super::item::sample_doc();
        let contexts = [ContextRow {
            subtask_contexts_id: 12,
            subtask_contexts_subtask_id: doc.id,
            subtask_contexts_context_type: "attachment".into(),
            subtask_contexts_name: Some("note.txt".into()),
            subtask_contexts_status: None,
            subtask_contexts_type_data: Some(brz_mysql::Json(
                brz_json::OpaqueJson::from_serializable(
                    serde_json::json!({"file_extension":"txt","file_size":8,"storage_key":"private"}),
                ),
            )),
        }];
        let item = HistoryItem {
            subtask: SubtaskInDb::render(&doc, &contexts, None, true),
            bots: vec![],
            inherited: true,
            origin_task_id: doc.task_id,
            origin_subtask_id: doc.id,
        };
        let response = super::super::handler::ListResponse::History(HistoryPage {
            items: vec![item],
            has_more: true,
        });
        let json = serde_json::to_value(response).unwrap();
        assert!(json.get("total").is_none());
        assert_eq!(json["has_more"], true);
        let item = &json["items"][0];
        assert_eq!(item.as_object().unwrap().len(), 30);
        assert_eq!(item["id"], item["origin_subtask_id"]);
        assert_eq!(item["task_id"], item["origin_task_id"]);
        assert_eq!(
            item["result"],
            serde_json::json!({"nested":{"value":"ready"}})
        );
        assert_eq!(item["contexts"][0]["file_extension"], "txt");
        assert_eq!(item["contexts"][0]["file_size"], 8);
        assert!(item["contexts"][0].get("storage_key").is_none());
    }

    #[test]
    fn loads_tables_in_first_selected_order_and_batches_non_adjacent_ids() {
        let selection = vec![("z".into(), 4), ("a".into(), 7), ("z".into(), 5)];
        assert_eq!(groups(&selection), vec![("z", vec![4, 5]), ("a", vec![7])]);
    }
}

#[cfg(test)]
#[path = "history_lookup_test.rs"]
mod lookup_test;
