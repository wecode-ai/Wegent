// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[test]
fn external_selection_requires_a_supported_and_identifiable_target() {
    let good = serde_json::json!({"type": "external_knowledge", "data": {
        "provider": "dingtalk", "mode": "explicit", "id": "space",
        "target_type": "document", "node_id": "document",
    }});
    assert_eq!(
        chat_external_refs(std::slice::from_ref(&good)).unwrap(),
        vec![good["data"].clone()]
    );
    let mut invalid = good;
    invalid["data"]["node_id"] = Value::Null;
    assert!(chat_external_refs(&[invalid]).is_err());
}

#[test]
fn a_whole_external_selection_replaces_children_in_the_same_scope() {
    let document = serde_json::json!({"provider": "dingtalk", "mode": "explicit", "id": "space",
        "target_type": "document", "document_id": "document"});
    let other = serde_json::json!({"provider": "dingtalk", "mode": "explicit", "id": "other"});
    let whole = serde_json::json!({"provider": "dingtalk", "mode": "explicit", "id": "space"});
    let mut refs = vec![document.clone(), other.clone()];
    merge_chat_external_refs(&mut refs, &[whole.clone(), document.clone()]);
    assert_eq!(refs, vec![other.clone(), whole]);
    merge_chat_external_refs(&mut refs, std::slice::from_ref(&document));
    assert_eq!(refs, vec![other, document]);
}

use serde_json::json;

fn normalize(sql: &str) -> String {
    sql.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[tokio::test]
async fn attachment_linking_checks_task_scope_without_reading_history() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as SqlValue};
    for (linked, owned, valid) in [
        (Some(0), false, true),
        (Some(99), true, true),
        (Some(99), false, false),
        (None, false, false),
    ] {
        let fixture = MysqlRows::start_results(move |sql| {
            if sql.starts_with("SELECT subtask_id FROM subtask_contexts") {
                assert_eq!(normalize(sql), "SELECT subtask_id FROM subtask_contexts WHERE id = ? AND user_id = ? AND context_type = 'attachment' AND status = 'ready' FOR UPDATE");
                let row = vec![("subtask_id", SqlValue::I64(linked.unwrap_or(0)))];
                return (row.clone(), if linked.is_some() { vec![row] } else { vec![] });
            }
            if sql.starts_with("SELECT id FROM subtasks_0007") {
                assert_eq!(sql, "SELECT id FROM subtasks_0007 WHERE id = ? AND task_id = ? AND user_id = ?");
                let row = vec![("id", SqlValue::I64(99))];
                return (row.clone(), if owned { vec![row] } else { vec![] });
            }
            assert_eq!(sql, "UPDATE subtask_contexts SET subtask_id = ? WHERE id = ? AND user_id = ?");
            (vec![], vec![])
        }).await;
        let invalid = fixture
            .mysql
            .with_transaction(async |transaction| {
                link_chat_attachments(transaction, 7, 101, vec![31, 12, 31], 9, "subtasks_0007")
                    .await
            })
            .await
            .unwrap();
        assert_eq!(invalid, if valid { vec![] } else { vec![12, 31] });
        let updates = fixture
            .queries()
            .iter()
            .filter(|sql| sql.starts_with("UPDATE "))
            .count();
        assert_eq!(updates, if valid { 2 } else { 0 });
    }
}

fn row(
    id: i64,
    subtask_id: i64,
    user_id: i64,
    context_type: &str,
    type_data: Value,
) -> SubtaskContextRow {
    SubtaskContextRow {
        id,
        subtask_id,
        user_id,
        context_type: context_type.to_string(),
        name: format!("ctx-{id}"),
        status: "ready".to_string(),
        type_data: Json(type_data),
        image_base64: None,
        extracted_text: None,
        created_at: chrono::NaiveDateTime::default(),
    }
}

