// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/teams/{team_id}/share` — issue a Team share link
//! (`app.api.endpoints.adapter.teams.share_team` ->
//! `SharedTeamService.share_team`, `app/services/shared_team.py`).
//!
//! Flow, in the source's dependency order:
//! 1. Read the caller's active Team with the `db.query(Kind)` projection;
//!    a miss is `404 "Team not found"`.
//! 2. Re-serialize the Team CRD after setting `metadata.labels.share_status`
//!    to `"1"` and persist it with the local `team.share.updated` clock, then
//!    commit.
//! 3. `db.refresh(team)` re-reads the same kind by id (the statement is issued
//!    for its side effect only).
//! 4. `create_share_link` issues a 43-character opaque token, stores its
//!    SHA-256 hash with a 100-year UTC expiry, commits, and re-reads the link
//!    by id; the response renders the stored token.
//! 5. `generate_share_url` joins the configured base URL and query parameter.

use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlTransaction};
use chrono::{Duration, NaiveDateTime};
use serde::Serialize;
use serde_json::Value;
use wegent_backend_persistence::sql_support::quote_sql_literal as quote;
use wegent_python_compat::py_json::python_dumps;

use crate::TeamsState;
use crate::http_compat::FastApiError;
use crate::teams::team_detail::update::Document;
use crate::teams::teams_repository::KIND_COLUMNS;

/// `settings.TEAM_SHARE_BASE_URL` default (`app/core/config.py`).
const DEFAULT_TEAM_SHARE_BASE_URL: &str = "http://localhost:3000/chat";
/// `settings.TEAM_SHARE_QUERY_PARAM` default (`app/core/config.py`).
const DEFAULT_TEAM_SHARE_QUERY_PARAM: &str = "teamShare";
/// The opaque token is 32 random bytes encoded without padding (43 chars).
const SHARE_TOKEN_BYTES: usize = 32;
const SHARE_TOKEN_LENGTH: usize = 43;
/// `ShareLink.OPAQUE_TOKEN_VERSION`: opaque tokens are version 2.
const SHARE_LINK_TOKEN_VERSION: i64 = 2;
const SHARE_LINK_DEFAULT_ROLE: &str = "Maintainer";
/// `TEAM_NOT_FOUND` (`SharedTeamService.share_team`).
const TEAM_NOT_FOUND: &str = "Team not found";

/// `share_links` projection rendered by `db.query(ShareLink)`.
const LINK_COLUMNS: &str = "share_links.id AS share_links_id, \
    share_links.resource_type AS share_links_resource_type, share_links.resource_id AS share_links_resource_id, \
    share_links.share_token AS share_links_share_token, share_links.token_hash AS share_links_token_hash, \
    share_links.token_version AS share_links_token_version, share_links.require_approval AS share_links_require_approval, \
    share_links.default_role AS share_links_default_role, share_links.expires_at AS share_links_expires_at, \
    share_links.created_by_user_id AS share_links_created_by_user_id, share_links.is_active AS share_links_is_active, \
    share_links.created_at AS share_links_created_at, share_links.updated_at AS share_links_updated_at";

/// `TeamShareResponse` (`app/schemas/shared_team.py`); FastAPI serializes the
/// declaration order verbatim.
#[derive(Debug, Serialize)]
struct TeamShareResponse {
    share_url: String,
    share_token: String,
}

/// One active `kinds` row with the `db.query(Kind)` projection.
#[derive(Debug, FromMysqlRow)]
struct TeamKindRow {
    #[allow(dead_code)]
    kinds_id: i64,
    #[allow(dead_code)]
    kinds_user_id: i64,
    #[allow(dead_code)]
    kinds_kind: String,
    #[allow(dead_code)]
    kinds_name: String,
    #[allow(dead_code)]
    kinds_namespace: String,
    kinds_json: Json<Value>,
    #[allow(dead_code)]
    kinds_is_active: i8,
    #[allow(dead_code)]
    kinds_created_at: NaiveDateTime,
    #[allow(dead_code)]
    kinds_updated_at: NaiveDateTime,
}

/// The reloaded `share_links` row; only the stored token is rendered.
#[derive(Debug, FromMysqlRow)]
struct IssuedLinkRow {
    share_links_share_token: String,
}

