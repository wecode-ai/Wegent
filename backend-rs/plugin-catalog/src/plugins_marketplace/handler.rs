// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/plugins/marketplace` handlers (source
//! `app/api/endpoints/installed_plugins.py` + `PluginMarketplaceService`).
use brz_http_server::{HttpResponse, StatusCode};
use serde_json::json;

use super::detail::{self, DetailError};
use super::models::{MarketplaceItem, MarketplaceListResponse, ReleaseListResponse};
use super::{MarketplaceQuery, auth, list_plugins};
use crate::CatalogState;
use crate::http_compat::FastApiError;

/// GET /api/plugins/marketplace: the marketplace free function, injecting the
/// process-lifetime application state.
#[brz_http_server::get("/api/plugins/marketplace", access = optional)]
async fn get_marketplace_plugins(
    #[inject(state)] state: &CatalogState,
    #[auth] user: Option<auth::MarketplaceUser>,
    #[header("x-request-id")] request_id: Option<&str>,
    query: brz_http_server::Query<MarketplaceQuery>,
) -> Result<HttpResponse<MarketplaceListResponse>, FastApiError> {
    marketplace(state, user.as_ref(), request_id, &query).await
}

/// Handler body for `GET /api/plugins/marketplace`.
///
/// The source declares `response_model=PluginMarketplaceListResponse`, so
/// FastAPI renders the model as `application/json`; returning the serializable
/// view keeps that content type instead of the raw-bytes
/// `application/octet-stream` default.
async fn marketplace(
    state: &CatalogState,
    user: Option<&auth::MarketplaceUser>,
    request_id: Option<&str>,
    query: &MarketplaceQuery,
) -> Result<HttpResponse<MarketplaceListResponse>, FastApiError> {
    match list_plugins(
        &state.mysql,
        state.redis.as_ref(),
        &state.entity_resolvers,
        user.map(|user| &user.0),
        query,
    )
    .await
    {
        Ok(response) => attach_request_id(HttpResponse::new(response), request_id),
        Err(error) => {
            tracing::error!(%error, "marketplace listing failed");
            Err(internal_error())
        }
    }
}

/// `GET /api/plugins/marketplace/{plugin_id}`: one marketplace item.
#[brz_http_server::get("/api/plugins/marketplace/:plugin_id")]
async fn get_marketplace_plugin(
    #[inject(state)] state: &CatalogState,
    #[auth] user: crate::auth::SessionUser,
    plugin_id: i64,
    device_id: Option<String>,
    #[header("x-request-id")] request_id: Option<&str>,
) -> Result<HttpResponse<MarketplaceItem>, FastApiError> {
    let item = detail::get_plugin(
        &state.mysql,
        state.redis.as_ref(),
        &state.entity_resolvers,
        i64::from(user.id),
        &user.user_name,
        plugin_id,
        device_id.as_deref(),
    )
    .await
    .map_err(detail_error)?;
    attach_request_id(HttpResponse::new(item), request_id)
}

/// `GET /api/plugins/marketplace/{plugin_id}/releases`: published releases.
#[brz_http_server::get("/api/plugins/marketplace/:plugin_id/releases")]
async fn list_marketplace_plugin_releases(
    #[inject(state)] state: &CatalogState,
    #[auth] user: crate::auth::SessionUser,
    plugin_id: i64,
    #[header("x-request-id")] request_id: Option<&str>,
) -> Result<HttpResponse<ReleaseListResponse>, FastApiError> {
    let releases = detail::list_releases(
        &state.mysql,
        state.redis.as_ref(),
        &state.entity_resolvers,
        i64::from(user.id),
        plugin_id,
    )
    .await
    .map_err(detail_error)?;
    attach_request_id(HttpResponse::new(releases), request_id)
}

