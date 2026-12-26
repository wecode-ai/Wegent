// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/v1/responses` create handler
//! (`app/api/endpoints/openapi_responses.py:create_response`).
//!
//! The handler authenticates, applies the `RATE_LIMIT_CREATE_RESPONSE`
//! fixed-window limit, parses the body, resolves the team/bots/model, creates
//! the task/workspace/subtasks ([`setup_chat_session`]), and hands the
//! post-resolution dispatch to the seam ([`super::seam::dispatch_create`]).
use brz_http_server::StatusCode;

use crate::http_compat::FastApiError;
use crate::responses::auth::{CurrentUser, DeferredResponsesUser, ResponsesUser};
use crate::responses::rate_limit::{self, RateLimit};
use crate::state::AppState;
use crate::task_creation::{TaskCrdInput, WorkspaceRepository};
use crate::transaction_outcome::Completion;

use super::memory_context;
use super::model::parse_model_string;
use super::model_selection;
use super::resolution::{kinds_row, resolve_team_bots_on};
use super::schema::{ResponseCreateInput, extract_input_text, parse_wegent_tools};
use super::seam::{self, DispatchInput};
use super::session::{ChatSessionSetup, SetupChatSessionInput, setup_chat_session_with_labels};
use crate::task_skills::kinds::KindCacheStore;
use wegent_execution_preparation::kind_reload::reload_team;
use wegent_responses_api::CreateResponse;

pub(crate) async fn create_response(
    state: &AppState,
    request: wegent_responses_api::CreateRequest<'_>,
) -> Result<wegent_responses_api::CreateResponse, FastApiError> {
    let wegent_responses_api::CreateRequest {
        principal,
        body,
        limit,
        limit_key,
        request_id,
        auto_delete_executor,
    } = request;
    // `openapi_responses.py:498-500`: a Wework request never reaches the
    // Wegent `namespace#team_name` model parse.
    if super::wework::is_wework_request(&body) {
        return super::wework::create_response(
            state, principal, body, limit, &limit_key, request_id,
        )
        .await;
    }
    let mut observation = wegent_execution_completion::chat_metrics::RequestObservation::new("api");
    let input: ResponseCreateInput = serde_json::from_value(body).map_err(invalid_body)?;
    create_response_flow(
        state,
        principal,
        input,
        limit,
        &limit_key,
        request_id,
        auto_delete_executor,
        &mut observation,
    )
    .await
}

/// `slowapi`'s `RateLimitExceeded` response body.
fn rate_limit_exceeded(limit: RateLimit) -> FastApiError {
    FastApiError::json_body(
        StatusCode::TOO_MANY_REQUESTS,
        serde_json::json!({
            "error": format!(
                "Rate limit exceeded: {} per {} {}",
                limit.amount, limit.multiples, limit.granularity
            )
        }),
    )
}

/// The endpoint body's opening gate, in Source order (`openapi_responses.py`):
/// the `@limiter.limit` wrapper rejects the request before the endpoint body
/// runs, so an over-limit request is a 429 even when its
/// `auto_delete_executor` header is invalid. Only the requests that pass the
/// limiter reach `_normalize_auto_delete_executor_header`'s 400.
fn endpoint_gate(
    rate_limited: bool,
    limit: RateLimit,
    raw_auto_delete_executor: Option<&str>,
) -> Result<Option<String>, FastApiError> {
    if rate_limited {
        return Err(rate_limit_exceeded(limit));
    }
    normalize_auto_delete_executor(raw_auto_delete_executor)
}

/// The deferred `api_keys` refresh outcome for one create request.
///
/// `None` for the key id means JWT / task-token authentication, which has no
/// row to refresh and proceeds with no `api_key_name`. An id whose row is gone
/// is Source's `ObjectDeletedError`: FastAPI's generic handler renders it as
/// `500 {"error_code": 500, "detail": "Internal server error"}`
/// (`app/core/exceptions.py:113-121`).
fn deferred_api_key_name(
    api_key_id: Option<i64>,
    reloaded: Option<crate::responses::auth::ApiKeyReloadRow>,
) -> Result<Option<String>, FastApiError> {
    match (api_key_id, reloaded) {
        (None, _) => Ok(None),
        (Some(_), Some(row)) => Ok(Some(row.name)),
        (Some(api_key_id), None) => {
            // The row is gone for a key that just authenticated. The status and
            // body stay Source's generic 500, but the cause is invisible on the
            // wire, so the id has to reach the log.
            tracing::error!(
                api_key_id,
                "deferred api_keys reload found no row for the authenticated key"
            );
            Err(FastApiError::unhandled())
        }
    }
}

/// The handler's deferred-refresh step: reload only when an API key
/// authenticated the request, then apply [`deferred_api_key_name`]. This is the
/// exact code path `create_response_flow` runs, so a test that calls it covers
/// the handler's decision rather than the pure helper alone.
async fn deferred_api_key_name_for(
    sql: &mut dyn crate::request_sql::RequestSql,
    api_key_id: Option<i64>,
) -> brz_mysql::MysqlResult<Result<Option<String>, FastApiError>> {
    let reloaded = match api_key_id {
        Some(id) => crate::responses::auth::reload_api_key_on(sql, id).await?,
        None => None,
    };
    Ok(deferred_api_key_name(api_key_id, reloaded))
}

