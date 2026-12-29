// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Optional HTTP deployment provider for cloud sandbox restarts.
use super::{DeviceType, owned_active_device, provider_type};
use crate::config::optional_env_or_dotenv;
use crate::devices::{CloudRestartFuture, CloudRuntimeFeatures, NoCloudRuntimeFeatures};
use crate::http_compat::FastApiError;
use anyhow::{Context, Result, ensure};
use brz_http_server::StatusCode;
use std::{sync::Arc, time::Duration};
use url::Url;

struct SandboxRestart {
    base: Url,
    token: Option<String>,
    client: brz_http::Client,
}

pub fn from_env() -> Result<Arc<dyn CloudRuntimeFeatures>> {
    let Some(raw) = optional_env_or_dotenv("CLOUD_DEVICE_RESTART_BASE_URL") else {
        return Ok(Arc::new(NoCloudRuntimeFeatures));
    };
    let token = optional_env_or_dotenv("CLOUD_DEVICE_RESTART_TOKEN");
    let base = provider_url(&raw, token.is_some())?;
    let client = brz_http::Client::builder()
        .timeout(Duration::from_secs(5))
        .configure(|builder| builder.redirect(brz_http::reqwest::redirect::Policy::none()))
        .build()
        .context("could not initialize the cloud device restart client")?;
    Ok(Arc::new(SandboxRestart {
        base,
        token,
        client,
    }))
}

fn provider_url(raw: &str, authenticated: bool) -> Result<Url> {
    let url = Url::parse(raw).context("invalid CLOUD_DEVICE_RESTART_BASE_URL")?;
    let loopback = matches!(url.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
        || matches!(url.host(), Some(url::Host::Ipv6(ip)) if ip.is_loopback());
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && ((url.scheme() == "https" && authenticated)
                || (loopback && matches!(url.scheme(), "http" | "https"))),
        "cloud device restart requires an HTTPS endpoint and CLOUD_DEVICE_RESTART_TOKEN outside loopback"
    );
    Ok(url)
}

fn restart_url(base: &Url, sandbox: &str) -> Result<Url, FastApiError> {
    if sandbox.trim().is_empty() || matches!(sandbox, "." | "..") {
        return Err(FastApiError::detail(
            StatusCode::BAD_GATEWAY,
            "Device has no sandbox",
        ));
    }
    let mut url = base.clone();
    url.path_segments_mut()
        .map_err(|_| FastApiError::internal())?
        .pop_if_empty()
        .extend(["sandboxes", sandbox, "restart"]);
    Ok(url)
}

impl CloudRuntimeFeatures for SandboxRestart {
    fn restart_configured(&self) -> bool {
        true
    }

    fn restart_cloud_upgrade<'a>(
        &'a self,
        mysql: &'a brz_mysql::MysqlService,
        owner: i64,
        name: &'a str,
    ) -> CloudRestartFuture<'a> {
        Box::pin(async move {
            let device = owned_active_device(mysql, owner, name)
                .await?
                .filter(|device| matches!(provider_type(device), Ok(DeviceType::Cloud)))
                .ok_or_else(|| FastApiError::not_found("Device not found or access denied"))?;
            let sandbox = device.json["spec"]["cloudConfig"]["sandboxId"]
                .as_str()
                .unwrap_or_default();
            let url = restart_url(&self.base, sandbox)?;
            let mut request = self
                .client
                .post(url.as_str())
                .map_err(|_| FastApiError::internal())?
                .header("X-Device-Owner-Id", owner.to_string());
            if let Some(token) = &self.token {
                request = request.header("Authorization", format!("Bearer {token}"));
            }
            if !request
                .send()
                .await
                .is_ok_and(|response| response.status().is_success())
            {
                return Err(FastApiError::detail(
                    StatusCode::BAD_GATEWAY,
                    "Cloud sandbox restart failed",
                ));
            }
            Ok("Cloud sandbox restart accepted")
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restart_targets_one_sandbox_on_the_configured_provider() {
        let base = provider_url("http://127.0.0.1:5050/v1/", false).unwrap();
        let url = restart_url(&base, "tenant/a?x#y").unwrap();
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:5050/v1/sandboxes/tenant%2Fa%3Fx%23y/restart"
        );
        for id in ["", ".", ".."] {
            assert!(restart_url(&base, id).is_err());
        }
    }

    #[test]
    fn remote_provider_requires_tls_and_authentication() {
        assert!(provider_url("http://provider.example", true).is_err());
        assert!(provider_url("https://provider.example", false).is_err());
        assert!(provider_url("https://provider.example", true).is_ok());
    }
}
