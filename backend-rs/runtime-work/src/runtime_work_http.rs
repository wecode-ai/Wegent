// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Device-addressed worktree operations and Runtime question replies.
use brz_http_server::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::{RuntimeAccount, SessionUser};
use crate::device_identity::{RuntimeRouteIdentity, resolve_runtime_route_identity};
use crate::http_compat::FastApiError;
use crate::runtime_work_transcript::update_workspace_mapping;
use crate::{CallFailure, NormalizedAddress, RuntimeRequestServices, RuntimeWorkState};

pub(super) fn services(state: &RuntimeWorkState) -> RuntimeRequestServices<'_> {
    RuntimeRequestServices {
        auth: &state.auth,
        mysql: &state.devices.mysql,
        transport: state.devices.as_ref().into(),
        proxy: state.proxy.as_ref(),
    }
}

pub(super) struct MessageTarget<'a> {
    owner: i64,
    device: &'a str,
    route: RuntimeRouteIdentity,
}

impl MessageTarget<'_> {
    pub(super) fn route_for(&self, user: i64, device: &str) -> Option<&RuntimeRouteIdentity> {
        (self.owner == user && self.device == device).then_some(&self.route)
    }
}

pub(super) async fn message_target<'a>(
    state: &RuntimeWorkState,
    owner: i64,
    device: &'a str,
) -> Result<MessageTarget<'a>, FastApiError> {
    let route = resolve_runtime_route_identity(&state.devices.mysql, owner, device)
        .await
        .map_err(|error| {
            tracing::error!(%error, owner, "message target lookup failed");
            FastApiError::unhandled()
        })?
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::NOT_FOUND, "Device not found or access denied")
        })?;
    Ok(MessageTarget {
        owner,
        device,
        route,
    })
}

pub(super) async fn dispatch_message(
    state: &RuntimeWorkState,
    target: MessageTarget<'_>,
    method: &str,
    payload: Value,
    compiled: bool,
    via_control_task: bool,
) -> Result<Value, FastApiError> {
    let app = services(state);
    let owner = target.owner;
    // Share the owned device lookup, but check the live socket and consent at dispatch.
    let route = crate::runtime_rpc::online_route(&app, owner, target.route)
        .await
        .map_err(|error| message_error(method, *error))?;
    let reply = crate::runtime_rpc::call_routed(
        &app,
        owner,
        route,
        method,
        payload,
        600,
        crate::runtime_rpc_policy::TaskScope::Personal,
        None,
        None,
        compiled,
        via_control_task,
    )
    .await
    .map_err(|error| message_error(method, error))?;
    if reply["accepted"] == false || reply["success"] == false {
        tracing::warn!(
            method,
            code = reply["code"].as_str().unwrap_or("unknown"),
            "runtime message rejected"
        );
    }
    Ok(reply)
}

fn message_error(method: &str, error: CallFailure) -> FastApiError {
    match error {
        CallFailure::Internal => FastApiError::unhandled(),
        CallFailure::Rpc(e) => {
            tracing::warn!(method, code = %e.code, "runtime message RPC failed");
            FastApiError::detail(StatusCode::BAD_GATEWAY, e.message)
        }
    }
}

