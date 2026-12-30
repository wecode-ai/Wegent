// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! User-owned credentials for a private deployment's activated piece profiles.
//! They share ConnectorConnection storage and revocation with OAuth, but have
//! no OAuth client, registration, refresh token or consent flow.

use std::collections::BTreeMap;

use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, MysqlResult, MysqlRow, MysqlTransaction, RequestMysql};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

use crate::apps_installed::{
    db::{KIND_COLUMNS, KindRow},
    handler::InstalledAppsUser,
    models::{ConnectionResponse, connected_no_auth},
    service::{self, ConnectorApp},
};
use crate::{
    http_compat::FastApiError, oauth::grant, profiles, sensitive_data::encrypt_sensitive_data,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credentials {
    revision: String,
    fields: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Binding {
    app_id: i64,
    user_id: i64,
    epoch: String,
    resource: String,
}

impl Binding {
    fn new(app: &ConnectorApp, user_id: i64) -> Self {
        Self {
            app_id: app.id,
            user_id,
            epoch: app.oauth_epoch.clone(),
            resource: app.mcp_url.clone(),
        }
    }

    pub(crate) fn matches(&self, app: &ConnectorApp, user_id: i64, row: &KindRow) -> bool {
        row.kinds_is_active
            && row.kinds_name == app.slug
            && row.kinds_user_id == user_id
            && row.kinds_namespace == "system"
            && row.kinds_kind == "ConnectorConnection"
            && self.user_id == user_id
            && self.app_id == app.id
            && self.epoch == app.oauth_epoch
            && self.resource == app.mcp_url
            && profile(app).is_some()
    }
}

pub(crate) fn managed(app: &ConnectorApp) -> bool {
    app.auth_type == "bearer" && profiles::managed(app)
}

pub(crate) fn profile(app: &ConnectorApp) -> Option<&profiles::Profile> {
    profiles::binding(app).filter(|profile| app.auth_type == "bearer" && !profile.fields.is_empty())
}

/// Ties the displayed form to both an activation and one user's current grant.
/// None means the user has never connected. A revoked row still has a marker.
pub(crate) fn revision(app: &ConnectorApp, user_id: i64, generation: Option<&str>) -> String {
    let mut digest = Sha256::new();
    digest.update(app.id.to_be_bytes());
    digest.update(user_id.to_be_bytes());
    for value in [&app.slug, &app.oauth_epoch, &app.mcp_url] {
        digest.update((value.len() as u64).to_be_bytes());
        digest.update(value);
    }
    if let Some(generation) = generation {
        digest.update([1]);
        digest.update(generation);
    }
    format!("{:x}", digest.finalize())
}

fn invalid() -> FastApiError {
    FastApiError::detail(
        StatusCode::UNPROCESSABLE_ENTITY,
        "Invalid credential fields",
    )
}

fn unavailable() -> FastApiError {
    FastApiError::not_found("Connector app not found")
}

// Parser, driver and encryption errors can include input. Never reflect them.
fn internal<T>(_: T) -> FastApiError {
    FastApiError::internal()
}

fn encrypted_fields(
    input: &Credentials,
    fields: &[profiles::CredentialField],
    revision: &str,
) -> Result<String, FastApiError> {
    if fields.is_empty()
        || fields.len() != input.fields.len()
        || !fields.iter().all(|field| {
            input
                .fields
                .get(&field.key)
                .is_some_and(|value| !value.trim().is_empty())
        })
    {
        return Err(invalid());
    }
    let payload = serde_json::to_string(&input.fields).map_err(internal)?;
    // Bound the encoded WegentFields header to 8 KiB.
    if payload.len() > 6 * 1024 {
        return Err(invalid());
    }
    // Existing rejection handling checks the exact ciphertext sent. Bind it
    // to a fresh generation even if the user saves identical fields again.
    encrypt_sensitive_data(&format!("{revision}:{payload}")).map_err(internal)
}

pub(crate) fn open_fields(
    decrypted: &str,
    revision: &str,
) -> Result<String, crate::sensitive_data::CryptoError> {
    decrypted
        .split_once(':')
        .filter(|(bound, _)| *bound == revision)
        .map(|(_, payload)| payload.to_owned())
        .ok_or(crate::sensitive_data::CryptoError::Unreadable)
}

#[brz_http_server::put("/api/connector-apps/:slug/credentials")]
async fn save(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] principal: InstalledAppsUser,
    slug: String,
    body: &[u8],
) -> Result<ConnectionResponse, FastApiError> {
    let input: Credentials = serde_json::from_slice(body).map_err(|_| invalid())?;
    let user_id = principal.into_row().users_id;
    transaction_outcome::run(
        &mysql,
        async |tx| {
            save_locked(tx, &slug, user_id, &input).await?;
            Ok(Completion::Commit(connected_no_auth()))
        },
        FastApiError::internal,
    )
    .await
}

const VISIBLE_APP: &str = "FROM kinds JOIN users ON users.id = ? AND users.is_active = 1";
const APP_KEY: &str = "kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' \
    AND kinds.user_id = 0 AND kinds.name = ? AND kinds.is_active = 1";
const ASSISTANT_KEY: &str = "kinds.kind = 'AssistantConnectorApp' AND kinds.user_id = users.id \
    AND kinds.name = ? AND kinds.is_active = 1 \
    AND kinds.namespace = JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.metadata.namespace'))";

pub(crate) fn assistant_slug(slug: &str) -> bool {
    slug.strip_prefix("ap-self-").is_some_and(|suffix| {
        suffix.len() == 32
            && suffix
                .bytes()
                .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
    })
}

fn visible_app(row: MysqlRow, slug: &str, user_id: i64) -> MysqlResult<Option<ConnectorApp>> {
    let role: String = row.get_required("actor_role")?;
    let row = KindRow::from_mysql_row(row)?;
    let app = service::row_to_app(&row);
    if assistant_slug(slug)
        && (row.kinds_user_id != user_id
            || row.kinds_kind != "AssistantConnectorApp"
            || !profiles::assistant_id(&app)
                .is_some_and(|id| profiles::assistant_store::namespace(id) == row.kinds_namespace))
    {
        return Ok(None);
    }
    Ok((app.slug == slug && service::is_visible_for_role(&app, &role)).then_some(app))
}

async fn save_locked(
    tx: &mut impl MysqlTransaction,
    slug: &str,
    user_id: i64,
    input: &Credentials,
) -> Result<(), FastApiError> {
    // Serialize against activation changes, including a first insert where
    // there is no connection row to lock yet.
    let key = if assistant_slug(slug) {
        ASSISTANT_KEY
    } else {
        APP_KEY
    };
    let app_row: MysqlRow = tx.fetch_optional(
        format!("SELECT {KIND_COLUMNS}, users.`role` AS actor_role {VISIBLE_APP} WHERE {key} LIMIT 1 FOR UPDATE"),
        (user_id, slug),
    ).await.map_err(internal)?.ok_or_else(unavailable)?;
    let app = visible_app(app_row, slug, user_id)
        .map_err(internal)?
        .ok_or_else(unavailable)?;
    let profile = profile(&app).ok_or_else(unavailable)?;
    let predicate = grant::connection_predicate(slug, user_id);
    let row = grant::locked_kind(tx, &predicate).await.map_err(internal)?;
    let mut document = grant::grant_document(row.as_ref(), slug);
    let generation = row.as_ref().map(|_| grant::disconnect_id(&document));
    if row.as_ref().is_some_and(|row| row.kinds_name != slug)
        || input.revision != revision(&app, user_id, generation)
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Connector authorization changed",
        ));
    }
    let next = grant::new_generation()?;
    let binding = revision(&app, user_id, Some(&next));
    document["spec"] = json!({
        "connectorAppSlug": slug,
        "personalBinding": Binding::new(&app, user_id),
        "tokenType": "personal",
        "accessTokenEncrypted": encrypted_fields(input, &profile.fields, &binding)?,
        "oauthDisconnectId": next,
        "status": "connected",
    });
    grant::store_grant(tx, row.as_ref(), slug, user_id, &document)
        .await
        .map_err(internal)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sensitive_data::{decrypt_sensitive_data, use_test_key};

    #[test]
    fn credentials_require_put() {
        const PUT: u16 = 1 << 6;
        assert!(crate::registered_routes().iter().any(|(path, methods)| {
            *path == "/api/connector-apps/:slug/credentials" && methods & PUT != 0
        }));
    }

    #[test]
    fn only_declared_fields_fit_in_one_encrypted_payload() {
        use_test_key();
        let fields = [
            profiles::CredentialField {
                key: "account".into(),
                label: "Account".into(),
                secret: false,
            },
            profiles::CredentialField {
                key: "token".into(),
                label: "Token".into(),
                secret: true,
            },
        ];
        let mut input = Credentials {
            revision: "revision".into(),
            fields: BTreeMap::from([
                ("account".into(), "a".into()),
                ("token".into(), "sample".into()),
            ]),
        };
        let encrypted = encrypted_fields(&input, &fields, "one").unwrap();
        let decrypted = decrypt_sensitive_data(&encrypted).unwrap();
        assert_eq!(
            open_fields(&decrypted, "one").unwrap(),
            r#"{"account":"a","token":"sample"}"#
        );
        assert_ne!(encrypted, encrypted_fields(&input, &fields, "two").unwrap());
        assert!(open_fields(&decrypted, "two").is_err());
        assert!(encrypted_fields(&input, &fields[1..], "one").is_err());
        input.fields.remove("account");
        assert!(encrypted_fields(&input, &fields, "one").is_err());
        input.fields.insert("token".into(), " ".into());
        assert!(encrypted_fields(&input, &fields[1..], "one").is_err());
        input.fields.insert("token".into(), "a".repeat(6 * 1024));
        assert!(encrypted_fields(&input, &fields[1..], "one").is_err());
    }
}
