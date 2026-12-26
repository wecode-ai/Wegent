// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Pre-registered OAuth clients use the normal per-grant registration binding.
//! Only the deployment profile supplies a secret, at token request time.

use brz_http::RequestBuilder;
use brz_mysql::Mysql;

use super::{
    ConnectorApp, FastApiError, Metadata, OAuthClient, Profile, Registration, Session, StatusCode,
    db::KindRow, detail, grant, profiles, provider, service,
};

fn changed() -> FastApiError {
    detail(
        StatusCode::CONFLICT,
        "Connector OAuth configuration changed",
    )
}

impl OAuthClient {
    fn metadata(&self, resource: &str) -> Result<Metadata, FastApiError> {
        let authorization_endpoint =
            provider::secure_url(&self.authorization_endpoint, "authorization endpoint")?;
        Ok(Metadata {
            resource: resource.to_owned(),
            issuer: authorization_endpoint.clone(),
            authorization_endpoint,
            token_endpoint: provider::secure_url(&self.token_endpoint, "token endpoint")?,
            registration_endpoint: None,
            scope: self.scope.clone(),
        })
    }

    pub(super) fn authorization_code(
        &self,
        http: &brz_http::Client,
        session: &Session,
        code: &str,
    ) -> Result<RequestBuilder, ()> {
        let endpoint =
            provider::secure_url(&self.token_endpoint, "token endpoint").map_err(|_| ())?;
        let request = http
            .post(endpoint)
            .map_err(|_| ())?
            .header("accept", "application/json");
        let mut fields = vec![
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", session.redirect_uri.as_deref().ok_or(())?),
        ];
        if self.pkce {
            fields.push(("code_verifier", session.code_verifier.as_deref().ok_or(())?));
        }
        self.authenticate(request, &fields).map_err(|_| ())
    }

    pub(crate) fn authenticate(
        &self,
        request: RequestBuilder,
        fields: &[(&str, &str)],
    ) -> Result<RequestBuilder, &'static str> {
        match self.token_auth_method.as_str() {
            "client_secret_basic" => {
                // RFC 6749 §2.3.1 encodes each credential before HTTP Basic.
                let encode = |value: &str| {
                    url::form_urlencoded::Serializer::new(String::new())
                        .append_key_only(value)
                        .finish()
                };
                Ok(request
                    .basic_auth(encode(&self.client_id), Some(encode(&self.client_secret)))
                    .form(&fields))
            }
            method @ ("client_secret_post" | "none") => {
                let mut form = fields.to_vec();
                form.push(("client_id", &self.client_id));
                if method == "client_secret_post" {
                    form.push(("client_secret", &self.client_secret));
                }
                Ok(request.form(&form))
            }
            _ => Err("unsupported_token_auth_method"),
        }
    }
}

pub(super) async fn bind(
    mysql: &impl Mysql,
    row: &KindRow,
    app: &ConnectorApp,
    config: &OAuthClient,
    redirect: &str,
    preferred: Option<i64>,
) -> Result<(Metadata, Registration), FastApiError> {
    profiles::binding(app).ok_or_else(changed)?;
    let profile = Profile::from_app(row);
    let metadata = config.metadata(&app.mcp_url)?;
    let registration = match profile
        .lookup(mysql, &metadata, redirect, preferred)
        .await?
    {
        Some(existing) => existing,
        None => {
            let client =
                metadata.registration(&config.client_id, redirect, profile.scope.as_deref());
            profile.publish(mysql, &metadata, client).await?
        }
    };
    let client = &registration.client;
    if client.client_id != config.client_id
        || client.token_endpoint != config.token_endpoint
        || client.authorization_endpoint != config.authorization_endpoint
        || client.redirect_uri != redirect
        || client.registration_endpoint.is_some()
    {
        return Err(changed());
    }
    Ok((metadata, registration))
}

