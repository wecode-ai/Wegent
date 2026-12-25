// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Per-user projection of the connector app catalog.
use std::collections::HashMap;

use brz_mysql::{Mysql, MysqlResult};
use sha2::{Digest, Sha256};
use url::Url;

use crate::apps_installed::connection::{self, ConnectorConnection};
use crate::apps_installed::db;
use crate::apps_installed::models::connected_no_auth;
use crate::apps_installed::service::ConnectorApp;

use super::models::ConnectorAppResponse;

/// Project every visible app in catalog order. Only apps that require
/// authorization need their stored grants.
pub(crate) async fn user_responses<M: Mysql>(
    mysql: &M,
    apps: &[ConnectorApp],
    user_id: i64,
) -> MysqlResult<Vec<ConnectorAppResponse>> {
    let slugs = apps
        .iter()
        .filter(|app| app.auth_type != "none")
        .map(|app| app.slug.as_str());
    let rows = db::list_connector_connections(mysql, user_id, slugs).await?;
    let mut connections: HashMap<_, _> = rows
        .iter()
        .map(|row| (row.kinds_name.as_str(), ConnectorConnection::from_row(row)))
        .collect();
    let registration_ids = rows
        .iter()
        .filter_map(|row| connections.get(row.kinds_name.as_str()))
        .filter(|grant| grant.slug != "github")
        .filter_map(|grant| grant.oauth_registration_id);
    let owners = db::binding_owners(mysql, registration_ids).await?;
    for app in apps {
        if let Some(grant) = connections.get_mut(app.slug.as_str())
            && app.slug != "github"
        {
            grant.oauth_registration_id = grant.oauth_registration_id.filter(|id| {
                owners
                    .get(id)
                    .is_some_and(|(owner, epoch)| *owner == app.id && *epoch == app.oauth_epoch)
            });
        }
    }
    Ok(apps
        .iter()
        .map(|app| user_response(app, connections.get(app.slug.as_str())))
        .collect())
}

fn user_response(app: &ConnectorApp, stored: Option<&ConnectorConnection>) -> ConnectorAppResponse {
    let connection = if app.auth_type == "none" {
        connected_no_auth()
    } else {
        connection::response(stored)
    };
    let can_refresh = app.auth_type == "oauth2"
        && stored.is_some_and(|connection| {
            connection::has_oauth_client(connection) && connection.refresh_token_encrypted.is_some()
        });
    ConnectorAppResponse {
        id: app.id,
        slug: app.slug.clone(),
        name: app.name.clone(),
        description: app.description.clone(),
        icon_url: app.icon_url.clone(),
        auth_type: app.auth_type.clone(),
        tool_loading_mode: app.tool_loading_mode.clone(),
        keywords: app.keywords.clone(),
        connection,
        can_refresh,
        oauth_resource_sha256: if app.auth_type == "oauth2" && app.transport == "streamable-http" {
            resource_digest(&app.mcp_url)
        } else {
            None
        },
    }
}

fn resource_digest(address: &str) -> Option<String> {
    let url = Url::parse(address).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(format!("{:x}", Sha256::digest(url.as_str().as_bytes())))
}

#[test]
fn match_only_canonical_public_resources() {
    assert_eq!(
        resource_digest("https://EXAMPLE.org:443/mcp"),
        resource_digest("https://example.org/mcp")
    );
    assert_ne!(
        resource_digest("https://example.org/mcp"),
        resource_digest("https://example.org/other")
    );
    for url in [
        "http://example.org",
        "https://example.org/?key=private",
        "https://name@example.org",
        "https://example.org/#secret",
    ] {
        assert!(resource_digest(url).is_none());
    }
}
