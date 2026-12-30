// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/v1/workspaces/{workspace_id}/members` — add a human member to a
//! collaboration Workspace
//! (`app.api.endpoints.workspaces.add_workspace_member` ->
//! `workspace_service.add_member`, router prefix `/v1/workspaces` under the
//! app prefix `/api`).
//!
//! Source pipeline:
//!
//! 1. the request body is a `WorkspaceMemberCreate` (`user_id: int = Field(ge=1)`,
//!    `role: BaseRole = Developer`); the model validator maps the collaboration
//!    aliases `Owner -> Maintainer` and `Reporter -> Viewer` and rejects every
//!    other role outside `Maintainer`/`Developer`/`Viewer` with a pydantic
//!    `value_error` (422, `loc ["body"]`);
//! 2. `require_workspace_role(db, workspace_id, user_id, Maintainer)`:
//!    the active `CollaborationWorkspace` kind, then the caller's approved
//!    membership role. The Workspace owner short-circuits the membership read;
//! 3. `db.get(User, user_id)`; a missing or inactive target is
//!    `404 "User not found"`;
//! 4. targeting the Workspace owner is
//!    `409 "Use ownership transfer to change the Workspace owner"`
//!    (`ensure_human_member` first reads the membership row; no flush runs
//!    before the rejection, so the failed request leaves no row);
//! 5. `ensure_human_member`: the unfiltered `Workspace`/`user` membership row;
//!    a missing row is inserted with `entity_display_name ''`, zeroed
//!    invitation/ review columns, the epoch review timestamp, and
//!    `requested_at = datetime.utcnow()`; an existing row becomes
//!    `status='approved'` and takes the final role (only dirty columns are
//!    written, like SQLAlchemy's flush);
//! 6. `add_member` stores `Reporter` for a `Viewer` grant and the schema role
//!    otherwise, then `project_ids_for_workspace` reads the projects whose
//!    single approved parent Workspace grant is this Workspace;
//! 7. `db.commit()`, then `db.refresh(member)` (the unlabeled 17-column
//!    `resource_members` projection) and the expired `users` row are re-read
//!    before rendering `WorkspaceMemberResponse`.
//!
//! The stored role is interpreted through `collaboration_role`
//! (`Owner -> Maintainer`, `Reporter -> Viewer`) without rewriting the row.
//!
use brz_http_server::{Response, StatusCode};
use brz_mysql::{FromMysqlRow, MysqlService, MysqlTransaction};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion, ResponseBodyLease};

use crate::WorkspaceState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::workspace_members::{RESOURCE_MEMBER_COLUMNS, internal_error, require_workspace_role};
use crate::workspace_request_body::{integer, require_object};

/// The unlabeled 17-column `resource_members` projection SQLAlchemy renders
/// for `db.refresh(member)`.
const REFRESHED_MEMBER_COLUMNS: &str = "resource_members.id, resource_members.resource_type, \
     resource_members.resource_id, resource_members.entity_type, \
     resource_members.entity_id, resource_members.entity_display_name, \
     resource_members.user_id, resource_members.`role`, resource_members.status, \
     resource_members.invited_by_user_id, resource_members.share_link_id, \
     resource_members.reviewed_by_user_id, resource_members.reviewed_at, \
     resource_members.copied_resource_id, resource_members.requested_at, \
     resource_members.created_at, resource_members.updated_at";

/// `BaseRole` values in declaration order, used by the pydantic enum error.
const ROLE_ENUM_EXPECTED: &str =
    "'Owner', 'Maintainer', 'Developer', 'Reporter', 'Viewer' or 'RestrictedAnalyst'";

/// The collaboration role an accepted request assigns (`COLLABORATION_ROLE_ALIASES`
/// already applied by the schema).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CollaborationRole {
    Maintainer,
    Developer,
    Viewer,
}

impl CollaborationRole {
    /// The role written to `resource_members.role`: `add_member` maps a
    /// collaboration `Viewer` back to the retained `Reporter` label.
    fn stored(self) -> &'static str {
        match self {
            Self::Maintainer => "Maintainer",
            Self::Developer => "Developer",
            Self::Viewer => "Reporter",
        }
    }
}

