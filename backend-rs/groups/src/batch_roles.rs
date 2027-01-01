// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `PUT /api/groups/{group_name}/members/batch/roles` —
//! `app.api.endpoints.groups.update_member_roles_batch_endpoint` ->
//! `group_service.update_member_roles_batch`.
//!
//! Owner promotions are applied before Owner demotions so a mixed batch never
//! trips the last-owner guard transiently. Per-member rejections are reported
//! in the response; group-level authorization failures abort the request.

use brz_mysql::{FromMysqlRow, MysqlTransaction};
use wegent_access::group_membership::has_permission;
use wegent_access::group_queries::MEMBER_COLUMNS;
use wegent_access::namespace_projection::NAMESPACE_COLUMNS;
use wegent_access::permissions::effective_roles_for_names;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::auth::SessionUser;

use super::members::{Member, RefreshedMember};
use super::{EntityResolvers, FastApiError, MysqlService, RedisService, internal};

/// `CURRENT_GROUP_OWNER_ROLE_CHANGE_ERROR_CODE`.
const OWNER_ROLE_CHANGE_CODE: &str = "GROUP_OWNER_ROLE_CHANGE_REQUIRES_TRANSFER";
/// `CURRENT_GROUP_OWNER_ROLE_CHANGE_ERROR`.
const OWNER_ROLE_CHANGE_ERROR: &str =
    "Cannot change role of the current group owner. Transfer ownership first.";
/// `GroupRole` / `BaseRole` values accepted by the request schema.
pub(super) const GROUP_ROLES: [&str; 6] = [
    "Owner",
    "Maintainer",
    "Developer",
    "Reporter",
    "Viewer",
    "RestrictedAnalyst",
];

/// One `GroupMemberBatchUpdateItem`.
#[derive(Debug, Clone)]
struct Update {
    user_id: i64,
    role: String,
}

/// `GroupMemberBatchUpdateResponse`.
#[derive(serde::Serialize)]
struct BatchResponse {
    updated_members: Vec<Member>,
    failed_updates: Vec<FailedUpdate>,
    total_updated: usize,
    total_failed: usize,
}

#[derive(serde::Serialize)]
struct FailedUpdate {
    user_id: i64,
    role: String,
    error: String,
    error_code: Option<String>,
}

#[derive(FromMysqlRow)]
struct GroupRow {
    #[mysql(rename = "namespace_owner_user_id")]
    owner_user_id: i64,
    #[mysql(rename = "namespace_level")]
    level: Option<String>,
}

#[derive(FromMysqlRow)]
struct NamespaceIdRow {
    #[mysql(rename = "namespace_id")]
    id: i64,
}

#[derive(FromMysqlRow)]
struct Membership {
    resource_members_id: i64,
    resource_members_user_id: i64,
    resource_members_role: String,
}

#[derive(FromMysqlRow)]
struct CountRow {
    count_1: i64,
}

/// `_get_group_or_404`.
fn group_sql() -> String {
    format!(
        "SELECT {NAMESPACE_COLUMNS} \nFROM namespace \nWHERE namespace.name = ? AND namespace.is_active IS true \n LIMIT 1"
    )
}

/// `get_namespace_id_by_name`.
fn namespace_id_sql() -> String {
    format!(
        "SELECT {NAMESPACE_COLUMNS} \nFROM namespace \nWHERE namespace.name = ? AND namespace.is_active = 1 \n LIMIT 1"
    )
}

/// The batch's approved user memberships.
fn members_sql(namespace_id: i64, user_ids: &[i64]) -> String {
    let ids = user_ids
        .iter()
        .map(|id| wegent_backend_persistence::sql_support::quote_sql_literal(&id.to_string()))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "SELECT {MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Namespace' AND resource_members.resource_id = {namespace_id} AND resource_members.entity_type = 'user' AND resource_members.entity_id IN ({ids}) AND resource_members.status = 'approved'"
    )
}

/// `count_group_members_by_role(..., "Owner")`.
fn owner_count_sql(namespace_id: i64) -> String {
    format!(
        "SELECT count(*) AS count_1 \nFROM (SELECT {MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Namespace' AND resource_members.resource_id = {namespace_id} AND resource_members.`role` = 'Owner' AND resource_members.status = 'approved') AS anon_1"
    )
}

