// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authentication is business policy; the framework owns its session lifetime.

use crate::config::AuthConfig;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use brz_socket_io::{Accept, ClientError, ConnectionContext};
use http::HeaderMap;
use serde_json::Value;

use crate::socketio::auth::{self, Identity};
use crate::socketio::chat_session::{CLIENT_ORIGIN_WEWORK, ChatSession};
use crate::socketio::device_lifecycle;
use crate::socketio::runtime::SocketRuntime;
use crate::socketio::session::DeviceSession;

use wegent_runtime_work::Ownership;

#[derive(Debug)]
pub(super) struct AuthenticatedUser {
    identity: Identity,
    delegated_by: Option<i32>,
    credential_expires_at: Option<i64>,
    cleanup_started: AtomicBool,
}

impl AuthenticatedUser {
    /// The authenticated connection identity.
    pub(super) fn identity(&self) -> &Identity {
        &self.identity
    }

    pub(super) fn credential_expires_at(&self) -> Option<i64> {
        self.credential_expires_at
    }

    fn accept<S>(&self, session: S) -> Accept<S> {
        let connection = Accept::new(session);
        match self.delegated_by {
            Some(actor) => connection.join(wegent_socket_adapter::impersonation_room(
                actor,
                self.identity.user_id,
            )),
            None => connection,
        }
    }
}

#[brz_socket_io::middleware]
async fn authorize_jwt(
    #[payload] credential: Value,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(shutdown)] shutdown: &Arc<crate::shutdown_state::ShutdownState>,
) -> Result<AuthenticatedUser, ClientError> {
    ensure_running(shutdown)?;
    let token = token(&credential)?;
    let (identity, delegated_by) = auth::verify_jwt(mysql, auth_config, token)
        .await
        .map_err(|error| ClientError::new("UNAUTHENTICATED", error.message()))?;
    let _ = &credential;
    Ok(AuthenticatedUser {
        cleanup_started: AtomicBool::new(false),
        identity,
        delegated_by,
        credential_expires_at: auth::token_expiry(token),
    })
}

fn client_ip(peer: Option<SocketAddr>, headers: &HeaderMap) -> Option<IpAddr> {
    let peer = peer?.ip();
    if !peer.is_loopback() {
        return Some(peer);
    }

    // The hybrid listener is on loopback, and the gateway appends its TCP
    // peer last. Earlier entries may have been supplied by the client.
    let forwarded = headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit(',').next())
        .and_then(|value| value.trim().parse().ok());
    forwarded.or(Some(peer))
}

#[brz_socket_io::middleware]
async fn authorize_device(
    #[payload] credential: Value,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(shutdown)] shutdown: &Arc<crate::shutdown_state::ShutdownState>,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
    #[context] context: &ConnectionContext,
) -> Result<AuthenticatedUser, ClientError> {
    ensure_running(shutdown)?;
    // Python's on_connect limits the Uvicorn-resolved REMOTE_ADDR before verifying
    // the token. Use the client as observed by the gateway for the same per-IP
    // budget, including when devices connect through the private listener.
    let peer = client_ip(context.peer_addr(), context.headers()).map(|address| address.to_string());
    if !runtime.allow_connection(peer.as_deref()) {
        return Err(ClientError::new(
            "CONNECT_REJECTED",
            "Too many device connection attempts",
        ));
    }
    let (identity, delegated_by) = auth::verify(mysql, auth_config, token(&credential)?)
        .await
        .map_err(|error| ClientError::new("UNAUTHENTICATED", error.message()))?;
    Ok(AuthenticatedUser {
        cleanup_started: AtomicBool::new(false),
        identity,
        delegated_by,
        credential_expires_at: None,
    })
}

