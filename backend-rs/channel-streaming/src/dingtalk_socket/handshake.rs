// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use anyhow::{Context, Result, anyhow, bail, ensure};
use brz_http::{Client, Url, reqwest};
use reqwest::StatusCode;
use reqwest::header::{
    CONNECTION, HeaderMap, HeaderName, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS,
    SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_PROTOCOL, SEC_WEBSOCKET_VERSION, UPGRADE, USER_AGENT,
};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::handshake::{client::generate_key, derive_accept_key};
use yawc::{Options, Role, WebSocket};

use super::SOCKET_TIMEOUT;

const MESSAGE_LIMIT: usize = 1024 * 1024;
pub(super) const DEFLATE_OFFER: &str = "permessage-deflate; client_max_window_bits";
// Match the legacy DingTalk SDK's WebSocket handshake identity.
pub(super) const STREAM_USER_AGENT: &str = "Python/3.12 websockets/15.0.1";

/// Keep deployment proxy and CA settings for the WebSocket HTTP upgrade.
pub(super) async fn upgrade(http: &Client, url: Url) -> Result<WebSocket<reqwest::Upgraded>> {
    timeout(SOCKET_TIMEOUT, perform_upgrade(http, url))
        .await
        .map_err(|_| anyhow!("DingTalk Stream WebSocket handshake timed out"))?
}

async fn perform_upgrade(http: &Client, mut url: Url) -> Result<WebSocket<reqwest::Upgraded>> {
    // reqwest performs the HTTP/1.1 handshake over the same transport as the
    // gateway POST. The ticket URL is sensitive and must never appear in errors.
    let scheme = if url.scheme() == "wss" {
        "https"
    } else {
        "http"
    };
    url.set_scheme(scheme)
        .map_err(|_| anyhow!("DingTalk Stream WebSocket endpoint has an invalid scheme"))?;
    let key = generate_key();
    let mut response = http
        .get(url)
        .map_err(|_| anyhow!("DingTalk Stream WebSocket handshake request failed"))?
        .header(CONNECTION, "Upgrade")
        .header(UPGRADE, "websocket")
        .header(SEC_WEBSOCKET_VERSION, "13")
        .header(SEC_WEBSOCKET_KEY, &key)
        .header(SEC_WEBSOCKET_EXTENSIONS, DEFLATE_OFFER)
        .header(USER_AGENT, STREAM_USER_AGENT)
        .send_without_slow_log()
        .await
        .map_err(|_| anyhow!("DingTalk Stream WebSocket handshake request failed"))?;
    let status = response.status();
    if status != StatusCode::SWITCHING_PROTOCOLS {
        // The WebSocket handshake reads the complete HTTP refusal. Keep the
        // connection open through its body without retaining or logging it.
        let mut remaining = MESSAGE_LIMIT;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| anyhow!("DingTalk Stream WebSocket refusal body was incomplete"))?
        {
            remaining = remaining
                .checked_sub(chunk.len())
                .context("DingTalk Stream WebSocket refusal body exceeded its limit")?;
        }
        bail!("DingTalk Stream WebSocket handshake returned HTTP {status}");
    }
    let extension = validate_headers(response.headers(), &key)?.map(str::to_owned);
    let stream = response
        .upgrade()
        .await
        .map_err(|_| anyhow!("DingTalk Stream WebSocket upgrade failed"))?;
    let options = Options::default()
        .with_utf8()
        .with_max_payload_read(MESSAGE_LIMIT + 1)
        .with_max_read_buffer(MESSAGE_LIMIT + 1)
        .with_balanced_compression();
    WebSocket::from_stream_with_extensions(stream, Role::Client, extension.as_deref(), options)
        .map_err(|_| anyhow!("DingTalk Stream WebSocket could not activate negotiated compression"))
}

