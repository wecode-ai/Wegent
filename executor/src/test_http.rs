// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/// Bind before spawning so callers can issue requests as soon as this returns.
/// Tests retain the task handle to control shutdown and transport failures.
pub(crate) async fn serve_socket(
    app: axum::Router,
) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (address, server)
}

pub(crate) async fn serve_http(app: axum::Router) -> (String, tokio::task::JoinHandle<()>) {
    let (address, server) = serve_socket(app).await;
    (format!("http://{address}"), server)
}
