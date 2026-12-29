// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `skill_binding_service` access rules for the resource-library listings.
//!
//! Port of `app.services.skill_binding_service`: the user's default bindings,
//! the Skill ids they resolve to, and the per-Skill access check the listing
//! projection runs (`list_user_default_skill_ids`, `_is_personally_installed`,
//! `can_user_access_skill`).

use brz_mysql::{Mysql, MysqlResult};

use crate::skills::skills_unified::effective_role_in_group;
use brz_collections::BrzHashSet;
use wegent_access::group_membership::ErpContext;

use super::models::{JsonScalar, KindPayload, scalar_to_int};
use super::repository::{
    KindPayloadRow, KindRow, fetch_user_default_binding, fetch_user_default_bindings,
    has_resource_reference, has_team_member,
};
use super::service::Source;

/// `REFERENCE_KINDS` (`app.services.capability_reference_service`).
const REFERENCE_KINDS: [&str; 4] = ["Model", "Shell", "Retriever", "Template"];

/// `_is_personally_installed`.
pub(super) async fn is_personally_installed<M>(
    mysql: &M,
    erp: &ErpContext<'_, impl brz_redis::Redis>,
    source: &Source<'_>,
    user_id: i64,
) -> MysqlResult<bool>
where
    M: Mysql,
{
    if source.kind == "Skill" {
        let installed = user_default_skill_ids(mysql, erp, user_id).await?;
        return Ok(installed.contains(&source.id));
    }
    if REFERENCE_KINDS.contains(&source.kind) {
        if source.user_id == 0
            || (source.kind == "Template"
                && source.namespace == "default"
                && source.user_id == user_id)
        {
            return Ok(true);
        }
        return has_resource_reference(mysql, source.kind, source.id, user_id).await;
    }
    if source.user_id == 0 || (source.namespace == "default" && source.user_id == user_id) {
        return Ok(true);
    }
    has_team_member(mysql, source.id, user_id).await
}

/// `skill_binding_service.list_user_default_skill_ids`.
///
/// The source returns `set[int]`, and `list_public` renders it straight into
/// `Kind.id.notin_(...)`, so the statement's id list follows CPython's set
/// slot order rather than the binding insertion order.
pub(crate) async fn user_default_skill_ids<M>(
    mysql: &M,
    erp: &ErpContext<'_, impl brz_redis::Redis>,
    user_id: i64,
) -> MysqlResult<Vec<i64>>
where
    M: Mysql,
{
    let bindings = accessible_bindings(mysql, erp, user_id).await?;
    Ok(binding_ids(bindings))
}

pub(crate) async fn default_skill_ids_for_user(
    state: &crate::ResourceLibraryState,
    user_id: i64,
) -> MysqlResult<Vec<i64>> {
    let bindings = filter_bindings(
        &state.mysql,
        user_id,
        GroupAccess::Registered(&state.entity_resolvers, state.redis.as_ref()),
        None,
    )
    .await?;
    Ok(binding_ids(bindings))
}

fn binding_ids(bindings: Vec<(KindRow, i64)>) -> Vec<i64> {
    bindings
        .into_iter()
        .map(|(_, id)| id)
        .collect::<BrzHashSet<_>>()
        .into_iter()
        .collect()
}

/// Preserve binding order and duplicates, authorizing each Skill once.
pub(crate) async fn accessible_bindings(
    mysql: &impl Mysql,
    erp: &ErpContext<'_, impl brz_redis::Redis>,
    user_id: i64,
) -> MysqlResult<Vec<(KindRow, i64)>> {
    filter_bindings(mysql, user_id, GroupAccess::Directory(erp), None).await
}

pub(crate) async fn accessible_binding_for_skill(
    state: &crate::ResourceLibraryState,
    user_id: i64,
    skill_id: i64,
) -> MysqlResult<Option<(KindRow, i64)>> {
    Ok(filter_bindings(
        &state.mysql,
        user_id,
        GroupAccess::Registered(&state.entity_resolvers, state.redis.as_ref()),
        Some(skill_id),
    )
    .await?
    .pop())
}

