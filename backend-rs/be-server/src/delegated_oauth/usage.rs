// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

#[derive(Serialize, FromMysqlRow)]
struct Call {
    completed_at: String,
    tokens: Option<i64>,
}

// Only the user can see individual calls for their own grant.
#[brz_http_server::get("/api/oauth-model-grants/:id/usage")]
async fn grant_usage(
    #[inject(state)] app: &AppState,
    #[auth] user: SessionUser,
    id: i64,
) -> Result<Vec<Call>> {
    app.mysql
        .fetch_all(
            "SELECT DATE_FORMAT(u.completed_at,'%Y-%m-%dT%H:%i:%sZ') completed_at,NULLIF(u.tokens,-1) tokens
 FROM oauth_model_grants g JOIN oauth_model_usage u ON u.grant_id=g.id
 WHERE g.user_id=? AND g.id=? ORDER BY u.id DESC LIMIT 25",
            (user.0.id, id),
        )
        .await
        .map_err(internal)
}

// Comparable recent sample for the owner, without end-user IDs or timestamps.
#[brz_http_server::get("/api/oauth-clients/:id/usage")]
async fn client_usage(
    #[inject(state)] app: &AppState,
    #[auth] user: SessionUser,
    id: i32,
) -> Result<Value> {
    let rows: Vec<(Option<i64>,)> = app
        .mysql
        .fetch_all(
            "SELECT NULLIF(u.tokens,-1) FROM kinds k
 JOIN oauth_model_usage u ON u.client_kind_id=k.id
 WHERE k.kind='OAuthClient' AND k.namespace='system' AND k.user_id=? AND k.id=?
 ORDER BY u.id DESC LIMIT 25",
            (user.0.id, id),
        )
        .await
        .map_err(internal)?;
    let known = rows.iter().filter_map(|row| row.0);
    let tokens = known.clone().fold(0i64, i64::saturating_add);
    Ok(json!({"calls":rows.len(),"reported":known.count(),"tokens":tokens}))
}
