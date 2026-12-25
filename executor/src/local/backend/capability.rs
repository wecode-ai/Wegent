// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{future::Future, path::Path, pin::Pin};

use reqwest::Url;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    agents::wework_codex_home,
    local::{
        capabilities::{
            default_manifest_path, CapabilityPackageProvider, CapabilitySyncError,
            CapabilitySyncHandler, GlobalCapabilityReporter, ManagedCapabilityManifest,
            SkillSyncSpec,
        },
        plugin_import::PluginAccountScope,
        plugin_recovery::default_plugin_store,
    },
    services::workbench::stage_skill_archive,
};

use super::LocalBackendConfig;

pub(super) async fn verified_capability_scope<'a>(
    cached: &'a tokio::sync::OnceCell<PluginAccountScope>,
    config: &LocalBackendConfig,
) -> Result<&'a PluginAccountScope, String> {
    cached
        .get_or_try_init(|| async {
            let account = capability_sync_account(config).await?;
            PluginAccountScope::new(config.backend_url.as_str(), account)
        })
        .await
}

pub(super) async fn capability_sync_account(config: &LocalBackendConfig) -> Result<i64, String> {
    if !config.auth_token.starts_with("wg-") {
        let (_, account) = probe_account_capabilities(
            &config.backend_url,
            &config.auth_token,
            &config.runtime_instance_id,
        )
        .await?;
        return Ok(account);
    }

    let url = crate::agents::runtime_capabilities::api_url(
        &config.backend_url,
        "/api/devices/runtime-owner",
    )?;
    let response = crate::agents::backend_url::backend_http_client()?
        .get(url)
        .bearer_auth(&config.auth_token)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| "Device account lookup unavailable".to_owned())?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|value| value["detail"].as_str().map(str::to_owned))
            .filter(|detail| !detail.trim().is_empty());
        return Err(detail.unwrap_or_else(|| format!("Device account lookup returned {status}")));
    }
    let owner = response
        .json::<Value>()
        .await
        .map_err(|_| format!("Invalid device account response ({status})"))?;
    owner["id"]
        .as_i64()
        .filter(|id| *id > 0)
        .ok_or_else(|| "Device account lookup returned no owner".to_owned())
}

pub(super) async fn probe_account_capabilities(
    backend_url: &str,
    auth_token: &str,
    instance: &str,
) -> Result<(Value, i64), String> {
    let response = crate::agents::backend_url::backend_http_client()
        .map_err(|_| "plugin_local_http_unavailable".to_owned())?
        .post(format!(
            "{}/api/plugins/local-sync",
            backend_url.trim_end_matches('/')
        ))
        .bearer_auth(auth_token)
        .json(&json!({"protocolVersion":1,"instanceId":instance,"probeOnly":true}))
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| "plugin_local_http_unavailable".to_owned())?;
    let status = response.status();
    if status.as_u16() == 404 {
        return Err("plugin_local_sync_unsupported".to_owned());
    }
    let capabilities = response
        .json::<Value>()
        .await
        .map_err(|_| "plugin_local_invalid_response".to_owned())?;
    if !status.is_success() {
        return Err(capabilities["detail"]
            .as_str()
            .unwrap_or("plugin_local_http_failed")
            .to_owned());
    }
    let account = authenticated_account_id(&capabilities).map_err(str::to_owned)?;
    Ok((capabilities, account))
}

fn authenticated_account_id(capabilities: &Value) -> Result<i64, &'static str> {
    if capabilities["protocolVersion"] != 1 || capabilities["contractRevision"] != 3 {
        return Err("plugin_local_sync_unsupported");
    }
    capabilities["accountId"]
        .as_i64()
        .filter(|id| *id > 0)
        .ok_or("plugin_local_invalid_response")
}

pub trait CapabilityReportProvider: Send + Sync + 'static {
    fn build_report(&self) -> Value;
}

