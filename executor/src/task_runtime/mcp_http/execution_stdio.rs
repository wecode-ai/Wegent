// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{collections::BTreeMap, env, time::Duration};

use reqwest::{header::CONTENT_TYPE, StatusCode};
use tokio::io::{AsyncBufRead, AsyncWrite, AsyncWriteExt, BufReader};
use uuid::Uuid;
use wegent_subprocess::line_reader::LineReader;

const STDIO_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) struct Route {
    pub(super) path: &'static str,
    pub(super) port_env: &'static str,
    pub(super) token_env: &'static str,
    pub(super) label: &'static str,
    pub(super) max_frame_bytes: usize,
    pub(super) request_timeout: Duration,
}

impl Route {
    pub(super) fn environment(&self, port: u16, token: Uuid) -> BTreeMap<String, String> {
        BTreeMap::from([
            (self.port_env.to_owned(), port.to_string()),
            (self.token_env.to_owned(), token.to_string()),
        ])
    }

    pub(super) async fn run(&self) -> Result<(), String> {
        let port = env::var(self.port_env)
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port > 0)
            .ok_or_else(|| format!("Missing {} port", self.label))?;
        let token = env::var(self.token_env)
            .ok()
            .and_then(|value| Uuid::parse_str(&value).ok())
            .ok_or_else(|| format!("Missing {} credential", self.label))?;
        self.forward(
            port,
            token,
            BufReader::new(tokio::io::stdin()),
            tokio::io::stdout(),
        )
        .await
    }

    // Keep frames in order and respect an EOF after the last request (stdio can
    // be half-closed). Killing the bridge drops its in-flight HTTP request;
    // the hosted execution lease independently cancels its server callback.
    pub(super) async fn forward(
        &self,
        port: u16,
        token: Uuid,
        reader: impl AsyncBufRead + Unpin,
        mut writer: impl AsyncWrite + Unpin,
    ) -> Result<(), String> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(self.request_timeout)
            .build()
            .map_err(|_| format!("Could not create the {} transport", self.label))?;
        let url = format!("http://127.0.0.1:{port}{}", self.path);
        let mut reader = LineReader::new(reader);
        let mut line = String::new();
        while reader
            .read_bounded_line(&mut line, self.max_frame_bytes)
            .await
            .map_err(|error| error.to_string())?
            != 0
        {
            if line.trim().is_empty() {
                line.clear();
                continue;
            }
            let response = client
                .post(&url)
                .bearer_auth(token)
                .header(CONTENT_TYPE, "application/json")
                .body(std::mem::take(&mut line))
                .send()
                .await
                .map_err(|_| format!("The {} execution is unavailable", self.label))?;
            match response.status() {
                StatusCode::OK => {
                    let bytes = response
                        .bytes()
                        .await
                        .map_err(|_| format!("Could not read the {} response", self.label))?;
                    tokio::time::timeout(STDIO_WRITE_TIMEOUT, async {
                        writer.write_all(&bytes).await?;
                        writer.write_all(b"\n").await?;
                        writer.flush().await
                    })
                    .await
                    .map_err(|_| format!("Writing the {} response timed out", self.label))?
                    .map_err(|error| error.to_string())?;
                }
                StatusCode::ACCEPTED => {}
                _ => return Err(format!("The {} execution is unavailable", self.label)),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::HeaderMap, routing::post, Json, Router};
    use serde_json::{json, Value};
    use tokio::net::TcpListener;

    fn route(timeout: Duration) -> Route {
        Route {
            path: "/execution/command-mcp",
            port_env: "TEST_EXECUTION_MCP_PORT",
            token_env: "TEST_EXECUTION_MCP_TOKEN",
            label: "Test MCP",
            max_frame_bytes: 1024,
            request_timeout: timeout,
        }
    }

    #[tokio::test]
    async fn forwards_frames_and_omits_notification_responses() {
        let token = Uuid::new_v4();
        let expected = format!("Bearer {token}");
        let route = route(Duration::from_secs(2));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(
            route.path,
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let authorized = headers
                    .get("authorization")
                    .and_then(|header| header.to_str().ok())
                    == Some(expected.as_str());
                async move {
                    assert!(authorized);
                    match body.get("id") {
                        Some(id) => (StatusCode::OK, Json(json!({"id": id, "result": {}}))),
                        None => (StatusCode::ACCEPTED, Json(Value::Null)),
                    }
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut output = Vec::new();
        route
            .forward(
                port,
                token,
                &b"  \n{\"id\":0}\n{\"method\":\"notifications/initialized\"}\n{\"id\":2}\n"[..],
                &mut output,
            )
            .await
            .unwrap();
        server.abort();
        assert_eq!(
            output,
            b"{\"id\":0,\"result\":{}}\n{\"id\":2,\"result\":{}}\n"
        );
    }

    #[tokio::test]
    async fn caps_each_request_and_rejects_oversized_frames() {
        let route = route(Duration::from_millis(100));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(route.path, post(|| std::future::pending::<StatusCode>()));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut output = Vec::new();
        let oversized = vec![b' '; route.max_frame_bytes + 1];
        let rejected = route
            .forward(port, Uuid::new_v4(), oversized.as_slice(), &mut output)
            .await
            .unwrap_err();
        assert!(rejected.contains("line exceeds limit"));

        let timed_out = tokio::time::timeout(
            Duration::from_secs(2),
            route.forward(port, Uuid::new_v4(), &b"{}\n"[..], &mut output),
        )
        .await
        .expect("forwarding must have its own deadline")
        .unwrap_err();
        assert_eq!(timed_out, "The Test MCP execution is unavailable");
        assert!(output.is_empty());
        server.abort();
    }
}
