// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/apps/installed` handler (source
//! `app/api/endpoints/connector_app_projection.py::installed_apps`).
use std::sync::Arc;

use crate::auth::SessionClaims;
use brz_http_server::StatusCode;
use jsonwebtoken::Algorithm;

use super::db::{self, UserRow};
use super::service::{self, ConnectorApp};
use crate::ConnectorState;
use crate::auth::{AppAuthenticator, RuntimeAccount};

/// Source `get_current_user` failure response.
const INVALID_CREDENTIALS: &str = "Could not validate credentials";
const APPS_MISSING: &str = "Wegent-Apps-Not-Authenticated";
const APPS_INACTIVE: &str = "Wegent-Apps-User-Inactive";

pub(crate) struct InstalledAppsUser(UserRow);
pub(crate) struct InstalledAppsCredentials(pub(crate) String);

impl InstalledAppsUser {
    pub(crate) fn into_row(self) -> UserRow {
        self.0
    }
}

impl brz_http_server::Authenticator<InstalledAppsUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<InstalledAppsUser, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        resolve_installed_apps_user(self.state(), authorization)
            .await
            .map(InstalledAppsUser)
            .map_err(authentication_failure)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a InstalledAppsUser,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0.users_user_name)
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;

        let error = match failure {
            brz_http_server::AuthFailure::MissingCredentials {
                challenge: APPS_MISSING,
            } => crate::http_compat::FastApiError::unauthorized("Not authenticated"),
            brz_http_server::AuthFailure::InvalidCredentials {
                challenge: APPS_INACTIVE,
            } => crate::http_compat::FastApiError::unauthorized("User not activated"),
            brz_http_server::AuthFailure::Internal | brz_http_server::AuthFailure::Unavailable => {
                unauthorized_error((StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"))
            }
            _ => unauthorized_error((StatusCode::UNAUTHORIZED, INVALID_CREDENTIALS)),
        };
        error.into_http_error(arena)
    }
}

impl brz_http_server::Authenticator<InstalledAppsCredentials> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<InstalledAppsCredentials, brz_http_server::AuthFailure> {
        let authorization = request
            .header("authorization")
            .and_then(|value| std::str::from_utf8(value).ok());
        installed_apps_username(self.state(), authorization)
            .map(InstalledAppsCredentials)
            .map_err(authentication_failure)
    }

    fn api_log_id<'a>(
        &'a self,
        principal: &'a InstalledAppsCredentials,
    ) -> Option<&'a dyn std::fmt::Display> {
        Some(&principal.0)
    }

    fn reject(
        &self,
        request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        <Self as brz_http_server::Authenticator<InstalledAppsUser>>::reject(
            self, request, failure, arena,
        )
    }
}

