// SPDX-License-Identifier: Apache-2.0
//! DingTalk's app login and JSAPI credentials have separate lifetimes.
use crate::config::optional_env_or_dotenv;
use anyhow::{Result, bail};
use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use serde_json::{Value, json};
use std::time::Duration;

const API: &str = "https://api.dingtalk.com/v1.0/oauth2";
const LOGIN: &str = "dingtalk:access_token";
const ACCESS: &str = "dingtalk:jsapi_access_token";
const TICKET: &str = "dingtalk:jsapi_ticket";

pub(super) struct Provider<'a> {
    redis: Option<&'a RedisService>,
    client: brz_http::Client,
    key: String,
    secret: String,
}
pub(super) fn secret() -> String {
    optional_env_or_dotenv("DINGTALK_CLIENT_SECRET").unwrap_or_default()
}
fn ttl(response: &Value) -> u64 {
    response["expireIn"]
        .as_u64()
        .unwrap_or(7200)
        .saturating_sub(600)
        .max(600)
}
fn string<'a>(doc: &'a Value, key: &str) -> Option<&'a str> {
    doc[key].as_str().filter(|s| !s.is_empty())
}

impl<'a> Provider<'a> {
    pub(super) fn new(redis: Option<&'a RedisService>) -> Result<Self> {
        let timeout = Duration::from_secs(30);
        Ok(Self {
            redis,
            client: brz_http::Client::builder()
                .connect_timeout(timeout)
                .read_timeout(timeout)
                .timeout(timeout)
                .build()?,
            key: optional_env_or_dotenv("DINGTALK_CLIENT_ID").unwrap_or_default(),
            secret: secret(),
        })
    }
    async fn cached(&self, key: &str) -> Option<String> {
        let bytes: brz_redis::RedisBytes = self.redis?.get(key).await.ok()??;
        serde_json::from_slice::<String>(bytes.as_ref())
            .ok()
            .filter(|s| !s.is_empty())
    }
    async fn save(&self, key: &str, value: &str, seconds: u64) {
        if let Some(redis) = self.redis {
            let options = SetOptions::default().with_expiration(SetExpiration::Seconds(seconds));
            let _ = redis.set_with(key, json!(value).to_string(), options).await;
        }
    }
    async fn post(&self, url: &str, body: Option<Value>, access: Option<&str>) -> Result<Value> {
        let mut request = self.client.post(url)?;
        if let Some(body) = body {
            request = request.json(&body);
        }
        if let Some(token) = access {
            request = request.header("x-acs-dingtalk-access-token", token);
        }
        let response = request.send().await?;
        let status = response.status();
        if !status.is_success() {
            let category = if status.is_client_error() {
                "Client error"
            } else if status.is_server_error() {
                "Server error"
            } else {
                "Redirect response"
            };
            let path = url.split('?').next().unwrap_or_default();
            bail!(
                "{category} '{status}' for url '{path}'\nFor more information check: https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/{}",
                status.as_u16()
            );
        }
        Ok(response.json().await?)
    }
    pub(super) async fn ticket(&self) -> Result<String> {
        if let Some(ticket) = self.cached(TICKET).await {
            return Ok(ticket);
        }
        let token = if let Some(token) = self.cached(ACCESS).await {
            token
        } else {
            let data = self
                .post(
                    &format!("{API}/accessToken"),
                    Some(json!({"appKey":self.key,"appSecret":self.secret})),
                    None,
                )
                .await?;
            let Some(token) = string(&data, "accessToken") else {
                bail!("Header value must be str or bytes, not <class 'NoneType'>");
            };
            self.save(ACCESS, token, ttl(&data)).await;
            token.to_owned()
        };
        let data = self
            .post(&format!("{API}/jsapiTickets"), None, Some(&token))
            .await?;
        let Some(ticket) = string(&data, "jsapiTicket") else {
            return Ok("None".into());
        };
        self.save(TICKET, ticket, ttl(&data)).await;
        Ok(ticket.to_owned())
    }
    pub(super) async fn employee(&self, code: &str) -> Result<Option<String>> {
        let token = if let Some(token) = self.cached(LOGIN).await {
            token
        } else {
            let corp = optional_env_or_dotenv("DINGTALK_CORP_ID").unwrap_or_default();
            let data=self.post(&format!("{API}/{corp}/token"),Some(json!({"client_id":self.key,"client_secret":self.secret,"grant_type":"client_credentials"})),None).await?;
            let Some(token) = string(&data, "access_token") else {
                bail!(
                    "Failed to get access token: {}",
                    crate::json_compat::python_repr(&data)
                );
            };
            self.save(LOGIN, token, 6000).await;
            token.to_owned()
        };
        let url =
            format!("https://oapi.dingtalk.com/topapi/v2/user/getuserinfo?access_token={token}");
        let data = self.post(&url, Some(json!({"code":code})), None).await?;
        let user = &data["result"];
        Ok(string(user, "unionid").map(|_| string(user, "userid").unwrap_or_default().to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refresh_before_expiration() {
        assert_eq!(ttl(&json!({})), 6600);
        assert_eq!(ttl(&json!({"expireIn":50})), 600);
    }
}