pub trait CapabilitySyncRpcHandler: Send + Sync + 'static {
    fn invalidate_connection(&self) {}
    fn bind_account_scope(&self, _backend_url: &str, _user_id: i64) -> Result<(), String> {
        Ok(())
    }
    fn healthy_plugin_revision(&self, _device_id: &str) -> Option<u64> {
        None
    }
    fn local_plugin_digest(&self) -> Option<String> {
        None
    }
    fn local_plugin_revision(&self) -> Option<String> {
        None
    }
    fn handle_sync_capabilities<'a>(
        &'a self,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Value> + Send + 'a>>;
}

pub(super) struct DefaultCapabilityReporter {
    reporter: GlobalCapabilityReporter,
}

impl DefaultCapabilityReporter {
    pub(super) fn new() -> Self {
        let codex_home = wework_codex_home();
        Self {
            reporter: GlobalCapabilityReporter::new(
                codex_home.join("skills"),
                codex_home.join("plugins"),
                ManagedCapabilityManifest::new(default_manifest_path()),
            ),
        }
    }
}

impl CapabilityReportProvider for DefaultCapabilityReporter {
    fn build_report(&self) -> Value {
        self.reporter
            .build_report(true)
            .unwrap_or_else(|_| empty_capability_report())
    }
}

impl<P> CapabilitySyncRpcHandler for CapabilitySyncHandler<P>
where
    P: CapabilityPackageProvider + Send + Sync + 'static,
{
    fn bind_account_scope(&self, backend_url: &str, user_id: i64) -> Result<(), String> {
        CapabilitySyncHandler::bind_account_scope(self, backend_url, user_id)
            .map_err(|error| error.to_string())
    }
    fn invalidate_connection(&self) {
        CapabilitySyncHandler::invalidate_connection(self);
    }
    fn healthy_plugin_revision(&self, device_id: &str) -> Option<u64> {
        CapabilitySyncHandler::healthy_plugin_revision(self, device_id)
    }
    fn local_plugin_digest(&self) -> Option<String> {
        CapabilitySyncHandler::local_plugin_digest(self).ok()
    }
    fn local_plugin_revision(&self) -> Option<String> {
        CapabilitySyncHandler::local_plugin_revision(self).ok()
    }

    fn handle_sync_capabilities<'a>(
        &'a self,
        payload: Value,
    ) -> Pin<Box<dyn Future<Output = Value> + Send + 'a>> {
        Box::pin(async move {
            // Ordered sync records intents before taking its own publication lease.
            drop(crate::services::capability_activation::begin_execution().await);
            self.apply_sync(payload).await.unwrap_or_else(|error| {
                json!({
                    "success": false,
                    "error": error.to_string(),
                })
            })
        })
    }
}

pub(super) fn default_capability_sync_handler(
    config: &LocalBackendConfig,
) -> CapabilitySyncHandler<HttpPackageProvider> {
    let store = default_plugin_store();
    let scope = config.authenticated_user_id.and_then(|user_id| {
        crate::local::plugin_import::PluginAccountScope::new(&config.backend_url, user_id).ok()
    });
    let store = match scope {
        Some(scope) => store.with_account_scope(scope),
        None => store,
    };
    CapabilitySyncHandler::with_package_provider(
        config.auth_token.clone(),
        store,
        HttpPackageProvider::new(config.backend_url.clone(), config.auth_token.clone()),
        std::sync::Arc::new(crate::agents::CodexSkillConfigurationReloader),
    )
}

#[derive(Clone)]
pub struct HttpPackageProvider {
    backend_url: String,
    auth_token: String,
    client: reqwest::Client,
}

impl HttpPackageProvider {
    pub fn new(backend_url: impl Into<String>, auth_token: impl Into<String>) -> Self {
        Self {
            backend_url: backend_url.into().trim_end_matches('/').to_owned(),
            auth_token: auth_token.into(),
            client: reqwest::Client::new(),
        }
    }

