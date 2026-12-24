// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::apps_installed::{connection, db, service};
use brz_mysql::{Mysql, MysqlResult};

/// Only an absent grant allows a caller to consult legacy provider settings.
/// A revoked grant or a hidden application is still authoritative.
#[derive(serde::Serialize)]
pub struct ConnectorStatus {
    pub usable: bool,
    pub tool_allowlist: Vec<String>,
}

pub async fn connector_status(
    mysql: &impl Mysql,
    user_id: i64,
    role: &str,
    slug: &str,
) -> MysqlResult<Option<ConnectorStatus>> {
    let Some(row) = db::connector_history(mysql, user_id, slug).await? else {
        return Ok(None);
    };
    let app = db::find_connector_app_by_slug(mysql, slug)
        .await?
        .as_ref()
        .map(service::row_to_app)
        .filter(|app| {
            app.slug == slug
                && service::is_visible_for_role(app, role)
                && app.auth_type == "oauth2"
                && matches!(app.transport.as_str(), "streamable-http" | "sse")
                && !app.mcp_url.is_empty()
        });
    let usable = app.is_some()
        && row.kinds_is_active
        && connection::is_usable(Some(&connection::ConnectorConnection::from_row(&row)));
    Ok(Some(ConnectorStatus {
        usable,
        tool_allowlist: app.map(|app| app.tool_allowlist).unwrap_or_default(),
    }))
}
