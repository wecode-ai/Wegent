// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Namespace creation, user invitations and hard deletion.
use super::{
    EntityResolvers, FastApiError, MysqlService, NamespaceFullRow, RedisService, SessionUser,
    add_member,
    batch_roles::GROUP_ROLES,
    detail::{self, GroupDetail},
    internal,
    members::{Action, Member, require_group},
    namespace_by_name,
};
use brz_http_server::{HttpResponse, Response, StatusCode};
use brz_mysql::MysqlTransaction;
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_http_compat::validation::{
    Issue,
    Rule::{After, Enum, Integer, Short, Text},
    defaulted, optional, required, required_json, validate,
};

// Keep the endpoint-specific HTTPException envelope without exposing driver details.
fn write_error(action: &str, error: FastApiError) -> FastApiError {
    if error.status() == StatusCode::INTERNAL_SERVER_ERROR {
        FastApiError::detail(
            error.status(),
            format!("Failed to {action}: Internal Server Error"),
        )
    } else {
        error
    }
}

fn validate_name(value: &mut Value) -> Result<(), Issue> {
    let name = value.as_str().expect("validated string");
    if name.is_empty() {
        return Err(Issue::new(
            "string_too_short",
            "String should have at least 1 character",
        )
        .context(json!({"min_length":1})));
    }
    for c in " \t\n\r\\:;,<>?*|\"'".chars() {
        if name.contains(c) {
            return Err(Issue::value(format!("Group name cannot contain '{c}'")));
        }
    }
    if name.matches('/').count() > 4 {
        return Err(Issue::value("Group nesting depth cannot exceed 5 levels"));
    }
    Ok(())
}

fn group_body(raw: &[u8]) -> Result<Value, FastApiError> {
    let mut body = required_json(raw)?;
    validate(
        &mut body,
        &[
            required("name", After(&Short(100), validate_name)),
            optional("display_name", Short(100)),
            defaulted("visibility", Enum(&["private", "internal", "public"])),
            defaulted("description", Text),
            optional("level", Enum(&["group", "organization"])),
        ],
    )?;
    Ok(body)
}

#[brz_http_server::post("/api/groups")]
async fn create_group(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    body: &[u8],
) -> Result<HttpResponse<GroupDetail>, FastApiError> {
    let body = group_body(body)?;
    let create_error = |error| write_error("create group", error);
    let name = body["name"].as_str().expect("validated name");
    let level = body["level"].as_str().unwrap_or("group");
    if level == "organization" && user.role != "admin" {
        return Err(FastApiError::forbidden(
            "Only admin users can create organization-level groups",
        ));
    }
    if namespace_by_name(mysql, name)
        .await
        .map_err(internal)
        .map_err(create_error)?
        .is_some()
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Group '{name}' already exists"),
        ));
    }
    let owner = i64::from(user.id);
    if let Some((parent, _)) = name.rsplit_once('/') {
        require_group(
            mysql,
            redis.as_ref(),
            resolvers,
            parent,
            owner,
            &user.role,
            Action::CreateSubgroup,
        )
        .await
        .map_err(create_error)?;
    }
    let group = insert_group(mysql, &body, name, level, owner)
        .await
        .map_err(create_error)?;
    Ok(HttpResponse::new(detail::render(group, None)).status(StatusCode::CREATED))
}

async fn insert_group(
    mysql: &MysqlService,
    body: &Value,
    name: &str,
    level: &str,
    owner: i64,
) -> Result<NamespaceFullRow, FastApiError> {
    let display = body["display_name"].as_str();
    let visibility = body["visibility"].as_str().unwrap_or("private");
    let description = body["description"].as_str().unwrap_or_default();
    mysql.with_transaction(async |tx| {
        let result = tx.execute(
            "INSERT INTO namespace (name, display_name, owner_user_id, visibility, description, level, is_active, created_at, updated_at) \
            VALUES (?, ?, ?, ?, ?, ?, 1, now(), now())",
            (name, display, owner, visibility, description, level),
        ).await?;
        let id = result.last_insert_id as i64;
        let requested = chrono::Local::now().naive_local();
        let sql = add_member::insert_sql(id, owner, "Owner", owner, requested);
        tx.execute(sql, ()).await?;
        let (created, updated) = tx
            .fetch_one("SELECT created_at, updated_at FROM namespace WHERE id = ?", (id,))
            .await?;
        Ok(NamespaceFullRow {
            namespace_id: id,
            namespace_name: name.to_owned(),
            namespace_display_name: display.map(str::to_owned),
            namespace_owner_user_id: owner,
            namespace_visibility: visibility.to_owned(),
            namespace_description: description.to_owned(),
            namespace_level: Some(level.to_owned()),
            namespace_is_active: 1,
            namespace_created_at: created,
            namespace_updated_at: updated,
        })
    }).await.map_err(internal)
}

