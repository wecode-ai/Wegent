// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authenticated device IDE and terminal sessions. Resolve the transport identity separately
//! from the logical device used for access checks and browser links.
use std::time::Duration;

use brz_http_server::StatusCode;
use brz_redis::{Redis as _, SetExpiration, SetOptions};
use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use url::Url;
use wegent_identity::random_token_urlsafe;
use wegent_python_compat::py_json::python_dumps;
use wegent_socket_events::socketio_emit::{
    SOCKETIO_CHANNEL, emit_message, emit_message_with_callback,
};

use crate::{
    DevicesState,
    auth::SessionUser,
    device_commands::{python_truthy, session_path, unhandled},
    device_identity::{DeviceType, resolve_runtime_route_identity, resolve_session_device},
    device_online_state::read_online_state,
    devices::CloudRuntimeFeatures,
    http_compat::FastApiError,
};

fn denied(reason: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, reason.into())
}

fn not_found() -> FastApiError {
    denied("Device not found or access denied")
}

fn requested_path(body: &[u8], spec: &SessionSpec) -> Result<String, FastApiError> {
    if body.is_empty() {
        return Ok(String::new());
    }
    // A malformed JSON body is FastAPI's request-validation 422
    // (`json_invalid`), not a 400: the source declares
    // `DeviceSessionCreate | None = Body(default=None)`.
    let value = serde_json::from_slice(body).map_err(|error| {
        FastApiError::request_validation(json!([{
            "type": "json_invalid",
            "loc": ["body", 0],
            "msg": "JSON decode error",
            "input": {},
            "ctx": {"error": error.to_string()},
        }]))
    })?;
    let path = session_path(Some(&value))?;
    // IDE bookmarks carry a filesystem path. Whitespace can distinguish sibling folders.
    let trimmed = path.trim();
    if spec.name == TERMINAL.name || trimmed.is_empty() {
        return Ok(trimmed.to_owned());
    }
    Ok(path.to_owned())
}

#[brz_http_server::post("/api/devices/:device_id/code-server")]
async fn start_code_server(
    #[inject(state)] state: &DevicesState,
    device_id: String,
    body: brz_http_server::Body<'_>,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    start_session(
        state,
        &device_id,
        body.0,
        i64::from(user.0.id),
        &CODE_SERVER,
    )
    .await
}

#[brz_http_server::post("/api/devices/:device_id/terminal")]
async fn start_terminal(
    #[inject(state)] state: &DevicesState,
    device_id: String,
    body: brz_http_server::Body<'_>,
    #[auth] user: SessionUser,
) -> Result<Value, FastApiError> {
    start_session(state, &device_id, body.0, i64::from(user.0.id), &TERMINAL).await
}

const SESSION_TTL: u64 = 3600;

struct SessionSpec {
    name: &'static str,
    feature: &'static str,
    disabled: &'static str,
    event: &'static str,
    prefix: &'static str,
}

const CODE_SERVER: SessionSpec = SessionSpec {
    name: "code_server",
    feature: "codeServer",
    disabled: "Code-server sessions are disabled on this device",
    event: "device:start_code_server_session",
    prefix: "code-0-",
};

const TERMINAL: SessionSpec = SessionSpec {
    name: "terminal",
    feature: "terminal",
    disabled: "Terminal sessions are disabled on this device",
    event: "device:start_terminal_session",
    prefix: "terminal-0-",
};

