// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Read-only catalog and grant projection for execution request assembly.

use brz_mysql::{MysqlResult, MysqlService};
use serde::Deserialize;
use std::{collections::BTreeMap, sync::OnceLock};

use crate::apps_installed::{db, service};

pub enum ConnectorAppAvailability {
    Missing,
    Unavailable,
    OAuth { slug: String },
}

/// Preserve case in the path and query when comparing connector endpoints.
pub fn mcp_endpoint_key(endpoint: &str) -> String {
    let Some((scheme, rest)) = endpoint.split_once("://") else {
        return endpoint.trim_end_matches('/').to_owned();
    };
    let (authority, tail) = rest.split_at(rest.find(['/', '?', '#']).unwrap_or(rest.len()));
    let (path, suffix) = tail.split_at(tail.find(['?', '#']).unwrap_or(tail.len()));
    format!(
        "{}://{}{}{suffix}",
        scheme.to_ascii_lowercase(),
        authority.to_ascii_lowercase(),
        path.trim_end_matches('/')
    )
}

fn builtin_endpoints() -> &'static BTreeMap<&'static str, &'static str> {
    #[derive(Deserialize)]
    struct Definition<'a> {
        slug: &'a str,
        mcp_url: &'a str,
    }

    static ENDPOINTS: OnceLock<BTreeMap<&str, &str>> = OnceLock::new();
    ENDPOINTS.get_or_init(|| {
        serde_json::from_str::<Vec<Definition<'static>>>(include_str!(
            "../../../shared/data/builtin-connector-apps.json"
        ))
        .expect("valid built-in connector definitions")
        .into_iter()
        .map(|definition| (definition.slug, definition.mcp_url))
        .collect()
    })
}

pub async fn connector_app_availability(
    mysql: &impl brz_mysql::Mysql,
    slug: &str,
    role: &str,
) -> MysqlResult<ConnectorAppAvailability> {
    if let Some(row) = db::load_connector_app(mysql, slug, true).await? {
        return Ok(authorization_availability([row], role));
    }
    let Some(endpoint) = builtin_endpoints().get(slug) else {
        return Ok(ConnectorAppAvailability::Missing);
    };
    let rows = db::connector_apps_at_endpoint(mysql, endpoint).await?;
    Ok(authorization_availability(rows, role))
}

fn authorization_availability(
    rows: impl IntoIterator<Item = db::KindRow>,
    role: &str,
) -> ConnectorAppAvailability {
    let mut result = ConnectorAppAvailability::Missing;
    for row in rows {
        let app = service::row_to_app(&row);
        if row.kinds_is_active
            && service::is_visible_for_role(&app, role)
            && app.auth_type == "oauth2"
        {
            return ConnectorAppAvailability::OAuth { slug: app.slug };
        }
        result = ConnectorAppAvailability::Unavailable;
    }
    result
}

#[derive(Default, Deserialize)]
struct Keywords {
    #[serde(default, deserialize_with = "brz_json::adapters::null_as_default")]
    keywords: Vec<String>,
}

#[derive(Default, Deserialize)]
struct AppDocument {
    #[serde(default)]
    spec: Option<Keywords>,
}

#[derive(Clone)]
pub struct ExecutionApp {
    pub config: service::ConnectorApp,
    pub keywords: Vec<String>,
    pub available: bool,
    pub provider_slug: Option<&'static str>,
}

impl ExecutionApp {
    pub fn needs_authorization(&self) -> bool {
        !self.available && self.config.auth_type == "oauth2"
    }

    pub fn normalized_endpoint(&self) -> Option<String> {
        let endpoint = mcp_endpoint_key(&self.config.mcp_url);
        (!endpoint.is_empty()).then_some(endpoint)
    }

    pub fn represents_builtin(&self, slug: &str) -> bool {
        self.config.slug == slug
            || builtin_endpoints()
                .get(slug)
                .is_some_and(|endpoint| mcp_endpoint_key(&self.config.mcp_url) == *endpoint)
    }
}

#[derive(Clone)]
pub enum ExecutionApps {
    EmptyCatalog,
    InactiveCaller,
    Visible(Vec<ExecutionApp>),
}

pub async fn execution_apps(
    mysql: &MysqlService,
    user_id: i64,
    user_name: &str,
) -> MysqlResult<ExecutionApps> {
    let rows = db::projected_catalog(mysql, user_id, db::SUMMARY_COLUMNS).await?;
    if rows.is_empty() {
        return Ok(ExecutionApps::EmptyCatalog);
    }
    let Some(user) = db::find_user_by_id_and_name(mysql, user_id, user_name)
        .await?
        .filter(|user| user.users_is_active)
    else {
        return Ok(ExecutionApps::InactiveCaller);
    };
    visible_catalog(mysql, user_id, &user.users_role, rows).await
}

/// The subscription worker has already reloaded its caller in this session.
pub async fn subscription_apps(
    mysql: &MysqlService,
    user_id: i64,
    role: &str,
) -> MysqlResult<ExecutionApps> {
    let rows = db::projected_catalog(mysql, user_id, db::SUMMARY_COLUMNS).await?;
    visible_catalog(mysql, user_id, role, rows).await
}

async fn visible_catalog(
    mysql: &MysqlService,
    user_id: i64,
    role: &str,
    rows: Vec<db::KindRow>,
) -> MysqlResult<ExecutionApps> {
    // Keep the canonical app authoritative even when the caller cannot see it.
    let unmatched: BTreeMap<_, _> = builtin_endpoints()
        .iter()
        .filter(|(slug, _)| !rows.iter().any(|row| row.kinds_name == **slug))
        .map(|(&slug, &endpoint)| (endpoint, slug))
        .collect();
    let mut apps: Vec<ExecutionApp> = Vec::new();
    let mut aliases: BTreeMap<&str, usize> = BTreeMap::new();
    for row in rows {
        let config = service::row_to_app(&row);
        if !service::is_visible_for_role(&config, role) {
            continue;
        }
        if config.auth_type == "oauth2" && !unmatched.is_empty() {
            let endpoint = mcp_endpoint_key(&config.mcp_url);
            // Match the authorization lookup's byte ordering, independent of SQL collation.
            if let Some(&slug) = unmatched.get(endpoint.as_str())
                && aliases
                    .get(slug)
                    .is_none_or(|&index| config.slug < apps[index].config.slug)
            {
                aliases.insert(slug, apps.len());
            }
        }
        let keywords = row
            .kinds_json
            .0
            .project::<AppDocument>()
            .and_then(|doc| doc.spec)
            .unwrap_or_default()
            .keywords;
        apps.push(ExecutionApp {
            config,
            keywords,
            available: false,
            provider_slug: None,
        });
    }
    for (slug, index) in aliases {
        if db::load_connector_app(mysql, slug, true).await?.is_none() {
            apps[index].provider_slug = Some(slug);
        }
    }
    let available =
        service::available_app_ids(mysql, apps.iter().map(|app| &app.config), user_id).await?;
    for app in &mut apps {
        app.available = available.contains(&app.config.id);
    }
    Ok(ExecutionApps::Visible(apps))
}
