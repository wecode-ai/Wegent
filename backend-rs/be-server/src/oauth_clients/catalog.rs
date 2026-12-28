// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(Serialize, FromMysqlRow)]
struct Summary {
    id: i32,
    name: String,
    client_type: String,
    is_active: bool,
}

#[derive(Serialize)]
struct Page {
    items: Vec<Summary>,
    next: Option<i32>,
}

#[brz_http_server::get("/api/oauth-clients/catalog")]
async fn catalog(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    before: Option<i32>,
) -> Result<Page, FastApiError> {
    let mut items: Vec<Summary> = state
        .mysql
        .fetch_all(
            "SELECT id,name,CAST(json->>'$.spec.clientType' AS CHAR) client_type,
  (is_active=1 AND COALESCE(json->'$.spec.enabled'=true,1)) is_active
  FROM kinds FORCE INDEX(idx_kinds_owner_page) WHERE user_id=? AND kind='OAuthClient'
  AND namespace='system' AND id<? ORDER BY id DESC LIMIT 26",
            (user.0.id, before.unwrap_or(i32::MAX)),
        )
        .await
        .map_err(internal)?;
    let next = (items.len() > 25).then(|| items[24].id);
    items.truncate(25);
    Ok(Page { items, next })
}

#[brz_http_server::get("/api/oauth-clients/:id")]
async fn details(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    id: i32,
) -> Result<OAuthClientResponse, FastApiError> {
    let row: ClientKindRow = state
        .mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds
 WHERE id=? AND user_id=? AND kind='OAuthClient' AND namespace='system'"
            ),
            (id, user.0.id),
        )
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            FastApiError::detail(
                brz_http_server::StatusCode::NOT_FOUND,
                "OAuth client not found",
            )
        })?;
    let spec = parse_spec(&row)?;
    build_response(row, spec, Some(user.0.user_name))
}