async fn start_session(
    state: &DevicesState,
    device_id: &str,
    body: &[u8],
    owner: i64,
    spec: &SessionSpec,
) -> Result<Value, FastApiError> {
    let path = requested_path(body, spec)?;
    let route = resolve_runtime_route_identity(&state.mysql, owner, device_id)
        .await
        .map_err(|_| unhandled())?
        .ok_or_else(not_found)?;
    let logical = &route.logical_device_id;
    let device = resolve_session_device(&state.mysql, owner, logical)
        .await
        .map_err(|_| unhandled())?
        .ok_or_else(not_found)?;
    if !device.remote_control_enabled() {
        return Err(denied("Remote control is disabled for this app device"));
    }
    let online = read_online_state::<Value>(state.redis.as_ref(), owner, &route.runtime_device_id)
        .await?
        .filter(python_truthy)
        .ok_or_else(|| denied(format!("Device '{logical}' is offline")))?;
    if online["runtime_features"]["interactiveSessions"][spec.feature] == false {
        return Err(denied(spec.disabled));
    }
    let socket = online["socket_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| denied(format!("Device '{device_id}' has no socket information")))?;
    let session = format!("{}{}", spec.prefix, random_token_urlsafe(16));
    let expires = {
        let now = Utc::now() + chrono::Duration::hours(1);
        now.to_rfc3339_opts(
            if now.timestamp_subsec_micros() == 0 {
                SecondsFormat::Secs
            } else {
                SecondsFormat::Micros
            },
            false,
        )
    };
    let token = random_token_urlsafe(32);
    if !session.starts_with(spec.prefix)
        || session.len() != spec.prefix.len() + 22
        || token.len() != 43
    {
        return Err(unhandled());
    }
    let payload = json!({
        "type":spec.name,"session_id":session,"project_id":0,
        "path":path,"create_if_missing":path.is_empty(),"ttl_seconds":SESSION_TTL,
        "expires_at":expires,"access_token":token
    });
    let result = start_rpc(state, socket, spec.event, payload).await?;
    let result_path = result["path"].as_str().unwrap_or(&path);
    if spec.name == TERMINAL.name {
        let record = TerminalRecord {
            session_id: &session,
            user_id: owner,
            device_id: &route.runtime_device_id,
            socket_id: socket,
            project_id: 0,
            path: if result_path.is_empty() {
                &path
            } else {
                result_path
            },
            expires_at: &expires,
        };
        record.register(state).await?;
        return Ok(record.response(logical, result_path));
    }
    let url = session_url(
        state.cloud_runtime_features.as_ref(),
        route.device_type,
        logical,
        &device.json["spec"],
        &online,
        result["url"].as_str().unwrap_or_default(),
        &token,
    )
    .await?;
    Ok(
        json!({"session_id":session,"device_id":logical,"type":"code_server",
        "path":result_path,"url":url,
        "transport":result["transport"].as_str().unwrap_or("url"),"expires_at":null}),
    )
}

#[derive(serde::Serialize)]
struct TerminalRecord<'a> {
    session_id: &'a str,
    user_id: i64,
    device_id: &'a str,
    socket_id: &'a str,
    project_id: i64,
    path: &'a str,
    expires_at: &'a str,
}

impl TerminalRecord<'_> {
    fn response(&self, logical: &str, path: &str) -> Value {
        json!({"session_id":self.session_id,"device_id":logical,"type":"terminal",
            "path":path,"url":"","transport":"socketio","expires_at":null})
    }

    async fn register(&self, state: &DevicesState) -> Result<(), FastApiError> {
        if let Some(redis) = state.redis.as_ref() {
            let key = format!("terminal_session:{}", self.session_id);
            let value = serde_json::to_string(self).map_err(|_| unhandled())?;
            let options =
                SetOptions::default().with_expiration(SetExpiration::Seconds(SESSION_TTL));
            if matches!(redis.set_with(key, value, options).await, Ok(true)) {
                return Ok(());
            }
        }
        // The executor already started the PTY. Close it if ownership cannot be persisted.
        if let Some(publisher) = state.socketio_publisher() {
            let data = python_dumps(&json!([{"session_id":self.session_id}]));
            let message = emit_message("terminal:close", &data, "/local-executor", self.socket_id);
            let _ = publisher.publish(SOCKETIO_CHANNEL, message).await;
        }
        Err(denied("Failed to persist terminal session metadata"))
    }
}