enum GroupAccess<'a, R: brz_redis::Redis> {
    Registered(&'a crate::permissions::EntityResolvers<R>, Option<&'a R>),
    Directory(&'a ErpContext<'a, R>),
}

async fn filter_bindings<R: brz_redis::Redis>(
    mysql: &impl Mysql,
    user_id: i64,
    access: GroupAccess<'_, R>,
    skill_id: Option<i64>,
) -> MysqlResult<Vec<(KindRow, i64)>> {
    let target = format!("user:{user_id}");
    let rows = match skill_id {
        Some(id) => fetch_user_default_binding(mysql, user_id, id)
            .await?
            .into_iter()
            .collect(),
        None => fetch_user_default_bindings(mysql, user_id).await?,
    };
    let mut bindings = rows
        .into_iter()
        .filter_map(|row| {
            let payload = row.payload()?;
            if !is_user_default_binding(payload, &target) {
                return None;
            }
            let id = extract_skill_id(payload)?;
            skill_id
                .is_none_or(|requested| requested == id)
                .then_some((row, id))
        })
        .collect::<Vec<_>>();
    let ids = bindings
        .iter()
        .map(|(_, id)| *id)
        .collect::<BrzHashSet<_>>();
    let skills = wegent_capabilities::skill_access::fetch(mysql, ids).await?;
    let mut allowed = BrzHashSet::new();
    let mut groups = std::collections::BTreeMap::<String, Vec<i64>>::new();
    for skill in skills {
        if skill.direct_access(user_id) {
            allowed.insert(skill.kinds_id);
        } else if skill.kinds_namespace != "default" {
            groups
                .entry(skill.kinds_namespace)
                .or_default()
                .push(skill.kinds_id);
        }
    }
    // Python resolves distinct namespaces in sorted order.
    for (name, ids) in groups {
        let allowed_group = match access {
            GroupAccess::Registered(resolvers, redis) => {
                crate::permissions::check_group_permission_for_names(
                    mysql,
                    resolvers,
                    redis,
                    user_id,
                    std::slice::from_ref(&name),
                    "Reporter",
                )
                .await?
                .get(&name)
                .copied()
                .unwrap_or(false)
            }
            GroupAccess::Directory(erp) => effective_role_in_group(
                mysql,
                erp,
                i32::try_from(user_id).unwrap_or(i32::MAX),
                &name,
            )
            .await?
            .as_deref()
            .is_some_and(has_reporter_permission),
        };
        if allowed_group {
            for id in ids {
                allowed.insert(id);
            }
        }
    }
    bindings.retain(|(_, id)| allowed.contains(id));
    Ok(bindings)
}

/// `_is_user_default_binding`.
pub(crate) fn is_user_default_binding(payload: &KindPayload, target_id: &str) -> bool {
    let target_type = payload.spec.target_type.as_ref().map(JsonScalar::text);
    let target = payload.spec.target_id.as_ref().map(JsonScalar::text);
    target_type.as_deref() == Some("user") && target.as_deref() == Some(target_id)
}

/// `_extract_skill_id`: `spec.skillRef.skillId or spec.skillRef.skill_id`.
pub(crate) fn extract_skill_id(payload: &KindPayload) -> Option<i64> {
    let skill_ref = payload.spec.skill_ref.as_ref()?;
    let raw = match skill_ref.skill_id.as_ref() {
        Some(value) if !value.is_falsy() => Some(value),
        _ => skill_ref.skill_id_snake.as_ref(),
    }?;
    scalar_to_int(raw)
}

