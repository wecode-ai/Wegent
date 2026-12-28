// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/connector-apps` handler (source
//! `app/api/endpoints/connector_apps.py::list_connector_apps`).
use brz_mysql::{Mysql, RequestMysql};

use crate::apps_installed::{db, service as apps};
use crate::auth::{ReadOnlyRuntimeAccount, UserRow};
use crate::http_compat::FastApiError;

use super::models::ConnectorAppResponse;
use super::service;

/// GET /api/connector-apps: the user-facing connector catalog. The source dependency is
/// `get_runtime_account`, so an active personal device key authenticates the
/// same way a user session does, and the key's owner is read without the
/// `last_used_at` bookkeeping write.
#[brz_http_server::get("/api/connector-apps")]
async fn list_connector_apps(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] user: ReadOnlyRuntimeAccount,
    #[header("x-connector-app")] scope: Option<&str>,
) -> Result<Vec<ConnectorAppResponse>, FastApiError> {
    catalog(&mysql, &user, scope).await
}

/// Handler body for `GET /api/connector-apps`.
///
/// Keep the enabled apps visible to the caller, load their grants together,
/// then project responses in catalog order. Database failures are
/// not converted into `HTTPException`s, so they render
/// `python_exception_handler`'s 500 body.
async fn catalog<M: Mysql>(
    mysql: &M,
    user: &UserRow,
    scope: Option<&str>,
) -> Result<Vec<ConnectorAppResponse>, FastApiError> {
    let rows = match scope {
        Some(refs) if refs.contains(',') => db::referenced_apps(mysql, refs).await,
        _ => db::scoped_catalog(mysql, scope, i64::from(user.id), db::SUMMARY_COLUMNS).await,
    }
    .map_err(|error| {
        tracing::error!(%error, "connector app catalog read failed");
        FastApiError::unhandled()
    })?;
    let apps: Vec<_> = rows
        .iter()
        .map(apps::row_to_app)
        .filter(|app| apps::is_visible_for_role(app, &user.role))
        .collect();
    service::user_responses(mysql, &apps, i64::from(user.id))
        .await
        .map_err(|error| {
            tracing::error!(%error, "connector connection catalog read failed");
            FastApiError::unhandled()
        })
}

