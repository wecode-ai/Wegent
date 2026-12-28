// SPDX-License-Identifier: Apache-2.0

//! Direct project grants, followed by a fresh permission view after commit.
use super::super::{
    MEMBERSHIP_COLUMNS, MemberResponse, approved_membership_on, collaboration_role, has_permission,
    workspace_kind_on,
};
use super::{Sources, User, response};
use crate::{
    ProjectState,
    auth::{TransactionSessionUser, session_auth_error, session_user_in_transaction},
    board_snapshot::repository::BoardSnapshotRepository,
    cloud_projects::{
        WORKSPACE_ID_COLUMN, cloud_project_not_found, internal_error, parse_project_id,
    },
    http_compat::FastApiError,
    loop_item_executions::{TransactionView, revoke_unauthorized_project_work},
    loop_node_storage::{LoopNodeSchema, json_literal},
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction, RequestMysql};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

mod edit;

struct Input {
    user_id: i32,
    role: &'static str,
    description: String,
}

fn parse(body: &Value) -> Result<Input, FastApiError> {
    let invalid = |key: &str, kind: &str, msg: &str| {
        let mut error =
            json!({"type":kind,"loc":["body",key],"msg":msg,"input":body.get(key).unwrap_or(body)});
        match kind {
            "enum" => {
                error["ctx"] = json!({"expected": msg.trim_start_matches("Input should be ")})
            }
            "value_error" => {
                error["ctx"] = json!({"error": msg.trim_start_matches("Value error, ")})
            }
            "string_too_long" => error["ctx"] = json!({"max_length":2000}),
            _ => {}
        }
        FastApiError::request_validation(json!([error]))
    };
    let user_id = crate::cloud_projects::write_input::positive_id(body, "user_id")?;
    let user_id = i32::try_from(user_id).map_err(|_| FastApiError::not_found("User not found"))?;
    let role = match body.get("role").map(Value::as_str) {
        None | Some(Some("Developer")) => "Developer",
        Some(Some("Owner" | "Maintainer")) => "Maintainer",
        Some(Some("Reporter" | "Viewer")) => "Viewer",
        Some(Some("RestrictedAnalyst")) => {
            return Err(invalid(
                "role",
                "value_error",
                "Value error, Only project member roles may be assigned",
            ));
        }
        _ => {
            return Err(invalid(
                "role",
                "enum",
                "Input should be 'Owner', 'Maintainer', 'Developer', 'Reporter', 'Viewer' or 'RestrictedAnalyst'",
            ));
        }
    };
    let description = match body.get("capability_description") {
        None => "",
        Some(v) => v.as_str().ok_or_else(|| {
            invalid(
                "capability_description",
                "string_type",
                "Input should be a valid string",
            )
        })?,
    };
    if description.chars().count() > 2000 {
        return Err(invalid(
            "capability_description",
            "string_too_long",
            "String should have at most 2000 characters",
        ));
    }
    Ok(Input {
        user_id,
        role,
        description: description.trim().into(),
    })
}

#[derive(FromMysqlRow)]
struct Project {
    #[mysql(rename = "anon_1")]
    workspace_id: Option<i64>,
    #[mysql(rename = "loop_items_metadata")]
    metadata: Option<Json<Value>>,
}
#[derive(FromMysqlRow)]
struct Direct {
    #[mysql(rename = "resource_members_id")]
    id: i32,
    #[mysql(rename = "resource_members_role")]
    role: String,
    #[mysql(rename = "resource_members_status")]
    status: String,
}
#[derive(FromMysqlRow)]
struct Subject {
    #[mysql(rename = "users_user_name")]
    name: String,
    #[mysql(rename = "users_email")]
    email: Option<String>,
    #[mysql(rename = "users_is_active")]
    active: bool,
}