pub(super) async fn for_callback(
    mysql: &impl Mysql,
    session: &Session,
) -> Result<Option<&'static OAuthClient>, FastApiError> {
    if session.is_dynamic() && session.oauth_registration_id.is_none() {
        return Err(changed());
    }
    let Some(epoch) = session.configured_epoch.as_deref() else {
        return Ok(None);
    };
    let config = profiles::oauth(&session.slug, epoch)?.ok_or_else(changed)?;
    // Reject a disabled or replaced registration before sending a code. The
    // transaction rechecks the binding after the provider replies.
    let row = grant::application(mysql, session.app_id).await?;
    let app = service::row_to_app(&row);
    if !session.is_dynamic()
        || profiles::binding(&app).is_none()
        || app.auth_type != "oauth2"
        || app.slug != session.slug
        || app.oauth_epoch != epoch
        || Some(app.mcp_url.as_str()) != session.resource.as_deref()
        || Some(config.client_id.as_str()) != session.client_id.as_deref()
        || Some(config.token_endpoint.as_str()) != session.token_endpoint.as_deref()
        || Some(config.authorization_endpoint.as_str()) != session.authorization_endpoint.as_deref()
    {
        return Err(changed());
    }
    Ok(Some(config))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use serde_json::json;
    use url::Url;

    use super::*;

    fn client(method: &str, pkce: bool) -> OAuthClient {
        let mut config: OAuthClient = serde_json::from_value(json!({
            "client_id":"client:1",
            "authorization_endpoint":"https://id.example/authorize",
            "token_endpoint":"https://id.example/token",
            "scope":"read write",
            "pkce":pkce,
            "token_auth_method":method,
            "authorization_params":{"access_type":"offline"}
        }))
        .unwrap();
        if method != "none" {
            config.client_secret = "fixture+key&value".into();
        }
        config
    }

    fn authorize(config: &OAuthClient) -> (Session, Url) {
        let metadata = config
            .metadata("http://runtime:8080/v1/pieces/test")
            .unwrap();
        let client =
            metadata.registration(&config.client_id, "https://wegent.example/callback", None);
        let mut session: Session = serde_json::from_value(json!({
            "app_id": 7, "slug": "ap-example", "user_id": 5, "nonce": "nonce", "poll_token": "poll",
            "configured_epoch": "revision", "expires_at": 1, "code_verifier": config.pkce.then_some("verifier")
        })).unwrap();
        let persisted = serde_json::to_string(&client).unwrap();
        let url = super::super::registered_authorization(
            &mut session,
            metadata,
            Registration { id: 42, client },
            Some(config),
            "signed-state",
        )
        .unwrap();
        assert_eq!(session.oauth_registration_id, Some(42));
        assert!(!persisted.contains("fixture"));
        assert!(!serde_json::to_string(&session).unwrap().contains("fixture"));
        assert!(!url.contains("fixture"));
        (session, Url::parse(&url).unwrap())
    }

    #[test]
    fn private_registration_separates_client_authentication_from_browser_parameters() {
        let http = brz_http::Client::builder().build().unwrap();
        for (method, pkce) in [
            ("none", true),
            ("client_secret_post", false),
            ("client_secret_basic", true),
        ] {
            let config = client(method, pkce);
            let (session, url) = authorize(&config);
            let params = url.query_pairs().collect::<BTreeMap<_, _>>();
            assert_eq!(params["access_type"], "offline");
            assert_eq!(params["scope"], "read write");
            assert_eq!(params["state"], "signed-state");
            assert_eq!(params.contains_key("code_challenge"), pkce);
            assert!(!params.contains_key("resource"));
            let request = config
                .authorization_code(&http, &session, "grant")
                .unwrap()
                .build()
                .unwrap()
                .into_reqwest();
            let body = request.body().unwrap().as_bytes().unwrap();
            let fields = url::form_urlencoded::parse(body).collect::<BTreeMap<_, _>>();
            assert_eq!(fields["redirect_uri"], params["redirect_uri"]);
            assert_eq!(fields.contains_key("code_verifier"), pkce);
            assert!(!fields.contains_key("resource"));
            assert_eq!(
                fields.contains_key("client_secret"),
                method == "client_secret_post"
            );
            if method == "client_secret_basic" {
                assert!(!fields.contains_key("client_id"));
                let encoded = STANDARD.encode("client%3A1:fixture%2Bkey%26value");
                assert_eq!(
                    request.headers()["authorization"],
                    format!("Basic {encoded}")
                );
            } else {
                assert_eq!(fields["client_id"], params["client_id"]);
                assert!(!request.headers().contains_key("authorization"));
            }
        }
    }
}
