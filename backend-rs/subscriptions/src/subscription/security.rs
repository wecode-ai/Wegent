// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::BTreeSet;
use std::sync::OnceLock;

use brz_http_server::{Response, StatusCode};
use serde_json::Value;
use wegent_backend_config::{ConfigError, optional_env_or_dotenv};
use wegent_python_compat::json_compat::{python_str, python_strip};

static SETTINGS: OnceLock<Option<SubscriptionMcpSecurity>> = OnceLock::new();

#[derive(Default)]
pub(super) struct SubscriptionMcpSecurity {
    hosts: Allowlist,
    origins: Allowlist,
}

impl SubscriptionMcpSecurity {
    pub(super) fn initialize() {
        SETTINGS.get_or_init(|| match Self::from_env() {
            Ok(settings) => Some(settings),
            Err(error) => {
                tracing::error!(%error, "Invalid subscription MCP transport configuration");
                None
            }
        });
    }

    pub(super) fn configured() -> Option<&'static Self> {
        SETTINGS.get().and_then(Option::as_ref)
    }

    fn from_env() -> Result<Self, ConfigError> {
        const ENABLE: &str = "MCP_ENABLE_DNS_REBINDING_PROTECTION";
        let enabled = optional_env_or_dotenv(ENABLE).map(|value| value.to_ascii_lowercase());
        match enabled.as_deref() {
            None | Some("0" | "false" | "f" | "no" | "n" | "off") => Ok(Self::default()),
            Some("1" | "true" | "t" | "yes" | "y" | "on") => Ok(Self::from_allowlists(
                optional_env_or_dotenv("MCP_ALLOWED_HOSTS").as_deref(),
                optional_env_or_dotenv("MCP_ALLOWED_ORIGINS").as_deref(),
            )),
            Some(_) => Err(ConfigError::Invalid(ENABLE)),
        }
    }

    pub(super) fn from_allowlists(hosts: Option<&str>, origins: Option<&str>) -> Self {
        Self {
            hosts: Allowlist::parse(hosts),
            origins: Allowlist::parse(origins),
        }
    }

    pub(super) fn reject(&self, host: Option<&str>, origin: Option<&str>) -> Option<Response> {
        // FastMCP enables protection only when a host allowlist is configured.
        if self.hosts.exact.is_empty() && self.hosts.wildcard.is_empty() {
            return None;
        }
        if !host.is_some_and(|value| self.hosts.contains(value)) {
            return Some(Response::owned_bytes(
                StatusCode::MISDIRECTED_REQUEST,
                "Invalid Host header",
            ));
        }
        if origin.is_some_and(|value| !value.is_empty() && !self.origins.contains(value)) {
            return Some(Response::owned_bytes(
                StatusCode::FORBIDDEN,
                "Invalid Origin header",
            ));
        }
        None
    }
}

#[derive(Default)]
struct Allowlist {
    exact: BTreeSet<String>,
    wildcard: BTreeSet<String>,
}

impl Allowlist {
    fn parse(value: Option<&str>) -> Self {
        let value = value.unwrap_or_default();
        let entries = serde_json::from_str::<Vec<Value>>(value)
            .map(|values| values.iter().map(python_str).collect::<Vec<_>>())
            .unwrap_or_else(|_| value.split(',').map(str::to_owned).collect());
        let mut allowlist = Self::default();
        for entry in entries
            .iter()
            .map(|entry| python_strip(entry))
            .filter(|entry| !entry.is_empty())
        {
            if let Some(prefix) = entry.strip_suffix(":*") {
                // Preserve literal matches as well as the SDK's prefix matches.
                allowlist.wildcard.insert(prefix.to_owned());
            }
            allowlist.exact.insert(entry);
        }
        allowlist
    }

    fn contains(&self, value: &str) -> bool {
        !value.is_empty()
            && (self.exact.contains(value)
                || value
                    .match_indices(':')
                    .any(|(index, _)| self.wildcard.contains(&value[..index])))
    }
}