async fn start_rpc(
    state: &DevicesState,
    socket: &str,
    event: &str,
    payload: Value,
) -> Result<Value, FastApiError> {
    const NS: &str = "/local-executor";
    let rpc = state.socketio_rpc.as_ref().ok_or_else(unhandled)?;
    let redis = state.socketio_publisher().ok_or_else(unhandled)?;
    let call = rpc
        .begin(socket, NS)
        .map_err(|e| denied(format!("Session RPC failed: {e}")))?;
    let data = python_dumps(&Value::Array(vec![payload]));
    let message = emit_message_with_callback(event, &data, NS, socket, Some((socket, call.id())));
    redis
        .publish(SOCKETIO_CHANNEL, message)
        .await
        .map_err(|_| denied("Session RPC failed: publish failed"))?;
    let ack = call
        .wait(Duration::from_secs(15))
        .await
        .map_err(|e| denied(format!("Session RPC failed: {e}")))?;
    let result = match ack {
        Value::Array(mut a) if a.len() == 1 => a.remove(0),
        other => other,
    };
    if !result.is_object() {
        return Err(denied("Session RPC returned an invalid response"));
    }
    if !python_truthy(&result["success"]) {
        return Err(denied(
            result["error"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("Device failed to start session"),
        ));
    }
    Ok(result)
}

fn cloud_host(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if s.contains("://") => {
            Url::parse(s.trim()).ok()?.host_str().map(str::to_owned)
        }
        Value::String(s) => s
            .split(',')
            .next()?
            .split_whitespace()
            .next()
            .map(|s| s.trim_matches('/').to_owned()),
        Value::Array(items) => items.iter().find_map(cloud_host),
        Value::Object(fields) => ["ip", "host", "hostname", "url", "http", "https"]
            .into_iter()
            .filter_map(|k| fields.get(k))
            .chain(fields.values())
            .find_map(cloud_host),
        _ => None,
    }
}

fn remote_host(online: &Value, spec: &Value) -> Option<String> {
    let field = |a: &str, b: &str| {
        online[a]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| spec[b].as_str())
            .unwrap_or_default()
            .trim()
    };
    let ip = field("client_ip", "clientIp");
    let host = field("runtime_transfer_host", "runtimeTransferHost").trim_matches(['[', ']']);
    [(ip, false), (host, true)]
        .into_iter()
        .find_map(|(s, dns)| match s.parse::<std::net::IpAddr>() {
            Ok(a)
                if !a.is_loopback()
                    && !a.is_unspecified()
                    && !a.is_multicast()
                    && !matches!(a,std::net::IpAddr::V4(v) if v.is_link_local())
                    && !matches!(a,std::net::IpAddr::V6(v) if v.is_unicast_link_local()) =>
            {
                Some(a.to_string())
            }
            Err(_) if dns && !s.is_empty() && !s.eq_ignore_ascii_case("localhost") => {
                Some(s.to_owned())
            }
            _ => None,
        })
}

