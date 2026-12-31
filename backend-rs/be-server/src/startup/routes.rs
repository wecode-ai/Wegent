// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Route composition shared by the public and internal applications.
use crate::repository_tokens::RepositoryTokenResolver;
use crate::responses::dispatch::DispatchResources;
use crate::{auth::AppAuthenticator, models_unified, state::AppState};
use anyhow::{Context as _, Result};
use brz_redis::RedisService;
use std::sync::Arc;

struct RedisDevicePresence {
    runtime: Arc<wegent_runtime_work::RuntimeWorkState>,
    repository_tokens: Arc<dyn RepositoryTokenResolver>,
}

struct ProjectPresence(Option<RedisService>);

async fn read_online_info<T: serde::de::DeserializeOwned>(
    redis: Option<&RedisService>,
    devices: &[(i32, String)],
) -> Vec<Option<T>> {
    let keys = devices
        .iter()
        .map(|(owner, device)| crate::devices::online_key(i64::from(*owner), device))
        .collect();
    crate::devices::cache_manager_mget(redis, keys).await
}

#[async_trait::async_trait]
impl wegent_workspaces::DevicePresence for RedisDevicePresence {
    async fn prepare_environment(
        &self,
        owner: i64,
        logical: &str,
        route: &str,
        environment: &str,
        request: serde_json::Value,
    ) -> Result<serde_json::Value, wegent_http_compat::FastApiError> {
        crate::user_git_accounts_sync_summary::prepare::execute(
            &self.runtime.devices.mysql,
            self.runtime.devices.redis.as_ref(),
            &self.runtime.devices.socketio_rpc,
            &self.repository_tokens,
            owner,
            logical,
            route,
            environment,
            request,
        )
        .await
    }
    async fn disconnect_runner(&self, owner: i32, device: &str) -> Result<(), String> {
        use brz_redis::Redis as _;
        let info = self
            .online_info(&[(owner, device.to_owned())])
            .await
            .pop()
            .flatten();
        let Some(sid) = info
            .as_ref()
            .and_then(|v| v["socket_id"].as_str())
            .filter(|v| !v.is_empty())
        else {
            return Ok(());
        };
        if crate::socketio::runtime::disconnect_executor(sid) {
            return Ok(());
        }
        let redis = self
            .runtime
            .devices
            .socketio_redis
            .as_ref()
            .ok_or("Runner socket adapter unavailable")?;
        let msg = serde_json::json!({"method":"disconnect","namespace":"/local-executor","sid":sid,"host_id":crate::socketio_emit::host_id()});
        redis
            .publish(crate::socketio_emit::SOCKETIO_CHANNEL, msg.to_string())
            .await
            .map_err(|_| "Runner disconnect failed".to_owned())?;
        Ok(())
    }
    async fn refresh_catalog(&self, owner: i32, route: &str) -> Result<serde_json::Value, String> {
        wegent_runtime_work::runner_catalog(&self.runtime, i64::from(owner), route)
            .await
            .map_err(|e| match e {
                wegent_runtime_work::CallFailure::Rpc(e) => e.code,
                wegent_runtime_work::CallFailure::Internal => {
                    "runner_catalog_refresh_failed".into()
                }
            })
    }
    async fn online_info(&self, devices: &[(i32, String)]) -> Vec<Option<serde_json::Value>> {
        read_online_info(self.runtime.devices.redis.as_ref(), devices).await
    }
}

#[async_trait::async_trait]
impl wegent_project_coordination::DevicePresence for ProjectPresence {
    async fn online_statuses(&self, devices: &[(i32, String)]) -> Vec<Option<String>> {
        read_online_info::<crate::devices::OnlineStateInput>(self.0.as_ref(), devices)
            .await
            .into_iter()
            .map(|entry| entry.and_then(|entry| entry.status_value().map(str::to_owned)))
            .collect()
    }
}