/// The handler's authentication step on the request transaction.
///
/// The recorded session reads `api_keys` (the post-commit refresh) and then the
/// authenticating user's `users` row before any business statement, so an
/// API-key principal resolves both here instead of on a pooled connection. A
/// rejection ends the transaction before anything writes.
pub(super) async fn resolve_principal_on(
    user_reader: &dyn crate::user_reader::UserByIdReader,
    sql: &mut dyn crate::request_sql::RequestSql,
    principal: DeferredResponsesUser,
) -> Result<(ResponsesUser, Option<String>), FastApiError> {
    match principal {
        DeferredResponsesUser::Resolved(user) => {
            let api_key_name = deferred_api_key_name_for(sql, user.api_key_id)
                .await
                .map_err(dependency)??;
            Ok((user, api_key_name))
        }
        DeferredResponsesUser::Deferred {
            key,
            rate_limit_key,
        } => {
            let api_key_id = key.api_key_id;
            let api_key_name = deferred_api_key_name_for(sql, Some(api_key_id))
                .await
                .map_err(dependency)??;
            let user = crate::responses::auth::resolve_authenticated_key_on(user_reader, sql, key)
                .await
                .map_err(crate::responses::auth::deferred_auth_error)?;
            Ok((
                ResponsesUser {
                    api_key_id: Some(api_key_id),
                    user,
                    rate_limit_key,
                },
                api_key_name,
            ))
        }
    }
}

/// The team/model/source-group/session state one create request resolves on its
/// single request transaction.
struct PreparedCreate {
    user: ResponsesUser,
    team: crate::responses::create::resolution::KindRow,
    bot: crate::responses::create::resolution::KindRow,
    marketplace_execution: bool,
    bot_ids: Vec<i64>,
    model_type: Option<String>,
    project_id: i64,
    device_id: Option<String>,
    /// `pipeline:confirm` switched to a stage with a different bot, so the
    /// dispatched turn starts a new session.
    new_session: bool,
    setup: ChatSessionSetup,
}

