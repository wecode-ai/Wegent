// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Provider discovery follows MCPProviderRegistry.list_all ordering.
use super::{McpProviderRegistry, ProviderConfig, parse_user_preferences, resolve_token};
use crate::{ProviderState, auth::SessionUser, http_compat::FastApiError};
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub struct ProviderListing {
    #[serde(skip)]
    pub priority: u16,
    pub name: &'static str,
    pub name_en: &'static str,
    pub description: &'static str,
    pub discover_url: &'static str,
    pub api_key_url: &'static str,
}

#[derive(Serialize)]
struct Provider {
    key: String,
    #[serde(flatten)]
    listing: ProviderListing,
    token_field_name: String,
    has_token: bool,
    requires_token: bool,
}

#[derive(Serialize)]
struct Catalog {
    providers: Vec<Provider>,
}

const PUBLIC: [(&str, ProviderListing); 3] = [
    (
        "mcp_router",
        ProviderListing {
            priority: 100,
            name: "MCP Router",
            name_en: "MCP Router",
            description: "MCP Router 服务市场",
            discover_url: "https://mcprouter.co",
            api_key_url: "https://mcprouter.co/settings/keys",
        },
    ),
    (
        "modelscope",
        ProviderListing {
            priority: 100,
            name: "ModelScope",
            name_en: "ModelScope",
            description: "ModelScope MCP 服务市场",
            discover_url: "https://www.modelscope.cn/mcp",
            api_key_url: "https://www.modelscope.cn/my/myaccesstoken",
        },
    ),
    (
        "bailian",
        ProviderListing {
            priority: 100,
            name: "阿里云百炼",
            name_en: "Aliyun Bailian",
            description: "阿里云大模型服务平台百炼 MCP 市场",
            discover_url: "https://bailian.console.aliyun.com/?tab=mcp#/mcp-market",
            api_key_url: "https://bailian.console.aliyun.com/?tab=app#/api-key",
        },
    ),
];

fn list(registry: &McpProviderRegistry, preferences: &Value) -> Catalog {
    let mut entries: Vec<_> = PUBLIC
        .into_iter()
        .map(|(key, listing)| {
            (
                ProviderConfig {
                    key: key.into(),
                    token_field: key.into(),
                    requires_token: true,
                },
                listing,
            )
        })
        .collect();
    for plugin in registry
        .plugins
        .read()
        .expect("mcp provider registry lock poisoned")
        .iter()
    {
        if let Some(listing) = plugin.listing() {
            entries.retain(|(cfg, _)| cfg.key != plugin.config().key);
            entries.push((plugin.config().clone(), listing));
        }
    }
    entries.sort_by_key(|(_, listing)| (listing.priority, listing.name));
    let providers = entries
        .into_iter()
        .map(|(config, listing)| {
            let has_token = if config.requires_token {
                resolve_token(&config, preferences).is_ok_and(|token| !token.is_empty())
            } else {
                preferences
                    .get("mcp_provider_keys")
                    .and_then(|keys| keys.get(&config.token_field))
                    .and_then(Value::as_str)
                    .is_some_and(|owner| !owner.is_empty())
            };
            Provider {
                key: config.key,
                listing,
                token_field_name: config.token_field,
                has_token,
                requires_token: config.requires_token,
            }
        })
        .collect();
    Catalog { providers }
}

#[brz_http_server::get("/api/mcp-providers")]
async fn list_mcp_providers(
    #[inject(state)] state: &ProviderState,
    #[auth] user: SessionUser,
) -> Result<Catalog, FastApiError> {
    Ok(list(
        &state.mcp_providers,
        &parse_user_preferences(&user.preferences),
    ))
}

#[test]
fn discovery_never_exposes_or_accepts_a_plaintext_api_key() {
    let catalog = list(
        &McpProviderRegistry::default(),
        &serde_json::json!({"mcp_provider_keys":{"bailian":"invalid-key"}}),
    );
    assert_eq!(
        catalog
            .providers
            .iter()
            .map(|p| p.key.as_str())
            .collect::<Vec<_>>(),
        ["mcp_router", "modelscope", "bailian"]
    );
    assert!(catalog.providers.iter().all(|p| !p.has_token));
    assert!(
        !serde_json::to_string(&catalog)
            .unwrap()
            .contains("invalid-key")
    );
}