/// `require_cloud_project_role` + `project_environment_ids` for the
/// `?project_id=` runner-catalog branch, resolved on the request transaction.
struct ProjectEnvironmentAccess;

#[async_trait::async_trait]
impl wegent_workspaces::ProjectEnvironments for ProjectEnvironmentAccess {
    async fn readable_project_environment_ids(
        &self,
        transaction: &mut brz_mysql::MysqlTransactionService,
        user_id: i32,
        project_id: &str,
    ) -> Result<Option<std::collections::HashSet<i64>>, brz_mysql::MysqlError> {
        let mut query = &mut *transaction;
        wegent_project_coordination::cloud_projects::environment_authorization::readable_project_environment_ids(
            &mut query,
            user_id,
            project_id,
        )
        .await
    }
}

struct ResponseCommands {
    runtime_work: Arc<wegent_runtime_work::RuntimeWorkState>,
    dispatch: Arc<DispatchResources>,
    task_mutations: Arc<wegent_task_mutations::TaskMutationsState>,
}

impl wegent_responses_api::ResponseCommands for ResponseCommands {
    fn cancel_device(
        &self,
        user_id: i64,
        task_id: i64,
    ) -> futures_util::future::BoxFuture<'_, Result<(), wegent_http_compat::FastApiError>> {
        Box::pin(async move {
            wegent_task_mutations::cancel_task(&self.task_mutations, user_id, task_id)
                .await
                .map(|_| ())
        })
    }

    fn cancel_native<'a>(
        &'a self,
        user_id: i32,
        identifier: &'a str,
    ) -> futures_util::future::BoxFuture<
        'a,
        Result<serde_json::Value, wegent_http_compat::FastApiError>,
    > {
        Box::pin(wegent_runtime_work::cancel_native_response(
            &self.runtime_work,
            user_id,
            identifier,
        ))
    }

    fn create<'a>(
        &'a self,
        request: wegent_responses_api::CreateRequest<'a>,
    ) -> futures_util::future::BoxFuture<
        'a,
        Result<wegent_responses_api::CreateResponse, wegent_http_compat::FastApiError>,
    > {
        Box::pin(crate::responses::create::handler::create_response(
            &self.dispatch,
            request,
        ))
    }

    fn delete(
        &self,
        user_id: i64,
        task_id: i64,
    ) -> futures_util::future::BoxFuture<'_, Result<(), wegent_http_compat::FastApiError>> {
        Box::pin(wegent_task_mutations::delete_task(
            &self.task_mutations,
            user_id,
            task_id,
            None,
        ))
    }
}

pub(crate) fn project_state(app: &AppState) -> Arc<wegent_project_coordination::ProjectState> {
    Arc::new(wegent_project_coordination::ProjectState {
        workbench_events: Arc::new(crate::socketio::handlers::WorkbenchEvents(
            app.socketio_redis.clone(),
        )),
        execution_cancellations: app.queue_scan().clone(),
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        device_presence: Arc::new(ProjectPresence(app.redis.clone())),
        attachment_http: app.attachment_http.clone(),
        issue_page_cache: app.issue_page_cache.clone(),
        jwt_key: app.auth.jwt_key.clone(),
        user_reader: Arc::clone(&app.user_reader),
        team_group_roles: Arc::new(crate::project_group_roles::ProjectGroupRoles::new(
            app.resource_lookup(),
        )),
        cloud_models: Arc::new(crate::runner_cloud_models::RunnerCloudModels::new(
            app.resource_lookup(),
        )),
    })
}

pub(crate) fn board_resources(
    app: &AppState,
    project: Arc<wegent_project_coordination::ProjectState>,
) -> crate::mcp::BoardResources {
    crate::mcp::BoardResources {
        project,
        scan: app.queue_scan().clone(),
        automation: app.automation().clone(),
        task_store: app.task_store.clone(),
        issue_notices: app.issue_creation_notices.clone(),
        frontend_url: app.oidc_config.frontend_url.clone(),
    }
}