/// The unaliased mapper projection `db.refresh(member)` re-selects.
const REFRESH_COLUMNS: &str = "resource_members.id, resource_members.resource_type, \
     resource_members.resource_id, resource_members.entity_type, resource_members.entity_id, \
     resource_members.entity_display_name, resource_members.user_id, resource_members.`role`, \
     resource_members.status, resource_members.invited_by_user_id, resource_members.share_link_id, \
     resource_members.reviewed_by_user_id, resource_members.reviewed_at, \
     resource_members.copied_resource_id, resource_members.requested_at, \
     resource_members.created_at, resource_members.updated_at";

/// Parse `GroupMemberBatchUpdateRequest` with pydantic's 422 envelope.
fn parse_updates(body: &serde_json::Value) -> Result<Vec<Update>, FastApiError> {
    let Some(items) = body.get("updates").and_then(serde_json::Value::as_array) else {
        return Err(FastApiError::request_validation(serde_json::json!([{
            "type": "missing",
            "loc": ["body", "updates"],
            "msg": "Field required",
            "input": body,
        }])));
    };
    if items.is_empty() {
        return Err(FastApiError::request_validation(serde_json::json!([{
            "type": "too_short",
            "loc": ["body", "updates"],
            "msg": "List should have at least 1 item after validation, not 0",
            "input": [],
            "ctx": {"min_length": 1},
        }])));
    }
    let mut updates = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        let Some(user_id) = item.get("user_id").and_then(serde_json::Value::as_i64) else {
            return Err(FastApiError::request_validation(serde_json::json!([{
                "type": "missing",
                "loc": ["body", "updates", index, "user_id"],
                "msg": "Field required",
                "input": item,
            }])));
        };
        let role = item
            .get("role")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        if !GROUP_ROLES.contains(&role) {
            return Err(FastApiError::request_validation(serde_json::json!([{
                "type": "enum",
                "loc": ["body", "updates", index, "role"],
                "msg": "Input should be 'Owner', 'Maintainer', 'Developer', 'Reporter', 'Viewer' or 'RestrictedAnalyst'",
                "input": item.get("role").cloned().unwrap_or(serde_json::Value::Null),
            }])));
        }
        updates.push(Update {
            user_id,
            role: role.to_string(),
        });
    }
    let unique: std::collections::HashSet<i64> = updates.iter().map(|u| u.user_id).collect();
    if unique.len() != updates.len() {
        return Err(FastApiError::request_validation(serde_json::json!([{
            "type": "value_error",
            "loc": ["body"],
            "msg": "Value error, Duplicate user_id values are not allowed in batch updates",
            "input": body,
        }])));
    }
    Ok(updates)
}

/// `_get_batch_role_update_priority`: promotions first, demotions last.
fn priority(member: Option<&Membership>, role: &str) -> u8 {
    let Some(member) = member else { return 1 };
    let current = member.resource_members_role.as_str();
    if current != "Owner" && role == "Owner" {
        0
    } else if current == "Owner" && role != "Owner" {
        2
    } else {
        1
    }
}

nested_group_route!(put, "/api/groups/:level1/:level2/members/batch/roles", update_member_roles_batch_2, [level1, level2], update_member_roles_batch, SessionUser, [body: serde_json::Value], [body], BatchResponse);
nested_group_route!(put, "/api/groups/:level1/:level2/:level3/members/batch/roles", update_member_roles_batch_3, [level1, level2, level3], update_member_roles_batch, SessionUser, [body: serde_json::Value], [body], BatchResponse);
nested_group_route!(put, "/api/groups/:level1/:level2/:level3/:level4/members/batch/roles", update_member_roles_batch_4, [level1, level2, level3, level4], update_member_roles_batch, SessionUser, [body: serde_json::Value], [body], BatchResponse);
nested_group_route!(put, "/api/groups/:level1/:level2/:level3/:level4/:level5/members/batch/roles", update_member_roles_batch_5, [level1, level2, level3, level4, level5], update_member_roles_batch, SessionUser, [body: serde_json::Value], [body], BatchResponse);

