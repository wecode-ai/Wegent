// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The shared installer transport keeps publishing restricted to administrators.
//! Only the existing import flow can grant access to an administrative release.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use url::Host;

use super::{AuthType, Summary, label, text, valid_digest, valid_identity, valid_key};
use crate::{
    admin_connector_apps::handler::ensure_admin,
    apps_installed::http_tools,
    auth::SessionUser,
    config,
    http_compat::FastApiError,
    profiles::{deployment, runtime_client, valid_url},
};

const PACKAGE_PREFIX: &str = "@activepieces/piece-";

#[brz_http_server::post("/api/admin/connector-marketplace/search")]
async fn search(#[auth] admin: SessionUser, body: &[u8]) -> Result<Page, FastApiError> {
    submit::<Search>(&admin, body).await
}

#[brz_http_server::post("/api/admin/connector-marketplace/install")]
async fn install(#[auth] admin: SessionUser, body: &[u8]) -> Result<Installed, FastApiError> {
    submit::<Install>(&admin, body).await
}

#[brz_http_server::post("/api/admin/connector-marketplace/publish")]
async fn publish(#[auth] admin: SessionUser, body: &[u8]) -> Result<Summary, FastApiError> {
    submit::<Publish>(&admin, body).await
}

pub(in crate::profiles) trait Operation: DeserializeOwned + Serialize {
    const PATH: &'static str;
    type Reply: DeserializeOwned;

    fn valid(&self) -> bool;
    fn accepts(&self, reply: &Self::Reply) -> bool;
}

fn parse<T: Operation>(body: &[u8]) -> Result<T, FastApiError> {
    if body.len() <= 128 * 1024
        && let Ok(request) = serde_json::from_slice::<T>(body)
        && request.valid()
    {
        return Ok(request);
    }
    Err(failure(StatusCode::UNPROCESSABLE_ENTITY))
}

async fn submit<T: Operation>(admin: &SessionUser, body: &[u8]) -> Result<T::Reply, FastApiError> {
    ensure_admin(admin)?;
    let request = parse::<T>(body)?;
    send_validated(&request).await
}

pub(in crate::profiles) async fn send<T: Operation>(request: &T) -> Result<T::Reply, FastApiError> {
    if !request.valid() {
        return Err(failure(StatusCode::UNPROCESSABLE_ENTITY));
    }
    send_validated(request).await
}

async fn send_validated<T: Operation>(request: &T) -> Result<T::Reply, FastApiError> {
    // Invalid or missing installer settings must not disable an existing runtime.
    static INSTALLER: LazyLock<Option<String>> = LazyLock::new(|| {
        config::env_or_dotenv("PIECE_INSTALLER_URL").filter(|url| valid_url(url, true))
    });
    let service = deployment()?;
    let Some(base) = INSTALLER.as_deref().filter(|_| !service.key.is_empty()) else {
        return Err(FastApiError::detail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Connector installer is not configured",
        ));
    };
    forward(base, &service.key, request).await
}

async fn forward<T: Operation>(
    base: &str,
    key: &str,
    request: &T,
) -> Result<T::Reply, FastApiError> {
    let endpoint = format!("{}/v1/marketplace/{}", base.trim_end_matches('/'), T::PATH);
    let unavailable = || failure(StatusCode::SERVICE_UNAVAILABLE);
    let invalid = || failure(StatusCode::BAD_GATEWAY);
    let response = runtime_client()
        .map_err(|_| unavailable())?
        .post(&endpoint)
        .map_err(|_| unavailable())?
        .header("x-wegent-runtime-key", key)
        .json(request)
        .send()
        .await
        .map_err(|_| unavailable())?;
    if !response.status().is_success() {
        return Err(failure(response.status()));
    }
    let bytes = http_tools::read_bounded_body(response)
        .await
        .map_err(|_| invalid())?;
    let reply = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if !request.accepts(&reply) {
        return Err(invalid());
    }
    Ok(reply)
}

// Never reflect upstream diagnostics, package contents or deployment details.
fn failure(status: StatusCode) -> FastApiError {
    let message = match status {
        StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => "Invalid connector selection",
        StatusCode::CONFLICT => "Connector package changed. Refresh and try again.",
        StatusCode::TOO_MANY_REQUESTS => "Connector installer is busy",
        StatusCode::INSUFFICIENT_STORAGE => "Connector storage is full",
        StatusCode::SERVICE_UNAVAILABLE => "Connector installer is unavailable",
        _ => return FastApiError::detail(StatusCode::BAD_GATEWAY, "Connector verification failed"),
    };
    FastApiError::detail(status, message)
}

