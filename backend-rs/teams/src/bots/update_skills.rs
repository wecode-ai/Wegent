// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! SkillBindingPolicy for explicitly selected Bot skills.
use super::update::{bad, db};
use crate::{TeamsState, http_compat::FastApiError, sql_support::quote_sql_literal};
use brz_mysql::{FromMysqlRow, Json};
use serde_json::{Value, json};
use wegent_access::permissions::check_group_permission_for_names;
use wegent_python_compat::py_set_order::SetOrder;
use wegent_resource_store::owned_kind::{KIND_COLUMNS, OwnedKindRow};

async fn reporter(state: &TeamsState, user: i64, group: &str) -> Result<bool, FastApiError> {
    let roles = check_group_permission_for_names(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        user,
        &[group.to_owned()],
        "Reporter",
    )
    .await
    .map_err(db)?;
    Ok(roles.get(group) == Some(&true))
}

fn binding_ids(rows: Vec<OwnedKindRow>, kind: &str, target: &str) -> Vec<i64> {
    rows.into_iter()
        .filter_map(|row| {
            let spec = &row.json.0["spec"];
            if spec["targetType"] != kind || spec["targetId"] != target {
                return None;
            }
            let r = &spec["skillRef"];
            let id = r.get("skillId").or_else(|| r.get("skill_id"))?;
            id.as_i64().or_else(|| id.as_str()?.parse().ok())
        })
        .collect()
}

fn ids(values: impl IntoIterator<Item = i64>) -> String {
    values
        .into_iter()
        .collect::<SetOrder>()
        .order()
        .iter()
        .map(i64::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

async fn defaults(state: &TeamsState, user: i64) -> Result<String, FastApiError> {
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = ? \
        AND kinds.kind = 'SkillBinding' AND kinds.namespace = 'default' \
        AND kinds.is_active = true ORDER BY kinds.created_at DESC"
    );
    let rows = state
        .mysql
        .fetch_all(sql.as_str(), (user,))
        .await
        .map_err(db)?;
    let bound = binding_ids(rows, "user", &format!("user:{user}"));
    if bound.is_empty() {
        return Ok(String::new());
    }
    let ordered = bound.iter().copied().collect::<SetOrder>().order();
    let rows = wegent_capabilities::skill_access::fetch(&state.mysql, ordered)
        .await
        .map_err(db)?;
    let mut allowed = Vec::new();
    let mut groups = Vec::new();
    for row in rows {
        if row.direct_access(user) {
            allowed.push(row.kinds_id)
        } else if row.kinds_namespace != "default" {
            groups.push((row.kinds_namespace, row.kinds_id))
        }
    }
    groups.sort();
    for chunk in groups.chunk_by(|a, b| a.0 == b.0) {
        if reporter(state, user, &chunk[0].0).await? {
            allowed.extend(chunk.iter().map(|x| x.1))
        }
    }
    Ok(ids(bound.into_iter().filter(|id| allowed.contains(id))))
}

async fn group_ids(state: &TeamsState, user: i64, group: &str) -> Result<String, FastApiError> {
    if !reporter(state, user, group).await? {
        return Ok(String::new());
    }
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'SkillBinding' AND kinds.namespace IN (?) AND kinds.is_active = 1"
    );
    let rows = state
        .mysql
        .fetch_all(sql.as_str(), (group,))
        .await
        .map_err(db)?;
    let bound = ids(binding_ids(rows, "group", group));
    if bound.is_empty() {
        return Ok(bound);
    }
    #[derive(FromMysqlRow)]
    struct Active {
        kinds_id: i64,
    }
    let sql = format!(
        "SELECT kinds.id AS kinds_id FROM kinds WHERE kinds.id IN ({bound}) AND kinds.kind = 'Skill' AND kinds.is_active = 1"
    );
    let rows: Vec<Active> = state.mysql.fetch_all(sql.as_str(), ()).await.map_err(db)?;
    Ok(ids(rows.into_iter().map(|r| r.kinds_id)))
}

fn installed(ids: &str) -> String {
    if ids.is_empty() {
        "kinds.id IN (NULL) AND (1 != 1)".into()
    } else {
        format!("kinds.id IN ({ids})")
    }
}

struct Policy {
    permission: String,
    lookup: Vec<String>,
}

