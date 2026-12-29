// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Private deployment policy. Only an activated, unchanged manifest may use
//! the private runtime. User grants are additionally bound to an activation.
mod admin;
mod assistant;
pub(crate) mod assistant_store;
mod catalog;
mod live_oauth;
mod releases;
pub(crate) use live_oauth::oauth;

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, LazyLock},
};

use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use crate::{apps_installed::service::ConnectorApp, config, http_compat::FastApiError};

const PREFIX: &str = "piece-v1:";
const CONFIG_ERROR: &str = "Private connector deployment configuration is unavailable";

#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct CredentialField {
    pub key: String,
    pub label: String,
    pub secret: bool,
}

#[derive(Deserialize, Serialize, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct OAuthClient {
    pub client_id: String,
    #[serde(default)]
    client_secret_env: Option<String>,
    #[serde(skip)]
    pub client_secret: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub scope: String,
    pub pkce: bool,
    pub token_auth_method: String,
    #[serde(default)]
    pub authorization_params: BTreeMap<String, String>,
}

#[derive(Deserialize, Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReleaseRef {
    pub digest: String,
    pub piece: String,
    pub version: String,
}

impl ReleaseRef {
    fn valid(&self) -> bool {
        valid_digest(&self.digest)
            && self.version.len() <= 32
            && catalog::valid_version(&self.version)
    }
}

fn valid_digest(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AssistantBinding {
    id: String,
    version: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    changes: BTreeMap<String, assistant::Change>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    titles: BTreeMap<String, String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Profile {
    slug: String,
    piece: String,
    name: String,
    #[serde(default)]
    description: String,
    tools: BTreeSet<String>,
    #[serde(default)]
    keywords: Vec<String>,
    #[serde(default)]
    allowed_roles: Vec<String>,
    #[serde(default)]
    pub fields: Vec<CredentialField>,
    oauth: Option<OAuthClient>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    release: Option<ReleaseRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    assistant: Option<AssistantBinding>,
    #[serde(skip)]
    revision: String,
    #[serde(skip)]
    endpoint: String,
}

impl std::fmt::Debug for Profile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Profile")
            .field("slug", &self.slug)
            .field("release", &self.release)
            .finish_non_exhaustive()
    }
}

impl Profile {
    pub(crate) fn action_path(&self, action: &str) -> Option<String> {
        let version = self
            .release
            .as_ref()
            .map(|r| &r.version)
            .or_else(|| self.assistant.as_ref().map(|a| &a.version))?;
        Some(format!("/{version}/{action}"))
    }

