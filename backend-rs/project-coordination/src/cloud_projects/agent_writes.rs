// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//! Project chat definitions and their project-owned resources.
mod agreements;
mod binding;
mod models;
mod persistence;
mod request;
mod team;
mod view;

use super::runner_selection::native_shell;
use super::{cloud_project_not_found, internal_error, members, parse_project_id};
use crate::{
    ProjectState,
    board_snapshot::{
        agents, permissions,
        repository::{AgentRow, BoardSnapshotRepository, has_permission},
    },
    http_compat::FastApiError,
    loop_item_executions::{
        PendingCancellations, TransactionView, revoke_unauthorized_project_work,
        runner_eligibility::ChatAgentRow,
    },
    loop_node_storage::{LoopNodeSchema, json_literal},
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{
    FromMysqlRow, Json, Mysql, MysqlResult, MysqlTransaction, MysqlTransactionService, RequestMysql,
};
use request::Input;
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as quote,
    transaction_outcome::{self, Completion},
};
use wegent_identity::auth::{
    TransactionSessionUser, UserRow, session_auth_error, session_user_in_transaction,
};
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

fn unprocessable(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, message)
}
fn revoked() -> FastApiError {
    unprocessable("Agent resource authorization is revoked or unavailable")
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/chat-agents",group=project_coordination)]
async fn create_project_chat_agent(
    #[inject(state)] state: &Arc<ProjectState>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    write(state, &mysql, project_id, None, principal, body).await
}

#[brz_http_server::patch("/api/v1/cloud-projects/:project_id/chat-agents/:agent_id",group=project_coordination)]
async fn update_project_chat_agent(
    #[inject(state)] state: &Arc<ProjectState>,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    agent_id: &str,
    #[auth] principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    write(state, &mysql, project_id, Some(agent_id), principal, body).await
}

struct Scope<'a> {
    state: &'a ProjectState,
    user: &'a UserRow,
    project_id: i64,
    workspace_id: Option<i64>,
}

enum WriteError {
    Response(FastApiError),
    Deadlock(brz_mysql::MysqlError),
}

impl From<FastApiError> for WriteError {
    fn from(error: FastApiError) -> Self {
        Self::Response(error)
    }
}

fn write_mysql_error(error: brz_mysql::MysqlError) -> WriteError {
    if error.database_code() == Some(1213) {
        WriteError::Deadlock(error)
    } else {
        WriteError::Response(internal_error(error))
    }
}

fn write_transaction_error() -> WriteError {
    WriteError::Response(FastApiError::internal())
}