fn member_body(raw: &[u8]) -> Result<(i64, String), FastApiError> {
    // The source endpoint defaults its model to None and catches the attribute error.
    if raw.is_empty() || raw.trim_ascii() == b"null" {
        return Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to add member: 'NoneType' object has no attribute 'user_id'",
        ));
    }
    let mut body = required_json(raw)?;
    validate(
        &mut body,
        &[
            required("user_id", Integer),
            required("role", Enum(&GROUP_ROLES)),
        ],
    )?;
    Ok((
        body["user_id"].as_i64().expect("validated user_id"),
        body["role"].as_str().expect("validated role").to_owned(),
    ))
}

nested_group_route!(post, "/api/groups/:level1/:level2/members", invite_2, [level1,level2], invite, SessionUser, [body: &[u8]], [body], HttpResponse<Member>);
nested_group_route!(post, "/api/groups/:level1/:level2/:level3/members", invite_3, [level1,level2,level3], invite, SessionUser, [body: &[u8]], [body], HttpResponse<Member>);
nested_group_route!(post, "/api/groups/:level1/:level2/:level3/:level4/members", invite_4, [level1,level2,level3,level4], invite, SessionUser, [body: &[u8]], [body], HttpResponse<Member>);
nested_group_route!(post, "/api/groups/:level1/:level2/:level3/:level4/:level5/members", invite_5, [level1,level2,level3,level4,level5], invite, SessionUser, [body: &[u8]], [body], HttpResponse<Member>);

#[brz_http_server::post("/api/groups/:group_name/members")]
async fn invite(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    group_name: &str,
    body: &[u8],
) -> Result<HttpResponse<Member>, FastApiError> {
    let (target, role) = member_body(body)?;
    let member = add_member::add_member(
        mysql,
        redis.as_ref(),
        resolvers,
        &user,
        group_name,
        target,
        &role,
    )
    .await
    .map_err(|error| write_error("add member", error))?;
    Ok(HttpResponse::new(member).status(StatusCode::CREATED))
}

nested_group_route!(
    delete,
    "/api/groups/:level1/:level2",
    delete_2,
    [level1, level2],
    delete_group,
    SessionUser,
    [],
    [],
    Response
);
nested_group_route!(
    delete,
    "/api/groups/:level1/:level2/:level3",
    delete_3,
    [level1, level2, level3],
    delete_group,
    SessionUser,
    [],
    [],
    Response
);
nested_group_route!(
    delete,
    "/api/groups/:level1/:level2/:level3/:level4",
    delete_4,
    [level1, level2, level3, level4],
    delete_group,
    SessionUser,
    [],
    [],
    Response
);
nested_group_route!(
    delete,
    "/api/groups/:level1/:level2/:level3/:level4/:level5",
    delete_5,
    [level1, level2, level3, level4, level5],
    delete_group,
    SessionUser,
    [],
    [],
    Response
);

enum DeleteTarget {
    Group,
    User,
    LegacyMember,
}

// Member deletion paths take precedence over group deletion in FastAPI.
fn delete_target(name: &str) -> DeleteTarget {
    let mut parts = name.trim_end_matches('/').rsplit('/');
    let (_, second, third, fourth) = (parts.next(), parts.next(), parts.next(), parts.next());
    match (second, third, fourth) {
        (Some("members"), Some(_), None) => DeleteTarget::User,
        (Some("members"), _, Some(_)) | (_, Some("entity-members"), Some(_)) => {
            DeleteTarget::LegacyMember
        }
        _ => DeleteTarget::Group,
    }
}

/// Classify the suffix after `/api/groups/` before routing a DELETE request.
pub fn is_legacy_member_delete(name: &str) -> bool {
    matches!(delete_target(name), DeleteTarget::LegacyMember)
}

