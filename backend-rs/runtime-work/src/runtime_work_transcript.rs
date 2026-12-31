// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/runtime-work/transcript` — read a native runtime transcript from
//! the owning online local executor.
//!
//! Mirrors `app.api.endpoints.runtime_work.get_runtime_transcript_endpoint` ->
//! `runtime_work_service.get_runtime_transcript`:
//!
//! 1. `RuntimeTranscriptRequest` pydantic validation (aliases, bounds, the
//!    optional `projectSession` scope);
//! 2. with `projectSession`, `resolve_owned_project_transcript` authorizes the
//!    durable session binding ([`crate::runtime_work_transcript_access`]);
//!    otherwise `_normalized_address`, `_ensure_owned_device` and
//!    `_touch_workspace_mapping`;
//! 3. `_runtime_transcript_payload` (address + optional paging flags);
//! 4. `runtime_rpc_service.call(method="runtime.tasks.transcript")` — the
//!    owned device route, its strict Redis online read, and the Socket.IO
//!    Redis-adapter emit with the acknowledgement budget;
//! 5. `_raise_runtime_rpc_failure`, the canonical-turns guard and
//!    `RuntimeTranscriptResponse.model_validate` (unknown executor keys are
//!    dropped and every model default is serialized).
//!
//! The executor response is large; the recorded acknowledgement uses the
//! `gzip+base64+json` envelope, which the shared RPC helper decodes.

use std::time::{Duration, Instant};

use brz_http_server::{Context, ContextBinding, StatusCode};
use brz_mysql::RequestMysql;
use brz_redis::RequestRedis;
use chrono::{SecondsFormat, Timelike, Utc};
use serde_json::{Map, Value};
use sha2::{Digest as _, Sha256};
use tokio::time::timeout;
use wegent_backend_persistence::sql_support::quote_sql_literal;

use crate::RuntimeWorkState;
use crate::auth::ReadOnlyRuntimeAccount;
use crate::device_identity::{
    RuntimeRouteIdentity, resolve_runtime_route_identity, resolve_session_device,
};
use crate::device_online_state::read_online_state;
use crate::http_compat::FastApiError;
use crate::runtime_work::{
    RuntimeCallError, call_runtime_method_envelope, runtime_instance_matches,
};
use crate::runtime_work_http::MessageTarget;
use crate::runtime_work_transcript_access::{ProjectScope, resolve_owned_project_transcript};
use crate::runtime_work_transcript_request::{
    NormalizedAddress, TranscriptRequest, TranscriptTransferRequest, normalized_address,
    transcript_payload,
};
use crate::runtime_work_transcript_response::RuntimeTranscriptResponse;
use crate::runtime_work_transcript_transfer::{
    MAX_TRANSCRIPT_BYTES, TranscriptPacket, decode_chunk, transcript_packet_from_value,
    unpack_transcript,
};

/// `RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS`.
const RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS: u64 = 30;
const SLOW_TRANSCRIPT_PACKET: Duration = Duration::from_secs(3);
/// `runtime_rpc_service.call(method="runtime.tasks.transcript")`.
const RUNTIME_TASKS_TRANSCRIPT_METHOD: &str = "runtime.tasks.transcript";
/// `REMOTE_CONTROL_DISABLED_MESSAGE`.
const REMOTE_CONTROL_DISABLED_MESSAGE: &str = "Remote control is disabled for this app device";

pub(crate) struct TranscriptServices<'a> {
    pub(crate) state: &'a RuntimeWorkState,
    pub(crate) mysql: RequestMysql<'a>,
    redis: Option<RequestRedis<'a>>,
    im_question: bool,
    message_route: Option<&'a RuntimeRouteIdentity>,
}

impl<'a> ContextBinding<'a, RuntimeWorkState> for TranscriptServices<'a> {
    fn bind(state: &'a RuntimeWorkState, context: &'a Context) -> Self {
        TranscriptServices {
            state,
            mysql: state.devices.mysql.with_ctx(context),
            im_question: false,
            message_route: None,
            redis: state
                .devices
                .redis
                .as_ref()
                .map(|redis| redis.with_ctx(context)),
        }
    }
}

