// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::time::Duration;

use serde_json::{json, Value};
use tokio::{
    sync::mpsc,
    time::{sleep_until, timeout_at, Instant},
};

use super::{
    config_options, frame_is_request, response,
    reverse::{cancel_native, dispatch, finish, handle_control, settle_request, Pending},
    AcpError, AcpSession, Control, Event, PromptOutcome, PromptStage,
};

const CANCEL_TIMEOUT: Duration = Duration::from_secs(5);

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
    let mut pending = Pending::default();
    let outcome = receive(session, prompt_id, controls, &mut pending, &mut emit).await;
    finish(&mut session.transport, &mut pending, &mut emit).await?;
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
                   Some(job) = pending.jobs.join_next(), if !pending.jobs.is_empty() => {
                       pending.complete(&mut session.transport,job).await?;
                   }
                   control = controls.recv(), if cancel_deadline.is_none() => {
                       match control {
                           Some(Control::Cancel) | None => {
                               let deadline = Instant::now() + CANCEL_TIMEOUT;
                               cancel_deadline = Some(deadline);
                               timeout_at(deadline, cancel_prompt(session, pending, emit))
                                   .await
                                   .map_err(|_| AcpError::Timeout("cancelling the agent prompt"))??;
                           }
        Some(answer)=>handle_control(&mut session.transport,pending,answer,emit).await?,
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
    match frame["method"].as_str() {
        Some("session/update") if !frame_is_request(&frame) => {
            if !session.route_update(&mut frame) {
                return Ok(None);
            }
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
        Some("auth/status_update") if !frame_is_request(&frame) => {
            session.update_auth_status(frame["params"].take());
        }
        Some("elicitation/complete") if !frame_is_request(&frame) => {
            if let Some(id) = frame["params"]["elicitationId"].as_str() {
                emit(Event::ElicitationComplete {
                    elicitation_id: id.into(),
                });
            }
        }
        Some("$/cancel_request") if !frame_is_request(&frame) => {
            cancel_native(&mut session.transport, pending, &frame, emit).await?;
        }
        Some(_) if frame_is_request(&frame) => {
            dispatch(
                Some(&session.session_id),
                &mut session.transport,
                prompt_id,
                frame,
                cancelling,
                pending,
                emit,
            )
            .await?;
        }
        None if frame["id"].as_u64() == Some(prompt_id) => {
            let result = response("session/prompt", frame)?;
            return Ok(Some(serde_json::from_value(result)?));
        }
        _ => {}
    }
    Ok(None)
}

async fn cancel_prompt(
    session: &mut AcpSession,
    pending: &mut Pending,
    emit: &mut impl FnMut(Event),
) -> Result<(), AcpError> {
    let revoked = pending.revoke_all();
    session
        .transport
        .send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session.session_id}}))
        .await?;
    if let Some(host) = session.transport.host.as_mut() {
        host.cancel();
    }
    for request_id in revoked {
        settle_request(&mut session.transport, pending, request_id, None, emit).await?;
    }
    Ok(())
}