fn invalid(name: &str) -> FastApiError {
    FastApiError::request_validation([
        json!({"type":"value_error","loc":["body",name],"msg":"Invalid field"}),
    ])
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    #[serde(alias = "device_id")]
    device_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preflight {
    #[serde(flatten)]
    device: Device,
    #[serde(alias = "source_path")]
    source_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    r#ref: Option<String>,
    #[serde(alias = "include_branches", skip_serializing_if = "Option::is_none")]
    include_branches: Option<bool>,
}

#[brz_http_server::post("/api/runtime-work/worktrees/capabilities")]
async fn capabilities(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let request: Device = serde_json::from_value(body).map_err(|_| invalid("deviceId"))?;
    worktree(
        state,
        user.id,
        &request.device_id,
        "runtime.worktrees.capabilities",
        json!(request),
    )
    .await
}

#[brz_http_server::post("/api/runtime-work/worktrees/preflight")]
async fn preflight(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let request: Preflight = serde_json::from_value(body).map_err(|_| invalid("sourcePath"))?;
    if request.source_path.is_empty() {
        return Err(invalid("sourcePath"));
    }
    worktree(
        state,
        user.id,
        &request.device.device_id,
        "runtime.worktrees.preflight",
        json!(request),
    )
    .await
}

async fn worktree(
    state: &RuntimeWorkState,
    user: i32,
    device: &str,
    method: &str,
    payload: Value,
) -> Result<Value, FastApiError> {
    if device.is_empty() {
        return Err(invalid("deviceId"));
    }
    crate::call_owned_runtime(&services(state),i64::from(user),device,method,payload,30,false,None).await.map_err(|error|match error{
        CallFailure::Internal=>FastApiError::unhandled(),
        CallFailure::Rpc(e)=>{
            let status=if e.code=="device_not_found"{StatusCode::NOT_FOUND}else{StatusCode::SERVICE_UNAVAILABLE};
            FastApiError::json_body(status,json!({"detail":{"message":e.message,"code":e.code,"retryable":e.retryable,"details":e.details}}))
        }
    })
}

async fn apply_user_message_identity(
    payload: &mut serde_json::Map<String, Value>,
    body: &Value,
) -> Result<(), FastApiError> {
    if let Some(expected) = body.get("expectedStandInRun") {
        if !expected.as_i64().is_some_and(|at| at > 0)
            || !body["requestUserInputResponse"].is_null()
            || !body["clientUserMessageId"]
                .as_str()
                .is_some_and(|id| !id.trim().is_empty())
        {
            return Err(invalid("expectedStandInRun"));
        }
        payload.insert("expectedStandInRun".into(), expected.clone());
    }
    let Some(id) = body["clientUserMessageId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(());
    };
    let created = chrono::Utc::now().timestamp_millis();
    payload.insert("clientUserMessageId".into(), json!(id));
    payload.insert("createdAt".into(), json!(created));
    Ok(())
}

fn apply_send_options(
    payload: &mut serde_json::Map<String, Value>,
    body: &Value,
) -> Result<(), FastApiError> {
    let goal = &body["initialGoal"];
    if !goal.is_null() {
        if !body["requestUserInputResponse"].is_null()
            || !goal["objective"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
            || (!goal["tokenBudget"].is_null()
                && !goal["tokenBudget"].as_i64().is_some_and(|n| n > 0))
            || (!goal["status"].is_null()
                && crate::runtime_work_goal::GoalStatus::deserialize(&goal["status"]).is_err())
        {
            return Err(invalid("initialGoal"));
        }
        payload.insert("initialGoal".into(), goal.clone());
    }
    if body["queueIfBusy"] == true {
        payload.insert("queueIfBusy".into(), json!(true));
    }
    Ok(())
}

#[brz_http_server::post("/api/runtime-work/send")]
async fn send(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] account: RuntimeAccount,
    #[header("x-wework-control-task")] control: Option<&str>,
    body: Value,
) -> Result<Value, FastApiError> {
    let via_control_task = control.is_some()
        && crate::require_personal_control(
            &state.auth,
            account.id,
            account.via_device_key,
            control,
        )?;
    if account.via_device_key && !via_control_task && body["imQuestionAnswer"].is_null() {
        return Err(FastApiError::json_body(
            StatusCode::FORBIDDEN,
            json!({"detail":"Device keys require an IM question answer"}),
        ));
    }
    dispatch_send(state, account.id, body, SendMode::Send { via_control_task }).await
}

enum SendMode {
    Send { via_control_task: bool },
    Interrupt,
}

#[brz_http_server::post("/api/runtime-work/interrupt-and-send")]
async fn interrupt_and_send(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    dispatch_send(state, user.id, body, SendMode::Interrupt).await
}

async fn dispatch_send(
    state: &RuntimeWorkState,
    user_id: i32,
    body: Value,
    mode: SendMode,
) -> Result<Value, FastApiError> {
    let interrupt = matches!(mode, SendMode::Interrupt);
    let addr = &body["address"];
    let device = addr["deviceId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| invalid("address"))?;
    let task = addr["taskId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| invalid("address"))?;
    let message = body["message"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("message"))?;
    let answer = &body["requestUserInputResponse"];
    if !answer.is_null() && (interrupt || !answer.is_object()) {
        return Err(invalid("requestUserInputResponse"));
    }
    if !body["modelSelection"].is_null() && !body["modelSelection"].is_object() {
        return Err(invalid("modelSelection"));
    }
    let continuation = answer.is_null();
    let asynchronous = answer["delivery"] == "async";
    let attachment_ids = match body.get("attachmentIds") {
        None => Vec::new(),
        Some(ids) => {
            serde_json::from_value::<Vec<i64>>(ids.clone()).map_err(|_| invalid("attachmentIds"))?
        }
    };
    let owner = i64::from(user_id);
    let address = NormalizedAddress::new(
        device.to_owned(),
        addr["workspacePath"].as_str(),
        task,
        addr.get("runtimeHandle"),
    );
    let target = message_target(state, owner, device).await?;
    if !interrupt && !body["imQuestionAnswer"].is_null() {
        return state
            .compiler
            .as_ref()
            .ok_or_else(FastApiError::internal)?
            .interpreted_answer(owner, &body)
            .await;
    }
    let mut payload = address.payload();
    payload.insert("message".into(), json!(message));
    if !interrupt {
        apply_send_options(&mut payload, &body)?;
    }
    update_workspace_mapping(state, owner, &address).await?;
    if !interrupt && !body["resourceEventKeys"].is_null() {
        payload.insert(
            "resourceEventKeys".into(),
            body["resourceEventKeys"].clone(),
        );
    }
    apply_user_message_identity(&mut payload, &body).await?;
    if !interrupt && !body["guidanceCorrection"].is_null() {
        payload.insert(
            "guidanceCorrection".into(),
            body["guidanceCorrection"].clone(),
        );
    }
    if !attachment_ids.is_empty() {
        let attachments = state
            .compiler
            .as_ref()
            .ok_or_else(FastApiError::unhandled)?
            .attachments(owner, &attachment_ids)
            .await?;
        if !attachments.is_empty() {
            payload.insert("attachments".into(), json!(attachments));
        }
    }
    for key in [
        "source",
        "requestUserInputResponse",
        "additionalContext",
        "conversationContext",
    ] {
        if !body[key].is_null() {
            payload.insert(key.into(), body[key].clone());
        }
    }
    if continuation || asynchronous {
        let history = crate::runtime_work_transcript::read_owned_transcript(
            state,
            user_id,
            device,
            task,
            crate::TranscriptPurpose::Continuation,
            Some(&target),
        )
        .await?;
        let handle = continuation_handle(&history, address.runtime_handle.as_ref(), continuation)?;
        let mut context = ContinuationContext {
            history: &history,
            authorized_board_task: false,
        };
        if handle["origin"]["projectStore"] != "local" && !handle["cloudProjectId"].is_null() {
            use wegent_python_compat::json_compat::python_str;
            let origin = &handle["origin"];
            let issue = origin
                .get("loopItemId")
                .or_else(|| origin.get("loop_item_id"))
                .filter(|v| !v.is_null())
                .map(python_str);
            crate::require_project_execution(
                &state.devices.mysql,
                owner,
                &python_str(&handle["cloudProjectId"]),
                issue.as_deref(),
            )
            .await?;
            context.authorized_board_task = is_cloud_board_task(origin);
        }
        payload.insert("workspacePath".into(), json!(history.workspace_path));
        payload.insert("runtimeHandle".into(), handle);
        if continuation {
            let mut execution = state
                .compiler
                .as_ref()
                .ok_or_else(FastApiError::unhandled)?
                .compile(
                    owner,
                    task,
                    device,
                    message,
                    context,
                    address.runtime_handle.as_ref(),
                    &body["modelSelection"],
                    &attachment_ids,
                )
                .await?;
            if body["additionalContext"].is_object() {
                execution["additional_context"] = body["additionalContext"].clone();
            }
            payload.insert("executionRequest".into(), execution);
        }
    }
    if !body["modelSelection"].is_null() {
        payload.insert("modelSelection".into(), body["modelSelection"].clone());
    }
    let (method, via_control_task) = match mode {
        SendMode::Interrupt => ("runtime.tasks.interrupt_and_send", false),
        SendMode::Send { via_control_task } => ("runtime.tasks.send", via_control_task),
    };
    let reply = dispatch_message(
        state,
        target,
        method,
        Value::Object(payload),
        continuation,
        via_control_task,
    )
    .await?;
    let failed = reply["success"] == false;
    Ok(
        json!({"accepted":!failed && reply["accepted"].as_bool().unwrap_or(true),"taskId":reply["taskId"].as_str().unwrap_or(task),"status":reply["status"],"queuePosition":reply["queuePosition"],"turnId":reply.get("turnId").unwrap_or(&reply["turn_id"]),"guidanceId":reply.get("guidanceId").unwrap_or(&reply["guidance_id"]),"sequenceQueued":reply["sequenceQueued"],"sequenceRevision":reply["sequenceRevision"],"code":reply["code"],"error":if failed && reply["error"].is_null(){json!("Runtime send failed")}else{reply["error"].clone()}}),
    )
}

/// Only the send endpoint can bind an owned transcript to a live execution grant.
pub struct ContinuationContext<'a> {
    history: &'a crate::OwnedTranscript,
    authorized_board_task: bool,
}

impl ContinuationContext<'_> {
    pub fn history(&self) -> &crate::OwnedTranscript {
        self.history
    }

    pub fn authorized_board_task(&self) -> bool {
        self.authorized_board_task
    }
}

fn is_cloud_board_task(origin: &Value) -> bool {
    let field = |camel: &str, snake: &str| origin.get(camel).or_else(|| origin.get(snake));
    origin["type"] == "board_task"
        && [
            ("cloudProjectId", "cloud_project_id"),
            ("loopItemId", "loop_item_id"),
        ]
        .iter()
        .all(|(camel, snake)| {
            !(origin.get(camel).is_some() && origin.get(snake).is_some())
                && field(camel, snake)
                    .and_then(Value::as_str)
                    .is_some_and(|v| !v.trim().is_empty())
        })
        && ["projectStore", "project_store"].iter().all(|key| {
            origin
                .get(key)
                .is_none_or(|v| matches!(v.as_str(), Some("backend" | "cloud")))
        })
}

fn continuation_handle(
    history: &crate::OwnedTranscript,
    binding: Option<&Value>,
    compile: bool,
) -> Result<Value, FastApiError> {
    if history.workspace_path.trim().is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_GATEWAY,
            "Runtime returned a different continuation identity",
        ));
    }
    let origin = history.origin.as_ref().unwrap_or(&Value::Null);
    let project = origin
        .get("cloudProjectId")
        .filter(|v| !v.is_null())
        .unwrap_or(&origin["cloud_project_id"]);
    if compile && history.origin.is_some() && !project.is_null() && binding.is_some() {
        return Err(FastApiError::forbidden(
            "Insufficient permission to execute in this project",
        ));
    }
    let mut handle = binding.cloned().unwrap_or_else(|| json!({}));
    handle["runtime"] = json!(history.runtime);
    handle["origin"] = json!(history.origin);
    handle["cloudProjectId"] = project.clone();
    if history.personal_runtime_control && project.is_null() {
        handle["personalRuntimeControl"] = json!(true);
    }
    Ok(handle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_follow_up_routes_are_registered_once() {
        const POST: u16 = 1 << 5;
        let routes = crate::registered_routes();
        for path in [
            "/api/runtime-work/interrupt-and-send",
            "/api/runtime-work/guidance",
        ] {
            assert_eq!(
                routes
                    .iter()
                    .filter(|(p, methods)| *p == path && methods & POST != 0)
                    .count(),
                1,
                "POST {path}"
            );
        }
    }

    #[test]
    fn async_answers_reuse_owned_identity_without_crossing_project_boundaries() {
        let mut h = crate::OwnedTranscript {
            task_id: "t".into(),
            workspace_path: "/w".into(),
            runtime: "codex".into(),
            origin: None,
            personal_runtime_control: true,
            turns: vec![],
        };
        let binding = json!({"wegentTeam":{"id":7}});
        let handle = continuation_handle(&h, Some(&binding), false).unwrap();
        assert_eq!(handle["wegentTeam"]["id"], 7);
        assert_eq!(handle["personalRuntimeControl"], true);
        assert!(continuation_handle(&h, None, true).is_ok());
        assert_eq!(
            continuation_handle(&h, Some(&binding), true).unwrap()["wegentTeam"]["id"],
            7
        );
        h.origin = Some(json!({"cloud_project_id":"other"}));
        assert_eq!(
            continuation_handle(&h, None, false).unwrap()["cloudProjectId"],
            "other"
        );
        assert!(continuation_handle(&h, Some(&binding), true).is_err());
        let board = json!({"type":"board_task","cloudProjectId":"7","loopItemId":"issue","dispatch_role":"executor"});
        h.origin = Some(board.clone());
        assert!(is_cloud_board_task(&board));
        let handle = continuation_handle(&h, None, true).unwrap();
        assert_eq!(handle["origin"], board);
        assert!(handle.get("personalRuntimeControl").is_none());
        assert!(continuation_handle(&h, Some(&binding), true).is_err());
        for (key, value) in [
            ("projectStore", json!("local")),
            ("project_store", json!("local")),
            ("cloudProjectId", Value::Null),
            ("loopItemId", json!("")),
            ("loop_item_id", json!("other")),
            ("type", json!("stand_in_task")),
        ] {
            let mut changed = board.clone();
            changed[key] = value;
            assert!(!is_cloud_board_task(&changed));
        }
    }
    #[test]
    fn continuation_preserves_goal_and_rejects_invalid_or_mixed_input() {
        let mut payload = serde_json::Map::new();
        let body = json!({"initialGoal":{"objective":"finish","status":"active","tokenBudget":null},"queueIfBusy":true});
        apply_send_options(&mut payload, &body).unwrap();
        assert_eq!(Value::Object(payload), body);
        for invalid in [
            json!({"initialGoal":{"objective":" "}}),
            json!({"initialGoal":{"objective":"finish","tokenBudget":0}}),
            json!({"initialGoal":{"objective":"finish","status":"unknown"}}),
            json!({"initialGoal":{"objective":"finish"},"requestUserInputResponse":{}}),
        ] {
            assert!(apply_send_options(&mut serde_json::Map::new(), &invalid).is_err());
        }
    }

    #[tokio::test]
    async fn message_clock_requires_nonempty_client_identity() {
        let mut payload = serde_json::Map::new();
        for body in [json!({}), json!({"clientUserMessageId":" "})] {
            apply_user_message_identity(&mut payload, &body)
                .await
                .unwrap();
            assert!(payload.is_empty());
        }
        apply_user_message_identity(&mut payload, &json!({"clientUserMessageId":" abc "}))
            .await
            .unwrap();
        assert_eq!(payload["clientUserMessageId"], "abc");
        assert!(payload["createdAt"].is_i64());
    }

    #[tokio::test]
    async fn owner_handoff_preserves_the_reviewed_run_for_executor_validation() {
        let mut payload = serde_json::Map::new();
        let mut body =
            json!({"clientUserMessageId":"choice","expectedStandInRun":1797966000123_i64});
        apply_user_message_identity(&mut payload, &body)
            .await
            .unwrap();
        assert_eq!(payload["expectedStandInRun"], body["expectedStandInRun"]);
        body["requestUserInputResponse"] = json!({"answers":{}});
        assert!(
            apply_user_message_identity(&mut payload, &body)
                .await
                .is_err()
        );
        for invalid in [json!(0), json!("123"), Value::Null] {
            assert!(
                apply_user_message_identity(
                    &mut payload,
                    &json!({
                        "clientUserMessageId":"choice","expectedStandInRun":invalid
                    })
                )
                .await
                .is_err()
            );
        }
    }

    #[test]
    fn worktree_request_preserves_false_and_excludes_unknown_and_null_fields() {
        let body = json!({"device_id":"d","source_path":"/src","ref":null,"include_branches":false,"unexpected":"field"});
        let parsed: Preflight = serde_json::from_value(body.clone()).unwrap();
        assert_eq!(
            json!(parsed),
            json!({"deviceId":"d","sourcePath":"/src","includeBranches":false})
        );
        assert_eq!(
            json!(serde_json::from_value::<Device>(body).unwrap()),
            json!({"deviceId":"d"})
        );
    }
}
