// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Client registrations are shared by redirect URI and provider profile.
//! A connection references a registration, never the current app's credentials.
use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlError, MysqlResult, MysqlTransaction};
use serde_json::json;
use sha2::{Digest, Sha256};
use wegent_identity::sql_support::quote_sql_literal;

use super::{
    FastApiError, Session, detail, grant, internal,
    provider::{Metadata, RegisteredClient},
};
use crate::{
    apps_installed::{
        db::{KIND_COLUMNS, KindRow},
        service,
    },
    json_compat::{python_json, python_json_value},
    sensitive_data::{decrypt_sensitive_data, encrypt_sensitive_data},
};

pub(super) struct Registration {
    pub id: i64,
    pub client: RegisteredClient,
}

#[derive(PartialEq)]
pub(super) struct Profile {
    app_id: i64,
    epoch: String,
    resource: String,
    pub scope: Option<String>,
}

impl Profile {
    pub fn from_app(row: &KindRow) -> Self {
        let document = row.kinds_json.0.to_value();
        let spec = &document["spec"];
        Self {
            app_id: row.kinds_id,
            epoch: spec["oauthClientEpoch"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            resource: spec["mcpUrl"].as_str().unwrap_or_default().to_owned(),
            scope: spec["oauthScope"].as_str().map(str::to_owned),
        }
    }

    pub async fn current(
        mysql: &impl Mysql,
        id: i64,
        metadata: &Metadata,
    ) -> Result<Self, FastApiError> {
        let row = grant::application(mysql, id).await?;
        let app = service::row_to_app(&row);
        if !app.enabled || app.auth_type != "oauth2" || app.mcp_url != metadata.resource {
            return Err(detail(
                StatusCode::CONFLICT,
                "Connector app changed during OAuth discovery",
            ));
        }
        Ok(Self::from_app(&row))
    }

    fn name(&self, metadata: &Metadata, redirect: &str) -> String {
        let key = python_json_value(&json!([
            self.app_id,
            self.epoch,
            redirect,
            metadata.issuer,
            metadata.resource,
            metadata.token_endpoint,
            self.scope
        ]));
        format!("dcr:{}:{:x}", self.app_id, Sha256::digest(key))
    }

    fn decode(&self, row: KindRow) -> Option<Registration> {
        let document = row.kinds_json.0.to_value();
        let spec = &document["spec"];
        if spec["appId"].as_i64() != Some(self.app_id)
            || spec["epoch"].as_str() != Some(&self.epoch)
        {
            return None;
        }
        let decoded = decrypt_sensitive_data(spec["clientEncrypted"].as_str()?).ok()?;
        let client: RegisteredClient = serde_json::from_str(&decoded).ok()?;
        (client.resource == self.resource && !client.client_id.is_empty()).then_some(Registration {
            id: row.kinds_id,
            client,
        })
    }

    pub fn matches_callback(&self, client: &RegisteredClient, session: &Session) -> bool {
        let mode_matches = match session.configured_epoch.as_ref() {
            Some(epoch) => {
                client.registration_endpoint.is_none()
                    && epoch == &self.epoch
                    && Some(client.authorization_endpoint.as_str())
                        == session.authorization_endpoint.as_deref()
            }
            None => client.registration_endpoint.is_some(),
        };
        mode_matches
            && Some(client.client_id.as_str()) == session.client_id.as_deref()
            && Some(client.redirect_uri.as_str()) == session.redirect_uri.as_deref()
            && Some(client.token_endpoint.as_str()) == session.token_endpoint.as_deref()
            && client.oauth_scope == self.scope
    }

    pub async fn has_binding(&self, mysql: &impl Mysql, id: i64) -> MysqlResult<bool> {
        let row = mysql.fetch_optional(by_id(id), ()).await?;
        Ok(row.and_then(|row| self.decode(row)).is_some())
    }

    pub async fn lookup(
        &self,
        mysql: &impl Mysql,
        metadata: &Metadata,
        redirect: &str,
        preferred: Option<i64>,
    ) -> Result<Option<Registration>, FastApiError> {
        if let Some(id) = preferred {
            let row = mysql
                .fetch_optional(by_id(id), ())
                .await
                .map_err(internal)?;
            if let Some(reg) = row.and_then(|row| self.decode(row))
                && reg.client.issuer == metadata.issuer
                && reg.client.token_endpoint == metadata.token_endpoint
                && reg.client.redirect_uri == redirect
                && reg.client.oauth_scope == self.scope
            {
                return Ok(Some(reg));
            }
        }
        let row = mysql
            .fetch_optional(by_name(&self.name(metadata, redirect)), ())
            .await
            .map_err(internal)?;
        Ok(row.and_then(|row| self.decode(row)))
    }

    pub async fn bound(
        &self,
        tx: &mut impl MysqlTransaction,
        id: i64,
    ) -> MysqlResult<Option<Registration>> {
        let row = tx.fetch_optional(by_id(id), ()).await?;
        Ok(row.and_then(|row| self.decode(row)))
    }

    pub async fn publish(
        &self,
        mysql: &impl Mysql,
        metadata: &Metadata,
        client: RegisteredClient,
    ) -> Result<Registration, FastApiError> {
        let name = self.name(metadata, &client.redirect_uri);
        let encrypted =
            encrypt_sensitive_data(&python_json(&client).map_err(internal)?).map_err(internal)?;
        mysql
            .with_transaction(async |tx| self.publish_locked(tx, &name, &encrypted, client).await)
            .await
            .map_err(internal)?
    }

    async fn publish_locked(
        &self,
        tx: &mut impl MysqlTransaction,
        name: &str,
        encrypted: &str,
        client: RegisteredClient,
    ) -> MysqlResult<Result<Registration, FastApiError>> {
        let predicate = format!(
            "kinds.id = {} AND (kinds.kind = 'ConnectorApp' OR kinds.kind = 'PersonalConnectorApp') AND kinds.namespace = 'system' AND kinds.user_id = 0",
            self.app_id
        );
        let row = grant::locked_kind(tx, &predicate).await?;
        let Some(row) = row.filter(|row| {
            let app = service::row_to_app(row);
            row.kinds_is_active
                && app.enabled
                && app.auth_type == "oauth2"
                && Self::from_app(row) == *self
        }) else {
            return Ok(Err(detail(
                StatusCode::CONFLICT,
                "Connector app changed during client registration",
            )));
        };
        let stored = tx.fetch_optional(by_name(name), ()).await?;
        let registration = if let Some(registration) = stored.and_then(|row| self.decode(row)) {
            registration
        } else {
            let payload = python_json_value(
                &json!({"spec":{"appId":self.app_id,"epoch":self.epoch,"clientEncrypted":encrypted}}),
            );
            let statement = format!(
                "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
                 VALUES (0, 'ConnectorOAuthRegistration', {}, 'system', {}, 1, NOW(), NOW())",
                quote_sql_literal(name),
                quote_sql_literal(&payload)
            );
            let inserted = tx.execute(statement, ()).await?;
            let id =
                i64::try_from(inserted.last_insert_id).map_err(|_| MysqlError::InvalidQuery {
                    reason: "connector registration id out of range".into(),
                })?;
            Registration { id, client }
        };
        let mut document = row.kinds_json.0.to_value();
        if document["spec"]["oauthClientRegistered"] != true {
            document["spec"]["oauthClientRegistered"] = json!(true);
            grant::update_document(tx, &row, &document, true).await?;
        }
        Ok(Ok(registration))
    }
}

const REGISTRATION: &str = "kinds.kind = 'ConnectorOAuthRegistration' AND kinds.namespace = 'system' AND kinds.user_id = 0 AND kinds.is_active = 1";

pub(crate) fn by_id(id: i64) -> String {
    format!("SELECT {KIND_COLUMNS} FROM kinds WHERE {REGISTRATION} AND kinds.id = {id} LIMIT 1")
}

fn by_name(name: &str) -> String {
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE {REGISTRATION} AND kinds.name = {} ORDER BY kinds.id DESC LIMIT 1",
        quote_sql_literal(name)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> Profile {
        Profile {
            app_id: 7,
            epoch: "v1".into(),
            resource: "https://mcp.example".into(),
            scope: None,
        }
    }

    #[test]
    fn profile_name_matches_python_and_separates_scope_and_epoch() {
        let mut profile = profile();
        let metadata = Metadata {
            resource: profile.resource.clone(),
            issuer: "https://id.example".into(),
            authorization_endpoint: "https://id.example/authorize".into(),
            token_endpoint: "https://id.example/token".into(),
            registration_endpoint: None,
            scope: String::new(),
        };
        let redirect = "https://app.example/callback";
        let name = profile.name(&metadata, redirect);
        assert_eq!(
            name,
            "dcr:7:75164458dcebfa1283e2104c937e19669035293fcc48a39c3538264e9e083521"
        );
        profile.scope = Some("read".into());
        assert_ne!(name, profile.name(&metadata, redirect));
        profile.scope = None;
        profile.epoch = "v2".into();
        assert_ne!(name, profile.name(&metadata, redirect));
    }

    #[test]
    fn callback_matches_registration_and_shared_session() {
        let mut profile = profile();
        let client = RegisteredClient {
            client_id: "example".into(),
            resource: profile.resource.clone(),
            issuer: "https://id.example".into(),
            authorization_endpoint: "https://id.example/authorize".into(),
            token_endpoint: "https://id.example/token".into(),
            registration_endpoint: Some("https://id.example/register".into()),
            redirect_uri: "https://app.example/callback".into(),
            oauth_scope: None,
        };
        let mut session:Session=serde_json::from_value(json!({
            "app_id":7,"slug":"example","user_id":12,"poll_token":"poll","nonce":"test","expires_at":1,
            "oauth":"dynamic","oauth_registration_id":15,"oauth_disconnect_id":"",
            "client_id":client.client_id,"redirect_uri":client.redirect_uri,"token_endpoint":client.token_endpoint
        })).unwrap();
        assert_eq!(
            serde_json::to_value(&session).unwrap()["oauth_registration_id"],
            15
        );
        assert!(profile.matches_callback(&client, &session));
        profile.scope = Some("read".into());
        assert!(!profile.matches_callback(&client, &session));
        profile.scope = None;
        session.redirect_uri = None;
        assert!(!profile.matches_callback(&client, &session));
        session.redirect_uri = Some(client.redirect_uri.clone());
        session.client_id = Some("other".into());
        assert!(!profile.matches_callback(&client, &session));
        session.client_id = Some(client.client_id.clone());
        session.token_endpoint = None;
        assert!(!profile.matches_callback(&client, &session));

        let client = RegisteredClient {
            registration_endpoint: None,
            ..client
        };
        session.token_endpoint = Some(client.token_endpoint.clone());
        session.authorization_endpoint = Some(client.authorization_endpoint.clone());
        assert!(!profile.matches_callback(&client, &session));
        session.configured_epoch = Some("old".into());
        assert!(!profile.matches_callback(&client, &session));
        session.configured_epoch = Some(profile.epoch.clone());
        assert!(profile.matches_callback(&client, &session));
    }
}