/// A device key alone does not authorize history. Only a signed personal
/// execution for the same user can request identity-only packets.
pub fn require_personal_control(
    config: &wegent_identity::config::AuthConfig,
    user_id: i32,
    via_device_key: bool,
    token: Option<&str>,
) -> Result<bool, FastApiError> {
    if !via_device_key {
        return Ok(false);
    }
    let claims = token.and_then(|token| {
        wegent_identity::jwt_compat::decode_task::<Value>(
            token,
            [&config.jwt_key],
            crate::auth::algorithm(config)?,
        )
    });
    if claims.is_some_and(|claims| {
        claims["user_id"] == user_id
            && claims["personal_runtime_control"] == true
            && claims["task_id"] == 0
            && claims["subtask_id"] == 0
            && !claims["exp"].is_null()
            && claims["project_group_execution"] != true
            && [
                "device_manager_execution_id",
                "dispatch_id",
                "dispatch_role",
                "manager_agent_id",
            ]
            .iter()
            .all(|key| claims[*key].is_null())
    }) {
        return Ok(true);
    }
    Err(FastApiError::detail(
        StatusCode::FORBIDDEN,
        "A personal execution for the connected account is required",
    ))
}

/// Only server-side callers can select the purpose of an owned task read.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TranscriptPurpose {
    Continuation,
    /// Recheck a pending business question delivered to the verified IM sender.
    ImQuestion,
}

/// Read an owned task using the same authorized device route, chunk
/// assembly, digest and size checks as the transcript endpoint. No project
/// session or cross-account address is accepted here.
pub async fn owned_transcript(
    state: &RuntimeWorkState,
    user_id: i32,
    device_id: &str,
    task_id: &str,
    purpose: TranscriptPurpose,
) -> Result<crate::OwnedTranscript, FastApiError> {
    read_owned_transcript(state, user_id, device_id, task_id, purpose, None).await
}

pub(super) async fn read_owned_transcript(
    state: &RuntimeWorkState,
    user_id: i32,
    device_id: &str,
    task_id: &str,
    purpose: TranscriptPurpose,
    target: Option<&MessageTarget<'_>>,
) -> Result<crate::OwnedTranscript, FastApiError> {
    let context = Context::current();
    let mut services = TranscriptServices::bind(state, &context);
    services.im_question = purpose == TranscriptPurpose::ImQuestion;
    let identity_only = purpose == TranscriptPurpose::Continuation;
    let mut request =
        TranscriptRequest::validated(&serde_json::json!({"deviceId":device_id,"taskId":task_id}))?;
    if identity_only {
        // The message path has already checked ownership and updated the workspace.
        services.message_route =
            target.and_then(|t| t.route_for(i64::from(user_id), &request.device_id));
        request.limit = Some(1);
        request.conversation_context_only = true;
    }
    let packet = get_runtime_transcript(&services, user_id, &request, identity_only).await?;
    let TranscriptPacket::Canonical(history) = packet else {
        return Err(invalid_transcript_transfer("incomplete_snapshot"));
    };
    let history = crate::OwnedTranscript::from(*history);
    if history.task_id != task_id {
        return Err(invalid_transcript_transfer("mismatched_task"));
    }
    Ok(history)
}

pub(crate) async fn native_page(
    state: &RuntimeWorkState,
    user_id: i32,
    query: &Value,
) -> Result<Value, FastApiError> {
    let ctx = Context::current();
    let services = TranscriptServices::bind(state, &ctx);
    native_page_bound(&services, user_id, query).await
}

pub(crate) async fn native_page_bound(
    services: &TranscriptServices<'_>,
    user_id: i32,
    query: &Value,
) -> Result<Value, FastApiError> {
    let request = TranscriptRequest::validated(query)?;
    let TranscriptPacket::Canonical(page) =
        get_runtime_transcript(services, user_id, &request, false).await?
    else {
        return Err(invalid_transcript_transfer("incomplete_snapshot"));
    };
    serde_json::to_value(page).map_err(|_| FastApiError::internal())
}

/// POST /api/runtime-work/transcript.
#[brz_http_server::post("/api/runtime-work/transcript")]
async fn get_runtime_transcript_endpoint(
    #[inject(state)] services: TranscriptServices<'_>,
    body: Value,
    #[auth] user: ReadOnlyRuntimeAccount,
    #[header("x-wework-control-task")] execution_token: Option<&str>,
) -> Result<TranscriptPacket, FastApiError> {
    let identity_only = require_personal_control(
        &services.state.auth,
        user.id,
        user.via_device_key(),
        execution_token,
    )?;
    let request = TranscriptRequest::validated(&body)?;
    get_runtime_transcript(&services, user.id, &request, identity_only).await
}

