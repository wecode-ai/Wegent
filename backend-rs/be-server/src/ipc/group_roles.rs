// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{ApiError, ApiResult, Deserialize, Serialize, StatusCode};
use crate::permissions::EntityResolvers;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use wegent_access::permissions::{
    GroupRoleEntry, ResolutionPurpose, effective_roles_in_groups,
    iter_user_groups_with_roles_for_names, raw_group_memberships, raw_group_memberships_for_names,
};

#[derive(Deserialize)]
struct GroupRequest {
    user_id: i64,
    group_name: String,
}

#[derive(Serialize)]
struct GroupRoles {
    effective: Option<String>,
    without_namespace: Option<String>,
}

fn resolve(mut entries: Vec<GroupRoleEntry>, name: &str) -> GroupRoles {
    let names = [name.to_owned()];
    let role = |rows: &[GroupRoleEntry]| {
        effective_roles_in_groups(rows, &names)
            .pop()
            .map(|(_, role)| role)
    };
    let effective = role(&entries);
    // Filter before inheritance. A namespace-only child can have a direct
    // parent grant that becomes effective after namespace grants are removed.
    entries.retain(|row| row.source_entity_type.as_deref() != Some("namespace"));
    GroupRoles {
        effective,
        without_namespace: role(&entries),
    }
}

#[brz_http_server::post("/uds/groups/roles", group = ipc, access = public)]
async fn group_roles(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    input: GroupRequest,
) -> ApiResult<GroupRoles> {
    if input.group_name.is_empty()
        || input.group_name.len() > 1024
        || input.group_name.matches('/').count() > 64
    {
        return Err(ApiError::bad_request("invalid group name"));
    }
    let entries = iter_user_groups_with_roles_for_names(
        mysql,
        resolvers,
        redis.as_ref(),
        input.user_id,
        std::slice::from_ref(&input.group_name),
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "group role lookup failed");
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "group role lookup failed",
        )
    })?;
    Ok(resolve(entries, &input.group_name))
}

#[derive(Deserialize)]
struct Scope {
    user_id: i64,
    execution: bool,
    read_only: bool,
}

impl Scope {
    fn purpose(&self) -> ResolutionPurpose {
        if self.read_only {
            ResolutionPurpose::CachedResourceAccess
        } else {
            ResolutionPurpose::ResourceAccess
        }
    }
}

#[derive(Deserialize)]
struct MembershipRequest {
    scope: Scope,
    group_names: Option<Vec<String>>,
}

type Membership = (String, String, Option<String>, Option<String>);

#[derive(Serialize)]
struct Memberships {
    entity_types: Vec<String>,
    entries: Vec<Membership>,
}

fn lookup_failed(error: impl std::fmt::Display) -> ApiError {
    tracing::error!(%error, "permission lookup failed");
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        "permission lookup failed",
    )
}

#[brz_http_server::post("/uds/groups/memberships", group = ipc, access = public)]
async fn memberships(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    input: MembershipRequest,
) -> ApiResult<Memberships> {
    let scope = input.scope;
    let execution = scope.execution.then(|| resolvers.for_execution());
    let resolvers = execution.as_ref().unwrap_or(resolvers);
    let entries = if let Some(names) = input.group_names {
        if names
            .iter()
            .any(|name| name.is_empty() || name.len() > 1024 || name.matches('/').count() > 64)
        {
            return Err(ApiError::bad_request("invalid group name"));
        }
        raw_group_memberships_for_names(
            mysql,
            resolvers,
            redis.as_ref(),
            scope.user_id,
            &names,
            scope.purpose(),
        )
        .await
    } else {
        raw_group_memberships(
            mysql,
            resolvers,
            redis.as_ref(),
            scope.user_id,
            scope.purpose(),
        )
        .await
    }
    .map_err(lookup_failed)?;
    Ok(Memberships {
        entity_types: resolvers.types().map(str::to_owned).collect(),
        entries: entries
            .into_iter()
            .map(|row| {
                (
                    row.group_name,
                    row.role,
                    row.source_entity_type,
                    row.source_entity_id,
                )
            })
            .collect(),
    })
}

#[derive(Deserialize)]
struct MatchRequest {
    scope: Scope,
    entity_type: String,
    entity_ids: Vec<String>,
}

#[derive(Serialize)]
struct Matches {
    matched: Option<Vec<String>>,
}

#[brz_http_server::post("/uds/entities/matches", group = ipc, access = public)]
async fn entity_matches(
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    input: MatchRequest,
) -> ApiResult<Matches> {
    let scope = input.scope;
    let execution = scope.execution.then(|| resolvers.for_execution());
    let resolvers = execution.as_ref().unwrap_or(resolvers);
    if !resolvers.contains(&input.entity_type) {
        return Ok(Matches { matched: None });
    }
    let matched = resolvers
        .match_bindings(
            redis.as_ref(),
            scope.user_id,
            &input.entity_type,
            &input.entity_ids,
            scope.purpose(),
        )
        .await
        .map_err(lookup_failed)?;
    Ok(Matches {
        matched: Some(matched),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(name: &str, role: &str, source: &str) -> GroupRoleEntry {
        GroupRoleEntry {
            group_name: name.into(),
            role: role.into(),
            source_entity_type: Some(source.into()),
            source_entity_id: Some("1".into()),
        }
    }

    #[test]
    fn filters_before_inheritance_and_preserves_restrictions() {
        let roles = resolve(
            vec![
                grant("org", "Owner", "user"),
                grant("org/a", "Viewer", "user"),
                grant("org/a", "Reporter", "org_department"),
                grant("org/a/b", "RestrictedAnalyst", "namespace"),
            ],
            "org/a/b",
        );
        assert_eq!(roles.effective.as_deref(), Some("RestrictedAnalyst"));
        assert_eq!(roles.without_namespace.as_deref(), Some("Reporter"));
        let roles = resolve(vec![grant("org", "Owner", "namespace")], "org/a");
        assert_eq!(roles.effective.as_deref(), Some("Owner"));
        assert!(roles.without_namespace.is_none());
        assert!(resolve(vec![], "org/a").effective.is_none());
    }
}
