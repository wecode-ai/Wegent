// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! List owned IM addresses with the independently stored routing mode and
//! optional manual stand-in binding. Switching to chat retains the binding.

use brz_json::OpaqueJson;
use brz_redis::{Redis, RedisBytes, cmd};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use wegent_runtime_work::{decode_json, private_session_key};

use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::im_stand_in_bindings::{Binding, binding_key, mode_key};
use crate::state::AppState;

const USER_PRIVATE_SESSIONS_PREFIX: &str = "channel:user_private_sessions:";
const SESSION_BATCH_SIZE: usize = 128;

/// `get_channel_label`: the presentation label for a known channel type,
/// otherwise the channel type itself.
fn channel_label(channel_type: &str) -> &str {
    match channel_type {
        "dingtalk" => "钉钉",
        "telegram" => "Telegram",
        "discord" => "Discord",
        "weibo" => "微博",
        other => other,
    }
}

/// `IMPrivateSession`, restricted to the stored document shape. The required
/// fields are the dataclass fields without defaults, so a payload that omits
/// one fails to deserialize exactly like `IMPrivateSession(**values)` raising
/// `TypeError`; `deny_unknown_fields` mirrors that an unexpected keyword also
/// raises.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredSession {
    session_key: String,
    user_id: i64,
    channel_type: String,
    channel_id: i64,
    conversation_id: String,
    sender_id: String,
    #[serde(default)]
    display_name: String,
    #[serde(default = "default_mode")]
    mode: String,
    #[serde(default = "default_state")]
    state: String,
    #[serde(default)]
    active_task_id: Option<i64>,
    #[allow(
        dead_code,
        reason = "the current stored chat continuation does not change the route's public schema"
    )]
    chat_task_id: Option<i64>,
    // `from_dict` rewrites these four keys through `_parse_datetime`; a
    // non-empty string must be a parseable ISO 8601 datetime or the session is
    // dropped. They are read as opaque JSON so an absent key or a non-string
    // value stays `None` without a serde type error, matching `_parse_datetime`.
    #[serde(default)]
    last_seen_at: Option<Value>,
    #[serde(default)]
    state_expires_at: Option<Value>,
    #[serde(default)]
    created_at: Option<Value>,
    #[serde(default)]
    updated_at: Option<Value>,
    // Fields `from_dict` copies without validation; the response never reads
    // them, but an unexpected key would change the accepted shape.
    #[serde(default)]
    #[allow(dead_code, reason = "accepted to match the stored session shape")]
    proactive_recipient_id: Option<Value>,
    #[serde(default)]
    #[allow(dead_code, reason = "accepted to match the stored session shape")]
    active_runtime_task: Option<Value>,
    #[serde(default)]
    #[allow(dead_code, reason = "accepted to match the stored session shape")]
    pending_payload: Option<Value>,
}

fn default_mode() -> String {
    "chat".to_owned()
}

fn default_state() -> String {
    "idle".to_owned()
}

/// Keep the existing state fields for clients of the Rust endpoint.
#[derive(Debug, Serialize)]
struct SessionOut {
    session_key: String,
    channel_type: String,
    channel_label: String,
    channel_id: i64,
    conversation_id: String,
    sender_id: String,
    display_name: String,
    mode: String,
    state: String,
    active_task_id: Option<i64>,
    last_seen_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    stand_in: Option<Binding>,
}

/// `IMPrivateSessionListResponse`.
#[derive(Debug, Serialize)]
struct ListResponse {
    total: usize,
    items: Vec<SessionOut>,
}

fn user_sessions_key(user_id: i64) -> String {
    format!("{USER_PRIVATE_SESSIONS_PREFIX}{user_id}")
}

/// `_parse_datetime` acceptance for one stored value: an absent key, JSON
/// `null`, or a non-string value is `None`; an empty string is `None`; a
/// non-empty string must parse as an ISO 8601 datetime. `false` means
/// `datetime.fromisoformat` raised and `from_dict` drops the session.
fn valid_stored_datetime(value: Option<&Value>) -> bool {
    match value {
        Some(Value::String(text)) if !text.is_empty() => parse_iso_datetime(text).is_some(),
        _ => true,
    }
}