/// Bind the HTTP routes owned by the server crate. IPC has its own registry.
pub(crate) fn server_routes(
    state: &AppState,
    project: Arc<wegent_project_coordination::ProjectState>,
    task_mutations: Arc<wegent_task_mutations::TaskMutationsState>,
    onboarding: Arc<wegent_onboarding::OnboardingResources>,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    let mcp = wegent_mcp_apis::routes(
        state.execution_requests().clone(),
        state.image_http.clone(),
        state.attachment_upload.clone(),
        state.external_playback.clone(),
        state.dispatch_resources().video.clone(),
        state.completion_hooks().clone(),
        state.card_tools.clone(),
        state.interactive_form.clone(),
    )?;
    let routes = brz_http_server::handlers!(
        erp = state.erp.clone(),
        background_jobs = state.background_jobs.clone(),
        socketio_redis = state.socketio_redis.clone(),
        repository_tokens = state.repository_tokens.clone(),
        token_issuer_extra_claims = state.token_issuer_extra_claims.clone(),
        oidc_config = state.oidc_config.clone(),
        cloud_device_destroyer = state.cloud_device_destroyer.clone(),
        attachment_upload = state.attachment_upload.clone(),
        jwt_secret_keys = state.jwt_secret_keys.clone(),
        dingtalk_channels = state.dingtalk_channels.clone(),
        executor_manager = state.executor_manager.clone(),
        issue_page_cache = state.issue_page_cache.clone(),
        onboarding,
        issue_im_recipient = state.issue_im_recipient.clone(),
        automation = state.automation().clone(),
        public_feedback_channel = state.public_feedback_channel,
        issue_notices = state.issue_creation_notices.clone(),
        issue_events = state.issue_automation_events.sender.clone(),
        task_views = task_mutations.views.clone(),
        task_mutations,
        execution_requests = state.execution_requests().clone(),
        dispatch = state.dispatch_resources().clone(),
        execution_queue = state.execution_queue().clone(),
        queue_scan = state.queue_scan().clone(),
        board_resources = Arc::new(board_resources(state, project)),
        a2a_delivery = Arc::new(crate::collaboration_agent_access::DeliveryResources {
            mysql: state.mysql.clone(),
            redis: state.redis.clone(),
            resolvers: state.entity_resolvers.clone(),
            auth: state.auth.clone(),
            decision_http: state.decision_http.clone(),
            erp: state.erp.clone(),
            socketio_rpc: state.socketio_rpc.clone(),
        }),
        mysql = state.mysql.clone(),
        redis = state.redis.clone(),
        resolvers = state.entity_resolvers.clone(),
        auth_config = state.auth.clone(),
        task_store = state.task_store.clone(),
        user_reader = state.user_reader.clone(),
        attachment_http = state.attachment_http.clone(),
        model_discovery_http = state.model_discovery_http.clone(),
        shutdown = state.shutdown.clone(),
        socketio_rpc = state.socketio_rpc.clone(),
        external_playback = state.external_playback.clone(),
        internal_chat = state.internal_chat.clone()
    )?;
    Ok(routes.merge(mcp))
}