/// Resolve the create scope on the caller's request transaction: the cached
/// team keepers, the Model read (qs17), the cached team-bot reads, the
/// source-group lock (qs18) and `setup_chat_session` (qs19-22/30-34).
#[allow(clippy::too_many_arguments)]
async fn resolve_create_scope(
    state: &AppState,
    user: ResponsesUser,
    input: &ResponseCreateInput,
    model: &crate::responses::create::model::ModelString,
    transaction: &mut brz_mysql::MysqlTransactionService,
    api_key_name: Option<&str>,
    personal_key: bool,
    input_text: &mut String,
    row_timestamp: &str,
    crd_timestamp: &str,
    auto_delete_executor: Option<&str>,
    pipeline_confirm: bool,
) -> Result<PreparedCreate, FastApiError> {
    let user_id = i64::from(user.id);
    // `openapi_responses.py:522-547`: a `previous_response_id` follow-up
    // resolves the recorded Task on the request session before the team and
    // model reads (`:565`), so the lookup precedes `resolve_team_on`.
    let mut continuation = match input.previous_response_id.as_deref() {
        Some(previous) => {
            let resolved = super::continuation::resolve(
                state.task_store.as_ref(),
                &mut *transaction,
                previous,
                user.id,
                crd_timestamp,
            )
            .await;
            match resolved {
                Ok(value) => value,
                // A confirmation must name a resolvable pipeline Task; the
                // ordinary follow-up's `404` becomes this action's `400`.
                Err(error) if pipeline_confirm && error.status() == StatusCode::NOT_FOUND => {
                    return Err(FastApiError::detail(
                        StatusCode::BAD_REQUEST,
                        "Pipeline task not found",
                    ));
                }
                Err(error) => return Err(error),
            }
        }
        None => None,
    };
    if pipeline_confirm && continuation.is_none() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "previous_response_id must reference a pipeline task",
        ));
    }
    let team = {
        let mysql = wegent_backend_persistence::transaction_view::TransactionView::new(
            transaction,
            &state.mysql,
        );
        let kinds = KindCacheStore::new(
            &mysql,
            state.redis.as_ref(),
            state.erp.as_ref(),
            &state.entity_resolvers,
        );
        match continuation
            .as_ref()
            .and_then(|previous| super::marketplace::bound_team_id(&previous.task_json))
        {
            Some(id) => kinds.resolve_bound_team_on(&mut &mysql, user_id, id).await,
            None => {
                kinds
                    .resolve_team_on(&mut &mysql, user_id, &model.namespace, &model.team_name)
                    .await
            }
        }
    }
    .map_err(dependency)?;
    let (team, marketplace_execution) = super::marketplace::resolve(
        transaction,
        &state.mysql,
        model,
        team.map(kinds_row),
        continuation.as_ref().map(|previous| &previous.task_json),
        personal_key,
    )
    .await?;

    let device_id = super::device::resolve(
        &mut &mut *transaction,
        user_id,
        input
            .execution
            .as_ref()
            .and_then(|execution| execution.device_id()),
        continuation
            .as_ref()
            .map(|continuation| &continuation.task_json),
    )
    .await?;

    if let Some(previous) = &continuation {
        if previous.task_json["spec"]["currentStage"].is_number()
            && (previous.task_json["spec"]["teamRef"]["name"] != team.name
                || previous.task_json["spec"]["teamRef"]["namespace"] != team.namespace
                || previous.task_json["spec"]["teamRef"]["user_id"] != team.user_id)
        {
            return Err(FastApiError::detail(
                StatusCode::FORBIDDEN,
                "Pipeline Team binding changed",
            ));
        }
    } else if team.json.0["spec"]["collaborationModel"] == "pipeline" {
        let mysql = wegent_backend_persistence::transaction_view::TransactionView::new(
            transaction,
            &state.mysql,
        );
        crate::background_jobs::project::agents::readiness_on(
            state,
            &mysql,
            &team,
            user_id,
            model.model_id.as_deref(),
        )
        .await
        .map_err(|error| FastApiError::detail(StatusCode::BAD_REQUEST, error.to_string()))?;
    }

    // `pipeline:confirm`: advance the recorded Task one stage before the turn
    // is prepared, so session setup and dispatch target the next stage's
    // member. The transition, its `PENDING_CONFIRMATION` gate and the handoff
    // prompt mirror the Socket.IO confirmation (`chat_send.rs`).
    let mut new_session = false;
    if pipeline_confirm {
        let continuation = continuation
            .as_mut()
            .expect("pipeline:confirm requires a resolved continuation");
        // Run the managed-task authorization before the stage is committed, so
        // a rejected turn never leaves `currentStage` advanced. The later
        // `build_execution_request` check still covers permission changes.
        super::request::authorize_pipeline_with_admission(
            state,
            user_id,
            &team,
            Some((continuation.task_id, &continuation.task_json)),
            marketplace_execution
                || super::marketplace::bound_team_id(&continuation.task_json).is_some(),
        )
        .await?;
        new_session = super::pipeline_confirm::advance(
            state,
            transaction,
            continuation,
            &team.json.0,
            user_id,
            input_text,
            row_timestamp,
        )
        .await?;
    }

    let kinds_cache = KindCacheStore::new(
        &state.mysql,
        state.redis.as_ref(),
        state.erp.as_ref(),
        &state.entity_resolvers,
    );
    // `create_response`'s model selection (`openapi_responses.py:594-672`)
    // runs before the task is created: an explicit `model_id` resolves that
    // Model, and without one every team member's Bot is read and validated.
    let model_type = model_selection::resolve_model_selection_on(
        &kinds_cache,
        &mut *transaction,
        user_id,
        &model.namespace,
        &model.team_name,
        team.user_id,
        &team.json.0,
        model.model_id.as_deref(),
    )
    .await?;
    let task_type = model_selection::model_task_type(model_type.as_deref());

    // `get_bot_ids_from_team`: one `kindReader` read per member.
    let stage = continuation
        .as_ref()
        .and_then(|previous| previous.task_json["spec"]["currentStage"].as_u64())
        .unwrap_or(0);
    let turn_team =
        super::resolution::turn_team(&team.json.0, stage as usize).ok_or_else(|| {
            FastApiError::detail(StatusCode::BAD_REQUEST, "Pipeline stage unavailable")
        })?;
    let bots = resolve_team_bots_on(&mut *transaction, &kinds_cache, team.user_id, &turn_team)
        .await
        .map_err(dependency)?;
    if bots.bot_ids.is_empty() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "No valid bots found in team",
        ));
    }

    // The first team-member bot row (`_get_first_bot`): the same cached
    // `kindReader` read.
    let bot = kinds_cache
        .get_by_name_and_namespace_row_on(
            &mut *transaction,
            team.user_id,
            "Bot",
            &bots.first_bot_namespace,
            &bots.first_bot_name,
        )
        .await
        .map_err(dependency)?;
    let Some(bot) = bot.map(kinds_row) else {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "No valid bots found in team",
        ));
    };

    // `create_new_task`'s project resolution (`task_manager.py:230-262`): an
    // explicit `project_id` validates the caller's ownership of the active
    // project (the Responses chain binds `client_origin == "frontend"`) and is
    // rejected with the source's `404 {"detail": "Project not found"}`;
    // otherwise `params.is_api_call` resolves the default API source group.
    // Only a resolved continuation skips task creation, so the top-level
    // `project_id` is ignored there — the Task's group is immutable.
    let project_id = match (continuation.is_none(), input.project_id) {
        (true, Some(requested_id)) => {
            validate_project_on(&mut *transaction, user_id, requested_id).await?
        }
        (true, None) => crate::task_source_group::get_or_create_task_source_group_on(
            &mut *transaction,
            state.redis.as_ref(),
            user_id,
            "frontend",
            "api",
        )
        .await
        .map_err(source_group_error)?,
        (false, _) => 0,
    };
    let auto_delete_executor =
        task_auto_delete_executor(auto_delete_executor, continuation.is_some());

    // The source runs `prepare_execution_session` on the request's one SQLAlchemy
    // session: the task/workspace/subtask savepoints and inserts belong to the
    // request transaction, which is committed once when setup returns.
    let team_id_label = marketplace_execution.then(|| team.id.to_string());
    let marketplace_labels = team_id_label
        .as_deref()
        .map(|id| [(super::marketplace::TEAM_LABEL, id)]);
    let setup = setup_chat_session_with_labels(
        state.task_store.as_ref(),
        transaction,
        &SetupChatSessionInput {
            user_id,
            owner_user_id: user.id,
            continuation,
            pipeline: team.json.0["spec"]["collaborationModel"] == "pipeline",
            history_window: None,
            deferred_history_limit: None,
            form_lock: None,
            team_id: team.id,
            bot_ids: &bots.bot_ids,
            create_assistant: true,
            model_override_type: None,
            model_options: None,
            input_text: input_text.as_str(),
            user_result: None,
            additional_skills: &[],
            crd: TaskCrdInput {
                knowledge_base_refs: &[],
                task_id: 0,
                team_name: &team.name,
                team_namespace: &team.namespace,
                team_user_id: team.user_id,
                message: input_text.as_str(),
                title: None,
                task_type,
                source: "chat_shell",
                project_id,
                api_key_name,
                model_id: model.model_id.as_deref(),
                force_override_bot_model: model.model_id.is_some(),
                is_group_chat: false,
                is_api_call: true,
                auto_delete_executor,
                omit_mcp_binary_output: input.omit_mcp_binary_output,
                device_id: device_id.as_deref(),
                git_workspace: false,
                created_at: crd_timestamp,
                updated_at: crd_timestamp,
            },
            repository: WorkspaceRepository::default(),
            client_origin: "frontend",
            project_id,
            created_at: row_timestamp,
            updated_at: row_timestamp,
            completed_at: row_timestamp,
        },
        marketplace_labels
            .as_ref()
            .map_or(&[][..], |labels| labels.as_slice()),
    )
    .await?;

    if !input.attachment_ids.is_empty() {
        let invalid = super::contexts::link_chat_attachments(
            transaction,
            user_id,
            setup.user_subtask_id,
            input.attachment_ids.clone(),
            setup.task_id,
            state.task_store.table_templates().subtasks,
        )
        .await
        .map_err(dependency)?;
        if !invalid.is_empty() {
            return Err(invalid_attachment_ids(&invalid));
        }
    }

    Ok(PreparedCreate {
        user,
        team,
        bot,
        marketplace_execution,
        bot_ids: bots.bot_ids,
        model_type,
        project_id,
        device_id,
        new_session,
        setup,
    })
}

