// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! HTTP Goal operations for one owned Runtime task.

use std::cell::Cell;
use std::time::{Duration, Instant};

use brz_http_server::StatusCode;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value, json};

use crate::auth::SessionUser;
use crate::http_compat::FastApiError;
use crate::runtime_rpc::REMOTE_CONTROL_DISABLED_MESSAGE;
use crate::runtime_work_transcript::{ensure_owned_device, touch_workspace_mapping};
use crate::{CallFailure, NormalizedAddress, RuntimeRequestServices, RuntimeWorkState};

const CONTROL_TIMEOUT_SECONDS: i64 = 30;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CancelResponse {
    accepted: bool,
    task_id: String,
    workspace_path: Option<String>,
    error: Option<String>,
}

fn cancellation(address: NormalizedAddress, reply: &Value) -> CancelResponse {
    let failed = reply["success"] == false;
    let task_id = reply["taskId"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .unwrap_or(address.task_id);
    let workspace_path = reply["workspacePath"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .or(address.workspace_path);
    let mut error = reply["error"].as_str().map(str::to_owned);
    if failed && error.as_deref().is_none_or(str::is_empty) {
        error = Some("Runtime cancel failed".into())
    }
    CancelResponse {
        // `bool(result.get("accepted", True))`: a numeric or string truthy
        // value is accepted, not only the JSON boolean.
        accepted: !failed
            && reply
                .get("accepted")
                .is_none_or(crate::json_compat::python_truthy),
        task_id,
        workspace_path,
        error,
    }
}

const CANCEL: &str = "runtime.tasks.cancel";

#[brz_http_server::post("/api/runtime-work/cancel")]
async fn cancel_task(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    #[header("x-request-id")] request_id: Option<crate::http_compat::LogRequestId<'_>>,
    body: Value,
) -> Result<CancelResponse, FastApiError> {
    let address = decode_request::<TaskControlAddress>(body)?.normalize()?;
    let reply = call_task_control(
        state,
        user.id,
        &address,
        CANCEL,
        address.payload(),
        request_id.and_then(|id| id.0),
    )
    .await?;
    Ok(cancellation(address, &reply))
}

#[test]
fn cancel_reports_failure_and_preserves_original_task() {
    let addr = NormalizedAddress::new("d".into(), Some("/a"), " t ", None);
    let response = cancellation(
        NormalizedAddress::new("d".into(), Some("/a"), " t ", None),
        &json!({"success":false}),
    );
    assert_eq!(
        json!(response),
        json!({"accepted":false,"taskId":"t","workspacePath":"/a","error":"Runtime cancel failed"})
    );
    // The source coerces `accepted` with `bool(...)`, so a numeric truthy value
    // is accepted rather than treated as a missing boolean.
    assert!(cancellation(addr, &json!({"accepted":1})).accepted);
}

pub(crate) const GOAL_GET: &str = "runtime.tasks.goal.get";

// Keep HTTP correlation local to this read, outside the device protocol.
tokio::task_local! {
    static GOAL_WAIT: Cell<Option<(Duration, Duration)>>;
}

pub(crate) fn record_goal_wait(publish: Duration, callback: Duration) {
    let _ = GOAL_WAIT.try_with(|wait| wait.set(Some((publish, callback))));
}

#[brz_http_server::post("/api/runtime-work/goal/get")]
async fn get_goal(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    #[header("x-request-id")] request_id: Option<crate::http_compat::LogRequestId<'_>>,
    body: Value,
) -> Result<GoalResponse, FastApiError> {
    let request: GoalRequest = decode_request(body)?;
    let address = request.address.normalize()?;
    let result = GOAL_WAIT
        .scope(
            Cell::new(None),
            call_task_control(
                state,
                user.id,
                &address,
                GOAL_GET,
                address.payload(),
                request_id.and_then(|id| id.0),
            ),
        )
        .await?;
    decode_goal_result(result)?.response(address.task_id, "Runtime goal read failed")
}

#[brz_http_server::post("/api/runtime-work/goal/set")]
async fn set_goal(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<GoalSetResponse, FastApiError> {
    let request: GoalSetRequest = decode_request(body)?;
    let address = request.address.normalize()?;
    let payload = request.patch.payload(&address)?;
    let result = call_goal(state, user.id, &address, "runtime.tasks.goal.set", payload).await?;
    let resumed = result.accepted() && result.resumed;
    Ok(GoalSetResponse {
        response: result.response(address.task_id, "Runtime goal update failed")?,
        resumed,
    })
}

#[brz_http_server::post("/api/runtime-work/goal/clear")]
async fn clear_goal(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<GoalClearResponse, FastApiError> {
    let request: GoalRequest = decode_request(body)?;
    let address = request.address.normalize()?;
    let result = call_goal(
        state,
        user.id,
        &address,
        "runtime.tasks.goal.clear",
        address.payload(),
    )
    .await?;
    let cleared = result.accepted() && result.cleared;
    Ok(GoalClearResponse {
        outcome: result.outcome(address.task_id, "Runtime goal clear failed"),
        cleared,
    })
}

async fn call_goal(
    state: &RuntimeWorkState,
    user_id: i32,
    address: &NormalizedAddress,
    method: &str,
    payload: Map<String, Value>,
) -> Result<GoalResult, FastApiError> {
    let result = call_task_control(state, user_id, address, method, payload, None).await?;
    decode_goal_result(result)
}

fn decode_goal_result(result: Value) -> Result<GoalResult, FastApiError> {
    serde_json::from_value(result).map_err(|_| gateway_error("Invalid Runtime goal response"))
}

#[brz_http_server::post("/api/runtime-work/sequence")]
async fn control_message_sequence(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    #[header("x-request-id")] request_id: Option<crate::http_compat::LogRequestId<'_>>,
    body: Value,
) -> Result<Value, FastApiError> {
    let request: SequenceRequest = decode_request(body)?;
    let address = request.address.normalize()?;
    let (method, payload) = request.operation.into_rpc(&address);
    call_task_control(
        state,
        user.id,
        &address,
        method,
        payload,
        request_id.and_then(|id| id.0),
    )
    .await
}

#[derive(Deserialize)]
struct SequenceRequest {
    address: TaskControlAddress,
    #[serde(flatten)]
    operation: SequenceOperation,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum SequenceOperation {
    Get,
    Append {
        batch: Map<String, Value>,
    },
    Change {
        revision: i64,
        change: Map<String, Value>,
    },
}

impl SequenceOperation {
    fn into_rpc(self, address: &NormalizedAddress) -> (&'static str, Map<String, Value>) {
        let mut payload = address.payload();
        let method = match self {
            Self::Get => "runtime.tasks.sequence.get",
            Self::Append { batch } => {
                payload.insert("batch".into(), Value::Object(batch));
                "runtime.tasks.sequence.append"
            }
            Self::Change { revision, change } => {
                payload.insert("revision".into(), json!(revision));
                payload.insert("change".into(), Value::Object(change));
                "runtime.tasks.sequence.change"
            }
        };
        (method, payload)
    }
}

#[tracing::instrument(skip_all, fields(user_id, method))]
async fn call_task_control(
    state: &RuntimeWorkState,
    user_id: i32,
    address: &NormalizedAddress,
    method: &str,
    payload: Map<String, Value>,
    request_id: Option<&str>,
) -> Result<Value, FastApiError> {
    let owner = i64::from(user_id);
    let started = (method == GOAL_GET).then(Instant::now);
    ensure_owned_device(state, owner, &address.device_id).await?;
    let owned = started.map(|_| Instant::now());
    touch_workspace_mapping(state, owner, address).await?;
    let mapped = started.map(|_| Instant::now());
    let services = RuntimeRequestServices {
        auth: &state.auth,
        mysql: &state.devices.mysql,
        transport: state.devices.as_ref().into(),
        proxy: state.proxy.as_ref(),
    };
    let result = crate::call_owned_runtime(
        &services,
        owner,
        &address.device_id,
        method,
        Value::Object(payload),
        CONTROL_TIMEOUT_SECONDS,
        false,
        None,
    )
    .await;
    if let (Some(start), Some(owned), Some(mapped)) = (started, owned, mapped) {
        let finished = Instant::now();
        if finished - start >= Duration::from_secs(3) || result.is_err() {
            let wait = GOAL_WAIT.try_with(Cell::get).ok().flatten();
            let code = match &result {
                Ok(_) => "ok",
                Err(CallFailure::Rpc(error)) => error.code.as_str(),
                Err(CallFailure::Internal) => "internal",
            };
            tracing::warn!(
                request_id,
                code,
                ownership_ms = (owned - start).as_millis() as u64,
                mapping_ms = (mapped - owned).as_millis() as u64,
                rpc_ms = (finished - mapped).as_millis() as u64,
                publish_ms = wait.map(|(p, _)| p.as_millis() as u64),
                callback_wait_ms = wait.map(|(_, c)| c.as_millis() as u64),
                "slow or failed runtime goal read"
            );
        }
    }
    task_control_result(method, request_id, result)
}

fn task_control_result(
    method: &str,
    request_id: Option<&str>,
    result: Result<Value, CallFailure>,
) -> Result<Value, FastApiError> {
    let sequence = method.starts_with("runtime.tasks.sequence.");
    match result {
        // The executor may observe revocation before the gateway sees the device update.
        Ok(reply)
            if sequence
                && reply["success"] == false
                && reply["code"] == "remote_control_disabled" =>
        {
            Err(FastApiError::forbidden(REMOTE_CONTROL_DISABLED_MESSAGE))
        }
        Ok(reply) => Ok(reply),
        Err(CallFailure::Rpc(error)) => {
            if method == CANCEL {
                tracing::warn!(
                    request_id,
                    code = %error.code,
                    retryable = error.retryable,
                    "runtime cancel RPC failed"
                );
                // Route resolution failed before dispatch. No executor acknowledged cancellation.
                if error.code == "device_offline" {
                    return Err(FastApiError::json_body(
                        StatusCode::SERVICE_UNAVAILABLE,
                        json!({"error_code":503, "detail":error.message}),
                    ));
                }
            }
            if sequence {
                tracing::warn!(
                    method,
                    request_id,
                    code = %error.code,
                    retryable = error.retryable,
                    "runtime message sequence RPC failed"
                );
                if error.code == "remote_control_disabled" {
                    return Err(FastApiError::forbidden(REMOTE_CONTROL_DISABLED_MESSAGE));
                }
            }
            Err(gateway_error(error.message))
        }
        Err(CallFailure::Internal) => Err(FastApiError::unhandled()),
    }
}

#[derive(Deserialize)]
struct GoalRequest {
    address: TaskControlAddress,
}

#[derive(Deserialize)]
struct GoalSetRequest {
    address: TaskControlAddress,
    #[serde(flatten)]
    patch: GoalPatch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TaskControlAddress {
    #[serde(alias = "device_id")]
    device_id: String,
    #[serde(alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(alias = "localTaskId", alias = "local_task_id")]
    task_id: String,
    #[serde(alias = "runtime_handle")]
    runtime_handle: Option<Map<String, Value>>,
}

impl TaskControlAddress {
    pub(super) fn normalize(self) -> Result<NormalizedAddress, FastApiError> {
        if self.device_id.trim().is_empty() {
            return Err(validation_error(
                &["body", "address", "deviceId"],
                "Device ID is required",
            ));
        }
        if self.task_id.trim().is_empty() {
            return Err(validation_error(
                &["body", "address", "taskId"],
                "Task ID is required",
            ));
        }
        let handle = self.runtime_handle.map(Value::Object);
        Ok(NormalizedAddress::new(
            self.device_id,
            self.workspace_path.as_deref(),
            &self.task_id,
            handle.as_ref(),
        ))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalPatch {
    #[serde(default, deserialize_with = "present_field")]
    objective: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_field")]
    status: Option<Option<GoalStatus>>,
    #[serde(default, alias = "token_budget", deserialize_with = "present_field")]
    token_budget: Option<Option<i64>>,
}

impl GoalPatch {
    fn payload(self, address: &NormalizedAddress) -> Result<Map<String, Value>, FastApiError> {
        if self
            .objective
            .as_ref()
            .and_then(Option::as_ref)
            .is_some_and(String::is_empty)
        {
            return Err(validation_error(
                &["body", "objective"],
                "Objective must not be empty",
            ));
        }
        if self.token_budget.flatten().is_some_and(|budget| budget < 1) {
            return Err(validation_error(
                &["body", "tokenBudget"],
                "Token budget must be at least 1",
            ));
        }
        let mut payload = address.payload();
        if let Some(objective) = self.objective {
            payload.insert("objective".into(), json!(objective));
        }
        if let Some(status) = self.status {
            payload.insert("status".into(), json!(status));
        }
        if let Some(token_budget) = self.token_budget {
            payload.insert("tokenBudget".into(), json!(token_budget));
        }
        Ok(payload)
    }
}

// Explicit null clears an optional field. An omitted field leaves it untouched.
fn present_field<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum GoalStatus {
    Active,
    Paused,
    Blocked,
    UsageLimited,
    BudgetLimited,
    Complete,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeGoal {
    #[serde(alias = "thread_id")]
    thread_id: String,
    objective: String,
    status: GoalStatus,
    #[serde(alias = "token_budget")]
    token_budget: Option<i64>,
    #[serde(default, alias = "tokens_used")]
    tokens_used: i64,
    #[serde(default, alias = "time_used_seconds")]
    time_used_seconds: i64,
    #[serde(alias = "created_at")]
    created_at: i64,
    #[serde(alias = "updated_at")]
    updated_at: i64,
    #[serde(flatten)]
    additional: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoalResult {
    success: Option<bool>,
    accepted: Option<bool>,
    task_id: Option<String>,
    error: Option<String>,
    goal: Option<Value>,
    #[serde(default)]
    resumed: bool,
    #[serde(default)]
    cleared: bool,
}

impl GoalResult {
    fn accepted(&self) -> bool {
        self.success != Some(false) && self.accepted != Some(false)
    }

    fn outcome(self, task_id: String, default_error: &str) -> GoalOutcome {
        let accepted = self.accepted();
        GoalOutcome {
            accepted,
            task_id: self.task_id.filter(|id| !id.is_empty()).unwrap_or(task_id),
            error: (!accepted).then(|| {
                self.error
                    .filter(|error| !error.is_empty())
                    .unwrap_or_else(|| default_error.to_owned())
            }),
        }
    }

    fn response(
        mut self,
        task_id: String,
        default_error: &str,
    ) -> Result<GoalResponse, FastApiError> {
        let goal = if self.accepted() {
            self.goal.take().map(decode_goal).transpose()?
        } else {
            None
        };
        Ok(GoalResponse {
            outcome: self.outcome(task_id, default_error),
            goal,
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GoalOutcome {
    accepted: bool,
    task_id: String,
    error: Option<String>,
}

#[derive(Serialize)]
struct GoalResponse {
    #[serde(flatten)]
    outcome: GoalOutcome,
    goal: Option<RuntimeGoal>,
}

#[derive(Serialize)]
struct GoalSetResponse {
    #[serde(flatten)]
    response: GoalResponse,
    resumed: bool,
}

#[derive(Serialize)]
struct GoalClearResponse {
    #[serde(flatten)]
    outcome: GoalOutcome,
    cleared: bool,
}

pub(super) fn decode_request<T: serde::de::DeserializeOwned>(
    body: Value,
) -> Result<T, FastApiError> {
    serde_json::from_value(body).map_err(|error| validation_error(&["body"], &error.to_string()))
}

fn decode_goal(body: Value) -> Result<RuntimeGoal, FastApiError> {
    serde_json::from_value::<RuntimeGoal>(body)
        .ok()
        .filter(|goal| !goal.thread_id.is_empty())
        .ok_or_else(|| gateway_error("Runtime goal response did not match the Goal contract"))
}

pub(super) fn validation_error(location: &[&str], message: &str) -> FastApiError {
    FastApiError::request_validation([
        json!({"type": "value_error", "loc": location, "msg": message}),
    ])
}

fn gateway_error(detail: impl Into<String>) -> FastApiError {
    FastApiError::json_body(
        StatusCode::BAD_GATEWAY,
        json!({"error_code": 502, "detail": detail.into()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn goal_patch_preserves_explicit_null_and_only_forwards_public_fields() {
        let request: GoalSetRequest = decode_request(json!({
            "address": {
                "deviceId": "device-1",
                "localTaskId": " task-1 ",
                "workspacePath": " /repo/Wegent/ ",
                "runtimeHandle": {"wegentTeam": {"id": 42}, "private": true}
            },
            "status": "paused",
            "token_budget": null,
            "eventGoalExpected": {"status": "active"}
        }))
        .unwrap();
        let address = request.address.normalize().unwrap();
        assert_eq!(
            Value::Object(request.patch.payload(&address).unwrap()),
            json!({
                "deviceId": "device-1", "taskId": "task-1", "workspacePath": "/repo/Wegent",
                "runtimeHandle": {"wegentTeam": {"id": 42}}, "status": "paused", "tokenBudget": null
            }),
        );
    }

    #[test]
    fn sequence_control_uses_only_the_authenticated_address_and_selected_action() {
        let request: SequenceRequest = decode_request(json!({
            "address": {"deviceId":"device-1","taskId":"task-1"},
            "action":"change",
            "revision":3,
            "change":{"action":"move","id":"step-2","direction":"up"},
            "taskId":"different-task",
            "method":"runtime.tasks.send"
        }))
        .unwrap();
        let address = request.address.normalize().unwrap();
        let (method, payload) = request.operation.into_rpc(&address);
        assert_eq!(method, "runtime.tasks.sequence.change");
        assert_eq!(payload["taskId"], "task-1");
        assert_eq!(payload["revision"], 3);
        assert!(!payload.contains_key("method"));
    }

    #[test]
    fn offline_cancel_reports_unavailability_without_claiming_acceptance() {
        let failure = |method| {
            task_control_result(
                method,
                None,
                Err(CallFailure::Rpc(crate::RuntimeRpcError {
                    code: "device_offline".into(),
                    message: "Device 'd' is offline".into(),
                    retryable: Some(true),
                    details: Some(json!({"deviceId":"d"})),
                })),
            )
            .unwrap_err()
        };
        let error = failure(CANCEL);
        assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            error.body_json(),
            json!({"error_code":503, "detail":"Device 'd' is offline"})
        );
        assert_eq!(failure(GOAL_GET).status(), StatusCode::BAD_GATEWAY);
    }

    #[test]
    fn sequence_maps_only_explicit_remote_control_denials_to_forbidden() {
        let address = NormalizedAddress::new("device-1".into(), None, "task-1", None);
        let rpc_failure = |code: &str| {
            CallFailure::Rpc(crate::RuntimeRpcError {
                code: code.into(),
                message: "RPC failed".into(),
                retryable: Some(false),
                details: None,
            })
        };
        for operation in [
            SequenceOperation::Get,
            SequenceOperation::Append { batch: Map::new() },
            SequenceOperation::Change {
                revision: 1,
                change: Map::new(),
            },
        ] {
            let (method, _) = operation.into_rpc(&address);
            let control = |result| task_control_result(method, None, result);
            for denial in [
                Err(rpc_failure("remote_control_disabled")),
                Ok(json!({"success":false, "code":"remote_control_disabled"})),
            ] {
                let error = control(denial).unwrap_err();
                assert_eq!(error.status(), StatusCode::FORBIDDEN, "{method}");
                assert_eq!(
                    error.detail_message(),
                    Some(REMOTE_CONTROL_DISABLED_MESSAGE)
                );
            }
            let error = control(Err(rpc_failure("runtime_rpc_timeout"))).unwrap_err();
            assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
            assert_eq!(
                error.body_json(),
                json!({"error_code":502, "detail":"RPC failed"})
            );
            for reply in [
                json!({"accepted":true, "revision":2}),
                json!({"accepted":false, "code":"message_sequence_stale", "revision":3}),
            ] {
                assert_eq!(control(Ok(reply.clone())).unwrap(), reply);
            }
        }
        for method in ["runtime.tasks.goal.get", "runtime.tasks.cancel"] {
            let error =
                task_control_result(method, None, Err(rpc_failure("remote_control_disabled")))
                    .unwrap_err();
            assert_eq!(error.status(), StatusCode::BAD_GATEWAY);
        }
    }

    #[test]
    fn goal_patch_validates_objective_and_budget() {
        let address = NormalizedAddress::new("device-1".into(), None, "task-1", None);
        for invalid in [json!({"objective": ""}), json!({"tokenBudget": 0})] {
            let patch: GoalPatch = decode_request(invalid).unwrap();
            assert_eq!(
                patch.payload(&address).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
        let patch: GoalPatch = decode_request(json!({"objective": "x", "tokenBudget": 1})).unwrap();
        assert_eq!(patch.payload(&address).unwrap()["tokenBudget"], 1);
    }

    #[test]
    fn goal_result_distinguishes_missing_goal_rejection_and_invalid_success_data() {
        for (rpc, expected) in [
            (
                json!({"success": true, "accepted": true, "goal": null}),
                json!({"accepted": true, "taskId": "task-1", "error": null, "goal": null}),
            ),
            (
                json!({"success": false, "error": "session is not ready", "goal": {}}),
                json!({"accepted": false, "taskId": "task-1", "error": "session is not ready", "goal": null}),
            ),
            (
                json!({"accepted": true, "taskId": "task-1", "goal": {
                    "thread_id": "thread-1", "objective": "Ship the fix", "status": "usageLimited",
                    "created_at": 1790000000000_i64, "updatedAt": 1790000001000_i64, "provider": "codex"
                }}),
                json!({"accepted": true, "taskId": "task-1", "error": null, "goal": {
                    "threadId": "thread-1", "objective": "Ship the fix", "status": "usageLimited",
                    "createdAt": 1790000000000_i64, "updatedAt": 1790000001000_i64, "provider": "codex",
                    "tokenBudget": null, "tokensUsed": 0, "timeUsedSeconds": 0
                }}),
            ),
        ] {
            let result: GoalResult = serde_json::from_value(rpc).unwrap();
            let response = result.response("task-1".into(), "read failed").unwrap();
            assert_eq!(serde_json::to_value(response).unwrap(), expected);
        }

        let result: GoalResult =
            serde_json::from_value(json!({"accepted": true, "goal": {}})).unwrap();
        assert_eq!(
            result
                .response("task-1".into(), "read failed")
                .err()
                .unwrap()
                .status(),
            StatusCode::BAD_GATEWAY,
        );
    }
}