#[test]
fn attachment_prompt_inlines_ready_images_for_vision_models() {
    let mut image = row(
        3,
        9,
        7,
        "attachment",
        json!({
            "file_extension": ".png", "mime_type": "image/png", "original_filename": "photo.png",
        }),
    );
    image.image_base64 = Some("aW1hZ2U=".into());
    let rows = [image];
    let config = json!({"modelCapabilities": {"supportsImage": true}});
    let prompt = attachment_prompt(
        &rows,
        "Describe this",
        5,
        "Chat",
        config.as_object().unwrap(),
        100,
    );
    assert!(prompt[0]["text"].as_str().unwrap().contains("photo.png"));
    assert_eq!(
        prompt[1],
        json!({"type": "input_image", "image_url": "data:image/png;base64,aW1hZ2U="})
    );
    assert_eq!(
        prompt[2],
        json!({"type": "input_text", "text": "Describe this"})
    );

    for (shell_type, config) in [
        ("Codex", config),
        (
            "Chat",
            json!({"modelType": "video", "modelCapabilities": {"supportsImage": true}}),
        ),
        (
            "Chat",
            json!({"modelCapabilities": {"supportsImage": false}}),
        ),
    ] {
        let prompt = attachment_prompt(
            &rows,
            "Describe this",
            5,
            shell_type,
            config.as_object().unwrap(),
            100,
        );
        assert_eq!(prompt.as_array().unwrap().len(), 2);
        assert_eq!(prompt[1]["text"], "Describe this");
    }
}

#[test]
fn attachment_contexts_follow_the_requested_order() {
    let first = row(
        31,
        9,
        7,
        "attachment",
        json!({"original_filename": "first.pdf"}),
    );
    let second = row(
        12,
        9,
        7,
        "attachment",
        json!({"original_filename": "second.pdf"}),
    );
    let mut pending = second;
    pending.status = "pending".to_owned();
    let rows = vec![first, row(99, 9, 7, "knowledge_base", json!({})), pending];
    let ordered = order_attachment_contexts(rows, &[12, 31, 99]);
    assert_eq!(
        ordered.iter().map(|row| row.id).collect::<Vec<_>>(),
        [12, 31]
    );
}

#[test]
fn attachment_order_deduplicates_requested_ids_and_preserves_remaining_contexts() {
    let rows = [31, 12, 43, 24]
        .into_iter()
        .map(|id| {
            let mut context = row(id, 9, 7, "attachment", json!({}));
            context.created_at += chrono::Duration::seconds(id);
            context
        })
        .collect::<Vec<_>>();
    let ids = |rows: &[SubtaskContextRow]| rows.iter().map(|row| row.id).collect::<Vec<_>>();
    assert_eq!(
        ids(&order_attachment_contexts(rows.clone(), &[])),
        [31, 12, 43, 24]
    );
    assert_eq!(
        ids(&order_attachment_contexts(rows, &[12, 12, 99])),
        [12, 31, 43, 24]
    );
}

#[test]
fn current_turn_limits_large_fields_to_inline_attachments() {
    let inline = current_contexts_statement(true);
    let metadata = current_contexts_statement(false);
    for sql in [&inline, &metadata] {
        assert!(!sql.contains("binary_data"));
        assert!(sql.contains("WHERE subtask_id = ? ORDER BY created_at"));
    }
    for field in ["image_base64", "extracted_text"] {
        assert!(inline.contains(&format!(
            "context_type = 'attachment' AND status = 'ready' THEN {field}"
        )));
        assert!(metadata.contains(&format!("NULL AS subtask_contexts_{field}")));
    }
}

/// The three reads keep the source's predicates and ordering
/// (`context_service.get_attachments_by_subtask`, `get_by_subtask`,
/// `get_attachments_by_task`).
#[test]
fn context_reads_match_the_recorded_statements() {
    let by_subtask = normalize(&attachments_by_subtask_statement());
    assert!(by_subtask.contains(
        "WHERE subtask_contexts.subtask_id = ? AND subtask_contexts.context_type = 'attachment'"
    ));
    assert!(by_subtask.ends_with("ORDER BY subtask_contexts.created_at"));

    let all = normalize(&contexts_by_subtask_statement());
    for sql in [&all, &by_subtask] {
        assert!(
            sql.contains("CASE WHEN subtask_contexts.context_type = 'remote_workspace_artifact'"),
        );
    }
    assert!(all.contains("WHERE subtask_contexts.subtask_id = ?"));
    assert!(!all.contains("context_type = 'attachment'"));
    assert!(all.ends_with("ORDER BY subtask_contexts.created_at"));

    let by_task = normalize(&attachments_by_task_statement(2));
    assert!(by_task.contains("WHERE subtask_contexts.subtask_id IN (?, ?)"));
    assert!(by_task.contains("subtask_contexts.context_type = 'attachment'"));
    assert!(by_task.contains("subtask_contexts.status = 'ready'"));
    assert!(by_task.ends_with("ORDER BY subtask_contexts.created_at"));
}

