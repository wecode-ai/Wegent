// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Resolve dispatch identity and validate the enabled rule's execution policy.
use super::{
    ApiResult, FastApiError, Value, datetime_is_unset, internal_error, invalid, json, project_team,
    routing, text,
};
use crate::{
    ProjectState,
    auth::UserRow,
    board_snapshot::permissions::project_entity,
    cloud_projects::collaboration_groups::group_by_id,
    cloud_projects_members::list_members,
    loop_item_executions::{
        TransactionView,
        runner_eligibility::{self, ChatAgentRow},
    },
};
use brz_mysql::{Mysql, MysqlTransactionService};
use std::collections::{HashMap, HashSet};

async fn project_agent(mysql: &impl Mysql, project: i64, id: &str) -> ApiResult<ChatAgentRow> {
    let unavailable = || invalid("Agent is not enabled in this project");
    let agent = runner_eligibility::chat_agent_by_id(mysql, id)
        .await
        .map_err(internal_error)?
        .filter(|a| {
            a.cloud_project_id == project.to_string()
                && a.status == "active"
                && a.deleted_at.is_none_or(datetime_is_unset)
        })
        .ok_or_else(unavailable)?;
    let workspace = project_entity(mysql, project)
        .await
        .map_err(internal_error)?
        .and_then(|p| p.workspace_id);
    // The automation's permission check is project-scoped, without a creator visibility filter.
    let owner = i32::try_from(agent.created_by_user_id.unwrap_or_default())
        .map_err(|_| FastApiError::internal())?;
    runner_eligibility::require_project_agent(mysql, &project.to_string(), workspace, &agent, owner)
        .await
        .map_err(internal_error)?
        .map(|_| agent)
        .ok_or_else(|| invalid("Agent resource authorization is revoked or unavailable"))
}

async fn target(mysql: &impl Mysql, project: i64, user: i32, input: &Value) -> ApiResult<Value> {
    let id = text(&input["targetId"]).unwrap_or_default();
    let kind = text(&input["targetKind"]).unwrap_or_default();
    let name = match kind {
        "human" => list_members(mysql, &project.to_string(), user)
            .await?
            .into_iter()
            .find(|m| m.user_id.to_string() == id)
            .map(|m| m.user_name)
            .ok_or_else(|| invalid("Dispatch target is not a Project member"))?,
        "agent" => {
            let agent = project_agent(mysql, project, id).await?;
            agent
                .title
                .filter(|s| !s.is_empty())
                .or(agent.name.filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "AI".to_string())
        }
        "collaboration_group" => group_by_id(mysql, project, user, id)
            .await?
            .and_then(|v| v["name"].as_str().map(str::to_owned))
            .ok_or_else(|| invalid("Collaboration group is not available in this Project"))?,
        _ => return Err(invalid("Unknown dispatch target kind")),
    };
    Ok(json!({"kind":kind,"id":id,"name":name}))
}

pub(super) async fn resolve(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project: i64,
    user: &UserRow,
    input: &Value,
    old: &Value,
    enabled: bool,
) -> ApiResult<Value> {
    let create = old.is_null();
    let mut result = if input.get("targetKind").is_some() {
        target(
            &TransactionView::new(tx, &state.mysql),
            project,
            user.id,
            input,
        )
        .await?
    } else {
        old.get("dispatch_target")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| invalid("Automation dispatch target is required"))?
    };
    let device = input
        .get("executionDeviceId")
        .cloned()
        .unwrap_or_else(|| json!(text(&result["execution_device_id"])));
    if result["kind"] == "human" && text(&device).is_some() {
        return Err(invalid("Human targets do not use an execution device"));
    }
    if create {
        result["execution_device_id"] = device.clone();
    }
    if create || input.get("runnerSelection").is_some() {
        result["runner_selection"] = input["runnerSelection"].clone();
    }
    if enabled {
        let id = text(&result["id"]).ok_or_else(FastApiError::internal)?;
        let selection = &result["runner_selection"];
        match text(&result["kind"]) {
            Some("agent") => {
                let agent =
                    project_agent(&TransactionView::new(tx, &state.mysql), project, id).await?;
                let local = project_team::runtimes(
                    &TransactionView::new(tx, &state.mysql),
                    project,
                    [&agent],
                )
                .await?;
                routing::authorized_devices(
                    tx,
                    state,
                    project,
                    user,
                    routing::AgentSelection {
                        agent: &agent,
                        selection,
                        role: routing::Role::Individual,
                        member_model: None,
                        local_runtime: local.get(&agent.id).copied(),
                    },
                )
                .await?;
            }
            Some("collaboration_group") => {
                validate_group(tx, state, project, user, id, selection).await?
            }
            _ => (),
        }
    }
    result["execution_device_id"] = device;
    Ok(result)
}

