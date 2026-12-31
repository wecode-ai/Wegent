// SPDX-License-Identifier: Apache-2.0

//! Account picker and one-hop, non-refreshable session exchange.

use brz_http_server::{HttpResponse, Query, StatusCode};
use brz_mysql::{FromMysqlRow, MysqlService};
use serde::{Deserialize, Serialize};
use serde_json::json;
use wegent_identity::{
    auth::{DirectAccountSession, IMPERSONATION_TOKEN_USE, UserRow, authorized_target},
    wework_auth_tokens::create_token,
};

use crate::{config::AuthConfig, http_compat::FastApiError};

pub(super) const PAGE_SIZE: usize = 30;
const MAX_SESSION_SECONDS: i64 = 3600;

#[derive(Serialize, FromMysqlRow)]
pub(super) struct Target {
    pub id: i32,
    pub user_name: String,
    pub auth_source: String,
    pub owner_id: Option<i32>,
    pub is_active: bool,
}

#[derive(Deserialize)]
struct TargetQuery {
    cursor: Option<String>,
    search: Option<String>,
}

#[derive(Serialize)]
struct Targets {
    items: Vec<Target>,
    next_cursor: Option<String>,
    is_admin: bool,
    can_create_bot: bool,
}

#[brz_http_server::get("/api/users/impersonation-targets")]
async fn list_targets(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] actor: DirectAccountSession,
    query: Query<TargetQuery>,
) -> Result<Targets, FastApiError> {
    let is_admin = actor.0.role == "admin";
    let (items, next_cursor) = if is_admin {
        admin_targets(mysql, &query).await?
    } else {
        bot_targets(mysql, actor.0.id, query.cursor.as_deref()).await?
    };
    Ok(Targets {
        items,
        next_cursor,
        is_admin,
        can_create_bot: true,
    })
}

fn prefix_pattern(search: &str) -> String {
    format!(
        "{}%",
        search
            .replace('!', "!!")
            .replace('%', "!%")
            .replace('_', "!_")
    )
}

/// Seek on the unique username index. Only project a page of account summaries.
async fn admin_targets(
    mysql: &MysqlService,
    query: &TargetQuery,
) -> Result<(Vec<Target>, Option<String>), FastApiError> {
    let cursor = query.cursor.as_deref().unwrap_or_default();
    let search = query.search.as_deref().unwrap_or_default();
    if cursor.chars().count() > 50 || search.chars().count() > 50 {
        return Err(invalid_cursor());
    }
    let mut items: Vec<Target> = mysql
        .fetch_all(
            format!(
                "SELECT u.id, u.user_name, u.auth_source, u.is_active, \
          (SELECT k.user_id FROM kinds k WHERE u.auth_source = 'bot' \
           AND k.name = CAST(u.id AS CHAR CHARACTER SET ascii) AND k.kind = 'BotAccount' \
           AND k.namespace = 'default' AND k.is_active = 1 LIMIT 1) AS owner_id \
          FROM users u WHERE u.user_name > ? AND u.user_name LIKE ? ESCAPE '!' \
          ORDER BY u.user_name LIMIT {}",
                PAGE_SIZE + 1
            ),
            (cursor, prefix_pattern(search)),
        )
        .await
        .map_err(database_error)?;
    let more = items.len() > PAGE_SIZE;
    items.truncate(PAGE_SIZE);
    let next = more.then(|| items[PAGE_SIZE - 1].user_name.clone());
    Ok((items, next))
}

#[derive(FromMysqlRow)]
struct BotTarget {
    link_id: i32,
    source: String,
    owner_id: i32,
    id: i32,
    user_name: String,
    is_active: bool,
}

fn bot_cursor(cursor: Option<&str>) -> Result<(Option<i32>, Option<i32>), FastApiError> {
    let Some(value) = cursor else {
        return Ok((None, None));
    };
    let (source, id) = value.split_once(':').ok_or_else(invalid_cursor)?;
    let before = id.parse::<i32>().map_err(|_| invalid_cursor())?;
    match source {
        "owner" => Ok((Some(before), None)),
        "maintainer" => Ok((Some(0), Some(before))),
        _ => Err(invalid_cursor()),
    }
}