pub async fn build(app: &AppState) -> Result<brz_http_server::Router<AppAuthenticator>> {
    let status_state = super::remote_workspace_status::build(
        app.mysql.clone(),
        Arc::clone(&app.task_store),
        Arc::clone(&app.erp),
        app.entity_resolvers.clone(),
        crate::remote_workspace_status::app_state::VideoRefresh {
            client: app.attachment_http.clone(),
            extension: Arc::clone(&app.video_result_urls),
        },
    )
    .await
    .context("failed to initialize remote-workspace status dependencies")?;
    let tree_state = super::remote_workspace_tree::build(
        app.mysql.clone(),
        Arc::clone(&app.task_store),
        Arc::clone(&app.erp),
        app.entity_resolvers.clone(),
        app.attachment_http.clone(),
        Arc::clone(&app.video_result_urls),
    )
    .await
    .context("failed to build remote-workspace tree dependencies")?;
    let runtime_check_state =
        super::runtime_check::build(app.mysql.clone(), Arc::clone(&app.task_store))
            .await
            .context("failed to connect runtime-check dependencies")?;
    let models_unified_config = models_unified::config::AppConfig::from_env();
    let models_unified_state = super::models_unified::build(
        app.mysql.clone(),
        &models_unified_config,
        app.entity_resolvers.clone(),
    )
    .await
    .context("failed to connect models-unified dependencies")?;

    let llm_responses_proxy = crate::llm_proxy::routes(
        Arc::new(crate::llm_proxy::LlmProxyState {
            auth: app.auth.clone(),
            check_device_execution: crate::socketio::device_model::check,
            check_issue_grant: crate::personal_issues::agent_runs::check_issue_grant,
            project_model_grant_sql:
                crate::loop_item_executions::agent_offer::project_model_grant_sql(),
            mysql: app.mysql.clone(),
            redis: app.redis.clone(),
            entity_resolvers: app.entity_resolvers.clone(),
            llm_proxy_credentials: Arc::clone(&app.llm_proxy_credentials),
        }),
        AppAuthenticator::new(app.authentication_services()),
    )
    .context("failed to initialize the LLM proxy routes")?;

    let sites = wegent_sites::routes(
        Arc::clone(&app.sites),
        app.mysql.clone(),
        app.entity_resolvers.clone(),
    )
    .context("failed to register Sites routes")?;
    let device_artifacts = Arc::new(wegent_device_artifacts::DeviceArtifactState {
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        socketio_rpc: app.socketio_rpc.clone(),
        auth: app.auth.clone(),
        attachment_http: app.attachment_http.clone(),
        task_store: Arc::clone(&app.task_store),
    });
    let admin = Arc::new(wegent_admin_api::AdminState {
        mysql: app.mysql.clone(),
    });
    let decisions = Arc::new(wegent_model_decisions::DecisionState {
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        entity_resolvers: app.entity_resolvers.clone(),
        decision_http: app.decision_http.clone(),
        llm_proxy_credentials: Arc::clone(&app.llm_proxy_credentials),
    });
    let web_content = Arc::new(wegent_web_content::WebContentState {
        redis: app.redis.clone(),
        url_metadata_http: app.url_metadata_http.clone(),
    });
    let smart_apps = Arc::new(wegent_smart_apps::SmartAppsState {
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        entity_resolvers: app.entity_resolvers.clone(),
        auth: app.auth.clone(),
        attachment_http: app.attachment_http.clone(),
    });
    let runtime_task_scope = Arc::new(crate::token_issuers::RuntimeTaskLookup {
        mysql: app.mysql.clone(),
        task_store: app.task_store.clone(),
    });
    let resource_readiness = Arc::new(wegent_resource_readiness::ResourceReadinessState {
        executor_manager: app.executor_manager.clone(),
        activity: Default::default(),
        runtime_task_scope: runtime_task_scope.clone(),
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        erp: Arc::clone(&app.erp),
        entity_resolvers: app.entity_resolvers.clone(),
    });
    let git = Arc::new(wegent_git_repositories::GitState {
        git_repositories: Arc::clone(&app.git_repositories),
        repository_tokens: Arc::clone(&app.repository_tokens),
    });
    let git_inbox = Arc::new(wegent_git_inbox::GitInboxState {
        redis: app.redis.clone(),
        jwt_secret_keys: app.jwt_secret_keys.clone(),
    });
    let capabilities = wegent_capabilities::routes(
        app.mysql.clone(),
        app.redis.clone(),
        app.task_store.clone(),
        app.erp.clone(),
        app.entity_resolvers.clone(),
    );
    let onboarding = app.onboarding_resources();
    let users = wegent_backend_users::routes(
        app.profile_updates(),
        app.user_profile.clone(),
        wegent_backend_users::state::AccountNotifications {
            default_device: Arc::new(crate::default_device_change::DeviceNotifications {
                devices: app.devices().clone(),
                channels: app.dingtalk_channels.clone(),
            }),
            bot_access: Arc::new(crate::socketio::runtime::BotAccessNotifications(
                app.socketio_redis.clone(),
            )),
        },
        app.auth.clone(),
        runtime_task_scope,
        app.user_git_info.clone(),
        onboarding.clone(),
    );
    let groups = wegent_groups::routes(
        app.mysql.clone(),
        app.redis.clone(),
        app.entity_resolvers.clone(),
        Arc::clone(&app.erp),
    );
    let authentication = wegent_authentication::routes(
        app.mysql.clone(),
        app.redis.clone(),
        app.auth.clone(),
        app.oidc_config.frontend_url.clone(),
    );
    let oidc = wegent_oidc::routes(
        wegent_oidc::state::LoginResources {
            mysql: app.mysql.clone(),
            auth: app.auth.clone(),
            oidc_config: app.oidc_config.clone(),
            oidc: app.oidc.clone(),
            onboarding: onboarding.clone(),
        },
        app.redis.clone(),
        app.oidc_callback.clone(),
    );
    let tasks = Arc::new(wegent_tasks::TasksState {
        mysql: app.mysql.clone(),
        task_store: Arc::clone(&app.task_store),
        user_reader: Arc::clone(&app.user_reader),
    });
    let task_export = Arc::new(wegent_task_export_docx::TaskExportState {
        attachment_http: app.attachment_http.clone(),
        mysql: app.mysql.clone(),
        task_store: Arc::clone(&app.task_store),
        auth: app.auth.clone(),
    });
    let transcripts = Arc::new(wegent_wework_transcripts::TranscriptState {
        mysql: app.mysql.clone(),
        archive_http: app.attachment_http.clone(),
        jwt_key: app.auth.jwt_key.clone(),
    });
    let devices = app.devices().clone();
    let runtime_work = Arc::new(wegent_runtime_work::RuntimeWorkState {
        compiler: Some(app.runtime_resources()),
        devices: Arc::clone(&devices),
        issue_http: app.attachment_http.clone(),
        auth: app.auth.clone(),
        proxy: Arc::new(crate::runtime_work::AccountProxy),
    });
    let device_presence = Arc::new(RedisDevicePresence {
        runtime: runtime_work.clone(),
        repository_tokens: app.repository_tokens.clone(),
    });
    let mcp_providers = Arc::new(wegent_mcp_providers::ProviderState {
        http: brz_http::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .connect_timeout(std::time::Duration::from_secs(30))
            .read_timeout(std::time::Duration::from_secs(30))
            .configure(|client| client.redirect(brz_http::reqwest::redirect::Policy::none()))
            .build()?,
        mysql: app.mysql.clone(),
        mcp_providers: app.mcp_providers.clone(),
    });
    let teams = Arc::new(wegent_teams::TeamsState {
        user_reader: Arc::clone(&app.user_reader),
        bot_policies: Arc::new(crate::runner_cloud_models::RunnerCloudModels::new(
            app.resource_lookup(),
        )),
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        erp: Arc::clone(&app.erp),
        entity_resolvers: app.entity_resolvers.clone(),
        task_store: Arc::clone(&app.task_store),
        user_profile: Arc::clone(&app.user_profile),
    });
    let subscriptions = Arc::new(wegent_subscriptions::SubscriptionState {
        task_store: Arc::clone(&app.task_store),
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        socketio_redis: app.socketio_redis.clone(),
        auth: app.auth.clone(),
        workspace_repository: Arc::clone(&app.workspace_repository),
    });
    let legacy_projects = Arc::new(wegent_legacy_projects::ProjectsState {
        mysql: app.mysql.clone(),
        task_store: Arc::clone(&app.task_store),
    });
    let task_mutations = app.completion_hooks().mutations.clone();
    let task_views = task_mutations.views.clone();
    let archive = Arc::new(wegent_workspace_archive::ArchiveState {
        mysql: app.mysql.clone(),
        http: app.attachment_http.clone(),
        executor_manager: app.executor_manager.clone(),
        task_store: Arc::clone(&app.task_store),
    });
    let attachments = Arc::new(crate::attachment_access::build_state(app)?);
    let responses = Arc::new(wegent_responses_api::ResponsesState {
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        task_store: Arc::clone(&app.task_store),
        user_reader: Arc::clone(&app.user_reader),
        auth: app.auth.clone(),
        commands: Arc::new(ResponseCommands {
            runtime_work: Arc::clone(&runtime_work),
            dispatch: app.dispatch_resources().clone(),
            task_mutations: Arc::clone(&task_mutations),
        }),
    });
    let project = project_state(app);
    let workspaces = Arc::new(wegent_workspaces::WorkspaceState {
        project: Arc::clone(&project),
        readiness: Arc::clone(&resource_readiness),
        mysql: app.mysql.clone(),
        device_presence: device_presence.clone(),
        project_environments: Arc::new(ProjectEnvironmentAccess),
        team_access: Arc::new(crate::workspace_team_access::WorkspaceTeamAccess::new(
            app.resource_lookup(),
            &app.erp,
        )),
    });
    let chat_history = Arc::new(wegent_chat_history::ChatHistoryState {
        mysql: app.mysql.clone(),
        task_store: Arc::clone(&app.task_store),
    });
    let connectors = Arc::new(wegent_connector_apps::ConnectorState {
        tasks_table: app.task_store.table_templates().tasks,
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        auth: app.auth.clone(),
    });
    let resource_library = Arc::new(wegent_resource_library::ResourceLibraryState {
        git_http: brz_http::Client::builder()
            // Public Git providers and archive redirects require a WAN connection budget.
            .connect_timeout(std::time::Duration::from_secs(10))
            .read_timeout(std::time::Duration::from_secs(120))
            .configure(|client| client.redirect(brz_http::reqwest::redirect::Policy::none()))
            .build()?,
        user_reader: Arc::clone(&app.user_reader),
        repository_tokens: Arc::clone(&app.repository_tokens),
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        task_store: Arc::clone(&app.task_store),
        erp: Arc::clone(&app.erp),
        entity_resolvers: app.entity_resolvers.clone(),
    });
    let plugin_runtime = app.plugins().clone();
    let runtime_observations = Arc::new(crate::runtime_observations::state(&app.mysql, &app.auth));
    let catalog = Arc::new(wegent_plugin_catalog::CatalogState {
        mysql: app.mysql.clone(),
        redis: app.redis.clone(),
        entity_resolvers: app.entity_resolvers.clone(),
    });
    let participation = Arc::new(app.participation_state());
    let incoming_hook_mysql = Arc::new(app.mysql.clone());
    let notification_mysql = app.mysql.clone();
    let inbox_user_reader = Arc::clone(&app.user_reader);
    let skill_market = app.skill_market.clone();
    let wizard_http = app.attachment_http.clone();
    let handler = server_routes(app, project.clone(), task_mutations.clone(), onboarding)
        .map_err(|error| anyhow::anyhow!("API route registration failed: {error}"))?
        .merge(
            wegent_remote_workspace::routes(status_state, tree_state)
                .context("failed to register workspace routes")?,
        )
        .merge(
            wegent_runtime_check::routes(runtime_check_state)
                .map_err(|error| anyhow::anyhow!("API route registration failed: {error}"))?,
        )
        .merge(
            wegent_models::routes(models_unified_state)
                .map_err(|error| anyhow::anyhow!("API route registration failed: {error}"))?,
        )
        .merge(capabilities.context("failed to register capability routes")?)
        .merge(
            wegent_resource_library::routes(resource_library)
                .context("failed to register resource library routes")?,
        )
        .merge(users.context("failed to register user routes")?)
        .merge(groups.context("failed to register group routes")?)
        .merge(authentication.context("failed to register authentication routes")?)
        .merge(oidc.context("failed to register OIDC routes")?)
        .merge(wegent_tasks::routes(tasks).context("failed to register task query routes")?)
        .merge(
            wegent_task_export_docx::routes(task_export)
                .context("failed to register task export routes")?,
        )
        .merge(
            wegent_wework_transcripts::routes(transcripts)
                .context("failed to register transcript routes")?,
        )
        .merge(
            wegent_workspaces::routes(workspaces).context("failed to register workspace routes")?,
        )
        .merge(
            wegent_mcp_providers::routes(mcp_providers)
                .context("failed to register MCP provider routes")?,
        )
        .merge(wegent_teams::routes(teams).context("failed to register team routes")?)
        .merge(
            wegent_task_views::routes(task_views).context("failed to register task view routes")?,
        )
        .merge(
            wegent_task_mutations::routes(task_mutations)
                .context("failed to register task mutation routes")?,
        )
        .merge(
            wegent_subscriptions::routes(subscriptions)
                .context("failed to register subscription routes")?,
        )
        .merge(
            wegent_legacy_projects::routes(legacy_projects)
                .context("failed to register legacy project routes")?,
        )
        .merge(
            wegent_runtime_work::routes(runtime_work)
                .context("failed to register runtime work routes")?,
        )
        .merge(wegent_devices::routes(devices).context("failed to register device routes")?)
        .merge(
            wegent_device_artifacts::routes(device_artifacts)
                .context("failed to register device artifact routes")?,
        )
        .merge(
            wegent_workspace_archive::routes(archive)
                .context("failed to register workspace archive routes")?,
        )
        .merge(
            wegent_attachments::routes(attachments)
                .context("failed to register attachment routes")?,
        )
        .merge(
            wegent_responses_api::routes(responses)
                .context("failed to register response routes")?,
        )
        .merge(
            wegent_project_coordination::routes(project)
                .context("failed to register project coordination routes")?,
        )
        .merge(
            wegent_project_participation::routes(participation)
                .context("failed to register project participation routes")?,
        )
        .merge(
            wegent_project_scheduler::routes(incoming_hook_mysql)
                .context("failed to register project incoming hooks")?,
        )
        .merge(wegent_admin_api::routes(admin).context("failed to register admin routes")?)
        .merge(
            wegent_skill_market::routes(skill_market)
                .context("failed to register skill market routes")?,
        )
        .merge(
            wegent_notification_inbox::routes(notification_mysql, inbox_user_reader)
                .context("failed to register notification inbox routes")?,
        )
        .merge(
            wegent_model_decisions::routes(decisions, wizard_http)
                .context("failed to register decision model routes")?,
        )
        .merge(
            wegent_web_content::routes(web_content)
                .context("failed to register web content routes")?,
        )
        .merge(
            wegent_chat_history::routes(chat_history)
                .context("failed to register chat history routes")?,
        )
        .merge(
            wegent_connector_apps::routes(connectors)
                .context("failed to register connector app routes")?,
        )
        .merge(
            wegent_plugin_catalog::routes(catalog)
                .context("failed to register plugin catalog routes")?,
        )
        .merge(
            wegent_plugin_runtime::routes(plugin_runtime)
                .context("failed to register plugin runtime routes")?,
        )
        .merge(
            wegent_runtime_observations::routes(runtime_observations)
                .context("failed to register runtime observation routes")?,
        )
        .merge(llm_responses_proxy)
        .merge(wegent_git_repositories::routes(git).context("failed to register Git routes")?)
        .merge(wegent_git_inbox::routes(git_inbox).context("failed to register Git inbox routes")?)
        .merge(sites)
        .merge(
            wegent_resource_readiness::routes(resource_readiness)
                .context("failed to register resource readiness routes")?,
        )
        .merge(
            wegent_smart_apps::routes(smart_apps)
                .context("failed to register Smart Apps routes")?,
        );

    Ok(handler)
}
