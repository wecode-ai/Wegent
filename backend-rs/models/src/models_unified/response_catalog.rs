// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeSet;
use std::{future::poll_fn, pin::Pin};

use brz_http_server::Stream;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult};
use serde_json::Value;

use super::models::{
    extract_model_info, is_codex_compatible_config, is_model_compatible_with_shell,
};

#[derive(FromMysqlRow)]
struct ModelCandidate {
    name: String,
    model: Json<Value>,
}

fn matches_shell(model: &super::models::ModelInfo, shell_type: &str) -> bool {
    let category = model.model_category_type.as_str();
    if matches!(category, "image" | "video") {
        return shell_type == "Chat";
    }
    let provider = model.provider.as_deref().map(str::to_ascii_lowercase);
    let provider = provider.as_deref();
    // The built-in Chat shell limits its language-model providers.
    if shell_type == "Chat" && !matches!(provider, Some("claude" | "openai" | "gemini")) {
        return false;
    }
    is_model_compatible_with_shell(category, provider, shell_type, &[], &model.config)
        && (shell_type != "Codex"
            || provider == Some("openai")
            || is_codex_compatible_config(&model.config))
}

/// Suggest visible models for a Shell type. Responses creation validates execution.
pub async fn list_candidates<M: Mysql>(
    mysql: &M,
    user_id: i32,
    user_name: &str,
    shell_type: &str,
) -> anyhow::Result<Vec<String>> {
    let mut rows = candidate_rows(mysql, user_id, shell_type);
    let mut names = BTreeSet::new();
    while let Some(row) = poll_fn(|cx| rows.as_mut().poll_next(cx)).await {
        if let Some(name) = candidate_name(row?, user_name, shell_type) {
            names.insert(name);
        }
    }
    Ok(names.into_iter().collect())
}

fn candidate_rows<'a, M: Mysql>(
    mysql: &'a M,
    user_id: i32,
    shell_type: &str,
) -> Pin<Box<dyn Stream<Item = MysqlResult<ModelCandidate>> + Send + 'a>> {
    Box::pin(mysql.fetch(catalog_query(shell_type), (user_id, user_id.to_string())))
}

fn candidate_name(row: ModelCandidate, user_name: &str, shell_type: &str) -> Option<String> {
    if row.name.is_empty() || row.name.contains('#') {
        return None;
    }
    let spec = &row.model.0["spec"];
    let category = spec["modelType"]
        .as_str()
        .or_else(|| spec["modelConfig"]["modelType"].as_str())
        .unwrap_or("llm");
    if category == "decision" || (shell_type == "Codex" && category != "llm") {
        return None;
    }
    let model = extract_model_info(&row.model.0);
    (matches_shell(&model, shell_type) && allowlist_matches(&row.model.0, user_name))
        .then_some(row.name)
}

fn allowlist_matches(candidate: &Value, user_name: &str) -> bool {
    match &candidate["allowedUsers"] {
        Value::Null => true,
        Value::Array(names) if !user_name.is_empty() => names
            .iter()
            .filter_map(Value::as_str)
            .any(|name| name.trim() == user_name),
        _ => false,
    }
}

fn catalog_query(shell_type: &str) -> String {
    let active = "kinds.kind = 'Model' AND kinds.is_active = 1";
    let incompatible = match shell_type {
        "Codex" => "<> 'llm'",
        "Chat" => "= 'decision'",
        _ => "IN ('decision', 'image', 'video')",
    };
    let eligible = format!("NOT ({MODEL_CATEGORY} {incompatible})");
    format!(
        "SELECT kinds.name, {MODEL_METADATA} AS model FROM kinds \
         WHERE {active} AND kinds.namespace = 'default' AND kinds.user_id = ? \
         AND {eligible} \
         UNION ALL SELECT kinds.name, {MODEL_METADATA} AS model FROM ( \
             SELECT MIN(kinds.id) AS id FROM kinds \
             WHERE {active} AND kinds.namespace = 'default' AND kinds.user_id = 0 \
             GROUP BY CAST(kinds.name AS BINARY) \
         ) AS public_model INNER JOIN kinds ON kinds.id = public_model.id \
         WHERE NOT (JSON_EXTRACT(kinds.json, '$.spec.isVisible') <=> CAST('false' AS JSON)) \
         AND {eligible} \
         UNION ALL SELECT kinds.name, {MODEL_METADATA} AS model FROM resource_members AS member \
         USE INDEX (idx_resource_members_entity_lookup, idx_resource_members_resource_status) \
         INNER JOIN kinds ON kinds.id = member.resource_id \
         WHERE {active} AND kinds.user_id != 0 AND member.resource_type = 'Model' \
         AND member.status = 'approved' \
         AND member.entity_type = 'user' AND member.entity_id = ? AND {eligible}"
    )
}

