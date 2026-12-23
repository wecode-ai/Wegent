// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Compile the resolved session in request-preparation order.
use super::*;

mod diagnostics;
mod model;
mod stage;
mod workspace;
use diagnostics::{compilation_model_error, compilation_mysql_error};
use model::selected_model;

pub(super) async fn build_request_with_runtime(
    state: &RequestServices<'_>,
    input: &BuildExecutionRequestInput<'_>,
    is_subscription: bool,
    preload_skills: &[Value],
    generation: Option<&Value>,
    overrides: ExecutionOverrides<'_>,
) -> Result<ExecutionRequest, FastApiError> {
    let ExecutionOverrides {
        runtime_model,
        created_git_repository,
        include_coordinate_members,
        generation_tool,
        caller_handles_contexts,
    } = overrides;
    let connections = ExecutionConnections::for_task(
        input.task_json,
        input.user_git_info,
        input.user_preferences,
    );
    // MCP calls TaskRequestBuilder directly with default history and subscription flags.
    let is_subscription = !generation_tool
        && (is_subscription || crate::subscription_window::is_subscription(input.task_json));
    let history_limit = if is_subscription {
        crate::subscription_window::resolve_on(
            &mut &*state.mysql,
            input.task_json,
            input.user_id,
            None,
            true,
        )
        .await
        .map_err(dependency)?
    } else {
        None
    };
    let selected_generation = generation;
    let generation = if generation_tool {
        None
    } else {
        preflight::generation_context(
            state.mysql,
            state.task_store.as_ref(),
            input.task_id,
            input.user_subtask_id,
            input.user_id,
            generation,
        )
        .await?
    };

    // `_get_bot_for_subtask` (`request_builder.py:280`): the subtask's first
    // bot id is re-read as a Bot entity before the workspace and the model
    // config; the team's first member is only the fallback. A caller that
    // already resolved that same Bot (the `/chat` trigger, whose team-member
    // lookup needs the row) passes it in and skips the second identical read.
    let mut team_member_prompt = input.team_member_prompt;
    let subtask_bot = if input.team.json.0["spec"]["collaborationModel"] == "pipeline" {
        let (bot, prompt) = stage::resolve(state, input).await?;
        team_member_prompt = prompt;
        Some(bot)
    } else if input.subtask_bot_resolved {
        None
    } else {
        crate::subtask_bot::bot_by_id(state.mysql, input.bot_ids.first().copied())
            .await
            .map_err(dependency)?
    };
    let input = &BuildExecutionRequestInput {
        bot: subtask_bot.as_ref().unwrap_or(input.bot),
        team_member_prompt,
        ..*input
    };
    let bot_spec = input.bot.json.0.get("spec").cloned().unwrap_or(Value::Null);
    let team_json = &input.team.json.0;

    let labels = input
        .task_json
        .get("metadata")
        .and_then(|metadata| metadata.get("labels"));
    let override_model_name = labels
        .and_then(|labels| labels.get("modelId"))
        .and_then(Value::as_str);
    let force_override = labels
        .and_then(|labels| labels.get("forceOverrideBotModel"))
        .and_then(Value::as_str)
        == Some("true");

    // `_build_workspace` runs before `_get_model_config`, so its Workspace and
    // Project reads are part of the source contract even when the model
    // lookup fails.
    let device = state.device_caller.is_some();
    let preflight::WorkspaceReads {
        workspace_resource,
        project_config,
    } = preflight::workspace(
        state.mysql,
        state.task_store.as_ref(),
        input.task_json,
        input.task_project_id,
        input.user_id,
        created_git_repository,
        device || generation_tool,
    )
    .await;
    let project_repository = project_config
        .as_ref()
        .and_then(crate::project_workspace::project_repository);
    let project_entry = project_config.as_ref().and_then(|config| {
        crate::project_workspace::project_workspace_entry(config, input.task_project_id)
    });
    let (workspace_repository, workspace_branch) = match &project_repository {
        Some((repository, branch)) => (repository.clone(), branch.clone()),
        None => workspace_resource.unwrap_or((Value::Null, String::new())),
    };
    let mut workspace = build_workspace(&workspace_repository, &workspace_branch, None);
    if let (Some(entry), Value::Object(map)) = (project_entry, &mut workspace) {
        map.insert("project".into(), entry);
    }
    workspace::merge_standalone(&mut workspace, input.task_json, input.task_project_id);
    let (git_repo, git_url, git_domain, git_repo_id, branch_name) =
        git_fields(&workspace_repository);
    if created_git_repository.is_some() && git_url.trim().is_empty() {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::BAD_REQUEST,
            "Git workspace is missing a repository URL",
        ));
    }
    // `_build_user_info` + `classify_git_auth_transport`: match the user's
    // stored Git account against the task's resolved domain, resolve/encrypt
    // its token, and classify the transport the executor must expect.
    let git_identity = crate::git_identity::resolve_identity(
        state.repository_tokens.as_ref(),
        connections.git_accounts,
        git_domain.as_deref(),
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "build_execution_request git identity failure");
        FastApiError::internal()
    })?;
    let mut user_json = serde_json::json!({
        "id": input.user_id,
        "name": input.user_name,
    });
    if let Value::Object(map) = &mut user_json {
        for (name, value) in crate::git_identity::identity_fields(&git_identity) {
            map.insert(name.into(), value);
        }
    }
    let mut user_info = build_user_metadata(&user_json);
    state
        .user_info_extension
        .decorate(connections.mcp_preferences, &mut user_info)
        .await;

    // Model config (`get_model_config_for_bot` + placeholder processing).
    // The source resolves this flat config in `_get_model_config`
    // (`request_builder.py:318`) before `_build_bot_config` (`:415`), whose
    // `_resolve_shell_info` (`:2211`) is the Shell read. Keep that order: both
    // `ValueError`s below abort the request before any Shell query.
    // `_find_model_with_namespace` reads the caller's groups only after the
    // private and referenced Model reads miss, so the resolver owns that read.
    let agent_config = bot_spec.get("agent_config").cloned().unwrap_or(Value::Null);
    let (mut model_config, model_name) = if let Some(config) = runtime_model.as_ref() {
        (config.clone(), None)
    } else {
        let model_name = match resolve_model_name(&bot_spec, force_override, override_model_name) {
            Some(name) => name,
            // `get_model_config_for_bot`: `ValueError(f"Bot {bot.name} has no model
            // configured")`.
            None => return Err(flat_model_config_error(None, &input.bot.name)),
        };
        // `get_model_config_for_bot` owns the flat Chat Shell config: one
        // `_resolve_model_for_bot` call.
        let config = match selected_model(state, input, &model_name, &bot_spec, override_model_name)
            .await
            .map_err(|error| compilation_model_error(input, "resolve_model", error))?
        {
            Some(model) => {
                let spec = model.json.0.get("spec").cloned().unwrap_or(Value::Null);
                let mut config = extract_model_config(&spec).map_err(|error| {
                    tracing::error!(
                        %error,
                        task_id = input.task_id,
                        subtask_id = input.assistant_subtask_id,
                        request_id = input.request_id,
                        model_name = %model.name,
                        "failed to extract the model config"
                    );
                    FastApiError::internal()
                })?;
                config.insert("model_name".into(), Value::String(model.name.clone()));
                if crate::model_config::media_model_type(&config["modelType"]) == Some("video") {
                    config.insert("model_owner_id".into(), Value::from(model.user_id));
                }
                config.insert(
                    "model_namespace".into(),
                    Value::String(model.namespace.clone()),
                );
                config
            }
            // `_resolve_model_for_bot` returned no Model for the bot's modelRef.
            None => {
                tracing::warn!(
                    task_id = input.task_id,
                    subtask_id = input.assistant_subtask_id,
                    request_id = input.request_id,
                    step = "resolve_model",
                    reason = "model_not_found",
                    "execution request model lookup failed"
                );
                return Err(flat_model_config_error(Some(&model_name), &input.bot.name));
            }
        };
        (config, Some(model_name))
    };
    process_model_config_placeholders(
        &mut model_config,
        input.user_id,
        input.user_name,
        &agent_config,
        input.task_id,
        input.team,
    );

    // The api_key credential resolution (`resolve_llm_proxy_provider_api_key`).
    let api_key = model_config
        .get("api_key")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    // Detached device and subscription turns finish the session context
    // before contacting the credential provider.
    let template = model_config
        .get("_api_key_template")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let resolve_key = || async {
        state
            .llm_proxy_credentials
            .provider_api_key(CredentialRequest {
                http: None,
                api_key: &api_key,
                api_key_template: template.as_deref(),
                user_id: input.user_id,
                user_name: input.user_name,
            })
            .await
            .inspect_err(|error| {
                tracing::warn!(
                    task_id = input.task_id,
                    subtask_id = input.assistant_subtask_id,
                    request_id = input.request_id,
                    step = "resolve_model_credentials",
                    status = error.status().as_u16(),
                    "execution request model credential resolution failed"
                );
            })
    };
    let early_key = if is_subscription || device || generation_tool {
        None
    } else {
        let key = resolve_key().await?;
        model_config.insert("api_key".into(), Value::String(key.clone()));
        Some(key)
    };
    // `merge_model_reasoning` (`request_preparation.py:902-919`): the API
    // `reasoning` selection overrides the Model's default, and the Model's
    // `think_config` is the fallback only when nothing is selected.
    crate::reasoning::merge_model_reasoning(&mut model_config, input.reasoning);

    crate::model_config::apply_generation_params(&mut model_config, selected_generation).map_err(
        |message| FastApiError::detail(brz_http_server::StatusCode::BAD_REQUEST, message),
    )?;

    // The ghost chain reads through the deployment's cached kind reader.
    let ghost_ref = bot_spec.get("ghostRef");
    let kinds_cache = wegent_capabilities::task_skills::kinds::KindCacheStore::new(
        state.mysql,
        state.redis.as_ref(),
        state.erp,
        state.entity_resolvers,
    );
    let mut ghost_cache = wegent_capabilities::task_skills::kinds::KindCacheStore::new(
        state.mysql,
        state.kind_cache_redis.as_ref(),
        state.erp,
        state.entity_resolvers,
    );
    ghost_cache.use_kind_cache = state.kind_cache_redis.is_some();
    let chain = load_ghost_chain(
        &ghost_cache,
        input.team.user_id,
        ghost_ref
            .and_then(|reference| reference.get("namespace"))
            .and_then(Value::as_str)
            .unwrap_or("default"),
        ghost_ref
            .and_then(|reference| reference.get("name"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "failed to load the bot ghost chain");
        FastApiError::internal()
    })?;
    let capability_mode = bot_spec
        .get("capability_mode")
        .and_then(Value::as_str)
        .unwrap_or("manual");
    let merged = if capability_mode == "follow_device" {
        Default::default()
    } else {
        merge_ghost_capabilities(&chain)
    };
    let system_prompt = base_system_prompt(&chain, input.team_member_prompt);

    // Skills (`_get_bot_skills`). `_build_skill_binding_context`: a group-owned
    // Team also reads its group `SkillBinding` rows; every automatic binding is
    // filtered by the task mode, team id and project id.
    let task_mode = task_mode(input.task_json);
    let binding_context = SkillBindingContext {
        mode: &task_mode,
        agent_id: input.team.id,
        project_id: (input.task_project_id > 0).then_some(input.task_project_id),
        group_namespace: (input.team.namespace != "default")
            .then_some(input.team.namespace.as_str()),
    };
    let skill_access = SkillAccess {
        mysql: state.mysql,
        redis: state.redis.as_ref(),
        erp: state.erp,
        resolvers: state.entity_resolvers,
    };
    // `_apply_user_mcp_oauth_header` (`request_builder.py:2029-2036`).
    let tokens = wegent_mcp_providers::user_mcp_oauth::token_service(input.user_id, state.mysql);
    // `_inject_conditional_provider_skills` (`request_builder.py:2626`): the
    // prompt's provider keywords preload runtime Skills as `{"name",
    // "namespace": "default", "is_public": true}` after the caller's explicit
    // preloads, landing before the injected available Skill.
    let mut requested_skills: Vec<Value> = preload_skills.to_vec();
    crate::skills::inject_conditional_provider_skills(input.message, &mut requested_skills);
    // `request_builder.py:368-380`: the binding refs are collected here, before
    // `_get_bot_skills` runs; a `force_preload` ref joins the requested stage,
    // the rest join the available refs after the injected subscription Skill.
    let user_default_target_id = format!("user:{}", input.user_id);
    // Only a coordinated team needs the coding shell to decide whether
    // subscription-manager belongs in its available skills.
    let coordinate_members = team_json["spec"]["collaborationModel"] == "coordinate"
        && team_json["spec"]["members"]
            .as_array()
            .is_some_and(|members| members.len() > 1);
    let early_shell = if generation_tool || is_subscription || (device && !coordinate_members) {
        None
    } else {
        Some(resolve_shell_type(state, input, input.team.user_id).await?)
    };
    let mut available_refs = crate::skills::inject_subscription_manager_skill(
        is_subscription,
        team_json,
        early_shell
            .as_ref()
            .map(|s| s.0.as_str())
            .unwrap_or_default(),
    );
    if !connections.project_group {
        let binding_refs = crate::skills::list_user_default_skill_refs(
            state.mysql,
            input.user_id,
            &user_default_target_id,
            &binding_context,
            Some(&skill_access),
        )
        .await
        .map_err(dependency)?;
        crate::skills::route_binding_refs(binding_refs, &mut requested_skills, &mut available_refs);
    }
    let skill_build = get_bot_skills(
        state.mysql,
        &merged,
        capability_mode,
        input.user_id,
        connections.mcp_preferences,
        &tokens,
        &user_default_target_id,
        Some(&skill_access),
        input.team.user_id,
        &input.team.namespace,
        &requested_skills,
        &available_refs,
    );
    let mut skills = if let Some(caller) = state.device_caller {
        if !caller.is_active || caller.id != input.user_id || caller.user_name != input.user_name {
            return Err(FastApiError::internal());
        }
        wegent_execution_preparation::subscription::device_skill_scope(
            state.mysql.clone(),
            caller.id,
            caller.role.clone(),
            skill_build,
        )
        .await?
    } else {
        skill_build.await?
    };
    let (shell_type, base_image) = match early_shell {
        Some(shell) => shell,
        None => resolve_shell_type(state, input, input.team.user_id).await?,
    };
    // `apply_skill_generation_to_skills` (`skill_generation.py:80-99`): the
    // enriched generation value is written into the resolved skill entries.
    skill_generation::apply_skill_generation_to_skills(
        &mut skills.skills,
        input.team.user_id,
        generation.as_ref(),
        Some(input.message),
    );

    // `_append_web_runtime_guidance` (`request_builder.py:551-566`): the
    // chat entry point injects the Wegent web runtime guidance into the
    // system prompt after the shell, workspace and device are known.
    let system_prompt = if input.web_runtime_guidance && !device {
        with_web_runtime_guidance(state, input, &shell_type, &workspace, system_prompt).await
    } else {
        system_prompt
    };

    // Bot config entry (`build_agent_config_for_bot`). A bot whose inline
    // `agent_config.env` already carries `model` and `api_key` (and no forced
    // override) returns it unchanged. Every other bot calls
    // `_resolve_model_for_bot` again — the flat config above is
    // `get_model_config_for_bot`, a separate call — so the private/referenced
    // Model reads and `_find_model_with_namespace`'s caller-group lookup run
    // twice, exactly as the recorded `get_user_groups` pairs show.
    //
    // Source builds the bot config right after skills and before the knowledge
    // resolution (`request_builder.py:392-422`), so the second caller-group
    // resolution — and its ERP identity/cache reads — precedes the knowledge
    // ACL's membership checks. Keep that order: moving this after
    // `resolve_knowledge` shifts the `erp:no_profile` reads behind the
    // `erp:membership` reads and desynchronizes the recorded Redis lane.
    let bot_model_spec = if let Some(model_name) = model_name
        .as_deref()
        .filter(|_| !inline_agent_config_ready(&agent_config, force_override, override_model_name))
    {
        selected_model(state, input, model_name, &bot_spec, override_model_name)
            .await
            .map_err(|error| compilation_model_error(input, "resolve_bot_model", error))?
            .map(|model| model.json.0.get("spec").cloned().unwrap_or(Value::Null))
    } else {
        None
    };
    let built_agent_config = if let Some(runtime_model) = runtime_model.as_ref() {
        serde_json::json!({"protocol": runtime_model.get("protocol"), "apiFormat": runtime_model.get("api_format"), "env": runtime_model})
    } else {
        build_agent_config(
            &agent_config,
            force_override,
            override_model_name,
            bot_model_spec.as_ref(),
        )
    };
    // `_build_runtime_system_prompt` (`request_builder.py:2312`):
    // `get_bot_system_prompt` re-reads the bot's own Ghost by
    // (owner, kind = 'Ghost', name, namespace) instead of reusing the chain the
    // skills resolved, then appends the team member prompt.
    let bot_system_prompt = crate::ghost::bot_system_prompt(
        state.mysql,
        input.team.user_id,
        ghost_ref
            .and_then(|reference| reference.get("namespace"))
            .and_then(Value::as_str)
            .unwrap_or("default"),
        ghost_ref
            .and_then(|reference| reference.get("name"))
            .and_then(Value::as_str)
            .unwrap_or(""),
        input.team_member_prompt,
    )
    .await
    .map_err(|error| {
        tracing::error!(%error, "failed to read the bot system prompt");
        FastApiError::internal()
    })?;

    let collaboration = collaboration_model(team_json);
    let coordinate_team = include_coordinate_members && collaboration == "coordinate";
    let mut member_configs = if coordinate_team {
        coordinate::members(state, input, runtime_model.as_ref(), &shell_type).await?
    } else {
        Vec::new()
    };
    let mut member_skill_configs = Vec::with_capacity(member_configs.len());
    if crate::skills::is_coding_shell(&shell_type) {
        for member in &mut member_configs {
            let mut member_skills = crate::skills::BotSkills::default();
            crate::skills::extend_resolved_skills_from_bot_configs(
                &kinds_cache,
                std::slice::from_ref(member),
                &mut member_skills,
                connections.mcp_preferences,
                &tokens,
                input.team.user_id,
                &input.team.namespace,
            )
            .await?;
            crate::skills::sync_bot_skill_refs(member, &member_skills.skill_refs);
            member_skill_configs.push(member_skills);
        }
    }

    // `build_execution_request` (`unified.py:277-306`): persist the request's
    // knowledge-base refs before `current_contexts` is loaded, and keep the
    // in-memory Task scope refs that the selected-knowledge construction reads.
    let normalized_kb_refs =
        kb_context_creation::normalized_refs(input.knowledge_base_refs, input.knowledge_base_names);
    let knowledge_task_json = persist_request_kb_contexts(state, input, normalized_kb_refs).await?;

    // `_build_mcp_servers`: deployment-level servers first, then the bot's
    // Ghost servers (bot entries win by name). `metadata.bot[].mcp_servers`
    // keeps only the bot-level list.
    let bot_mcp_servers = ghost_mcp_servers(&merged);
    // The request-level list (the chatbot `tools`) uses the source's separate
    // `_build_mcp_servers` shape: the Ghost mapping key is the label, so a
    // config-level `name` stays a metadata-only override.
    let request_bot_mcp_servers = request_mcp_servers(&merged);
    let mut system_mcp_servers = if input.team.user_id == 0 {
        // `_is_system_agent_team`: system-owned public agents skip
        // `CHAT_MCP_SERVERS`.
        Vec::new()
    } else {
        load_system_mcp_servers()
    };
    // `_prepare_mcp_for_coding_executor` (`request_builder.py:2684`): a coding
    // shell merges the resolved Skills' MCP servers into the Bot entry and
    // normalizes them for that shell. The build defers that compilation until
    // late Skill resolution and connector authorization have fixed the final
    // tool surface. `ExecutionRequest.mcp_servers` (the `tools` list) comes
    // from the separate `_build_mcp_servers` and keeps the Ghost/deployment
    // servers.
    let leader = build_bot_config(&BotConfigInput {
        id: input.bot.id,
        name: &input.bot.name,
        shell_type: &shell_type,
        agent_config: built_agent_config,
        system_prompt: &bot_system_prompt,
        mcp_servers: bot_mcp_servers,
        plugins: merged.plugins.clone(),
        exclusive_resources: &merged.exclusive_resources,
        skills: skills
            .skills
            .iter()
            .filter_map(|skill| skill.get("name").cloned())
            .collect(),
        skill_refs: Value::Object(skills.skill_refs.clone()),
        // `list(merged.preload_skills) if ghost_skills else []`: the merged
        // Ghost chain's preload skills; empty when the chain declares none.
        preload_skills: if merged.skills.is_empty() {
            Vec::new()
        } else {
            merged.preload_skills.clone()
        },
        capability_mode,
        role: input.bot_role,
        base_image: base_image.as_deref(),
    });

    let mut bot_configs = vec![leader];
    bot_configs.append(&mut member_configs);
    // Tokens.
    let auth_token = create_scoped_task_token(
        state.auth,
        input.task_id,
        input.assistant_subtask_id,
        input.user_id,
        input.user_name,
        None,
        connections.project_group,
    )?;
    let skill_identity_token = if connections.project_group {
        String::new()
    } else {
        create_skill_identity_token(
            state.auth,
            input.user_id,
            input.user_name,
            input.task_id,
            input.assistant_subtask_id,
            // `_generate_skill_identity_token` (`request_builder.py:3410`): the
            // assistant subtask's persisted `executor_name`, with the
            // `task-…-subtask-…` fallback only when it is empty.
            input.executor_name,
        )?
    };

    if is_subscription && !auth_token.is_empty() {
        let prefix =
            wegent_backend_config::env_or_dotenv("API_PREFIX").unwrap_or_else(|| "/api".into());
        system_mcp_servers.push(
            crate::mcp_servers::subscription_server(&backend_url(), &prefix, &auth_token)
                .map_err(|_| FastApiError::internal())?,
        );
    }
    let mcp_servers = merge_mcp_servers(system_mcp_servers, request_bot_mcp_servers);

    // Connector discovery is scoped to the caller. A public Team can
    // use a different Shell with the same name from the caller's namespace.
    let caller_chat = if (is_subscription || generation_tool)
        && !auth_token.is_empty()
        && input.user_id != input.team.user_id
    {
        resolve_shell_type(state, input, input.user_id).await?.0 == "Chat"
    } else {
        shell_type == "Chat"
    };

    // Resolve the subscription catalog before recovering sessions and credentials.
    let has_local_device = execution_device_id(input.task_json, &workspace).is_some();
    if is_subscription
        && !connections.project_group
        && !auth_token.is_empty()
        && (caller_chat
            || (!has_local_device
                && crate::skills::is_coding_shell(&shell_type)
                && crate::connectors::shared_catalog(&shell_type, &collaboration, &bot_configs)))
    {
        wegent_execution_preparation::subscription::connector_apps(input.user_id)
            .await
            .map_err(dependency)?;
    }
    let system_prompt = if input.web_runtime_guidance && device {
        with_web_runtime_guidance(state, input, &shell_type, &workspace, system_prompt).await
    } else {
        system_prompt
    };
    let session_input = crate::session_context::SessionContextInput {
        task_id: input.task_id,
        // A Task the create flow may build for is owned by the request
        // user (`get_owned_active_task` / the newly inserted row).
        task_user_id: input.user_id,
        user_id: input.user_id,
        bot_configs: &bot_configs,
        task_json: input.task_json,
        executor_deleted: input.executor_deleted,
        new_session: input.new_session,
        allow_new_session_fallback: input.allow_new_session_fallback,
        subscription_owner_probe: state.task_store.subscription_owner_probe(input.task_id),
        table_templates: state.task_store.table_templates(),
        is_subscription,
    };
    let (inherited_sessions, legacy_session_bindings) =
        crate::session_context::build(state.mysql, &session_input)
            .await
            .map_err(|error| compilation_mysql_error(input, "build_session_context", &error))?;
    let legacy_session_fallback = !input.new_session
        && crate::session_context::should_start_new_session(
            &session_input,
            &inherited_sessions,
            &legacy_session_bindings,
        );
    let new_session = input.new_session || legacy_session_fallback;
    if input.allow_new_session_fallback {
        tracing::info!(
            task_id = input.task_id,
            subtask_id = input.assistant_subtask_id,
            requested_new_session = input.new_session,
            legacy_session_fallback,
            inherited_session_count = inherited_sessions.len(),
            legacy_binding_count = legacy_session_bindings.len(),
            "chat continuation session selected"
        );
    }

    let resolved_api_key = match early_key {
        Some(key) => key,
        None if generation_tool => String::new(),
        None => {
            let key = resolve_key().await?;
            model_config.insert("api_key".into(), Value::String(key.clone()));
            key
        }
    };

    // Subscription workers resolve the executor's runtime settings before
    // loading the turn's contexts. Keep the same order for proxy lookups.
    let subscription_runtime = if is_subscription && !connections.project_group && !generation_tool
    {
        crate::runtime_config::load_runtime_config(
            state.mysql,
            &model_config,
            input.user_id,
            input.user_preferences,
        )
        .await?
    } else {
        None
    };

    // Direct TaskRequestBuilder callers never enter unified chat's context
    // enrichment. The model still depends on the connector reads below.
    let (knowledge, attachment_contexts) = if generation_tool {
        (ResolvedKnowledge::empty(), Vec::new())
    } else if caller_handles_contexts {
        // Resolve task defaults and their access mode without enabling native
        // provider knowledge. The caller applies its explicit selection.
        let defaults =
            resolve_knowledge(state, input, &knowledge_task_json, "", &[], &[], &[]).await?;
        (defaults, Vec::new())
    } else {
        // Knowledge (default KBs + inherited selected-knowledge refs). The current
        // subtask's contexts are the explicit-ref input (`unified.py:306`).
        let current_contexts =
            contexts::current_contexts_by_subtask(state.mysql, input.user_subtask_id)
                .await
                .map_err(dependency)?;
        let knowledge = resolve_knowledge(
            state,
            input,
            &knowledge_task_json,
            &shell_type,
            &skills.preload_skills,
            &skills.user_selected_skills,
            &current_contexts,
        )
        .await?;
        // `_process_contexts` (`unified.py:464`): the executor attachment payload
        // is built from the user subtask's attachment contexts at this position,
        // one read per call like the source.
        let attachment_contexts =
            contexts::attachments_by_subtask(state.mysql, input.user_subtask_id)
                .await
                .map_err(dependency)?;
        (knowledge, attachment_contexts)
    };
    let attachment_contexts =
        contexts::order_attachment_contexts(attachment_contexts, input.attachment_ids);
    let attachments: Vec<Value> = attachment_contexts
        .iter()
        .map(contexts::executor_attachment_payload)
        .collect();

    let prompt = contexts::attachment_prompt(
        &attachment_contexts,
        input.message,
        input.task_id,
        &shell_type,
        &model_config,
        state.internal_chat.attachment_inject_max_chars,
    );
    let mut request = ExecutionRequest {
        task_id: input.task_id,
        // `TaskRequestBuilder.build`'s `task_title=task.json.spec.title`.
        task_title: input
            .task_json
            .pointer("/spec/title")
            .and_then(Value::as_str)
            .map(str::to_string),
        subtask_id: input.assistant_subtask_id,
        user_subtask_id: Some(input.user_subtask_id),
        team_id: input.team.id,
        team_name: input.team.name.clone(),
        team_namespace: Some(input.team.namespace.clone()),
        user: user_info,
        user_id: input.user_id,
        user_name: input.user_name.to_string(),
        // `_build_request_task_data(user)`: the enabled user-configured MCP
        // services, or `null` when the caller has none.
        task_data: connections.task_data()?,
        bot: Value::Array(bot_configs),
        mcp_servers,
        bot_name: input.bot.name.clone(),
        bot_namespace: input.bot.namespace.clone(),
        model_config: Value::Object(model_config),
        system_prompt,
        prompt,
        enable_tools: input.enable_tools,
        enable_web_search: input.enable_web_search,
        enable_deep_thinking: input.enable_deep_thinking,
        skill_names: skills
            .skills
            .iter()
            .filter_map(|skill| skill.get("name").cloned())
            .collect(),
        skill_configs: skill_configs(&skills),
        preload_skills: skills
            .preload_skills
            .iter()
            .map(|name| Value::String(name.clone()))
            .collect(),
        user_selected_skills: skills
            .user_selected_skills
            .iter()
            .map(|name| Value::String(name.clone()))
            .collect(),
        skill_refs: Value::Object(skills.skill_refs.clone()),
        preload_skill_refs: preload_skill_refs(&skills),
        auth_token,
        skill_identity_token,
        backend_url: backend_url(),
        workspace,
        request_id: input.request_id.to_string(),
        message_id: Some(input.message_id),
        is_group_chat: input.is_group_chat,
        collaboration_model: collaboration.clone(),
        mode: Some(collaboration),
        git_repo: Some(git_repo),
        git_url: Some(git_url),
        git_domain,
        git_repo_id: Some(git_repo_id),
        branch_name: Some(branch_name),
        git_auth_transport: git_identity.transport.to_string(),
        // The assistant subtask row carries `""` for both executor fields.
        executor_name: Some(input.executor_name.to_string()),
        executor_namespace: Some(input.executor_namespace.to_string()),
        // `ExecutionRequest.skip_git_clone` defaults to `False` (rendered
        // `false`, not `null`).
        skip_git_clone: Some(false),
        attachments,
        fork_runtime: crate::session_context::fork_runtime(input.task_json),
        inherited_sessions,
        legacy_session_bindings,
        new_session,
        legacy_session_fallback,
        is_subscription,
        history_limit,
        ..ExecutionRequest::default()
    };
    // Device-dispatch contract values (`ExecutionRequest.to_dict`): the Task
    // project and mode labels the device payload renders. `timezone` keeps the
    // contract default; the chat builder has no user-timezone input.
    request.device_project_id = input.task_project_id;
    request.device_task_mode = task_mode.clone();
    if !generation_tool {
        apply_knowledge(&mut request, &knowledge);
        // `unified.py:367-391`: re-resolve the provider Skill context processing
        // appended after the initial build. The post-processing builder selects
        // the subtask Bot again and re-resolves its Ghost chain, so the late
        // resolution reads live capabilities instead of the initial `merged`.
        crate::skills::resolve_request_preload_skills(
            state.mysql,
            &mut request,
            &crate::skills::late_bot_reads(
                &kinds_cache,
                input.bot_ids,
                &input.team.json.0,
                input.team.user_id,
            ),
            input.user_id,
            connections.mcp_preferences,
            &tokens,
            &skill_access,
            &input.team.namespace,
        )
        .await?;
    }
    let configured_servers = request.bot[0]["mcp_servers"].as_array().map_or(0, Vec::len);
    if !connections.project_group && (shell_type != "Chat" || caller_chat) {
        // The resolved skill lists also contain provider keyword and binding
        // preloads. Only caller picks and bound knowledge identify intent here.
        let requested_connector_skills: HashSet<_> = preload_skills
            .iter()
            .filter_map(|skill| skill.as_str().or_else(|| skill["name"].as_str()))
            .chain(knowledge.provider_skills.iter().map(String::as_str))
            .collect();
        if let Some(user) = state.device_caller
            && has_local_device
            && input.web_runtime_guidance
            && matches!(shell_type.as_str(), "Codex" | "ClaudeCode")
            && crate::connectors::allows_ambient_connectors(&request, &shell_type)
        {
            crate::connectors::device::attach(
                state.mysql,
                &mut request,
                user,
                input.message,
                &requested_connector_skills,
            )
            .await?;
        } else {
            crate::connectors::attach(
                state.mysql,
                &mut request,
                input.message,
                &requested_connector_skills,
                &merged,
                has_local_device,
                &mut member_skill_configs,
            )
            .await?;
        }
    }
    // Compile only after late Skill resolution and connector authorization
    // have established the final tool surface. Otherwise stale personal MCP
    // servers can survive in the Bot even after a connector supersedes them.
    if crate::skills::is_coding_shell(&shell_type) {
        compile_leader_servers(&mut request, configured_servers, &shell_type);
        if let Some(bots) = request.bot.as_array_mut() {
            for (member, skills) in bots.iter_mut().skip(1).zip(member_skill_configs) {
                let mut servers = member["mcp_servers"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                crate::skills::append_coding_mcp(&mut servers, &skills, &shell_type);
                member["mcp_servers"] = Value::Array(servers);
            }
        }
    }
    if coordinate_team && crate::skills::is_coding_shell(&shell_type) {
        // Follow-device Bots share the same execution principal and runtime.
        // Their grants come from this request's resolved bindings and authorized
        // connectors. Ghost capabilities are excluded when compiling that mode.
        if capability_mode == "follow_device"
            && let Some((leader, members)) = request
                .bot
                .as_array_mut()
                .and_then(|bots| bots.split_first_mut())
        {
            for member in members
                .iter_mut()
                .filter(|bot| bot["capability_mode"] == "follow_device")
            {
                for field in ["skills", "skill_refs", "mcp_servers"] {
                    member[field] = leader[field].clone();
                }
            }
        }
        coordinate::finalize_bot_grants(&mut request);
    }
    // The MCP builder decorates the completed request after connector reads.
    let resolved_api_key = if generation_tool {
        let key = resolve_key().await?;
        request.model_config["api_key"] = Value::String(key.clone());
        key
    } else {
        resolved_api_key
    };
    if !resolved_api_key.is_empty() {
        // The key belongs to the primary model unless an explicit runtime
        // override gives every team member the same model.
        let bots = if runtime_model.is_some() {
            &mut request.bot
        } else {
            &mut request.bot[0]
        };
        state
            .llm_proxy_credentials
            .replace_api_key_placeholder(bots, &resolved_api_key);
        state
            .llm_proxy_credentials
            .replace_api_key_placeholder(&mut request.model_config, &resolved_api_key);
    }
    // `apply_provider_configuration_guidance` (`request_builder.py:631`): the
    // single authoritative guide is refreshed after every Skill resolution,
    // including the request- and knowledge-scoped preloads added above.
    wegent_execution_preparation::provider_guidance::apply_provider_configuration_guidance(
        &mut request,
    );
    // `_apply_user_runtime_config` (`request_preparation.py:655`): it runs in
    // `prepare_execution_request`, after `TaskRequestBuilder.build` returned, so
    // ordinary chat resolves its runtime settings here.
    if let Some(status) = subscription_runtime {
        crate::runtime_config::attach_runtime_config(&mut request.model_config, &status);
    } else if !generation_tool && !is_subscription && !connections.project_group {
        crate::runtime_config::apply_user_runtime_config(
            state.mysql,
            &mut request.model_config,
            input.user_id,
            input.user_preferences,
        )
        .await?;
    }
    Ok(request)
}

// Source appends connector grants after the configured and skill servers.
// Resolve grants first so superseded personal skills cannot leak into the list.
fn compile_leader_servers(request: &mut ExecutionRequest, configured: usize, shell: &str) {
    let slot = &mut request.bot[0]["mcp_servers"];
    let mut servers = slot.as_array_mut().map(std::mem::take).unwrap_or_default();
    crate::skills::append_coding_mcp_before_connectors(
        &mut servers,
        &crate::skills::BotSkills {
            skills: request.skill_configs.clone(),
            ..Default::default()
        },
        shell,
        configured,
    );
    *slot = Value::Array(servers);
}