#[brz_socket_io::middleware]
async fn authorize_runtime_read(
    #[payload] credential: Value,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(shutdown)] shutdown: &Arc<crate::shutdown_state::ShutdownState>,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
    #[context] context: &ConnectionContext,
) -> Result<AuthenticatedUser, ClientError> {
    ensure_running(shutdown)?;
    let token = token(&credential)?;
    if !token.starts_with(auth::API_KEY_PREFIX) {
        return Err(ClientError::new(
            "UNAUTHENTICATED",
            "A personal device key is required",
        ));
    }
    let peer = client_ip(context.peer_addr(), context.headers()).map(|address| address.to_string());
    if !runtime.allow_runtime_read_connection(peer.as_deref()) {
        return Err(ClientError::new(
            "CONNECT_REJECTED",
            "Too many Runtime read connections",
        ));
    }
    let identity = auth::verify_personal_api_key(mysql, token)
        .await
        .map_err(|error| ClientError::new("UNAUTHENTICATED", error.message()))?;
    Ok(AuthenticatedUser {
        cleanup_started: AtomicBool::new(false),
        identity,
        delegated_by: None,
        credential_expires_at: None,
    })
}

#[brz_socket_io::namespace("/wework-runtime-read", middleware = authorize_runtime_read)]
async fn runtime_read() -> Result<Accept<Ownership>, ClientError> {
    Ok(Accept::new(Ownership::default()))
}

