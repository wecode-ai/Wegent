// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Stored authorization for the external Connector App API.

use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlError, MysqlResult};
use serde::Serialize;

use crate::apps_installed::{
    connection::{self, ConnectorConnection},
    db, service,
};
use crate::http_compat::FastApiError;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthorizationStatus {
    Authorized,
    AuthorizationRequired,
    NotRequired,
}

pub async fn lookup<M: Mysql>(
    mysql: &M,
    user_id: i64,
    slug: &str,
) -> Result<(i64, AuthorizationStatus), FastApiError> {
    let user = db::find_user_by_id(mysql, user_id)
        .await
        .map_err(lookup_failed)?
        .filter(|user| user.users_is_active)
        .ok_or_else(|| FastApiError::unauthorized("User not found or inactive"))?;
    let app = db::find_connector_app(mysql, slug)
        .await
        .map_err(lookup_failed)?
        .as_ref()
        .map(service::row_to_app)
        .filter(|app| app.slug == slug && service::is_visible(app, &user))
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Connector app not found"))?;
    let status = match app.auth_type.as_str() {
        "none" => AuthorizationStatus::NotRequired,
        "oauth2" => {
            if has_current_grant(mysql, &app, user_id)
                .await
                .map_err(lookup_failed)?
            {
                AuthorizationStatus::Authorized
            } else {
                AuthorizationStatus::AuthorizationRequired
            }
        }
        _ => {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Connector app does not use OAuth",
            ));
        }
    };
    Ok((app.id, status))
}

pub(crate) async fn has_current_grant<M: Mysql>(
    mysql: &M,
    app: &service::ConnectorApp,
    user_id: i64,
) -> MysqlResult<bool> {
    let row = db::find_connector_connection(mysql, &app.slug, user_id).await?;
    let grant = row.as_ref().map(ConnectorConnection::from_row);
    if !connection::is_usable(grant.as_ref()) {
        return Ok(false);
    }
    if app.slug == "github" {
        return Ok(true);
    }
    let Some(id) = grant.and_then(|grant| grant.oauth_registration_id) else {
        return Ok(false);
    };
    Ok(db::oauth_registration_owners(mysql, vec![id])
        .await?
        .into_iter()
        .any(|owner| owner.registration_id == id && owner.app_id == app.id))
}

fn lookup_failed(error: MysqlError) -> FastApiError {
    tracing::error!(%error, "external connector authorization lookup failed");
    FastApiError::unhandled()
}
