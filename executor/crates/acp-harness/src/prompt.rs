// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

use serde_json::{json, Value};
use tokio::{
    sync::mpsc,
    time::{sleep_until, timeout_at, Instant},
};

use super::{
    config_options, frame_is_request, response, AcpError, AcpSession, Control, Event,
    PermissionOption, PromptOutcome, PromptStage,
};

const CANCEL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_PENDING_REQUESTS: usize = 32;

struct PendingRequest {
    native_id: Value,
    options: Option<BTreeSet<String>>,
}

type Pending = BTreeMap<u64, PendingRequest>;

pub(crate) async fn run(
    session: &mut AcpSession,
    content: Vec<Value>,
    controls: mpsc::Receiver<Control>,
    mut emit: impl FnMut(Event),
) -> Result<PromptOutcome, AcpError> {
    let request = json!({"sessionId":session.session_id,"prompt":content});
    let prompt_id = session.transport.request("session/prompt", request).await?;
    if session.reports_prompt_progress() {
        emit(Event::PromptStage(PromptStage::Sent));
    }
    let mut pending = Pending::new();
    let outcome = receive(session, prompt_id, controls, &mut pending, &mut emit).await;
    for request_id in pending.into_keys() {
        emit(Event::InputSettled { request_id });
    }
    outcome
}

async fn receive(
    session: &mut AcpSession,
    prompt_id: u64,
    mut controls: mpsc::Receiver<Control>,
    pending: &mut Pending,
    emit: &mut impl FnMut(Event),
) -> Result<PromptOutcome, AcpError> {
    let mut cancel_deadline = None;
    let mut observe_first_frame = session.reports_prompt_progress();
    let mut observe_first_text = session.reports_prompt_progress();
    loop {
        tokio::select! {
            frame = session.transport.read() => {
                let frame = frame?;
                if observe_first_frame {
                    observe_first_frame = false;
                    emit(Event::PromptStage(PromptStage::FirstFrame));
                }
                if observe_first_text && is_assistant_text(&frame, &session.session_id) {
                    observe_first_text = false;
                    emit(Event::PromptStage(PromptStage::FirstAssistantText));
                }
                if let Some(outcome) = handle_frame(session, prompt_id, frame, cancel_deadline.is_some(), pending, emit).await? {
                    return Ok(outcome);
                }
            }
            control = controls.recv(), if cancel_deadline.is_none() => {
                match control {
                    Some(Control::Approve { request_id, option_id }) => {
                        if pending.get(&request_id).is_some_and(|entry| {
                            entry.options.as_ref().is_some_and(|options| options.contains(&option_id))
                        }) {
                            settle_request(session, pending, request_id,
                                Some(json!({"outcome":{"outcome":"selected","optionId":option_id}})), emit).await?;
                        }
                    }
                    Some(Control::Elicitation { request_id, result }) => {
                        if pending.get(&request_id).is_some_and(|entry| entry.options.is_none()) {
                            settle_request(session, pending, request_id, Some(result), emit).await?;
                        }
                    }
                    Some(Control::Dismiss { request_id }) => {
                        settle_request(session, pending, request_id, None, emit).await?;
                    }
                    Some(Control::Cancel) | None => {
                        let deadline = Instant::now() + CANCEL_TIMEOUT;
                        cancel_deadline = Some(deadline);
                        timeout_at(deadline, cancel_prompt(session, pending, emit))
                            .await
                            .map_err(|_| AcpError::Timeout("cancelling the agent prompt"))??;
                    }
                }
            }
            _ = wait_for_cancel(cancel_deadline), if cancel_deadline.is_some() => {
                session.close();
                return Err(AcpError::Timeout("cancelling the agent prompt"));
            }
        }
    }
}

