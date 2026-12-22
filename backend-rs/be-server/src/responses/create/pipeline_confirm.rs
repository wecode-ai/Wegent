// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `wegent_options.action = "pipeline:confirm"` for `POST /api/v1/responses`.
//!
//! The web UI advances a pipeline stage with the `/chat` `chat:send` Socket.IO
//! event (`socketio/chat_send.rs`). API-key callers have no such event, so the
//! same transition is exposed on the responses-create body: the
//! `previous_response_id` Task's `currentStage` moves forward and the next
//! stage's turn is dispatched. The stage arithmetic, the pipeline-team guard
//! and the `PENDING_CONFIRMATION` gate mirror the Socket.IO confirmation, and
//! the handoff prompt reuses the shared
//! [`crate::socketio::chat_send::pipeline_handoff`] reader.
use brz_http_server::StatusCode;
use brz_mysql::Json;
use serde_json::Value;

use crate::http_compat::FastApiError;
use crate::request_sql::{RequestSql, RouteKey};
use crate::sql_support::StatementArg;
use crate::state::AppState;
use wegent_task_store::projection::task_column;

use super::continuation::Continuation;

/// The only supported `wegent_options.action` value.
pub(crate) const PIPELINE_CONFIRM: &str = "pipeline:confirm";

/// The endpoint's `400` for an unsupported `wegent_options.action`.
fn unsupported_action(action: &str) -> FastApiError {
    FastApiError::detail(
        StatusCode::BAD_REQUEST,
        format!("Unsupported wegent_options.action: '{action}'"),
    )
}

/// Whether this create request asks to confirm a pipeline stage.
///
/// `None`/absent keeps the ordinary create flow byte-for-byte. Any value other
/// than `pipeline:confirm` is a `400`, and `pipeline:confirm` without a
/// `previous_response_id` is a `400` rather than a normal new-task message.
pub(crate) fn requested(
    action: Option<&str>,
    previous_response_id: Option<&str>,
) -> Result<bool, FastApiError> {
    let Some(action) = action else {
        return Ok(false);
    };
    if action != PIPELINE_CONFIRM {
        return Err(unsupported_action(action));
    }
    if previous_response_id.is_none() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "wegent_options.action 'pipeline:confirm' requires previous_response_id",
        ));
    }
    Ok(true)
}

/// One pipeline confirmation's validated stage transition.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct AdvancePlan {
    /// The stage this turn advances to.
    pub next_stage: usize,
    /// The next stage uses a different bot, so the turn starts a new session.
    pub new_session: bool,
    /// The previous stage's `contextPassing` mode.
    pub context_mode: String,
}

/// Validate a pipeline confirmation against the Task's stored status and its
/// Team roster, then compute the next stage.
pub(crate) fn plan(
    team: &Value,
    task_json: &Value,
    status: Option<&str>,
) -> Result<AdvancePlan, FastApiError> {
    if status != Some("PENDING_CONFIRMATION") {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Task is not awaiting confirmation",
        ));
    }
    if team
        .pointer("/spec/collaborationModel")
        .and_then(Value::as_str)
        != Some("pipeline")
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Stage confirmation is only available for pipeline teams",
        ));
    }
    let stage = task_json
        .pointer("/spec/currentStage")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let members = &team["spec"]["members"];
    let Some(member) = members.get(stage.saturating_add(1)) else {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Pipeline stage is unavailable",
        ));
    };
    let new_session = member["botRef"] != members[stage]["botRef"];
    let context_mode = members[stage]["contextPassing"]
        .as_str()
        .unwrap_or("none")
        .to_string();
    Ok(AdvancePlan {
        next_stage: stage.saturating_add(1),
        new_session,
        context_mode,
    })
}

