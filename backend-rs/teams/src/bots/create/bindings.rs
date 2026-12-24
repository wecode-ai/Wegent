// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resolve default library bindings together, including inherited and external grants.
use super::{FastApiError, OwnedKindRow, TeamsState, bad, db};
use std::collections::{BTreeSet, HashMap};
use wegent_access::permissions::{
    ResolutionPurpose, dedupe_group_roles, effective_roles_in_groups,
    iter_user_groups_with_roles_for_names, organization_names,
};
use wegent_knowledge::knowledge_documents_content::access::{has_permission, user_by_id};

#[derive(brz_mysql::FromMysqlRow)]
struct Grant {
    resource_members_resource_id: i64,
    resource_members_entity_type: Option<String>,
    resource_members_entity_id: Option<String>,
    resource_members_role: Option<String>,
}
impl Grant {
    fn entity(&self) -> (&str, &str) {
        (
            self.resource_members_entity_type
                .as_deref()
                .unwrap_or_default(),
            self.resource_members_entity_id
                .as_deref()
                .unwrap_or_default(),
        )
    }
}

#[derive(Default)]
struct Grants {
    creator: bool,
    direct: Option<String>,
    restricted: bool,
    group: Option<String>,
    organization: Option<String>,
    entities: Vec<String>,
}
impl Grants {
    fn permits(&self, edit: bool) -> bool {
        if self.restricted && !self.creator
            || self.direct.as_deref() == Some("RestrictedAnalyst")
            || self.group.as_deref() == Some("RestrictedAnalyst")
        {
            return false;
        }
        self.creator
            || self
                .direct
                .iter()
                .chain(&self.group)
                .chain(&self.organization)
                .chain(&self.entities)
                .any(|role| !edit || has_permission(role, "Developer"))
    }
}

pub(super) async fn validate(
    state: &TeamsState,
    user: i64,
    scope: &str,
    rows: &[OwnedKindRow],
) -> Result<(), FastApiError> {
    let orgs = organization_names(&state.mysql).await.map_err(db)?;
    let admin = user_by_id(&state.mysql, user)
        .await
        .map_err(db)?
        .is_some_and(|actor| actor.users_role == "admin");
    let mut names: Vec<_> = rows
        .iter()
        .filter(|r| r.namespace != "default" && !orgs.contains(&r.namespace))
        .map(|r| r.namespace.clone())
        .collect();
    if scope != "default" {
        names.push(scope.to_owned());
    }
    let memberships = if names.is_empty() {
        vec![]
    } else {
        iter_user_groups_with_roles_for_names(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            user,
            &names,
        )
        .await
        .map_err(db)?
    };
    let group_member = memberships.iter().any(|m| m.group_name == scope);
    let roles = |entries| {
        effective_roles_in_groups(&dedupe_group_roles(entries), &names)
            .into_iter()
            .collect::<HashMap<_, _>>()
    };
    let all = roles(memberships.clone());
    // Namespace membership can restrict a group, but cannot grant a group role.
    let groups = roles(
        memberships
            .into_iter()
            .filter(|m| m.source_entity_type.as_deref() != Some("namespace"))
            .collect(),
    );
    let loaded = rows
        .iter()
        .map(|r| r.id.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let columns = wegent_access::group_queries::MEMBER_COLUMNS;
    let grants:Vec<Grant>=state.mysql.fetch_all(format!("SELECT {columns} FROM resource_members WHERE resource_members.resource_type IN ('KnowledgeBase', 'KNOWLEDGE_BASE') AND resource_members.resource_id IN ({loaded}) AND resource_members.status IN ('approved', 'APPROVED')"),()).await.map_err(db)?;
    let mut entities: Vec<(&str, BTreeSet<String>)> = vec![];
    for g in &grants {
        let (kind, id) = g.entity();
        if matches!(kind, "" | "user") || id.is_empty() {
            continue;
        }
        if let Some((_, ids)) = entities.iter_mut().find(|(k, _)| *k == kind) {
            ids.insert(id.to_owned());
        } else {
            entities.push((kind, BTreeSet::from([id.to_owned()])));
        }
    }
    let mut matched = HashMap::new();
    for (kind, ids) in entities {
        let ids = ids.into_iter().collect::<Vec<_>>();
        let hits = state
            .entity_resolvers
            .match_bindings(
                state.redis.as_ref(),
                user,
                kind,
                &ids,
                ResolutionPurpose::ResourceAccess,
            )
            .await
            .map_err(db)?;
        matched.insert(kind, hits);
    }
    let target = if scope == "default" {
        None
    } else {
        let id:Option<(i64,)>=state.mysql.fetch_optional("SELECT namespace.id AS namespace_id FROM namespace WHERE namespace.name = ? AND namespace.is_active IS true",(scope,)).await.map_err(db)?;
        id.map(|(id,)| id.to_string())
    };
    let uid = user.to_string();
    let mut placed = true;
    for row in rows {
        let org = orgs.contains(&row.namespace);
        let mut access = Grants {
            creator: row.user_id == user,
            restricted: all
                .get(&row.namespace)
                .is_some_and(|r| r == "RestrictedAnalyst"),
            group: groups.get(&row.namespace).cloned(),
            organization: org.then(|| if admin { "Owner" } else { "Reporter" }.to_owned()),
            ..Default::default()
        };
        let mut shared = false;
        let mut entity_roles = HashMap::new();
        for grant in grants
            .iter()
            .filter(|g| g.resource_members_resource_id == row.id)
        {
            let (kind, id) = grant.entity();
            if kind == "user" && id == uid && access.direct.is_none() {
                access.direct = Some(
                    grant
                        .resource_members_role
                        .clone()
                        .filter(|r| !r.is_empty())
                        .unwrap_or_else(|| "Reporter".into()),
                );
            }
            if kind == "namespace" && Some(id) == target.as_deref() {
                shared = true;
            }
            if matched
                .get(kind)
                .is_some_and(|ids| ids.iter().any(|i| i == id))
            {
                entity_roles.insert((kind, id), grant.resource_members_role.clone());
            }
        }
        access.entities = entity_roles
            .into_values()
            .flatten()
            .filter(|r| !r.is_empty())
            .collect();
        if !access.permits(row.json.0["spec"]["directAccessRequirement"] == "edit") {
            return Err(bad("Default knowledge bases are not directly accessible"));
        }
        placed &= scope == "default" || org || group_member && (row.namespace == scope || shared);
    }
    if !placed {
        return Err(bad(
            "Group bots can only bind knowledge bases from the current group or the organization",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_denials_precede_creator_and_entity_grants() {
        let mut g = Grants {
            creator: true,
            entities: vec!["Owner".into()],
            direct: Some("RestrictedAnalyst".into()),
            ..Default::default()
        };
        assert!(!g.permits(false));
        g.direct = None;
        g.group = Some("RestrictedAnalyst".into());
        assert!(!g.permits(false));
    }
    #[test]
    fn inherited_restriction_and_edit_threshold() {
        let mut g = Grants {
            group: Some("Reporter".into()),
            ..Default::default()
        };
        assert!(g.permits(false));
        assert!(!g.permits(true));
        g.entities.push("Developer".into());
        assert!(g.permits(true));
        g.restricted = true;
        assert!(!g.permits(false));
    }
}