/// One validated `WorkspaceMemberCreate` body.
#[derive(Debug)]
struct Input {
    user_id: i64,
    role: CollaborationRole,
}

/// `db.query(User).filter(User.id == user_id)`: the labeled projection with the
/// key inlined, no `LIMIT` (the `Session.get` rendering the source captures).
fn user_by_id_sql(user_id: i64) -> String {
    format!(
        "SELECT {} \nFROM users \nWHERE users.id = {user_id}",
        wegent_identity::user_reader::users_projection()
    )
}

/// `ensure_human_member`'s unfiltered membership lookup.
fn existing_member_sql(workspace_id: i64, target_id: i32) -> String {
    format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Workspace' AND resource_members.resource_id = {workspace_id} AND resource_members.entity_type = 'user' AND resource_members.entity_id = '{target_id}' \n LIMIT 1"
    )
}

/// `ResourceMember.create(...)` on flush: every column the source insert names,
/// in the recorded order.
fn insert_member_sql(workspace_id: i64, target_id: i32, role: &str, requested_at: &str) -> String {
    format!(
        "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) VALUES ('Workspace', {workspace_id}, 'user', '{target_id}', '', {target_id}, '{role}', 'approved', 0, 0, 0, '1970-01-01 00:00:00', 0, '{requested_at}', now(), now())"
    )
}

/// The flush-time UPDATE for an existing membership: SQLAlchemy writes only the
/// dirty `role`/`status` columns plus the `onupdate` timestamp.
fn update_member_sql(
    member_id: i64,
    role: &str,
    role_changed: bool,
    status_changed: bool,
) -> Option<String> {
    let mut assignments = Vec::new();
    if role_changed {
        assignments.push(format!("`role`='{role}'"));
    }
    if status_changed {
        assignments.push("status='approved'".to_string());
    }
    (!assignments.is_empty()).then(|| {
        format!(
            "UPDATE resource_members SET {}, updated_at=now() WHERE resource_members.id = {member_id}",
            assignments.join(", ")
        )
    })
}

/// `project_ids_for_workspace`: the projects whose single approved `workspace`
/// parent grant resolves to this Workspace (the `CloudProject.workspace_id`
/// column property).
fn project_ids_sql(workspace_id: i64) -> String {
    format!(
        "SELECT loop_items.id AS loop_items_id \nFROM loop_items \nWHERE (SELECT CASE WHEN (count(distinct(resource_members.entity_id)) = 1) THEN CAST(min(resource_members.entity_id) AS SIGNED INTEGER) END AS anon_1 \nFROM resource_members \nWHERE resource_members.resource_type = 'CloudProject' AND resource_members.resource_id = CAST(loop_items.id AS SIGNED INTEGER) AND resource_members.entity_type = 'workspace' AND resource_members.status = 'approved') = {workspace_id} AND loop_items.resource_type IN ('project')"
    )
}

/// `db.refresh(member)`'s primary-key read.
fn refreshed_member_sql(member_id: i64) -> String {
    format!(
        "SELECT {REFRESHED_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.id = {member_id}"
    )
}

/// `collaboration_role`: interpret retained legacy grants on read.
fn collaboration_role(role: &str) -> &str {
    match role {
        "Owner" => "Maintainer",
        "Reporter" => "Viewer",
        other => other,
    }
}

/// The labels the target-user statement yields; the source's `db.get(User)`
/// renders every mapped column, the response reads these four.
#[derive(Debug, FromMysqlRow)]
struct TargetUserRow {
    #[mysql(rename = "users_id")]
    id: i32,
    #[mysql(rename = "users_user_name")]
    user_name: String,
    #[mysql(rename = "users_email")]
    email: Option<String>,
    #[mysql(rename = "users_is_active")]
    is_active: i8,
}

/// The existing membership row's flush-relevant columns.
#[derive(Debug, FromMysqlRow)]
struct ExistingMemberRow {
    #[mysql(rename = "resource_members_id")]
    id: i64,
    #[mysql(rename = "resource_members_role")]
    role: String,
    #[mysql(rename = "resource_members_status")]
    status: String,
}