async fn project(
    tx: &mut impl MysqlTransaction,
    id: i64,
    lock: bool,
) -> MysqlResult<Option<Project>> {
    let (id, suffix) = if lock {
        (id.to_string(), " FOR UPDATE")
    } else {
        (format!("'{id}'"), "")
    };
    tx.fetch_optional(format!("SELECT {WORKSPACE_ID_COLUMN}, loop_items.metadata AS loop_items_metadata FROM loop_items WHERE loop_items.id = {id} AND loop_items.resource_type IN ('project'){suffix}"),()).await
}
async fn subject(tx: &mut impl MysqlTransaction, id: i32) -> MysqlResult<Option<Subject>> {
    tx.fetch_optional(
        format!(
            "SELECT users.user_name AS users_user_name, users.email AS users_email, users.is_active AS users_is_active FROM users WHERE users.id = {id}"
        ),
        (),
    )
    .await
}
async fn direct(tx: &mut impl MysqlTransaction, id: i64, uid: i32) -> MysqlResult<Option<Direct>> {
    tx.fetch_optional(format!("SELECT resource_members.id AS resource_members_id, {MEMBERSHIP_COLUMNS} FROM resource_members WHERE resource_members.resource_type = 'CloudProject' AND resource_members.resource_id = {id} AND resource_members.entity_type = 'user' AND resource_members.entity_id = '{uid}' LIMIT 1"),()).await
}
fn capabilities(metadata: &Value) -> serde_json::Map<String, Value> {
    metadata["member_capabilities"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| {
            let s = v.as_str()?.trim();
            (!s.is_empty()).then(|| (k.clone(), json!(s)))
        })
        .collect()
}
fn updated_metadata(previous: &Value, input: &Input) -> Value {
    let mut map = previous.as_object().cloned().unwrap_or_default();
    let mut caps = capabilities(previous);
    let key = input.user_id.to_string();
    if input.description.is_empty() {
        caps.remove(&key);
    } else {
        caps.insert(key, json!(input.description));
    }
    if caps.is_empty() {
        map.remove("member_capabilities");
    } else {
        map.insert("member_capabilities".into(), Value::Object(caps));
    }
    Value::Object(map)
}

async fn save(
    tx: &mut impl MysqlTransaction,
    id: i64,
    project: Project,
    input: &Input,
) -> MysqlResult<()> {
    let uid = input.user_id;
    let role = input.role;
    let grant = direct(tx, id, uid).await?;
    let old = project.metadata.map(|v| v.0).unwrap_or(Value::Null);
    let new = updated_metadata(&old, input);
    LoopNodeSchema::load(tx).await?;
    if new != old {
        tx.execute(
            format!(
                "UPDATE loop_items SET metadata={}, updated_at=now() WHERE loop_items.id = '{id}'",
                json_literal(&new)
            ),
            (),
        )
        .await?;
    }
    if let Some(row) = grant {
        let mut changes = Vec::new();
        if row.role != role {
            changes.push(format!("`role`='{role}'"));
        }
        if row.status != "approved" {
            changes.push("status='approved'".into());
        }
        if !changes.is_empty() {
            tx.execute(format!("UPDATE resource_members SET {}, updated_at=now() WHERE resource_members.id = {}",changes.join(", "),row.id),()).await?;
        }
    } else {
        let requested = chrono::Utc::now()
            .naive_utc()
            .format("%Y-%m-%d %H:%M:%S%.6f")
            .to_string();
        tx.execute(format!("INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, updated_at) VALUES ('CloudProject', {id}, 'user', '{uid}', '', {uid}, '{role}', 'approved', 0, 0, 0, '1970-01-01 00:00:00', 0, '{requested}', now(), now())"),()).await?;
    }
    Ok(())
}

async fn current_member(
    mut tx: &mut impl MysqlTransaction,
    id: i64,
    uid: i32,
) -> Result<Option<MemberResponse>, FastApiError> {
    let entity = project(tx, id, false)
        .await
        .map_err(internal_error)?
        .ok_or_else(cloud_project_not_found)?;
    let Some(target) = subject(tx, uid).await.map_err(internal_error)? else {
        return Ok(None);
    };
    let metadata = entity.metadata.map(|m| m.0).unwrap_or(Value::Null);
    let restricted = metadata["membership_mode"]
        .as_str()
        .is_some_and(|mode| mode != "inherit");
    let mut inherited = None;
    if target.active
        && let Some(w) = workspace_kind_on(&mut tx, entity.workspace_id)
            .await
            .map_err(internal_error)?
        && w.kind == "CollaborationWorkspace"
        && w.is_active
    {
        inherited = if w.user_id == uid {
            Some("Maintainer".to_owned())
        } else {
            approved_membership_on(&mut tx, "Workspace", w.id, uid)
                .await
                .map_err(internal_error)?
                .map(|g| collaboration_role(&g.role).to_owned())
                .filter(|role| !restricted || has_permission(role, "Maintainer"))
        };
    }
    let approved = approved_membership_on(&mut tx, "CloudProject", id, uid)
        .await
        .map_err(internal_error)?;
    let grant = direct(tx, id, uid).await.map_err(internal_error)?;
    if approved.is_none() && inherited.is_none() {
        return Ok(None);
    }
    let sources = Sources {
        direct_id: grant.map(|g| g.id),
        direct: approved.map(|g| collaboration_role(&g.role).to_owned()),
        inherited,
    };
    let caps = capabilities(&metadata)
        .into_iter()
        .filter_map(|(k, v)| Some((k, v.as_str()?.to_owned())))
        .collect();
    Ok(Some(response(
        User {
            id: uid,
            user_name: target.name,
            email: target.email,
        },
        &sources,
        entity.workspace_id.unwrap_or_default(),
        &caps,
        true,
    )))
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/members",group=project_coordination)]
async fn add_project_member(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let id = parse_project_id(project_id)?;
    let input = parse(&body)?;
    let uid = input.user_id;
    grant_member(
        state,
        &mysql,
        id,
        input,
        Actor::Session(&principal.user_name),
    )
    .await?;
    let (view, lease) = transaction_outcome::run_until_response(
        &state.mysql,
        move |tx| Box::pin(async move { Ok(Completion::Rollback(reload(tx, id, uid).await?)) }),
        FastApiError::internal,
    )
    .await;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        lease.hold(serde_json::to_vec(&view?).map_err(|_| FastApiError::internal())?),
    )
    .content_type("application/json"))
}

