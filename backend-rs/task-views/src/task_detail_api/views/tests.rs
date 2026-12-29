// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Tests for the task-detail secondary view conversions. Kept beside the
//! module they exercise.

use super::*;

/// Repeated members consume one Shell lookup under the group Bot's owner.
#[tokio::test]
async fn team_response_shares_shell_lookups_across_members() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as SqlValue};
    use wegent_capabilities::kind_store::KindRecord;

    let fixture = MysqlRows::start_results(|sql| {
        let shell = sql.starts_with("SELECT anon_1.owner_id");
        assert!(shell || sql.contains("FROM kinds"), "{sql}");
        let mut row: Row = vec![
            ("kinds_id", SqlValue::I64(if shell { 3 } else { 2 })),
            ("kinds_user_id", SqlValue::I64(74)),
            ("kinds_kind", SqlValue::Text(if shell { "Shell" } else { "Bot" }.into())),
            ("kinds_name", SqlValue::Text(if shell { "custom-shell" } else { "bot" }.into())),
            ("kinds_namespace", SqlValue::Text("source-group".into())),
            ("kinds_json", SqlValue::Text(if shell {
                json!({"spec": {"shellType": "ClaudeCode"}}).to_string()
            } else {
                json!({"spec": {"shellRef": {"name": "custom-shell", "namespace": "source-group"}}}).to_string()
            })),
            ("kinds_is_active", SqlValue::I8(1)),
            ("kinds_created_at", SqlValue::DateTime),
            ("kinds_updated_at", SqlValue::DateTime),
        ];
        if shell {
            let mut requested = vec![
                ("requested_owner_id", SqlValue::I64(74)),
                ("requested_name", SqlValue::Text("custom-shell".into())),
                ("requested_namespace", SqlValue::Text("source-group".into())),
            ];
            requested.append(&mut row);
            row = requested;
        }
        (row.clone(), vec![row])
    }).await;
    let resolvers = wegent_access::permissions::EntityResolvers::public(fixture.mysql.clone());
    let timestamp = chrono::DateTime::from_timestamp(0, 0).unwrap().naive_utc();
    let team = KindRecord {
        id: 1,
        user_id: 75,
        kind: "Team".into(),
        name: "agent".into(),
        namespace: "source-group".into(),
        json: brz_mysql::Json(json!({"spec": {"members": [
            {"botRef": {"name": "bot", "namespace": "source-group"}, "prompt": "first"},
            {"botRef": {"name": "bot", "namespace": "source-group"}, "prompt": "second"}
        ]}})),
        is_active: 1,
        created_at: timestamp,
        updated_at: timestamp,
    };
    let kinds = KindStore {
        mysql: &fixture.mysql,
        redis: None::<&brz_redis::RedisService>,
    };

    let response = build_team_response(&fixture.mysql, None, &resolvers, &kinds, &team, 76)
        .await
        .unwrap();
    let rendered = serde_json::to_value(response).unwrap();

    assert_eq!(rendered["agent_type"], "claude");
    assert_eq!(rendered["bots"].as_array().unwrap().len(), 2);
    for (index, prompt) in ["first", "second"].iter().enumerate() {
        assert_eq!(rendered["bots"][index]["bot_prompt"], *prompt);
        assert_eq!(rendered["bots"][index]["bot"]["shell_type"], "ClaudeCode");
    }
    assert_eq!(
        fixture
            .queries()
            .iter()
            .filter(|sql| sql.starts_with("SELECT anon_1.owner_id"))
            .count(),
        1
    );
}