/// The refreshed membership row's response-relevant columns.
#[derive(Debug, FromMysqlRow)]
struct RefreshedMemberRow {
    id: i64,
    role: String,
}

/// One project id resolved through the Workspace parent grant.
#[derive(Debug, FromMysqlRow)]
struct ProjectIdRow {
    #[mysql(rename = "loop_items_id")]
    id: String,
}

/// `WorkspaceMemberResponse` (`app.schemas.workspace`): `id`, `user_id`,
/// `user_name`, `email`, `role`.
#[derive(Debug, serde::Serialize, FromMysqlRow)]
struct WorkspaceMemberBody {
    id: i64,
    user_id: i32,
    user_name: String,
    email: Option<String>,
    role: String,
}

/// The pydantic enum error for `role`.
fn role_enum_error(input: &Value) -> Value {
    json!({
        "type": "enum",
        "loc": ["body", "role"],
        "msg": format!("Input should be {ROLE_ENUM_EXPECTED}"),
        "input": input,
        "ctx": {"expected": ROLE_ENUM_EXPECTED},
    })
}

/// `WorkspaceMemberCreate` validation, rendered as the application's
/// request-validation envelope.
fn parse(body: &Value) -> Result<Input, FastApiError> {
    let object = require_object(body)?;

    let mut errors = Vec::new();
    let user_id = match object.get("user_id") {
        None => {
            errors.push(json!({
                "type": "missing",
                "loc": ["body", "user_id"],
                "msg": "Field required",
                "input": body,
            }));
            None
        }
        Some(input) => match integer(input) {
            Some(value) if value >= 1 => Some(value),
            Some(_) => {
                errors.push(json!({
                    "type": "greater_than_equal",
                    "loc": ["body", "user_id"],
                    "msg": "Input should be greater than or equal to 1",
                    "input": input,
                    "ctx": {"ge": 1},
                }));
                None
            }
            None => {
                let (kind, message) = if input.is_string() {
                    (
                        "int_parsing",
                        "Input should be a valid integer, unable to parse string as an integer",
                    )
                } else if input.is_number() {
                    (
                        "int_from_float",
                        "Input should be a valid integer, got a number with a fractional part",
                    )
                } else {
                    ("int_type", "Input should be a valid integer")
                };
                errors.push(json!({
                    "type": kind,
                    "loc": ["body", "user_id"],
                    "msg": message,
                    "input": input,
                }));
                None
            }
        },
    };

    let role = parse_role(body, object.get("role"), errors)?;
    Ok(Input {
        user_id: user_id.expect("validated user_id"),
        role,
    })
}

mod edit;

fn parse_role(
    body: &Value,
    input: Option<&Value>,
    mut errors: Vec<Value>,
) -> Result<CollaborationRole, FastApiError> {
    let mut restricted = false;
    let role = match input {
        None => Some(CollaborationRole::Developer),
        Some(input) => match input {
            Value::String(name) => match name.as_str() {
                "Owner" | "Maintainer" => Some(CollaborationRole::Maintainer),
                "Developer" => Some(CollaborationRole::Developer),
                "Reporter" | "Viewer" => Some(CollaborationRole::Viewer),
                "RestrictedAnalyst" => {
                    restricted = true;
                    None
                }
                _ => {
                    errors.push(role_enum_error(input));
                    None
                }
            },
            _ => {
                errors.push(role_enum_error(input));
                None
            }
        },
    };

    if !errors.is_empty() {
        return Err(FastApiError::request_validation(Value::Array(errors)));
    }
    if restricted {
        return Err(FastApiError::request_validation(json!([{
            "type": "value_error",
            "loc": ["body"],
            "msg": "Value error, Only collaboration member roles may be assigned",
            "input": body,
            "ctx": {"error": "Only collaboration member roles may be assigned"},
        }])));
    }
    Ok(role.expect("validated role"))
}

