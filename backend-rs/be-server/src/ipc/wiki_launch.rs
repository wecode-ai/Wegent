// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Bind a scheduled coding session to a caller's already committed reservation.
//! The caller chooses the title, prompt, repository, visibility and model.
use super::{Deserialize, Serialize, StatusCode};
use crate::http_compat::FastApiError;
use crate::responses::create::{publish_inserted_assistant_subtask_metrics, session};
use crate::responses::dispatch::DispatchResources;
use crate::task_creation::{TaskCrdInput, WorkspaceRepository};
use crate::transaction_outcome::{self, Completion};
use std::sync::Arc;
use wegent_execution_preparation::{dependency, resolution};

#[derive(Deserialize)]
struct ReservedSession {
    user_id: i64,
    task_id: i64,
    team_id: i64,
    namespace: String,
    title: String,
    prompt: String,
    git_url: String,
    git_repo: String,
    git_repo_id: i64,
    git_domain: String,
    branch_name: String,
    source: String,
    auto_delete_executor: String,
    model_id: Option<String>,
    force_override_bot_model: bool,
    force_override_bot_model_type: Option<String>,
    client_origin: String,
}

#[derive(Serialize)]
struct Launched {
    task_id: i64,
}

#[brz_http_server::post("/uds/tasks/reserved-session", group = ipc, access = public)]
async fn reserved_session(
    #[inject(dispatch)] state: &Arc<DispatchResources>,
    input: ReservedSession,
) -> Result<Launched, FastApiError> {
    let unavailable =
        || FastApiError::detail(StatusCode::FORBIDDEN, "Execution resource unavailable");
    let owner_user_id = i32::try_from(input.user_id).map_err(|_| unavailable())?;
    if input.task_id <= 0
        || input.user_id <= 0
        || input.prompt.len() > 60000
        || !matches!(input.namespace.as_str(), "default" | "system")
        || input.git_url.trim().is_empty()
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid reserved task",
        ));
    }
    let team = resolution::team_by_id(&state.requests.mysql, input.team_id)
        .await
        .map_err(dependency)?
        .ok_or_else(unavailable)?;
    let resolvers = state.requests.entity_resolvers.for_execution();
    let directory = state
        .requests
        .entity_resolvers
        .execution_directory(state.requests.erp.as_ref());
    let cache = crate::task_skills::kinds::KindCacheStore::new(
        &state.requests.mysql,
        state.requests.redis.as_ref(),
        directory,
        &resolvers,
    );
    // get_resource_for_use admits approved group guests while still
    // requiring Reporter for direct and entity shares.
    if team.user_id != 0
        && team.user_id != input.user_id
        && !cache
            .team_use_permission(team.id, input.user_id)
            .await
            .map_err(dependency)?
    {
        return Err(unavailable());
    }
    let turn_team = resolution::turn_team(&team.json.0, 0).ok_or_else(unavailable)?;
    let bots = resolution::resolve_team_bots(&cache, team.user_id, turn_team.as_ref())
        .await
        .map_err(dependency)?;
    if bots.bot_ids.is_empty() {
        return Err(unavailable());
    }
    let pipeline = team.json.0["spec"]["collaborationModel"] == "pipeline";
    let times = session::InitialSession::new(true)
        .await
        .map_err(|_| FastApiError::internal())?;
    let setup_input = session::SetupChatSessionInput {
        user_id: input.user_id,
        owner_user_id,
        continuation: None,
        pipeline,
        history_window: None,
        deferred_history_limit: None,
        form_lock: None,
        team_id: team.id,
        bot_ids: &bots.bot_ids,
        create_assistant: true,
        model_override_type: input.force_override_bot_model_type.as_deref(),
        model_options: None,
        input_text: &input.prompt,
        user_result: None,
        additional_skills: &[],
        crd: TaskCrdInput {
            task_id: input.task_id,
            team_name: &team.name,
            team_namespace: &team.namespace,
            team_user_id: team.user_id,
            message: &input.prompt,
            title: Some(&input.title),
            task_type: Some("code"),
            source: &input.source,
            project_id: 0,
            api_key_name: None,
            model_id: input.model_id.as_deref().filter(|id| !id.is_empty()),
            force_override_bot_model: input.force_override_bot_model,
            is_group_chat: false,
            is_api_call: false,
            auto_delete_executor: Some(&input.auto_delete_executor),
            omit_mcp_binary_output: false,
            device_id: None,
            knowledge_base_refs: &[],
            git_workspace: true,
            created_at: &times.crd_created,
            updated_at: &times.crd_updated,
        },
        repository: WorkspaceRepository {
            git_url: &input.git_url,
            git_repo: &input.git_repo,
            git_repo_id: input.git_repo_id,
            git_domain: &input.git_domain,
            branch_name: &input.branch_name,
        },
        client_origin: &input.client_origin,
        project_id: 0,
        created_at: &times.created,
        updated_at: &times.updated,
        completed_at: &times.user_completed,
    };
    let assistant = if pipeline {
        bots.first_bot_name.as_str()
    } else {
        "Assistant"
    };
    let mut writes = times.writes();
    let user_title = format!("{} - User", input.title);
    let assistant_title = format!("{} - {assistant}", input.title);
    writes.reserved = Some(session::ReservedTurn {
        id: input.task_id,
        namespace: &input.namespace,
        user_title: &user_title,
        assistant_title: &assistant_title,
    });
    let setup = transaction_outcome::run(
        &state.requests.mysql,
        async |tx| {
            let setup = session::setup_with_writes(
                state.requests.task_store.as_ref(),
                tx,
                &setup_input,
                &writes,
            )
            .await?;
            Ok(Completion::Commit(setup))
        },
        FastApiError::internal,
    )
    .await?;
    publish_inserted_assistant_subtask_metrics(
        state.requests.redis.as_ref(),
        &state.requests.task_store,
        setup.task_id,
        setup.assistant_subtask_id,
        setup.assistant_created_at,
    )
    .await;
    super::launch::dispatch_reserved(
        state,
        &team,
        input.user_id,
        setup,
        bots.bot_ids,
        input.prompt,
        &input.git_url,
    )
    .await?;
    Ok(Launched {
        task_id: input.task_id,
    })
}