fn valid_package(package: &str, version: &str) -> bool {
    // Some official entries lack the piece- prefix. Keep them discoverable
    // so the installer can report unsupported bundles without losing a page.
    package
        .strip_prefix("@activepieces/")
        .is_some_and(|name| valid_identity(name, version, 83))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Search {
    query: String,
    offset: u32,
    installed: bool,
}

#[derive(Deserialize, Serialize)]
struct Page {
    total: u32,
    items: Vec<Item>,
}

#[derive(Deserialize, Serialize)]
struct Item {
    package: String,
    version: String,
    name: String,
    description: String,
    installed: bool,
}

impl Operation for Search {
    const PATH: &'static str = "search";
    type Reply = Page;

    fn valid(&self) -> bool {
        text(&self.query, 100)
    }

    fn accepts(&self, page: &Page) -> bool {
        page.items.len() <= 20
            && page.items.len() <= page.total.saturating_sub(self.offset) as usize
            && page.items.iter().all(|item| {
                (!self.installed || item.installed)
                    && valid_package(&item.package, &item.version)
                    && label(&item.name)
                    && text(&item.description, 512)
            })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Install {
    package: String,
    version: String,
}

#[derive(Deserialize, Serialize)]
struct Installed {
    package: String,
    version: String,
    name: String,
    sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    problem: Option<Problem>,
    auth: Vec<Auth>,
    actions: Vec<Action>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Problem {
    UnsupportedBundle,
    NoActions,
    UnsupportedAuth,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Auth {
    #[serde(rename = "type")]
    kind: String,
    display_name: String,
}

impl Auth {
    fn valid(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "SECRET_TEXT" | "BASIC_AUTH" | "CUSTOM_AUTH" | "OAUTH2"
        ) && label(&self.display_name)
    }
}

#[derive(Deserialize, Serialize)]
struct Action {
    name: String,
    display_name: String,
    description: String,
    require_auth: bool,
    outputs: Vec<String>,
}

impl Operation for Install {
    const PATH: &'static str = "install";
    type Reply = Installed;

    fn valid(&self) -> bool {
        valid_package(&self.package, &self.version)
    }

    fn accepts(&self, item: &Installed) -> bool {
        if item.package != self.package || item.version != self.version || !label(&item.name) {
            return false;
        }
        // An unsupported package has no persisted bytes or publishable actions.
        if item.problem.is_some() {
            return item.sha256.is_empty() && item.actions.is_empty() && item.auth.is_empty();
        }
        let mut names = BTreeSet::new();
        valid_digest(&item.sha256)
            && item.auth.iter().all(Auth::valid)
            && !item.actions.is_empty()
            && item.actions.iter().all(|action| {
                valid_key(&action.name)
                    && names.insert(&action.name)
                    && (!action.require_auth || !item.auth.is_empty())
                    && label(&action.display_name)
                    && text(&action.description, 2048)
                    && action.outputs.iter().all(|key| valid_key(key))
            })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Publish {
    package: String,
    version: String,
    sha256: String,
    tools: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    auth: Option<Auth>,
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    method: Option<String>,
    outputs: BTreeMap<String, Vec<String>>,
}

// Mirror the publisher's exact hostname policy, including non-canonical IPv4.
fn valid_host(host: &str) -> bool {
    host.len() <= 253
        && host.contains('.')
        && host.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
        && matches!(Host::parse(host), Ok(Host::Domain(name)) if name == host)
}

fn selection(keys: &[String]) -> Option<BTreeSet<&str>> {
    if !(1..=128).contains(&keys.len()) {
        return None;
    }
    let mut names = BTreeSet::new();
    for key in keys {
        if !valid_key(key) || !names.insert(key.as_str()) {
            return None;
        }
    }
    Some(names)
}

impl Operation for Publish {
    const PATH: &'static str = "publish";
    type Reply = Summary;

    fn valid(&self) -> bool {
        let Some(tools) = selection(&self.tools) else {
            return false;
        };
        let destination = match &self.host {
            // Local actions can return scalars or a projection of an object.
            None => self.method.is_none() && self.auth.is_none(),
            Some(host) => {
                valid_host(host)
                    && matches!(self.method.as_deref(), None | Some("GET" | "POST"))
                    && self.auth.as_ref().is_none_or(Auth::valid)
                    && self.outputs.len() == tools.len()
            }
        };
        destination
            && self
                .package
                .strip_prefix(PACKAGE_PREFIX)
                .is_some_and(|piece| valid_identity(piece, &self.version, 77))
            && valid_digest(&self.sha256)
            && self
                .outputs
                .iter()
                .all(|(name, fields)| tools.contains(name.as_str()) && selection(fields).is_some())
    }

    fn accepts(&self, reply: &Summary) -> bool {
        reply.metadata.valid(&reply.version, reply.tool_count)
            && self.package.strip_prefix(PACKAGE_PREFIX) == Some(reply.metadata.piece.as_str())
            && reply.version == self.version
            && reply.tool_count == self.tools.len()
            && matches!(
                (&reply.auth_type, self.auth.is_some()),
                (AuthType::None, false) | (AuthType::Bearer, true)
            )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn checked<T: Operation>(value: &Value) -> Result<T, FastApiError> {
        parse(&serde_json::to_vec(value).unwrap())
    }

    #[test]
    fn catalog_queries_and_installs_cannot_override_the_source() {
        let query = json!({"query": "字".repeat(100), "offset": 0, "installed": true});
        assert!(checked::<Search>(&query).is_ok());
        for (key, value) in [
            ("query", json!("a".repeat(101))),
            ("offset", json!(-1)),
            ("limit", json!(21)),
            ("registry", json!("https://other.example")),
        ] {
            let mut changed = query.clone();
            changed[key] = value;
            assert!(checked::<Search>(&changed).is_err());
        }
        let package = json!({"package":"@activepieces/piece-records","version":"1.2.3"});
        assert!(checked::<Install>(&package).is_ok());
        for (key, value) in [
            ("version", "latest"),
            ("package", "@other/piece-records"),
            ("package", "@activepieces/piece-../other"),
            ("url", "https://other.example"),
        ] {
            let mut changed = package.clone();
            changed[key] = json!(value);
            assert!(checked::<Install>(&changed).is_err());
        }
    }

    #[test]
    fn publication_accepts_only_pinned_actions_and_exact_remote_outputs() {
        let remote = json!({
            "package":"@activepieces/piece-records", "version":"1.2.3",
            "sha256":"a".repeat(64), "tools":["lookup"],
            "auth":{"type":"BASIC_AUTH","display_name":"Account"},
            "host":"api.example.com", "method":"GET", "outputs":{"lookup":["result"]}
        });
        assert!(checked::<Publish>(&remote).is_ok());
        for (key, value) in [
            ("sha256", json!("A".repeat(64))),
            ("host", Value::Null),
            ("host", json!("127.1")),
            ("host", json!("https://api.example.com")),
            ("host", json!("api.example.com/other")),
            ("host", json!("*.example.com")),
            ("method", json!("DELETE")),
            (
                "auth",
                json!({"type":"BASIC_AUTH","display_name":"Account","token":"unexpected"}),
            ),
            ("tools", json!(["lookup", "lookup"])),
            ("tools", json!(["lookup", "other"])),
            ("outputs", json!({"lookup":[]})),
            ("outputs", json!({"lookup":["__proto__"]})),
            ("outputs", json!({"other":["result"]})),
            ("inputs", json!({})),
        ] {
            let mut changed = remote.clone();
            changed[key] = value;
            assert!(checked::<Publish>(&changed).is_err(), "{key}");
        }
        let local = json!({
            "package":"@activepieces/piece-records", "version":"1.2.3",
            "sha256":"a".repeat(64), "tools":["lookup"], "outputs":{}
        });
        assert_eq!(
            serde_json::to_value(checked::<Publish>(&local).unwrap()).unwrap(),
            local
        );
        let mut object = local;
        object["outputs"] = json!({"lookup":["title"]});
        assert!(checked::<Publish>(&object).is_ok());
        object["outputs"] = json!({"other":["title"]});
        assert!(checked::<Publish>(&object).is_err());
    }

    #[test]
    fn incompatible_directory_entries_never_become_publishable() {
        let request = checked::<Install>(&json!({
            "package":"@activepieces/cashfree-payments", "version":"1.2.3"
        }))
        .unwrap();
        let mut item: Installed = serde_json::from_value(json!({
            "package": request.package, "version": request.version, "name":"Records",
            "sha256":"", "problem":"unsupported_bundle", "auth":[], "actions":[], "internal":"omit"
        }))
        .unwrap();
        assert!(request.accepts(&item));
        assert!(
            serde_json::to_value(&item)
                .unwrap()
                .get("internal")
                .is_none()
        );
        item.problem = Some(Problem::NoActions);
        assert!(request.accepts(&item));
        item.problem = Some(Problem::UnsupportedAuth);
        assert!(request.accepts(&item));
        item.problem = None;
        assert!(!request.accepts(&item));
    }
}