/// The source's 403 for attachment ids that cannot be linked to this request.
fn invalid_attachment_ids(invalid: &[i64]) -> FastApiError {
    FastApiError::detail(
        StatusCode::FORBIDDEN,
        format!("Invalid or unauthorized attachment IDs: {invalid:?}"),
    )
}

/// The `create_response` flow after the body is parsed.
#[allow(clippy::too_many_arguments)]
async fn create_response_flow(
    state: &AppState,
    principal: DeferredResponsesUser,
    input: ResponseCreateInput,
    limit: RateLimit,
    limit_key: &str,
    request_id: Option<&str>,
    // The raw `auto_delete_executor` / `auto-delete-executor` header; the
    // endpoint body normalizes it after the rate-limit check.
    raw_auto_delete_executor: Option<&str>,
    observation: &mut wegent_execution_completion::chat_metrics::RequestObservation,
) -> Result<CreateResponse, FastApiError> {
    // `setup_chat_session`: task + workspace + paired subtasks.
    let mut input_text = extract_input_text(&input.input);
    let now = chrono::Local::now().naive_local();
    let row_timestamp = now.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
    let crd_timestamp = now.format("%Y-%m-%dT%H:%M:%S%.6f").to_string();

    // The source runs `get_current_user`, the rate-limit wrapper, team/model
    // resolution, the source-group lock and `prepare_execution_session` on the
    // request's one SQLAlchemy session (`openapi_responses.py` ->
    // `chat_session.py` -> `lifecycle.py:209`). `core/security.py:650` commits
    // the `last_used_at` update, then the endpoint's first access to the
    // expired `api_key_record` re-selects it; that refresh is the transaction's
    // first statement. The `@limiter.limit` wrapper, the endpoint body's
    // `auto_delete_executor` normalization and the Model read follow it in that
    // recorded order. Every rejection ends that session with `db.rollback()`,
    // so it must leave the closure as an error rather than as an `Ok` value
    // that `with_transaction` would commit.
    let prepared = crate::transaction_outcome::run(
        &state.mysql,
        async |transaction| {
            let mut sql: &mut brz_mysql::MysqlTransactionService = transaction;
            // The api_keys refresh and the authenticating user's `users` read
            // both belong to this transaction (`get_current_user` ran on the
            // request session), so they precede every business statement.
            let personal_key = matches!(
                &principal,
                DeferredResponsesUser::Deferred { key, .. }
                    if matches!(&key.lookup, crate::responses::auth::UserLookup::ById(_))
            );
            let (user, api_key_name) =
                resolve_principal_on(state.user_reader.as_ref(), &mut sql, principal).await?;
            let rate_limited =
                !rate_limit::hit(state.redis.as_ref(), limit, limit_key, "/api/v1/responses").await;
            let auto_delete_executor =
                endpoint_gate(rate_limited, limit, raw_auto_delete_executor)?;
            // `wegent_options.action`: absent keeps the ordinary flow; an
            // unsupported value or a confirm without `previous_response_id`
            // is this endpoint's `400`.
            let pipeline_confirm = super::pipeline_confirm::requested(
                input
                    .wegent_options
                    .as_ref()
                    .and_then(|options| options.action.as_deref()),
                input.previous_response_id.as_deref(),
            )?;
            let model = parse_model_string(&input.model)?;
            // `openapi_responses.py:513`: `parse_wegent_tools` runs after the
            // limiter (`:440`), the header normalization (`:504`) and the model
            // parse (`:511`), so a malformed `knowledge_base` tool must not
            // outrank their rejections.
            let tool_settings = parse_wegent_tools(&input.tools)?;
            match resolve_create_scope(
                state,
                user,
                &input,
                &model,
                &mut *sql,
                api_key_name.as_deref(),
                personal_key,
                &mut input_text,
                &row_timestamp,
                &crd_timestamp,
                auto_delete_executor.as_deref(),
                pipeline_confirm,
            )
            .await
            {
                Ok(prepared) => Ok(Completion::Commit((
                    prepared,
                    model,
                    auto_delete_executor,
                    tool_settings,
                    pipeline_confirm,
                ))),
                Err(error) => Err(error),
            }
        },
        // `run` logs the transaction failure itself; the source renders a
        // failed commit or rollback as the generic 500 handler.
        FastApiError::internal,
    )
    .await?;
    observation.accept();
    let (
        PreparedCreate {
            user,
            team,
            bot,
            marketplace_execution,
            bot_ids,
            device_id,
            setup,
            new_session,
            ..
        },
        model,
        _auto_delete_executor,
        tool_settings,
        pipeline_confirm,
    ) = prepared;
    // `chat_session.py:104`: the memory-context guard's `enable_chat_bot`
    // (`openapi_responses.py` passes `enable_deep_thinking = enable_chat_bot`).
    let enable_chat_bot = tool_settings.enable_chat_bot;
    let attachment_ids = input.attachment_ids.clone();

    // `lifecycle.py:421-429`: `prepare_execution_session` commits inside the
    // call (`commit=True`; `chat_session.py:91` passes no override) and only
    // then runs `db.refresh(task)` / `db.refresh(user_subtask)`. The Source
    // COMMIT therefore precedes these reads, so they are a post-commit read
    // phase rather than members of the setup transaction.
    // Source's `db.refresh(task)` is a plain primary-key re-read on the
    // already-bound row. `refresh_task` resolves its table through
    // `project_task_handle` -> `task_table_for_lookup`, which probes the owner
    // on the pool after commit; the create path therefore refreshes on its own
    // read-phase transaction with the route the committed row already proved.
    match state
        .mysql
        .with_transaction(async |transaction| {
            let mut sql: &mut brz_mysql::MysqlTransactionService = transaction;
            state
                .task_store
                .refresh_task_on(&mut sql, setup.task_id, i64::from(user.id))
                .await?;
            Ok::<(), brz_mysql::MysqlError>(())
        })
        .await
    {
        Ok(()) => {}
        Err(error) => return Err(dependency(error)),
    }
    let _ = state
        .task_store
        .refresh_subtask(setup.task_id, setup.user_subtask_id)
        .await
        .map_err(dependency)?;

    // `TaskRunMetricHooks`: the source's `after_flush_postexec` listener
    // captured the new assistant subtask's `created_at` (read inside the
    // insert's savepoint) and `after_commit` records it in the run totals. The
    // insert is committed by the store, so publish immediately after setup.
    publish_inserted_assistant_subtask_metrics(
        state,
        setup.task_id,
        setup.assistant_subtask_id,
        setup.assistant_created_at,
    )
    .await;

    let refreshed_marketplace_team = if marketplace_execution {
        let refreshed =
            wegent_resource_library::marketplace_execution::by_id(&state.mysql, team.id)
                .await
                .map_err(dependency)
                .and_then(|row| {
                    row.filter(|row| {
                        row.name == team.name
                            && row.namespace == team.namespace
                            && row.user_id == team.user_id
                    })
                    .ok_or_else(|| super::marketplace::unavailable(&model))
                });
        match refreshed {
            Ok(team) => Some(team),
            Err(error) => {
                seam::persist_build_failure(
                    state,
                    setup.task_id,
                    setup.assistant_subtask_id,
                    seam::build_failure_message(&error),
                    None,
                )
                .await;
                return Err(error);
            }
        }
    } else {
        None
    };

    // `openapi/chat_session.py:102-135`: after `prepare_execution_session`'s
    // commit/refreshes and before the caller reloads the user/Team, the guarded
    // long-term-memory context build touches each existing subtask
    // (`memory/utils.py:207-214`), i.e. one primary-key refresh per row.
    if enable_chat_bot && memory_context::enabled() {
        let save = setup
            .memory_save_request(
                state,
                &input_text,
                i64::from(user.id),
                &user.user_name,
                team.id,
            )
            .await
            .map_err(dependency)?;
        // `chat_session.py:137-170`: the startup-owned responses supervisor
        // runs the fire-and-forget save; a full queue is logged, never silent.
        state
            .responses_dispatch
            .submit(crate::responses::dispatch::DispatchJob::MemorySave(save));
    }

    // `openapi_responses.py:755` / `:1122-1123`: `created_at` is captured right
    // after the setup refreshes and metric publication, before the request
    // user/team reloads and `build_execution_request`, and that one value is
    // reused by every response branch.
    let created_at = chrono::Utc::now().timestamp();

    // `_create_non_streaming_response_unified`'s first access to the request
    // user after `setup_chat_session` (`openapi_responses.py:761`,
    // `user_id = user.id`), which the commit above expired: the ORM re-selects
    // the `users` row by primary key before its values are used again.
    let user = reload_request_user(state, &user).await?;
    // The same expiry covers the Team Kind: `build_execution_request` receives
    // the expired instance (`openapi_responses.py:795-799`) and its first
    // `team.` access reloads the row by primary key.
    let team = match refreshed_marketplace_team {
        Some(team) => team,
        None => reload_team(&state.mysql, &team).await?,
    };
    let user_id = i64::from(user.id);

    // `setup.task` is the Task CRD this request built or reused: a resumed
    // Task keeps its stored workspace refs, project id, and labels, while a new
    // Task carries the rewrite. The builder reads this snapshot directly.
    let task_json = setup.task_json.clone();
    // `_get_current_knowledge_base_refs` / `_get_inherited_knowledge_base_refs`
    // (`openapi_responses.py:237-254`): this request's normalized KB refs, else
    // the task's persisted API scopes. The inherited refs only feed
    // `enable_tools`; they are not passed to `build_execution_request`.
    let current_kb_refs = tool_settings.knowledge_base_refs.clone();
    let has_inherited_kb_refs = current_kb_refs.is_empty()
        && task_json
            .get("spec")
            .and_then(|spec| spec.get("knowledgeBaseScopes"))
            .and_then(serde_json::Value::as_array)
            .is_some_and(|refs| !refs.is_empty());

    let (bot_role, team_member_prompt) =
        team_member_context(&team.json.0, &task_json, &bot.name, &bot.namespace);

    // `request_preparation.py:966-970`: the middleware request id, or the
    // deterministic `req_{assistant_subtask.id}` fallback when the request
    // context carries none.
    let request_id = request_id
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("req_{}", setup.assistant_subtask_id));

    let dispatch = DispatchInput {
        marketplace_execution,
        created_at,
        user_id,
        user_name: &user.user_name,
        user_git_info: &user.git_info,
        user_preferences: Some(&user.preferences),
        request_id: &request_id,
        team: &team,
        bot: &bot,
        bot_role: &bot_role,
        team_member_prompt: team_member_prompt.as_deref(),
        bot_ids: &bot_ids,
        input_text: &input_text,
        task_json: &task_json,
        setup: &setup,
        message_id: setup.assistant_message_id,
        is_group_chat: false,
        stream: input.stream,
        background: input.background,
        previous_response_id: input.previous_response_id.clone(),
        new_session,
        pipeline_confirm,
        model_string: &input.model,
        device_id,
        executor_name: &setup.assistant_executor_name,
        executor_namespace: &setup.assistant_executor_namespace,
        // `enable_tools`: `enable_chat_bot or current/inherited KB refs`
        // (`openapi_responses.py:762-770`).
        enable_tools: enable_chat_bot
            || !tool_settings.preload_skills.is_empty()
            || !current_kb_refs.is_empty()
            || has_inherited_kb_refs,
        preload_skills: &tool_settings.preload_skills,
        knowledge_base_refs: &current_kb_refs,
        knowledge_base_names: &tool_settings.knowledge_base_names,
        enable_chat_bot,
        enable_web_search: enable_chat_bot && seam::web_search_enabled(),
        reasoning: input.reasoning.as_ref(),
        attachment_ids: &attachment_ids,
        generation: input
            .wegent_options
            .as_ref()
            .and_then(|opts| opts.generation.as_ref()),
    };
    seam::dispatch_create(state, &dispatch).await
}