    async fn get_bytes(&self, path: &str) -> Result<Vec<u8>, CapabilitySyncError> {
        let url = self.resolve_backend_url(path)?;
        let backend = parse_url_with_trailing_slash(&self.backend_url)?;
        let should_send_backend_auth = same_origin(&backend, &url);
        let auth_token = self.auth_token.trim();
        let send = || {
            let request = self.client.get(url.clone());
            if should_send_backend_auth && !auth_token.is_empty() {
                request.bearer_auth(auth_token).send()
            } else {
                request.send()
            }
        };
        let response = match send().await {
            // A GET that lost the connection before headers can be replayed.
            Err(error) if error.is_request() && !error.is_timeout() && !error.is_connect() => {
                send().await
            }
            result => result,
        };
        let response = response.map_err(|error| {
            CapabilitySyncError::invalid_payload(format!(
                "Capability package download failed: {}",
                transport_error_details(&error)
            ))
        })?;
        let status = response.status();
        if !status.is_success() {
            return Err(CapabilitySyncError::invalid_payload(format!(
                "Capability package download failed with HTTP {status}"
            )));
        }
        response
            .bytes()
            .await
            .map(|bytes| bytes.to_vec())
            .map_err(|error| {
                CapabilitySyncError::invalid_payload(format!(
                    "Capability package read failed: {}",
                    transport_error_details(&error)
                ))
            })
    }

    fn resolve_backend_url(&self, path: &str) -> Result<Url, CapabilitySyncError> {
        let backend = parse_url_with_trailing_slash(&self.backend_url)?;
        let url = if path.starts_with("http://") || path.starts_with("https://") {
            Url::parse(path).map_err(|error| {
                CapabilitySyncError::invalid_payload(format!("Invalid capability URL: {error}"))
            })?
        } else {
            backend
                .join(path.trim_start_matches('/'))
                .map_err(|error| {
                    CapabilitySyncError::invalid_payload(format!(
                        "Invalid capability path: {error}"
                    ))
                })?
        };
        Ok(url)
    }
}

fn transport_error_details(error: &reqwest::Error) -> String {
    format!(
        "timeout={} connect={} request={} body={} decode={} redirect={} {}",
        error.is_timeout(),
        error.is_connect(),
        error.is_request(),
        error.is_body(),
        error.is_decode(),
        error.is_redirect(),
        transport_io_details(error),
    )
}

fn transport_io_details(error: &(dyn std::error::Error + 'static)) -> String {
    let mut source = Some(error);
    while let Some(error) = source {
        if let Some(error) = error.downcast_ref::<std::io::Error>() {
            // Never format peer-controlled messages, URLs, or nested Debug data.
            return format!(
                "io_kind={:?} os_code={:?}",
                error.kind(),
                error.raw_os_error()
            );
        }
        source = error.source();
    }
    "io_kind=None os_code=None".to_owned()
}

impl CapabilityPackageProvider for HttpPackageProvider {
    fn download_skill<'a>(
        &'a self,
        spec: &'a SkillSyncSpec,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, CapabilitySyncError>> + Send + 'a>> {
        Box::pin(async move { self.get_bytes(&skill_download_path(spec)?).await })
    }

    fn stage_skill<'a>(
        &'a self,
        spec: &'a SkillSyncSpec,
        target: &'a Path,
    ) -> Pin<Box<dyn Future<Output = Result<(), CapabilitySyncError>> + Send + 'a>> {
        Box::pin(async move {
            let package = self.get_bytes(&skill_download_path(spec)?).await?;
            stage_skill_archive(&package, target, spec.content_hash.as_deref())
                .map_err(CapabilitySyncError::invalid_payload)
        })
    }

    fn download_plugin<'a>(
        &'a self,
        download_path: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, CapabilitySyncError>> + Send + 'a>> {
        Box::pin(async move { self.get_bytes(download_path).await })
    }
}