/// `runtime_work_service.get_runtime_transcript`: a protocol-2 caller receives
/// the device packet unchanged; a legacy caller receives one assembled snapshot.
async fn get_runtime_transcript(
    services: &TranscriptServices<'_>,
    user_id: i32,
    request: &TranscriptRequest,
    identity_only: bool,
) -> Result<TranscriptPacket, FastApiError> {
    if request.transcript_protocol_version == Some(2) {
        return read_packet(services, user_id, request, identity_only).await;
    }
    let assembly = timeout(
        Duration::from_secs(RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS),
        read_complete_transcript(services, user_id, request, identity_only),
    )
    .await;
    match assembly {
        Ok(result) => result,
        Err(_) => {
            tracing::warn!(
                user_id,
                device_id = request.device_id,
                "runtime transcript transfer timed out"
            );
            Err(FastApiError::detail(
                StatusCode::BAD_GATEWAY,
                "Runtime transcript transfer timed out",
            ))
        }
    }
}

/// `read_complete_transcript`: request v2 chunks from the executor and assemble
/// the verified canonical snapshot.
async fn read_complete_transcript(
    services: &TranscriptServices<'_>,
    user_id: i32,
    request: &TranscriptRequest,
    identity_only: bool,
) -> Result<TranscriptPacket, FastApiError> {
    let mut read_request = request.clone();
    read_request.transcript_protocol_version = Some(2);
    read_request.transcript_transfer = None;
    let mut packet = read_packet(services, user_id, &read_request, identity_only).await?;
    let mut chunk = match packet {
        // A pre-v2 executor returns its canonical response directly.
        TranscriptPacket::Canonical(canonical) => {
            return Ok(TranscriptPacket::Canonical(canonical));
        }
        TranscriptPacket::Chunk(chunk) => chunk,
    };
    let snapshot = chunk.transfer().snapshot_id.clone();
    let total = chunk.transfer().total_bytes;
    if total <= 0 || total as usize > MAX_TRANSCRIPT_BYTES {
        return Err(invalid_transcript_transfer("encoded_size_limit"));
    }
    let mut data: Vec<u8> = Vec::new();
    loop {
        let transfer = chunk.transfer();
        if transfer.snapshot_id != snapshot
            || transfer.total_bytes != total
            || transfer.offset != data.len() as i64
        {
            return Err(invalid_transcript_transfer("inconsistent_snapshot"));
        }
        let piece = decode_chunk(transfer.payload()).map_err(invalid_transcript_transfer)?;
        data.extend_from_slice(&piece);
        if data.len() > total as usize {
            return Err(invalid_transcript_transfer("invalid_chunk_size"));
        }
        match transfer.next_offset {
            None => {
                if data.len() != total as usize {
                    return Err(invalid_transcript_transfer("incomplete_snapshot"));
                }
                break;
            }
            Some(next) => {
                if next != data.len() as i64 {
                    return Err(invalid_transcript_transfer("invalid_chunk_offset"));
                }
                read_request.transcript_transfer = Some(TranscriptTransferRequest {
                    snapshot_id: snapshot.clone(),
                    offset: data.len() as i64,
                });
                packet = read_packet(services, user_id, &read_request, identity_only).await?;
                chunk = match packet {
                    TranscriptPacket::Chunk(chunk) => chunk,
                    TranscriptPacket::Canonical(_) => {
                        return Err(invalid_transcript_transfer("invalid_continuation"));
                    }
                };
            }
        }
    }
    let snapshot_for_unpack = snapshot.clone();
    let unpacked =
        tokio::task::spawn_blocking(move || unpack_transcript(&data, &snapshot_for_unpack))
            .await
            .map_err(|_| invalid_transcript_transfer("invalid_snapshot_encoding"))?
            .map_err(invalid_transcript_transfer)?;
    Ok(TranscriptPacket::Canonical(Box::new(unpacked)))
}