/// The message.body validation failure: FastAPI's `422` for a malformed body.
fn invalid_body(error: serde_json::Error) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, error.to_string())
}

/// `_normalize_auto_delete_executor_header` (`openapi_responses.py:161-175`):
/// the `auto_delete_executor` / `auto-delete-executor` request header carried
/// into the Task CRD's `autoDeleteExecutor` label. An unrecognized value is the
/// source's `400 Invalid auto_delete_executor header value.`.
fn normalize_auto_delete_executor(value: Option<&str>) -> Result<Option<String>, FastApiError> {
    let Some(value) = value else {
        return Ok(None);
    };
    match value.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Ok(Some("true".to_string())),
        "false" | "0" | "no" | "off" | "" => Ok(Some("false".to_string())),
        _ => Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid auto_delete_executor header value. Expected true or false.",
        )),
    }
}

fn task_auto_delete_executor(value: Option<&str>, is_continuation: bool) -> Option<&str> {
    value.or((!is_continuation).then_some("true"))
}

/// A dependency (MySQL) failure: the source propagates it, FastAPI renders 500.
pub(super) use wegent_execution_preparation::dependency;

/// `get_or_create_task_source_group` errors: a missing owner is the source's
/// `404 {"detail": "User not found"}`; a database failure stays a 500.
fn source_group_error(error: crate::task_source_group::SourceGroupError) -> FastApiError {
    match error {
        crate::task_source_group::SourceGroupError::UserNotFound => {
            FastApiError::detail(StatusCode::NOT_FOUND, "User not found")
        }
        crate::task_source_group::SourceGroupError::Mysql(error) => dependency(error),
    }
}