/// A public model bound by a public bot (owner 0) is still `public`; the
/// old `model.user_id == bot_owner` check mislabelled it as `user`.
#[tokio::test]
async fn team_bot_summary_marks_public_model_refs_as_public() {
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as SqlValue};
    use wegent_capabilities::kind_store::KindRecord;

    let fixture = MysqlRows::start_results(|sql| {
        if sql.contains("FROM users") {
            let row: Row = vec![
                ("users_id", SqlValue::I64(0)),
                ("users_user_name", SqlValue::Text("".into())),
                ("users_password_hash", SqlValue::Text(String::new())),
                ("users_email", SqlValue::Null),
                ("users_git_info", SqlValue::Text("{}".into())),
                ("users_is_active", SqlValue::I8(1)),
                ("users_role", SqlValue::Text("user".into())),
                ("users_auth_source", SqlValue::Text("".into())),
                ("users_preferences", SqlValue::Text("{}".into())),
                ("users_created_at", SqlValue::DateTime),
                ("users_updated_at", SqlValue::DateTime),
            ];
            return (row, Vec::new());
        }
        assert!(sql.contains("FROM kinds"), "unexpected query: {sql}");
        let row: Row = vec![
            ("kinds_id", SqlValue::I64(2)),
            ("kinds_user_id", SqlValue::I64(0)),
            ("kinds_kind", SqlValue::Text("Model".into())),
            ("kinds_name", SqlValue::Text("Seedance-2.6".into())),
            ("kinds_namespace", SqlValue::Text("default".into())),
            (
                "kinds_json",
                SqlValue::Text(
                    json!({
                        "spec": {
                            "protocol": "seedance",
                            "modelType": "video",
                            "modelConfig": {"env": {"model": "seedance", "model_id": "Doubao-Seedance-2.6-261215"}}
                        }
                    })
                    .to_string(),
                ),
            ),
            ("kinds_is_active", SqlValue::I8(1)),
            ("kinds_created_at", SqlValue::DateTime),
            ("kinds_updated_at", SqlValue::DateTime),
        ];
        (row.clone(), vec![row])
    })
    .await;
    let timestamp = chrono::DateTime::from_timestamp(0, 0).unwrap().naive_utc();
    let bot = KindRecord {
        id: 1,
        user_id: 0,
        kind: "Bot".into(),
        name: "生成视频".into(),
        namespace: "default".into(),
        json: brz_mysql::Json(json!({
            "spec": {"modelRef": {"name": "Seedance-2.6", "namespace": "default"}}
        })),
        is_active: 1,
        created_at: timestamp,
        updated_at: timestamp,
    };
    let kinds = KindStore {
        mysql: &fixture.mysql,
        redis: None::<&brz_redis::RedisService>,
    };

    let summary = build_bot_summary(&kinds, &bot, 0, "Chat".into())
        .await
        .unwrap();
    let config: Value = serde_json::from_str(summary.agent_config.get()).unwrap();
    assert_eq!(
        config,
        json!({"bind_model": "Seedance-2.6", "bind_model_type": "public"})
    );
}

/// The stored team placeholder (`model_dump(exclude_none=True)`) has no
/// entry for an unset locale; the response model re-serializes every
/// locale and device override, so they become explicit nulls.
#[test]
fn team_placeholder_serializes_unset_locales_as_null() {
    let placeholder = OpaqueJson::from(json!({"zh": "提示"}))
        .project::<TeamInputPlaceholder>()
        .expect("stored placeholder projects");
    assert_eq!(
        serde_json::to_value(placeholder).unwrap(),
        json!({"en": null, "zh": "提示", "mobile": null, "desktop": null})
    );
}

/// A device override is a nested locale pair that serializes both keys.
#[test]
fn team_placeholder_keeps_device_overrides() {
    let placeholder = OpaqueJson::from(json!({"mobile": {"zh": "手机"}, "desktop": {}}))
        .project::<TeamInputPlaceholder>()
        .expect("stored placeholder projects");
    assert_eq!(
        serde_json::to_value(placeholder).unwrap(),
        json!({
            "en": null,
            "zh": null,
            "mobile": {"en": null, "zh": "手机"},
            "desktop": {"en": null, "zh": null},
        })
    );
}