async fn policy(
    state: &TeamsState,
    user: i64,
    ns: &str,
    targets: &[String],
) -> Result<Policy, FastApiError> {
    let mut groups = Vec::new();
    for group in targets
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && *s != "default")
    {
        if !groups.contains(&group) {
            if !reporter(state, user, group).await? {
                return Err(FastApiError::forbidden(format!(
                    "Group access denied: {group}"
                )));
            }
            groups.push(group);
        }
    }
    let default_ids = installed(&defaults(state, user).await?);
    let lookup_ns = groups.first().copied().unwrap_or(ns);
    let mut lookup = vec![format!(
        "kinds.user_id = {user} AND kinds.namespace = 'default'"
    )];
    let mut predicate = format!(
        "kinds.user_id = 0 OR kinds.user_id = {user} AND kinds.namespace = 'default' OR {}",
        default_ids
    );
    let mut clauses = Vec::new();
    for group in std::iter::once(ns).chain(groups.iter().copied()) {
        if group == "default" || clauses.iter().any(|(name, _)| *name == group) {
            continue;
        }
        let bound = group_ids(state, user, group).await?;
        if group == lookup_ns {
            lookup.push(format!("kinds.namespace = {}", quote_sql_literal(group)));
            lookup.push(installed(&bound));
        }
        let clause = format!(
            "kinds.namespace = {} OR {}",
            quote_sql_literal(group),
            installed(&bound)
        );
        if group == ns {
            predicate.push_str(&format!(" OR {clause}"))
        }
        clauses.push((group, clause));
    }
    let target_clauses = groups
        .iter()
        .map(|group| {
            let clause = &clauses.iter().find(|(name, _)| name == group).unwrap().1;
            if groups.len() > 1 {
                format!("({clause})")
            } else {
                clause.clone()
            }
        })
        .collect::<Vec<_>>();
    if !target_clauses.is_empty() {
        predicate.push_str(&format!(" OR {}", target_clauses.join(" AND ")))
    }
    lookup.push(default_ids);
    lookup.push("kinds.user_id = 0 AND kinds.namespace = 'default'".into());
    Ok(Policy {
        permission: predicate,
        lookup,
    })
}

#[derive(FromMysqlRow)]
struct Selected {
    kinds_id: i64,
    kinds_name: String,
    kinds_user_id: i64,
    kinds_namespace: String,
    kinds_json: Json<Value>,
    anon_1: i64,
}

impl Selected {
    fn metadata(self) -> Value {
        let spec = &self.kinds_json.0["spec"];
        let hash = self.kinds_json.0["status"]["fileHash"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| format!("sha256:{s}"));
        let mut shells = spec["bindShells"].as_array().cloned().unwrap_or_default();
        if self.kinds_user_id == 0
            && self.kinds_namespace == "default"
            && self.kinds_name == "interactive"
            && shells.contains(&json!("ClaudeCode"))
            && !shells.contains(&json!("Codex"))
            && spec["mcpServers"]
                .get("wegent-interactive-form-question")
                .is_some()
        {
            shells.push(json!("Codex"))
        }
        json!({"skill_id":self.kinds_id,"namespace":self.kinds_namespace,"is_public":self.kinds_user_id==0,"content_hash":hash,"bind_shells":(!shells.is_empty()).then_some(shells)})
    }
}

pub(super) fn retained_refs(spec: &Value, shared_edit: bool) -> Value {
    let mut refs = json!({});
    if shared_edit && let Some(names) = spec["skills"].as_array() {
        for name in names.iter().filter_map(Value::as_str) {
            if let Some(reference) = spec["skill_refs"].get(name) {
                refs[name] = reference.clone();
            }
        }
    }
    refs
}

fn is_retained(row: &Selected, retained: &Value) -> bool {
    let previous = &retained[&row.kinds_name];
    previous["skill_id"] == row.kinds_id
        && previous["namespace"].as_str().unwrap_or("default") == row.kinds_namespace
}

// Resolve name-only selections in the adapter's precedence order. Keep the
// full permission predicate separate, since all target groups must allow binding.
async fn by_name(
    mysql: &brz_mysql::MysqlService,
    policy: &Policy,
    names: &[&str],
) -> Result<std::collections::HashMap<String, Selected>, FastApiError> {
    let mut found = std::collections::HashMap::new();
    if names.is_empty() {
        return Ok(found);
    }
    let rank = policy
        .lookup
        .iter()
        .enumerate()
        .map(|(n, p)| format!("WHEN {p} THEN {n}"))
        .collect::<Vec<_>>()
        .join(" ");
    let sql = format!(
        "SELECT {KIND_COLUMNS}, {} AS anon_1 FROM kinds WHERE kinds.kind = 'Skill' AND kinds.is_active = true AND kinds.name IN ({}) AND ({}) ORDER BY CASE {rank} END, kinds.id",
        policy.permission,
        crate::sql_support::placeholders(names.len()),
        policy.lookup.join(" OR ")
    );
    let rows: Vec<Selected> = mysql.fetch_all(sql, names.to_vec()).await.map_err(db)?;
    for row in rows {
        found.entry(row.kinds_name.clone()).or_insert(row);
    }
    let missing = names
        .iter()
        .copied()
        .filter(|name| !found.contains_key(*name))
        .collect::<Vec<_>>();
    if !missing.is_empty() {
        return Err(bad(format!(
            "The following Skills do not exist: {}",
            missing.join(", ")
        )));
    }
    Ok(found)
}