/// `HTTPException(502, "Runtime returned an invalid conversation response")`.
fn invalid_transcript_transfer(reason: &'static str) -> FastApiError {
    tracing::warn!(reason, "runtime transcript transfer rejected");
    FastApiError::detail(
        StatusCode::BAD_GATEWAY,
        "Runtime returned an invalid conversation response",
    )
}

/// One authorized packet read: address resolution, the owned device RPC, and
/// the model validation of the device's response.
async fn read_packet(
    services: &TranscriptServices<'_>,
    user_id: i32,
    request: &TranscriptRequest,
    identity_only: bool,
) -> Result<TranscriptPacket, FastApiError> {
    let started_at = Instant::now();
    let numeric_user_id = i64::from(user_id);
    let (rpc_user_id, address) = match &request.project_session {
        Some(scope) => {
            let resolved = resolve_owned_project_transcript(
                &services.mysql,
                numeric_user_id,
                &request.device_id,
                &request.local_task_id,
                &ProjectScope {
                    project_id: &scope.project_id,
                    issue_id: &scope.issue_id,
                },
            )
            .await?;
            (
                resolved.owner_user_id,
                NormalizedAddress {
                    device_id: resolved.device_id,
                    workspace_path: None,
                    task_id: resolved.task_id,
                    runtime_handle: None,
                },
            )
        }
        None => {
            let address = normalized_address(request);
            if services.message_route.is_none() {
                ensure_owned_device(services.state, numeric_user_id, &address.device_id).await?;
                touch_workspace_mapping(services.state, numeric_user_id, &address).await?;
            }
            (numeric_user_id, address)
        }
    };
    let mut payload = transcript_payload(request, &address);
    if identity_only {
        if let Some(object) = payload.as_object_mut() {
            object.remove("threadId");
        }
        payload["identityOnly"] = Value::Bool(true);
    }
    let allow_app_device_task_reading = services.im_question || request.project_session.is_some();
    let route_started_at = Instant::now();
    let (result, envelope_started_at) = call_transcript_rpc(
        services,
        rpc_user_id,
        &address.device_id,
        payload,
        allow_app_device_task_reading,
    )
    .await?;
    let completed_at = Instant::now();
    let elapsed = completed_at.duration_since(started_at);
    if elapsed >= SLOW_TRANSCRIPT_PACKET {
        // The envelope includes adapter publication, the device ACK and decoding.
        tracing::info!(
            user_id,
            device_id = address.device_id,
            local_task_id = address.task_id,
            elapsed_ms = elapsed.as_millis() as u64,
            prepare_ms = route_started_at.duration_since(started_at).as_millis() as u64,
            route_ms = envelope_started_at
                .duration_since(route_started_at)
                .as_millis() as u64,
            envelope_ms = completed_at.duration_since(envelope_started_at).as_millis() as u64,
            continuation = request.transcript_transfer.is_some(),
            "runtime transcript RPC completed"
        );
    } else {
        tracing::info!(
            user_id,
            device_id = address.device_id,
            local_task_id = address.task_id,
            elapsed_ms = elapsed.as_millis() as u64,
            "runtime transcript RPC completed"
        );
    }
    raise_runtime_rpc_failure(&result)?;
    if result.get("transcriptProtocolVersion").is_some() {
        return transcript_packet_from_value(&result).map_err(|()| {
            tracing::error!(
                device_id = address.device_id,
                local_task_id = address.task_id,
                "invalid runtime transcript chunk response"
            );
            FastApiError::detail(
                StatusCode::BAD_GATEWAY,
                "Runtime returned an invalid conversation response",
            )
        });
    }
    if !matches!(result.get("turns"), Some(Value::Array(_))) {
        return Err(FastApiError::detail(
            StatusCode::BAD_GATEWAY,
            "Runtime transcript response is missing canonical turns",
        ));
    }
    RuntimeTranscriptResponse::from_value(&result)
        .map(Box::new)
        .map(TranscriptPacket::Canonical)
        .map_err(|()| {
            tracing::error!(
                device_id = address.device_id,
                local_task_id = address.task_id,
                "invalid runtime transcript response"
            );
            FastApiError::detail(
                StatusCode::BAD_GATEWAY,
                "Runtime returned an invalid conversation response",
            )
        })
}

