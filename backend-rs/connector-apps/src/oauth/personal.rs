// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Immutable personal MCP definitions. A shared reference conveys no grant.
use super::{FastApiError, InstalledAppsUser, Services, detail, internal, provider, session};
use crate::apps_installed::{
    db::{KIND_COLUMNS, KindRow, USER_COLUMNS, UserRow},
    service,
};
use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlTransaction};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::time::Duration;
use wegent_backend_persistence::transaction_outcome::{self, Completion};

tokio::task_local! {pub(crate) static PUBLIC:bool;}
pub(crate) fn custom(slug: &str) -> bool {
    slug.strip_prefix("umcp-")
        .is_some_and(|suffix| suffix.len() == 32 && suffix.bytes().all(|c| c.is_ascii_hexdigit()))
}

pub(crate) async fn client(raw: &str) -> Result<brz_http::Client, ()> {
    let url = url::Url::parse(raw).map_err(|_| ())?;
    let (host, addresses) = tokio::time::timeout(
        Duration::from_secs(5),
        wegent_network_policy::public_download::public_destination(&url),
    )
    .await
    .map_err(|_| ())?
    .map_err(|_| ())?;
    if addresses.iter().any(
        |a| matches!(a.ip(),std::net::IpAddr::V4(ip) if u32::from(ip) >> 22 == 0x64400000u32 >> 22),
    ) {
        return Err(());
    }
    // Resolve and verify every destination, even on a hit. Never reuse a client
    // pinned to a different address set or share any per-request headers.
    type Pool = std::collections::BTreeMap<(String, Vec<std::net::SocketAddr>), brz_http::Client>;
    static CLIENTS: std::sync::LazyLock<std::sync::Mutex<Pool>> =
        std::sync::LazyLock::new(Default::default);
    let mut pinned = addresses.clone();
    pinned.sort_unstable();
    let key = (url.origin().ascii_serialization(), pinned);
    if let Some(client) = CLIENTS.lock().unwrap().get(&key) {
        return Ok(client.clone());
    }
    let client = brz_http::Client::builder()
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(16)
        .connect_timeout(Duration::from_secs(5))
        .read_timeout(Duration::from_secs(30))
        .configure(|b| {
            b.no_proxy()
                .redirect(brz_http::reqwest::redirect::Policy::none())
                .resolve_to_addrs(host, &addresses)
        })
        .build()
        .map_err(|_| ())?;
    let mut clients = CLIENTS.lock().unwrap();
    if clients.len() >= 128 {
        clients.pop_first();
    }
    Ok(clients.entry(key).or_insert(client).clone())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    url: String,
}

#[brz_http_server::post("/api/connector-apps/personal")]
async fn register(
    #[inject(state)] services: Services<'_>,
    #[auth] principal: InstalledAppsUser,
    body: Registration,
) -> Result<crate::apps_catalog::models::ConnectorAppResponse, FastApiError> {
    let user = principal.into_row();
    let invalid = || {
        detail(
            StatusCode::BAD_REQUEST,
            "Expected a public HTTPS MCP URL without credentials, query or fragment",
        )
    };
    let url = url::Url::parse(body.url.trim()).map_err(|_| invalid())?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.as_str().len() > 2048
    {
        return Err(invalid());
    }
    let origin = url.origin().ascii_serialization();
    let metadata = crate::apps_installed::coordination::scope(
        services.state,
        crate::apps_installed::admission::with_capacity(&origin, user.users_id, true, async {
            tokio::time::timeout(
                Duration::from_secs(30),
                provider::discover(url.as_str(), true),
            )
            .await
            .map_err(|_| detail(StatusCode::GATEWAY_TIMEOUT, "MCP discovery timed out"))?
        }),
    )
    .await
    .map_err(|_| detail(StatusCode::SERVICE_UNAVAILABLE, "MCP discovery busy"))??;
    if metadata.registration_endpoint.is_none() {
        return Err(detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "OAuth server requires a pre-registered client",
        ));
    }
    let row = publish(&services.mysql, user.users_id, &url).await?;
    let app = service::row_to_app(&row);
    crate::apps_catalog::service::user_responses(&services.mysql, &[app], user.users_id)
        .await
        .map_err(internal)?
        .pop()
        .ok_or_else(FastApiError::internal)
}