async fn validate_group(
    tx: &mut MysqlTransactionService,
    state: &ProjectState,
    project: i64,
    user: &UserRow,
    id: &str,
    selection: &Value,
) -> ApiResult<()> {
    let group = group_by_id(
        &TransactionView::new(tx, &state.mysql),
        project,
        user.id,
        id,
    )
    .await?
    .ok_or_else(|| invalid("Collaboration group is unavailable"))?;
    let agents:Vec<ChatAgentRow>=TransactionView::new(tx,&state.mysql).fetch_all(format!("SELECT id AS loop_items_id, cloud_project_id AS loop_items_cloud_project_id, status AS loop_items_status, created_by_user_id AS loop_items_created_by_user_id, deleted_at AS loop_items_deleted_at, metadata AS loop_items_metadata, name AS loop_items_name, title AS loop_items_title \nFROM loop_items \nWHERE loop_items.cloud_project_id = '{project}' AND loop_items.status = 'active' AND loop_items.resource_type IN ('chat_agent')"),()).await.map_err(internal_error)?;
    let mut by_id = HashMap::new();
    for agent in &agents {
        by_id.entry(agent.id.clone()).or_insert(agent);
        if let Some(team) = agent
            .metadata
            .as_ref()
            .and_then(|m| m.0["wegent_team_id"].as_i64())
        {
            by_id.entry(team.to_string()).or_insert(agent);
        }
    }
    let mut roster = Vec::new();
    let mut seen = HashSet::new();
    for (role, member) in std::iter::once((routing::Role::Leader, &group["leader"])).chain(
        group["members"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|member| (routing::Role::Member, member)),
    ) {
        if member["kind"] != "agent" {
            continue;
        }
        let key = member["id"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| member["id"].to_string());
        let agent = by_id.get(&key).ok_or_else(|| {
            routing::failure(
                "RUNNER_CONFIGURATION_REQUIRED",
                "A group member is unavailable",
            )
        })?;
        if seen.insert(&agent.id) {
            roster.push((
                *agent,
                role,
                crate::cloud_projects::project_member_model(&group, member),
            ));
        }
    }
    let local = project_team::runtimes(
        &TransactionView::new(tx, &state.mysql),
        project,
        roster.iter().map(|(agent, ..)| *agent),
    )
    .await?;
    let mut available: Option<HashSet<i64>> = None;
    let mut members = Vec::new();
    for (agent, role, member_model) in roster {
        if let Some(candidates) = routing::authorized_devices(
            tx,
            state,
            project,
            user,
            routing::AgentSelection {
                agent,
                selection,
                role,
                member_model,
                local_runtime: local.get(&agent.id).copied(),
            },
        )
        .await
        .map_err(|err| group_error(err, &group, agent))?
        {
            let mut ids: Vec<_> = candidates.iter().copied().collect();
            ids.sort_unstable();
            members.push(json!({"agent_id":agent.id,"agent_name":agent.name,
                "environment_ids":ids.into_iter().map(|id|id.to_string()).collect::<Vec<_>>()}));
            if let Some(set) = &mut available {
                set.retain(|d| candidates.contains(d));
            } else {
                available = Some(candidates);
            }
        }
    }
    if available.is_some_and(|set| set.is_empty()) {
        let mut body = routing::failure(
            "ISSUE_RUNNER_CONFLICT",
            "No authorized runner satisfies all group members' environment and model policies",
        )
        .body_json();
        body["detail"]["routing_context"] = json!({"reason":"group_no_common_environment","issue_id":"",
            "group_id":group["id"].as_str().and_then(|id|id.parse::<i64>().ok()),"group_name":group["name"],"members":members});
        return Err(FastApiError::json_body(
            super::StatusCode::UNPROCESSABLE_ENTITY,
            body,
        ));
    }
    Ok(())
}

fn group_error(err: FastApiError, group: &Value, agent: &ChatAgentRow) -> FastApiError {
    let mut body = err.body_json();
    if !body["detail"].is_object() {
        return err;
    }
    let context = &mut body["detail"]["routing_context"];
    context["group_id"] = json!(group["id"].as_str().and_then(|id| id.parse::<i64>().ok()));
    context["group_name"] = group["name"].clone();
    context["agent_id"] = json!(agent.id);
    context["agent_name"] = json!(agent.name);
    FastApiError::json_body(err.status(), body)
}