#[cfg(test)]
mod tests {
    use brz_json::OpaqueJson;
    use serde_json::json;

    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as SqlValue};

    fn user(role: &str) -> UserRow {
        UserRow {
            id: 5626,
            user_name: "shichen1".to_string(),
            users_password_hash: String::new(),
            email: None,
            git_info: brz_mysql::Json(OpaqueJson::from_serializable(Option::<u8>::None)),
            is_active: 1,
            role: role.to_string(),
            auth_source: "oidc".to_string(),
            preferences: String::new(),
            created_at: chrono::NaiveDateTime::default(),
            updated_at: chrono::NaiveDateTime::default(),
        }
    }

    fn app_row(id: i64, slug: &str, spec: serde_json::Value) -> Row {
        vec![
            ("kinds_id", SqlValue::I64(id)),
            ("kinds_user_id", SqlValue::I64(0)),
            ("kinds_kind", SqlValue::Text("ConnectorApp".to_string())),
            ("kinds_name", SqlValue::Text(slug.to_string())),
            ("kinds_namespace", SqlValue::Text("system".to_string())),
            (
                "kinds_json",
                SqlValue::Text(json!({"spec": spec}).to_string()),
            ),
            ("kinds_is_active", SqlValue::I8(1)),
            ("kinds_created_at", SqlValue::DateTime),
            ("kinds_updated_at", SqlValue::DateTime),
        ]
    }

    fn connection_row(slug: &str, spec: serde_json::Value) -> Row {
        vec![
            ("kinds_id", SqlValue::I64(900)),
            ("kinds_user_id", SqlValue::I64(5626)),
            (
                "kinds_kind",
                SqlValue::Text("ConnectorConnection".to_string()),
            ),
            ("kinds_name", SqlValue::Text(slug.to_string())),
            ("kinds_namespace", SqlValue::Text("system".to_string())),
            (
                "kinds_json",
                SqlValue::Text(json!({"spec": spec}).to_string()),
            ),
            ("kinds_is_active", SqlValue::I8(1)),
            ("kinds_created_at", SqlValue::DateTime),
            ("kinds_updated_at", SqlValue::DateTime),
        ]
    }

    /// The listing is registered exactly once in the public route group.
    #[test]
    fn listing_is_registered_in_the_public_group() {
        let paths: Vec<_> = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .map(|route| route.path)
        .filter(|path| *path == "/api/connector-apps")
        .collect();
        assert_eq!(paths, ["/api/connector-apps"]);
    }

    /// The projection keeps catalog order, filters hidden and disabled apps,
    /// strips each stored keyword and drops non-string or blank entries, and
    /// renders each app's own connection view with the pydantic field order.
    #[tokio::test]
    async fn projects_visible_apps_with_keywords_and_connection_view() {
        let fixture = MysqlRows::start_results(|sql| {
            if sql.contains("'ConnectorApp'") {
                let rows = vec![
                    app_row(
                        7,
                        "alpha",
                        json!({
                            "name": "Alpha",
                            "description": "describes alpha",
                            "enabled": true,
                            "visibility": "all",
                            "authType": "oauth2",
                            "toolLoadingMode": "lazy",
                            "keywords": ["  one  ", 42, "", "   ", "two"],
                        }),
                    ),
                    app_row(
                        8,
                        "beta",
                        json!({
                            "name": "Beta",
                            "iconUrl": "https://example.invalid/icon.png",
                            "authType": "none",
                            "toolLoadingMode": "static",
                            "keywords": ["solo"],
                        }),
                    ),
                    app_row(
                        9,
                        "hidden",
                        json!({
                            "name": "Hidden",
                            "visibility": "roles",
                            "allowedRoles": ["admin"],
                        }),
                    ),
                    app_row(
                        10,
                        "disabled",
                        json!({"name": "Disabled", "enabled": false}),
                    ),
                ];
                (rows[0].clone(), rows)
            } else {
                assert!(
                    sql.contains("'ConnectorConnection'") && sql.contains("kinds.user_id = 5626")
                );
                assert!(sql.contains("kinds.name IN ('alpha')"));
                let row = connection_row(
                    "alpha",
                    json!({
                        "status": "connected",
                        "expiresAt": "2025-08-09T03:04:05.123456",
                        "externalAccountName": "octocat",
                        "grantedScopes": ["repo"],
                        "refreshTokenEncrypted": "stored-refresh-token",
                        "toolSummaries": [],
                    }),
                );
                (row.clone(), vec![row])
            }
        })
        .await;

        let responses = catalog(&fixture.mysql, &user("user"), None).await.unwrap();
        assert_eq!(
            serde_json::to_string(&responses).unwrap(),
            concat!(
                r#"[{"id":7,"slug":"alpha","name":"Alpha","description":"describes alpha","#,
                r#""icon_url":null,"auth_type":"oauth2","tool_loading_mode":"lazy","#,
                r#""keywords":["one","two"],"connection":{"status":"expired","#,
                r#""external_account_name":"octocat","granted_scopes":["repo"],"#,
                r#""expires_at":"2025-08-09T03:04:05.123456","last_error":null,"last_discovered_at":null,"#,
                r#""tool_count":0},"can_refresh":false},"#,
                r#"{"id":8,"slug":"beta","name":"Beta","description":"","#,
                r#""icon_url":"https://example.invalid/icon.png","auth_type":"none","#,
                r#""tool_loading_mode":"static","keywords":["solo"],"connection":{"#,
                r#""status":"connected","external_account_name":null,"#,
                r#""granted_scopes":[],"expires_at":null,"last_error":null,"#,
                r#""last_discovered_at":null,"tool_count":0},"can_refresh":false}]"#,
            )
        );
    }

    #[tokio::test]
    async fn reads_required_connections_in_one_query_in_catalog_order() {
        let fixture = MysqlRows::start_results(|sql| {
            if sql.contains("ConnectorOAuthRegistration") {
                assert!(sql.contains("kinds.id IN (42)") && !sql.contains("JOIN"));
                let row = vec![("kinds_id", SqlValue::I64(42)), ("anon_1", SqlValue::Bytes(b"8".to_vec())), ("anon_2", SqlValue::Bytes(br#""""#.to_vec()))];
                (row.clone(), vec![row])
            } else if sql.contains("'ConnectorApp'") {
                let alpha = app_row(7, "alpha", json!({"authType": "oauth2"}));
                let beta = app_row(8, "beta", json!({"authType": "oauth2"}));
                (alpha.clone(), vec![alpha, beta])
            } else {
                assert!(
                    sql.contains(
                        "kinds.user_id = 5626 AND kinds.name IN ('alpha', 'beta') AND kinds.is_active = 1"
                    ),
                    "{sql}"
                );
                let alpha = connection_row("alpha", json!({"status":"connected","oauthRegistrationId":42,"refreshTokenEncrypted":"token"}));
                let beta = connection_row("beta", json!({"status": "connected", "oauthRegistrationId": 42,"refreshTokenEncrypted":"token"}));
                (beta.clone(), vec![alpha, beta])
            }
        })
        .await;

        let responses = catalog(&fixture.mysql, &user("user"), None).await.unwrap();
        assert_eq!(responses.len(), 2);
        assert_eq!(responses[0].slug, "alpha");
        assert_eq!(responses[0].connection.status, "expired");
        assert!(!responses[0].can_refresh);
        assert!(responses[1].can_refresh);
        assert_eq!(responses[1].slug, "beta");
        assert_eq!(responses[1].connection.status, "connected");
    }
}