/// `_ensure_owned_device`: `device_service.get_device_by_device_id` (an
/// unambiguous owned alias) or the runtime route identity; both reduce to the
/// same alias resolution.
pub(crate) async fn ensure_owned_device(
    state: &RuntimeWorkState,
    user_id: i64,
    device_id: &str,
) -> Result<(), FastApiError> {
    match resolve_session_device(&state.devices.mysql, user_id, device_id).await {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Device not found or access denied",
        )),
        Err(error) => {
            tracing::error!(%error, user_id, device_id, "device identity lookup failed");
            Err(FastApiError::unhandled())
        }
    }
}

/// The `DeviceWorkspace` Kind row read by `touch_device_workspace_kind`.
#[derive(Debug, brz_mysql::FromMysqlRow)]
struct WorkspaceMappingRow {
    #[mysql(rename = "kinds_id")]
    id: i64,
    #[mysql(rename = "kinds_json")]
    json: Value,
}

const WORKSPACE_MAPPING_SELECT: &str = "SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, \
     kinds.kind AS kinds_kind, kinds.name AS kinds_name, \
     kinds.namespace AS kinds_namespace, kinds.json AS kinds_json, \
     kinds.is_active AS kinds_is_active, kinds.created_at AS kinds_created_at, \
     kinds.updated_at AS kinds_updated_at \nFROM kinds \n";

/// `_get_device_workspace_kind`'s `db.query(Kind).filter(...).first()`, rendered
/// as the Source's PyMySQL text statement with inlined literals.
fn workspace_mapping_select(user_id: i64, kind_name: &str) -> String {
    format!(
        "{WORKSPACE_MAPPING_SELECT}WHERE kinds.user_id = {user_id} AND kinds.kind = 'DeviceWorkspace' \
         AND kinds.namespace = 'runtime-work' AND kinds.name = {name} \
         AND kinds.is_active = 1 \n LIMIT 1",
        name = quote_sql_literal(kind_name),
    )
}

/// `row.json = resource` on the loaded entity: `json` plus the model's
/// `onupdate=func.now()` clock, keyed by primary key.
fn workspace_mapping_update(kind_id: i64, document: &Value) -> String {
    format!(
        "UPDATE kinds SET json={json}, updated_at=now() WHERE kinds.id = {kind_id}",
        json = quote_sql_literal(&crate::json_compat::python_json_value(document)),
    )
}

/// `db.refresh(row)`: reload the updated entity by primary key.
fn workspace_mapping_refresh(kind_id: i64) -> String {
    format!("{WORKSPACE_MAPPING_SELECT}WHERE kinds.id = {kind_id}")
}

/// `_touch_workspace_mapping` -> `touch_device_workspace_kind`: update the
/// `DeviceWorkspace` Kind's `lastSeenAt` when the mapping exists.
///
/// The Source sends PyMySQL text statements with every value inlined, so the
/// lookup and update render their literals instead of binding parameters.
pub(crate) async fn update_workspace_mapping(
    state: &RuntimeWorkState,
    user_id: i64,
    address: &NormalizedAddress,
) -> Result<Option<i64>, FastApiError> {
    let Some(workspace_path) = address.workspace_path.as_deref() else {
        return Ok(None);
    };
    let path_hash = hex_sha256(workspace_path.as_bytes());
    let kind_name = device_workspace_kind_name(&address.device_id, &path_hash);
    let row: Option<WorkspaceMappingRow> = state
        .devices
        .mysql
        .fetch_optional(workspace_mapping_select(user_id, &kind_name), ())
        .await
        .map_err(|error| {
            tracing::error!(%error, user_id, "device workspace mapping read failed");
            FastApiError::unhandled()
        })?;
    let Some(WorkspaceMappingRow { id: kind_id, json }) = row else {
        return Ok(None);
    };
    let mut resource = match json {
        Value::Object(object) => object,
        _ => Map::new(),
    };
    let mut status = match resource.get("status") {
        Some(Value::Object(status)) => status.clone(),
        _ => Map::new(),
    };
    status.insert(
        "lastSeenAt".to_string(),
        Value::String(
            Utc::now()
                .with_nanosecond(0)
                .unwrap_or_else(Utc::now)
                .to_rfc3339_opts(SecondsFormat::Secs, false),
        ),
    );
    resource.insert("status".to_string(), Value::Object(status));
    let update = workspace_mapping_update(kind_id, &Value::Object(resource));
    state
        .devices
        .mysql
        .execute(update, ())
        .await
        .map_err(|error| {
            tracing::error!(%error, user_id, "device workspace mapping update failed");
            FastApiError::unhandled()
        })?;
    Ok(Some(kind_id))
}

