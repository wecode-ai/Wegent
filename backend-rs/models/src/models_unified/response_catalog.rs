// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeSet;

use brz_mysql::{FromMysqlRow, Json, Mysql};
use brz_redis::Redis;
use serde_json::Value;

use super::models::{
    extract_model_info, is_codex_compatible_config, is_model_compatible_with_shell,
};

#[derive(FromMysqlRow)]
struct ModelCandidate {
    name: String,
    model: Json<Value>,
}

#[derive(Eq, Ord, PartialEq, PartialOrd)]
pub struct ShellFilter {
    shell_type: String,
    providers: Vec<String>,
}

impl ShellFilter {
    pub fn new(shell_type: &str, shell: &Value) -> Self {
        let shell_type = match shell_type.trim().to_ascii_lowercase().as_str() {
            "claudecode" => "ClaudeCode".to_owned(),
            "codex" => "Codex".to_owned(),
            "agno" => "Agno".to_owned(),
            "chat" => "Chat".to_owned(),
            _ => shell_type.trim().to_owned(),
        };
        let mut providers: Vec<_> = shell["spec"]["supportModel"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|provider| !provider.is_empty())
            .map(str::to_ascii_lowercase)
            .collect();
        providers.sort_unstable();
        providers.dedup();
        Self {
            shell_type,
            providers,
        }
    }

    fn accepts(&self, model: &super::models::ModelInfo, provider: Option<&str>) -> bool {
        let category = model.model_category_type.as_str();
        if matches!(category, "image" | "video") {
            return self.shell_type == "Chat";
        }
        is_model_compatible_with_shell(
            category,
            provider,
            &self.shell_type,
            &self.providers,
            &model.config,
        ) && (self.shell_type != "Codex"
            || provider == Some("openai")
            || is_codex_compatible_config(&model.config))
    }
}

/// Suggest visible models using the resolved Shells' compatibility rules.
/// The Responses creation path validates Bot overrides, bindings and execution config.
pub async fn list_candidates<M: Mysql + Sync, R: Redis>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &crate::permissions::EntityResolvers<R>,
    user: (i32, &str),
    namespace: &str,
    shells: &BTreeSet<ShellFilter>,
) -> anyhow::Result<Vec<String>> {
    if shells.is_empty() {
        return Ok(Vec::new());
    }
    let (user_id, user_name) = user;
    let mut group = None;
    if namespace != "default" {
        let roles = crate::permissions::effective_roles_for_names(
            mysql,
            resolvers,
            redis,
            i64::from(user_id),
            &[namespace.to_owned()],
            true,
        )
        .await?;
        if !roles.is_empty() {
            group = Some(namespace);
        }
    }
    let (sql, args) = catalog_query(user_id, user_name, group);
    let rows: Vec<ModelCandidate> = mysql.fetch_all(sql, args).await?;
    Ok(candidate_names(rows, shells))
}