#[brz_http_server::post("/api/v1/projects/:project_id/members",group=project_coordination)]
async fn add_project_member_alias(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    add_project_member(state, mysql, project_id, principal, body).await
}

async fn reload(
    tx: &mut impl MysqlTransaction,
    id: i64,
    uid: i32,
) -> Result<MemberResponse, FastApiError> {
    current_member(tx, id, uid)
        .await?
        .ok_or_else(FastApiError::internal)
}

#[derive(Clone, Copy)]
enum Actor<'a> {
    Session(&'a str),
    Mcp(i32),
}

enum GrantOutcome {
    Existing(MemberResponse),
    Granted(crate::loop_item_executions::PendingCancellations),
}

async fn grant_member(
    state: &ProjectState,
    mysql: &impl brz_mysql::Mysql<Transaction = brz_mysql::MysqlTransactionService>,
    id: i64,
    input: Input,
    actor: Actor<'_>,
) -> Result<Option<MemberResponse>, FastApiError> {
    let preserve = matches!(actor, Actor::Mcp(_));
    let uid = input.user_id;
    let pending = transaction_outcome::run(
        mysql,
        async |tx| {
            let actor = match actor {
                Actor::Mcp(uid) => uid,
                Actor::Session(name) => {
                    session_user_in_transaction(tx, name)
                        .await
                        .map_err(session_auth_error)?
                        .id
                }
            };
            let locked = project(tx, id, true)
                .await
                .map_err(internal_error)?
                .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Project not found"))?;
            let access = BoardSnapshotRepository::new(&TransactionView::new(tx, &state.mysql))
                .require_cloud_project_role(id, actor)
                .await
                .map_err(internal_error)?
                .ok_or_else(cloud_project_not_found)?;
            if !has_permission(&access.role, "Maintainer") {
                return Err(FastApiError::forbidden("Insufficient permission"));
            }
            if (preserve || actor != uid)
                && !subject(tx, uid)
                    .await
                    .map_err(internal_error)?
                    .is_some_and(|user| user.active)
            {
                return Err(FastApiError::detail(
                    StatusCode::NOT_FOUND,
                    "User not found",
                ));
            }
            if preserve && let Some(existing) = current_member(tx, id, uid).await? {
                return Ok(Completion::Rollback(GrantOutcome::Existing(existing)));
            }
            save(tx, id, locked, &input).await.map_err(internal_error)?;
            let pending = revoke_unauthorized_project_work(tx, state, id, actor, None, Some(uid))
                .await
                .map_err(internal_error)?;
            Ok(Completion::Commit(GrantOutcome::Granted(pending)))
        },
        FastApiError::internal,
    )
    .await?;
    let pending = match pending {
        GrantOutcome::Granted(pending) => pending,
        GrantOutcome::Existing(existing) => return Ok(Some(existing)),
    };
    crate::cloud_projects::workbenches::invalidate_project(state, id).await;
    pending.publish(state).await.map_err(internal_error)?;
    Ok(None)
}

/// MCP invitations preserve both direct and inherited access, unlike REST role edits.
pub async fn invite_member(
    state: &ProjectState,
    id: i64,
    actor: i32,
    body: &Value,
) -> Result<MemberResponse, FastApiError> {
    let input = parse(body)?;
    let uid = input.user_id;
    if let Some(existing) = grant_member(state, &state.mysql, id, input, Actor::Mcp(actor)).await? {
        return Ok(existing);
    }
    transaction_outcome::run(
        &state.mysql,
        async |tx| Ok(Completion::Rollback(reload(tx, id, uid).await?)),
        FastApiError::internal,
    )
    .await
}