/// Advance the continuation Task one stage and persist its new `currentStage`.
///
/// `message` is the caller's input text; when empty and the previous stage
/// passed context, it is replaced with the computed handoff prompt, matching
/// the Socket.IO confirmation's fallback. Returns whether the next stage starts
/// a new session.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn advance(
    state: &AppState,
    transaction: &mut brz_mysql::MysqlTransactionService,
    continuation: &mut Continuation,
    team: &Value,
    user_id: i64,
    message: &mut String,
    updated_at: &str,
) -> Result<bool, FastApiError> {
    // Re-read the Task with `FOR UPDATE` so two concurrent confirmations cannot
    // both observe `PENDING_CONFIRMATION` and advance the same stage. The
    // Socket.IO confirmation locks the row the same way
    // (`socketio/chat_send/handle.rs`); the locked row is the state used for
    // the status gate, the stage arithmetic and the write below.
    let task_id = continuation.task_id;
    let row = transaction
        .fetch_optional_row(
            RouteKey::Task(task_id as u64),
            &crate::task_store::task_for_update_first_statement(
                state.task_store.table_templates().tasks,
            ),
            vec![StatementArg::Int(task_id)],
        )
        .await
        .map_err(|error| {
            tracing::error!(%error, task_id, "pipeline confirmation task lock failed");
            FastApiError::internal()
        })?;
    let Some(task_json) = row
        .as_ref()
        .filter(|row| {
            task_column::<i64>(row, "user_id") == Some(user_id)
                && task_column::<i64>(row, "is_active") != Some(4)
        })
        .and_then(|row| task_column::<Json<Value>>(row, "json"))
        .map(|json| json.0)
    else {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Pipeline task not found",
        ));
    };
    let plan = plan(team, &task_json, task_json["status"]["status"].as_str())?;
    if message.trim().is_empty() && plan.context_mode != "none" {
        *message = crate::socketio::chat_send::pipeline_handoff(
            state,
            &mut *transaction,
            task_id,
            user_id,
            &plan.context_mode,
            continuation.is_subscription,
        )
        .await
        .map_err(|error| {
            tracing::error!(%error, task_id, "pipeline confirmation handoff read failed");
            FastApiError::internal()
        })?;
    }
    let mut task_json = task_json;
    task_json["spec"]["currentStage"] = serde_json::json!(plan.next_stage);
    state
        .task_store
        .update_task_json_on(
            &mut *transaction,
            task_id,
            user_id,
            &crate::json_compat::python_json_value(&task_json),
            updated_at,
        )
        .await
        .map_err(|error| {
            tracing::error!(%error, "pipeline confirmation stage update failed");
            FastApiError::internal()
        })?;
    // Keep the caller's continuation snapshot in step with the locked row so
    // the later stage-team/bot resolution reads the advanced stage.
    continuation.task_json = task_json;
    Ok(plan.new_session)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pipeline_team() -> Value {
        json!({
            "spec": {
                "collaborationModel": "pipeline",
                "members": [
                    {"botRef": {"namespace": "default", "name": "a"}, "contextPassing": "none"},
                    {"botRef": {"namespace": "default", "name": "b"}, "contextPassing": "full"},
                ],
            }
        })
    }

    fn confirming_task(stage: u64) -> Value {
        json!({"spec": {"currentStage": stage}, "status": {"status": "PENDING"}})
    }

    #[test]
    fn no_action_keeps_the_ordinary_flow() {
        assert!(!requested(None, None).unwrap());
        assert!(!requested(None, Some("resp_1")).unwrap());
    }

    #[test]
    fn unknown_action_is_a_400() {
        let error = requested(Some("pipeline:cancel"), Some("resp_1")).unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn confirm_without_previous_response_id_is_a_400() {
        let error = requested(Some(PIPELINE_CONFIRM), None).unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
        assert!(requested(Some(PIPELINE_CONFIRM), Some("resp_1")).unwrap());
    }

    #[test]
    fn plan_advances_to_the_next_stage() {
        let plan = plan(
            &pipeline_team(),
            &confirming_task(0),
            Some("PENDING_CONFIRMATION"),
        )
        .unwrap();
        assert_eq!(plan.next_stage, 1);
        assert!(plan.new_session, "stage 1 uses a different bot");
        assert_eq!(plan.context_mode, "none");
    }

    #[test]
    fn plan_rejects_a_task_that_is_not_awaiting_confirmation() {
        let error = plan(&pipeline_team(), &confirming_task(0), Some("COMPLETED")).unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
        let error = plan(&pipeline_team(), &confirming_task(0), None).unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn plan_rejects_non_pipeline_teams() {
        let team = json!({"spec": {"collaborationModel": "coordinate"}});
        let error = plan(&team, &confirming_task(0), Some("PENDING_CONFIRMATION")).unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn plan_rejects_a_missing_next_stage() {
        let error = plan(
            &pipeline_team(),
            &confirming_task(1),
            Some("PENDING_CONFIRMATION"),
        )
        .unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
    }
}