/// Echo the gateway's request id on a successful reply.
fn attach_request_id<T>(
    reply: HttpResponse<T>,
    request_id: Option<&str>,
) -> Result<HttpResponse<T>, FastApiError> {
    match request_id {
        Some(request_id) => reply.header("x-request-id", request_id).map_err(|error| {
            FastApiError::detail(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        }),
        None => Ok(reply),
    }
}

/// Map a detail service failure to the source's 404 detail or the
/// application's unhandled-exception 500.
fn detail_error(error: DetailError) -> FastApiError {
    match error {
        DetailError::NotFound(detail) => FastApiError::detail(StatusCode::NOT_FOUND, detail),
        DetailError::Database(error) => {
            tracing::error!(%error, "marketplace detail query failed");
            FastApiError::unhandled()
        }
    }
}

/// Source `python_exception_handler` 500 response shape.
fn internal_error() -> FastApiError {
    FastApiError::detail(
        brz_http_server::StatusCode::INTERNAL_SERVER_ERROR,
        json!({"error_code": 500, "detail": "Internal server error"}).to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpStream;

    // A dedicated test group (separate from the crate's real `http_apis`
    // group) so the probe's `/api/plugins/marketplace` route does not collide
    // with the real handler's registration.
    mod probe {
        brz_http_server::registry!(group = marketplace_probe, dependencies());
    }

    /// Renders the marketplace success value through the route macro over a
    /// real socket. The source declares
    /// `response_model=PluginMarketplaceListResponse`, so the response must
    /// answer `application/json`; returning raw `Binary` bytes would answer
    /// `application/octet-stream`.
    #[brz_http_server::get(
        "/api/plugins/marketplace",
        group = probe::marketplace_probe,
        access = public
    )]
    async fn marketplace_probe() -> Result<HttpResponse<MarketplaceListResponse>, FastApiError> {
        Ok(HttpResponse::new(MarketplaceListResponse {
            items: Vec::new(),
        }))
    }

    async fn serve_marketplace() -> String {
        let handler =
            brz_http_server::handlers!(; group = probe::marketplace_probe).expect("probe router");
        let server = brz_http_server::Server::bind("127.0.0.1:0".parse().unwrap(), handler)
            .await
            .expect("bind test server");
        let address = server.local_addr().expect("local address");
        let serve = tokio::spawn(async move {
            let _ = server.serve_until(std::future::pending::<()>()).await;
        });
        let mut client = TcpStream::connect(address).await.expect("connect");
        client
            .write_all(
                b"GET /api/plugins/marketplace HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            )
            .await
            .expect("send request");
        let mut raw = Vec::new();
        client.read_to_end(&mut raw).await.expect("read response");
        serve.abort();
        String::from_utf8_lossy(&raw).into_owned()
    }

    #[tokio::test]
    async fn marketplace_answers_application_json() {
        let raw = serve_marketplace().await;
        assert!(raw.starts_with("HTTP/1.1 200"), "{raw}");
        let content_type = raw
            .lines()
            .find(|line| line.to_ascii_lowercase().starts_with("content-type:"))
            .expect("content-type header");
        assert_eq!(
            content_type["content-type:".len()..].trim(),
            "application/json",
            "{raw}"
        );
        let body = raw.split_once("\r\n\r\n").map_or("", |(_, body)| body);
        assert_eq!(body, "{\"items\":[]}", "{raw}");
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AccessTarget {
    entity_type: String,
    entity_id: String,
    display_name: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginAccess {
    plugin_id: i64,
    scope: &'static str,
    targets: Vec<AccessTarget>,
    allow_copy: bool,
    revocation_pending_count: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SubmissionSource {
    listing_type: Option<String>,
    access: Option<PluginAccess>,
}

// Marketplace discovery omits drafts and can be stale after a background install.
// Resolve the current owner's exact source before choosing between upload and PUT.
#[brz_http_server::get("/api/plugins/submissions/source")]
async fn get_submission_source(
    #[inject(state)] state: &CatalogState,
    #[auth] user: crate::auth::SessionUser,
    slug: String,
    plugin_id: Option<i64>,
) -> Result<HttpResponse<SubmissionSource>, FastApiError> {
    submission_source(&state.mysql, user.id.into(), &slug, plugin_id)
        .await
        .map(HttpResponse::new)
}

async fn submission_source(
    mysql: &brz_mysql::MysqlService,
    owner: i64,
    slug: &str,
    plugin_id: Option<i64>,
) -> Result<SubmissionSource, FastApiError> {
    type Source = (i64, String, String, bool, String);
    let row: Option<Source> = if let Some(id) = plugin_id {
        mysql.fetch_optional(
            "SELECT id,listing_type,status,allow_copy,slug FROM plugins WHERE id=? AND owner_user_id=? AND visibility='personal'",
            (id,owner),
        ).await
    } else {
        mysql.fetch_optional(
            "SELECT id,listing_type,status,allow_copy,slug FROM plugins WHERE catalog_namespace=? AND slug=? AND owner_user_id=? AND visibility='personal'",
            (format!("personal/{owner}"),slug,owner),
        ).await
    }.map_err(|e| detail_error(e.into()))?;
    let Some((id, listing_type, status, copy, name)) = row else {
        if plugin_id.is_some() {
            return Err(FastApiError::not_found("Owned plugin not found"));
        }
        return Ok(SubmissionSource {
            listing_type: None,
            access: None,
        });
    };
    let access = if status == "published" {
        Some(read_access(mysql, id, copy).await?)
    } else {
        if name != slug {
            return Err(FastApiError::not_found("Owned plugin not found"));
        }
        None
    };
    Ok(SubmissionSource {
        listing_type: Some(listing_type),
        access,
    })
}

fn access_view(plugin_id: i64, allow_copy: bool, targets: Vec<AccessTarget>) -> PluginAccess {
    let restricted = !targets.is_empty();
    PluginAccess {
        plugin_id,
        scope: if restricted { "restricted" } else { "private" },
        targets,
        allow_copy: restricted && allow_copy,
        revocation_pending_count: 0,
    }
}

#[brz_http_server::get("/api/plugins/marketplace/:plugin_id/access")]
async fn get_marketplace_plugin_access(
    #[inject(state)] state: &CatalogState,
    #[auth] user: crate::auth::SessionUser,
    plugin_id: i64,
    #[header("x-request-id")] request_id: Option<&str>,
) -> Result<HttpResponse<PluginAccess>, FastApiError> {
    plugin_access(&state.mysql, user.id.into(), plugin_id, 0, request_id).await
}

pub async fn plugin_access(
    mysql: &brz_mysql::MysqlService,
    owner: i64,
    plugin_id: i64,
    revoked: usize,
    request_id: Option<&str>,
) -> Result<HttpResponse<PluginAccess>, FastApiError> {
    use super::db::UserRepository;
    let plugin = UserRepository::find_plugin_by_id(mysql, plugin_id)
        .await
        .map_err(|e| detail_error(e.into()))?
        .filter(|plugin| plugin.owner_user_id == owner)
        .ok_or_else(|| FastApiError::detail(StatusCode::NOT_FOUND, "Owned plugin not found"))?;
    if plugin.status != "published" || plugin.visibility != "personal" {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Plugin is not shareable",
        ));
    }
    let mut view = read_access(mysql, plugin.id, plugin.allow_copy).await?;
    view.revocation_pending_count = revoked;
    attach_request_id(HttpResponse::new(view), request_id)
}

async fn read_access(
    mysql: &brz_mysql::MysqlService,
    plugin_id: i64,
    allow_copy: bool,
) -> Result<PluginAccess, FastApiError> {
    let targets = super::db::UserRepository::list_plugin_grants_for_plugin(mysql, plugin_id)
        .await
        .map_err(|e| detail_error(e.into()))?
        .into_iter()
        .map(|grant| AccessTarget {
            entity_type: grant.entity_type,
            entity_id: grant.entity_id,
            display_name: grant.entity_display_name,
        })
        .collect();
    Ok(access_view(plugin_id, allow_copy, targets))
}

#[test]
fn private_access_disables_copy_and_grants_preserve_display_order() {
    let private = access_view(1, true, vec![]);
    assert_eq!(private.scope, "private");
    assert!(!private.allow_copy);
    let shared = access_view(
        1,
        true,
        vec![
            AccessTarget {
                entity_type: "org_department".into(),
                entity_id: "d".into(),
                display_name: "a".into(),
            },
            AccessTarget {
                entity_type: "user".into(),
                entity_id: "u".into(),
                display_name: "z".into(),
            },
        ],
    );
    assert_eq!(
        serde_json::to_value(shared).unwrap(),
        json!({
            "pluginId":1,"scope":"restricted","allowCopy":true,"revocationPendingCount":0,
            "targets":[{"entityType":"org_department","entityId":"d","displayName":"a"},
                       {"entityType":"user","entityId":"u","displayName":"z"}]
        })
    );
}