fn candidate_names(rows: Vec<ModelCandidate>, shells: &BTreeSet<ShellFilter>) -> Vec<String> {
    rows.into_iter()
        .filter(|row| !row.name.is_empty() && !row.name.contains('#'))
        .filter_map(|row| {
            let spec = &row.model.0["spec"];
            if spec["modelType"]
                .as_str()
                .or_else(|| spec["modelConfig"]["modelType"].as_str())
                == Some("decision")
            {
                return None;
            }
            let model = extract_model_info(&row.model.0);
            let provider = model.provider.as_deref().map(str::to_ascii_lowercase);
            shells
                .iter()
                .any(|shell| shell.accepts(&model, provider.as_deref()))
                .then_some(row.name)
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn catalog_query(user_id: i32, user_name: &str, group: Option<&str>) -> (String, Vec<String>) {
    let active = "kinds.kind = 'Model' AND kinds.is_active = 1";
    let mut sql = format!(
        "SELECT kinds.name, {MODEL_METADATA} AS model FROM kinds \
         WHERE {active} AND kinds.namespace = 'default' AND kinds.user_id = ? \
         AND {CALLER_ALLOWLIST} \
         UNION ALL SELECT kinds.name, {MODEL_METADATA} AS model FROM kinds \
         WHERE {active} AND kinds.namespace = 'default' AND kinds.user_id = 0 \
         AND NOT (JSON_EXTRACT(kinds.json, '$.spec.isVisible') <=> CAST('false' AS JSON)) \
         AND {CALLER_ALLOWLIST} \
         AND NOT EXISTS (SELECT 1 FROM kinds AS earlier \
            WHERE earlier.name = kinds.name AND CAST(earlier.name AS BINARY) = CAST(kinds.name AS BINARY) \
              AND earlier.kind = 'Model' AND earlier.namespace = 'default' \
              AND earlier.user_id = 0 AND earlier.is_active = 1 AND earlier.id < kinds.id)"
    );
    let mut args = vec![
        user_id.to_string(),
        user_name.to_owned(),
        user_name.to_owned(),
    ];
    if let Some(group) = group {
        sql.push_str(&format!(
            " UNION ALL SELECT kinds.name, {MODEL_METADATA} AS model FROM kinds \
              WHERE {active} AND kinds.namespace = ? AND {CALLER_ALLOWLIST}"
        ));
        args.extend([group.to_owned(), user_name.to_owned()]);
    }
    let shared = format!(
        " UNION ALL SELECT kinds.name, {MODEL_METADATA} AS model FROM resource_members AS member \
         USE INDEX (idx_resource_members_entity_lookup, idx_resource_members_resource_status) \
         INNER JOIN kinds ON kinds.id = member.resource_id \
         WHERE {active} AND kinds.user_id != 0 AND member.resource_type = 'Model' \
         AND member.status = 'approved'"
    );
    sql.push_str(&format!(
        "{shared} AND member.entity_type = 'user' AND member.entity_id = ? AND {CALLER_ALLOWLIST}"
    ));
    args.extend([user_id.to_string(), user_name.to_owned()]);
    if let Some(group) = group {
        sql.push_str(&format!(
            "{shared} AND member.entity_type = 'namespace' AND member.entity_id = ( \
             SELECT CAST(id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci \
             FROM namespace WHERE name = ? AND is_active = 1) AND {CALLER_ALLOWLIST}"
        ));
        args.extend([group.to_owned(), user_name.to_owned()]);
    }
    (sql, args)
}

// Project compatibility metadata only. Provider credentials and the allowlist stay in MySQL.
const MODEL_METADATA: &str = "JSON_OBJECT('spec', JSON_OBJECT(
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

const CALLER_ALLOWLIST: &str = "(
    CASE WHEN JSON_EXTRACT(kinds.json, '$.spec.allowedUsersEnabled') <=> CAST('true' AS JSON)
    THEN EXISTS (
        SELECT 1 FROM JSON_TABLE(
            CASE WHEN JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.allowedUsers')) = 'ARRAY'
                THEN JSON_EXTRACT(kinds.json, '$.spec.allowedUsers')
                ELSE JSON_ARRAY() END,
            '$[*]' COLUMNS(position FOR ORDINALITY)
        ) AS allowed_user
        WHERE JSON_TYPE(JSON_EXTRACT(kinds.json, CONCAT('$.spec.allowedUsers[', allowed_user.position - 1, ']'))) = 'STRING'
          AND CAST(NULLIF(REGEXP_REPLACE(
              JSON_UNQUOTE(JSON_EXTRACT(kinds.json, CONCAT('$.spec.allowedUsers[', allowed_user.position - 1, ']'))),
              '^[[:space:]]+|[[:space:]]+$', ''
          ), '') AS BINARY) = CAST(? AS BINARY)
    ) ELSE TRUE END
)";

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn candidates_follow_shell_types_and_merge_model_names() {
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
            ]
        };
        let shell = |name| ShellFilter::new(name, &Value::Null);
        assert_eq!(
            candidate_names(models(), &BTreeSet::from([shell("cOdEx")])),
            ["chat-completions", "responses"],
        );
        assert_eq!(
            candidate_names(models(), &BTreeSet::from([shell("claudeCode")])),
            ["claude", "responses"],
        );
        assert_eq!(
            candidate_names(
                models(),
                &BTreeSet::from([shell("Codex"), shell("ClaudeCode")])
            ),
            ["chat-completions", "claude", "responses"],
        );
        let claude_only =
            ShellFilter::new("ClaudeCode", &json!({"spec": {"supportModel": ["claude"]}}));
        assert_eq!(
            candidate_names(models(), &BTreeSet::from([claude_only])),
            ["claude"],
        );
        assert!(
            candidate_names(models(), &BTreeSet::from([shell("Chat")]))
                .iter()
                .any(|name| name == "image")
        );
    }
}