/// POST /api/teams/:team_id/share: `share_team` for the session user.
#[brz_http_server::post("/api/teams/:team_id/share", group = teams)]
async fn share_team(
    #[inject(state)] state: &TeamsState,
    team_id: i64,
    #[auth] current_user: crate::teams::auth::TeamsUser,
) -> Result<TeamShareResponse, FastApiError> {
    issue(state, team_id, i64::from(current_user.users_id)).await
}

/// The endpoint flow after authentication.
async fn issue(
    state: &TeamsState,
    team_id: i64,
    user_id: i64,
) -> Result<TeamShareResponse, FastApiError> {
    let team = active_team(&state.mysql, team_id, user_id)
        .await
        .map_err(unhandled)?
        .ok_or_else(|| FastApiError::not_found(TEAM_NOT_FOUND))?;
    mark_shared(state, team_id, &team.kinds_json.0).await?;
    // `db.refresh(team)`: issued for its dependency, its values are unused.
    let _: Option<brz_mysql::MysqlRow> = state
        .mysql
        .fetch_optional(refresh_team_query(team_id), ())
        .await
        .map_err(unhandled)?;
    let share_token = create_share_link(state, team_id, user_id).await?;
    Ok(TeamShareResponse {
        share_url: generate_share_url(&share_token),
        share_token,
    })
}

/// `db.query(Kind).filter(Kind.id, Kind.user_id, Kind.kind == "Team",
/// Kind.is_active == True).first()`.
async fn active_team<M>(
    mysql: &M,
    team_id: i64,
    user_id: i64,
) -> brz_mysql::MysqlResult<Option<TeamKindRow>>
where
    M: Mysql,
{
    mysql.fetch_optional(team_query(team_id, user_id), ()).await
}

/// Mark the team as shared and refresh its modification time.
async fn mark_shared(
    state: &TeamsState,
    team_id: i64,
    team_json: &Value,
) -> Result<(), FastApiError> {
    let mut document: Document = serde_json::from_value(team_json.clone()).map_err(unhandled)?;
    document.mark_shared();
    let json = python_dumps(&serde_json::to_value(&document).map_err(unhandled)?);
    let updated = chrono::Local::now();
    let stamp = updated.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    let sql = update_statement(team_id, &json, &stamp);
    state
        .mysql
        .with_transaction(async |tx| tx.execute(sql, ()).await)
        .await
        .map_err(unhandled)?;
    Ok(())
}

/// `SharedTeamService.create_share_link`: persist the opaque token and return
/// the token re-read from the committed row.
async fn create_share_link(
    state: &TeamsState,
    team_id: i64,
    user_id: i64,
) -> Result<String, FastApiError> {
    let candidate = generate_share_token()?;
    let share_token = candidate;
    let token_hash = wegent_identity::share_token::token_hash(&share_token);
    let issued = chrono::Utc::now();
    let expires_at = (issued.naive_utc() + Duration::days(365 * 100))
        .format("%Y-%m-%d %H:%M:%S%.6f")
        .to_string();
    let id = state
        .mysql
        .with_transaction(async |tx| {
            Ok(tx
                .execute(
                    insert_link_statement(team_id, &share_token, &token_hash, &expires_at, user_id),
                    (),
                )
                .await?
                .last_insert_id)
        })
        .await
        .map_err(unhandled)?;
    let saved: Option<IssuedLinkRow> = state
        .mysql
        .fetch_optional(link_by_id_query(id), ())
        .await
        .map_err(unhandled)?;
    let saved = saved.ok_or_else(FastApiError::unhandled)?;
    Ok(saved.share_links_share_token)
}

/// `generate_share_token`: `secrets.token_urlsafe(32)`.
fn generate_share_token() -> Result<String, FastApiError> {
    let token = wegent_identity::random_token_urlsafe(SHARE_TOKEN_BYTES);
    let url_safe = token
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
    if token.len() == SHARE_TOKEN_LENGTH && url_safe {
        Ok(token)
    } else {
        Err(FastApiError::unhandled())
    }
}

/// `generate_share_url`: `f"{base}?{param}={share_token}"`.
fn generate_share_url(share_token: &str) -> String {
    build_share_url(
        &team_share_base_url(),
        &team_share_query_param(),
        share_token,
    )
}

fn build_share_url(base_url: &str, query_param: &str, share_token: &str) -> String {
    format!("{base_url}?{query_param}={share_token}")
}