/// A stored `displayConfig` object is compacted to its non-null keys and then
/// re-serialized as `TeamDisplayConfig`, so an unset `show_final_answer_only`
/// is an explicit null instead of an absent key.
#[test]
fn team_display_config_serializes_unset_show_final_answer_only_as_null() {
    let from_empty = OpaqueJson::from(json!({}))
        .project::<TeamDisplayConfig>()
        .unwrap_or_default();
    assert_eq!(
        serde_json::to_value(from_empty).unwrap(),
        json!({"show_final_answer_only": null})
    );

    let unset_key = OpaqueJson::from(json!({"show_final_answer_only": null}))
        .project::<TeamDisplayConfig>()
        .unwrap_or_default();
    assert_eq!(
        serde_json::to_value(unset_key).unwrap(),
        json!({"show_final_answer_only": null})
    );

    let disabled = OpaqueJson::from(json!({"show_final_answer_only": false}))
        .project::<TeamDisplayConfig>()
        .unwrap_or_default();
    assert_eq!(
        serde_json::to_value(disabled).unwrap(),
        json!({"show_final_answer_only": false})
    );
}

/// A team without a stored placeholder serializes the field as null.
#[test]
fn missing_team_placeholder_serializes_null() {
    assert_eq!(
        serde_json::to_value(Option::<TeamInputPlaceholder>::None).unwrap(),
        Value::Null
    );
}

fn cached_with_preferences(raw: &str) -> Value {
    serde_json::to_value(render_cached_user(
        UserCacheDocument {
            id: 1,
            user_name: "user".into(),
            _password_hash: String::new(),
            email: None,
            git_info: None,
            is_active: true,
            role: "user".into(),
            auth_source: "test".into(),
            preferences: Some(raw.into()),
            created_at: None,
            updated_at: None,
        },
        wegent_backend_users::user_profile::UserViewExt::empty(),
    ))
    .unwrap()
}

#[test]
fn cached_user_response_materializes_git_info_defaults() {
    let document = serde_json::from_value::<UserCacheDocument>(json!({
        "id": 1001,
        "user_name": "lucy",
        "email": "lucy@example.invalid",
        "git_info": [{"git_domain": "git.example.invalid", "git_token": "t", "type": "gitlab"}],
        "is_active": true,
        "role": "user",
        "auth_source": "oidc",
        "preferences": "{}",
        "created_at": "2025-12-10T10:43:00",
        "updated_at": "2026-07-02T10:24:25"
    }))
    .unwrap();
    let view = serde_json::to_value(render_cached_user(
        document,
        wegent_backend_users::user_profile::UserViewExt::empty(),
    ))
    .unwrap();
    let entry = &view["git_info"][0];
    assert!(entry["auth_type"].is_null());
    assert!(entry["user_name"].is_null());
    assert_eq!(entry["git_login"], Value::Null);
}