    fn auth_type(&self) -> &'static str {
        if self.oauth.is_some() {
            "oauth2"
        } else if self.fields.is_empty() {
            "none"
        } else {
            "bearer"
        }
    }

    fn prepare(&mut self, base: &str) -> Result<(), ()> {
        if let Some(binding) = &self.assistant
            && (!assistant::valid_id(&binding.id)
                || !crate::personal_credentials::assistant_slug(&self.slug)
                || !catalog::valid_version(&binding.version)
                || self
                    .release
                    .as_ref()
                    .is_some_and(|r| r.version != binding.version)
                || binding
                    .changes
                    .iter()
                    .any(|(tool, change)| !self.tools.contains(tool) || !change.valid())
                || self.oauth.is_some()
                || !self.allowed_roles.is_empty())
        {
            return Err(());
        }
        if !identifier(&self.slug)
            || !self.slug.starts_with("ap-")
            || !identifier(&self.piece)
            || self.name.trim().is_empty()
            || self.tools.is_empty()
            || self.tools.len() > 128
            || self.tools.iter().any(|s| !identifier(s))
            || self.fields.len() > 16
            || (self.oauth.is_some() && !self.fields.is_empty())
            || self.allowed_roles.iter().any(|role| role.trim().is_empty())
        {
            return Err(());
        }
        let mut keys = BTreeSet::new();
        for field in &self.fields {
            if !identifier(&field.key) || field.label.trim().is_empty() || !keys.insert(&field.key)
            {
                return Err(());
            }
        }
        if let Some(client) = &mut self.oauth {
            if self.release.is_some() {
                client.validate_metadata()?;
                if client.client_secret_env.is_some() {
                    return Err(());
                }
            } else {
                client.validate()?;
            }
        }
        self.endpoint = match &self.release {
            None => format!("{base}/v1/pieces/{}", self.piece),
            Some(release) if release.piece == self.piece && release.valid() => {
                format!("{base}/v1/releases/{}", release.digest)
            }
            Some(_) => return Err(()),
        };
        let digest = Sha256::digest(serde_json::to_vec(&(&self.endpoint, &self)).map_err(|_| ())?);
        self.revision = format!("{digest:x}");
        Ok(())
    }
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 80
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn valid_url(raw: &str, runtime: bool) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.query().is_none()
        && (url.scheme() == "https"
            || url.scheme() == "http"
                && (runtime || matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
}

impl OAuthClient {
    fn validate_metadata(&self) -> Result<(), ()> {
        if !valid_url(&self.authorization_endpoint, false)
            || !valid_url(&self.token_endpoint, false)
            || self.client_id.trim().is_empty()
            || self.authorization_params.keys().any(|key| {
                matches!(
                    key.as_str(),
                    "response_type"
                        | "client_id"
                        | "redirect_uri"
                        | "state"
                        | "scope"
                        | "code_challenge"
                        | "code_challenge_method"
                        | "client_secret"
                        | "resource"
                        | "code_verifier"
                )
            })
        {
            return Err(());
        }
        match self.token_auth_method.as_str() {
            "none" if self.pkce && self.client_secret_env.is_none() => Ok(()),
            "client_secret_basic" | "client_secret_post" => Ok(()),
            _ => Err(()),
        }
    }

    fn validate(&mut self) -> Result<(), ()> {
        self.validate_metadata()?;
        match self.token_auth_method.as_str() {
            "none" if self.pkce && self.client_secret_env.is_none() => Ok(()),
            "client_secret_basic" | "client_secret_post" => {
                let key = self.client_secret_env.as_deref().ok_or(())?;
                if !identifier(key) || !key.starts_with("PIECE_OAUTH_") {
                    return Err(());
                }
                self.client_secret = config::env_or_dotenv(key)
                    .filter(|v| !v.trim().is_empty())
                    .ok_or(())?;
                Ok(())
            }
            _ => Err(()),
        }
    }
}

struct Deployment {
    profiles: BTreeMap<String, Profile>,
    reserved: BTreeSet<String>,
    base: String,
    key: String,
}

impl Deployment {
    fn load() -> Result<Self, ()> {
        let path = config::env_or_dotenv("WEGENT_PIECE_PROFILES_FILE");
        let base = config::env_or_dotenv("PIECE_RUNTIME_URL");
        if path.is_none() && base.is_none() {
            return Ok(Self {
                profiles: BTreeMap::new(),
                reserved: BTreeSet::new(),
                base: String::new(),
                key: String::new(),
            });
        }
        let base = base.ok_or(())?;
        let key = config::env_or_dotenv("PIECE_RUNTIME_KEY").ok_or(())?;
        if !valid_url(&base, true)
            || !(32..=256).contains(&key.len())
            || !key.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(());
        }
        let base = base.trim_end_matches('/').to_owned();
        let profiles = match path {
            Some(path) => Self::parse(&std::fs::read(path).map_err(|_| ())?, &base)?,
            None => BTreeMap::new(),
        };
        let reserved = profiles
            .keys()
            .map(|slug| slug.to_ascii_lowercase())
            .collect();
        Ok(Self {
            profiles,
            reserved,
            base,
            key,
        })
    }

    fn parse(file: &[u8], base: &str) -> Result<BTreeMap<String, Profile>, ()> {
        let entries: Vec<serde_json::Value> = serde_json::from_slice(file).map_err(|_| ())?;
        let mut seen = BTreeMap::new();
        let mut profiles = BTreeMap::new();
        for (index, entry) in entries.into_iter().enumerate() {
            // MySQL catalog names compare case-insensitively. An ambiguous
            // identifier must never select a profile by configuration order.
            if let Some(slug) = entry["slug"].as_str() {
                let canonical = slug.to_ascii_lowercase();
                if let Some(first) = seen.insert(canonical, slug.to_owned()) {
                    profiles.remove(&first);
                    tracing::error!(index, "Duplicate private connector profile disabled");
                    continue;
                }
            }
            let valid = serde_json::from_value::<Profile>(entry)
                .ok()
                .filter(|p| {
                    p.release.is_none()
                        && p.assistant.is_none()
                        && !crate::personal_credentials::assistant_slug(
                            &p.slug.to_ascii_lowercase(),
                        )
                })
                .and_then(|mut profile| {
                    profile.prepare(base).ok()?;
                    Some(profile)
                });
            if let Some(profile) = valid {
                profiles.insert(profile.slug.clone(), profile);
            } else {
                // Never include the invalid config, secret, or parser error.
                tracing::error!(index, "Invalid private connector profile disabled");
            }
        }
        Ok(profiles)
    }
}

static DEPLOYMENT: LazyLock<Result<Deployment, ()>> = LazyLock::new(|| {
    Deployment::load()
        .inspect_err(|_| tracing::error!("Cannot load private connector deployment settings"))
});

fn deployment() -> Result<&'static Deployment, FastApiError> {
    DEPLOYMENT
        .as_ref()
        .map_err(|_| FastApiError::detail(StatusCode::SERVICE_UNAVAILABLE, CONFIG_ERROR))
}

pub(crate) fn managed(app: &ConnectorApp) -> bool {
    app.oauth_epoch.starts_with(PREFIX)
}

pub(crate) fn reserved(slug: &str) -> bool {
    let canonical = slug.to_ascii_lowercase();
    crate::personal_credentials::assistant_slug(&canonical)
        || deployment().is_ok_and(|service| service.reserved.contains(&canonical))
}