/// `create_new_task`'s project validation (`task_manager.py:230-240`): the
/// requested `project_id` must be an active project owned by `user_id` under
/// the Responses chain's `client_origin == "frontend"`. The read joins the
/// caller's request transaction like the source's `.with_for_update(read=True)`
/// query, so the row is locked against a concurrent project deletion; no row
/// is the source's `404 {"detail": "Project not found"}`.
async fn validate_project_on(
    sql: &mut dyn crate::request_sql::RequestSql,
    user_id: i64,
    project_id: i64,
) -> Result<i64, FastApiError> {
    let row = sql
        .fetch_optional_row(
            crate::request_sql::RouteKey::None,
            "SELECT projects.id AS projects_id \nFROM projects \n\
             WHERE projects.id = ? AND projects.user_id = ? \
             AND projects.client_origin = 'frontend' AND projects.is_active = 1 \n\
             LIMIT 1 FOR SHARE",
            vec![
                crate::task_store::StatementArg::Int(project_id),
                crate::task_store::StatementArg::Int(user_id),
            ],
        )
        .await
        .map_err(|error| {
            tracing::error!(%error, project_id, user_id, "responses project lookup failed");
            dependency(error)
        })?;
    if row.is_none() {
        return Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Project not found",
        ));
    }
    Ok(project_id)
}

