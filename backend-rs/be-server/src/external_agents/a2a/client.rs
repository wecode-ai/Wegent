// SPDX-License-Identifier: Apache-2.0

use super::super::hook::approved_url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

const MAX_BYTES: usize = 256 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::external_agents) struct Registration {
    card_url: String,
    bearer_token: Option<String>,
}

// Pin the negotiated interface (including tenant) at registration. An Agent Card
// update cannot silently redirect the project's credential or existing tasks.
#[derive(Serialize, Deserialize)]
pub(crate) struct Endpoint {
    url: String,
    tenant: Option<String>,
    bearer: Option<String>,
}

impl Registration {
    pub(in crate::external_agents) async fn discover(
        self,
        origins: &str,
    ) -> Result<Vec<u8>, &'static str> {
        let card_url =
            approved_url(&self.card_url, origins).ok_or("Agent Card origin is not approved")?;
        if card_url.query().is_some() {
            return Err("Agent Card URL cannot contain credentials or query parameters");
        }
        let bearer = self.bearer_token.filter(|s| !s.is_empty());
        if bearer
            .as_ref()
            .is_some_and(|token| token.len() > 4096 || token.bytes().any(|b| !b.is_ascii_graphic()))
        {
            return Err("Invalid bearer token");
        }
        let card = exchange(card_url.clone(), bearer.as_deref(), None).await?;
        let endpoint = select(&card, &card_url, origins, bearer)?;
        serde_json::to_vec(&endpoint).map_err(|_| "Invalid A2A interface")
    }
}

fn accepts_auth(card: &Value, bearer: bool) -> bool {
    let Some(requirements) = card.get("securityRequirements") else {
        return true;
    };
    requirements.as_array().is_some_and(|requirements| {
        requirements.is_empty()
            || requirements.iter().any(|r| {
                r["schemes"].as_object().is_some_and(|schemes| {
                    schemes.is_empty()
                        || (bearer
                            && schemes.len() == 1
                            && schemes.keys().all(|key| {
                                card["securitySchemes"][key]["httpAuthSecurityScheme"]["scheme"]
                                    .as_str()
                                    .is_some_and(|s| s.eq_ignore_ascii_case("bearer"))
                            }))
                })
            })
    })
}

fn select(
    card: &Value,
    source: &Url,
    origins: &str,
    bearer: Option<String>,
) -> Result<Endpoint, &'static str> {
    if !accepts_auth(card, bearer.is_some()) {
        return Err("A2A authentication requires a bearer token or an unsupported scheme");
    }
    if card["capabilities"]["extensions"]
        .as_array()
        .is_some_and(|extensions| extensions.iter().any(|e| e["required"] == true))
    {
        return Err("Agent requires unsupported A2A extensions");
    }
    card["supportedInterfaces"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|interface| {
            if interface["protocolBinding"] != "JSONRPC" || interface["protocolVersion"] != "1.0" {
                return None;
            }
            let url = approved_url(interface["url"].as_str()?, origins)?;
            (url.origin() == source.origin() && url.query().is_none()).then(|| Endpoint {
                url: url.to_string(),
                tenant: interface["tenant"].as_str().map(str::to_owned),
                bearer: bearer.clone(),
            })
        })
        .ok_or("Agent Card needs an approved same-origin A2A 1.0 JSONRPC interface")
}

async fn exchange(
    url: Url,
    bearer: Option<&str>,
    body: Option<&Value>,
) -> Result<Value, &'static str> {
    const FAILURE: &str = "A2A service did not return a valid response";
    let client = super::super::CLIENT.as_ref().map_err(|_| FAILURE)?;
    let method = if body.is_some() {
        brz_http::Method::POST
    } else {
        brz_http::Method::GET
    };
    let mut request = client
        .request(method, url)
        .map_err(|_| FAILURE)?
        .header("A2A-Version", "1.0")
        .header("accept", "application/json");
    if let Some(token) = bearer {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(body.to_string());
    }
    let mut response = request.send().await.map_err(|_| FAILURE)?;
    if !response.status().is_success() {
        return Err(FAILURE);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FAILURE)? {
        if chunk.len() > MAX_BYTES - bytes.len() {
            return Err(FAILURE);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| FAILURE)
}

impl Endpoint {
    pub(super) fn approved(&self, origins: &str) -> bool {
        approved_url(&self.url, origins).is_some()
    }

    pub(super) async fn invoke(
        &self,
        origins: &str,
        mut request: Value,
    ) -> Result<Value, &'static str> {
        let url = approved_url(&self.url, origins).ok_or("A2A origin is no longer approved")?;
        if let Some(tenant) = &self.tenant {
            request["params"]["tenant"] = Value::String(tenant.clone());
        }
        exchange(url, self.bearer.as_deref(), Some(&request)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pin_declared_binding_origin_and_authentication() {
        let source = Url::parse("https://agent.test/card").unwrap();
        let mut card = json!({
            "supportedInterfaces":[
                {"protocolVersion":"0.3","protocolBinding":"JSONRPC","url":"https://agent.test/legacy"},
                {"protocolVersion":"1.0","protocolBinding":"JSONRPC","url":"https://other.test/rpc"}
            ],
            "securitySchemes":{"access":{"httpAuthSecurityScheme":{"scheme":"Bearer"}}},
            "securityRequirements":[{"schemes":{"access":{}}}]
        });
        let allowed = "https://agent.test,https://other.test";
        assert!(select(&card, &source, allowed, Some("example".into())).is_err());
        card["supportedInterfaces"][1]["url"] = json!("https://agent.test/rpc");
        assert!(select(&card, &source, allowed, None).is_err());
        assert_eq!(
            select(&card, &source, allowed, Some("example".into()))
                .unwrap()
                .url,
            "https://agent.test/rpc"
        );
    }
}