pub(super) async fn resolve(
    state: &TeamsState,
    user: i64,
    ns: &str,
    targets: &[String],
    names: &[String],
    refs: &Value,
    retained: &Value,
) -> Result<Value, FastApiError> {
    if names.is_empty() {
        return Ok(Value::Null);
    }
    if let Some(map) = refs.as_object() {
        let mut unknown = map
            .keys()
            .filter(|name| !names.contains(name))
            .cloned()
            .collect::<Vec<_>>();
        unknown.sort();
        if !unknown.is_empty() {
            return Err(bad(format!(
                "Unknown skill_refs keys: {}",
                unknown.join(", ")
            )));
        }
    }
    let policy = policy(state, user, ns, targets).await?;
    let filter = &policy.permission;
    let mut seen = std::collections::HashSet::new();
    let missing = names
        .iter()
        .map(String::as_str)
        .filter(|name| {
            refs.get(*name).is_none() && retained.get(*name).is_none() && seen.insert(*name)
        })
        .collect::<Vec<_>>();
    let mut found = by_name(&state.mysql, &policy, &missing).await?;
    let sql = format!(
        "SELECT {KIND_COLUMNS}, {filter} AS anon_1 FROM kinds WHERE kinds.id = ? AND kinds.kind = 'Skill' AND kinds.is_active = true LIMIT 1"
    );
    let mut result = json!({});
    for name in names {
        if result.get(name).is_some() {
            continue;
        }
        let row = if let Some(row) = found.remove(name) {
            row
        } else {
            let id = refs.get(name).unwrap_or(&retained[name])["skill_id"]
                .as_i64()
                .ok_or_else(|| bad(format!("Missing skill reference for '{name}'")))?;
            let row: Selected = state
                .mysql
                .fetch_optional(sql.as_str(), (id,))
                .await
                .map_err(db)?
                .ok_or_else(|| {
                    bad(format!(
                        "Invalid skill reference for '{name}': skill_id {id} not found"
                    ))
                })?;
            if row.kinds_name != *name {
                return Err(bad(format!(
                    "Invalid skill reference for '{name}': name does not match skill_id {id}"
                )));
            }
            row
        };
        if row.anon_1 == 0 && !is_retained(&row, retained) {
            return Err(FastApiError::forbidden(format!(
                "Permission denied for skill '{name}'"
            )));
        }
        result[name] = row.metadata();
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn name_only_skill_lookup_prefers_the_personal_row_and_reports_missing_names() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};
        let database = MysqlRows::start_results(|sql| {
            assert!(sql.contains(
                "ORDER BY CASE WHEN kinds.user_id = 7 THEN 0 WHEN kinds.user_id = 0 THEN 1 END"
            ));
            let row = |id, owner| {
                vec![
                    ("kinds_id", I64(id)),
                    ("kinds_user_id", I64(owner)),
                    ("kinds_name", Text("sandbox".into())),
                    ("kinds_namespace", Text("default".into())),
                    ("kinds_json", Text("{}".into())),
                    ("anon_1", I64(1)),
                ]
            };
            (row(11, 7), vec![row(11, 7), row(1, 0)])
        })
        .await;
        let policy = Policy {
            permission: "true".into(),
            lookup: vec!["kinds.user_id = 7".into(), "kinds.user_id = 0".into()],
        };
        let result = by_name(&database.mysql, &policy, &["sandbox"])
            .await
            .unwrap();
        assert_eq!(result["sandbox"].kinds_id, 11);
        let error = by_name(&database.mysql, &policy, &["sandbox", "other"])
            .await
            .err()
            .unwrap();
        assert_eq!(error.status(), brz_http_server::StatusCode::BAD_REQUEST);
    }

    #[test]
    fn permission_lists_use_python_integer_set_order() {
        assert_eq!(ids([11, 17, 20, 11, 8]), "8, 17, 11, 20");
    }
    #[test]
    fn skill_reference_comes_from_authorized_database_record() {
        let skill = Selected {
            kinds_id: 11,
            kinds_name: "write".into(),
            kinds_user_id: 33,
            kinds_namespace: "team".into(),
            kinds_json: Json(
                json!({"status":{"fileHash":"ab"},"spec":{"bindShells":["ClaudeCode"]}}),
            ),
            anon_1: 1,
        };
        let spec = json!({"skills":["write"], "skill_refs":{"write":{"skill_id":11,"namespace":"team"},"other":{"skill_id":2}}});
        let retained = retained_refs(&spec, true);
        assert!(is_retained(&skill, &retained));
        assert!(retained.get("other").is_none());
        assert!(!is_retained(&skill, &retained_refs(&spec, false)));
        assert!(!is_retained(
            &skill,
            &json!({"write":{"skill_id":11,"namespace":"default"}})
        ));
        assert_eq!(
            skill.metadata(),
            json!({"skill_id":11,"namespace":"team","is_public":false,"content_hash":"sha256:ab","bind_shells":["ClaudeCode"]})
        );
    }
}