fn authentication_failure(
    (status, detail): (StatusCode, &'static str),
) -> brz_http_server::AuthFailure {
    if status == StatusCode::INTERNAL_SERVER_ERROR {
        brz_http_server::AuthFailure::Internal
    } else if detail == "Not authenticated" {
        brz_http_server::AuthFailure::missing_credentials(APPS_MISSING)
    } else if detail == "User not activated" {
        brz_http_server::AuthFailure::invalid_credentials(APPS_INACTIVE)
    } else {
        brz_http_server::AuthFailure::invalid_credentials("Bearer")
    }
}

/// GET /api/apps/installed: the apps-installed free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/apps/installed")]
async fn installed_apps(
    #[inject(state)] state: &Arc<ConnectorState>,
    #[auth] user: RuntimeAccount,
    #[header("x-connector-app")] scope: Option<&str>,
    #[header("x-connector-loading")] loading: Option<&str>,
    #[header("x-request-id")] request_id: Option<crate::LogRequestId<'_>>,
) -> Result<super::models::InstalledResponse, crate::http_compat::FastApiError> {
    crate::with_request_id(
        request_id,
        crate::apps_installed::coordination::scope(state, apps(state, &*user, scope, loading)),
    )
    .await
}

/// Handler body for `GET /api/apps/installed`.
async fn apps<U>(
    state: &Arc<ConnectorState>,
    user: &U,
    scope: Option<&str>,
    loading: Option<&str>,
) -> Result<super::models::InstalledResponse, crate::http_compat::FastApiError>
where
    U: service::AppUser + Sync + ?Sized,
{
    let columns = if loading == Some("compact") {
        db::COMPACT_COLUMNS
    } else {
        db::KIND_COLUMNS
    };
    let rows = db::scoped_catalog(&state.mysql, scope, user.user_id(), columns)
        .await
        .map_err(|error| {
            tracing::error!(%error, "connector app catalog read failed");
            internal_error()
        })?;
    let apps: Vec<ConnectorApp> = rows.iter().map(service::row_to_app).collect();
    let inventory = match loading {
        Some("compact") => service::Inventory::Compact,
        Some("cached") => service::Inventory::Cached,
        _ => service::Inventory::Live,
    };
    service::installed_apps(&state.mysql, &apps, user, inventory)
        .await
        .map_err(|error| {
            tracing::error!(%error, "installed apps projection failed");
            internal_error()
        })
}

/// Maps the authenticate tuple error to the FastAPI-shaped 401/500 body.
pub(crate) fn unauthorized_error(
    (status, body): (StatusCode, &'static str),
) -> crate::http_compat::FastApiError {
    if status == StatusCode::UNAUTHORIZED {
        crate::http_compat::FastApiError::unauthorized(body)
    } else {
        crate::http_compat::FastApiError::unhandled()
    }
}

/// JWT session authentication mirroring `get_current_user`.
async fn resolve_installed_apps_user(
    state: &wegent_identity::AuthServices,
    authorization: Option<&str>,
) -> Result<UserRow, (StatusCode, &'static str)> {
    let username = installed_apps_username(state, authorization)?;
    require_active_user(
        db::find_user_by_name(&state.mysql, &username).await,
        &username,
    )
}

fn installed_apps_username(
    state: &wegent_identity::AuthServices,
    authorization: Option<&str>,
) -> Result<String, (StatusCode, &'static str)> {
    let Some(token) = bearer_token(authorization) else {
        return Err((StatusCode::UNAUTHORIZED, "Not authenticated"));
    };
    verify_token(token, &state.jwt_secret_keys, &state.jwt_algorithm)
        .ok_or((StatusCode::UNAUTHORIZED, INVALID_CREDENTIALS))
}

pub(crate) fn require_active_user(
    user: brz_mysql::MysqlResult<Option<UserRow>>,
    username: &str,
) -> Result<UserRow, (StatusCode, &'static str)> {
    match user {
        Ok(Some(user)) if user.users_is_active => Ok(user),
        Ok(Some(_)) => Err((StatusCode::UNAUTHORIZED, "User not activated")),
        Ok(None) => Err((StatusCode::UNAUTHORIZED, INVALID_CREDENTIALS)),
        Err(error) => {
            tracing::error!(%error, %username, "authentication user lookup failed");
            Err((StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"))
        }
    }
}

/// Extract the bearer credential like `extract_authorization_token`.
fn bearer_token(authorization: Option<&str>) -> Option<&str> {
    crate::auth::bearer_credential(authorization)
}

/// Verify a bearer token against the active key, then legacy decode keys,
/// mirroring `decode_jose_jwt` and `verify_token`.
fn verify_token(token: &str, keys: &[Arc<str>], algorithm: &str) -> Option<String> {
    let algorithm = match algorithm {
        "HS256" => Algorithm::HS256,
        "HS384" => Algorithm::HS384,
        "HS512" => Algorithm::HS512,
        _ => return None,
    };
    crate::jwt_compat::decode_jose::<SessionClaims>(
        token,
        keys.iter().map(|key| key.as_bytes()),
        algorithm,
    )?
    .username()
}

fn internal_error() -> crate::http_compat::FastApiError {
    crate::http_compat::FastApiError::detail(
        StatusCode::INTERNAL_SERVER_ERROR,
        "{\"detail\":\"Internal server error\"}",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use hmac::{Hmac, Mac};
    use sha2::Sha256;

    fn make_token(key: &str, claims: &str) -> String {
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(claims.as_bytes());
        let mut mac =
            <Hmac<Sha256> as sha2::digest::KeyInit>::new_from_slice(key.as_bytes()).unwrap();
        mac.update(format!("{header}.{payload}").as_bytes());
        let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        format!("{header}.{payload}.{signature}")
    }

    #[test]
    fn bearer_extraction_matches_source() {
        assert_eq!(
            bearer_token(Some("Bearer abc")).map(str::to_string),
            Some("abc".to_string())
        );
        assert_eq!(
            bearer_token(Some("bearer abc")).map(str::to_string),
            Some("abc".to_string())
        );
        assert_eq!(bearer_token(Some("abc")), None);
        assert_eq!(bearer_token(Some("Bearer ")), Some(""));
        assert_eq!(bearer_token(None), None);
    }

    fn test_keys() -> Vec<Arc<str>> {
        vec![Arc::from("secret"), Arc::from("legacy")]
    }

    #[test]
    fn verifies_session_token_and_rejects_other_uses() {
        let keys = test_keys();
        let ok = make_token("secret", r#"{"sub":"matao"}"#);
        assert_eq!(verify_token(&ok, &keys, "HS256").as_deref(), Some("matao"));

        let legacy = make_token("legacy", r#"{"sub":"matao"}"#);
        assert_eq!(
            verify_token(&legacy, &keys, "HS256").as_deref(),
            Some("matao")
        );

        let bad_signature = make_token("other", r#"{"sub":"matao"}"#);
        assert_eq!(verify_token(&bad_signature, &keys, "HS256"), None);

        let wework = make_token("secret", r#"{"sub":"matao","token_use":"wework_access"}"#);
        assert_eq!(
            verify_token(&wework, &keys, "HS256").as_deref(),
            Some("matao")
        );

        let refresh = make_token("secret", r#"{"sub":"matao","token_use":"wework_refresh"}"#);
        assert_eq!(verify_token(&refresh, &keys, "HS256"), None);

        let scoped = make_token("secret", r#"{"sub":"matao","scope":"read"}"#);
        assert_eq!(verify_token(&scoped, &keys, "HS256"), None);
    }

    #[test]
    fn rejects_unsupported_algorithm() {
        let keys = test_keys();
        let token = make_token("secret", r#"{"sub":"matao"}"#);
        assert_eq!(verify_token(&token, &keys, "RS256"), None);
    }
}

#[cfg(test)]
mod python_compatibility {
    #[test]
    fn session_entry_point_matches_python() {
        for (name, claims, expected) in crate::jwt_compat::tests::session_cases() {
            let token = crate::jwt_compat::tests::sign(&claims, b"test-key");
            assert_eq!(
                super::verify_token(&token, &[std::sync::Arc::from("test-key")], "HS256").is_some(),
                expected,
                "{name}"
            );
        }
    }
}

#[cfg(test)]
mod error_compatibility {
    #[test]
    fn authentication_errors_have_python_json_bodies() {
        use brz_http_server::IntoHttpError as _;
        let arena = brz_http_server::EphemeralBytesArena::new(256);
        for detail in [
            "Not authenticated",
            "Could not validate credentials",
            "User not activated",
        ] {
            let response =
                super::unauthorized_error((brz_http_server::StatusCode::UNAUTHORIZED, detail))
                    .into_http_error(&arena);
            assert_eq!(response.status(), brz_http_server::StatusCode::UNAUTHORIZED);
            let brz_http_server::ResponseBody::Arena(body) = response.body() else {
                panic!("expected JSON error");
            };
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(body.as_ref()).unwrap(),
                serde_json::json!({"detail":detail})
            );
        }
    }
}

#[cfg(test)]
mod runtime_account_auth_tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as SqlValue};
    use std::sync::atomic::{AtomicBool, Ordering};

    struct RejectModelKeys;

    impl wegent_identity::runtime_model_auth::PersonalModelKeyReader for RejectModelKeys {
        fn owner_id<'a>(
            &'a self,
            _token: &'a str,
        ) -> std::pin::Pin<
            Box<
                dyn std::future::Future<Output = Result<i32, wegent_identity::auth::AuthFailure>>
                    + Send
                    + 'a,
            >,
        > {
            Box::pin(async { Err(wegent_identity::auth::AuthFailure::InvalidCredentials) })
        }
    }

    fn connector_app_row(id: i64, slug: &str, spec: serde_json::Value) -> Row {
        vec![
            ("kinds_id", SqlValue::I64(id)),
            ("kinds_user_id", SqlValue::I64(0)),
            ("kinds_kind", SqlValue::Text("ConnectorApp".into())),
            ("kinds_name", SqlValue::Text(slug.into())),
            ("kinds_namespace", SqlValue::Text("system".into())),
            (
                "kinds_json",
                SqlValue::Text(
                    serde_json::json!({"kind": "ConnectorApp", "spec": spec}).to_string(),
                ),
            ),
            ("kinds_is_active", SqlValue::I8(1)),
            ("kinds_created_at", SqlValue::DateTime),
            ("kinds_updated_at", SqlValue::DateTime),
        ]
    }

    #[tokio::test]
    async fn installed_apps_accepts_device_key_while_refresh_stays_jwt_only() {
        let accept_key = Arc::new(AtomicBool::new(true));
        let accept_in_db = Arc::clone(&accept_key);
        let public_row = connector_app_row(
            10,
            "public-http",
            serde_json::json!({
                "name": "Public HTTP",
                "description": "Public connector",
                "enabled": true,
                "visibility": "all",
                "allowedRoles": [],
                "authType": "none",
                "transport": "http",
                "mcpUrl": "https://public.example.invalid/api",
                "toolLoadingMode": "static",
                "toolAllowlist": ["lookup"],
                "httpTools": [{"name": "lookup", "description": "Lookup", "method": "GET", "path": "/lookup"}]
            }),
        );
        let admin_row = connector_app_row(
            11,
            "admin-http",
            serde_json::json!({
                "name": "Admin HTTP",
                "description": "Admin only",
                "enabled": true,
                "visibility": "roles",
                "allowedRoles": ["admin"],
                "authType": "none",
                "transport": "http",
                "mcpUrl": "https://admin.example.invalid/api",
                "toolLoadingMode": "static",
                "toolAllowlist": ["audit"],
                "httpTools": [{"name": "audit", "description": "Audit", "method": "GET", "path": "/audit"}]
            }),
        );
        let fixture = MysqlRows::start_results(move |sql| {
            if sql.contains("FROM api_keys") {
                let row: Row = vec![
                    ("api_keys_id", SqlValue::I32(7)),
                    ("api_keys_user_id", SqlValue::I32(42)),
                    ("api_keys_expires_at", SqlValue::Null),
                ];
                let rows = if accept_in_db.load(Ordering::Acquire) {
                    vec![row.clone()]
                } else {
                    Vec::new()
                };
                return (row, rows);
            }
            if sql.contains("FROM users") {
                let row: Row = vec![
                    ("users_id", SqlValue::I32(42)),
                    ("users_user_name", SqlValue::Text("cloud-user".into())),
                    ("users_password_hash", SqlValue::Text(String::new())),
                    ("users_email", SqlValue::Null),
                    ("users_git_info", SqlValue::Text("{}".into())),
                    ("users_is_active", SqlValue::I8(1)),
                    ("users_role", SqlValue::Text("user".into())),
                    ("users_auth_source", SqlValue::Text("oidc".into())),
                    ("users_preferences", SqlValue::Text("{}".into())),
                    ("users_created_at", SqlValue::DateTime),
                    ("users_updated_at", SqlValue::DateTime),
                ];
                return (row.clone(), vec![row]);
            }
            if sql.contains("FROM kinds") {
                return (
                    public_row.clone(),
                    vec![public_row.clone(), admin_row.clone()],
                );
            }
            panic!("unexpected query in apps installed auth test: {sql}");
        })
        .await;

        let auth = crate::config::AuthConfig {
            jwt_key: "test-key".to_string(),
            legacy_jwt_keys: Vec::new(),
            algorithm: "HS256".to_string(),
        };
        let state = Arc::new(ConnectorState {
            redis: None,
            tasks_table: "tasks",
            mysql: fixture.mysql.clone(),
            auth: auth.clone(),
        });
        let auth_services = Arc::new(wegent_identity::AuthServices {
            jwt_secret_keys: vec![Arc::from(auth.jwt_key.as_str())],
            jwt_algorithm: auth.algorithm.clone(),
            auth,
            mysql: fixture.mysql.clone(),
            admin_password_setup_required_at_startup: None,
            internal_chat: crate::config::InternalChatConfig {
                internal_service_token: None,
                max_extracted_text_length: 0,
                attachment_inject_max_chars: 0,
            },
            user_reader: Arc::new(wegent_identity::user_reader::PublicUserReader::new(
                fixture.mysql.clone(),
            )),
            runtime_model_keys: Arc::new(RejectModelKeys),
        });
        let router = crate::routes(state).unwrap();
        let server = brz_http_server::Server::bind_with_authenticator(
            "127.0.0.1:0".parse().unwrap(),
            router,
            AppAuthenticator::new(auth_services),
        )
        .await
        .unwrap();
        let address = server.local_addr().unwrap();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let server_task = tokio::spawn(async move {
            let _ = server
                .serve_until(async {
                    let _ = stop_rx.await;
                })
                .await;
        });

        let client = brz_http::Client::builder().build().unwrap();
        let installed_response = client
            .get(format!("http://{address}/api/apps/installed"))
            .unwrap()
            .bearer_auth("wg-valid-device-key")
            .header("X-Connector-Loading", "compact")
            .send()
            .await
            .unwrap();
        assert_eq!(installed_response.status().as_u16(), 200);
        let body: serde_json::Value = installed_response.json().await.unwrap();
        let apps = body["apps"].as_array().unwrap();
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0]["slug"], "public-http");
        assert_eq!(apps[0]["callable"], true);

        // Connection refresh must remain strictly JWT-only even with a valid wg- key.
        let refresh_response = client
            .post(format!(
                "http://{address}/api/connector-apps/public-http/connection/refresh"
            ))
            .unwrap()
            .bearer_auth("wg-valid-device-key")
            .send()
            .await
            .unwrap();
        assert_eq!(refresh_response.status().as_u16(), 401);
        let refresh_body: serde_json::Value = refresh_response.json().await.unwrap();
        assert_eq!(refresh_body["detail"], INVALID_CREDENTIALS);

        // Invalid wg- key must be rejected by GET /api/apps/installed.
        accept_key.store(false, Ordering::Release);
        let invalid_response = client
            .get(format!("http://{address}/api/apps/installed"))
            .unwrap()
            .bearer_auth("wg-invalid-device-key")
            .send()
            .await
            .unwrap();
        assert_eq!(invalid_response.status().as_u16(), 401);
        let invalid_body: serde_json::Value = invalid_response.json().await.unwrap();
        assert_eq!(invalid_body["detail"], "Invalid or expired API key");

        let _ = stop_tx.send(());
        let _ = server_task.await;
    }
}