async fn write(
    state: &Arc<ProjectState>,
    mysql: &RequestMysql<'_>,
    project_id: &str,
    agent_id: Option<&str>,
    principal: TransactionSessionUser,
    body: Value,
) -> Result<Response, FastApiError> {
    const MAX_DEADLOCK_ATTEMPTS: usize = 3;
    let project_id = parse_project_id(project_id)?;
    let create = agent_id.is_none();
    let mut attempt = 0;
    let (user, id, pending) = loop {
        attempt += 1;
        match write_once(state, mysql, project_id, agent_id, &principal, body.clone()).await {
            Ok(outcome) => break outcome,
            Err(WriteError::Deadlock(error)) if attempt < MAX_DEADLOCK_ATTEMPTS => {
                tracing::warn!(
                    project_id,
                    create,
                    attempt,
                    %error,
                    "Restarting project chat Agent write after MySQL deadlock"
                );
            }
            Err(WriteError::Deadlock(error)) => return Err(internal_error(error)),
            Err(WriteError::Response(error)) => return Err(error),
        }
    };
    if let Some(pending) = pending {
        pending.publish(state).await.map_err(internal_error)?;
    }
    let owned = Arc::clone(state);
    let (body, lease) = transaction_outcome::run_until_response(
        &state.mysql,
        move |tx| {
            Box::pin(async move {
                let row = persistence::refresh(tx, &id)
                    .await
                    .map_err(internal_error)?;
                let query = TransactionView::new(tx, &owned.mysql);
                let scope = Scope {
                    state: &owned,
                    user: &user,
                    project_id,
                    workspace_id: None,
                };
                let view = view::render(&query, &scope, &row, create).await?;
                Ok(Completion::Rollback(
                    serde_json::to_vec(&view).map_err(|_| FastApiError::internal())?,
                ))
            })
        },
        FastApiError::internal,
    )
    .await;
    let status = if create {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok(Response::owned_bytes(status, lease.hold(body?)).content_type("application/json"))
}

async fn write_once(
    state: &Arc<ProjectState>,
    mysql: &RequestMysql<'_>,
    project_id: i64,
    agent_id: Option<&str>,
    principal: &TransactionSessionUser,
    body: Value,
) -> Result<(UserRow, String, Option<PendingCancellations>), WriteError> {
    let create = agent_id.is_none();
    transaction_outcome::run(
        mysql,
        async |tx| {
            let user = session_user_in_transaction(tx, &principal.user_name)
                .await
                .map_err(session_auth_error)?;
            let input = Input::parse(body, create)?;
            let query = TransactionView::new(tx, &state.mysql);
            let repository = BoardSnapshotRepository::new(&query);
            let access = repository
                .require_cloud_project_role(project_id, user.id)
                .await
                .map_err(write_mysql_error)?
                .ok_or_else(cloud_project_not_found)?;
            if !has_permission(&access.role, "Maintainer") {
                return Err(FastApiError::forbidden("Insufficient permission").into());
            }
            let (mut agent, editor) = match agent_id {
                None => (
                    persistence::new_agent(project_id, user.id, &input),
                    Some(user.id),
                ),
                Some(id) => persistence::existing(&query, project_id, id, user.id, &input).await?,
            };
            let previous = persistence::values(&agent, editor);
            let scope = Scope {
                state,
                user: &user,
                project_id,
                workspace_id: access.workspace_id,
            };
            let creator = agent.created_by_user_id == Some(user.id);
            let initial = agent
                .metadata
                .take()
                .map(|v| v.0)
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            let mut meta = input.metadata(initial.clone(), creator)?;
            if input.changes_policy() && meta["runtime"] != "wegent" {
                binding::validate_policies(&query, &scope, &meta, &meta["runtime"]).await?;
            }
            let team_backed = meta["runtime"] == "wegent";
            let project_only = meta["authorization_version"] == 3;
            if input.share_with_project && !project_only
                || project_only
                    && (input.share_with_workspace
                        || !team_backed
                        || meta["visibility"] == "private"
                        || (!create && meta["wegent_team_id"] != initial["wegent_team_id"]))
            {
                return Err(unprocessable("Invalid project Agent authorization scope").into());
            }
            if team_backed
                && (input.status.as_deref() != Some("archived") || input.changes_policy())
            {
                team::authorize(&query, &scope, user.id, &meta, &input, None).await?;
                // A workspace grant must not silently undo an owner's explicit departure.
                if let Some(team_id) = meta["wegent_team_id"].as_i64() {
                    let restricted: Option<(i64,)> = query
                        .fetch_optional(
                            agreements::records::restricted(),
                            (team_id, project_id.to_string(), user.id),
                        )
                        .await
                        .map_err(write_mysql_error)?;
                    if restricted.is_some() {
                        return Err(FastApiError::forbidden(
                            "Project invitation requires owner approval",
                        )
                        .into());
                    }
                }
                agent.device_id = None;
                agent.local_project_id = None;
            }
            binding::apply(&query, &scope, &input, &mut agent, &mut meta).await?;
            if let Some(name) = &input.name {
                agent.name = Some(name.clone());
                agent.title = Some(name.clone());
            }
            if let Some(description) = &input.capability_description {
                agent.description = Some(description.trim().to_string());
            }
            if let Some(status) = &input.status {
                agent.status = Some(status.clone());
            }

            agent.metadata = Some(Json(meta));
            drop(query);
            let pending = if create {
                persistence::insert(tx, &agent, user.id)
                    .await
                    .map_err(write_mysql_error)?;
                if !team_backed {
                    persistence::share(tx, &scope, &agent).await?;
                }
                None
            } else {
                if input.status.as_deref() == Some("active") {
                    if !team_backed && input.share_with_workspace {
                        persistence::share(tx, &scope, &agent).await?;
                    }
                    let query = TransactionView::new(tx, &state.mysql);
                    if team_backed {
                        team::binding(
                            &query,
                            scope.project_id,
                            scope.workspace_id,
                            agent.bot_config().wegent_team_id(),
                            None,
                            project_only,
                        )
                        .await?;
                    } else {
                        view::require_grant(&query, &agent, scope.workspace_id).await?;
                    }
                }
                persistence::update(tx, &mut agent, previous, &initial, user.id)
                    .await
                    .map_err(write_mysql_error)?;
                let current = ChatAgentRow {
                    id: agent.id.clone(),
                    cloud_project_id: agent.cloud_project_id.clone(),
                    status: agent.status.clone().unwrap_or_default(),
                    name: agent.name.clone(),
                    title: agent.title.clone(),
                    created_by_user_id: agent.created_by_user_id.map(i64::from),
                    deleted_at: agent.deleted_at,
                    metadata: agent.metadata.take(),
                };
                Some(
                    revoke_unauthorized_project_work(
                        tx,
                        state,
                        project_id,
                        user.id,
                        Some(&current),
                        None,
                    )
                    .await
                    .map_err(write_mysql_error)?,
                )
            };
            Ok(Completion::Commit((user, agent.id, pending)))
        },
        write_transaction_error,
    )
    .await
}

#[cfg(test)]
pub(super) async fn create_project_binding(mysql: &brz_mysql::MysqlService, body: Value) -> String {
    let input = Input::parse(body, true).unwrap();
    let meta = input.metadata(json!({}), true).unwrap();
    let mut agent = persistence::new_agent(1001, 7, &input);
    mysql
        .with_transaction(async |tx| {
            let query = TransactionView::new(tx, mysql);
            team::authorize_binding(&query, 7, 1001, Some(2001), &meta, &input)
                .await
                .unwrap();
            drop(query);
            agent.metadata = Some(Json(meta.clone()));
            persistence::insert(tx, &agent, 7).await
        })
        .await
        .unwrap();
    agent.id
}