#[brz_http_server::put("/api/groups/:group_name/members/batch/roles")]
async fn update_member_roles_batch(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    group_name: &str,
    body: serde_json::Value,
) -> Result<BatchResponse, FastApiError> {
    let updates = parse_updates(&body)?;
    let user_id = i64::from(user.id);
    let group: Option<GroupRow> = mysql
        .fetch_optional(group_sql(), (group_name,))
        .await
        .map_err(internal)?;
    let group = group.ok_or_else(|| FastApiError::not_found("Group not found"))?;
    // `_get_role_updater_role`: only Owners (or organization admins without a
    // group role) may change roles.
    let roles = effective_roles_for_names(
        mysql,
        resolvers,
        redis.as_ref(),
        user_id,
        &[group_name.to_string()],
        false,
    )
    .await
    .map_err(internal)?;
    let allowed = match roles.first().map(|(_, role)| role.as_str()) {
        Some(role) => has_permission(role, "Owner"),
        None => user.role == "admin" && group.level.as_deref() == Some("organization"),
    };
    if !allowed {
        return Err(FastApiError::forbidden(
            "Only Owners can update member roles",
        ));
    }
    let namespace: Option<NamespaceIdRow> = mysql
        .fetch_optional(namespace_id_sql(), (group_name,))
        .await
        .map_err(internal)?;
    let namespace_id = namespace.map(|row| row.id).unwrap_or_default();
    let user_ids: Vec<i64> = updates.iter().map(|update| update.user_id).collect();
    let members: Vec<Membership> = mysql
        .fetch_all(members_sql(namespace_id, &user_ids), ())
        .await
        .map_err(internal)?;
    // `count_group_members_by_role` resolves the namespace again before its
    // count query, so the owner count issues a second namespace lookup.
    let count_namespace: Option<NamespaceIdRow> = mysql
        .fetch_optional(namespace_id_sql(), (group_name,))
        .await
        .map_err(internal)?;
    let owner_count: Option<CountRow> = match count_namespace.map(|row| row.id) {
        Some(namespace_id) if namespace_id != 0 => mysql
            .fetch_optional(owner_count_sql(namespace_id), ())
            .await
            .map_err(internal)?,
        _ => None,
    };
    let mut owner_count = owner_count.map(|row| row.count_1).unwrap_or_default();
    let mut by_user: std::collections::HashMap<i64, Membership> = members
        .into_iter()
        .map(|member| (member.resource_members_user_id, member))
        .collect();

    // Process promotions before demotions, preserving the request order inside
    // each priority band.
    let mut order: Vec<(usize, u8)> = updates
        .iter()
        .enumerate()
        .map(|(index, update)| (index, priority(by_user.get(&update.user_id), &update.role)))
        .collect();
    order.sort_by_key(|(index, band)| (*band, *index));

    let mut writable: Vec<(i64, String)> = Vec::new();
    let mut successful: Vec<bool> = vec![false; updates.len()];
    let mut failed: Vec<Option<FailedUpdate>> = updates.iter().map(|_| None).collect();
    for (index, _) in order {
        let update = &updates[index];
        let Some(member) = by_user.get(&update.user_id) else {
            failed[index] = Some(FailedUpdate {
                user_id: update.user_id,
                role: update.role.clone(),
                error: "Member not found".to_string(),
                error_code: None,
            });
            continue;
        };
        if member.resource_members_user_id == group.owner_user_id
            && member.resource_members_role == "Owner"
            && update.role != "Owner"
        {
            failed[index] = Some(FailedUpdate {
                user_id: update.user_id,
                role: update.role.clone(),
                error: OWNER_ROLE_CHANGE_ERROR.to_string(),
                error_code: Some(OWNER_ROLE_CHANGE_CODE.to_string()),
            });
            continue;
        }
        if member.resource_members_role == "Owner" && update.role != "Owner" {
            if owner_count <= 1 {
                failed[index] = Some(FailedUpdate {
                    user_id: update.user_id,
                    role: update.role.clone(),
                    error: "Cannot change role of the last owner. Add another owner first."
                        .to_string(),
                    error_code: None,
                });
                continue;
            }
            owner_count -= 1;
        } else if member.resource_members_role != "Owner" && update.role == "Owner" {
            owner_count += 1;
        }
        if member.resource_members_role != update.role {
            writable.push((member.resource_members_id, update.role.clone()));
        }
        successful[index] = true;
        by_user
            .get_mut(&update.user_id)
            .expect("member exists")
            .resource_members_role = update.role.clone();
    }

    let updated_members = if successful.iter().any(|ok| *ok) {
        transaction_outcome::run(
            mysql,
            async |tx| {
                for (id, role) in &writable {
                    let sql = format!(
                        "UPDATE resource_members SET `role`={}, updated_at=now() WHERE resource_members.id = {id}",
                        wegent_backend_persistence::sql_support::quote_sql_literal(role)
                    );
                    tx.execute(sql, ()).await.map_err(internal)?;
                }
                // Preserve request order, including successful no-op assignments.
                let mut refreshed = Vec::with_capacity(successful.iter().filter(|ok| **ok).count());
                for (index, update) in updates.iter().enumerate() {
                    if !successful[index] {
                        continue;
                    }
                    let Some(member) = by_user.get(&update.user_id) else {
                        continue;
                    };
                    let id = member.resource_members_id;
                    let row: Option<RefreshedMember> = tx
                        .fetch_optional(
                            format!("SELECT {REFRESH_COLUMNS} \nFROM resource_members \nWHERE resource_members.id = {id}"),
                            (),
                        )
                        .await
                        .map_err(internal)?;
                    let Some(row) = row else { continue };
                    refreshed.push(row.render(group_name));
                }

                Ok(Completion::Commit(refreshed))
            },
            FastApiError::internal,
        ).await?
    } else {
        Vec::new()
    };
    let failed_updates: Vec<FailedUpdate> = failed.into_iter().flatten().collect();
    let total_updated = updated_members.len();
    let total_failed = failed_updates.len();
    Ok(BatchResponse {
        updated_members,
        failed_updates,
        total_updated,
        total_failed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_http_server::StatusCode;

    #[tokio::test]
    async fn batch_refresh_decodes_unaliased_columns() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};
        let db = MysqlRows::start_results(|_| {
            let row = vec![
                ("id", I64(7)),
                ("user_id", I64(3)),
                ("role", Text("Developer".into())),
                ("status", Text("approved".into())),
                ("invited_by_user_id", I64(4)),
                ("created_at", DateTime),
                ("updated_at", DateTime),
            ];
            (row.clone(), vec![row])
        })
        .await;
        let row: RefreshedMember = db
            .mysql
            .fetch_one(
                format!(
                    "SELECT {REFRESH_COLUMNS} FROM resource_members WHERE resource_members.id = 7"
                ),
                (),
            )
            .await
            .unwrap();
        let member = row.render("test");
        assert_eq!((member.id, member.user_id), (7, 3));
        assert_eq!(member.role, "Developer");
        assert!(member.is_active);
    }

    #[test]
    fn batch_roles_route_is_registered() {
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .any(
                    |route| route.path == "/api/groups/:group_name/members/batch/roles"
                        && route.methods & (1 << 6) != 0
                )
        );
    }

    #[test]
    fn member_query_inlines_user_ids_and_filters_approved_rows() {
        let sql = members_sql(665, &[5438, 5439]);
        assert!(sql.contains("resource_members.resource_id = 665"));
        assert!(sql.contains("resource_members.entity_id IN ('5438', '5439')"));
        assert!(sql.contains("resource_members.status = 'approved'"));
    }

    #[test]
    fn owner_count_query_counts_only_approved_owners() {
        let sql = owner_count_sql(665);
        assert!(sql.starts_with("SELECT count(*) AS count_1"));
        assert!(sql.contains("resource_members.`role` = 'Owner'"));
    }

    #[test]
    fn promotions_are_applied_before_demotions() {
        let member = |role: &str| Membership {
            resource_members_id: 1,
            resource_members_user_id: 1,
            resource_members_role: role.to_string(),
        };
        assert_eq!(priority(Some(&member("Reporter")), "Owner"), 0);
        assert_eq!(priority(Some(&member("Owner")), "Developer"), 2);
        assert_eq!(priority(None, "Owner"), 1);
        assert_eq!(priority(Some(&member("Developer")), "Reporter"), 1);
    }

    #[test]
    fn duplicate_user_ids_and_bad_roles_render_the_validation_envelope() {
        let duplicate = parse_updates(&serde_json::json!({
            "updates": [
                {"user_id": 1, "role": "Owner"},
                {"user_id": 1, "role": "Reporter"},
            ],
        }))
        .unwrap_err();
        assert_eq!(duplicate.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let bad_role = parse_updates(&serde_json::json!({
            "updates": [{"user_id": 1, "role": "Nope"}],
        }))
        .unwrap_err();
        assert_eq!(bad_role.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }
}