/// The matching team member's `role` and `prompt` for the resolved bot.
pub(crate) fn team_member_context(
    team_json: &serde_json::Value,
    task_json: &serde_json::Value,
    bot_name: &str,
    bot_namespace: &str,
) -> (String, Option<String>) {
    let members = team_json
        .get("spec")
        .and_then(|spec| spec.get("members"))
        .and_then(serde_json::Value::as_array);
    let Some(member) = members.and_then(|members| {
        let matches = |member: &serde_json::Value| {
            member
                .pointer("/botRef/name")
                .and_then(serde_json::Value::as_str)
                == Some(bot_name)
                && member
                    .pointer("/botRef/namespace")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("default")
                    == bot_namespace
        };
        if team_json["spec"]["collaborationModel"] == "pipeline" {
            let stage = task_json["spec"]["currentStage"].as_u64().unwrap_or(0) as usize;
            members.get(stage).filter(|member| matches(member))
        } else {
            members.iter().find(|member| matches(member))
        }
    }) else {
        return (String::new(), None);
    };
    let role = member
        .get("role")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let prompt = member
        .get("prompt")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    (role, prompt)
}

/// `Session._load_expired` for the request user: the first attribute access
/// after the setup commit re-selects the expired `User` row by primary key with
/// the unaliased projection and no `LIMIT` (`openapi_responses.py:761`,
/// `SQLAlchemy` `loading.load_on_pk_identity`). The reloaded row replaces the
/// in-memory values for the rest of the request; the authenticating
/// `api_key_name` is not a `users` column and is carried over.
async fn reload_request_user(
    state: &AppState,
    user: &ResponsesUser,
) -> Result<CurrentUser, FastApiError> {
    let record = state
        .user_reader
        .get_entity_by_id(i64::from(user.id))
        .await
        .map_err(|error| {
            tracing::error!(%error, "responses request user reload failed");
            FastApiError::internal()
        })?;
    let Some(record) = record else {
        // The source's expired-instance access raises `ObjectDeletedError`
        // when the row is gone, which FastAPI renders as an internal error.
        tracing::error!("responses request user reload found no row");
        return Err(FastApiError::internal());
    };
    Ok(CurrentUser {
        id: i32::try_from(record.id).unwrap_or(user.id),
        user_name: record.user_name,
        api_key_name: user.api_key_name.clone(),
        api_key_id: user.api_key_id,
        git_info: record.git_info,
        preferences: record.preferences,
    })
}

