// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{error::Error as StdError, fmt::Write as _, time::Duration};

use brz_http::Client as HttpClient;
use serde_json::Value;

use crate::sse_protocol::TERMINAL_DRAIN_TIMEOUT;

pub fn stream_request(
    client: &HttpClient,
    url: &str,
    body: &Value,
    request_id: &str,
) -> brz_http::Result<brz_http::Request> {
    stream_request_builder(client, url, body, request_id)?.build()
}

pub(crate) fn stream_request_builder(
    client: &HttpClient,
    url: &str,
    body: &Value,
    request_id: &str,
) -> brz_http::Result<brz_http::RequestBuilder> {
    let request = client
        .post(url)?
        .header("content-type", "application/json")
        .header("accept", super::openai_client::OPENAI_ACCEPT)
        .header("X-Request-ID", request_id)
        .json(body);
    // The Source client identity (`AsyncOpenAI`) on the streaming path; the
    // executor-manager dispatch applies the same shared set.
    Ok(super::package_runtime::authorize(
        super::openai_client::apply_openai_client_headers(request),
        url,
    ))
}

/// `_drain_terminal_stream`: finish the HTTP response framing after a
/// delivered terminal event by reading the remaining body for up to one
/// second. Read errors are ignored because the terminal state is already
/// persisted and delivered.
pub async fn drain_terminal_stream(response: &mut brz_http::Response) {
    let drain = async { while let Ok(Some(_)) = response.chunk().await {} };
    let _ = tokio::time::timeout(TERMINAL_DRAIN_TIMEOUT, drain).await;
}

const STREAM_TRANSPORT_ERROR_PREFIX: &str = "Chat Shell SSE stream read failed";
const ERROR_SOURCE_DEPTH: usize = 8;

pub struct StreamTransportFailure {
    pub message: String,
    pub error_code: &'static str,
}

/// Render a stream transport failure without hiding the underlying cause behind
/// reqwest's generic body-decode message.
pub fn stream_transport_failure(
    error: &brz_http::Error,
    read_timeout: Duration,
) -> StreamTransportFailure {
    if error.is_timeout() {
        StreamTransportFailure {
            message: format!(
                "Chat Shell SSE stream read timed out after {}s without data",
                read_timeout.as_secs()
            ),
            error_code: "timeout_error",
        }
    } else {
        StreamTransportFailure {
            message: format!(
                "{STREAM_TRANSPORT_ERROR_PREFIX}: {}",
                error_source_chain(error)
            ),
            error_code: "network_error",
        }
    }
}

/// Include the nested transport errors that reqwest omits from `Display`.
fn error_source_chain(error: &(dyn StdError + 'static)) -> String {
    let mut detail = error.to_string();
    let mut source = error.source();
    for _ in 0..ERROR_SOURCE_DEPTH {
        let Some(cause) = source else {
            break;
        };
        let cause_detail = cause.to_string();
        if !cause_detail.is_empty() && !detail.contains(&cause_detail) {
            write!(&mut detail, ": {cause_detail}").expect("writing to a String cannot fail");
        }
        source = cause.source();
    }
    detail
}

#[cfg(test)]
mod tests {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
        time::Duration,
    };

    use super::stream_transport_failure;

    fn serve(response: &'static [u8], pause: Duration) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test listener binds");
        let address = listener.local_addr().expect("test listener address");
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("test client connects");
            let mut request = [0; 1024];
            let _ = socket.read(&mut request);
            socket.write_all(response).expect("test response writes");
            socket.flush().expect("test response flushes");
            thread::sleep(pause);
        });
        (format!("http://{address}/stream"), server)
    }

    async fn first_read_failure(url: &str, read_timeout: Duration) -> brz_http::Error {
        let client = brz_http::Client::builder()
            .read_timeout(read_timeout)
            .build()
            .expect("test client builds");
        let mut response = client
            .get(url)
            .expect("test request builds")
            .send()
            .await
            .expect("test response headers arrive");
        loop {
            match response.chunk().await {
                Ok(Some(_)) => {}
                Ok(None) => panic!("test response unexpectedly completed without a read error"),
                Err(error) => return error,
            }
        }
    }

    #[tokio::test]
    async fn a_truncated_response_is_a_network_failure_with_the_transport_cause() {
        let (url, server) = serve(
            b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial",
            Duration::ZERO,
        );

        let error = first_read_failure(&url, Duration::from_secs(1)).await;
        server.join().expect("test server exits");

        let failure = stream_transport_failure(&error, Duration::from_secs(1));
        assert_eq!(failure.error_code, "network_error");
        assert_eq!(
            failure.message,
            "Chat Shell SSE stream read failed: error decoding response body: request or response body error: error reading a body from connection: end of file before message length reached"
        );
    }

    #[tokio::test]
    async fn a_stalled_stream_read_is_a_timeout() {
        let (url, server) = serve(b"HTTP/1.1 200 OK\r\n\r\n", Duration::from_millis(500));
        let read_timeout = Duration::from_millis(200);

        let error = first_read_failure(&url, read_timeout).await;
        server.join().expect("test server exits");

        assert!(error.is_timeout());
        let failure = stream_transport_failure(&error, read_timeout);
        assert_eq!(failure.error_code, "timeout_error");
        assert_eq!(
            failure.message,
            "Chat Shell SSE stream read timed out after 0s without data"
        );
    }
}
