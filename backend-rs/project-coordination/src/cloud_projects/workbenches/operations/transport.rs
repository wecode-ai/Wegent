// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{
    FastApiError, Method, ResultValue, StatusCode, Value, field, invalid, json, unavailable,
};
use brz_http::reqwest::{Client, redirect, retry};
use std::{sync::OnceLock, time::Duration};

fn offline() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Application service unavailable",
    )
}

fn origin(value: &str, local: bool) -> Result<String, FastApiError> {
    let url = url::Url::parse(value).map_err(|_| offline())?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "[::1]"));
    if !matches!(url.scheme(), "http" | "https")
        || !(loopback || (!local && url.scheme() == "https"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(offline());
    }
    Ok(url.origin().ascii_serialization())
}

fn client() -> Result<&'static Client, FastApiError> {
    static CLIENT: OnceLock<Option<Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .no_proxy()
                .redirect(redirect::Policy::none())
                .retry(retry::never())
                .timeout(Duration::from_secs(60))
                .connect_timeout(Duration::from_secs(5))
                .build()
                .ok()
        })
        .as_ref()
        .ok_or_else(offline)
}

pub(super) struct Gateway {
    origin: String,
    auth: Option<String>,
}
impl Gateway {
    pub(super) fn user(authorization: Option<&str>) -> Result<Self, FastApiError> {
        Ok(Self {
            origin: origin(
                &std::env::var("WEGENT_WORKBENCH_API_ORIGIN").map_err(|_| offline())?,
                false,
            )?,
            auth: Some(
                authorization
                    .filter(|a| a.starts_with("Bearer "))
                    .ok_or_else(unavailable)?
                    .to_owned(),
            ),
        })
    }

    pub(super) async fn get(&self, path: &str) -> ResultValue {
        self.send(Method::GET, path, &Value::Null).await
    }

    pub(super) async fn send(&self, method: Method, path: &str, params: &Value) -> ResultValue {
        let body = self.request(method, path, params).await?;
        serde_json::from_slice(&body).map_err(|_| offline())
    }

    pub(super) async fn request(
        &self,
        method: Method,
        path: &str,
        params: &Value,
    ) -> Result<Vec<u8>, FastApiError> {
        self.request_scoped(method, path, params, None).await
    }

    async fn request_scoped(
        &self,
        method: Method,
        path: &str,
        params: &Value,
        scope: Option<&str>,
    ) -> Result<Vec<u8>, FastApiError> {
        let mut req = client()?.request(method, format!("{}{path}", self.origin));
        if let Some(slug) = scope {
            req = req.header("X-Connector-App", slug);
        }
        if path == "/v1/chat/completions" {
            req = req.timeout(Duration::from_secs(120));
        }
        if let Some(auth) = &self.auth {
            req = req.header("Authorization", auth);
        }
        if !params.is_null() {
            req = req
                .header("Content-Type", "application/json")
                .body(serde_json::to_vec(params).map_err(|_| invalid())?);
        }
        let mut response = req.send().await.map_err(|_| offline())?;
        if !response.status().is_success() {
            let status = match response.status().as_u16() {
                400 | 422 => return Err(invalid()),
                403 | 404 => return Err(unavailable()),
                401 => StatusCode::UNAUTHORIZED,
                409 => StatusCode::CONFLICT,
                429 => StatusCode::TOO_MANY_REQUESTS,
                _ => StatusCode::BAD_GATEWAY,
            };
            return Err(FastApiError::detail(status, "Application operation failed"));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| offline())? {
            if chunk.len() > (4 * 1024 * 1024usize).saturating_sub(body.len()) {
                return Err(offline());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }

    pub(super) async fn connector_tool(
        &self,
        connection: &str,
        name: &str,
    ) -> Result<(Self, Value), FastApiError> {
        let token = self
            .send(Method::POST, "/api/connector-runtime/token", &json!({}))
            .await?;
        let connector = Self {
            origin: self.origin.clone(),
            auth: Some(format!(
                "Bearer {}",
                token["access_token"].as_str().ok_or_else(offline)?
            )),
        };
        let bytes = connector
            .request_scoped(
                Method::GET,
                "/api/connector-runtime/tools",
                &Value::Null,
                Some(connection),
            )
            .await?;
        let mut catalog: Value = serde_json::from_slice(&bytes).map_err(|_| offline())?;
        let tools = catalog["tools"].as_array_mut().ok_or_else(unavailable)?;
        let mut candidates = tools
            .iter_mut()
            .filter(|tool| tool["name"] == name && tool["app_slug"] == connection);
        let tool = candidates.next().ok_or_else(unavailable)?.take();
        if candidates.next().is_some() {
            return Err(unavailable());
        }
        Ok((connector, tool))
    }
}

fn inference_endpoint() -> Result<(String, String), FastApiError> {
    let endpoint = std::env::var("WEGENT_WORKBENCH_MODEL_ORIGIN").map_err(|_| offline())?;
    let model = std::env::var("WEGENT_WORKBENCH_MODEL").map_err(|_| offline())?;
    if model.trim().is_empty() {
        return Err(offline());
    }
    Ok((origin(&endpoint, true)?, model))
}

pub(in super::super) fn inference_configured() -> bool {
    inference_endpoint().is_ok()
}

pub(super) async fn local_inference(params: &Value) -> ResultValue {
    let (endpoint, model) = inference_endpoint()?;
    let gateway = Gateway {
        origin: endpoint,
        auth: std::env::var("WEGENT_WORKBENCH_MODEL_KEY")
            .ok()
            .map(|key| format!("Bearer {key}")),
    };
    let instruction = field(params, "instruction", 16384)?;
    let input = params["input"].as_object().ok_or_else(invalid)?;
    let payload = json!({
        "model":model,"temperature":0,"stream":false,
        "messages":[
            {"role":"system","content":instruction},
            {"role":"user","content":serde_json::to_string(input).map_err(|_|invalid())?}
        ]
    });
    let result = gateway
        .send(Method::POST, "/v1/chat/completions", &payload)
        .await?;
    let text = field(&result["choices"][0]["message"], "content", 65536).map_err(|_| offline())?;
    Ok(json!({"model":model,"text":text}))
}

#[cfg(test)]
mod tests {
    use super::origin;
    #[test]
    fn local_inference_is_loopback_only() {
        for url in [
            "http://localhost.example",
            "https://remote.example",
            "http://127.0.0.1:8099/private",
            "http://127.0.0.1:8080#url",
            "http://user@127.0.0.1",
        ] {
            assert!(origin(url, true).is_err());
        }
        assert_eq!(
            origin("http://127.0.0.1:8080/", true).unwrap(),
            "http://127.0.0.1:8080"
        );
    }
}
