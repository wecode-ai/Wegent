// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{ApiError, ApiResult, Deserialize, Serialize, StatusCode};
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use std::collections::BTreeMap;
use std::sync::Arc;
use wegent_mcp_providers::mcp_user_service::enabled_provider_server;

#[derive(Deserialize)]
struct ConfigurationRequest {
    user_id: i64,
    provider_id: String,
    service_ids: Vec<String>,
}

#[derive(Serialize)]
struct Configuration {
    configured: BTreeMap<String, bool>,
}

fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        "MCP configuration unavailable",
    )
}

fn configuration(preferences: &str, input: ConfigurationRequest) -> ApiResult<Configuration> {
    let mut configured = BTreeMap::new();
    for id in input.service_ids {
        let enabled = enabled_provider_server(preferences, &input.provider_id, &id)
            .map_err(|_| unavailable())?
            .is_some();
        configured.insert(id, enabled);
    }
    Ok(Configuration { configured })
}

#[brz_http_server::post("/uds/mcp/configured", group = ipc, access = public)]
async fn mcp_configured(
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    input: ConfigurationRequest,
) -> ApiResult<Configuration> {
    let user = user_reader
        .get_by_id(input.user_id)
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(unavailable)?;
    configuration(&user.preferences, input)
}

#[derive(Deserialize)]
struct ConnectorRequest {
    user_id: i64,
    slugs: Vec<String>,
}

#[derive(Serialize)]
struct ConnectorReply {
    connectors: BTreeMap<String, Option<wegent_connector_apps::ConnectorStatus>>,
}

#[brz_http_server::post("/uds/mcp/connectors", group = ipc, access = public)]
async fn connectors(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    input: ConnectorRequest,
) -> ApiResult<ConnectorReply> {
    if input.slugs.len() > 32
        || input
            .slugs
            .iter()
            .any(|slug| slug.is_empty() || slug.len() > 255)
    {
        return Err(ApiError::bad_request("invalid connector selection"));
    }
    let user = user_reader
        .get_by_id(input.user_id)
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(unavailable)?;
    let mut connectors = BTreeMap::new();
    for slug in input.slugs {
        let status = wegent_connector_apps::connector_status(mysql, user.id, &user.role, &slug)
            .await
            .map_err(|_| unavailable())?;
        connectors.insert(slug, status);
    }
    Ok(ConnectorReply { connectors })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revoked_connection_is_not_a_missing_grant() {
        let reply = ConnectorReply {
            connectors: BTreeMap::from([
                (
                    "revoked".into(),
                    Some(wegent_connector_apps::ConnectorStatus {
                        usable: false,
                        tool_allowlist: vec!["list_nodes".into()],
                    }),
                ),
                ("absent".into(), None),
            ]),
        };
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            serde_json::json!({
                "connectors": {
                    "revoked": {"usable": false, "tool_allowlist": ["list_nodes"]},
                    "absent": null,
                },
            })
        );
    }

    #[test]
    fn returns_only_enabled_service_flags() {
        let preferences = r#"{"mcps":{"dingtalk":{"services":{"docs":{"enabled":true,"credentials":{"url":"https://example.invalid/private"}},"table":{"enabled":true,"credentials":{"url":" "}}}}}}"#;
        let result = configuration(
            preferences,
            ConfigurationRequest {
                user_id: 1,
                provider_id: "dingtalk".into(),
                service_ids: vec!["docs".into(), "table".into(), "missing".into()],
            },
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            serde_json::json!({"configured":{"docs":true,"table":false,"missing":false}})
        );
    }
}