fn validate_headers<'a>(headers: &'a HeaderMap, key: &str) -> Result<Option<&'a str>> {
    ensure!(
        has_token(headers, CONNECTION, "upgrade")
            && has_token(headers, UPGRADE, "websocket")
            && headers
                .get(SEC_WEBSOCKET_ACCEPT)
                .is_some_and(|accepted| accepted == &derive_accept_key(key.as_bytes()))
            && headers.get_all(SEC_WEBSOCKET_ACCEPT).iter().count() == 1
            && !headers.contains_key(SEC_WEBSOCKET_PROTOCOL),
        "DingTalk Stream WebSocket handshake returned invalid upgrade headers"
    );
    let extensions = headers.get_all(SEC_WEBSOCKET_EXTENSIONS);
    let mut values = extensions.iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    let value = value
        .to_str()
        .map_err(|_| anyhow!("DingTalk Stream WebSocket returned invalid extension negotiation"))?;
    ensure!(
        values.next().is_none() && valid_deflate_reply(value),
        "DingTalk Stream WebSocket returned invalid extension negotiation"
    );
    Ok(Some(value))
}

fn valid_deflate_reply(value: &str) -> bool {
    let mut fields = value.split(';').map(str::trim);
    if fields.next() != Some("permessage-deflate") {
        return false;
    }
    let mut seen = std::collections::BTreeSet::new();
    fields.all(|field| {
        let (name, value) = field
            .split_once('=')
            .map_or((field, None), |(name, value)| {
                (name.trim(), Some(value.trim()))
            });
        seen.insert(name)
            && match name {
                "client_no_context_takeover" | "server_no_context_takeover" => value.is_none(),
                "client_max_window_bits" | "server_max_window_bits" => value.is_some_and(|bits| {
                    // The DEFLATE backend supports windows from 9 bits.
                    matches!(bits, "9" | "10" | "11" | "12" | "13" | "14" | "15")
                }),
                _ => false,
            }
    })
}

fn has_token(headers: &HeaderMap, name: HeaderName, expected: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|token| token.trim().eq_ignore_ascii_case(expected))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_supported_single_permessage_deflate_replies() {
        for valid in [
            "permessage-deflate",
            "permessage-deflate; client_max_window_bits=12; server_max_window_bits=13; server_no_context_takeover; client_no_context_takeover",
        ] {
            assert!(valid_deflate_reply(valid), "{valid}");
        }
        for invalid in [
            "permessage-deflate; client_max_window_bits",
            "permessage-deflate; client_max_window_bits=16",
            "permessage-deflate; client_max_window_bits=8",
            "permessage-deflate; server_max_window_bits=7",
            "permessage-deflate; server_no_context_takeover=0",
            "permessage-deflate; client_no_context_takeover; client_no_context_takeover",
            "permessage-deflate, another-extension",
            "another-extension",
        ] {
            assert!(!valid_deflate_reply(invalid), "{invalid}");
        }
    }

    #[tokio::test]
    async fn a_finite_refusal_waits_for_the_http_body_after_headers() {
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        use tokio::sync::oneshot;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint =
            Url::parse(&format!("ws://{}/connect", listener.local_addr().unwrap())).unwrap();
        let (headers_sent, headers) = oneshot::channel();
        let (send_body, body) = oneshot::channel();
        let server = tokio::spawn(async move {
            let mut stream = BufReader::new(listener.accept().await.unwrap().0);
            loop {
                let mut line = String::new();
                assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
            }
            stream
                .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 12\r\n\r\n")
                .await
                .unwrap();
            headers_sent.send(()).unwrap();
            body.await.unwrap();
            stream.write_all(b"Bad Request\n").await.unwrap();
        });
        let mut client = tokio::spawn(async move {
            let http = Client::from(reqwest::Client::builder().no_proxy().build().unwrap());
            upgrade(&http, endpoint).await.err().unwrap()
        });
        headers.await.unwrap();
        assert!(
            timeout(Duration::from_millis(100), &mut client)
                .await
                .is_err()
        );
        send_body.send(()).unwrap();
        let error = client.await.unwrap().to_string();
        assert_eq!(
            error,
            "DingTalk Stream WebSocket handshake returned HTTP 400 Bad Request"
        );
        server.await.unwrap();
    }
}