/// `_prepare_kb_tools_from_contexts`' priority-1 input: only ready
/// `knowledge_base` contexts count, in creation order; `selected_documents`,
/// attachments and non-ready rows do not select the priority-1 branch.
#[test]
fn ready_knowledge_contexts_select_the_subtask_knowledge_bases() {
    let mut not_ready = row(5, 10, 6582, "knowledge_base", json!({"knowledge_id": 9}));
    not_ready.status = "pending".to_string();
    let rows = vec![
        row(
            1,
            10,
            6582,
            "knowledge_base",
            json!({"knowledge_id": 157464}),
        ),
        not_ready,
        row(2, 10, 6582, "attachment", json!({"knowledge_id": 1})),
        row(
            3,
            10,
            6582,
            "selected_documents",
            json!({"knowledge_base_id": 5}),
        ),
        row(
            4,
            10,
            6582,
            "knowledge_base",
            json!({"knowledge_id": "161644"}),
        ),
        // A ready knowledge-base context without an id is skipped, not an
        // empty selection.
        row(6, 10, 6582, "knowledge_base", json!({})),
    ];
    let selected = subtask_knowledge_base_contexts(&rows);
    let ids: Vec<_> = selected
        .iter()
        .filter_map(|context| knowledge_id(context))
        .collect();
    assert_eq!(ids, vec![157464, 161644]);
    assert_eq!(
        subtask_knowledge_base_contexts(&[]).len(),
        0,
        "no contexts leave the task-level fallback in charge"
    );
}

/// `_build_executor_attachment_payload`: the five executor fields, with the
/// model's `type_data` property fallbacks.
#[test]
fn the_executor_payload_follows_the_model_properties() {
    let context = row(
        7,
        9,
        6582,
        "attachment",
        json!({"original_filename": "a.pdf", "mime_type": "application/pdf", "file_size": 42}),
    );
    assert_eq!(
        executor_attachment_payload(&context),
        json!({
            "id": 7,
            "original_filename": "a.pdf",
            "mime_type": "application/pdf",
            "file_size": 42,
            "subtask_id": 9,
        })
    );
    // A context without `type_data` falls back to the name and zero size.
    let bare = row(8, 9, 6582, "attachment", json!({}));
    let payload = executor_attachment_payload(&bare);
    assert_eq!(payload["original_filename"], json!("ctx-8"));
    assert_eq!(payload["mime_type"], json!(""));
    assert_eq!(payload["file_size"], json!(0));
}

/// `_build_current_wegent_refs`: ready knowledge-base contexts become
/// explicit `wegent` refs in context order; other types and non-ready rows
/// do not.
#[tokio::test]
async fn ready_knowledge_contexts_become_explicit_refs() {
    let mut not_ready = row(5, 10, 6582, "knowledge_base", json!({"knowledge_id": 9}));
    not_ready.status = "pending".to_string();
    let rows = vec![
        row(
            1,
            10,
            6582,
            "knowledge_base",
            json!({"knowledge_id": 239607}),
        ),
        not_ready,
        row(2, 10, 6582, "attachment", json!({"knowledge_id": 1})),
        row(
            3,
            10,
            6582,
            "selected_documents",
            json!({"knowledge_base_id": 5, "document_ids": [11]}),
        ),
    ];
    let mysql = wegent_backend_test_support::KindQueryCapture::default();
    let refs = ready_wegent_refs(&mysql, &rows).await.unwrap();
    let ids: Vec<_> = refs.iter().map(|r| r.knowledge_base_id.as_str()).collect();
    assert_eq!(ids, vec!["239607", "5"]);
    assert_eq!(refs[0].knowledge_base_name, "ctx-1");
    assert_eq!(refs[1].knowledge_base_name, "");
    assert_eq!(refs[1].resources[0].resource_id.as_deref(), Some("11"));
    assert_eq!(mysql.queries().len(), 1);
}
