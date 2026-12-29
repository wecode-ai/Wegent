// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Use only the caller's provider key and headers. Keep secrets out of
//! telemetry even when a provider puts the key in its query string.
use super::{Provider, python_type};
use brz_http::reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    header::{HeaderMap, HeaderName, HeaderValue},
};
use serde_json::Value;
use std::{net::IpAddr, sync::Arc};
use url::{Host, Url};

pub(super) const NETWORK_FAILURE: &str = "Network connection failed";
// Bound the decoded provider document before deserialization, including
// chunked and compressed replies that do not declare Content-Length.
const MAX_BYTES: usize = 8 * 1024 * 1024;

// Internal providers may use private network addresses. Reject link-local
// metadata endpoints, loopback and non-unicast targets on the actual lookup.
fn allowed(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    match ip {
        IpAddr::V4(v) => {
            !v.is_link_local()
                && !v.is_broadcast()
                && v.octets()[0] != 0
                && v.octets() != [100, 100, 100, 200]
        }
        IpAddr::V6(v) => {
            !v.is_unicast_link_local() && v.segments() != [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254]
        }
    }
}

struct ProviderDns;
impl Resolve for ProviderDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .take(32)
                .collect::<Vec<_>>();
            if addresses.is_empty() || addresses.iter().any(|addr| !allowed(addr.ip())) {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied).into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

pub(crate) fn client() -> Result<brz_http::Client, brz_http::Error> {
    builder().build()
}

pub(super) fn builder() -> brz_http::ClientBuilder {
    // Keep the SDK's connection and read timeout defaults.
    brz_http::Client::builder().configure(|builder| {
        builder
            .no_proxy()
            .dns_resolver(Arc::new(ProviderDns))
            .redirect(brz_http::reqwest::redirect::Policy::none())
            .retry(brz_http::reqwest::retry::never())
            .pool_max_idle_per_host(0)
    })
}

pub(super) fn address(provider: Provider, base: Option<&str>) -> Result<Url, String> {
    let (default, suffix) = match provider {
        Provider::OpenAi => ("https://api.openai.com/v1", "/models"),
        Provider::Anthropic => ("https://api.anthropic.com", "/v1/models"),
        Provider::Gemini => ("https://generativelanguage.googleapis.com", "/v1/models"),
    };
    let base = base.filter(|s| !s.is_empty()).unwrap_or(default);
    let (_, rest) = base.split_once("://").ok_or(NETWORK_FAILURE)?;
    let authority = rest.split('/').next().unwrap_or_default();
    if authority.trim().is_empty()
        || authority.contains('@')
        || base.contains(['?', '#', '\\'])
        || base.chars().any(char::is_control)
    {
        return Err(NETWORK_FAILURE.into());
    }
    let url = Url::parse(&format!("{base}{suffix}")).map_err(|_| NETWORK_FAILURE)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(NETWORK_FAILURE.into());
    }
    let valid = match url.host() {
        Some(Host::Ipv4(ip)) => allowed(ip.into()),
        Some(Host::Ipv6(ip)) => allowed(ip.into()),
        Some(Host::Domain(host)) => {
            let host = host.trim_end_matches('.');
            ![
                "localhost",
                "metadata.google.internal",
                "metadata.gcp.internal",
            ]
            .iter()
            .any(|name| {
                host == *name
                    || host
                        .strip_suffix(name)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            })
        }
        None => false,
    };
    if valid {
        Ok(url)
    } else {
        Err(NETWORK_FAILURE.into())
    }
}

fn as_header(value: &Value) -> Result<&str, String> {
    value.as_str().ok_or_else(|| {
        format!(
            "Header value must be str or bytes, not <class '{}'>",
            python_type(value)
        )
    })
}

fn add(headers: &mut HeaderMap, name: &str, value: &str) -> Result<(), String> {
    let (name, value) = checked_header(name, value)?;
    headers
        .try_insert(name, value)
        .map_err(|_| NETWORK_FAILURE)?;
    Ok(())
}

/// `**custom_headers` after the provider's own header: a same-named custom
/// header replaces the provider value, exactly like the source dict update.
fn set(headers: &mut HeaderMap, name: &str, value: &str) -> Result<(), String> {
    let (name, value) = checked_header(name, value)?;
    headers.insert(name, value);
    Ok(())
}

fn checked_header(name: &str, value: &str) -> Result<(HeaderName, HeaderValue), String> {
    let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| NETWORK_FAILURE)?;
    // Let the transport derive authority and wire framing from the URL.
    if matches!(
        name.as_str(),
        "host"
            | "connection"
            | "content-length"
            | "transfer-encoding"
            | "proxy-authorization"
            | "proxy-connection"
            | "upgrade"
            | "te"
            | "trailer"
    ) || !value.is_ascii()
    {
        return Err(NETWORK_FAILURE.into());
    }
    let mut value = HeaderValue::from_str(value).map_err(|_| NETWORK_FAILURE)?;
    value.set_sensitive(true);
    Ok((name, value))
}

pub(super) fn prepare(provider: Provider, input: &Value) -> Result<(Url, HeaderMap), String> {
    let base = &input["base_url"];
    if super::python_truthy(base) && !base.is_string() {
        return Err(NETWORK_FAILURE.into());
    }
    let mut url = address(provider, base.as_str())?;
    let mut headers = HeaderMap::new();
    add(&mut headers, "accept", "*/*")?;
    let key = &input["api_key"];
    match provider {
        Provider::OpenAi => add(
            &mut headers,
            "authorization",
            &format!("Bearer {}", crate::json_compat::python_str(key)),
        )?,
        Provider::Anthropic => {
            add(&mut headers, "x-api-key", as_header(key)?)?;
            add(&mut headers, "anthropic-version", "2023-06-01")?;
        }
        Provider::Gemini => {
            url.query_pairs_mut()
                .append_pair("key", &crate::json_compat::python_str(key));
        }
    }
    if let Some(custom) = input["custom_headers"].as_object() {
        for (name, value) in custom {
            set(&mut headers, name, as_header(value)?)?;
        }
    }
    Ok((url, headers))
}

pub(super) async fn fetch(
    client: &brz_http::Client,
    provider: Provider,
    input: &Value,
) -> Result<Value, String> {
    let (url, headers) = prepare(provider, input)?;
    let mut response = client
        .endpoint_named(url, "model.discovery")
        .map_err(|_| NETWORK_FAILURE)?
        .get()
        .headers(headers)
        .send_without_slow_log()
        .await
        .map_err(|_| NETWORK_FAILURE)?;
    if !response.status().is_success() {
        return Err(match response.status().as_u16() {
            401 => "API Key authentication failed".into(),
            403 => "Permission denied".into(),
            404 => "API endpoint not found".into(),
            status => format!("HTTP error {status}"),
        });
    }
    if response
        .content_length()
        .is_some_and(|n| n > MAX_BYTES as u64)
    {
        return Err(NETWORK_FAILURE.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK_FAILURE)? {
        if chunk.len() > MAX_BYTES - bytes.len() {
            return Err(NETWORK_FAILURE.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    serde_json::from_slice(bytes).map_err(|e| {
        crate::json_decode_error::describe(&String::from_utf8_lossy(bytes), &e).to_string()
    })
}