/// `TaskRunMetricHooks._after_flush_postexec`/`_after_commit` for the paired
/// subtask insert: the hook captured the inserted assistant subtask's
/// `created_at` during the setup flush (`created_at` here), and
/// `prepare_execution_session` refreshes the assistant subtask after the commit
/// (`db.refresh(assistant_subtask)`), which the source issues unconditionally.
/// The new row is then recorded in the `task-run-monitor:v2` run totals. The
/// source hook logs and swallows a store failure, so neither step can change
/// the committed setup.
pub(crate) async fn publish_inserted_assistant_subtask_metrics(
    state: &AppState,
    task_id: i64,
    subtask_id: i64,
    created_at: Option<chrono::NaiveDateTime>,
) {
    if !matches!(
        state.task_store.refresh_subtask(task_id, subtask_id).await,
        Ok(Some(_))
    ) {
        return;
    }
    // `if not subtask.id or not subtask.created_at: continue`: a missing
    // captured timestamp skips the event.
    let Some(created_at) = created_at else {
        return;
    };
    let Some(redis) = state.redis.as_ref() else {
        return;
    };
    if let Err(error) =
        crate::task_run_metrics::record_inserted_assistant_subtask(redis, subtask_id, created_at)
            .await
    {
        tracing::warn!(%error, "task run metrics publish failed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `None` for the key id means JWT / task-token authentication: the create
    /// path proceeds with no `api_key_name` and issues no refresh.
    #[test]
    fn no_api_key_proceeds_without_a_name() {
        assert_eq!(deferred_api_key_name(None, None).unwrap(), None);
    }

    /// An API-key request takes the name from the refreshed row.
    #[test]
    fn refreshed_row_supplies_the_api_key_name() {
        let row = crate::responses::auth::ApiKeyReloadRow {
            name: "service-key".to_string(),
            key_type: "service".to_string(),
        };
        assert_eq!(
            deferred_api_key_name(Some(6539), Some(row)).unwrap(),
            Some("service-key".to_string())
        );
    }

    /// `@limiter.limit` runs before the endpoint body normalizes the header
    /// (`openapi_responses.py:440` vs `:504-506`): an over-limit request is a
    /// 429 even though its `auto_delete_executor` value is invalid, and the
    /// rejection does not fall through to the endpoint's 400.
    #[test]
    fn the_rate_limit_precedes_auto_delete_executor_validation() {
        let limit = RateLimit::per_minute(60);
        let invalid = Some("sometimes");

        let over_limit = endpoint_gate(true, limit, invalid).expect_err("over the limit");
        assert_eq!(over_limit.status(), StatusCode::TOO_MANY_REQUESTS);

        // The same value is the endpoint's own 400 once the limiter admits it.
        let under_limit = endpoint_gate(false, limit, invalid).expect_err("invalid header");
        assert_eq!(under_limit.status(), StatusCode::BAD_REQUEST);

        assert_eq!(
            endpoint_gate(false, limit, Some("true")).expect("valid header"),
            Some("true".to_string())
        );
    }

    #[test]
    fn auto_delete_defaults_only_for_new_tasks() {
        assert_eq!(task_auto_delete_executor(None, false), Some("true"));
        assert_eq!(task_auto_delete_executor(None, true), None);
        for value in ["false", "true"] {
            for is_continuation in [false, true] {
                assert_eq!(
                    task_auto_delete_executor(Some(value), is_continuation),
                    Some(value)
                );
            }
        }
    }

    /// Records the statements issued through the handle.
    #[derive(Default)]
    struct NoRowRequestSql {
        calls: std::sync::Mutex<Vec<(crate::request_sql::RouteKey, String, usize)>>,
    }

    #[async_trait::async_trait]
    impl crate::request_sql::RequestSql for NoRowRequestSql {
        async fn execute_statement(
            &mut self,
            route: crate::request_sql::RouteKey,
            sql: &str,
            arguments: crate::request_sql::StatementArgs,
        ) -> brz_mysql::MysqlResult<brz_mysql::MysqlExecution> {
            self.calls
                .lock()
                .unwrap()
                .push((route, sql.to_string(), arguments.len()));
            Ok(brz_mysql::MysqlExecution {
                rows_affected: 1,
                last_insert_id: 0,
            })
        }

        async fn fetch_optional_row(
            &mut self,
            route: crate::request_sql::RouteKey,
            sql: &str,
            arguments: crate::request_sql::StatementArgs,
        ) -> brz_mysql::MysqlResult<Option<brz_mysql::MysqlRow>> {
            self.calls
                .lock()
                .unwrap()
                .push((route, sql.to_string(), arguments.len()));
            Ok(None)
        }

        async fn fetch_all_rows(
            &mut self,
            route: crate::request_sql::RouteKey,
            sql: &str,
            arguments: crate::request_sql::StatementArgs,
        ) -> brz_mysql::MysqlResult<Vec<brz_mysql::MysqlRow>> {
            self.calls
                .lock()
                .unwrap()
                .push((route, sql.to_string(), arguments.len()));
            Ok(Vec::new())
        }
    }

    /// The handler's own step, not the helper: a JWT/task-token request issues
    /// no refresh and continues with no name.
    #[tokio::test]
    async fn handler_step_skips_the_refresh_without_an_api_key() {
        let mut sql = NoRowRequestSql::default();
        let name = deferred_api_key_name_for(&mut sql, None)
            .await
            .expect("no mysql error")
            .expect("no auth error");
        assert_eq!(name, None);
        assert!(sql.calls.lock().unwrap().is_empty(), "no statement may run");
    }

    /// The handler's own step fails an API-key request whose row is gone.
    #[tokio::test]
    async fn handler_step_fails_when_the_api_key_row_is_gone() {
        let mut sql = NoRowRequestSql::default();
        let error = deferred_api_key_name_for(&mut sql, Some(6539))
            .await
            .expect("no mysql error")
            .expect_err("must fail");
        assert_eq!(
            error.status(),
            brz_http_server::StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(sql.calls.lock().unwrap().len(), 1, "one refresh read");
    }

    /// Only an API-key request whose row vanished maps to Source's
    /// `ObjectDeletedError` rendering.
    #[test]
    fn missing_row_for_an_api_key_request_is_the_internal_error() {
        let error = deferred_api_key_name(Some(6539), None).unwrap_err();
        assert_eq!(
            error.status(),
            brz_http_server::StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[test]
    fn rejected_attachment_ids_render_the_source_403() {
        let error = invalid_attachment_ids(&[12, 31]);
        assert_eq!(error.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            error.detail_message(),
            Some("Invalid or unauthorized attachment IDs: [12, 31]")
        );
    }

    /// `create_new_task`'s `params.project_id` check: the validation read is
    /// the source's ownership predicate (`id`, `user_id`, `client_origin`,
    /// `is_active`) under the `.with_for_update(read=True)` lock and passes
    /// the requested id through on success.
    #[tokio::test]
    async fn an_explicit_project_id_validates_ownership_and_passes_through() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
        let fixture = MysqlRows::start_results(move |sql| {
            assert!(
                sql.contains("projects.id = ? AND projects.user_id = ?")
                    && sql.contains("projects.client_origin = 'frontend'")
                    && sql.contains("projects.is_active = 1")
                    && sql.ends_with("LIMIT 1 FOR SHARE"),
                "{sql}"
            );
            let row = vec![("projects_id", Value::I64(2584))];
            (row.clone(), vec![row])
        })
        .await;
        let mut sql = &fixture.mysql;
        assert_eq!(
            validate_project_on(&mut sql, 6498, 2584).await.unwrap(),
            2584
        );
    }

    /// A requested project the caller does not own (or that is inactive / of
    /// another client origin) is the source's `404 {"detail": "Project not
    /// found"}`.
    #[tokio::test]
    async fn an_unowned_project_id_is_the_source_404() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value};
        let fixture = MysqlRows::start_results(|sql| {
            assert!(sql.ends_with("LIMIT 1 FOR SHARE"), "{sql}");
            let row = vec![("projects_id", Value::I64(2584))];
            (row, Vec::new())
        })
        .await;
        let mut sql = &fixture.mysql;
        let error = validate_project_on(&mut sql, 6498, 2584)
            .await
            .expect_err("must fail");
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(error.detail_message(), Some("Project not found"));
    }
}
