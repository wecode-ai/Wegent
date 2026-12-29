// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    ApiResult, COLUMNS, FastApiError, Hook, LIVE, StatusCode, internal_error, invalid, missing,
    origin, parse_project_id,
};
use crate::{
    ProjectState,
    auth::{TransactionSessionUser, session_auth_error, session_user_in_transaction},
    loop_item_executions::TransactionView,
    loop_node_storage::{LoopNodeSchema, MYSQL_UNSET_DATETIME_SQL},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use brz_http_server::Response;
use brz_mysql::{MysqlTransaction, RequestMysql};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

use super::input;
use serde_json::{Value, json};

enum Change<'a> {
    Create(Value),
    Patch(&'a str, Value),
    Rotate(&'a str),
    Delete(&'a str),
}

#[brz_http_server::patch("/api/v1/cloud-projects/:project_id/incoming-hooks/:hook_id",group = project_coordination)]
#[expect(
    clippy::too_many_arguments,
    reason = "The route macro extracts each path parameter and header separately"
)]
async fn patch(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    hook_id: &str,
    #[header("host")] host: Option<&str>,
    #[header("x-forwarded-proto")] scheme: Option<&str>,
    #[auth] user: TransactionSessionUser,
    body: Value,
) -> ApiResult<Response> {
    mutate(
        state,
        &mysql,
        project_id,
        user,
        Change::Patch(hook_id, body),
        origin(host, scheme),
    )
    .await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/incoming-hooks",group = project_coordination)]
async fn create(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    #[header("host")] host: Option<&str>,
    #[header("x-forwarded-proto")] scheme: Option<&str>,
    #[auth] user: TransactionSessionUser,
    body: Value,
) -> ApiResult<Response> {
    mutate(
        state,
        &mysql,
        project_id,
        user,
        Change::Create(body),
        origin(host, scheme),
    )
    .await
}

#[brz_http_server::post("/api/v1/cloud-projects/:project_id/incoming-hooks/:hook_id/rotate",group = project_coordination)]
async fn rotate(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    hook_id: &str,
    #[header("host")] host: Option<&str>,
    #[header("x-forwarded-proto")] scheme: Option<&str>,
    #[auth] user: TransactionSessionUser,
) -> ApiResult<Response> {
    mutate(
        state,
        &mysql,
        project_id,
        user,
        Change::Rotate(hook_id),
        origin(host, scheme),
    )
    .await
}

#[brz_http_server::delete("/api/v1/cloud-projects/:project_id/incoming-hooks/:hook_id",group = project_coordination)]
async fn delete(
    #[inject(state)] state: &ProjectState,
    #[inject(mysql)] mysql: RequestMysql<'_>,
    project_id: &str,
    hook_id: &str,
    #[auth] user: TransactionSessionUser,
) -> ApiResult<Response> {
    mutate(
        state,
        &mysql,
        project_id,
        user,
        Change::Delete(hook_id),
        String::new(),
    )
    .await
}

fn token() -> ApiResult<String> {
    let mut bytes = [0; 24];
    getrandom::getrandom(&mut bytes).map_err(|_| FastApiError::internal())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

async fn read(
    tx: &mut impl MysqlTransaction,
    project: &str,
    id: &str,
    lock: bool,
) -> ApiResult<Hook> {
    let suffix = if lock { " FOR UPDATE" } else { "" };
    let sql = format!(
        "SELECT {COLUMNS} FROM loop_items WHERE id=? AND cloud_project_id=? AND resource_type='incoming_hook' AND {LIVE}{suffix}"
    );
    tx.fetch_optional(sql, (id, project))
        .await
        .map_err(internal_error)?
        .ok_or_else(missing)
}

async fn mutate(
    state: &ProjectState,
    mysql: &RequestMysql<'_>,
    project: &str,
    principal: TransactionSessionUser,
    change: Change<'_>,
    base: String,
) -> ApiResult<Response> {
    let status = if matches!(change, Change::Create(_)) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    let row = transaction_outcome::run(
        mysql,
        async move |tx| {
            let actor = session_user_in_transaction(tx, &principal.user_name)
                .await
                .map_err(session_auth_error)?;
            let db = TransactionView::new(tx, &state.mysql);
            let access = crate::board_snapshot::repository::BoardSnapshotRepository::new(&db)
                .project_with_role(parse_project_id(project)?, actor.id)
                .await
                .map_err(internal_error)?
                .ok_or_else(super::super::cloud_project_not_found)?;
            if !super::super::has_permission(&access.role, "Maintainer") {
                return Err(FastApiError::forbidden("Insufficient permission"));
            }
            let row = apply(tx, state, &access.project, actor.id, change).await?;
            Ok(Completion::Commit(row))
        },
        FastApiError::internal,
    )
    .await?;
    match row {
        None => Ok(Response::empty(StatusCode::NO_CONTENT)),
        Some(row) => {
            let body = serde_json::to_vec(&row.view(project, &base))
                .map_err(|_| FastApiError::internal())?;
            Ok(Response::owned_bytes(status, body).content_type("application/json"))
        }
    }
}

async fn apply(
    tx: &mut brz_mysql::MysqlTransactionService,
    state: &ProjectState,
    project: &crate::board_snapshot::repository::ProjectRow,
    actor: i32,
    change: Change<'_>,
) -> ApiResult<Option<Hook>> {
    let project_id = project.id.as_str();
    let id = match change {
        Change::Delete(id) => {
            read(tx, project_id, id, true).await?;
            let schema = LoopNodeSchema::load(tx).await.map_err(internal_error)?;
            let unset = schema.unset("due_at", MYSQL_UNSET_DATETIME_SQL);
            let sql = format!(
                "UPDATE loop_items SET status='disabled',deleted_at=NOW(),updated_at=NOW(),due_at={unset},updated_by_user_id=?,version=version+1 WHERE id=?"
            );
            tx.execute(sql, (actor, id)).await.map_err(internal_error)?;
            return Ok(None);
        }
        Change::Rotate(id) => {
            let hook = read(tx, project_id, id, true).await?;
            let mode = hook
                .metadata
                .as_ref()
                .and_then(|m| m.0["collection_mode"].as_str());
            if !matches!(mode, Some("webhook" | "hybrid")) {
                return Err(invalid("Only webhook subscriptions have public addresses"));
            }
            tx.execute("UPDATE loop_items SET public_id=?,updated_at=NOW(),updated_by_user_id=?,version=version+1 WHERE id=?",(token()?,actor,id)).await.map_err(internal_error)?;
            id.to_owned()
        }
        Change::Create(body) => {
            let cfg = input::parse(&body, None, project_id)?;
            input::validate(
                &TransactionView::new(tx, &state.mysql),
                &state.jwt_key,
                project,
                actor.into(),
                &cfg,
            )
            .await?;
            crate::project_store::insert(tx,"incoming_hook",json!({
                "public_id":token()?,"cloud_project_id":project_id,"name":cfg.name,
                "source":cfg.source,"status":cfg.status,"metadata":cfg.metadata,"due_at":cfg.due,
                "created_by_user_id":actor,"updated_by_user_id":actor
            })).await.map_err(internal_error)?
        }
        Change::Patch(id, body) => {
            let hook = read(tx, project_id, id, true).await?;
            let cfg = input::parse(&body, Some(&hook), project_id)?;
            input::validate(
                &TransactionView::new(tx, &state.mysql),
                &state.jwt_key,
                project,
                hook.created_by_user_id.unwrap_or_default(),
                &cfg,
            )
            .await?;
            update(tx, id, actor, cfg).await?;
            id.to_owned()
        }
    };
    Ok(Some(read(tx, project_id, &id, false).await?))
}

async fn update(
    tx: &mut impl MysqlTransaction,
    id: &str,
    actor: i32,
    cfg: input::Settings,
) -> ApiResult<()> {
    let due = if let Some(date) = cfg.due {
        wegent_backend_persistence::sql_support::quote_sql_literal(&date)
    } else {
        LoopNodeSchema::load(tx)
            .await
            .map_err(internal_error)?
            .unset("due_at", MYSQL_UNSET_DATETIME_SQL)
            .to_owned()
    };
    let sql = format!(
        "UPDATE loop_items SET name=?,status=?,metadata=?,due_at={due},updated_by_user_id=?,updated_at=NOW(),version=version+1 WHERE id=?"
    );
    tx.execute(
        sql,
        (cfg.name, cfg.status, cfg.metadata.to_string(), actor, id),
    )
    .await
    .map_err(internal_error)?;
    Ok(())
}