/// Board membership edits must not promote an inherited grant on a capability-only edit.
pub async fn edit_member(
    state: &ProjectState,
    id: i64,
    actor: i32,
    body: &Value,
    remove: bool,
) -> Result<Value, FastApiError> {
    let mut input = parse(body)?;
    let uid = input.user_id;
    let (value, pending) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let locked = project(tx, id, true)
                .await
                .map_err(internal_error)?
                .ok_or_else(cloud_project_not_found)?;
            let access =
                BoardSnapshotRepository::new(&TransactionView::new(tx, &state.mysql))
                    .require_cloud_project_role(id, actor)
                    .await
                    .map_err(internal_error)?
                    .ok_or_else(cloud_project_not_found)?;
            if !has_permission(&access.role, "Maintainer") {
                return Err(FastApiError::forbidden("Insufficient permission"));
            }
            let old = current_member(tx, id, uid).await?;
            if remove {
                // Pending or rejected direct grants are still removable even
                // when no effective membership exists. Inherited-only
                // memberships keep the parent Workspace conflict.
                let Some(grant) = direct(tx, id, uid).await.map_err(internal_error)? else {
                    if old.is_none() {
                        return Err(FastApiError::not_found("Project member not found"));
                    }
                    return Err(FastApiError::detail(
                        StatusCode::CONFLICT,
                        "Inherited membership must be changed in the parent Workspace",
                    ));
                };
                tx.execute("DELETE FROM resource_members WHERE id=?", (grant.id,))
                    .await
                    .map_err(internal_error)?;
                input.description.clear();
            } else {
                let active = subject(tx, uid)
                    .await
                    .map_err(internal_error)?
                    .is_some_and(|user| user.active);
                let old = old
                    .filter(|_| active)
                    .ok_or_else(|| FastApiError::not_found("Project member not found"))?;
                if body.get("capability_description").is_none() {
                    input.description = old.capability_description;
                }
            }
            if !remove && body.get("role").is_some() {
                save(tx, id, locked, &input).await.map_err(internal_error)?;
            } else {
                let previous = locked.metadata.map(|v| v.0).unwrap_or_default();
                let next = updated_metadata(&previous, &input);
                if next != previous {
                    tx.execute(
                        "UPDATE loop_items SET metadata=?,updated_at=NOW() WHERE id=?",
                        (Json(next), id.to_string()),
                    )
                    .await
                    .map_err(internal_error)?;
                }
            }
            let pending =
                revoke_unauthorized_project_work(tx, state, id, actor, None, Some(uid))
                    .await
                    .map_err(internal_error)?;
            let view = if remove {
                let inherited = current_member(tx, id, uid)
                    .await?
                    .and_then(|member| member.inherited_role);
                json!({"user_id":uid,"direct_role":null,"inherited_role":inherited,"role":inherited})
            } else {
                json!(reload(tx, id, uid).await?)
            };
            Ok(Completion::Commit((view, pending)))
        },
        FastApiError::internal,
    )
    .await?;
    crate::cloud_projects::workbenches::invalidate_project(state, id).await;
    pending.publish(state).await.map_err(internal_error)?;
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_roles_and_target() {
        assert_eq!(parse(&json!({"user_id":"7"})).unwrap().role, "Developer");
        for user_id in [json!(7.0), json!("7.0"), json!(7)] {
            assert_eq!(parse(&json!({"user_id":user_id})).unwrap().user_id, 7);
        }
        for (role, want) in [("Owner", "Maintainer"), ("Reporter", "Viewer")] {
            assert_eq!(parse(&json!({"user_id":7,"role":role})).unwrap().role, want);
        }
        let error = parse(&json!({"user_id":7,"role":"RestrictedAnalyst"}))
            .err()
            .unwrap();
        assert_eq!(
            error.body_json()["errors"][0]["ctx"]["error"],
            "Only project member roles may be assigned"
        );
        for value in [
            json!({}),
            json!({"user_id":0}),
            json!({"user_id":7,"role":"RestrictedAnalyst"}),
            json!({"user_id":7,"capability_description":"人".repeat(2001)}),
        ] {
            assert!(parse(&value).is_err());
        }
    }
    #[test]
    fn updates_only_member_capabilities_and_removes_empty_map() {
        let base = json!({"visibility":"private","member_capabilities":{"5":" a ","8":" "}});
        let grant = parse(&json!({"user_id":7,"capability_description":" b "})).unwrap();
        let new = updated_metadata(&base, &grant);
        assert_eq!(
            new,
            json!({"visibility":"private","member_capabilities":{"5":"a","7":"b"}})
        );
        let remove = parse(&json!({"user_id":5})).unwrap();
        assert_eq!(
            updated_metadata(&base, &remove),
            json!({"visibility":"private"})
        );
    }
}