fn parse_url_with_trailing_slash(value: &str) -> Result<Url, CapabilitySyncError> {
    let value = format!("{}/", value.trim_end_matches('/'));
    Url::parse(&value).map_err(|error| {
        CapabilitySyncError::invalid_payload(format!("Invalid backend URL: {error}"))
    })
}

fn same_origin(left: &Url, right: &Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
}

fn skill_download_path(spec: &SkillSyncSpec) -> Result<String, CapabilitySyncError> {
    let mut url = Url::parse("http://wegent.local").map_err(|error| {
        CapabilitySyncError::invalid_payload(format!("Invalid skill download URL: {error}"))
    })?;
    url.set_path(&format!("/api/v1/kinds/skills/{}/download", spec.skill_id));
    url.query_pairs_mut()
        .append_pair("namespace", &spec.namespace);
    let mut path = url.path().to_owned();
    if let Some(query) = url.query() {
        path.push('?');
        path.push_str(query);
    }
    Ok(path)
}

fn empty_capability_report() -> Value {
    let details = json!({
        "skills": [],
        "plugins": [],
        "mcps": [],
    });
    json!({
        "revision": 0,
        "digest": canonical_digest(&details),
        "full": true,
        "skills": [],
        "plugins": [],
        "mcps": [],
        "last_sync_at": null,
    })
}

fn canonical_digest(value: &Value) -> String {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    let digest = Sha256::digest(bytes);
    let mut output = String::with_capacity("sha256:".len() + digest.len() * 2);
    output.push_str("sha256:");
    for byte in digest {
        output.push_str(&format!("{byte:02x}"));
    }
    output
}

#[cfg(test)]
mod download_error_tests {
    use super::{transport_io_details, HttpPackageProvider};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        time::Duration,
    };

    #[tokio::test]
    async fn package_get_retries_when_the_connection_closes_before_headers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut buffer = [0; 4096];
            let (mut first, _) = listener.accept().await.unwrap();
            assert!(first.read(&mut buffer).await.unwrap() > 0);
            drop(first);
            let (mut second, _) = listener.accept().await.unwrap();
            assert!(second.read(&mut buffer).await.unwrap() > 0);
            second
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\npackage",
                )
                .await
                .unwrap();
        });
        let mut provider = HttpPackageProvider::new(format!("http://{address}"), "");
        provider.client = reqwest::Client::builder().no_proxy().build().unwrap();
        let bytes =
            tokio::time::timeout(Duration::from_secs(3), provider.get_bytes("/package.zip"))
                .await
                .unwrap()
                .unwrap();
        server.await.unwrap();
        assert_eq!(bytes, b"package");
    }

    #[tokio::test]
    async fn download_error_retains_transport_cause_without_signed_url_or_auth() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            tokio::time::timeout(Duration::from_secs(3), async move {
                for _ in 0..2 {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let mut buffer = [0; 4096];
                    assert!(stream.read(&mut buffer).await.unwrap() > 0);
                    // Close before response headers to reproduce a transport-level failure.
                }
            })
            .await
            .unwrap();
        });
        let mut provider = HttpPackageProvider::new(format!("http://{address}"), "backend-secret");
        provider.client = reqwest::Client::builder().no_proxy().build().unwrap();
        let error = tokio::time::timeout(
            Duration::from_secs(3),
            provider.get_bytes("/package.zip?signature=private-signature"),
        )
        .await
        .unwrap()
        .unwrap_err()
        .to_string();
        tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
        assert!(error.contains("request=true"), "{error}");
        assert!(!error.contains("private-signature"));
        assert!(!error.contains("backend-secret"));
        assert!(!error.contains("package.zip"));
    }

    #[test]
    fn io_diagnostics_never_include_peer_controlled_messages() {
        let error = std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "https://private.invalid/package?signature=peer-controlled-secret",
        );
        assert_eq!(
            transport_io_details(&error),
            "io_kind=ConnectionReset os_code=None"
        );
    }
}