/// Each branch seeks on its own user index. Only two bounded pages are ever
/// merged, with owned bots first and maintained bots second.
async fn bot_targets(
    mysql: &MysqlService,
    actor: i32,
    cursor: Option<&str>,
) -> Result<(Vec<Target>, Option<String>), FastApiError> {
    let (owned, maintained) = bot_cursor(cursor)?;
    let mut rows: Vec<BotTarget> = mysql.fetch_all(
        format!("(SELECT k.id AS link_id, 'owner' AS source, k.user_id AS owner_id, \
                     u.id, u.user_name, u.is_active FROM kinds k \
                  JOIN users u ON u.id=CAST(k.name AS UNSIGNED) AND u.auth_source='bot' \
                  WHERE k.user_id=? AND k.kind='BotAccount' AND k.namespace='default' \
                    AND (? IS NULL OR k.id < ?) AND k.is_active=1 ORDER BY k.id DESC LIMIT {limit}) \
                 UNION ALL \
                 (SELECT m.id, 'maintainer', k.user_id, u.id, u.user_name, u.is_active \
                  FROM resource_members m JOIN users u ON u.id=m.resource_id AND u.auth_source='bot' \
                  JOIN kinds k ON k.name=CAST(m.resource_id AS CHAR CHARACTER SET ascii) \
                    AND k.kind='BotAccount' AND k.namespace='default' AND k.is_active=1 \
                  WHERE m.entity_type='user' AND m.entity_id=? AND m.status='approved' \
                    AND m.resource_type='BotAccount' AND m.role='Maintainer' AND (? IS NULL OR m.id < ?) \
                  ORDER BY m.id DESC LIMIT {limit}) \
                 ORDER BY source DESC, link_id DESC LIMIT {limit}", limit=PAGE_SIZE+1),
        (actor, owned, owned, actor.to_string(), maintained, maintained),
    ).await.map_err(database_error)?;
    let more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    let next = more.then(|| {
        let last = &rows[PAGE_SIZE - 1];
        format!("{}:{}", last.source, last.link_id)
    });
    let items = rows
        .into_iter()
        .map(|row| Target {
            id: row.id,
            user_name: row.user_name,
            auth_source: crate::auth::BOT_AUTH_SOURCE.into(),
            is_active: row.is_active,
            owner_id: Some(row.owner_id),
        })
        .collect();
    Ok((items, next))
}

pub(super) fn invalid_cursor() -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid account search or cursor")
}

pub(super) fn database_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(code = ?error.database_code(), "account delegation database error");
    FastApiError::internal()
}

#[derive(Deserialize)]
struct SwitchRequest {
    user_id: i32,
}

#[derive(Serialize)]
struct Session {
    access_token: String,
    token_type: &'static str,
    expires_in: i64,
}

#[brz_http_server::post("/api/auth/impersonate", api_log = false)]
async fn impersonate(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth)] auth: &AuthConfig,
    #[auth] actor: DirectAccountSession,
    body: SwitchRequest,
) -> Result<HttpResponse<Session>, FastApiError> {
    let actor_id = actor.0.id;
    let target_id = body.user_id;
    let target: UserRow = authorized_target(mysql, actor_id, target_id)
        .await
        .map_err(database_error)?
        .ok_or_else(|| {
            tracing::warn!(actor_id, target_id, "impersonation denied");
            FastApiError::forbidden("Cannot impersonate this account")
        })?;
    let now = chrono::Utc::now().timestamp();
    let exp = actor
        .1
        .exp
        .as_ref()
        .and_then(|exp| exp.as_i64())
        .filter(|exp| *exp > now)
        .ok_or_else(|| FastApiError::unauthorized("Login has expired"))?
        .min(now + MAX_SESSION_SECONDS);
    let access_token = create_token(
        &auth.jwt_key,
        &auth.algorithm,
        json!({
            "sub":target.user_name, "user_id":target_id, "exp":exp,
            "token_use":IMPERSONATION_TOKEN_USE,
            "act":{"sub":actor.0.user_name, "user_id":actor_id}
        }),
    )?;
    tracing::info!(actor_id, target_id, exp, "impersonation session issued");
    HttpResponse::new(Session {
        access_token,
        token_type: "bearer",
        expires_in: exp - now,
    })
    .header("Cache-Control", "no-store")
    .map_err(|_| FastApiError::internal())
}