fn team_share_base_url() -> String {
    wegent_backend_config::env_or_dotenv("TEAM_SHARE_BASE_URL")
        .unwrap_or_else(|| DEFAULT_TEAM_SHARE_BASE_URL.to_string())
}

fn team_share_query_param() -> String {
    wegent_backend_config::env_or_dotenv("TEAM_SHARE_QUERY_PARAM")
        .unwrap_or_else(|| DEFAULT_TEAM_SHARE_QUERY_PARAM.to_string())
}

/// `db.query(Kind)` for the caller's active Team.
fn team_query(team_id: i64, user_id: i64) -> String {
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \n\
         WHERE kinds.id = {team_id} AND kinds.user_id = {user_id} \
         AND kinds.kind = 'Team' AND kinds.is_active = true \n LIMIT 1"
    )
}

/// `UPDATE kinds SET json=..., updated_at=... WHERE kinds.id = ...` rendered
/// with inline literals, matching the source's flush statement.
fn update_statement(team_id: i64, json: &str, updated_at: &str) -> String {
    format!(
        "UPDATE kinds SET json={}, updated_at={} WHERE kinds.id = {team_id}",
        quote(json),
        quote(updated_at)
    )
}

/// `db.refresh(team)`: the alias-free kind projection by id.
fn refresh_team_query(team_id: i64) -> String {
    format!(
        "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, kinds.json, \
         kinds.is_active, kinds.created_at, kinds.updated_at \nFROM kinds \n\
         WHERE kinds.id = {team_id}"
    )
}

/// The `INSERT INTO share_links` flush rendered with inline literals.
fn insert_link_statement(
    team_id: i64,
    share_token: &str,
    token_hash: &str,
    expires_at: &str,
    user_id: i64,
) -> String {
    format!(
        "INSERT INTO share_links (resource_type, resource_id, share_token, token_hash, \
         token_version, require_approval, default_role, expires_at, created_by_user_id, \
         is_active, created_at, updated_at) VALUES ('Team', {team_id}, {}, {}, \
         {SHARE_LINK_TOKEN_VERSION}, 0, '{SHARE_LINK_DEFAULT_ROLE}', {}, {user_id}, 1, now(), now())",
        quote(share_token),
        quote(token_hash),
        quote(expires_at)
    )
}

/// The post-commit reload of the inserted link (`share_link.share_token`).
fn link_by_id_query(id: u64) -> String {
    format!("SELECT {LINK_COLUMNS} \nFROM share_links \nWHERE share_links.id = {id}")
}