/// `has_permission(role, GroupRole.Reporter)`.
fn has_reporter_permission(role: &str) -> bool {
    matches!(role, "Owner" | "Maintainer" | "Developer" | "Reporter")
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value};
    use wegent_directory::erp_provider::NoopErpProvider;

    fn kind_payload(json: serde_json::Value) -> KindPayload {
        serde_json::from_value(json).expect("test payload projects")
    }

    #[test]
    fn skill_ref_prefers_camel_case_member() {
        let snake_case = kind_payload(serde_json::json!({
            "spec": {"skillRef": {"skillId": 0, "skill_id": 12}}
        }));
        assert_eq!(extract_skill_id(&snake_case), Some(12));
        let camel_case = kind_payload(serde_json::json!({
            "spec": {"skillRef": {"skillId": 9, "skill_id": 12}}
        }));
        assert_eq!(extract_skill_id(&camel_case), Some(9));
        let empty = kind_payload(serde_json::json!({"spec": {"skillRef": {}}}));
        assert_eq!(extract_skill_id(&empty), None);
    }

    #[tokio::test]
    async fn exact_default_binding_keeps_only_the_requested_accessible_skill() {
        let binding = |id: i64, reference: i64, target_user: i64| -> Row {
            vec![
                ("kinds_id", Value::I64(id + 100)),
                ("kinds_user_id", Value::I64(7)),
                ("kinds_kind", Value::Text("SkillBinding".into())),
                ("kinds_name", Value::Text(format!("user-7-skill-{id}"))),
                ("kinds_namespace", Value::Text("default".into())),
                (
                    "kinds_json",
                    Value::Text(
                        serde_json::json!({"spec": {
                            "targetType": "user", "targetId": format!("user:{target_user}"),
                            "skillRef": {"skillId": reference}
                        }})
                        .to_string(),
                    ),
                ),
                ("kinds_is_active", Value::I8(1)),
                ("kinds_created_at", Value::DateTime),
                ("kinds_updated_at", Value::DateTime),
            ]
        };
        let skill = |id, owner| -> Row {
            vec![
                ("kinds_id", Value::I64(id)),
                ("kinds_user_id", Value::I64(owner)),
                ("kinds_namespace", Value::Text("default".into())),
                ("visibility", Value::Null),
                ("publish_status", Value::Null),
            ]
        };
        let db = MysqlRows::start_results(move |sql| {
            if sql.contains("kinds.kind = 'SkillBinding'") {
                let rows = if sql.contains("'user-7-skill-11'") {
                    vec![binding(11, 11, 7)]
                } else if sql.contains("'user-7-skill-12'") {
                    vec![binding(12, 12, 7)]
                } else if sql.contains("'user-7-skill-13'") {
                    vec![binding(13, 11, 7)]
                } else if sql.contains("'user-7-skill-14'") {
                    vec![binding(14, 14, 9)]
                } else if sql.contains("ORDER BY") {
                    vec![binding(22, 22, 7), binding(11, 11, 7)]
                } else {
                    Vec::new()
                };
                (binding(0, 0, 0), rows)
            } else {
                let rows = [(11, 7), (12, 9), (22, 7)]
                    .into_iter()
                    .filter(|(id, _)| {
                        sql.split("kinds.id IN (")
                            .nth(1)
                            .and_then(|tail| tail.split(')').next())
                            .is_some_and(|ids| ids.split(", ").any(|value| value == id.to_string()))
                    })
                    .map(|(id, owner)| skill(id, owner))
                    .collect();
                (skill(0, 0), rows)
            }
        })
        .await;
        let erp = ErpContext::<brz_redis::RedisService> {
            erp: &NoopErpProvider,
            redis: None,
        };
        let query = |id| filter_bindings(&db.mysql, 7, GroupAccess::Directory(&erp), id);

        assert_eq!(
            query(None)
                .await
                .unwrap()
                .iter()
                .map(|(_, id)| *id)
                .collect::<Vec<_>>(),
            [22, 11]
        );
        let exact = query(Some(11)).await.unwrap();
        assert_eq!(
            exact
                .iter()
                .map(|(row, id)| (row.kinds_id, *id))
                .collect::<Vec<_>>(),
            [(111, 11)]
        );
        for id in [12, 13, 14, 15] {
            assert!(query(Some(id)).await.unwrap().is_empty());
        }
        let queries = db.queries();
        assert_eq!(
            queries
                .iter()
                .filter(|sql| sql.contains("ORDER BY kinds.created_at"))
                .count(),
            1
        );
        assert_eq!(
            queries
                .iter()
                .filter(|sql| sql.contains("kinds.id IN"))
                .count(),
            3
        );
    }
}