pub(crate) async fn publish(
    mysql: &impl Mysql,
    user: i64,
    url: &url::Url,
) -> Result<KindRow, FastApiError> {
    let digest = format!("{:x}", Sha256::digest(url.as_str()));
    transaction_outcome::run(
        mysql,
        async |tx| {
            // Serialize duplicate submissions on this account without locking other accounts.
            let row: Option<UserRow> = tx.fetch_optional(
                format!("SELECT {USER_COLUMNS} FROM users WHERE users.id = {user} AND users.is_active = 1 FOR UPDATE"),
                (),
            ).await.map_err(internal)?;
            row.ok_or_else(FastApiError::internal)?;
            let existing: Option<KindRow> = tx.fetch_optional(
                format!("SELECT {KIND_COLUMNS} FROM kinds AS link JOIN kinds ON \
                         kinds.id = CAST(JSON_UNQUOTE(JSON_EXTRACT(link.json,'$.spec.appId')) AS UNSIGNED) \
                         WHERE link.user_id = ? AND link.kind = 'PersonalConnectorLink' \
                         AND link.namespace = 'system' AND link.name = ? AND link.is_active = 1 \
                         AND kinds.kind = 'PersonalConnectorApp' AND kinds.namespace = 'system' \
                         AND kinds.user_id = 0 AND kinds.is_active = 1 LIMIT 1"),
                (user,digest.as_str()),
            ).await.map_err(internal)?;
            if let Some(app) = existing {return Ok(Completion::Commit(app))}
            let slug = format!("umcp-{}", session::session_id()?.replace('-', ""));
            let app = insert_definition(tx,url,&slug).await?;
            tx.execute(
                "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) \
                 VALUES (?,'PersonalConnectorLink',?,'system',JSON_OBJECT('spec',JSON_OBJECT('appId',?)),1,NOW(),NOW())",
                (user,digest.as_str(),app.kinds_id),
            ).await.map_err(internal)?;
            Ok(Completion::Commit(app))
        },
        FastApiError::internal,
    ).await
}

async fn insert_definition(
    tx: &mut impl MysqlTransaction,
    url: &url::Url,
    slug: &str,
) -> Result<KindRow, FastApiError> {
    let document = json!({
        "kind":"PersonalConnectorApp",
        "metadata":{"name":slug,"namespace":"system"},
        "spec":{
            "name":url.host_str(),"description":url.as_str(),"mcpUrl":url.as_str(),
            "enabled":true,"visibility":"all","authType":"oauth2",
            "transport":"streamable-http","toolLoadingMode":"lazy","forwardUserContextHeaders":false
        }
    });
    tx.execute(
        "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) \
         VALUES (0,'PersonalConnectorApp',?,'system',CAST(? AS JSON),1,NOW(),NOW())",
        (slug, document.to_string()),
    )
    .await
    .map_err(internal)?;
    tx.fetch_optional(
        format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'PersonalConnectorApp' \
                 AND kinds.user_id = 0 AND kinds.namespace = 'system' AND kinds.name = ? AND kinds.is_active = 1 LIMIT 1"),
        (slug,),
    ).await.map_err(internal)?.ok_or_else(FastApiError::internal)
}

#[tokio::test]
async fn registration_route_and_public_destinations() {
    let post = 1 << 5;
    assert!(
        crate::registered_routes()
            .iter()
            .any(|(path, methods)| *path == "/api/connector-apps/personal" && methods & post != 0)
    );
    for blocked in [
        "http://example.org",
        "https://127.0.0.1",
        "https://[::1]",
        "https://100.64.0.1",
        "https://10.1.1.1",
        "https://localhost",
    ] {
        assert!(client(blocked).await.is_err());
    }
}
