// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Compile the runtime from the original project-owned Team binding.
use super::{ApiResult, FastApiError, Value, internal_error, json, literal};
use crate::loop_item_executions::runner_eligibility::ChatAgentRow;
use brz_mysql::{FromMysqlRow, Json, Mysql};
use std::collections::HashMap;

#[derive(FromMysqlRow)]
struct Definition {
    id: i64,
    kind: String,
    name: String,
    user_id: i64,
    json: Json<Value>,
}

pub(super) fn runtime(shell: &Value) -> Option<&'static str> {
    match shell.as_str()? {
        "Codex" => Some("codex"),
        "ClaudeCode" => Some("claude_code"),
        "ACP" => Some("acp"),
        _ => None,
    }
}

// Resolve a group with a single lookup, even when its leader also occurs in members.
pub(super) async fn runtimes<'a>(
    mysql: &impl Mysql,
    project: i64,
    agents: impl IntoIterator<Item = &'a ChatAgentRow>,
) -> ApiResult<HashMap<String, &'static str>> {
    let mut bindings = HashMap::new();
    for agent in agents {
        let Some(meta) = agent.metadata.as_ref().map(|meta| &meta.0) else {
            continue;
        };
        if meta["runtime"] == "wegent"
            || meta.get("teamRef").is_none()
            || meta["routing_configuration_required"] == true
        {
            continue;
        }
        let owner = agent
            .created_by_user_id
            .ok_or_else(FastApiError::unhandled)?;
        let team = meta["teamRef"]
            .as_i64()
            .ok_or_else(FastApiError::unhandled)?;
        bindings.insert((owner, format!("agent-{}", agent.id)), (&agent.id, team));
    }
    if bindings.is_empty() {
        return Ok(HashMap::new());
    }
    let scope = bindings
        .keys()
        .map(|(owner, name)| format!("({owner},{})", literal(name)))
        .collect::<Vec<_>>()
        .join(",");
    let rows: Vec<Definition> = mysql.fetch_all(format!(
        "SELECT id, kind, name, user_id, json FROM kinds WHERE namespace='projects/{project}'          AND (user_id, name) IN ({scope}) AND is_active=1 AND kind IN ('Team','Bot','Shell','Ghost')"
    ), ()).await.map_err(internal_error)?;
    let mut groups = HashMap::new();
    for row in rows {
        groups
            .entry((row.user_id, row.name.clone()))
            .or_insert_with(Vec::new)
            .push(row);
    }
    bindings
        .into_iter()
        .map(|((owner, name), (agent, team))| {
            let rows = groups
                .remove(&(owner, name))
                .ok_or_else(FastApiError::unhandled)?;
            let selected =
                bound_runtime(project, agent, team, &rows).ok_or_else(FastApiError::unhandled)?;
            Ok((agent.clone(), selected))
        })
        .collect()
}

fn bound_runtime(
    project: i64,
    agent: &str,
    team: i64,
    rows: &[Definition],
) -> Option<&'static str> {
    if rows.len() != 4
        || rows
            .iter()
            .any(|r| r.json.0["metadata"]["migrationSource"] != agent)
    {
        return None;
    }
    let get = |kind: &str| rows.iter().find(|r| r.kind == kind);
    let reference =
        json!({"name":format!("agent-{agent}"),"namespace":format!("projects/{project}")});
    let saved = get("Team")?;
    let bot = &get("Bot")?.json.0["spec"];
    let ghost = &get("Ghost")?.json.0["spec"];
    if saved.id != team
        || saved.json.0["spec"]["members"] != json!([{"botRef":reference}])
        || bot["ghostRef"] != reference
        || bot["shellRef"] != reference
        || ["systemPrompt", "mcpServers", "plugins"]
            .iter()
            .any(|key| ghost.get(*key).is_none())
    {
        return None;
    }
    runtime(&get("Shell")?.json.0["spec"]["shellType"])
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_runtime_requires_the_original_team_and_local_dependencies() {
        let reference = json!({"name":"agent-5","namespace":"projects/1"});
        let mut rows = [
            ("Team", json!({"members":[{"botRef":reference}]})),
            ("Bot", json!({"ghostRef":reference,"shellRef":reference})),
            ("Shell", json!({"shellType":"ACP"})),
            (
                "Ghost",
                json!({"systemPrompt":"","plugins":[],"mcpServers":{}}),
            ),
        ]
        .map(|(kind, spec)| Definition {
            id: 11,
            kind: kind.into(),
            name: "agent-5".into(),
            user_id: 3,
            json: Json(json!({"metadata":{"migrationSource":"5"},"spec":spec})),
        });
        assert_eq!(bound_runtime(1, "5", 11, &rows), Some("acp"));
        assert_eq!(bound_runtime(1, "5", 12, &rows), None);
        rows[1].json.0["spec"]["shellRef"]["namespace"] = json!("projects/2");
        assert_eq!(bound_runtime(1, "5", 11, &rows), None);
    }
}