/// `UserInDB.parse_preferences` keeps a stored value only when it parses to a
/// non-empty object. A falsy parse (`{}`, `[]`, `false`, `0`, `""`), a
/// non-mapping document, an unparseable one, and the `null` markers all
/// render `null`; recording `/api/tasks/908746360506865` stores the cached
/// document value `"{}"` and the source renders `"preferences": null`.
#[test]
fn cached_preferences_keep_only_non_empty_objects() {
    for raw in [
        "{}", "[]", "false", "0", "\"text\"", " null ", "", "null", "not json",
    ] {
        assert!(
            cached_with_preferences(raw)["preferences"].is_null(),
            "{raw}"
        );
    }
    assert!(cached_with_preferences(r#"{"send_key": "cmd_enter"}"#)["preferences"].is_object());
    assert!(cached_with_preferences(r#"{"runtime_configs": {}}"#)["preferences"].is_object());
}

/// `UserPreferences.composer_quick_phrases` is part of the schema, so the
/// key is always rendered: absent or stored null becomes an explicit
/// `null` (recording: the response carries the key with a null value while
/// the stored preferences JSON has no such key).
#[test]
fn cached_preferences_render_composer_quick_phrases_key() {
    let preferences =
        cached_with_preferences(r#"{"send_key": "cmd_enter"}"#)["preferences"].clone();
    assert_eq!(preferences["composer_quick_phrases"], Value::Null);
    assert_eq!(
        cached_with_preferences(r#"{"composer_quick_phrases": null}"#)["preferences"]["composer_quick_phrases"],
        Value::Null
    );

    let rendered = cached_with_preferences(
        r#"{"composer_quick_phrases": [
                {"id": "p1", "title": "Review", "content": "review this",
                 "mode": "plan", "attachmentPaths": ["/tmp/a.png"],
                 "createdAt": 1.5, "unknown": "dropped"}
            ]}"#,
    )["preferences"]["composer_quick_phrases"]
        .clone();
    assert_eq!(
        rendered,
        json!([{
            "id": "p1",
            "title": "Review",
            "content": "review this",
            "mode": "plan",
            "attachmentPaths": ["/tmp/a.png"],
            "createdAt": 1.5,
        }])
    );
}

/// `UserPreferences.quick_access` is re-rendered through
/// `QuickAccessPreference`, so `version` and `teams` always appear with
/// their schema defaults (recording: the stored object has no `version`
/// but the response renders `{"version": null, "teams": [252243]}`).
#[test]
fn cached_preferences_render_quick_access_defaults() {
    assert_eq!(
        cached_with_preferences(r#"{"quick_access": {"teams": [252243]}}"#)["preferences"]["quick_access"],
        json!({"version": null, "teams": [252243]})
    );
    assert_eq!(
        cached_with_preferences(r#"{"quick_access": {"version": 3, "extra": 1}}"#)["preferences"]["quick_access"],
        json!({"version": 3, "teams": []})
    );
    assert_eq!(
        cached_with_preferences(r#"{"quick_access": null}"#)["preferences"]["quick_access"],
        Value::Null
    );
    assert_eq!(
        cached_with_preferences(r#"{"send_key": "enter"}"#)["preferences"]["quick_access"],
        Value::Null
    );
}

fn context_with(context_type: &str, type_data: Value) -> ContextRow {
    ContextRow {
        subtask_contexts_id: 1,
        subtask_contexts_subtask_id: 7,
        subtask_contexts_context_type: context_type.to_owned(),
        subtask_contexts_name: Some("Selected Documents (2 files)".to_owned()),
        subtask_contexts_status: Some("ready".to_owned()),
        subtask_contexts_type_data: Some(brz_mysql::Json(OpaqueJson::from(type_data))),
    }
}

/// The current DTO includes artifact members, including null defaults.
#[test]
fn context_brief_includes_current_artifact_fields() {
    for kind in ["attachment", "knowledge_base"] {
        let brief = context_brief(&context_with(kind, json!({}))).unwrap();
        let value = serde_json::to_value(brief).unwrap();
        for field in ["remote_task_id", "remote_path", "modified_at", "sha256"] {
            assert_eq!(value.get(field), Some(&Value::Null), "{kind}.{field}");
        }
    }
}

/// Model conversion preserves the metadata used by artifact download cards.
#[test]
fn artifact_context_preserves_download_card_metadata() {
    let brief = context_brief(&context_with(
        "remote_workspace_artifact",
        json!({
            "task_id": 42,
            "relative_path": "outputs/report.pdf",
            "file_extension": ".pdf",
            "file_size": 10,
            "mime_type": "application/pdf",
            "modified_at": 123,
            "sha256": "a".repeat(64),
            "source": {"workspace_root": "/private/workspace"},
        }),
    ))
    .unwrap();

    let value = serde_json::to_value(brief).unwrap();

    assert_eq!(value["remote_task_id"], 42);
    assert_eq!(value["remote_path"], "outputs/report.pdf");
    assert_eq!(value["file_extension"], ".pdf");
    assert_eq!(value["file_size"], 10);
    assert_eq!(value["mime_type"], "application/pdf");
    assert_eq!(value["modified_at"], 123);
    assert_eq!(value["sha256"], "a".repeat(64));
    assert_eq!(value["task_id"], Value::Null);
    assert_eq!(value["task_updated_at"], Value::Null);
    assert!(value.get("source").is_none());
}

/// A conversation reference carries the referenced task identity; every other
/// context type leaves those fields null.
#[test]
fn conversation_context_exposes_reference_identity() {
    let row = context_with(
        "conversation",
        json!({"task_id": 42, "updated_at": "2026-10-20T19:15:03"}),
    );

    assert_eq!(conversation_task_id(&row), Some(42));
    let brief = context_brief(&row).unwrap();
    assert_eq!(brief.task_id.get(), "42");
    assert_eq!(brief.task_updated_at.get(), "\"2026-10-20T19:15:03\"");

    let attachment = context_with("attachment", json!({"task_id": 42}));
    assert_eq!(conversation_task_id(&attachment), None);
    assert_eq!(context_brief(&attachment).unwrap().task_id.get(), "null");
    assert_eq!(
        context_brief(&attachment).unwrap().task_updated_at.get(),
        "null"
    );
}

/// A viewer without access to the referenced task never receives its title.
#[test]
fn inaccessible_conversation_contexts_are_dropped() {
    let mut contexts = vec![
        context_with("conversation", json!({"task_id": 42})),
        context_with("conversation", json!({"task_id": 43})),
        context_with("attachment", json!({})),
    ];
    let accessible = std::collections::HashSet::from([42_i64]);

    retain_accessible_conversation_contexts(&mut contexts, &accessible);

    let ids: Vec<Option<i64>> = contexts.iter().map(conversation_task_id).collect();
    assert_eq!(ids, vec![Some(42), None]);
    assert_eq!(contexts.len(), 2);
}

/// `build_context_display_fields` renders `selected_documents` as
/// `len(document_ids)` and leaves the knowledge/attachment display fields
/// unset (recording: `{"document_count": 2, ...}` for a context with two
/// document ids and no `document_count` of its own).
#[test]
fn selected_documents_context_renders_document_id_count() {
    let brief = context_brief(&context_with(
        "selected_documents",
        json!({"document_ids": [11, 12], "document_count": 99}),
    ))
    .unwrap();
    assert_eq!(brief.document_count.get(), "2");
    assert_eq!(brief.knowledge_id.get(), "null");
    assert_eq!(brief.document_ids.get(), "null");

    // A non-list (or absent) `document_ids` counts as zero, like the
    // source's `isinstance(document_ids, list)` guard.
    assert_eq!(
        context_brief(&context_with(
            "selected_documents",
            json!({"document_ids": "11,12"})
        ))
        .unwrap()
        .document_count
        .get(),
        "0"
    );
    assert_eq!(
        context_brief(&context_with("selected_documents", json!({})))
            .unwrap()
            .document_count
            .get(),
        "0"
    );
}

/// The other context types keep their knowledge-base `document_count`
/// (the stored value, not a derived count).
#[test]
fn knowledge_base_context_keeps_stored_document_count() {
    let brief = context_brief(&context_with(
        "knowledge_base",
        json!({"document_ids": [11, 12], "document_count": 99}),
    ))
    .unwrap();
    assert_eq!(brief.document_count.get(), "99");
}

/// A public model without the whitelist switch stays selectable for every
/// user; an active `allowedUsers` list admits only the listed names, and an
/// unknown or missing user is denied (`is_public_model_allowed_for_user`).
#[test]
fn public_model_whitelist_admits_only_listed_users() {
    let open = json!({"spec": {"allowedUsers": ["someone-else"]}});
    assert!(public_model_admitted(&open, Some("wuding")));
    assert!(public_model_admitted(&open, None));

    let restricted = json!({"spec": {"allowedUsersEnabled": true, "allowedUsers": [" ziping6 "]}});
    assert!(public_model_admitted(&restricted, Some("ziping6")));
    assert!(!public_model_admitted(&restricted, Some("wuding")));
    assert!(!public_model_admitted(&restricted, None));
    assert!(!public_model_admitted(&restricted, Some("")));
}

fn context_row(context_type: &str) -> ContextRow {
    ContextRow {
        subtask_contexts_id: 1,
        subtask_contexts_subtask_id: 7,
        subtask_contexts_context_type: context_type.to_owned(),
        subtask_contexts_name: Some(String::new()),
        subtask_contexts_status: None,
        subtask_contexts_type_data: None,
    }
}

/// Every current Python context type converts without dropping DTO fields.
#[test]
fn current_context_types_convert() {
    for context_type in CONTEXT_TYPES {
        let row = context_row(context_type);
        let brief = context_brief(&row)
            .unwrap_or_else(|error| panic!("{context_type} should convert: {error}"));
        assert_eq!(brief.context_type, context_type);
        assert_eq!(
            serde_json::to_value(&brief).unwrap(),
            serde_json::to_value(context_brief_fields(&row)).unwrap()
        );
    }
}

/// Values outside the current Python enum must still fail conversion.
#[test]
fn unknown_context_type_raises_at_conversion() {
    for context_type in ["external_web_content", "table", "other"] {
        let error = context_brief(&context_row(context_type))
            .expect_err("an unknown context type must not convert");
        assert!(error.contains(context_type), "{error}");
    }
}

/// `convert_subtasks_to_dict` serializes each subtask's contexts during the
/// conversion, so one rejected context fails the whole conversion instead of
/// silently dropping the context or the subtask.
#[test]
fn subtask_conversion_fails_with_a_rejected_context() {
    let rejected = context_row("other");
    let subtask_row = || SubtaskRow {
        id: 7,
        user_id: 1,
        task_id: 2,
        team_id: None,
        title: None,
        bot_ids: json!([]).into(),
        role: "ASSISTANT".into(),
        executor_namespace: None,
        executor_name: None,
        prompt: None,
        message_id: 1,
        parent_id: None,
        status: "COMPLETED".into(),
        progress: 0,
        result: None,
        error_message: None,
        created_at: None,
        updated_at: None,
        completed_at: None,
        sender_type: None,
        sender_user_id: None,
        reply_to_subtask_id: None,
    };
    assert!(subtask_responses(&[subtask_row()], &[rejected], &[], &[]).is_err());

    let accepted = context_row("remote_workspace_artifact");
    let converted = subtask_responses(&[subtask_row()], &[accepted], &[], &[]).unwrap();
    assert_eq!(converted[0].contexts.len(), 1);
}

#[test]
fn subtask_list_uses_orm_defaults_for_attachment_properties() {
    let row = context_with(
        "attachment",
        json!({"file_size": 24, "mime_type":"image/png"}),
    );
    let item = serde_json::to_value(context_from_attributes(&row)).unwrap();
    assert_eq!(item["context_type"], "attachment");
    assert_eq!(item["file_size"], 24);
    assert_eq!(item["mime_type"], "image/png");
    assert_eq!(item["file_extension"], "");
    assert_eq!(item["knowledge_id"], 0);
    assert_eq!(item["document_count"], 0);
    assert_eq!(context_brief_fields(&row).knowledge_id.get(), "null");
}

#[test]
fn subtask_list_distinguishes_missing_attributes_from_null() {
    let row = context_with(
        "knowledge_base",
        json!({
            "knowledge_id": 42, "document_count": null, "document_ids": [1, 2]
        }),
    );
    let item = serde_json::to_value(context_from_attributes(&row)).unwrap();
    assert_eq!(item["knowledge_id"], 42);
    assert!(item["document_count"].is_null());
    assert!(item["document_ids"].is_null());
    assert_eq!(item["file_size"], 0);
    assert_eq!(item["mime_type"], "");
}
