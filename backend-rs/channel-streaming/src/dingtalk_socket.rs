// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! DingTalk Stream WebSocket sessions and the per-channel reconnect lifecycle.

use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use futures_util::stream::FuturesUnordered;
use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::{Instant, interval_at, timeout};
use yawc::{Frame as SocketFrame, OpCode, WebSocket, close::CloseCode};

use crate::dingtalk_card::CardCredentials;
use crate::dingtalk_gateway::{
    CallbackTopic, StreamGateway, invalid_stream_configuration, is_invalid_stream_configuration,
};

mod handshake;
mod protocol;
#[cfg(test)]
mod tests;

pub use protocol::{CallbackResponse, StreamEvent};

const CALLBACK_TOPICS: [CallbackTopic; 2] =
    [CallbackTopic::ChatbotMessage, CallbackTopic::CardAction];
const MAX_PENDING_CALLBACKS: usize = 16;
const MAX_RETRIES: u32 = 10;
const HEARTBEAT: Duration = Duration::from_secs(20);
const SOCKET_TIMEOUT: Duration = Duration::from_secs(10);

/// Receive callbacks for a single configured Messager.
pub trait StreamCallback: Sync {
    fn connection_changed(&self, _connected: bool) {}
    fn handle(&self, event: StreamEvent) -> impl Future<Output = CallbackResponse> + Send;
}

/// Run the DingTalk Stream worker for one channel. Dropping this future closes
/// the connection, drops outstanding callback futures, and cancels any backoff.
pub async fn run_stream(
    channel_id: i64,
    gateway: &StreamGateway,
    credentials: &CardCredentials,
    callback: &impl StreamCallback,
) -> Result<()> {
    if credentials.client_id.is_empty() || credentials.client_secret.is_empty() {
        return Err(invalid_stream_configuration(
            "DingTalk Stream requires app credentials",
        ));
    }
    retry_sessions(channel_id, || async move {
        let ticket = gateway
            .open_stream(credentials, stream_local_ip()?, &CALLBACK_TOPICS)
            .await?;
        let socket =
            handshake::upgrade(gateway.websocket_client(), ticket.into_websocket_url()).await?;
        tracing::info!(channel_id, "DingTalk Stream connected");
        callback.connection_changed(true);
        let result = dispatch(channel_id, socket, callback).await;
        callback.connection_changed(false);
        result
    })
    .await
}

fn stream_local_ip() -> Result<Ipv4Addr> {
    // The Source SDK uses a UDP route lookup, which sends no packet.
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
    socket
        .connect((Ipv4Addr::new(8, 8, 8, 8), 80))
        .context("could not determine the DingTalk Stream local IPv4 route")?;
    let SocketAddr::V4(address) = socket.local_addr()? else {
        bail!("DingTalk Stream route did not select an IPv4 address");
    };
    Ok(*address.ip())
}

async fn retry_sessions<F>(channel_id: i64, mut connect: impl FnMut() -> F) -> Result<()>
where
    F: Future<Output = Result<()>>,
{
    let mut failures = 0;
    loop {
        tracing::info!(channel_id, "DingTalk Stream starting connection");
        let delay = match connect().await {
            Ok(()) => {
                failures = 0;
                Duration::from_secs(1)
            }
            Err(error) => {
                // The source stops on invalid Stream configuration (its
                // InvalidURI/InvalidProxy branch) instead of reconnecting.
                if is_invalid_stream_configuration(&error) {
                    tracing::warn!(channel_id, %error, "DingTalk Stream configuration is invalid; not retrying");
                    return Err(error);
                }
                failures += 1;
                if failures > MAX_RETRIES {
                    return Err(error.context(format!(
                        "DingTalk Stream retries exhausted (channel {channel_id}, {MAX_RETRIES} retries)"
                    )));
                }
                let delay = Duration::from_secs((1 << (failures - 1)).min(60));
                tracing::warn!(channel_id, failures, ?delay, %error, "DingTalk Stream reconnecting");
                delay
            }
        };
        tokio::time::sleep(delay).await;
    }
}

