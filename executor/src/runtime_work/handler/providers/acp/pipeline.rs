// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::super::*;
use personal_pipeline::{current_pipeline_stage, is_pipeline_turn, pipeline_stage_bot, STATE};

const ACP: &str = "acp";

pub(in crate::runtime_work::handler) fn acp_stage<'a>(
    link: &'a RuntimeTaskLink,
    request: &ExecutionRequest,
) -> Result<Option<&'a Value>, AppIpcError> {
    if !is_pipeline_turn(request) {
        return Ok(None);
    }
    if !current_pipeline_stage(link, request) {
        return Err(AppIpcError::new(
            "stale_stage",
            "Personal Team stage has changed",
        ));
    }
    link.runtime_handle[STATE]
        .get(ACP)
        .filter(|binding| binding.is_object())
        .map(Some)
        .ok_or_else(|| {
            AppIpcError::new(
                "invalid_team_stage",
                "The ACP stage has no execution tool binding",
            )
        })
}

pub(in crate::runtime_work::handler) fn update_acp_stage_session(
    link: &mut RuntimeTaskLink,
    request: &ExecutionRequest,
    session: Value,
) -> bool {
    match acp_stage(link, request) {
        Ok(Some(_)) => link.runtime_handle[STATE][ACP]["session"] = session,
        Ok(None) => link.runtime_handle["executorSession"] = session,
        Err(_) => return false,
    }
    true
}

pub(super) fn apply_stage_binding(
    request: &mut ExecutionRequest,
    state: &Value,
) -> Result<(), AppIpcError> {
    let binding = &state[ACP];
    if !binding.is_object() {
        return Err(AppIpcError::new(
            "invalid_team_stage",
            "Personal Team stage is unavailable",
        ));
    }
    request.model_config["model_provider"] = binding["instance"].clone();
    request.model_config["model_id"] = binding["model"].clone();
    request.inherited_sessions.clear();
    Ok(())
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn bind_pipeline_stage(
        &self,
        request: &ExecutionRequest,
        state: &mut Value,
    ) -> Result<(), AppIpcError> {
        let Some(bot) =
            pipeline_stage_bot(state).filter(|bot| super::runtime_for_stage(bot) == Some("acp"))
        else {
            if let Some(state) = state.as_object_mut() {
                state.remove(ACP);
            }
            return Ok(());
        };
        let configured = (bot["model_provider"].as_str(), bot["model_id"].as_str());
        let first = (configured == (None, None)
            && state["stage"] == 0
            && state["root"] == request.subtask_id)
            .then(|| {
                request.model_config["model_provider"]
                    .as_str()
                    .zip(request.model_config["model_id"].as_str())
            })
            .flatten();
        let (instance, model) = configured.0.zip(configured.1).or(first).ok_or_else(|| {
            AppIpcError::new(
                "invalid_team_stage",
                "Select an ACP execution tool and model for this Team stage",
            )
        })?;
        let revision = self.configured_provider_revision(instance)?;
        if super::pinned_model(instance, model)?.is_none() {
            return Err(AppIpcError::new(
                "RUNNER_MODEL_UNAVAILABLE",
                "The ACP model for this Team stage is unavailable on this device",
            ));
        }
        state[ACP] = json!({"instance":instance,"revision":revision,"model":model});
        Ok(())
    }

    pub(in crate::runtime_work::handler) fn discard_pipeline_stage_session(
        &self,
        previous: &Value,
        task: &str,
    ) {
        if let Some((instance, revision)) = previous[ACP]["instance"]
            .as_str()
            .zip(previous[ACP]["revision"].as_str())
        {
            self.live_acp_sessions
                .discard_task(instance, revision, task);
        }
    }
}