async fn session_url(
    features: &dyn CloudRuntimeFeatures,
    kind: DeviceType,
    logical: &str,
    spec: &Value,
    online: &Value,
    raw: &str,
    token: &str,
) -> Result<String, FastApiError> {
    if raw.is_empty() {
        return Ok(String::new());
    }
    let invalid = || denied("Failed to build IDE session URL");
    let mut url = Url::parse(raw).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid());
    }
    let params: Vec<_> = url
        .query_pairs()
        .filter(|(k, _)| k != "token")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    url.query_pairs_mut()
        .clear()
        .extend_pairs(params)
        .append_pair("token", token);
    if !matches!(kind, DeviceType::Remote | DeviceType::Cloud) {
        return Ok(url.into());
    }
    if matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        let host = if kind == DeviceType::Remote {
            remote_host(online, spec)
        } else if let Some(host) = cloud_host(&online["runtime_transfer_host"]).filter(|s| {
            !matches!(
                s.to_ascii_lowercase().as_str(),
                "" | "localhost" | "127.0.0.1" | "::1" | "[::1]"
            )
        }) {
            Some(host)
        } else if let Some(id) = spec["cloudConfig"]["sandboxId"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            features
                .ide_sandbox_address(id)
                .await
                .and_then(|s| cloud_host(&Value::String(s)))
        } else {
            None
        };
        if let Some(host) = host {
            let port = spec["runtimeTransferPort"]
                .as_u64()
                .and_then(|v| u16::try_from(v).ok())
                .filter(|p| *p > 0)
                .or(url.port())
                .unwrap_or(17888);
            let host = if host.parse::<std::net::Ipv6Addr>().is_ok() {
                format!("[{host}]")
            } else {
                host
            };
            url.set_host(Some(&host)).map_err(|_| invalid())?;
            url.set_port(Some(port)).map_err(|_| invalid())?;
        }
    }
    if let Some(origin) = features.ide_proxy_origin() {
        let mut proxy = Url::parse(origin).map_err(|_| invalid())?;
        let id = logical.trim();
        if matches!(id, "" | "." | "..") {
            return Err(denied("Device IDE session URL cannot be proxied"));
        }
        proxy.path_segments_mut().map_err(|_| invalid())?.push(id);
        if url.origin() == proxy.origin() && url.path().starts_with(&format!("{}/s/", proxy.path()))
        {
            return Ok(url.into());
        }
        if !url.path().starts_with("/s/") {
            return Err(denied("Device IDE session URL cannot be proxied"));
        }
        return Ok(format!("{}{}", proxy, &url[url::Position::BeforePath..]));
    }
    Ok(url.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::NoCloudRuntimeFeatures;
    struct Proxy;
    impl CloudRuntimeFeatures for Proxy {
        fn ide_proxy_origin(&self) -> Option<&str> {
            Some("https://proxy.example.org")
        }
    }
    #[tokio::test]
    async fn proxy_keeps_path_and_replaces_all_old_tokens() {
        let url = session_url(
            &Proxy,
            DeviceType::Cloud,
            "a/b",
            &Value::Null,
            &Value::Null,
            "http://localhost:17888/s/code/?token=x&x=1&token=y#f",
            "new",
        )
        .await
        .unwrap();
        assert_eq!(
            url,
            "https://proxy.example.org/a%2Fb/s/code/?x=1&token=new#f"
        );
        assert_eq!(
            session_url(
                &Proxy,
                DeviceType::Remote,
                "a/b",
                &Value::Null,
                &Value::Null,
                &url,
                "new"
            )
            .await
            .unwrap(),
            url
        );
        assert!(
            session_url(
                &Proxy,
                DeviceType::Remote,
                "a",
                &Value::Null,
                &Value::Null,
                "http://localhost/admin",
                "new"
            )
            .await
            .is_err()
        );
    }
    #[tokio::test]
    async fn remote_prefers_observed_address_and_reported_port() {
        let online = json!({"client_ip":"192.0.2.2","runtime_transfer_host":"other.example.org"});
        let url = session_url(
            &NoCloudRuntimeFeatures,
            DeviceType::Remote,
            "abc",
            &json!({"runtimeTransferPort":7777}),
            &online,
            "http://localhost:8888/s/a/",
            "xyz",
        )
        .await
        .unwrap();
        assert_eq!(url, "http://192.0.2.2:7777/s/a/?token=xyz");
    }
    #[test]
    fn terminal_keeps_runtime_ownership_and_exposes_only_browser_fields() {
        let record = TerminalRecord {
            session_id: "session",
            user_id: 42,
            device_id: "runtime",
            socket_id: "executor",
            project_id: 0,
            path: "/workspace",
            expires_at: "2030-01-01T00:00:00+00:00",
        };
        assert_eq!(
            serde_json::to_value(&record).unwrap(),
            json!({
                "session_id":"session","user_id":42,"device_id":"runtime","socket_id":"executor",
                "project_id":0,"path":"/workspace","expires_at":"2030-01-01T00:00:00+00:00"
            })
        );
        assert_eq!(
            record.response("logical", record.path),
            json!({
                "session_id":"session","device_id":"logical","type":"terminal","path":"/workspace",
                "url":"","transport":"socketio","expires_at":null
            })
        );
    }

    #[test]
    fn optional_session_body_and_registered_route() {
        assert_eq!(requested_path(b"", &CODE_SERVER).unwrap(), "");
        assert_eq!(requested_path(b"null", &CODE_SERVER).unwrap(), "");
        assert_eq!(
            requested_path(br#"{"path":" /tmp "}"#, &TERMINAL).unwrap(),
            "/tmp"
        );
        assert_eq!(
            requested_path(b"{", &CODE_SERVER).unwrap_err().status(),
            brz_http_server::StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            requested_path(br#"{"path":"/workspace/repo "}"#, &CODE_SERVER).unwrap(),
            "/workspace/repo "
        );
        assert_eq!(
            requested_path(br#"{"path":"  "}"#, &CODE_SERVER).unwrap(),
            ""
        );
        assert!(session_path(Some(&json!({"path":2}))).is_err());
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(p, m)| *p == "/api/devices/:device_id/terminal" && m & (1 << 5) != 0)
        );
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(p, m)| *p == "/api/devices/:device_id/code-server" && m & (1 << 5) != 0)
        );
    }
}