pub(crate) async fn touch_workspace_mapping(
    state: &RuntimeWorkState,
    user_id: i64,
    address: &NormalizedAddress,
) -> Result<(), FastApiError> {
    let Some(kind_id) = update_workspace_mapping(state, user_id, address).await? else {
        return Ok(());
    };
    // `db.refresh(row)` reloads the updated entity before the response.
    let _: Option<WorkspaceMappingRow> = state
        .devices
        .mysql
        .fetch_optional(workspace_mapping_refresh(kind_id), ())
        .await
        .map_err(|error| {
            tracing::error!(%error, user_id, "device workspace mapping refresh failed");
            FastApiError::unhandled()
        })?;
    Ok(())
}

/// `device_workspace_kind_name(device_id, workspace_path_hash)`.
pub(super) fn device_workspace_kind_name(device_id: &str, workspace_path_hash: &str) -> String {
    let key = format!("{}:{workspace_path_hash}", device_id.trim());
    format!("device-workspace-{}", &hex_sha256(key.as_bytes())[..32])
}

pub(super) fn hex_sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `runtime_rpc_service.call` plus `RuntimeRouteResolver.resolve`.
async fn call_transcript_rpc(
    services: &TranscriptServices<'_>,
    user_id: i64,
    device_id: &str,
    payload: Value,
    allow_app_device_task_reading: bool,
) -> Result<(Value, Instant), FastApiError> {
    let resolved;
    let identity = if let Some(route) = services.message_route {
        route
    } else {
        resolved = resolve_runtime_route_identity(&services.mysql, user_id, device_id)
            .await
            .map_err(|error| {
                tracing::error!(%error, user_id, device_id, "runtime route identity read failed");
                FastApiError::unhandled()
            })?;
        let Some(identity) = resolved.as_ref() else {
            return Err(rpc_failure(
                "Device not found, access denied, or ambiguous historical identity; \
             select a specific device",
            ));
        };
        identity
    };
    let online: Option<Value> = read_online_state(
        services.redis.as_ref(),
        user_id,
        &identity.runtime_device_id,
    )
    .await?;
    let Some(Value::Object(online)) = online else {
        return Err(rpc_failure(format!(
            "Device '{}' is offline",
            identity.logical_device_id
        )));
    };
    let Some(socket_id) = online
        .get("socket_id")
        .filter(|value| brz_json::adapters::python_truthy(value))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|socket_id| !socket_id.is_empty())
    else {
        return Err(rpc_failure(format!(
            "Device '{}' has no current Runtime socket",
            identity.logical_device_id
        )));
    };
    if !runtime_instance_matches(&identity.runtime_instance_id, &online) {
        return Err(rpc_failure(format!(
            "Device '{}' reported a stale Runtime route",
            identity.logical_device_id
        )));
    }
    // `runtime_rpc_service.call` admits an App device through the validated
    // project-transcript grant or through the installation-reported personal
    // task consent (`runtime_features.remoteTaskAccess`), not only through the
    // remote-control policy. Reuse the shared authorization so this branch
    // stays identical to every other owned-device RPC.
    let grant = crate::runtime_rpc_policy::authorize(
        &crate::runtime_rpc::Route {
            logical_device_id: identity.logical_device_id.clone(),
            runtime_device_id: identity.runtime_device_id.clone(),
            app_device_id: identity.app_device_id.clone(),
            device_type: identity.device_type,
            socket_id: socket_id.to_string(),
            online: online.clone(),
        },
        RUNTIME_TASKS_TRANSCRIPT_METHOD,
        allow_app_device_task_reading,
    )
    .ok_or_else(|| FastApiError::forbidden(REMOTE_CONTROL_DISABLED_MESSAGE))?;

    let mut request = serde_json::json!({
        "method": RUNTIME_TASKS_TRANSCRIPT_METHOD,
        "payload": payload,
    });
    // `runtime_rpc_service.call` adds the project-session task scope when an
    // App device is granted transcript reading.
    if grant == crate::runtime_rpc_policy::TaskGrant::ProjectRead {
        request["appTaskAccessScope"] = Value::String("project-session".to_string());
    }
    let envelope_started_at = Instant::now();
    let result = call_runtime_method_envelope(
        services.state.devices.as_ref().into(),
        user_id,
        socket_id,
        request,
        RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS,
    )
    .await
    .map_err(|error| {
        if matches!(error, RuntimeCallError::Timeout) {
            tracing::warn!(
                user_id,
                device_id = identity.logical_device_id,
                socket_fingerprint = &hex_sha256(socket_id.as_bytes())[..16],
                timeout_seconds = RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS
                    + crate::runtime_work::SOCKET_ACK_GRACE_SECONDS,
                "runtime transcript RPC acknowledgement timed out"
            );
        }
        transcript_rpc_error(error, &identity.logical_device_id)
    })?;
    let Value::Object(mut result) = result else {
        return Err(rpc_failure("Runtime RPC returned an invalid response"));
    };
    for key in ["deviceId", "device_id"] {
        if result.get(key).and_then(Value::as_str) == Some(identity.runtime_device_id.as_str()) {
            result.insert(
                key.to_string(),
                Value::String(identity.logical_device_id.clone()),
            );
        }
    }
    Ok((Value::Object(result), envelope_started_at))
}

