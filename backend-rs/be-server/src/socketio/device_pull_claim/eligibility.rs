// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared checks for dispatch and pull. Infrastructure errors remain retryable.

use super::{
    AppState, CandidateSource, DeviceKindRow, authority, load_issue_binding,
    matches_issue_device_affinity, model, robot_authority, routing, runner_failover,
    runner_recovery,
};

pub(crate) async fn claim_blocker(
    app: &AppState,
    owner_user_id: i64,
    execution_target_id: &str,
    runner: &DeviceKindRow,
    execution: &model::Execution,
    project_reads: &authority::ProjectReads,
    source: CandidateSource,
) -> anyhow::Result<Option<&'static str>> {
    let selection = execution.selection();
    if selection["assignment_request"].is_object() {
        return Ok(Some("assignment_pending"));
    }
    if !matches!(execution.execution_environment.as_str(), "local" | "cloud") {
        return Ok(Some("environment"));
    }
    if !robot_authority::authorized_for_claim_on(
        app,
        &mut &app.mysql,
        execution,
        None,
        Some(project_reads),
        robot_authority::ClaimingDevice {
            owner_id: owner_user_id,
            record: runner,
        },
    )
    .await?
    {
        return Ok(Some("authorization"));
    }
    if selection["runner_routing"].is_object() {
        return routing_blocker(app, execution, owner_user_id, runner, source, &selection).await;
    }
    let matches =
        matches_issue_device_affinity(app, owner_user_id, execution_target_id, runner, execution)
            .await?;
    Ok((!matches).then_some("issue_affinity"))
}

/// `runner_routing.eligible_runner` (`runner_routing.py:492-528`): the bound
/// Runner wins, then every route's candidate set and cloud model must accept
/// this device.
async fn routing_blocker(
    app: &AppState,
    execution: &model::Execution,
    owner_user_id: i64,
    runner: &DeviceKindRow,
    source: CandidateSource,
    selection: &serde_json::Value,
) -> anyhow::Result<Option<&'static str>> {
    if !runner_recovery::session_matches_on(&mut &app.mysql, execution, runner.id).await? {
        return Ok(Some("session"));
    }
    // The projector checked affinity. The reservation checks it again
    // under the Issue lock before changing the binding.
    if matches!(source, CandidateSource::Queue) {
        let bound = match load_issue_binding(app, &execution.loop_item_id).await {
            Ok(bound) => bound,
            Err(error) if robot_authority::infrastructure(&error) => return Err(error),
            Err(_) => return Ok(Some("binding_unavailable")),
        };
        if let Some(bound) = bound
            && bound != runner.id.to_string()
            && !runner_recovery::original_session(execution)
            && !runner_recovery::permits_on(&mut &app.mysql, execution, &bound).await?
            && !runner_failover::permits_on(app, &mut &app.mysql, execution, &bound).await?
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
            &mut &app.mysql,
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
            &mut &app.mysql,
            &execution.cloud_project_id,
            agent_id,
            route,
        )
        .await?
        else {
            return Ok(Some("offer_revoked"));
        };
        match routing::runner_model_selection(
            app,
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
