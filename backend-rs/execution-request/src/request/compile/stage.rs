// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

fn member<'a>(team: &'a Value, task: &Value) -> Result<&'a Value, FastApiError> {
    let stage = match &task["spec"]["currentStage"] {
        Value::Null => 0,
        n => n
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .ok_or_else(FastApiError::internal)?,
    };
    team["spec"]["members"]
        .get(stage)
        .ok_or_else(FastApiError::internal)
}

pub(super) async fn resolve<'a>(
    state: &RequestServices,
    input: &'a BuildExecutionRequestInput<'_>,
) -> Result<(KindRow, Option<&'a str>), FastApiError> {
    let stage = member(&input.team.json.0, input.task_json).inspect_err(|_| {
        tracing::warn!(
            task_id = input.task_id,
            subtask_id = input.assistant_subtask_id,
            request_id = input.request_id,
            step = "resolve_pipeline_stage",
            reason = "invalid_stage_index",
            "execution request stage lookup failed"
        );
    })?;
    let reference = &stage["botRef"];
    let name = reference["name"].as_str().ok_or_else(|| {
        tracing::warn!(
            task_id = input.task_id,
            subtask_id = input.assistant_subtask_id,
            request_id = input.request_id,
            step = "resolve_pipeline_stage",
            reason = "invalid_stage_bot_reference",
            "execution request stage lookup failed"
        );
        FastApiError::internal()
    })?;
    let namespace = reference["namespace"].as_str().unwrap_or("default");
    let mut cache = wegent_capabilities::task_skills::kinds::KindCacheStore::new(
        &state.mysql,
        state.kind_cache_redis.as_ref(),
        state.erp.as_ref(),
        &state.entity_resolvers,
    );
    cache.use_kind_cache = state.kind_cache_redis.is_some();
    let row = cache
        .get_by_name_and_namespace_row(input.team.user_id, "Bot", namespace, name)
        .await
        .map_err(|error| compilation_mysql_error(input, "resolve_pipeline_stage_bot", &error))?
        .map(crate::resolution::kinds_row)
        .ok_or_else(|| {
            tracing::warn!(
                task_id = input.task_id,
                subtask_id = input.assistant_subtask_id,
                request_id = input.request_id,
                step = "resolve_pipeline_stage_bot",
                "pipeline stage Bot is unavailable"
            );
            FastApiError::internal()
        })?;
    if let Some(&expected_bot_id) = input.bot_ids.first()
        && expected_bot_id != row.id
    {
        tracing::warn!(
            task_id = input.task_id,
            subtask_id = input.assistant_subtask_id,
            request_id = input.request_id,
            current_stage = input.task_json["spec"]["currentStage"]
                .as_u64()
                .unwrap_or(0),
            candidate_bot_id = expected_bot_id,
            stage_bot_id = row.id,
            step = "pipeline_stage_bot_check",
            "pipeline stage Bot identity changed"
        );
        return Err(FastApiError::internal());
    }
    Ok((row, stage["prompt"].as_str()))
}

#[test]
fn stages_reject_invalid_indices_and_default_to_first_member() {
    use serde_json::json;
    let team = json!({"spec":{"members":[{"prompt":"first"},{"prompt":"next"}]}});
    assert_eq!(member(&team, &json!({})).unwrap()["prompt"], "first");
    assert_eq!(
        member(&team, &json!({"spec":{"currentStage":1}})).unwrap()["prompt"],
        "next"
    );
    for n in [-1, 2] {
        assert!(member(&team, &json!({"spec":{"currentStage":n}})).is_err());
    }
}
