// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared checks for dispatch and pull. Infrastructure errors remain retryable.

use super::{
    CandidateSource, DeviceKindRow, authority, load_issue_binding, matches_issue_device_affinity,
    model, robot_authority, routing, runner_failover, runner_recovery,
};
use crate::config::AuthConfig;
use crate::permissions::ResourceLookup;

pub(crate) enum Eligibility {
    Blocked(&'static str),
    Ready { coordinator: Option<i64> },
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn eligibility(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    owner_user_id: i64,
    execution_target_id: &str,
    runner: &DeviceKindRow,
    execution: &model::Execution,
    project_reads: &authority::ProjectReads,
    source: CandidateSource,
) -> anyhow::Result<Eligibility> {
    let intent = execution.intent();
    let selection = wegent_project_coordination::project_execution::runtime_selection(&intent);
    if selection["assignment_request"].is_object() {
        return Ok(Eligibility::Blocked("assignment_pending"));
    }
    if !matches!(execution.execution_environment.as_str(), "local" | "cloud") {
        return Ok(Eligibility::Blocked("environment"));
    }
    let Some(grant) = robot_authority::authorized_for_claim(
        lookup,
        &auth_config.jwt_key,
        execution,
        project_reads,
        robot_authority::ClaimingDevice {
            owner_id: owner_user_id,
            record: runner,
        },
    )
    .await?
    else {
        return Ok(Eligibility::Blocked("authorization"));
    };
    let blocker = if selection["runner_routing"].is_object() {
        routing_blocker(lookup, execution, owner_user_id, runner, source, &intent).await?
    } else {
        let matches = matches_issue_device_affinity(
            lookup.mysql,
            owner_user_id,
            execution_target_id,
            runner,
            execution,
        )
        .await?;
        (!matches).then_some("issue_affinity")
    };
    Ok(match blocker {
        Some(reason) => Eligibility::Blocked(reason),
        None => Eligibility::Ready {
            coordinator: grant.coordinator,
        },
    })
}

/// `runner_routing.eligible_runner` (`runner_routing.py:492-528`): the bound
/// Runner wins, then every route's candidate set and cloud model must accept
/// this device.
async fn routing_blocker(
    mut lookup: ResourceLookup<'_>,
    execution: &model::Execution,
    owner_user_id: i64,
    runner: &DeviceKindRow,
    source: CandidateSource,
    intent: &serde_json::Value,
) -> anyhow::Result<Option<&'static str>> {
    let selection = wegent_project_coordination::project_execution::runtime_selection(intent);
    if !runner_recovery::session_matches_on(&mut lookup.mysql, execution, runner.id).await? {
        return Ok(Some("session"));
    }
    // The projector checked affinity. The reservation checks it again
    // under the Issue lock before changing the binding.
    if matches!(source, CandidateSource::Queue) {
        let bound = match load_issue_binding(lookup.mysql, &execution.loop_item_id).await {
            Ok(bound) => bound,
            Err(error) if robot_authority::infrastructure(&error) => return Err(error),
            Err(_) => return Ok(Some("binding_unavailable")),
        };
        let Ok(binding) = runner_recovery::execution_binding(execution, intent, bound.as_deref())
        else {
            return Ok(Some("assignment_runner_changed"));
        };
        if let Some(bound) = binding
            && bound != runner.id.to_string()
            && !runner_recovery::original_session(execution)
            && !runner_recovery::permits_on(&mut lookup.mysql, execution, bound).await?
            && !runner_failover::permits_on(lookup.redis, &mut lookup.mysql, execution, bound)
                .await?
        {
            return Ok(Some("issue_binding"));
        }
    }
    if let Some(resolved) = selection["resolved_environment_id"].as_str()
        && resolved != runner.id.to_string()
    {
        return Ok(Some("resolved_environment"));
    }
    let automatic = execution.automatic();
    for (agent_id, route) in model::runner_routes(&execution.agent_id, selection) {
        match routing::runner_matches_snapshot_on(
            &mut lookup.mysql,
            &execution.cloud_project_id,
            agent_id,
            route,
            execution.assigner_user_id,
            automatic,
            (owner_user_id, runner),
        )
        .await
        {
            Ok(true) => {}
            Err(error) if robot_authority::infrastructure(&error) => return Err(error),
            Ok(false) | Err(_) => return Ok(Some("route_mismatch")),
        }
        let Some(offer) = crate::loop_item_executions::agent_offer::checked_on(
            &mut lookup.mysql,
            &execution.cloud_project_id,
            agent_id,
            route,
        )
        .await?
        else {
            return Ok(Some("offer_revoked"));
        };
        match routing::runner_model_selection(
            lookup,
            execution.assigner_user_id,
            &runner.json,
            &route["model"],
            offer.model.as_ref(),
        )
        .await
        {
            Ok(Some(_)) => {}
            Err(error) if robot_authority::infrastructure(&error) => return Err(error),
            Ok(None) | Err(_) => return Ok(Some("model_unavailable")),
        }
    }
    Ok(None)
}
