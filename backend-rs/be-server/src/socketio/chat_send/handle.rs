// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use crate::socketio::chat_references;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_task_store::task_store_pipeline::pipeline_confirmation_payload;

/// Handle one `chat:send` event.
pub(crate) async fn handle(
    dispatch: &Arc<DispatchResources>,
    runtime: &Arc<SocketRuntime>,
    session: &ChatSession,
    socket_id: &str,
    data: Value,
) -> Result<Reply<Value>, ClientError> {
    let state = &dispatch.requests;
    let entrypoint = if data.get("client_origin").and_then(Value::as_str) == Some("wework") {
        "wework"
    } else {
        "web"
    };
    let mut observation =
        wegent_execution_completion::chat_metrics::RequestObservation::new(entrypoint);
    let mut payload = match ChatSendPayload::parse(&data) {
        Ok(payload) => payload,
        Err(error) => {
            return Ok(Reply::payload(error_ack(&format!(
                "Invalid payload: {error}"
            ))));
        }
    };
    // `_check_token_expiry` precedes every payload branch.
    if session.token_expired(chrono::Utc::now().timestamp()) {
        return Ok(Reply::payload(
            handle_token_expired(state.redis.as_ref(), runtime, socket_id).await,
        ));
    }
    let user_id = session.user_id();
    if user_id == 0 {
        return Ok(Reply::payload(error_ack("Not authenticated")));
    }
    if let Err(ack) =
        apply_artifact_node_scope(state.resource_lookup(), user_id, &mut payload).await
    {
        return Ok(Reply::payload(ack));
    }

    let turn = match persist_turn(
        state,
        &dispatch.hooks.mutations.views,
        &dispatch.hooks.responses_dispatch,
        user_id,
        session.user_name(),
        payload,
        false,
        None,
    )
    .await
    {
        Ok(turn) => turn,
        Err(ack) => return Ok(Reply::payload(ack)),
    };
    observation.accept();
    if let Err(error) =
        chat_trigger::after_commit(dispatch, &turn, user_id, session.user_name(), socket_id).await
    {
        tracing::error!(
            ?error,
            task_id = turn.task_id,
            "chat:send post-commit trigger failed"
        );
        return Ok(Reply::payload(error_ack("Internal server error")));
    }
    let ack = success_ack(
        turn.task_id,
        turn.user_subtask_id,
        turn.user_message_id,
        turn.assistant_subtask_id != 0,
    );
    runtime.emitters().join_rooms(
        CHAT_NAMESPACE,
        socket_id,
        [task_room(turn.task_id, session.is_wework())],
    )?;
    Ok(Reply::payload(ack))
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(super) async fn persist_turn(
    state: &wegent_execution_request::RequestServices,
    views: &wegent_task_views::TaskViewsState,
    responses_dispatch: &Arc<crate::responses::dispatch::ResponsesDispatch>,
    user_id: i64,
    user_name: &str,
    payload: ChatSendPayload,
    device_rest: bool,
    echo_task: Option<i64>,
) -> Result<ChatTurn, Value> {
    let references =
        match chat_references::validate(views, user_id, payload.task_id, payload.context_items())
            .await
        {
            Ok(references) => references,
            Err(message) => return Err(error_ack(message)),
        };
    let external_refs =
        match crate::responses::create::contexts::chat_external_refs(payload.context_items()) {
            Ok(refs) => refs,
            Err(message) => return Err(error_ack(message)),
        };
    let knowledge_acl = wegent_execution_knowledge::knowledge::AclContextSource::new(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
    );
    let knowledge_contexts =
        match wegent_execution_knowledge::kb_context_creation::resolve_chat_contexts(
            &knowledge_acl,
            user_id,
            payload.context_items(),
        )
        .await
        {
            Ok(contexts) => contexts,
            Err(error) => {
                tracing::warn!(?error, user_id, "chat:send invalid knowledge context");
                return Err(error_ack(
                    error.detail_message().unwrap_or("Internal server error"),
                ));
            }
        };
    let additional_skills = payload
        .additional_skills
        .as_ref()
        .map_or_else(Vec::new, |skills| {
            let normalized = crate::resource_refs::parse_requested_skill_refs(
                &skills.to_string(),
                crate::resource_refs::EmptyNamespace::UseDefault,
            );
            normalized
                .into_iter()
                .map(|reference| {
                    serde_json::to_value(reference).expect("skill references serialize")
                })
                .collect()
        });
    let now = chrono::Local::now().naive_local();
    let row_ts = row_timestamp(now);
    let crd_ts = crd_timestamp(now);
    let initial_knowledge_base_refs =
        match wegent_execution_knowledge::kb_context_creation::build_initial_task_knowledge_base_refs(
            &knowledge_acl,
            (user_id, user_name),
            payload
                .knowledge_base_id
                .filter(|_| payload.task_id.is_none()),
            &crd_ts,
        )
        .await
        {
            Ok(refs) => refs,
            Err(error) => {
                tracing::error!(
                    ?error,
                    user_id,
                    "chat:send initial knowledge binding failed"
                );
                return Err(error_ack("Internal server error"));
            }
        };

    // The Source runs `on_chat_send`'s reads, guards and
    // `prepare_execution_session` on one SQLAlchemy session, so every
    // statement below is a member of one transaction whose first statement is
    // the users-by-id read (qs148).
    let setup_started = std::time::Instant::now();
    // A continuation locks the task before allocating its next message id.
    // Read the current maximum after acquiring that lock, even if another
    // member committed a message since this transaction's first read.
    let mut transaction_options = brz_mysql::MysqlTransactionOptions::default();
    if !device_rest && payload.task_id.is_some() {
        transaction_options =
            transaction_options.with_isolation_level(brz_mysql::MysqlIsolationLevel::ReadCommitted);
    }
    let outcome = transaction_outcome::run_with_options(
        &state.mysql,
        transaction_options,
        async |transaction| {
            let sql: &mut MysqlTransactionService = transaction;
            tracing::debug!(user_id, elapsed_ms = setup_started.elapsed().as_millis(), stage = "transaction_started", "chat send setup progress");
            let mut payload = payload.clone();
            let mut scope = match if device_rest {
                device_rest::scope(&state.mysql, &state.task_store, &mut *sql, user_id, &mut payload).await
            } else { resolve_scope_on(
                &mut *sql,
                user_id,
                payload.team_id,
                payload.task_id,
                state.task_store.as_ref(),
            )
            .await }
            {
                Ok(Ok(scope)) => scope,
                Ok(Err(ack)) => return Ok(Completion::Rollback(Err(ack))),
                Err(error) => {
                    tracing::error!(%error, user_id, "chat:send scope read failed");
                    return Ok(Completion::Rollback(Err(error_ack(
                        "Internal server error",
                    ))));
                }
            };
            tracing::debug!(user_id, elapsed_ms = setup_started.elapsed().as_millis(), stage = "scope_resolved", "chat send setup progress");
            let confirming_pipeline = payload.action.as_deref() == Some("pipeline:confirm");
            if confirming_pipeline {
                let Some(task_id) = payload.task_id.filter(|_| scope.task_owner_user_id == user_id)
                else {
                    return Ok(Completion::Rollback(Err(error_ack("Task not found"))));
                };
                let row = sql.fetch_optional_row(
                    RouteKey::Task(task_id as u64),
                    &crate::task_store::task_for_update_first_statement(state.task_store.table_templates().tasks),
                    vec![StatementArg::Int(task_id)],
                ).await.map_err(|error| {
                    tracing::error!(%error, task_id, "pipeline confirmation task lock failed");
                    FastApiError::internal()
                })?;
                let Some(task_json) = row.as_ref()
                    .and_then(|row| pipeline_confirmation_payload(row, user_id))
                else {
                    return Ok(Completion::Rollback(Err(error_ack("Task not found"))));
                };
                scope.task_json = task_json;
                if scope.task_json["status"]["status"] != "PENDING_CONFIRMATION" {
                    return Ok(Completion::Rollback(Err(error_ack("Task is not awaiting confirmation"))));
                }
            }
            let team = scope.team;
            let stage = scope.task_json["spec"]["currentStage"].as_u64().unwrap_or(0) as usize;
            let pipeline = team.json.0["spec"]["collaborationModel"] == "pipeline";
            let mut new_session = false;
            let mut stage_team = None;
            if pipeline {
                let next = stage.saturating_add(usize::from(confirming_pipeline));
                let members = &team.json.0["spec"]["members"];
                let Some(member) = members.get(next) else {
                    return Ok(Completion::Rollback(Err(error_ack("Pipeline stage is unavailable"))));
                };
                stage_team = resolution::turn_team(&team.json.0,next);
                if confirming_pipeline {
                    new_session = member["botRef"] != members[stage]["botRef"];
                    payload.message = payload.message.trim().to_owned();
                    let task_id = payload.task_id.unwrap_or_default();
                    let context_mode = members[stage]["contextPassing"].as_str().unwrap_or("none");
                    if payload.message.is_empty() && context_mode != "none" {
                        payload.message = pipeline_handoff(
                            &state.task_store, sql, task_id, user_id, context_mode, scope.is_subscription,
                        ).await.map_err(|error| {
                            tracing::error!(%error, task_id, "pipeline confirmation handoff read failed");
                            FastApiError::internal()
                        })?;
                    }
                    scope.task_json["spec"]["currentStage"] = json!(next);
                    state.task_store.update_task_json_on(
                        &mut *sql, task_id, user_id,
                        &crate::json_compat::python_json_value(&scope.task_json), &row_ts,
                    ).await.map_err(|error| {
                        tracing::error!(%error, "pipeline confirmation stage update failed");
                        FastApiError::internal()
                    })?;
                }
            } else if confirming_pipeline {
                return Ok(Completion::Rollback(Err(error_ack("Stage confirmation is only available for pipeline teams"))));
            }
            let bot_team = stage_team.as_deref().unwrap_or(&team.json.0);

            // Follow-ups on a deep-research task are rejected before any
            // lookup of the interactive-form state.
            if payload.task_id.is_some() {
                match is_deep_research_protocol(state.resource_lookup(), &state.erp, &team).await {
                    Ok(true) => {
                        return Ok(Completion::Rollback(Err(error_ack(
                            "Deep Research does not support follow-up questions. \
                             Please start a new conversation.",
                        ))));
                    }
                    Ok(false) => {}
                    Err(error) => {
                        tracing::error!(%error, team_id = team.id, "chat:send protocol read failed");
                        return Ok(Completion::Rollback(Err(error_ack(
                            "Internal server error",
                        ))));
                    }
                }
            }

            let owner_user_id = if device_rest { user_id } else { scope.task_owner_user_id };

            // `resolve_chat_task_device_id` (`chat_namespace.py:1105`): the
            // persisted Task carries the validated runtime route, not the raw
            // client payload. Both Device-kind reads run on this transaction,
            // before `create_chat_task`'s savepoint, like the Source session.
            let existing_task = payload.task_id.is_some().then_some(&scope.task_json);
            let mut device_query = &mut *sql;
            let mut device_result = crate::socketio::chat_device_resolution::
                resolve_chat_task_device_id(
                    &mut device_query,
                    owner_user_id,
                    payload.device_id.as_deref(),
                    existing_task,
                    payload.project_id.unwrap_or(0),
                    &payload.client_origin,
                )
                .await;
            if device_rest && matches!(device_result, Ok(None)) && existing_task.is_none()
                && payload.device_id.as_deref().is_none_or(str::is_empty) {
                if payload.client_origin==CLIENT_ORIGIN_WEWORK {
                    let selected=device_rest::selected_device(&state.mysql, state.redis.as_ref(),user_id).await;
                    if let Some(device_id)=selected{
                        device_result=crate::socketio::chat_device_resolution::resolve_chat_task_device_id(
                            &mut device_query,user_id,Some(&device_id),None,0,CLIENT_ORIGIN_WEWORK,
                        ).await;
                    }
                }
                if matches!(device_result,Ok(None)){
                    device_result = crate::socketio::chat_device_resolution::default_local(&mut device_query,user_id).await;
                }
            }
            let resolved_device_id = match device_result {
                Ok(None) if device_rest => return Ok(Completion::Rollback(Err(error_ack("Default local device is not configured")))),
                Ok(device_id) => device_id,
                Err(crate::socketio::chat_device_resolution::DeviceResolutionError::Ambiguous) => {
                    return Ok(Completion::Rollback(Err(error_ack(&format!(
                        "409: {}",
                        crate::socketio::chat_device_resolution::AMBIGUOUS_DEVICE_MESSAGE
                    )))));
                }
                Err(crate::socketio::chat_device_resolution::DeviceResolutionError::Mysql(error)) => {
                    tracing::error!(%error, user_id, "chat:send device resolution failed");
                    return Ok(Completion::Rollback(Err(error_ack(
                        "Internal server error",
                    ))));
                }
            };

            // `get_bot_ids_from_team`: one cached reader lookup per team
            // member.
            let cache = bot_reader(&state.mysql, &state.entity_resolvers, &state.erp, state.kind_cache_redis.as_ref(), device_rest);
            if pipeline {
                crate::responses::create::request::authorize_pipeline(state.resource_lookup(), &state.auth, &state.task_store, &state.erp,user_id,&team,payload.task_id.map(|id|(id,&scope.task_json))).await?;
            }
            if pipeline && payload.task_id.is_none()
                && let Err(error) = crate::background_jobs::project::agents::readiness(state.resource_lookup(), &team, user_id, payload.force_override_bot_model.as_deref()).await
            {
                return Ok(Completion::Rollback(Err(error_ack(&error.to_string()))));
            }
            let bots = match if device_rest {
                resolution::resolve_team_bots_on(&mut *sql, &cache, team.user_id, bot_team).await
            } else {
                resolution::resolve_team_bots(&cache, team.user_id, bot_team).await
            } {
                Ok(bots) => bots,
                Err(error) => {
                    tracing::error!(%error, team_id = team.id, "chat:send bot resolution failed");
                    return Ok(Completion::Rollback(Err(error_ack(
                        "Internal server error",
                    ))));
                }
            };
            tracing::debug!(user_id, elapsed_ms = setup_started.elapsed().as_millis(), stage = "bots_resolved", "chat send setup progress");
            if bots.bot_ids.is_empty() {
                return Ok(Completion::Rollback(Err(error_ack(
                    "No valid bots found in team",
                ))));
            }

            // `prepare_execution_session` (`lifecycle.py:256-277`): with a
            // `bot_ids_override` the Source still resolves the first
            // available member Bot independently, after the id collection and
            // before the task reads. The resolved pair is carried as the
            // fallback for the device request builder.
            let first_bot = match resolve_first_available_bot(
                &cache, team.user_id, bot_team, device_rest.then_some(&mut *sql as &mut dyn RequestSql),
            )
                .await
            {
                Ok(bot) => bot,
                Err(error) => {
                    tracing::error!(
                        %error,
                        team_id = team.id,
                        "chat:send first available bot resolution failed"
                    );
                    return Ok(Completion::Rollback(Err(error_ack(
                        "Internal server error",
                    ))));
                }
            };
            let Some(first_bot) = first_bot else {
                return Ok(Completion::Rollback(Err(error_ack(
                    "No valid bots found in team",
                ))));
            };
            tracing::debug!(
                bot_name = %first_bot.name,
                bot_namespace = %first_bot.namespace,
                "chat:send first available member bot resolved"
            );

            let repository = WorkspaceRepository {
                git_url: payload.git_url.as_deref().unwrap_or(""),
                git_repo: payload.git_repo.as_deref().unwrap_or(""),
                git_repo_id: payload.git_repo_id.unwrap_or(0),
                git_domain: payload.git_domain.as_deref().unwrap_or(""),
                branch_name: payload.branch_name.as_deref().unwrap_or(""),
            };
            // A supplied whitespace-only URL still selects a Git workspace so
            // the execution request can report the missing URL.
            let git_workspace = !repository.git_url.is_empty()
                || !repository.git_repo.trim().is_empty()
                || repository.git_repo_id > 0;
            let task_id = payload.task_id.unwrap_or(0);
            let continuation = payload.task_id.map(|task_id| Continuation {
                task_id,
                is_subscription: scope.is_subscription,
                task_json: scope.task_json.clone(),
            });
            let group_history_window = if !device_rest && continuation.is_some()
                && scope.task_json.pointer("/spec/is_group_chat").and_then(Value::as_bool) == Some(true)
            {
                Some(crate::background_jobs::subscription::history::group_history_limit())
            } else {
                None
            };
            let project_id = payload.project_id.unwrap_or_default();
            // Keep the destination active through the new task's commit, ordered
            // against folder deletion's exclusive project lock.
            if continuation.is_none() && project_id != 0
                && sql.fetch_optional_row(
                    RouteKey::None,
                    "SELECT id FROM projects WHERE id = ? AND user_id = ? AND client_origin = ? AND is_active = 1 FOR SHARE",
                    vec![
                        StatementArg::Int(project_id),
                        StatementArg::Int(user_id),
                        StatementArg::Str(payload.client_origin.clone()),
                    ],
                ).await.map_err(|error| {
                    tracing::error!(%error, project_id, user_id, "chat:send project lookup failed");
                    FastApiError::internal()
                })?.is_none()
            {
                return Ok(Completion::Rollback(Err(error_ack("Project not found"))));
            }
            // Serialize attempts to consume the same pending form.
            let mut form_lock = None;
            let validated_form_answer = if !device_rest && let Some(task_id) = payload.task_id {
                let answer = payload.interactive_form_answer_map();
                if answer.is_some_and(|answer| !answer.is_empty()) {
                    match session::lock_continuable_task(
                        &mut *sql,
                        state.task_store.table_templates().tasks,
                        scope.task_route,
                        task_id,
                        owner_user_id.try_into().map_err(|_| FastApiError::internal())?,
                        scope.is_subscription && owner_user_id == user_id,
                    ).await {
                        Ok(lock) => form_lock = Some(lock),
                        Err(error) => {
                            let message = error.detail_message().unwrap_or("Task not found");
                            return Ok(Completion::Rollback(Err(error_ack(message))));
                        }
                    }
                }
                let use_candidate_query = scope.is_subscription
                    || scope.task_json.pointer("/spec/is_group_chat").and_then(Value::as_bool) == Some(true);
                match validate_interactive_form_answer_on(
                    &mut *sql,
                    state.task_store.table_templates().subtasks,
                    scope.task_route,
                    task_id,
                    answer,
                    use_candidate_query,
                )
                .await
                {
                    Ok(Ok(validated)) => validated,
                    Ok(Err(ack)) => return Ok(Completion::Rollback(Err(ack))),
                    Err(error) => {
                        tracing::error!(%error, task_id, "chat:send form state read failed");
                        return Ok(Completion::Rollback(Err(error_ack(
                            "Internal server error",
                        ))));
                    }
                }
            } else {
                false
            };

            let should_trigger_ai = confirming_pipeline || match payload.trigger_reply(
                &scope.task_json, &team.name, echo_task, validated_form_answer,
            ) {
                Ok(trigger) => trigger,
                Err(ack) => return Ok(Completion::Rollback(Err(ack))),
            };

            let generation = payload.generation_options();
            let user_result = payload.user_result(generation.as_ref(), echo_task);
            let initial = if device_rest && continuation.is_none() {
                Some(session::InitialSession::new(should_trigger_ai).await.map_err(|_| FastApiError::internal())?)
            } else {
                None
            };
            let input = SetupChatSessionInput {
                user_id,
                owner_user_id: owner_user_id.try_into().map_err(|_| FastApiError::internal())?,
                continuation,
                pipeline,
                history_window: None,
                deferred_history_limit: group_history_window,
                form_lock,
                team_id: team.id,
                bot_ids: &bots.bot_ids,
                create_assistant: should_trigger_ai,
                model_override_type: payload.force_override_bot_model_type.as_deref(),
                model_options: payload.model_options.as_ref(),
                input_text: &payload.message,
                user_result: user_result.as_ref(),
                additional_skills: &additional_skills,
                crd: TaskCrdInput {
                    knowledge_base_refs: &initial_knowledge_base_refs,
                    task_id,
                    team_name: &team.name,
                    team_namespace: &team.namespace,
                    team_user_id: team.user_id,
                    message: &payload.message,
                    title: payload.title.as_deref(),
                    task_type: Some(payload.effective_task_type()),
                    source: CHAT_SHELL_SOURCE,
                    project_id,
                    api_key_name: None,
                    model_id: payload.force_override_bot_model.as_deref(),
                    force_override_bot_model: payload.force_override_bot_model.is_some(),
                    is_group_chat: payload.is_group_chat,
                    is_api_call: false,
                    auto_delete_executor: None,
                    omit_mcp_binary_output: false,
                    device_id: resolved_device_id.as_deref(),
                    git_workspace,
                    created_at: initial.as_ref().map_or(&crd_ts, |v| &v.crd_created),
                    updated_at: initial.as_ref().map_or(&crd_ts, |v| &v.crd_updated),
                },
                repository,
                client_origin: &payload.client_origin,
                project_id,
                // The `tasks.updated_at` column binds SQLAlchemy's
                // `datetime.now()` (space-separated), while the CRD's
                // `status.updatedAt` keeps the `isoformat()` "T" shape
                // (`input.crd.updated_at`). The OpenAPI create path passes
                // the row shape here for the same reason.
                created_at: initial.as_ref().map_or(&row_ts, |v| &v.created),
                updated_at: initial.as_ref().map_or(&row_ts, |v| &v.updated),
                completed_at: initial.as_ref().map_or(&row_ts, |v| &v.user_completed),
            };
            let setup_result = match initial.as_ref() {
                Some(values) => session::setup_with_writes(
                    state.task_store.as_ref(), &mut *sql, &input, &values.writes()
                ).await,
                None => session::setup_chat_session(state.task_store.as_ref(), &mut *sql, &input).await,
            };
            let mut setup = match setup_result {
                    Ok(setup) => setup,
                    Err(error) => {
                        tracing::error!(
                            ?error,
                            user_id,
                            task_id,
                            "chat:send session setup failed"
                        );
                        return Ok(Completion::Rollback(Err(error_ack(&format!(
                            "{error:?}"
                        )))));
                    }
                };

            tracing::debug!(user_id, elapsed_ms = setup_started.elapsed().as_millis(), stage = "session_created", "chat send setup progress");
            let attachment_ids = payload
                .attachment_ids
                .as_ref()
                .filter(|ids| !ids.is_empty())
                .cloned()
                .unwrap_or_else(|| payload.attachment_id.into_iter().collect());
            if !attachment_ids.is_empty() {
                let invalid = crate::responses::create::contexts::link_chat_attachments(
                    &mut *sql,
                    user_id,
                    setup.user_subtask_id,
                    attachment_ids,
                    setup.task_id,
                    state.task_store.table_templates().subtasks,
                )
                 .await
                .map_err(|error| {
                    tracing::error!(%error, user_id, "chat:send attachment link failed");
                    FastApiError::internal()
                })?;
                if !invalid.is_empty() {
                    return Ok(Completion::Rollback(Err(error_ack(&format!(
                        "Invalid or unauthorized attachment IDs: {invalid:?}"
                    )))));
                }
            }

            if !knowledge_contexts.is_empty() {
                setup.task_json = wegent_execution_knowledge::kb_context_creation::link_chat_contexts(
                    &mut *sql, state.task_store.as_ref(), (setup.task_id, setup.user_subtask_id),
                    (user_id, user_name), scope.task_owner_user_id, &row_ts,
                    &knowledge_contexts,
                ).await.map_err(|error| {
                    tracing::error!(%error, user_id, "chat:send knowledge context link failed");
                    FastApiError::internal()
                })?;
            }

            if !external_refs.is_empty() {
                crate::responses::create::contexts::link_chat_external_refs(
                    &mut *sql,
                    state.task_store.as_ref(),
                    (setup.task_id, setup.user_subtask_id, &mut setup.task_json),
                    user_id,
                    scope.task_owner_user_id,
                    &row_ts,
                    &external_refs,
                )
                .await
                .map_err(|error| {
                    tracing::error!(%error, user_id, "chat:send external context link failed");
                    FastApiError::internal()
                })?;
            }

            chat_references::link(&mut *sql, user_id, setup.user_subtask_id, &references)
                .await
                .map_err(|error| {
                    tracing::error!(%error, user_id, "chat:send conversation link failed");
                    FastApiError::internal()
                })?;

            // `initialize_redis_chat_history` inputs: the task's pre-existing
            // subtasks (`create_task_and_subtasks` reads them before the
            // session). The cache check/write runs after the commit.
            fn existing_column<T: brz_mysql::FromMysqlCol>(
                row: &brz_mysql::MysqlRow,
                name: &str,
            ) -> Option<T> {
                row.get_at(crate::task_store_statements::subtask_column_index(name)?)
                    .ok()
                    .flatten()
            }
            let existing_history = setup
                .existing_subtasks
                .iter()
                .filter_map(|row| {
                    Some((
                        existing_column::<i64>(row, "message_id")?,
                        existing_column::<String>(row, "status")?,
                        existing_column::<String>(row, "role")?,
                        existing_column::<String>(row, "prompt").unwrap_or_default(),
                        existing_column::<brz_mysql::Json<Value>>(row, "result")
                            .map(|json| json.0)
                            .unwrap_or(Value::Null),
                    ))
                })
                .collect::<Vec<_>>();
            // The same rows' primary keys for `build_context_messages`'
            // candidate set (`memory.utils:207-217`: `COMPLETED` `USER` /
            // `ASSISTANT`, newest `context_limit - 1`), in message order: the
            // post-commit memory block reloads each row by `subtask.id`
            // (`f084b6fc` qs173-175), never by the `message_id` above.
            let group_history = group_history_window.is_some();
            let deferred_cache = group_history_window
                .filter(|_| {
                    !scope.is_subscription
                        && !crate::responses::create::subscription_window::is_subscription(&setup.task_json)
                })
                .map(|limit| (scope.task_owner_user_id, limit));
            let memory_rows = setup
                .existing_subtasks
                .iter()
                .filter_map(|row| {
                    Some((
                        existing_column::<i64>(row, "id")?,
                        existing_column::<String>(row, "status")?,
                        existing_column::<String>(row, "role")?,
                    ))
                })
                .collect::<Vec<_>>();
            let existing_subtask_ids = memory_history_ids(
                &memory_rows,
                crate::responses::create::memory_context::context_limit(),
            );

            // The ACK is returned before `chat:start`; the broadcast and the
            // AI trigger run after the commit on the persisted turn.
            let created_git_repository =
                (setup.workspace_id != 0 && git_workspace).then(|| input.repository.to_json());
            let turn = ChatTurn {
                device_bot: device_rest.then(|| Arc::new(first_bot)),
                task_id: setup.task_id,
                task_owner_user_id: owner_user_id,
                is_subscription: scope.is_subscription,
                user_subtask_id: setup.user_subtask_id,
                assistant_subtask_id: setup.assistant_subtask_id,
                user_message_id: setup.user_message_id,
                assistant_message_id: setup.assistant_message_id,
                team_id: team.id,
                bot_ids: bots.bot_ids.clone(),
                new_session,
                allow_new_session_fallback: payload.task_id.is_some() && !confirming_pipeline,
                message: payload.message.clone(),
                interactive_form_answer: payload.interactive_form_answer.clone(),
                additional_skills: additional_skills.clone(),
                options: chat_trigger::ChatTurnOptions {
                    enable_deep_thinking: payload.enable_deep_thinking,
                    enable_web_search: payload.enable_web_search,
                    enable_clarification: payload.enable_clarification,
                    model_options: payload.model_options.clone(),
                    generation,
                },
                is_group_chat: setup
                    .task_json
                    .pointer("/spec/is_group_chat")
                    .and_then(Value::as_bool)
                    .unwrap_or(payload.is_group_chat),
                project_id: setup.raw_project_id.unwrap_or(0),
                client_origin: payload.client_origin.clone(),
                device_id: resolved_device_id.clone(),
                task_json: setup.task_json.clone(),
                created_git_repository,
                executor_name: setup.assistant_executor_name.clone(),
                executor_namespace: setup.assistant_executor_namespace.clone(),
                assistant_created_at: setup.assistant_created_at,
                existing_history,
                existing_subtask_ids,
                has_conversation_references: !references.is_empty(),
                // Filled by the post-commit refresh pair before the ACK.
                user_created_at: String::new(),
            };
            // Releasing the subtask savepoint publishes insert metrics before
            // the enclosing session commits, using the captured database row.
            if device_rest && turn.assistant_subtask_id != 0
                && let (Some(redis), Some(created)) = (state.redis.as_ref(), turn.assistant_created_at)
                && let Err(error) = crate::task_run_metrics::record_inserted_assistant_subtask(
                    redis, turn.assistant_subtask_id, created
                ).await
            {
                tracing::warn!(%error, "device chat insert metrics failed");
            }
            Ok(Completion::Commit(Ok((turn, group_history, deferred_cache))))
        },
        FastApiError::internal,
    )
    .await;

    match outcome {
        Ok(Ok((turn, group_history, deferred_cache))) => {
            // Source's two post-commit refresh pairs, each at its own commit
            // point and in its own order:
            //  * `lifecycle.py:421-429` (`prepare_execution_session`):
            //    refresh(task) [e06 106], refresh(user_subtask) [107],
            //    refresh(assistant_subtask) [108];
            //  * `task_manager.py:849-855` (`create_task_and_subtasks`):
            //    refresh(task) [f084 170], refresh(assistant_subtask) [171].
            // All of them run on the handler's admitted path before the ACK: a
            // spawned trigger has no admitted slot, so a read moved there
            // hangs and gates the START behind the whole trigger build. One
            // refresh can only claim one recorded occurrence, so the pairs are
            // not merged.
            match refresh_task_from_writer(&state.mysql, &state.task_store, turn.task_id, user_id)
                .await
            {
                Ok(Some(_)) => {}
                Ok(None) => {
                    tracing::error!(
                        task_id = turn.task_id,
                        "chat:send task refresh lost the row"
                    );
                    return Err(error_ack("Internal server error"));
                }
                Err(error) => {
                    tracing::error!(%error, task_id = turn.task_id, "chat:send task refresh failed");
                    return Err(error_ack("Internal server error"));
                }
            }
            let user_row = match refresh_subtask_from_writer(
                &state.mysql,
                &state.task_store,
                turn.task_id,
                turn.user_subtask_id,
            )
            .await
            {
                Ok(Some(row)) => row,
                Ok(None) => {
                    tracing::error!(
                        task_id = turn.task_id,
                        subtask_id = turn.user_subtask_id,
                        "chat:send user subtask refresh lost the row"
                    );
                    return Err(error_ack("Internal server error"));
                }
                Err(error) => {
                    tracing::error!(
                        %error,
                        task_id = turn.task_id,
                        subtask_id = turn.user_subtask_id,
                        "chat:send user subtask refresh failed"
                    );
                    return Err(error_ack("Internal server error"));
                }
            };
            // `user_subtask.created_at` feeds `_broadcast_user_message`; the
            // Source never substitutes the process clock for a persisted row.
            let Some(user_created_at) =
                chat_trigger::subtask_created_at(&user_row).map(chat_trigger::iso_datetime)
            else {
                tracing::error!(
                    task_id = turn.task_id,
                    subtask_id = turn.user_subtask_id,
                    "chat:send could not decode the user subtask created_at"
                );
                return Err(error_ack("Internal server error"));
            };
            if turn.assistant_subtask_id != 0 {
                match refresh_subtask_from_writer(
                    &state.mysql,
                    &state.task_store,
                    turn.task_id,
                    turn.assistant_subtask_id,
                )
                .await
                {
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        tracing::error!(
                            task_id = turn.task_id,
                            subtask_id = turn.assistant_subtask_id,
                            "chat:send assistant refresh lost the row"
                        );
                        return Err(error_ack("Internal server error"));
                    }
                    Err(error) => {
                        tracing::error!(
                            %error,
                            task_id = turn.task_id,
                            subtask_id = turn.assistant_subtask_id,
                            "chat:send assistant refresh failed"
                        );
                        return Err(error_ack("Internal server error"));
                    }
                }
            }
            // `create_task_and_subtasks`' second commit point.
            match refresh_task_from_writer(&state.mysql, &state.task_store, turn.task_id, user_id)
                .await
            {
                Ok(Some(_)) => {}
                Ok(None) => {
                    tracing::error!(
                        task_id = turn.task_id,
                        "chat:send second task refresh lost the row"
                    );
                    return Err(error_ack("Internal server error"));
                }
                Err(error) => {
                    tracing::error!(
                        %error,
                        task_id = turn.task_id,
                        "chat:send second task refresh failed"
                    );
                    return Err(error_ack("Internal server error"));
                }
            }
            if turn.assistant_subtask_id != 0 {
                match refresh_subtask_from_writer(
                    &state.mysql,
                    &state.task_store,
                    turn.task_id,
                    turn.assistant_subtask_id,
                )
                .await
                {
                    Ok(Some(_)) => {}
                    Ok(None) => {
                        tracing::error!(
                            task_id = turn.task_id,
                            subtask_id = turn.assistant_subtask_id,
                            "chat:send second assistant refresh lost the row"
                        );
                        return Err(error_ack("Internal server error"));
                    }
                    Err(error) => {
                        tracing::error!(
                            %error,
                            task_id = turn.task_id,
                            subtask_id = turn.assistant_subtask_id,
                            "chat:send second assistant refresh failed"
                        );
                        return Err(error_ack("Internal server error"));
                    }
                }
            }
            // `task_manager.py:857-905`: `is_memory_enabled_for_user(user)` is
            // the first access to the commit-expired `user.preferences`, so
            // SQLAlchemy reloads the user through the labeled ORM projection
            // (`f084b6fc` qs172, no `LIMIT`). The fresh row's preferences — not
            // the pre-commit instance — drive the memory decision.
            // Socket group continuations have no memory consumer here. A
            // discarded lookup must not fail a message after it commits.
            let memory_enabled = if group_history {
                false
            } else {
                let memory_user = match crate::user_reader::get_by_id_refresh(&state.mysql, user_id)
                    .await
                {
                    Ok(Some(user)) => user,
                    Ok(None) => {
                        tracing::error!(user_id, "chat:send memory user refresh lost the row");
                        return Err(error_ack("Internal server error"));
                    }
                    Err(error) => {
                        tracing::error!(%error, user_id, "chat:send memory user refresh failed");
                        return Err(error_ack("Internal server error"));
                    }
                };
                is_memory_enabled_for_user(&memory_user.preferences)
            };
            if memory_enabled {
                // `create_task_and_subtasks`' post-commit memory block
                // (`task_manager.py:857-905`): `build_context_messages` reads
                // `user_subtask.prompt` and every pre-existing subtask's fields
                // after the commit expired those instances, so SQLAlchemy reloads
                // each row through the ORM projection (`f084b6fc` qs173-175:
                // user subtask, then the existing rows in message order).
                let memory_tables = match state.task_store.message_edit_tables(turn.task_id).await {
                    Ok(tables) => tables,
                    Err(error) => {
                        tracing::error!(%error, task_id = turn.task_id, "chat:send memory table lookup failed");
                        return Err(error_ack("Internal server error"));
                    }
                };
                let memory_statement =
                    crate::task_store_statements::subtask_by_id_labeled_refresh_statement(
                        &memory_tables.subtasks,
                    );
                let memory_ids =
                    memory_reload_ids(turn.user_subtask_id, &turn.existing_subtask_ids);
                let mut history = Vec::new();
                for subtask_id in memory_ids {
                    let (statement, args) =
                        { (&memory_statement, vec![StatementArg::Int(subtask_id)]) };
                    match state
                        .mysql
                        .with_transaction(async |tx| {
                            fetch_optional_as::<brz_mysql::MysqlRow>(
                                tx,
                                RouteKey::None,
                                statement,
                                args,
                            )
                            .await
                        })
                        .await
                    {
                        Ok(Some(row)) => {
                            if device_rest && subtask_id != turn.user_subtask_id {
                                history.push(row);
                            }
                        }
                        Ok(None) => {
                            tracing::error!(
                                task_id = turn.task_id,
                                subtask_id,
                                "chat:send memory subtask reload lost the row"
                            );
                            return Err(error_ack("Internal server error"));
                        }
                        Err(error) => {
                            tracing::error!(
                                %error,
                                task_id = turn.task_id,
                                subtask_id,
                                "chat:send memory subtask reload failed"
                            );
                            return Err(error_ack("Internal server error"));
                        }
                    }
                }
                if device_rest {
                    device_rest::save_memory(
                        &state.mysql,
                        responses_dispatch,
                        &turn,
                        user_id,
                        user_name,
                        &history,
                    )
                    .await
                    .map_err(|error| {
                        tracing::error!(%error, "device chat memory preparation failed");
                        error_ack("Internal server error")
                    })?;
                }
            }
            let mut turn = ChatTurn {
                user_created_at,
                ..turn
            };
            // `TaskRunMetricHooks._after_commit` for the paired insert: the
            // run totals are recorded after the setup transaction commits and
            // before the turn is broadcast or triggered.
            if !device_rest && turn.assistant_subtask_id != 0 {
                crate::responses::create::publish_inserted_assistant_subtask_metrics(
                    state.redis.as_ref(),
                    &state.task_store,
                    turn.task_id,
                    turn.assistant_subtask_id,
                    turn.assistant_created_at,
                )
                .await;
            }
            // `initialize_redis_chat_history`: a reused Task with history but an
            // empty cache rebuilds it before the turn is broadcast/triggered.
            let history_result = if let Some((owner, limit)) = deferred_cache {
                crate::background_jobs::subscription::history::initialize_group_turn(
                    &state.mysql,
                    state.redis.as_ref(),
                    &state.task_store,
                    turn.task_id,
                    owner,
                    turn.user_message_id,
                    limit,
                )
                .await
            } else if let Some(redis) = state.redis.as_ref() {
                crate::background_jobs::subscription::history::initialize_from_subtasks(
                    redis,
                    turn.task_id,
                    std::mem::take(&mut turn.existing_history),
                )
                .await
            } else {
                Ok(())
            };
            if let Err(error) = history_result {
                tracing::warn!(%error, task_id = turn.task_id, "chat history init failed");
            }
            Ok(turn)
        }
        Ok(Err(ack)) => Err(ack),
        Err(error) => {
            tracing::error!(?error, user_id, "chat:send transaction failed");
            Err(error_ack("Internal server error"))
        }
    }
}

/// Device chat uses the deployment's invalidated Kind cache. A general
/// Redis connection alone does not establish that invalidation contract.
pub(super) fn bot_reader<'a>(
    mysql: &'a MysqlService,
    resolvers: &'a EntityResolvers,
    erp: &'a Arc<dyn ErpProvider + Send + Sync>,
    kind_cache_redis: Option<&'a RedisService>,
    device_rest: bool,
) -> crate::task_skills::kinds::KindCacheStore<'a, MysqlService> {
    let mut cache = crate::task_skills::kinds::KindCacheStore::new(
        mysql,
        kind_cache_redis,
        erp.as_ref(),
        resolvers,
    );
    cache.use_kind_cache = device_rest && kind_cache_redis.is_some();
    cache
}