/// Render a stored datetime the way pydantic serializes the parsed value.
/// `None` means the value cannot produce the required `last_seen_at: datetime`
/// response field.
fn render_stored_datetime(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) if !text.is_empty() => {
            Some(crate::device_running_tasks::python_datetime_isoformat(text))
        }
        _ => None,
    }
}

/// `datetime.fromisoformat` acceptance for the values `isoformat()` writes:
/// `YYYY-MM-DDTHH:MM:SS[.ffffff]`, optionally followed by a `±HH:MM` offset.
fn parse_iso_datetime(value: &str) -> Option<()> {
    if chrono::DateTime::parse_from_rfc3339(value).is_ok() {
        return Some(());
    }
    chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f")
        .ok()
        .map(|_| ())
}

/// `get_session`: parse one cached document and drop it when it is not a valid
/// `IMPrivateSession` document. A non-object payload, a missing required field,
/// an unexpected field, or an unparsable stored datetime all render `None`.
fn stored_session(value: Option<&OpaqueJson>) -> Option<StoredSession> {
    let session: StoredSession = value?.project()?;
    let datetimes = [
        session.state_expires_at.as_ref(),
        session.last_seen_at.as_ref(),
        session.created_at.as_ref(),
        session.updated_at.as_ref(),
    ];
    if !datetimes.into_iter().all(valid_stored_datetime) {
        return None;
    }
    Some(session)
}

fn render_session(
    session: &StoredSession,
    mode: Option<&[u8]>,
    binding: Option<&[u8]>,
) -> Result<SessionOut, FastApiError> {
    let Some(last_seen_at) = render_stored_datetime(session.last_seen_at.as_ref()) else {
        return Err(FastApiError::unhandled());
    };
    // An explicit /chat or /standin always wins over a pre-split address.
    let mode = match mode {
        Some(bytes) => {
            serde_json::from_slice::<String>(bytes).map_err(|_| FastApiError::unhandled())?
        }
        None if session.mode == "task" => "stand_in".to_owned(),
        None => session.mode.clone(),
    };
    let stand_in = binding
        .map(serde_json::from_slice::<Binding>)
        .transpose()
        .map_err(|_| FastApiError::unhandled())?;
    if stand_in.as_ref().is_some_and(|binding| !binding.is_valid())
        || !matches!(mode.as_str(), "chat" | "stand_in")
        || !matches!(
            session.state.as_str(),
            "idle" | "pending_new_flow" | "pending_task_switch" | "pending_task_creation"
        )
    {
        return Err(FastApiError::unhandled());
    }
    Ok(SessionOut {
        session_key: session.session_key.clone(),
        channel_type: session.channel_type.clone(),
        channel_label: channel_label(&session.channel_type).to_owned(),
        channel_id: session.channel_id,
        conversation_id: session.conversation_id.clone(),
        sender_id: session.sender_id.clone(),
        display_name: session.display_name.clone(),
        mode,
        stand_in,
        state: session.state.clone(),
        active_task_id: session.active_task_id,
        last_seen_at,
    })
}

fn owned_session(user_id: i64, key: &str, address: Option<&[u8]>) -> Option<StoredSession> {
    let document = decode_json(address?)?;
    stored_session(Some(&document))
        .filter(|session| session.user_id == user_id && session.session_key == key)
}

async fn list_sessions(
    redis: &brz_redis::RedisService,
    user_id: i64,
) -> Result<ListResponse, FastApiError> {
    // Read the primary so a just-confirmed mode switch is immediately visible.
    let user_key = user_sessions_key(user_id);
    let mut index = cmd("ZREVRANGE");
    index.arg(&user_key).arg(0).arg(-1);
    let session_keys: Vec<String> = redis.command(index).await.map_err(|error| {
        tracing::error!(%error, "private IM sessions sorted-set read failed");
        FastApiError::unhandled()
    })?;

    let mut items = Vec::with_capacity(session_keys.len());
    let mut missing_keys = Vec::new();
    for keys in session_keys.chunks(SESSION_BATCH_SIZE) {
        let mut read = cmd("MGET");
        for key in keys {
            read.arg(private_session_key(key))
                .arg(mode_key(user_id, key))
                .arg(binding_key(user_id, key));
        }
        let values: Vec<Option<RedisBytes>> = redis.command(read).await.map_err(|error| {
            tracing::error!(%error, "private IM session batch read failed");
            FastApiError::unhandled()
        })?;
        let (records, remainder) = values.as_chunks::<3>();
        if !remainder.is_empty() || records.len() != keys.len() {
            return Err(FastApiError::unhandled());
        }
        for (key, [address, mode, binding]) in keys.iter().zip(records) {
            if let Some(session) = owned_session(user_id, key, address.as_deref()) {
                items.push(render_session(
                    &session,
                    mode.as_deref(),
                    binding.as_deref(),
                )?);
            } else {
                missing_keys.push(key.as_str());
            }
        }
    }
    if !missing_keys.is_empty() {
        redis
            .zrem(user_key.as_str(), missing_keys)
            .await
            .map_err(|error| {
                tracing::error!(%error, "private IM sessions stale-key cleanup failed");
                FastApiError::unhandled()
            })?;
    }

    Ok(ListResponse {
        total: items.len(),
        items,
    })
}