fn is_assistant_text(frame: &Value, session_id: &str) -> bool {
    frame["method"] == "session/update"
        && !frame_is_request(frame)
        && frame["params"]["sessionId"] == session_id
        && frame["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
        && frame["params"]["update"]["content"]["text"]
            .as_str()
            .is_some_and(|text| !text.is_empty())
}

async fn wait_for_cancel(deadline: Option<Instant>) {
    if let Some(deadline) = deadline {
        sleep_until(deadline).await;
    }
}

async fn handle_frame(
    session: &mut AcpSession,
    prompt_id: u64,
    mut frame: Value,
    cancelling: bool,
    pending: &mut Pending,
    emit: &mut impl FnMut(Event),
) -> Result<Option<PromptOutcome>, AcpError> {
    let belongs_to_session = frame["params"]["sessionId"] == session.session_id;
    match frame["method"].as_str() {
        Some("session/update") if belongs_to_session && !frame_is_request(&frame) => {
            let update = frame["params"]["update"].take();
            if update["sessionUpdate"] == "config_option_update" {
                if let Some(options) = config_options(&update) {
                    session.refresh_config_options(options.clone());
                }
            } else if update["sessionUpdate"] == "available_commands_update"
                && update["availableCommands"].is_array()
            {
                session.metadata["availableCommands"] = update["availableCommands"].clone();
            } else if update["sessionUpdate"] == "current_mode_update" {
                if let Some(mode_id) = update["currentModeId"].as_str() {
                    session.set_current_mode(mode_id);
                }
            }
            emit(Event::Update(update));
        }
        Some(method @ ("elicitation/create" | "session/request_permission"))
            if frame_is_request(&frame) =>
        {
            let form = method == "elicitation/create";
            let native_id = frame["id"].take();
            let params = frame["params"].take();
            if !belongs_to_session {
                session.transport.reject(native_id, -32602).await?;
            } else if pending.values().any(|entry| entry.native_id == native_id) {
                return Err(AcpError::InvalidResponse("duplicate request ID"));
            } else {
                let request_id = session.next_input_id;
                let Some((event, options)) = input_request(session, request_id, form, params)
                else {
                    session.transport.reject(native_id, -32602).await?;
                    return Ok(None);
                };
                let entry = PendingRequest { native_id, options };
                if cancelling
                    || pending.len() >= MAX_PENDING_REQUESTS
                    || entry.options.as_ref().is_some_and(BTreeSet::is_empty)
                {
                    let reply = entry.cancelled();
                    session.transport.reply(entry.native_id, reply).await?;
                } else {
                    session.next_input_id += 1;
                    pending.insert(request_id, entry);
                    emit(event);
                }
            }
        }
        Some(_) if frame_is_request(&frame) => {
            session.transport.reject(frame["id"].take(), -32601).await?
        }
        None if frame["id"].as_u64() == Some(prompt_id) => {
            let result = response("session/prompt", frame)?;
            return Ok(Some(serde_json::from_value(result)?));
        }
        _ => {}
    }
    Ok(None)
}

impl PendingRequest {
    fn cancelled(&self) -> Value {
        if self.options.is_some() {
            json!({"outcome":{"outcome":"cancelled"}})
        } else {
            json!({"action":"cancel"})
        }
    }
}

fn input_request(
    session: &AcpSession,
    request_id: u64,
    form: bool,
    mut params: Value,
) -> Option<(Event, Option<BTreeSet<String>>)> {
    if form {
        if params.get("mode").is_some_and(|m| m != "form")
            || !params["requestedSchema"]["properties"].is_object()
        {
            return None;
        }
        return Some((Event::Elicitation { request_id, params }, None));
    }
    let approval_metadata = session.profile.approval_metadata(&params);
    let mut options: Vec<PermissionOption> =
        serde_json::from_value(params["options"].take()).ok()?;
    if !params["toolCall"].is_object() {
        return None;
    }
    let mut option_ids = BTreeSet::new();
    if options
        .iter()
        .any(|option| option.option_id.is_empty() || !option_ids.insert(&option.option_id))
    {
        return None;
    }
    // A Wework decision for a single call cannot grant permission to future calls.
    options.retain(|option| matches!(option.kind.as_str(), "allow_once" | "reject_once"));
    let ids = options
        .iter()
        .map(|option| option.option_id.clone())
        .collect();
    Some((
        Event::Permission {
            request_id,
            tool_call: params["toolCall"].take(),
            options,
            approval_metadata,
        },
        Some(ids),
    ))
}

async fn settle_request(
    session: &mut AcpSession,
    pending: &mut Pending,
    request_id: u64,
    decision: Option<Value>,
    emit: &mut impl FnMut(Event),
) -> Result<(), AcpError> {
    if let Some(entry) = pending.remove(&request_id) {
        let reply = decision.unwrap_or_else(|| entry.cancelled());
        let result = session.transport.reply(entry.native_id, reply).await;
        emit(Event::InputSettled { request_id });
        result?;
    }
    Ok(())
}

async fn cancel_prompt(
    session: &mut AcpSession,
    pending: &mut Pending,
    emit: &mut impl FnMut(Event),
) -> Result<(), AcpError> {
    session
        .transport
        .send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session.session_id}}))
        .await?;
    while let Some(request_id) = pending.first_key_value().map(|(&id, _)| id) {
        settle_request(session, pending, request_id, None, emit).await?;
    }
    Ok(())
}