#[brz_http_server::delete("/api/groups/:group_name")]
async fn delete_group(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[auth] user: SessionUser,
    group_name: &str,
) -> Result<Response, FastApiError> {
    if !matches!(delete_target(group_name), DeleteTarget::Group) {
        return Err(FastApiError::not_found("Not Found"));
    }
    let delete_error = |error| write_error("delete group", error);
    let group = require_group(
        mysql,
        redis.as_ref(),
        resolvers,
        group_name,
        i64::from(user.id),
        &user.role,
        Action::Delete,
    )
    .await
    .map_err(delete_error)?;
    delete_empty_group(mysql, group_name, group.namespace_id)
        .await
        .map_err(delete_error)?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

async fn delete_empty_group(mysql: &MysqlService, name: &str, id: i64) -> Result<(), FastApiError> {
    transaction_outcome::run(
        mysql,
        async |tx| {
            // Discover even custom kinds via the leading index column, then probe
            // the full (kind, namespace, is_active) key for each distinct kind.
            let (children, resources): (bool, bool) = tx
                .fetch_one(
                    "SELECT EXISTS(SELECT 1 FROM namespace WHERE name LIKE ? AND is_active = 1), \
                     EXISTS(SELECT 1 FROM (SELECT DISTINCT kind FROM kinds) AS types \
                            JOIN kinds AS k ON k.kind = types.kind \
                            WHERE types.kind != 'Task' AND k.namespace = ? AND k.is_active = 1 \
                            LIMIT 1)",
                    (format!("{name}/%"), name),
                )
                .await
                .map_err(internal)?;
            if children {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "Cannot delete group with subgroups. Delete subgroups first.",
                ));
            }
            if resources {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "Cannot delete group with existing resources. Move or delete resources first.",
                ));
            }
            tx.execute(
                "DELETE FROM resource_members WHERE resource_type = 'Namespace' AND resource_id = ?",
                (id,),
            )
            .await
            .map_err(internal)?;
            tx.execute("DELETE FROM namespace WHERE id = ?", (id,))
                .await
                .map_err(internal)?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn owner_insert_failure_rolls_back_the_new_group() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, TextWriteReply};
        let db = MysqlRows::start_results_with_text_writes(
            |_| (vec![], vec![]),
            |sql| {
                sql.starts_with("INSERT INTO resource_members")
                    .then_some(TextWriteReply::Rejected)
            },
        )
        .await;
        let result = insert_group(&db.mysql, &json!({}), "org/team", "group", 7).await;
        assert!(result.is_err());
        let requests = db.requests();
        assert!(requests.iter().any(|request| {
            request
                .sql
                .contains("'Namespace', 1, 'user', '7', '', 7, 'Owner', 'approved', 7")
        }));
        assert!(requests.iter().any(|request| request.sql == "ROLLBACK"));
        assert!(!requests.iter().any(|request| request.sql == "COMMIT"));
    }

    #[tokio::test]
    async fn subgroup_and_resource_guards_prevent_any_deletes() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::I64};
        for (children, message) in [(1, "with subgroups"), (0, "with existing resources")] {
            let db =
                MysqlRows::start(move |_| vec![("children", I64(children)), ("resources", I64(1))])
                    .await;
            let error = delete_empty_group(&db.mysql, "org/team", 7)
                .await
                .unwrap_err();
            assert_eq!(error.status(), StatusCode::BAD_REQUEST);
            assert!(error.detail_message().unwrap().contains(message));
            assert!(
                !db.requests()
                    .iter()
                    .any(|request| request.sql.starts_with("DELETE"))
            );
        }
    }

    #[test]
    fn group_constraints_allow_five_levels_and_report_all_invalid_fields() {
        assert!(group_body(br#"{"name":"a/b/c/d/e","level":null}"#).is_ok());
        let err =
            group_body(br#"{"name":"a/b/c/d/e/f","visibility":"unknown","description":null}"#)
                .unwrap_err();
        assert_eq!(err.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = err.body_json();
        assert_eq!(body["errors"].as_array().unwrap().len(), 3);
        assert_eq!(
            body["errors"][0]["msg"],
            "Value error, Group nesting depth cannot exceed 5 levels"
        );
        assert!(group_body(br#"{"name":"a b"}"#).is_err());
    }

    #[test]
    fn invitation_requires_a_role_and_coerces_numeric_strings() {
        assert_eq!(
            member_body(br#"{"user_id":"3","role":"Viewer"}"#).unwrap(),
            (3, "Viewer".to_owned())
        );
        assert_eq!(
            member_body(br#"{"user_id":3}"#).unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            member_body(b"null").unwrap_err().status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }
}
