// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/admin/connector-apps` handler (source
//! `app/api/endpoints/admin/connector_apps.py::list_connector_apps`).
use std::sync::Arc;

use crate::ConnectorState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;

use super::models::ConnectorAppAdminResponse;
use super::{db, service};

/// GET /api/admin/connector-apps: the administrator catalog listing,
/// injecting the process-lifetime application state.
#[brz_http_server::get("/api/admin/connector-apps")]
async fn list_connector_apps(
    #[inject(state)] state: &Arc<ConnectorState>,
    #[auth] admin: SessionUser,
    editable: Option<String>,
) -> Result<Vec<ConnectorAppAdminResponse>, FastApiError> {
    list(&state.mysql, &admin, editable.as_deref() == Some("true")).await
}

/// Handler body for `GET /api/admin/connector-apps`.
///
/// Database and provider-header configuration failures both render a 500.
async fn list(
    mysql: &impl brz_mysql::Mysql,
    admin: &SessionUser,
    editable: bool,
) -> Result<Vec<ConnectorAppAdminResponse>, FastApiError> {
    ensure_admin(admin)?;
    let rows = db::catalog(mysql, editable).await.map_err(|error| {
        tracing::error!(%error, "connector app catalog read failed");
        FastApiError::unhandled()
    })?;
    rows.iter()
        .map(service::admin_response)
        .collect::<Result<_, _>>()
        .map_err(|_| {
            tracing::error!("connector app provider headers are not decryptable");
            FastApiError::unhandled()
        })
}

/// `get_admin_user`: an authenticated non-admin session is rejected with the
/// source `403 {"detail": "Permission denied. Admin access required."}`.
pub(crate) fn ensure_admin(user: &SessionUser) -> Result<(), FastApiError> {
    if user.role == "admin" {
        Ok(())
    } else {
        Err(FastApiError::forbidden(
            "Permission denied. Admin access required.",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_http_server::__private::inventory;

    /// The administrator listing is registered exactly once in the public route
    /// group; before this migration the path had no route, so the listener
    /// answered the recorded request with the 502 fallback.
    #[test]
    fn admin_listing_is_registered_in_the_public_group() {
        let paths: Vec<_> = inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| {
                route.path == "/api/admin/connector-apps" && route.methods & (1 << 1) != 0
            })
            .map(|route| route.path)
            .collect();
        assert_eq!(paths, ["/api/admin/connector-apps"]);
    }

    /// A non-admin session is rejected before any catalog read, with the
    /// source's 403 detail.
    #[tokio::test]
    async fn non_admin_is_forbidden() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        let error = list(&mysql, &SessionUser(user_row("user")), true)
            .await
            .unwrap_err();
        assert!(mysql.queries().is_empty());
        assert_eq!(error.status(), brz_http_server::StatusCode::FORBIDDEN);
        assert_eq!(
            error.detail_message(),
            Some("Permission denied. Admin access required.")
        );
    }

    #[tokio::test]
    async fn admin_catalog_reads_apps_and_active_grant_counts_in_one_query() {
        use crate::sql_test_support::mysql_rows::{
            MysqlRows,
            Value::{DateTime, I8, I64, Text},
        };
        let row = |id| {
            vec![
                ("kinds_id", I64(id)),
                ("kinds_user_id", I64(0)),
                ("kinds_kind", Text("ConnectorApp".into())),
                ("kinds_name", Text(format!("app-{id:03}"))),
                ("kinds_namespace", Text("system".into())),
                ("kinds_json", Text("{}".into())),
                ("kinds_is_active", I8(1)),
                ("kinds_created_at", DateTime),
                ("kinds_updated_at", DateTime),
                ("connection_count", I64(id - 1)),
            ]
        };
        for size in [0, 1, 64] {
            let fixture =
                MysqlRows::start_results(move |_| (row(1), (1..=size).map(row).collect())).await;
            let apps = list(&fixture.mysql, &SessionUser(user_row("admin")), false)
                .await
                .unwrap();
            assert_eq!(apps.len(), size as usize);
            for (index, app) in apps.iter().enumerate() {
                assert_eq!(app.id, index as i64 + 1);
                assert_eq!(app.connection_count, index as i64);
            }
            let queries = fixture.queries();
            assert_eq!(queries.len(), 1);
            let sql = &queries[0];
            assert!(sql.contains(
                "c.kind = 'ConnectorConnection' AND c.namespace = 'system' AND c.is_active = 1"
            ));
            assert!(sql.contains("c.name = kinds.name"));
            assert!(sql.contains("kinds.user_id = 0 AND kinds.is_active = 1"));
        }
    }

    fn user_row(role: &str) -> crate::auth::UserRow {
        use brz_json::OpaqueJson;
        crate::auth::UserRow {
            id: 1,
            user_name: "example-user".to_string(),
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
}