/// FastAPI's unhandled-exception response for a failed transaction.
fn internal_server_error() -> FastApiError {
    FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

/// `add_member`: authorize, validate the target, upsert the membership, resolve
/// the Workspace projects, commit, then refresh the membership and the target
/// user for the response. The response lease keeps the refresh transaction open
/// until the HTTP body is released, like the source request session.
async fn member_add(
    project_state: Option<&wegent_project_coordination::ProjectState>,
    mysql: &MysqlService,
    workspace_id: i64,
    caller_id: i32,
    input: Input,
) -> Result<(WorkspaceMemberBody, ResponseBodyLease), FastApiError> {
    let owner_id = require_workspace_role(mysql, workspace_id, caller_id, "Maintainer")
        .await?
        .created_by_user_id;

    let (member_id, target_id, pending) = transaction_outcome::run(
        mysql,
        async |transaction| {
            let target: Option<TargetUserRow> = transaction
                .fetch_optional(user_by_id_sql(input.user_id), ())
                .await
                .map_err(internal_error)?;
            let target = target
                .filter(|user| user.is_active != 0)
                .ok_or_else(|| FastApiError::not_found("User not found"))?;

            // `ensure_human_member` reads the unfiltered membership row before
            // the owner-target rejection; the failed request still writes
            // nothing because the transaction rolls back.
            let existing: Option<ExistingMemberRow> = transaction
                .fetch_optional(existing_member_sql(workspace_id, target.id), ())
                .await
                .map_err(internal_error)?;
            if target.id == owner_id {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Use ownership transfer to change the Workspace owner",
                ));
            }

            let member_id = match existing {
                Some(member) => {
                    let role = input.role.stored();
                    if let Some(sql) = update_member_sql(
                        member.id,
                        role,
                        member.role != role,
                        member.status != "approved",
                    ) {
                        transaction.execute(sql, ()).await.map_err(internal_error)?;
                    }
                    member.id
                }
                None => {
                    let requested_at = chrono::Utc::now()
                        .naive_utc()
                        .format("%Y-%m-%d %H:%M:%S%.6f")
                        .to_string();
                    let execution = transaction
                        .execute(
                            insert_member_sql(
                                workspace_id,
                                target.id,
                                input.role.stored(),
                                &requested_at,
                            ),
                            (),
                        )
                        .await
                        .map_err(internal_error)?;
                    i64::try_from(execution.last_insert_id).map_err(|_| FastApiError::internal())?
                }
            };

            let projects: Vec<ProjectIdRow> = transaction
                .fetch_all(project_ids_sql(workspace_id), ())
                .await
                .map_err(internal_error)?;

            let pending = if projects.is_empty() {
                None
            } else {
                let state = project_state.ok_or_else(internal_server_error)?;
                let ids = projects.into_iter().map(|p| p.id).collect();
                Some(
                    wegent_project_coordination::loop_item_executions::revoke_workspace_work(
                        transaction,
                        state,
                        ids,
                        caller_id,
                        Some(target.id),
                    )
                    .await
                    .map_err(internal_error)?,
                )
            };
            Ok(Completion::Commit((member_id, target.id, pending)))
        },
        internal_server_error,
    )
    .await?;

    if let Some(pending) = pending {
        pending
            .publish(project_state.ok_or_else(internal_server_error)?)
            .await
            .map_err(internal_error)?;
    }
    let (body, lease) = transaction_outcome::run_until_response(
        mysql,
        move |transaction| {
            Box::pin(async move {
                let member: Option<RefreshedMemberRow> = transaction
                    .fetch_optional(refreshed_member_sql(member_id), ())
                    .await
                    .map_err(internal_error)?;
                let member = member.ok_or_else(FastApiError::internal)?;
                let target: Option<TargetUserRow> = transaction
                    .fetch_optional(user_by_id_sql(i64::from(target_id)), ())
                    .await
                    .map_err(internal_error)?;
                let target = target.ok_or_else(FastApiError::internal)?;
                Ok(Completion::Rollback(WorkspaceMemberBody {
                    id: member.id,
                    user_id: target.id,
                    user_name: target.user_name,
                    email: target.email,
                    role: collaboration_role(&member.role).to_string(),
                }))
            })
        },
        internal_server_error,
    )
    .await;
    Ok((body?, lease))
}