/// A missing application cache client renders the same 500 body as a failed
/// Redis command (the source dependency is not optional).
fn private_session_dependency_error() -> FastApiError {
    tracing::error!("private IM sessions Redis client is not configured");
    FastApiError::unhandled()
}

/// GET /api/im/private-sessions: the private-session list free function,
/// injecting the process-lifetime application state.
#[brz_http_server::get("/api/im/private-sessions")]
async fn list_private_sessions(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
) -> Result<ListResponse, FastApiError> {
    let redis = state
        .redis
        .as_ref()
        .ok_or_else(private_session_dependency_error)?;
    list_sessions(redis, i64::from(user.id)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_json::OpaqueJson;
    use serde_json::json;

    fn opaque(value: Value) -> OpaqueJson {
        OpaqueJson::from(value)
    }

    fn session_json() -> Value {
        json!({
            "session_key": "3aa5f9968e6a9672cf93ee327304cdc0cb88d26d359125c859f73c7bf7ce7f97",
            "user_id": 677,
            "channel_type": "dingtalk",
            "channel_id": 122459,
            "conversation_id": "cidOhK7IBUMuS2Fr+ZjDF6+zSlWocOPRE4syrD8nM3j5QA=",
            "sender_id": "$:LWCP_v1:$UZdOTDC0+r90kaXzIN7+zXeUUmggGLqK",
            "proactive_recipient_id": "230146",
            "display_name": "李浩楠",
            "mode": "chat",
            "state": "idle",
            "active_task_id": null,
            "active_runtime_task": null,
            "pending_payload": {},
            "state_expires_at": null,
            "last_seen_at": "2026-09-09T19:39:41.211672",
            "created_at": "2026-09-09T19:39:41.211672",
            "updated_at": "2026-09-09T19:39:41.221087"
        })
    }

    #[test]
    fn list_response_serializes_in_pydantic_field_order() {
        // Arrange
        let session = stored_session(Some(&opaque(session_json()))).unwrap();

        // Act
        let rendered = serde_json::to_string(&ListResponse {
            total: 1,
            items: vec![render_session(&session, None, None).unwrap()],
        })
        .unwrap();

        // Assert: the exact recorded body, including the null `active_task_id`.
        assert_eq!(
            rendered,
            "{\"total\":1,\"items\":[{\"session_key\":\
             \"3aa5f9968e6a9672cf93ee327304cdc0cb88d26d359125c859f73c7bf7ce7f97\",\
             \"channel_type\":\"dingtalk\",\"channel_label\":\"钉钉\",\
             \"channel_id\":122459,\"conversation_id\":\
             \"cidOhK7IBUMuS2Fr+ZjDF6+zSlWocOPRE4syrD8nM3j5QA=\",\"sender_id\":\
             \"$:LWCP_v1:$UZdOTDC0+r90kaXzIN7+zXeUUmggGLqK\",\"display_name\":\"李浩楠\",\
             \"mode\":\"chat\",\"state\":\"idle\",\"active_task_id\":null,\
             \"last_seen_at\":\"2026-09-09T19:39:41.211672\"}]}"
        );
    }

    #[test]
    fn routing_keys_override_the_address_and_chat_retains_the_binding() {
        let session = stored_session(Some(&opaque(session_json()))).unwrap();
        let entered = render_session(&session, Some(br#""stand_in""#), None).unwrap();
        assert_eq!(entered.mode, "stand_in");
        assert!(entered.stand_in.is_none());

        let binding = br#"{"deviceId":"mac","roleId":"reviewer"}"#;
        let chat = render_session(&session, Some(br#""chat""#), Some(binding)).unwrap();
        assert_eq!(chat.mode, "chat");
        assert_eq!(
            serde_json::to_value(chat).unwrap()["stand_in"]["roleId"],
            "reviewer"
        );
        assert!(render_session(&session, Some(br#""unknown""#), None).is_err());
        assert!(render_session(&session, None, Some(br#"{"deviceId":""}"#)).is_err());
    }

    #[test]
    fn only_the_indexed_sessions_of_the_current_user_are_visible() {
        let address = session_json();
        let key = address["session_key"].as_str().unwrap();
        let bytes = serde_json::to_vec(&address).unwrap();
        assert!(owned_session(677, key, Some(&bytes)).is_some());
        assert!(owned_session(678, key, Some(&bytes)).is_none());
        assert!(owned_session(677, "foreign", Some(&bytes)).is_none());
    }

    #[test]
    fn channel_label_maps_known_and_unknown_types() {
        assert_eq!(channel_label("dingtalk"), "钉钉");
        assert_eq!(channel_label("telegram"), "Telegram");
        assert_eq!(channel_label("discord"), "Discord");
        assert_eq!(channel_label("weibo"), "微博");
        assert_eq!(channel_label("feishu"), "feishu");
    }

    #[test]
    fn stored_session_requires_structural_fields() {
        let mut missing = session_json();
        missing.as_object_mut().unwrap().remove("session_key");
        assert!(stored_session(Some(&opaque(missing))).is_none());

        // An unexpected key raises in `IMPrivateSession(**values)`.
        let mut extra = session_json();
        extra
            .as_object_mut()
            .unwrap()
            .insert("unexpected".to_owned(), json!(1));
        assert!(stored_session(Some(&opaque(extra))).is_none());

        // A non-object payload is rejected by `get_session`.
        assert!(stored_session(Some(&opaque(json!([1, 2])))).is_none());
    }

    #[test]
    fn stored_session_defaults_and_datetime_validation() {
        // Absent `mode`/`state`/`display_name` take the dataclass defaults.
        let mut minimal = session_json();
        let object = minimal.as_object_mut().unwrap();
        object.remove("mode");
        object.remove("state");
        object.remove("display_name");
        let session = stored_session(Some(&opaque(minimal))).unwrap();
        assert_eq!(session.mode, "chat");
        assert_eq!(session.state, "idle");
        assert_eq!(session.display_name, "");

        // A non-empty datetime that `fromisoformat` rejects drops the session.
        let mut bad = session_json();
        bad.as_object_mut()
            .unwrap()
            .insert("last_seen_at".to_owned(), json!("not-a-date"));
        assert!(stored_session(Some(&opaque(bad))).is_none());

        // A null or absent datetime is accepted (`_parse_datetime` -> None).
        let mut nulled = session_json();
        nulled
            .as_object_mut()
            .unwrap()
            .insert("last_seen_at".to_owned(), Value::Null);
        assert!(stored_session(Some(&opaque(nulled))).is_some());
    }

    #[test]
    fn render_rejects_unrenderable_last_seen_at() {
        let mut nulled = session_json();
        nulled
            .as_object_mut()
            .unwrap()
            .insert("last_seen_at".to_owned(), Value::Null);
        let session = stored_session(Some(&opaque(nulled))).unwrap();
        assert!(render_session(&session, None, None).is_err());
    }

    #[test]
    fn decode_json_matches_cache_manager() {
        assert!(decode_json(br#"{"a":1}"#).is_some());
        assert!(decode_json(b"not json").is_none());
        assert!(decode_json(&[0xff, 0xfe]).is_none());
    }

    #[test]
    fn handler_is_registered() {
        const PATH: &str = "/api/im/private-sessions";

        // `method_bit`: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT.
        const GET: u16 = 1 << 1;
        let registered = brz_http_server::__private::inventory::iter::<
            crate::__http_registry_http_apis::Entry,
        >()
        .flat_map(|entry| (entry.0.routes)())
        .any(|route| route.path == PATH && route.methods & GET != 0);
        assert!(registered, "GET {PATH} must be registered by the router");
    }
}