async fn dispatch<S>(
    channel_id: i64,
    mut socket: WebSocket<S>,
    callback: &impl StreamCallback,
) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    use protocol::{Frame, encode_ack, parse_frame};

    let mut pending = FuturesUnordered::new();
    let mut heartbeat = interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut ping_id = 0_u64;
    let mut awaiting_pong = false;

    let disconnect_requested = loop {
        tokio::select! {
            message = socket.next_frame() => match message {
                Ok(message) if matches!(message.opcode(), OpCode::Text | OpCode::Binary) => match parse_frame(channel_id, message.payload())? {
                    // Reject overload without blocking SYSTEM ping and disconnect frames.
                    Frame::Callback(event) if pending.len() >= MAX_PENDING_CALLBACKS => {
                        let ack = protocol::callback_ack(&event.message_id, CallbackResponse {
                            code: 503,
                            response: "DingTalk callback capacity exhausted".into(),
                        })?;
                        send(&mut socket, SocketFrame::text(ack.into_data())).await?;
                    }
                    Frame::Callback(event) => pending.push(async move {
                        let message_id = event.message_id.clone();
                        (message_id, callback.handle(event).await)
                    }),
                    Frame::Ack { message_id, message, code, data, disconnect } => {
                        let ack = encode_ack(&message_id, message, code, &data)?;
                        send(&mut socket, SocketFrame::text(ack.into_data())).await?;
                        if disconnect {
                            break true;
                        }
                    }
                    Frame::Ignore => {}
                },
                Ok(message) if message.opcode() == OpCode::Ping => flush(&mut socket).await?,
                Ok(message) if message.opcode() == OpCode::Pong => {
                    if message.payload() == ping_id.to_be_bytes().as_slice() {
                        awaiting_pong = false;
                    }
                }
                Ok(message) if message.opcode() == OpCode::Close => {
                    if message.close_code().is_some_and(|code| !matches!(code, CloseCode::Normal | CloseCode::Away)) {
                        bail!("DingTalk Stream closed abnormally");
                    }
                    flush(&mut socket).await?;
                    break false;
                }
                Ok(_) => {}
                Err(_) => bail!("DingTalk Stream WebSocket receive failed"),
            },
            Some((message_id, response)) = pending.next(), if !pending.is_empty() => {
                let ack = protocol::callback_ack(&message_id, response)?;
                send(&mut socket, SocketFrame::text(ack.into_data())).await?;
            },
            _ = heartbeat.tick() => {
                if awaiting_pong {
                    bail!("DingTalk Stream heartbeat timed out");
                }
                ping_id = ping_id.wrapping_add(1);
                send(&mut socket, SocketFrame::ping(ping_id.to_be_bytes().to_vec())).await?;
                awaiting_pong = true;
                heartbeat.reset();
            }
        }
    };
    let (closed, ()) = tokio::join!(
        async {
            if disconnect_requested {
                let mut frame = SocketFrame::close(CloseCode::Normal, []);
                frame.payload_mut().clear();
                send(&mut socket, frame).await?;
                let _ = timeout(SOCKET_TIMEOUT, socket.next_frame()).await;
            }
            Ok(())
        },
        async { while pending.next().await.is_some() {} },
    );
    closed
}

async fn send<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut WebSocket<S>,
    message: SocketFrame,
) -> Result<()> {
    timeout(SOCKET_TIMEOUT, socket.send(message))
        .await
        .map_err(|_| anyhow!("DingTalk Stream WebSocket write timed out"))?
        .map_err(|_| anyhow!("DingTalk Stream WebSocket write failed"))
}

async fn flush<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut WebSocket<S>) -> Result<()> {
    timeout(SOCKET_TIMEOUT, socket.flush())
        .await
        .map_err(|_| anyhow!("DingTalk Stream WebSocket flush timed out"))?
        .map_err(|_| anyhow!("DingTalk Stream WebSocket flush failed"))
}