/// Any unhandled failure renders the application's `500` body.
fn unhandled(error: impl std::fmt::Display) -> FastApiError {
    tracing::error!(%error, "[team_share] failure");
    FastApiError::unhandled()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::KindQueryCapture;
    use serde_json::json;

    /// The recorded Team document (`seq 180577`).
    fn example_team() -> Value {
        json!({
            "kind": "Team",
            "spec": {
                "icon": null,
                "members": [{
                    "role": "leader",
                    "botRef": {"name": "example-agent-bot", "namespace": "default"},
                    "prompt": "",
                    "contextPassing": "none",
                    "requireConfirmation": false
                }],
                "modeSpec": null,
                "bind_mode": ["chat"],
                "capability": null,
                "description": null,
                "displayConfig": {"show_final_answer_only": false},
                "quick_phrases": [],
                "inputPlaceholder": null,
                "requiresWorkspace": true,
                "collaborationModel": "solo"
            },
            "status": {"state": "Available", "message": null},
            "metadata": {
                "name": "example-agent",
                "labels": null,
                "namespace": "default",
                "displayName": "示例助手"
            },
            "apiVersion": "agent.wecode.io/v1"
        })
    }

    #[test]
    fn registers_exactly_one_post_route() {
        assert_eq!(
            crate::registered_routes()
                .iter()
                .filter(|(path, methods)| *path == "/api/teams/:team_id/share"
                    && methods & (1 << 5) != 0)
                .count(),
            1
        );
    }

    #[test]
    fn token_is_url_safe_and_43_characters() {
        let token = generate_share_token().unwrap();
        assert_eq!(token.len(), 43);
        assert!(
            token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        );
    }

    #[test]
    fn token_hash_is_sha256_of_the_raw_token() {
        assert_eq!(
            wegent_identity::share_token::token_hash("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn share_url_joins_the_default_base_and_query_parameter() {
        assert_eq!(
            build_share_url(
                DEFAULT_TEAM_SHARE_BASE_URL,
                DEFAULT_TEAM_SHARE_QUERY_PARAM,
                "token"
            ),
            "http://localhost:3000/chat?teamShare=token"
        );
    }

    #[test]
    fn mark_shared_serializes_the_example_team_in_python_order() {
        let mut document: Document = serde_json::from_value(example_team()).unwrap();
        document.mark_shared();
        let dumped = python_dumps(&serde_json::to_value(&document).unwrap());
        assert!(dumped.starts_with(
            r#"{"apiVersion": "agent.wecode.io/v1", "kind": "Team", "metadata": {"name": "example-agent", "namespace": "default", "displayName": ""#
        ));
        assert!(dumped.contains(r#""labels": {"share_status": "1"}}, "spec": {"#));
        assert!(dumped.contains("\\u793a\\u4f8b"));
        assert!(dumped.contains(r#""modeSpec": null, "description": null, "icon": null"#));
        assert!(dumped.contains(r#""capability": null, "inputPlaceholder": null}, "status": {"state": "Available", "message": null}}"#));
        let keys: Vec<_> = serde_json::from_str::<Value>(&dumped)
            .unwrap()
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        assert_eq!(keys, ["apiVersion", "kind", "metadata", "spec", "status"]);
    }

    #[test]
    fn update_statement_inlines_the_python_json_and_local_timestamp() {
        let mut document: Document = serde_json::from_value(example_team()).unwrap();
        document.mark_shared();
        let json = python_dumps(&serde_json::to_value(&document).unwrap());
        let sql = update_statement(73, &json, "2026-12-18 21:03:37.755709");
        assert!(sql.starts_with(
            r#"UPDATE kinds SET json='{"apiVersion": "agent.wecode.io/v1", "kind": "Team", "metadata": {"name": "example-agent", "namespace": "default", "displayName": "\\u793a"#
        ));
        assert!(sql.contains(r#""labels": {"share_status": "1"}"#));
        assert!(sql.ends_with("', updated_at='2026-12-18 21:03:37.755709' WHERE kinds.id = 73"));
    }

    #[test]
    fn insert_statement_matches_the_recorded_shape() {
        assert_eq!(
            insert_link_statement(
                73,
                "example-link",
                "58ebd4a76032aa513d3f8a0a735d63c84649295b3558e006020f77547aadba5d",
                "2126-11-24 13:03:37.772074",
                17
            ),
            "INSERT INTO share_links (resource_type, resource_id, share_token, token_hash, token_version, require_approval, default_role, expires_at, created_by_user_id, is_active, created_at, updated_at) VALUES ('Team', 73, 'example-link', '58ebd4a76032aa513d3f8a0a735d63c84649295b3558e006020f77547aadba5d', 2, 0, 'Maintainer', '2126-11-24 13:03:37.772074', 17, 1, now(), now())"
        );
    }

    #[tokio::test]
    async fn active_team_reads_the_recorded_projection_with_inline_ids() {
        let capture = KindQueryCapture::default();
        assert!(active_team(&capture, 73, 17).await.unwrap().is_none());
        let queries = capture.queries();
        assert_eq!(queries.len(), 1);
        let sql = &queries[0].sql;
        assert!(sql.starts_with("SELECT kinds.id AS kinds_id"));
        assert!(sql.contains(
            "WHERE kinds.id = 73 AND kinds.user_id = 17 AND kinds.kind = 'Team' AND kinds.is_active = true LIMIT 1"
        ));
        assert_eq!(queries[0].args, 0);
    }

    #[test]
    fn refresh_and_link_reads_match_the_recorded_shapes() {
        assert_eq!(
            refresh_team_query(73),
            "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at \nFROM kinds \nWHERE kinds.id = 73"
        );
        assert!(link_by_id_query(6972).starts_with("SELECT share_links.id AS share_links_id"));
        assert!(
            link_by_id_query(6972).ends_with(" \nFROM share_links \nWHERE share_links.id = 6972")
        );
    }

    #[test]
    fn response_renders_url_before_token() {
        let response = TeamShareResponse {
            share_url: "http://localhost:3000/chat?teamShare=t".into(),
            share_token: "t".into(),
        };
        assert_eq!(
            serde_json::to_string(&response).unwrap(),
            r#"{"share_url":"http://localhost:3000/chat?teamShare=t","share_token":"t"}"#
        );
    }
}