/// `_classify_rpc_error` rendered as the endpoint's `502 {"detail": ...}`.
fn transcript_rpc_error(error: RuntimeCallError, logical_device_id: &str) -> FastApiError {
    let method = RUNTIME_TASKS_TRANSCRIPT_METHOD;
    let message = match error {
        RuntimeCallError::Timeout => format!(
            "Runtime RPC '{method}' timed out after {} seconds waiting for device \
             '{logical_device_id}'.",
            RUNTIME_TRANSCRIPT_TIMEOUT_SECONDS + crate::runtime_work::SOCKET_ACK_GRACE_SECONDS
        ),
        RuntimeCallError::Closed => format!(
            "Runtime RPC '{method}' failed because device '{logical_device_id}' \
             disconnected before acknowledging the request."
        ),
        RuntimeCallError::Unavailable(reason) => {
            format!("Runtime RPC '{method}' failed: {reason}")
        }
        RuntimeCallError::Decode => "Runtime RPC returned an unreadable payload".to_string(),
    };
    rpc_failure(message)
}

fn rpc_failure(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_GATEWAY, message)
}

/// `_raise_runtime_rpc_failure`: only the literal `false` sentinel fails.
fn raise_runtime_rpc_failure(result: &Value) -> Result<(), FastApiError> {
    if result.get("success") != Some(&Value::Bool(false)) {
        return Ok(());
    }
    // The executor can observe a revocation before the gateway receives the device update.
    if result.get("code").and_then(Value::as_str) == Some("remote_control_disabled") {
        return Err(FastApiError::forbidden(REMOTE_CONTROL_DISABLED_MESSAGE));
    }
    let detail = result
        .get("error")
        .filter(|value| brz_json::adapters::python_truthy(value))
        .map(crate::device_commands::python_str)
        .unwrap_or_else(|| "Runtime RPC failed".to_string());
    Err(FastApiError::detail(StatusCode::BAD_GATEWAY, detail))
}