/// POST /api/v1/workspaces/{workspace_id}/members: the HTTP shell around
/// [`member_add`].
#[brz_http_server::post("/api/v1/workspaces/:workspace_id/members")]
async fn add_workspace_member(
    #[inject(state)] state: &WorkspaceState,
    workspace_id: i64,
    #[auth] current_user: SessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let input = parse(&body)?;
    let (body, lease) = member_add(
        Some(&state.project),
        &state.mysql,
        workspace_id,
        current_user.0.id,
        input,
    )
    .await?;
    let bytes = serde_json::to_vec(&body).map_err(|_| FastApiError::internal())?;
    Ok(
        Response::owned_bytes(StatusCode::CREATED, lease.hold(bytes))
            .content_type("application/json"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace_members::workspace_kind_sql;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value as Cell};

    const WORKSPACE_ID: i64 = 731;
    const OWNER_ID: i32 = 2665;
    const TARGET_ID: i32 = 71;

    fn kind_row(owner_id: i32) -> Row {
        vec![
            ("kinds_id", Cell::I64(WORKSPACE_ID)),
            ("kinds_user_id", Cell::I32(owner_id)),
            ("kinds_kind", Cell::Text("CollaborationWorkspace".into())),
            ("kinds_name", Cell::Text("商业测试小组".into())),
            ("kinds_namespace", Cell::Text("default".into())),
            ("kinds_json", Cell::Text("{}".into())),
            ("kinds_is_active", Cell::I8(1)),
            ("kinds_created_at", Cell::DateTime),
            ("kinds_updated_at", Cell::DateTime),
        ]
    }

    fn target_row() -> Row {
        vec![
            ("users_id", Cell::I32(TARGET_ID)),
            ("users_user_name", Cell::Text("shoufei".into())),
            ("users_email", Cell::Text("shoufei@example.com".into())),
            ("users_is_active", Cell::I8(1)),
        ]
    }

    fn developer_input() -> Input {
        parse(&json!({"user_id": TARGET_ID, "role": "Developer"})).unwrap()
    }

    #[test]
    fn route_is_registered_exactly_once_for_post() {
        let posts = crate::registered_routes()
            .iter()
            .filter(|(path, methods)| {
                *path == "/api/v1/workspaces/:workspace_id/members" && methods & (1 << 1) != 0
            })
            .count();
        assert_eq!(posts, 1);
    }

    #[test]
    fn body_validation_matches_the_pydantic_schema() {
        assert_eq!(
            parse(&json!({"user_id": 7})).unwrap().role,
            CollaborationRole::Developer
        );
        for (role, expected) in [
            ("Owner", CollaborationRole::Maintainer),
            ("Maintainer", CollaborationRole::Maintainer),
            ("Developer", CollaborationRole::Developer),
            ("Reporter", CollaborationRole::Viewer),
            ("Viewer", CollaborationRole::Viewer),
        ] {
            assert_eq!(
                parse(&json!({"user_id": 7, "role": role})).unwrap().role,
                expected,
                "role {role}"
            );
        }
        for (user_id, expected) in [
            (json!(7), 7),
            (json!(7.0), 7),
            (json!("7"), 7),
            (json!("7.0"), 7),
        ] {
            assert_eq!(
                parse(&json!({"user_id": user_id})).unwrap().user_id,
                expected
            );
        }

        let error = parse(&json!({"user_id": 0})).unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = error.body_json();
        let detail = &body["errors"][0];
        assert_eq!(detail["type"], "greater_than_equal");
        assert_eq!(detail["loc"], json!(["body", "user_id"]));
        assert_eq!(detail["ctx"]["ge"], 1);

        let error = parse(&json!({"user_id": "abc"})).unwrap_err();
        assert_eq!(error.body_json()["errors"][0]["type"], "int_parsing");

        let error = parse(&json!({"user_id": 7.5})).unwrap_err();
        assert_eq!(error.body_json()["errors"][0]["type"], "int_from_float");

        let error = parse(&json!({"user_id": 7, "role": "RestrictedAnalyst"})).unwrap_err();
        let body = error.body_json();
        let detail = &body["errors"][0];
        assert_eq!(detail["type"], "value_error");
        assert_eq!(detail["loc"], json!(["body"]));
        assert_eq!(
            detail["msg"],
            "Value error, Only collaboration member roles may be assigned"
        );
        assert_eq!(
            detail["ctx"]["error"],
            "Only collaboration member roles may be assigned"
        );

        let error = parse(&json!({"user_id": 7, "role": "Nonsense"})).unwrap_err();
        let detail = &error.body_json()["errors"][0];
        assert_eq!(detail["type"], "enum");
        assert_eq!(detail["loc"], json!(["body", "role"]));
        assert_eq!(
            detail["ctx"]["expected"],
            "'Owner', 'Maintainer', 'Developer', 'Reporter', 'Viewer' or 'RestrictedAnalyst'"
        );

        let error = parse(&json!({"user_id": 0, "role": "Nonsense"})).unwrap_err();
        let errors = error.body_json()["errors"].clone();
        assert_eq!(errors.as_array().unwrap().len(), 2);
        assert_eq!(errors[0]["loc"], json!(["body", "user_id"]));
        assert_eq!(errors[1]["loc"], json!(["body", "role"]));

        let error = parse(&json!({"user_id": 7, "role": null})).unwrap_err();
        assert_eq!(error.body_json()["errors"][0]["type"], "enum");
    }

    #[test]
    fn statements_match_the_recorded_shapes() {
        assert_eq!(
            user_by_id_sql(71),
            "SELECT users.id AS users_id, users.user_name AS users_user_name, users.password_hash AS users_password_hash, users.email AS users_email, users.git_info AS users_git_info, users.is_active AS users_is_active, users.`role` AS users_role, users.auth_source AS users_auth_source, users.preferences AS users_preferences, users.created_at AS users_created_at, users.updated_at AS users_updated_at \nFROM users \nWHERE users.id = 71"
        );
        assert_eq!(
            existing_member_sql(731, 71),
            "SELECT resource_members.id AS resource_members_id, resource_members.resource_type AS resource_members_resource_type, resource_members.resource_id AS resource_members_resource_id, resource_members.entity_type AS resource_members_entity_type, resource_members.entity_id AS resource_members_entity_id, resource_members.entity_display_name AS resource_members_entity_display_name, resource_members.user_id AS resource_members_user_id, resource_members.`role` AS resource_members_role, resource_members.status AS resource_members_status, resource_members.invited_by_user_id AS resource_members_invited_by_user_id, resource_members.share_link_id AS resource_members_share_link_id, resource_members.reviewed_by_user_id AS resource_members_reviewed_by_user_id, resource_members.reviewed_at AS resource_members_reviewed_at, resource_members.copied_resource_id AS resource_members_copied_resource_id, resource_members.requested_at AS resource_members_requested_at, resource_members.created_at AS resource_members_created_at, resource_members.updated_at AS resource_members_updated_at \nFROM resource_members \nWHERE resource_members.resource_type = 'Workspace' AND resource_members.resource_id = 731 AND resource_members.entity_type = 'user' AND resource_members.entity_id = '71' \n LIMIT 1"
        );
        assert_eq!(
            insert_member_sql(731, 71, "Developer", "2026-12-18 12:47:02.140559"),
            "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) VALUES ('Workspace', 731, 'user', '71', '', 71, 'Developer', 'approved', 0, 0, 0, '1970-01-01 00:00:00', 0, '2026-12-18 12:47:02.140559', now(), now())"
        );
        assert_eq!(
            project_ids_sql(731),
            "SELECT loop_items.id AS loop_items_id \nFROM loop_items \nWHERE (SELECT CASE WHEN (count(distinct(resource_members.entity_id)) = 1) THEN CAST(min(resource_members.entity_id) AS SIGNED INTEGER) END AS anon_1 \nFROM resource_members \nWHERE resource_members.resource_type = 'CloudProject' AND resource_members.resource_id = CAST(loop_items.id AS SIGNED INTEGER) AND resource_members.entity_type = 'workspace' AND resource_members.status = 'approved') = 731 AND loop_items.resource_type IN ('project')"
        );
        assert_eq!(
            refreshed_member_sql(18454),
            "SELECT resource_members.id, resource_members.resource_type, resource_members.resource_id, resource_members.entity_type, resource_members.entity_id, resource_members.entity_display_name, resource_members.user_id, resource_members.`role`, resource_members.status, resource_members.invited_by_user_id, resource_members.share_link_id, resource_members.reviewed_by_user_id, resource_members.reviewed_at, resource_members.copied_resource_id, resource_members.requested_at, resource_members.created_at, resource_members.updated_at \nFROM resource_members \nWHERE resource_members.id = 18454"
        );
        assert!(workspace_kind_sql(WORKSPACE_ID).contains("kinds.id = 731"));
    }

    #[test]
    fn update_member_writes_only_dirty_columns() {
        assert_eq!(
            update_member_sql(7, "Developer", true, true).as_deref(),
            Some(
                "UPDATE resource_members SET `role`='Developer', status='approved', updated_at=now() WHERE resource_members.id = 7"
            )
        );
        assert_eq!(
            update_member_sql(7, "Maintainer", false, true).as_deref(),
            Some(
                "UPDATE resource_members SET status='approved', updated_at=now() WHERE resource_members.id = 7"
            )
        );
        assert_eq!(update_member_sql(7, "Developer", false, false), None);
    }

    #[test]
    fn response_serializes_schema_order_with_nullable_email() {
        let body = WorkspaceMemberBody {
            id: 18454,
            user_id: 71,
            user_name: "shoufei".into(),
            email: None,
            role: "Developer".into(),
        };
        let rendered = serde_json::to_value(&body).unwrap();
        assert_eq!(
            rendered.as_object().unwrap().keys().collect::<Vec<_>>(),
            ["id", "user_id", "user_name", "email", "role"]
        );
        assert!(rendered["email"].is_null());
    }

    #[tokio::test]
    async fn new_member_follows_the_recorded_statement_order() {
        let db = MysqlRows::start_results(|sql| {
            if sql.starts_with("SELECT kinds.") {
                (kind_row(OWNER_ID), vec![kind_row(OWNER_ID)])
            } else if sql.starts_with("SELECT users.") {
                (target_row(), vec![target_row()])
            } else if sql.starts_with("SELECT resource_members.id,") {
                let row = vec![
                    ("id", Cell::I64(0)),
                    ("role", Cell::Text("Developer".into())),
                ];
                (row.clone(), vec![row])
            } else if sql.starts_with("SELECT resource_members.id AS resource_members_id") {
                (vec![("resource_members_id", Cell::I64(0))], Vec::new())
            } else {
                (
                    vec![("loop_items_id", Cell::Text(String::new()))],
                    Vec::new(),
                )
            }
        })
        .await;

        let (body, lease) = member_add(None, &db.mysql, WORKSPACE_ID, OWNER_ID, developer_input())
            .await
            .unwrap();
        drop(lease);

        assert_eq!(body.id, 0);
        assert_eq!(body.user_id, TARGET_ID);
        assert_eq!(body.user_name, "shoufei");
        assert_eq!(body.role, "Developer");

        // The owner short-circuits the caller membership read, so the recorded
        // sequence is kinds -> target user -> existing member -> projects ->
        // refreshed member -> target user again.
        assert_eq!(
            db.queries(),
            vec![
                workspace_kind_sql(WORKSPACE_ID),
                user_by_id_sql(i64::from(TARGET_ID)),
                existing_member_sql(WORKSPACE_ID, TARGET_ID),
                project_ids_sql(WORKSPACE_ID),
                refreshed_member_sql(0),
                user_by_id_sql(i64::from(TARGET_ID)),
            ]
        );
        let insert = db
            .requests()
            .into_iter()
            .find(|query| query.sql.starts_with("INSERT INTO resource_members"));
        let insert = insert.expect("membership insert");
        assert!(insert.sql.contains(
            "VALUES ('Workspace', 731, 'user', '71', '', 71, 'Developer', 'approved', 0, 0, 0, '1970-01-01 00:00:00', 0, '"
        ));
        assert!(insert.sql.ends_with("', now(), now())"));
        assert_eq!(insert.args, 0);
    }

    #[tokio::test]
    async fn existing_member_updates_dirty_columns_without_inserting() {
        let db = MysqlRows::start_results(|sql| {
            if sql.starts_with("SELECT kinds.") {
                (kind_row(OWNER_ID), vec![kind_row(OWNER_ID)])
            } else if sql.starts_with("SELECT users.") {
                (target_row(), vec![target_row()])
            } else if sql.starts_with("SELECT resource_members.id AS resource_members_id") {
                let row = vec![
                    ("resource_members_id", Cell::I64(7)),
                    ("resource_members_role", Cell::Text("Viewer".into())),
                    ("resource_members_status", Cell::Text("pending".into())),
                ];
                (row.clone(), vec![row])
            } else if sql.starts_with("SELECT resource_members.id,") {
                let row = vec![
                    ("id", Cell::I64(7)),
                    ("role", Cell::Text("Developer".into())),
                ];
                (row.clone(), vec![row])
            } else {
                (
                    vec![("loop_items_id", Cell::Text(String::new()))],
                    Vec::new(),
                )
            }
        })
        .await;

        let (body, lease) = member_add(None, &db.mysql, WORKSPACE_ID, OWNER_ID, developer_input())
            .await
            .unwrap();
        drop(lease);

        assert_eq!(body.id, 7);
        assert_eq!(body.role, "Developer");
        let requests = db.requests();
        assert!(
            !requests
                .iter()
                .any(|query| query.sql.starts_with("INSERT INTO resource_members"))
        );
        let update = requests
            .iter()
            .find(|query| query.sql.starts_with("UPDATE resource_members"))
            .expect("membership update");
        assert_eq!(
            update.sql,
            "UPDATE resource_members SET `role`='Developer', status='approved', updated_at=now() WHERE resource_members.id = 7"
        );
    }

    #[tokio::test]
    async fn owner_target_is_rejected_after_the_membership_read() {
        let db = MysqlRows::start_results(|sql| {
            if sql.starts_with("SELECT kinds.") {
                (kind_row(OWNER_ID), vec![kind_row(OWNER_ID)])
            } else if sql.starts_with("SELECT users.") {
                let row = vec![
                    ("users_id", Cell::I32(OWNER_ID)),
                    ("users_user_name", Cell::Text("jinhong6".into())),
                    ("users_email", Cell::Text("jinhong6@example.com".into())),
                    ("users_is_active", Cell::I8(1)),
                ];
                (row.clone(), vec![row])
            } else {
                (vec![("resource_members_id", Cell::I64(0))], Vec::new())
            }
        })
        .await;

        let mut input = developer_input();
        input.user_id = i64::from(OWNER_ID);
        let error = member_add(None, &db.mysql, WORKSPACE_ID, OWNER_ID, input)
            .await
            .err()
            .expect("owner target is rejected");
        assert_eq!(error.status(), StatusCode::CONFLICT);
        assert_eq!(
            error.detail_message(),
            Some("Use ownership transfer to change the Workspace owner")
        );
        assert_eq!(
            db.queries(),
            vec![
                workspace_kind_sql(WORKSPACE_ID),
                user_by_id_sql(i64::from(OWNER_ID)),
                existing_member_sql(WORKSPACE_ID, OWNER_ID),
            ]
        );
    }

    #[tokio::test]
    async fn inactive_target_is_not_found() {
        let db = MysqlRows::start_results(|sql| {
            if sql.starts_with("SELECT kinds.") {
                (kind_row(OWNER_ID), vec![kind_row(OWNER_ID)])
            } else {
                let row = vec![
                    ("users_id", Cell::I32(TARGET_ID)),
                    ("users_user_name", Cell::Text("shoufei".into())),
                    ("users_email", Cell::Text("shoufei@example.com".into())),
                    ("users_is_active", Cell::I8(0)),
                ];
                (row.clone(), vec![row])
            }
        })
        .await;

        let error = member_add(None, &db.mysql, WORKSPACE_ID, OWNER_ID, developer_input())
            .await
            .err()
            .expect("inactive target is rejected");
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(error.detail_message(), Some("User not found"));
    }
}
