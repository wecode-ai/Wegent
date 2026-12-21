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
    KindPayloadRow, KindRow, fetch_user_default_bindings, has_resource_reference, has_team_member,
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
    filter_bindings(mysql, user_id, GroupAccess::Directory(erp)).await
}

enum GroupAccess<'a, R: brz_redis::Redis> {
    Registered(&'a crate::permissions::EntityResolvers<R>, Option<&'a R>),
    Directory(&'a ErpContext<'a, R>),
}

async fn filter_bindings<R: brz_redis::Redis>(
    mysql: &impl Mysql,
    user_id: i64,
    access: GroupAccess<'_, R>,
) -> MysqlResult<Vec<(KindRow, i64)>> {
    let target = format!("user:{user_id}");
    let mut bindings = fetch_user_default_bindings(mysql, user_id)
        .await?
        .into_iter()
        .filter_map(|row| {
            let payload = row.payload()?;
            if !is_user_default_binding(payload, &target) {
                return None;
            }
            let id = extract_skill_id(payload)?;
            Some((row, id))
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
}