// Project metadata and active allowlists only. Null means disabled; an empty list denies access.
const MODEL_METADATA: &str = "JSON_OBJECT(
    'allowedUsers', CASE
        WHEN JSON_EXTRACT(kinds.json, '$.spec.allowedUsersEnabled') <=> CAST('true' AS JSON)
            THEN CASE WHEN JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.allowedUsers')) = 'ARRAY'
                THEN JSON_EXTRACT(kinds.json, '$.spec.allowedUsers')
                ELSE JSON_ARRAY() END
        ELSE CAST('null' AS JSON)
    END,
    'spec', JSON_OBJECT(
    'modelType', JSON_EXTRACT(kinds.json, '$.spec.modelType'),
    'protocol', JSON_EXTRACT(kinds.json, '$.spec.protocol'),
    'apiFormat', JSON_EXTRACT(kinds.json, '$.spec.apiFormat'),
    'modelConfig', JSON_OBJECT(
        'modelType', JSON_EXTRACT(kinds.json, '$.spec.modelConfig.modelType'),
        'protocol', JSON_EXTRACT(kinds.json, '$.spec.modelConfig.protocol'),
        'apiFormat', JSON_EXTRACT(kinds.json, '$.spec.modelConfig.apiFormat'),
        'wire_api', JSON_EXTRACT(kinds.json, '$.spec.modelConfig.wire_api'),
        'env', JSON_OBJECT('model', JSON_EXTRACT(kinds.json, '$.spec.modelConfig.env.model'))
    )
))";

// Match the Rust category field precedence and compare without database collation.
const MODEL_CATEGORY: &str = "CAST(CASE
    WHEN JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.modelType')) = 'STRING'
        THEN JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.modelType'))
    WHEN JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.modelConfig.modelType')) = 'STRING'
        THEN JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.modelConfig.modelType'))
    ELSE 'llm'
END AS BINARY)";

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn candidate_names(
        rows: Vec<ModelCandidate>,
        user_name: &str,
        shell_type: &str,
    ) -> Vec<String> {
        rows.into_iter()
            .filter_map(|row| candidate_name(row, user_name, shell_type))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    #[test]
    fn candidates_follow_shell_type_and_deduplicate_model_names() {
        let model = |name: &str, category, provider, protocol| ModelCandidate {
            name: name.to_owned(),
            model: Json(json!({"spec": {
                "modelType": category,
                "protocol": protocol,
                "modelConfig": {"env": {"model": provider}}
            }})),
        };
        let models = || {
            vec![
                model("claude", "llm", "claude", "anthropic"),
                model("responses", "llm", "OpenAI", "openai-responses"),
                model("responses", "llm", "openai", "openai-responses"),
                model("chat-completions", "llm", "openai", "openai-chat"),
                model("image", "image", "openai", "gpt-image"),
                model("decision", "decision", "openai", "openai-responses"),
                model("vectors", "embedding", "openai", "openai-responses"),
                model("speech", "tts", "openai", "openai-responses"),
                model("transcription", "stt", "openai", "openai-responses"),
            ]
        };
        assert_eq!(
            candidate_names(models(), "alice", "Codex"),
            ["chat-completions", "responses"]
        );
        assert_eq!(
            candidate_names(models(), "alice", "ClaudeCode"),
            ["claude", "responses", "speech", "transcription", "vectors"]
        );
        assert!(candidate_names(Vec::new(), "alice", "Codex").is_empty());
        assert!(
            candidate_names(models(), "alice", "Chat")
                .iter()
                .any(|name| name == "image")
        );
    }

    #[test]
    fn codex_uses_legacy_category_fallback() {
        let row = |name: &str, spec| ModelCandidate {
            name: name.to_owned(),
            model: Json(json!({"spec": spec})),
        };
        let rows = vec![
            row(
                "default-llm",
                json!({"modelConfig": {"env": {"model": "openai"}}}),
            ),
            row(
                "nested-embedding",
                json!({"modelType": null, "modelConfig": {
                    "modelType": "embedding", "env": {"model": "openai"}
                }}),
            ),
        ];
        assert_eq!(candidate_names(rows, "alice", "Codex"), ["default-llm"]);
    }

    #[test]
    fn candidates_require_exact_caller_membership_when_allowlisted() {
        let model = |name: &str, allowed_users| ModelCandidate {
            name: name.to_owned(),
            model: Json(json!({
                "spec": {"modelConfig": {"env": {"model": "openai"}}},
                "allowedUsers": allowed_users,
            })),
        };
        let rows = vec![
            model("unrestricted", Value::Null),
            model("allowed", json!([42, null, " alice "])),
            model("wrong-case", json!(["Alice"])),
            model("empty", json!([])),
            model("malformed", json!("alice")),
        ];
        assert_eq!(
            candidate_names(rows, "alice", "Codex"),
            ["allowed", "unrestricted"]
        );
    }
}