fn active_profile(slug: &str, epoch: &str) -> Option<&'static Profile> {
    let (revision, activation) = epoch.strip_prefix(PREFIX)?.split_once(':')?;
    let profile = deployment().ok()?.profiles.get(slug)?;
    (profile.revision == revision && !activation.is_empty()).then_some(profile)
}

/// Imported profiles travel with the application row. Never trust a persisted
/// endpoint or resolve a deployment secret from a database field.
pub(crate) fn snapshot(value: &brz_json::OpaqueJson, kind: &str) -> Option<Arc<Profile>> {
    let service = deployment().ok()?;
    let mut profile = value.project::<Profile>()?;
    let private = kind == "AssistantConnectorApp";
    if service.base.is_empty()
        || private != profile.assistant.is_some()
        || (!private && profile.release.is_none())
    {
        return None;
    }
    profile.prepare(&service.base).ok()?;
    Some(Arc::new(profile))
}

pub(crate) fn assistant_id(app: &ConnectorApp) -> Option<&str> {
    Some(&app.imported.as_ref()?.assistant.as_ref()?.id)
}

pub(crate) fn binding(app: &ConnectorApp) -> Option<&Profile> {
    let profile = match app.imported.as_deref() {
        Some(profile) => {
            let (revision, activation) = app.oauth_epoch.strip_prefix(PREFIX)?.split_once(':')?;
            if profile.slug != app.slug || revision != profile.revision || activation.is_empty() {
                return None;
            }
            profile
        }
        None => active_profile(&app.slug, &app.oauth_epoch)?,
    };
    (app.enabled
        && app.transport == "http"
        && app.mcp_url == profile.endpoint
        && app.auth_type == profile.auth_type()
        && app.allowed_roles == profile.allowed_roles
        && app.visibility
            == if profile.allowed_roles.is_empty() {
                "all"
            } else {
                "roles"
            }
        && app.tool_allowlist.iter().eq(profile.tools.iter()))
    .then_some(profile)
}

/// Share transport connections, never request headers or session state.
/// No redirects, environment proxies or implicit retries for secret-bearing RPCs.
pub(crate) fn runtime_client() -> Result<brz_http::Client, ()> {
    use brz_http::reqwest::{redirect, retry};
    use std::time::Duration;
    static CLIENT: LazyLock<Result<brz_http::Client, ()>> = LazyLock::new(|| {
        // A runtime response can include the full upstream action latency.
        let deadline = Duration::from_secs(30);
        brz_http::Client::builder()
            .connect_timeout(Duration::from_secs(4))
            .read_timeout(deadline)
            .timeout(deadline)
            // Stay below the 5s keep-alive advertised by the Node runtime and installer.
            // Racing a socket close can fail a tool call that we must not replay.
            .pool_idle_timeout(Duration::from_secs(4))
            .pool_max_idle_per_host(16)
            .configure(|client| {
                client
                    .no_proxy()
                    .redirect(redirect::Policy::none())
                    .retry(retry::never())
            })
            .build()
            .map_err(|_| ())
    });
    CLIENT.clone()
}

pub(crate) fn runtime_key(app: &ConnectorApp, name: &str) -> Option<&'static str> {
    let profile = binding(app)?;
    if !profile.tools.contains(name) {
        return None;
    }
    Some(&deployment().ok()?.key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn runtime_waits_for_an_upstream_action_before_the_first_byte() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/action", listener.local_addr().unwrap());
        let server = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut lines = BufReader::new(&mut stream).lines();
            while let Some(line) = lines.next_line().await.unwrap() {
                if line.is_empty() {
                    break;
                }
            }
            // Simulate provider latency beyond the HTTP library's default 400 ms read limit.
            tokio::time::sleep(std::time::Duration::from_millis(650)).await;
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        };
        let client = runtime_client().unwrap();
        let request = client.get(url).unwrap().send();
        let ((), response) = tokio::join!(server, request);
        assert!(response.unwrap().status().is_success());
    }

    #[test]
    fn invalid_or_ambiguous_profiles_cannot_disable_an_unrelated_app() {
        let file = br#"[
           {"slug":"ap-math","piece":"math-helper","name":"Math","tools":["addition_math"]},
           {"slug":"ap-chat","piece":"slack","name":"Chat","tools":["get_channel"]},
           {"slug":"ap-CHAT","piece":"slack","name":"Other","tools":["get_channel"]},
           {"slug":"ap-invalid","piece":"github","name":"Invalid","tools":[]},
           {"slug":"ap-oauth","piece":"gitlab","name":"GitLab","tools":["get_current_user"],
             "oauth":{"client_secret":"must not be in the file"}}
        ]"#;
        let profiles = Deployment::parse(file, "http://runtime").unwrap();
        assert_eq!(profiles.keys().collect::<Vec<_>>(), ["ap-math"]);
        let mut edited = Deployment::parse(file, "http://other").unwrap();
        let other = edited.remove("ap-math").unwrap();
        assert_ne!(other.revision, profiles["ap-math"].revision);
    }
}
