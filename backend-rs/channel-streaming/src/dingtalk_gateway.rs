// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Exchange DingTalk app credentials for a Stream WebSocket ticket.

use std::net::Ipv4Addr;
use std::time::Duration;

use anyhow::{Result, anyhow, ensure};
use brz_http::{Client, ClientBuilder, Url, reqwest};
use serde::{Deserialize, Serialize};

use crate::dingtalk_card::CardCredentials;

/// Stream configuration that retrying cannot repair. This mirrors the Python
/// SDK's `InvalidProxy`/`InvalidURI` class, which the channel worker stops on
/// instead of retrying forever.
#[derive(Debug)]
pub struct InvalidStreamConfiguration(String);

impl InvalidStreamConfiguration {
    pub fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl std::fmt::Display for InvalidStreamConfiguration {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for InvalidStreamConfiguration {}

/// Build an error that [is_invalid_stream_configuration] recognizes.
pub fn invalid_stream_configuration(message: impl Into<String>) -> anyhow::Error {
    anyhow::Error::new(InvalidStreamConfiguration::new(message))
}

/// Whether a Stream attempt failed on configuration that a reconnect cannot fix.
pub fn is_invalid_stream_configuration(error: &anyhow::Error) -> bool {
    error.downcast_ref::<InvalidStreamConfiguration>().is_some()
}

const OPEN_URL: &str = "https://api.dingtalk.com/v1.0/gateway/connections/open";
/// The Source opens the gateway through `requests.post` without a request or
/// read deadline, and the channel worker cancels the call when it shuts down.
/// The transport always carries a read timeout, so pin a bound long enough for
/// a slow gateway instead of inheriting a short per-attempt deadline.
const OPEN_RESPONSE_TIMEOUT: Duration = Duration::from_secs(300);
const USER_AGENT: &str = "DingTalkStream/1.0 SDK/0.24.3 Python/3.12.11 (+https://github.com/open-dingtalk/dingtalk-stream-sdk-python)";
// The gateway's union-stream SDK marker used by the Python channel provider.
const UNION_STREAM_UA: &str = "dingtalk-sdk-python/v0.24.3-union";

/// Source topics that a DingTalk channel consumer registers for its callbacks.
#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
pub enum CallbackTopic {
    #[serde(rename = "/v1.0/im/bot/messages/get")]
    ChatbotMessage,
    #[serde(rename = "/v1.0/card/instances/callback")]
    CardAction,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenRequest<'a> {
    client_id: &'a str,
    client_secret: &'a str,
    subscriptions: Vec<Subscription>,
    ua: &'static str,
    local_ip: Ipv4Addr,
}

#[derive(Serialize)]
struct Subscription {
    #[serde(rename = "type")]
    kind: &'static str,
    topic: CallbackTopic,
}

#[derive(Deserialize)]
struct OpenResponse {
    endpoint: String,
    ticket: String,
}

/// One short-lived WSS URL. The ticket authorizes the socket and is sensitive.
pub struct StreamTicket(Url);

impl StreamTicket {
    /// Consume the ticket to initiate its WebSocket handshake.
    pub fn into_websocket_url(self) -> Url {
        self.0
    }
}

/// The process-owned HTTPS client for opening DingTalk Stream connections.
pub struct StreamGateway(Client);

impl StreamGateway {
    /// Use the deployment trust configuration and keep credentials at the fixed origin.
    pub fn new(builder: ClientBuilder) -> Result<Self> {
        let http = builder
            .configure(|builder| {
                builder
                    .http1_only()
                    .redirect(reqwest::redirect::Policy::none())
                    // The open request waits until the gateway answers; a
                    // transport-wide read deadline must not abort the channel's
                    // only way to open its Stream session. The WebSocket
                    // handshake keeps its own independent SOCKET_TIMEOUT.
                    .read_timeout(OPEN_RESPONSE_TIMEOUT)
            })
            .build()
            .map_err(|_| anyhow!("DingTalk Stream could not build its HTTPS client"))?;
        Ok(Self(http))
    }

    /// Open the gateway for the callback topics handled by this channel consumer.
    pub async fn open_stream(
        &self,
        credentials: &CardCredentials,
        local_ip: Ipv4Addr,
        topics: &[CallbackTopic],
    ) -> Result<StreamTicket> {
        open_at(&self.0, OPEN_URL, credentials, local_ip, topics).await
    }

    pub(crate) fn websocket_client(&self) -> &Client {
        &self.0
    }
}

async fn open_at(
    http: &Client,
    url: &str,
    credentials: &CardCredentials,
    local_ip: Ipv4Addr,
    topics: &[CallbackTopic],
) -> Result<StreamTicket> {
    if credentials.client_id.is_empty() || credentials.client_secret.is_empty() {
        return Err(invalid_stream_configuration(
            "DingTalk Stream requires app credentials",
        ));
    }
    if topics.is_empty() {
        return Err(invalid_stream_configuration(
            "DingTalk Stream requires callback topics",
        ));
    }
    let body = OpenRequest {
        client_id: &credentials.client_id,
        client_secret: &credentials.client_secret,
        subscriptions: topics
            .iter()
            .map(|&topic| Subscription {
                kind: "CALLBACK",
                topic,
            })
            .collect(),
        ua: UNION_STREAM_UA,
        local_ip,
    };
    let response = http
        .post(url)
        .map_err(|_| anyhow!("DingTalk Stream open could not build its request"))?
        .header("accept", "application/json")
        .header("user-agent", USER_AGENT)
        .json(&body)
        .send()
        .await
        .map_err(|_| anyhow!("DingTalk Stream open request failed"))?;
    let status = response.status();
    ensure!(
        status.is_success(),
        "DingTalk Stream open returned HTTP {status}"
    );
    let result: OpenResponse = response
        .json()
        .await
        .map_err(|_| anyhow!("DingTalk Stream open returned an invalid response"))?;
    websocket_ticket(result)
}

fn websocket_ticket(result: OpenResponse) -> Result<StreamTicket> {
    let mut endpoint = Url::parse(&result.endpoint).map_err(|_| {
        invalid_stream_configuration("DingTalk Stream returned an invalid WebSocket endpoint")
    })?;
    if !(endpoint.scheme() == "wss"
        && endpoint.host().is_some()
        && endpoint.username().is_empty()
        && endpoint.password().is_none()
        && endpoint.fragment().is_none()
        && !endpoint.query_pairs().any(|(key, _)| key == "ticket"))
    {
        return Err(invalid_stream_configuration(
            "DingTalk Stream returned an invalid WebSocket endpoint",
        ));
    }
    if result.ticket.is_empty() {
        return Err(invalid_stream_configuration(
            "DingTalk Stream ticket is empty",
        ));
    }
    endpoint
        .query_pairs_mut()
        .append_pair("ticket", &result.ticket);
    Ok(StreamTicket(endpoint))
}

#[cfg(test)]
mod tests;