fn token(credential: &Value) -> Result<&str, ClientError> {
    credential
        .get("token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| ClientError::new("UNAUTHENTICATED", "Missing authentication token"))
}

fn ensure_running(shutdown: &Arc<crate::shutdown_state::ShutdownState>) -> Result<(), ClientError> {
    if shutdown.is_shutting_down() {
        return Err(ClientError::new("SHUTTING_DOWN", "Server is shutting down"));
    }
    Ok(())
}

#[brz_socket_io::namespace("/chat", middleware = authorize_jwt)]
async fn chat(
    #[payload] credential: Value,
    #[auth] user: &AuthenticatedUser,
) -> Result<Accept<ChatSession>, ClientError> {
    let token = credential.get("token").and_then(Value::as_str);
    let client_origin = (credential.get("client_origin").and_then(Value::as_str)
        == Some(CLIENT_ORIGIN_WEWORK))
    .then_some(CLIENT_ORIGIN_WEWORK);
    let session = ChatSession::new(user.identity(), token, client_origin);
    let room = if session.is_wework() {
        format!("wework:user:{}", session.user_id())
    } else {
        format!("user:{}", session.user_id())
    };
    Ok(user.accept(session).join(room))
}

#[brz_socket_io::namespace("/local-executor", middleware = authorize_device)]
async fn device(
    #[auth] user: &AuthenticatedUser,
    #[context] context: &ConnectionContext,
) -> Result<Accept<DeviceSession>, ClientError> {
    let client_ip =
        client_ip(context.peer_addr(), context.headers()).map(|address| address.to_string());
    Ok(user
        .accept(DeviceSession::new(user.identity(), client_ip))
        .join(format!("user:{}", user.identity().user_id)))
}

#[brz_socket_io::namespace("/terminal", middleware = authorize_jwt)]
async fn terminal(
    #[payload] credential: Value,
    #[auth] user: &AuthenticatedUser,
) -> Result<Accept<wegent_terminal::TerminalSession>, ClientError> {
    let token = credential.get("token").and_then(Value::as_str);
    let session = wegent_terminal::TerminalSession::new(
        user.identity().user_id,
        token.and_then(auth::token_expiry),
    );
    Ok(user
        .accept(session)
        .join(format!("user:{}", user.identity.user_id)))
}

#[brz_socket_io::namespace("/wework-runtime", middleware = authorize_jwt)]
async fn runtime(#[auth] user: &AuthenticatedUser) -> Result<Accept<Ownership>, ClientError> {
    Ok(user
        .accept(Ownership::default())
        .join(format!("wework-runtime:user:{}", user.identity.user_id)))
}

#[brz_socket_io::disconnect(namespace = "/wework-runtime")]
async fn runtime_disconnected(
    #[session] session: &Ownership,
    #[auth] user: &AuthenticatedUser,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
) -> Result<(), ClientError> {
    if user.cleanup_started.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    session
        .disconnect(
            &crate::runtime_work::request_services(
                mysql,
                redis.as_ref(),
                auth_config,
                socketio_rpc,
                socketio_redis.as_ref(),
            ),
            user.identity.user_id,
        )
        .await;
    Ok(())
}

/// Source business cleanup hooks. Framework session/room cleanup runs even
/// while these application hooks are still empty.
#[brz_socket_io::disconnect(namespace = "/chat")]
async fn chat_disconnected(#[auth] _user: &AuthenticatedUser) -> Result<(), ClientError> {
    Ok(())
}

#[brz_socket_io::disconnect(namespace = "/local-executor")]
async fn device_disconnected(
    #[auth] user: &AuthenticatedUser,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(task_mutations)] mutations: &wegent_task_mutations::TaskMutationsState,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<(), ClientError> {
    if !user.cleanup_started.swap(true, Ordering::AcqRel) {
        device_lifecycle::disconnect(mutations, runtime, session, context.id()).await;
    }
    Ok(())
}

// A saturated transport cannot deliver the normal disconnect packet. Capture
// the framework's typed session before it is revoked, then run the very same
// disconnect hooks. A concurrent transport close can claim cleanup only once.
pub(in crate::socketio) fn stalled_cleanup(
    state: &crate::AppState,
    runtime: &Arc<SocketRuntime>,
) -> impl Fn(&brz_socket_io::extract::SocketRef) + Send + Sync + 'static + use<> {
    use brz_socket_io::__private::{auth, context, session};
    let mutations = Arc::downgrade(&state.completion_hooks().mutations);
    let runtime = Arc::downgrade(runtime);
    let redis = state.socketio_redis.clone();
    move |socket| {
        let (Ok(user), Some(mutations)) =
            (auth::<AuthenticatedUser, _>(socket), mutations.upgrade())
        else {
            return;
        };
        match socket.ns() {
            wegent_socket_adapter::EXECUTOR_NAMESPACE => {
                if let (Ok(device), Ok(ctx), Some(runtime)) = (
                    session::<DeviceSession, _>(socket),
                    context(socket),
                    runtime.upgrade(),
                ) {
                    tokio::spawn(async move {
                        let _ =
                            device_disconnected(&user, &device, &ctx, &mutations, &runtime).await;
                    });
                }
            }
            wegent_socket_adapter::RUNTIME_NAMESPACE => {
                if let Ok(owner) = session::<Ownership, _>(socket) {
                    let redis = redis.clone();
                    tokio::spawn(async move {
                        let views = &mutations.views;
                        let _ = runtime_disconnected(
                            &owner,
                            &user,
                            &views.mysql,
                            &views.redis,
                            &views.auth,
                            &mutations.socketio_rpc,
                            &redis,
                        )
                        .await;
                    });
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn uses_only_the_gateway_appended_peer_for_loopback_connections() {
        let loopback = Some("127.0.0.1:8000".parse().unwrap());
        let direct = Some("192.0.2.7:8000".parse().unwrap());
        let mut headers = HeaderMap::new();
        for client in ["192.0.2.12", "2001:db8::12"] {
            headers.insert(
                "x-forwarded-for",
                format!("192.0.2.99, {client}").parse().unwrap(),
            );
            assert_eq!(client_ip(loopback, &headers), Some(client.parse().unwrap()));
            assert_eq!(
                client_ip(direct, &headers),
                Some("192.0.2.7".parse().unwrap())
            );
        }
        headers.insert("x-forwarded-for", "192.0.2.99, invalid".parse().unwrap());
        assert_eq!(
            client_ip(loopback, &headers),
            Some("127.0.0.1".parse().unwrap())
        );
        assert_eq!(client_ip(None, &headers), None);
    }

    #[test]
    fn credentials_require_a_nonempty_token_string() {
        for input in [
            Value::Null,
            json!({}),
            json!({"token": ""}),
            json!({"token": 42}),
        ] {
            assert_eq!(
                token(&input).expect_err("invalid credential").code,
                "UNAUTHENTICATED"
            );
        }
        assert_eq!(
            token(&json!({"token": "credential"})).unwrap(),
            "credential"
        );
    }
}
