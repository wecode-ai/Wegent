// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::device_pull_claim::{
    ClaimPreparation, QUEUE_EXECUTION_COLUMNS, QueueExecutionRow, same_runtime_device,
};
use crate::background_jobs::project::{
    agents, authority, groups, profile, queue, routing, runtime_rpc, store,
};
use crate::state::AppState;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use wegent_project_coordination::project_execution::dispatch;

/// Compile a queued execution using the same profile and transient
/// authentication path as a direct Runtime request.
pub(super) async fn compile_request(
    app: &AppState,
    command: &super::device_pull::PullCommand<'_>,
    row: &QueueExecutionRow,
    prepared: &mut ClaimPreparation,
) -> anyhow::Result<Value> {
    let execution = row.execution();
    if row.execution_payload.trim_start().starts_with('{')
        && prepared.intent.as_object().is_none_or(|o| o.is_empty())
    {
        ensure!(
            serde_json::from_str::<Value>(&row.execution_payload).is_ok(),
            "Invalid queued execution intent"
        );
    }
    let mut selection = if prepared.intent["runtime_selection"].is_object() {
        prepared.intent["runtime_selection"].clone()
    } else {
        execution.selection()
    };
    let context = prepared
        .intent
        .get("origin_context")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let group_dispatch = selection["executor_kind"] == "collaboration_group_dispatch";
    if group_dispatch {
        ensure!(
            prepared.intent["dispatch_request"]["kind"] == "collaboration_group",
            "Collaboration group dispatch request is unavailable"
        );
    }
    let mut request = prepared.intent["runtime_request"].clone();
    let continuing = context["comment_continue_task_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty());
    let frozen = request["profile_ref"].is_string();
    if !frozen
        && (group_dispatch
            || request.as_object().is_none_or(|request| request.is_empty())
            || (!continuing && request.get("message").is_none()))
    {
        let issue = store::get(&app.mysql, "task", &row.loop_item_id)
            .await?
            .context("Issue execution task is unavailable")?;
        let agent_id = if group_dispatch {
            context["manager_agent_id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .context("Collaboration manager Agent is unavailable")?
        } else {
            &row.agent_id
        };
        let config = if agent_id.is_empty() {
            json!({})
        } else {
            let agent = authority::agent(
                &app.mysql,
                &row.cloud_project_id,
                agent_id,
                row.assigner_user_id,
                true,
            )
            .await?;
            agents::compile(app, &agent, row.assigner_user_id).await?
        };
        if group_dispatch && !selection["runner_routing"].is_object() {
            for field in ["model", "model_type", "model_options"] {
                selection[field] = config[field].clone();
            }
        }
        request = profile::build(
            &app.mysql,
            &issue,
            row.id,
            &queue::Admission {
                owner: command.owner_user_id,
                assigner: row.assigner_user_id,
                agent_id: row.agent_id.clone(),
                team_id: row.team_id,
                environment: command.environment.to_owned(),
                device_id: command.execution_target_id.to_owned(),
                context: context.clone(),
                runtime_selection: selection.clone(),
                config,
                requires_approval: false,
                waiting_runtime: false,
            },
        )
        .await?;
        // Preserve the compiled profile for continuations. Credentials are
        // added below only to the transport request.
        queue::validate_non_secret_plugins(&request["projectPlugins"])?;
        dispatch::store_profile(&mut prepared.intent, &request);
        prepared.profile = dispatch::take_profile(&mut prepared.intent, row.id);
    } else if context["dispatch_protocol_version"] == 2 {
        dispatch::hydrate_profile(
            &app.mysql,
            &row.cloud_project_id,
            &row.loop_item_id,
            &context,
            &mut request,
        )
        .await?;
        request["attachments"] = context
            .get("attachments")
            .cloned()
            .unwrap_or_else(|| json!([]));
        if let Some(origin) = request["origin"].as_object_mut() {
            for (k, v) in context.as_object().into_iter().flatten() {
                origin.entry(k).or_insert_with(|| v.clone());
            }
        }
        if frozen && !continuing {
            let instruction = dispatch::assignment_instruction(
                &app.mysql,
                &row.cloud_project_id,
                &row.loop_item_id,
                &row.agent_id,
                &context,
            )
            .await?;
            let issue = if request["runtime"] == "acp" {
                Some(
                    store::get(&app.mysql, "task", &row.loop_item_id)
                        .await?
                        .context("Issue unavailable")?,
                )
            } else {
                None
            };
            request["message"] = json!(profile::issue_user_input(
                &row.cloud_project_id,
                &row.loop_item_id,
                row.id,
                &instruction,
                "",
                issue
                    .as_ref()
                    .map(|i| (i.title.as_str(), i.description.as_str()))
            ));
        } else if continuing && context["comment_sha256"].is_string() {
            request["message"] = json!(
                dispatch::reply(
                    &app.mysql,
                    &row.cloud_project_id,
                    &row.loop_item_id,
                    &context
                )
                .await?
            );
        }
    }
    // A rejected claim must not start a detached manager.
    let actor = runtime_rpc::dispatch_actor(&execution, &context, command.owner_user_id);
    let manager_dispatch_id = if group_dispatch {
        Some(row.id)
    } else if continuing && context["dispatch_role"] == "manager" {
        Some(
            authority::integer(&context["collaboration_dispatch_execution_id"])
                .context("The collaboration manager dispatch is unavailable")?,
        )
    } else {
        None
    };
    let offer = crate::loop_item_executions::agent_offer::checked_on(
        &mut &app.mysql,
        &row.cloud_project_id,
        &row.agent_id,
        &selection["runner_routing"],
    )
    .await?
    .context("Project agent resources are no longer available")?;
    let mut payload = compile_wire(
        app,
        command,
        &context,
        request,
        prepared,
        &offer,
        execution_identity(
            &context,
            group_dispatch,
            manager_dispatch_id,
            actor,
            row.assigner_user_id,
            row.id,
        ),
        (context["feedback_classification"] == true
            && execution.owns_automation_run()
            && !continuing)
            .then_some(row.id),
    )
    .await?;
    if group_dispatch {
        let members = dispatch_profiles(app, command, row, prepared, &selection, &context).await?;
        return Ok(json!({
            "dispatchProtocolVersion":context["dispatch_protocol_version"].as_i64().unwrap_or(1), "dispatchKind": "collaboration_group", "dispatchTaskId": prepared.runtime_task_id,
            "managerRuntimeRequest": payload, "memberRuntimeProfiles": members
        }));
    }
    if let Some(dispatch_id) = manager_dispatch_id {
        let dispatch: QueueExecutionRow = app
            .mysql
            .fetch_optional(
                format!("SELECT {QUEUE_EXECUTION_COLUMNS} FROM loop_item_executions WHERE id=?"),
                (dispatch_id,),
            )
            .await?
            .context("The collaboration manager dispatch is unavailable")?;
        let original = dispatch.execution();
        ensure!(
            original.selection()["executor_kind"] == "collaboration_group_dispatch"
                && dispatch.cloud_project_id == row.cloud_project_id
                && dispatch.loop_item_id == row.loop_item_id
                && dispatch.executor_owner_user_id == command.owner_user_id
                && original.context()["manager_agent_id"] == row.agent_id
                && original.context()["dispatch_id"] == context["dispatch_id"]
                && !dispatch.runtime_device_id.is_empty()
                && (dispatch.runtime_device_id == command.runtime_device_id
                    || same_runtime_device(
                        app,
                        command.owner_user_id,
                        &dispatch.runtime_device_id,
                        command.runtime_device_id,
                    )
                    .await?)
                && !dispatch.runtime_task_id.is_empty()
                && crate::background_jobs::robot::authority::authorized(app, &original).await?,
            "The collaboration manager dispatch is unavailable"
        );
        let members = dispatch_profiles(app, command, row, prepared, &selection, &context).await?;
        payload["runtimeHandle"] = json!({
            "dispatchProtocolVersion":context["dispatch_protocol_version"].as_i64().unwrap_or(1), "collaborationDispatchTaskId": dispatch.runtime_task_id,
            "collaborationManagerContext": dispatch::assignment_instruction(&app.mysql, &row.cloud_project_id, &row.loop_item_id, &row.agent_id, &context).await?,
            "collaborationMemberRuntimeProfiles": members
        });
    }
    Ok(payload)
}

enum ExecutionIdentity {
    Personal {
        actor: i64,
    },
    Group {
        actor: i64,
        manager_execution_id: Option<i64>,
    },
}

fn execution_identity(
    context: &Value,
    group_dispatch: bool,
    manager_dispatch_id: Option<i64>,
    actor: i64,
    assigner: i64,
    execution_id: i64,
) -> ExecutionIdentity {
    if !group_dispatch
        && !wegent_project_coordination::project_execution::is_group_execution(context)
    {
        return ExecutionIdentity::Personal { actor };
    }
    // Bind a v2 reply to the admitted queue turn and its actual commenter.
    if !group_dispatch && manager_dispatch_id.is_some() && context["dispatch_protocol_version"] == 2
    {
        return ExecutionIdentity::Group {
            actor: assigner,
            manager_execution_id: Some(execution_id),
        };
    }
    ExecutionIdentity::Group {
        actor,
        manager_execution_id: manager_dispatch_id,
    }
}

#[allow(clippy::too_many_arguments)]
async fn compile_wire(
    app: &AppState,
    command: &super::device_pull::PullCommand<'_>,
    context: &Value,
    mut request: Value,
    prepared: &ClaimPreparation,
    offer: &crate::loop_item_executions::agent_offer::AgentOffer,
    identity: ExecutionIdentity,
    feedback_execution_id: Option<i64>,
) -> Result<Value> {
    let continuing = context["comment_continue_task_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty());
    for device in [
        request["deviceId"].as_str(),
        request["workspaceSourceTask"]["deviceId"].as_str(),
    ]
    .into_iter()
    .flatten()
    {
        anyhow::ensure!(
            same_runtime_device(
                app,
                command.owner_user_id,
                device,
                command.execution_target_id
            )
            .await?,
            "Execution request target does not match the claimed queue"
        );
    }
    let (actor, project_group_execution, manager_execution_id) = match identity {
        ExecutionIdentity::Personal { actor } => (actor, false, None),
        ExecutionIdentity::Group {
            actor,
            manager_execution_id,
        } => (actor, true, manager_execution_id),
    };
    let user: crate::auth::UserRow = app
        .mysql
        .fetch_one(crate::user_reader::USER_BY_ID_QUERY, (actor,))
        .await?;
    let message = request["message"]
        .as_str()
        .filter(|message| !message.trim().is_empty())
        .context("Execution message is unavailable")?;
    let prompt = if request["runtime"] == "claude_code" {
        claude_application_prompt(message, &request["additionalContext"])
    } else {
        message.to_owned()
    };
    let mut execution_request = runtime_rpc::direct_execution_with_offer(
        app,
        &user,
        &prepared.runtime_task_id,
        command.runtime_device_id,
        &prompt,
        request.get("modelSelection"),
        manager_execution_id,
        project_group_execution,
        offer,
        None,
        feedback_execution_id,
    )
    .await?;
    if project_group_execution {
        execution_request["task_data"] = json!({"project_group_execution":true});
    }
    if let Some(trigger) = context["comment_trigger_message_id"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
    {
        request["clientUserMessageId"] = json!(trigger);
    }
    execution_request["subtask_id"] = json!(prepared.runtime_turn_id);
    execution_request["new_session"] = json!(!continuing);
    if offer.device.is_some() {
        constrain_shared_runtime(&mut request)?;
    }
    let options = &request["modelOptions"];
    if let Some(mode) = options
        .get("permissionMode")
        .or_else(|| options.get("permission_mode"))
        .filter(|mode| !mode.is_null())
    {
        let profile = match mode.as_str() {
            Some("read-only") => ":read-only",
            Some("workspace-write") => ":workspace",
            Some("full-access") => ":danger-full-access",
            _ => anyhow::bail!("Invalid runtime permission mode"),
        };
        execution_request["runtime_permission_profile"] = json!(profile);
    }
    let mut payload = wire_request(request, execution_request, prepared);
    if continuing {
        payload["runtimeAction"] = json!("send");
        payload["queueIfBusy"] = json!(true);
    }
    Ok(payload)
}

// Runtime normalizes modelSelection over modelOptions on creation. Keep
// both representations constrained, including on a continuation.
fn constrain_shared_runtime(request: &mut Value) -> Result<()> {
    ensure!(
        request["modelOptions"].is_null() || request["modelOptions"].is_object(),
        "Invalid model options"
    );
    let read_only = [
        &request["modelOptions"],
        &request["modelSelection"]["options"],
    ]
    .iter()
    .any(|options| {
        options["permissionMode"] == "read-only" || options["permission_mode"] == "read-only"
    }) || request["runtimePermissionMode"] == "plan";
    let mode = if read_only {
        "read-only"
    } else {
        "workspace-write"
    };
    for path in ["/modelOptions", "/modelSelection/options"] {
        if let Some(options) = request.pointer_mut(path).and_then(Value::as_object_mut) {
            options.remove("permission_mode");
            options.insert("permissionMode".into(), json!(mode));
        }
    }
    request["modelOptions"]["permissionMode"] = json!(mode);
    request["runtimePermissionMode"] = json!(if read_only { "plan" } else { "acceptEdits" });
    Ok(())
}

fn claude_application_prompt(message: &str, context: &Value) -> String {
    let mut entries: Vec<String> = context
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, entry)| {
            let value = entry["value"].as_str()?.trim();
            (entry["kind"] == "application" && !value.is_empty())
                .then(|| format!("[{name}]\n{value}"))
        })
        .collect();
    if message.contains("cloud://projects") && context.get("projectSpaceCapability").is_none() {
        entries.push(concat!(
            "[projectSpaceCapability]\n",
            "Use wework_space as the only interface for WeWork project spaces, board items, files, attachments, and deliveries.\n",
            "Storage and task providers are internal implementation details.\n",
            "Do not use git commands or call GitHub, GitLab, or object-storage APIs to inspect or modify project-space data.\n",
            "Use list_spaces to discover spaces, get_board_item for item details, and read_item_attachment for attachment contents."
        ).to_owned());
    }
    if entries.is_empty() {
        return message.to_owned();
    }
    format!(
        "<application_context>\n{}\n</application_context>\n\n{message}",
        entries.join("\n\n")
    )
}

async fn dispatch_profiles(
    app: &AppState,
    command: &super::device_pull::PullCommand<'_>,
    row: &QueueExecutionRow,
    prepared: &ClaimPreparation,
    selection: &Value,
    context: &Value,
) -> Result<Vec<Value>> {
    if context["dispatch_protocol_version"] == 2 {
        return Ok(Vec::new());
    }
    let group = &context["collaboration_group"];
    ensure!(
        group.is_object(),
        "Collaboration group snapshot is unavailable"
    );
    let issue = store::get(&app.mysql, "task", &row.loop_item_id)
        .await?
        .context("Issue execution task is unavailable")?;
    let runner = super::device_pull_claim::resolve_claim_runner_on(
        &mut &app.mysql,
        &row.execution(),
        command.owner_user_id,
        command.execution_target_id,
    )
    .await?
    .context("Collaboration Executor is unavailable")?;
    let mut agents = BTreeMap::<String, (store::Node, BTreeSet<String>)>::new();
    let refs =
        std::iter::once(&group["leader"]).chain(group["members"].as_array().into_iter().flatten());
    for member in refs.filter(|member| member["kind"] == "agent") {
        let id = member["id"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| member["id"].as_i64().map(|id| id.to_string()))
            .context("Collaboration Agent identity is unavailable")?;
        let agent = groups::resolve_agent(&app.mysql, &row.cloud_project_id, &id).await?;
        let (_, aliases) = agents
            .entry(agent.id.clone())
            .or_insert_with(|| (agent.clone(), BTreeSet::from([agent.id])));
        aliases.insert(id);
    }
    let mut result = Vec::with_capacity(agents.len());
    for (agent_id, (agent, aliases)) in agents {
        let visible_agent = authority::agent(
            &app.mysql,
            &row.cloud_project_id,
            &agent_id,
            row.assigner_user_id,
            true,
        )
        .await?;
        let config = agents::compile(app, &visible_agent, row.assigner_user_id).await?;
        let routed = selection["runner_routing"].is_object();
        let route = &selection["group_runner_requirements"][&agent_id];
        let offer = crate::loop_item_executions::agent_offer::checked_on(
            &mut &app.mysql,
            &row.cloud_project_id,
            &agent_id,
            route,
        )
        .await?
        .context("Member agent resources are no longer available")?;
        let member_model = if routed {
            ensure!(
                route.is_object(),
                "Configure every group member's environment and model policies"
            );
            routing::runner_model_selection(
                app,
                row.assigner_user_id,
                &runner.json,
                &route["model"],
                offer.model.as_ref(),
            )
            .await?
            .context("Collaboration Agent model is unavailable on this Executor")?
        } else {
            json!({"model": config["model"], "model_type": config["model_type"], "model_options": config["model_options"]})
        };
        let mut member_context = context.clone();
        member_context["dispatch_role"] = json!("member");
        member_context["workflow_task_title"] = json!("Collaboration member task");
        member_context["system_prompt"] = config["system_prompt"].clone();
        member_context
            .as_object_mut()
            .expect("group origin object")
            .shift_remove("comment_continue_task_id");
        let mut request = profile::build(
            &app.mysql,
            &issue,
            row.id,
            &queue::Admission {
                owner: command.owner_user_id,
                assigner: row.assigner_user_id,
                agent_id: agent_id.clone(),
                team_id: 0,
                environment: command.environment.to_owned(),
                device_id: command.execution_target_id.to_owned(),
                context: member_context.clone(),
                runtime_selection: member_model,
                config,
                requires_approval: false,
                waiting_runtime: false,
            },
        )
        .await?;
        request["message"] = json!("Collaboration member task");
        if let Some(origin) = request["origin"].as_object_mut() {
            origin.shift_remove("executionId");
            origin.shift_remove("execution_id");
        }
        let template = ClaimPreparation::profile_template(
            format!("{}-member-profile-{agent_id}", prepared.runtime_task_id),
            row.id,
        );
        member_context
            .as_object_mut()
            .expect("group origin object")
            .shift_remove("comment_trigger_message_id");
        let actor = if routed {
            row.assigner_user_id
        } else if agent.created_by_user_id != 0 {
            agent.created_by_user_id
        } else {
            command.owner_user_id
        };
        let runtime = compile_wire(
            app,
            command,
            &member_context,
            request,
            &template,
            &offer,
            ExecutionIdentity::Group {
                actor,
                manager_execution_id: None,
            },
            None,
        )
        .await?;
        let name = [&agent.title, &agent.name]
            .into_iter()
            .find(|name| !name.is_empty())
            .map(String::as_str)
            .unwrap_or("AI");
        result.push(json!({"memberIds": aliases, "agentId": agent_id, "agentName": name, "runtimePayload": runtime}));
    }
    ensure!(
        !result.is_empty(),
        "Collaboration member Runtime profiles are unavailable"
    );
    Ok(result)
}

pub(super) fn wire_request(
    request: Value,
    mut execution: Value,
    prepared: &ClaimPreparation,
) -> Value {
    // The direct RPC template defaults to a single agent. A personal Issue assignment
    // uses the executor's Issue policy, including any explicit model selection mode.
    if request["runtime"] == "codex"
        && matches!(
            request["origin"]["type"].as_str(),
            Some("board_task" | "board_comment")
        )
        && execution["task_data"]["project_group_execution"] != true
    {
        execution
            .as_object_mut()
            .expect("execution request object")
            .remove("collaboration_model");
    }
    let mut payload = json!({"taskId":prepared.runtime_task_id,"schemaVersion":2});
    for key in [
        "runtime",
        "message",
        "title",
        "workspacePath",
        "runtimeExecutablePath",
        "runtimePermissionMode",
        "clientUserMessageId",
        "standaloneChatWorkspace",
        "runtimeProjectKey",
        "runtimeProjectName",
        "projectInstructions",
        "friendlyTitle",
        "modelId",
        "modelType",
        "forceStart",
        "cloudProjectId",
        "ephemeral",
        "origin",
        "runtimeWorkspaceRoots",
        "projectPlugins",
        "additionalSkills",
        "bot",
        "attachments",
        "modelSelection",
        "modelOptions",
        "execution",
        "initialGoal",
        "initialSupervisor",
        "sideSource",
        "workspaceSourceTask",
        "additionalContext",
    ] {
        if let Some(value) = request.get(key).filter(|value| !value.is_null()) {
            payload[key] = value.clone();
        }
    }
    for (from, to) in [
        ("title", "task_title"),
        ("bot", "bot"),
        ("origin", "origin"),
        ("projectInstructions", "system_prompt"),
        ("attachments", "attachments"),
        ("runtimePermissionMode", "claude_permission_mode"),
        ("workspacePath", "project_workspace_path"),
        ("runtimeProjectKey", "runtime_project_key"),
        ("runtimeProjectName", "runtime_project_name"),
        ("runtimeWorkspaceRoots", "runtime_workspace_roots"),
        ("clientUserMessageId", "client_user_message_id"),
        ("additionalSkills", "preload_skills"),
        ("additionalContext", "additionalContext"),
        ("cloudProjectId", "cloud_project_id"),
        ("standaloneChatWorkspace", "standalone_chat_workspace"),
        ("runtimeExecutablePath", "runtime_executable_path"),
        ("ephemeral", "ephemeral"),
    ] {
        if let Some(value) = request.get(from).filter(|value| !value.is_null()) {
            execution[to] = value.clone();
        }
    }
    if let Some(bot) = request["bot"].as_array().and_then(|bots| bots.first()) {
        execution["bot_name"] = json!(bot["name"].as_str().unwrap_or_default());
        execution["bot_namespace"] = json!(
            bot["namespace"]
                .as_str()
                .or_else(|| bot["bot_namespace"].as_str())
                .unwrap_or("wework")
        );
    }
    if let Some(path) = request["workspacePath"]
        .as_str()
        .filter(|path| !path.is_empty())
    {
        execution["workspace"]["project"]["project_workspace_path"] = json!(path);
        execution["workspace"]["project"]["local_path"] = json!(path);
    }
    if request["execution"]["workspace"]["source"] == "git_worktree" {
        execution["workspace_source"] = json!("git_worktree");
        execution["workspace"]["project"]["workspace_source"] = json!("git_worktree");
    }
    if execution["system_prompt"] == "" {
        execution
            .as_object_mut()
            .expect("compiled execution object")
            .shift_remove("system_prompt");
    }
    if request["origin"]["type"] == "board_task"
        && execution["prompt"]
            .as_str()
            .is_some_and(|prompt| !prompt.trim().is_empty())
        && let Some(title) = request["title"]
            .as_str()
            .filter(|title| !title.trim().is_empty())
        && let Some(execution_id) = request["origin"]["executionId"].as_i64()
    {
        let client_id = payload["clientUserMessageId"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("project-execution:{execution_id}"));
        payload["clientUserMessageId"] = json!(client_id);
        payload["userMessagePresentation"] = json!({"content": title});
        execution["client_user_message_id"] = json!(client_id);
    }
    payload["executionRequest"] = execution;
    payload
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manager_reply_uses_commenter_and_current_execution_only_for_v2() {
        for (version, expected) in [(1, (17, 41)), (2, (23, 52))] {
            let context = json!({"dispatch_protocol_version":version, "collaboration_dispatch_execution_id":41});
            let ExecutionIdentity::Group {
                actor,
                manager_execution_id: Some(id),
            } = execution_identity(&context, false, Some(41), 17, 23, 52)
            else {
                panic!("expected manager identity")
            };
            assert_eq!((actor, id), expected);
        }
    }

    #[test]
    fn offered_device_permissions_never_allow_bypass_or_upgrade_read_only() {
        for (input, profile, claude) in [
            ("full-access", "workspace-write", "acceptEdits"),
            ("read-only", "read-only", "plan"),
        ] {
            let mut request = json!({"modelOptions":{"permissionMode":"full-access"},
                "modelSelection":{"options":{"permission_mode":input}},
                "runtimePermissionMode":"bypassPermissions"});
            constrain_shared_runtime(&mut request).unwrap();
            assert_eq!(request["modelOptions"]["permissionMode"], profile);
            assert_eq!(
                request["modelSelection"]["options"]["permissionMode"],
                profile
            );
            assert!(
                request["modelSelection"]["options"]
                    .get("permission_mode")
                    .is_none()
            );
            assert_eq!(request["runtimePermissionMode"], claude);
        }
    }

    #[test]
    fn board_issue_presents_the_issue_title_without_replacing_the_execution_prompt() {
        let prepared = ClaimPreparation::profile_template("task".into(), 1);
        for runtime in ["codex", "claude_code", "acp"] {
            let request = json!({"runtime":runtime, "message":"Issue context JSON", "title":"Issue title",
                "origin":{"type":"board_task", "executionId":7}});
            let payload = wire_request(request, json!({"prompt":"Issue context JSON"}), &prepared);

            assert_eq!(payload["userMessagePresentation"]["content"], "Issue title");
            assert_eq!(payload["executionRequest"]["prompt"], "Issue context JSON");
            assert_eq!(payload["clientUserMessageId"], "project-execution:7");
            assert_eq!(
                payload["executionRequest"]["client_user_message_id"],
                "project-execution:7"
            );
        }
    }

    #[test]
    fn personal_codex_issue_does_not_inherit_the_single_agent_rpc_default() {
        let prepared = ClaimPreparation::profile_template("task".into(), 1);
        let request = json!({"runtime":"codex","origin":{"type":"board_task"}});
        let payload = wire_request(
            request.clone(),
            json!({"collaboration_model":"single"}),
            &prepared,
        );
        assert!(
            payload["executionRequest"]
                .get("collaboration_model")
                .is_none()
        );
        let group = wire_request(
            request,
            json!({"collaboration_model":"single","task_data":{"project_group_execution":true}}),
            &prepared,
        );
        assert_eq!(group["executionRequest"]["collaboration_model"], "single");
    }

    #[test]
    fn queued_execution_preserves_typed_context_outside_the_user_prompt() {
        let context = json!({
            "cloudCollaboration": {"kind":"application", "value":"Current project reference"},
            "source": {"kind":"untrusted", "value":"Quoted source"}
        });
        let prepared = ClaimPreparation::profile_template("task".into(), 1);
        let payload = wire_request(
            json!({"runtime":"codex", "message":"User request", "additionalContext":context}),
            json!({"prompt":"User request"}),
            &prepared,
        );
        assert_eq!(payload["executionRequest"]["prompt"], "User request");
        assert_eq!(payload["executionRequest"]["additionalContext"], context);
        assert_eq!(payload["additionalContext"], context);
    }
}