/// `RuntimeTranscriptResponse`: the source model's field order, aliases and
/// defaults.
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn device_key_requires_a_signed_personal_execution_for_this_user() {
        let config = wegent_identity::config::AuthConfig {
            jwt_key: "test-only".to_owned(),
            legacy_jwt_keys: vec![],
            algorithm: "HS256".to_owned(),
        };
        let sign = |claims| {
            wegent_identity::wework_auth_tokens::create_token(
                &config.jwt_key,
                &config.algorithm,
                claims,
            )
            .unwrap()
        };
        let claims = json!({"type":"task_token","user_id":7,"user_name":"test","task_id":0,
            "subtask_id":0,"personal_runtime_control":true,"exp":Utc::now().timestamp()+60});
        let token = sign(claims.clone());
        assert!(!require_personal_control(&config, 7, false, None).unwrap());
        assert!(require_personal_control(&config, 7, true, Some(&token)).unwrap());
        for rejected in [None, Some("invalid"), Some(token.as_str())] {
            assert_eq!(
                require_personal_control(&config, 8, true, rejected)
                    .unwrap_err()
                    .status(),
                StatusCode::FORBIDDEN
            );
        }
        for (key, value) in [
            ("exp", Value::Null),
            ("exp", json!(1)),
            ("personal_runtime_control", json!(false)),
            ("task_id", json!(2)),
            ("subtask_id", json!(3)),
            ("project_group_execution", json!(true)),
            ("dispatch_id", json!("managed")),
            ("dispatch_role", json!("member")),
            ("device_manager_execution_id", json!(1)),
            ("manager_agent_id", json!(1)),
        ] {
            let mut modified = claims.clone();
            modified[key] = value;
            assert!(
                require_personal_control(&config, 7, true, Some(&sign(modified))).is_err(),
                "{key}"
            );
        }
    }

    #[test]
    fn rpc_failure_only_accepts_the_literal_false_sentinel() {
        assert!(raise_runtime_rpc_failure(&json!({"success": true})).is_ok());
        assert!(raise_runtime_rpc_failure(&json!({"success": 0})).is_ok());
        assert!(raise_runtime_rpc_failure(&json!({})).is_ok());
        let error = raise_runtime_rpc_failure(&json!({"success": false, "error": "boom"}))
            .expect_err("failure");
        assert_eq!(error.detail_message(), Some("boom"));
        assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
        let revoked = raise_runtime_rpc_failure(&json!({
            "success": false, "code": "remote_control_disabled", "error": "disabled"
        }))
        .expect_err("executor denied remote access");
        assert_eq!(revoked.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn transcript_timeout_renders_the_recorded_source_detail() {
        // Recorded Source 502 for device app-record-266878: the call waits the
        // full 30s budget plus the 5s ack grace before reporting the timeout.
        let timeout = transcript_rpc_error(RuntimeCallError::Timeout, "app-record-266878");
        assert_eq!(timeout.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            timeout.detail_message(),
            Some(
                "Runtime RPC 'runtime.tasks.transcript' timed out after 35 seconds waiting \
                 for device 'app-record-266878'."
            )
        );
        let closed = transcript_rpc_error(RuntimeCallError::Closed, "app-record-266878");
        assert_eq!(closed.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            closed.detail_message(),
            Some(
                "Runtime RPC 'runtime.tasks.transcript' failed because device \
                 'app-record-266878' disconnected before acknowledging the request."
            )
        );
    }

    #[test]
    fn workspace_kind_name_matches_the_source_hash_shape() {
        let name = device_workspace_kind_name(" device-1 ", "ab".repeat(32).as_str());
        assert!(name.starts_with("device-workspace-"));
        assert_eq!(name.len(), "device-workspace-".len() + 32);
    }

    #[test]
    fn workspace_mapping_statements_render_the_source_text_protocol() {
        let select = workspace_mapping_select(86, "device-workspace-ab");
        assert!(
            select.starts_with("SELECT kinds.id AS kinds_id, kinds.user_id AS kinds_user_id, ")
        );
        assert!(select.contains("kinds.updated_at AS kinds_updated_at \nFROM kinds \n"));
        assert!(select.ends_with(
            "WHERE kinds.user_id = 86 AND kinds.kind = 'DeviceWorkspace' \
             AND kinds.namespace = 'runtime-work' AND kinds.name = 'device-workspace-ab' \
             AND kinds.is_active = 1 \n LIMIT 1"
        ));
        assert!(!select.contains('?'));

        // `row.json = resource` plus the model's `onupdate=func.now()`.
        let update = workspace_mapping_update(42, &json!({"status": {"lastSeenAt": null}}));
        assert_eq!(
            update,
            "UPDATE kinds SET json='{\"status\": {\"lastSeenAt\": null}}', \
             updated_at=now() WHERE kinds.id = 42"
        );

        // `db.refresh(row)` reloads the entity by primary key.
        let refresh = workspace_mapping_refresh(42);
        assert_eq!(
            refresh,
            format!("{WORKSPACE_MAPPING_SELECT}WHERE kinds.id = 42")
        );
        assert!(!refresh.contains("LIMIT"));
    }
}
