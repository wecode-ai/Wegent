// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Standalone public state: base tables and optional directory extensions.
use crate::config::OidcConfig;
use crate::erp_provider::NoopErpProvider;
use crate::oidc_service::OidcService;
use crate::shutdown_state::ShutdownState;
use crate::state::AppState;
use crate::user_reader::PublicUserReader;
use crate::{attachments, config, oidc_callback};
use anyhow::{Context as _, Result};
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;

pub async fn build() -> Result<AppState> {
    let (mysql, redis) = clients().await?;
    build_with_clients(mysql, redis).await
}

/// Prepare the database before starting the application's background services.
pub async fn build_prepared() -> Result<AppState> {
    let (mysql, redis) = clients().await?;
    let database = config::DatabaseConfig::from_env()?;
    let migration_mysql = crate::migrations::connect(&database.mysql_url())?;
    let setup_required = async {
        super::database::prepare(&migration_mysql, redis.as_ref()).await?;
        // The Source uses its primary connection for this read immediately after initialization.
        wegent_backend_users::load_admin_password_setup_state(&migration_mysql)
            .await
            .context("failed to load initial administrator password state")
    }
    .await;
    migration_mysql.close().await;
    let state = build_with_startup_state(mysql, redis, Some(setup_required?)).await?;
    // Publication outlives migration preparation and must use the business
    // pool retained by AppState, including Python-owned initialization.
    let cloud_mysql = state.mysql.clone();
    tokio::spawn(async move {
        if let Err(error) = crate::initialization::cloud_plugins(&cloud_mysql).await {
            tracing::error!(%error, "cloud built-in publication failed; backend remains available");
        }
    });
    Ok(state)
}

pub async fn clients() -> Result<(MysqlService, Option<RedisService>)> {
    let database =
        config::DatabaseConfig::from_env().context("failed to load database configuration")?;
    let redis_config =
        config::RedisConfig::from_env().context("failed to load redis configuration")?;
    let mysql = super::mysql::connect_read_write(
        &database.mysql_url(),
        database.mysql_slave_url().as_deref(),
    )?;
    let redis = match super::redis::shared(&redis_config).await {
        Ok(service) => Some(service),
        Err(error) => {
            tracing::warn!(%error, "failed to connect Redis service; continuing without Redis-backed caches");
            None
        }
    };
    Ok((mysql, redis))
}

pub async fn build_with_clients(
    mysql: MysqlService,
    redis: Option<RedisService>,
) -> Result<AppState> {
    build_with_startup_state(mysql, redis, None).await
}

async fn build_with_startup_state(
    mysql: MysqlService,
    redis: Option<RedisService>,
    admin_password_setup_required_at_startup: Option<bool>,
) -> Result<AppState> {
    // `Settings.LOCAL_DEVICE_COMMANDS` is validated while the source process
    // starts; an invalid value fails startup instead of the first command.
    crate::device_commands::init_from_env().context("failed to load LOCAL_DEVICE_COMMANDS")?;

    let config = OidcConfig::from_env();
    let oidc = Arc::new(OidcService::new(&config).context("failed to build OIDC provider client")?);

    // Applications may replace the default callback before routes are assembled.
    let oidc_callback: Arc<dyn oidc_callback::OidcCallbackHandler + Send + Sync> =
        Arc::new(oidc_callback::DefaultOidcCallbackHandler);

    let auth = config::AuthConfig::from_env();
    let redis_config =
        config::RedisConfig::from_env().context("failed to load redis configuration")?;

    let internal_chat = config::InternalChatConfig::from_env();
    let jwt_algorithm = auth.algorithm.clone();
    let mut jwt_secret_keys = vec![std::sync::Arc::from(auth.jwt_key.as_str())];
    for legacy in auth.legacy_jwt_keys.iter() {
        let candidate: std::sync::Arc<str> = std::sync::Arc::from(legacy.as_str());
        if !jwt_secret_keys.contains(&candidate) {
            jwt_secret_keys.push(candidate);
        }
    }
    let attachment_http = attachments::minio_client::build_client()?;
    let decision_http = wegent_model_decisions::build_client()?;
    let url_metadata_http =
        wegent_web_content::build_client().context("failed to build the url-metadata client")?;
    let celery = if redis.is_some() {
        super::redis::celery_broker(&redis_config).await
    } else {
        crate::CeleryBroker::new(None, None)
    };
    // `executor_version_service` is created once with the application's Redis
    // service: its refresh worker is started here, at process startup, so a
    // device listing only enqueues the refresh a cache miss requires.
    let executor_version =
        crate::executor_version::ExecutorVersionService::from_redis(redis.clone())
            .context("failed to build the executor-version service")?;
    let socketio_config = redis
        .as_ref()
        .map(|_| wegent_backend_config::SocketIoRedisConfig::from_env())
        .transpose()
        .context("failed to configure Socket.IO Redis")?;
    // Subscribe during adapter setup. The first probe belongs to the end of
    // startup, after the initial background scans and terminal subscription.
    let socketio_rpc = Some(crate::socketio_rpc::SocketIoRpc::start_subscriber(
        &redis_config,
        socketio_config,
    ));
    // The Socket.IO Redis adapter keeps its own connection, like the source's
    // `ObservedRedisManager`; adapter publishes must not share the shared
    // application session with plugin-write lease commands.
    let socketio_redis = if let Some(socketio_config) = socketio_config {
        match super::redis::socketio(&redis_config, socketio_config).await {
            Ok(service) => Some(service),
            Err(error) => {
                tracing::warn!(
                    %error,
                    "failed to connect the Socket.IO Redis adapter client"
                );
                None
            }
        }
    } else {
        None
    };
    // `session_manager.subscribe_callback_channel` for the create flow's
    // HTTP+Callback streaming branch. The SDK opens one dedicated Pub/Sub
    // connection per `subscribe`, so the provider only retains the service
    // handle. Without Redis the branch renders the source's subscribe failure
    // (`RuntimeError("Failed to subscribe to callback stream channel")`).
    let callback_subscriptions = redis.clone().map(
        |redis| -> Arc<dyn crate::responses::create::callback_source::CallbackSubscriptions> {
            Arc::new(
                crate::responses::create::callback_source::RedisCallbackSubscriptions::new(redis),
            )
        },
    );
    // `GET /api/git/repositories`: the retained provider HTTP client and the
    // process-owned background full-fetch worker are built here so the worker
    // is initialization-owned.
    let git_repositories = Arc::new(
        crate::git_repositories::GitRepositoriesService::new(redis.clone())
            .context("failed to build the repository-service client")?,
    );

    Ok(AppState {
        plugins: Default::default(),
        devices: Default::default(),
        builtin_history: Default::default(),
        plugin_write_tracker: Arc::default(),
        recovery_mode: crate::internal_callback::recovery::RecoveryMode::from_env(),
        completion_hooks: Default::default(),
        queue_scan: Default::default(),
        execution_queue: Default::default(),
        execution_requests: Default::default(),
        dispatch_resources: Default::default(),
        issue_page_cache: Default::default(),
        public_feedback_channel: false,
        issue_creation_notices: Default::default(),
        automation: Default::default(),
        issue_automation_events: Default::default(),
        background_jobs: crate::background_jobs::client_from_env()?,
        video_extensions: Arc::new(crate::background_jobs::video::DefaultVideoExtensions),
        entity_resolvers: crate::permissions::EntityResolvers::public(mysql.clone()),
        seed_tasks: crate::new_user_resources::default_tasks(mysql.clone()),
        user_profile: Arc::new(crate::user_profile::DefaultUserViewExtension),
        user_git_info: Arc::new(crate::user_profile::StoredGitInfo),
        dingtalk_channels: Default::default(),
        user_git_info_mask: Arc::new(crate::user_profile::NoGitInfoMasking),
        user_info_extension: Arc::new(crate::user_profile::NoUserInfoExtension),
        media_policy: Arc::new(crate::media_policy::DefaultMediaPolicy),
        external_media: Arc::new(crate::attachments::external_media::NoExternalMediaRelay),
        attachment_upload: Arc::new(crate::attachments::upload::MySqlStorageBackend),
        external_playback: Arc::new(crate::attachments::external_media::NoExternalPlaybackResolver),
        task_store: Arc::new(crate::task_store::DefaultTaskStore::new(mysql.clone())),
        workspace_repository: Arc::new(crate::subscription_workspaces::BaseWorkspaceRepository),
        user_reader: Arc::new(PublicUserReader::new(mysql.clone())),
        auth,
        internal_chat,
        jwt_secret_keys,
        jwt_algorithm,
        mysql,
        kind_cache_redis: None,
        admin_password_setup_required_at_startup,
        redis,
        socketio_redis,
        callback_subscriptions,
        celery,
        socketio_rpc,
        oidc_config: config,
        oidc,
        oidc_callback,
        shutdown: Arc::new(ShutdownState::default()),
        attachment_http,
        decision_http,
        model_discovery_http: crate::models_available::client()?,
        image_http: wegent_mcp_apis::image_client()?,
        url_metadata_http,
        erp: Arc::new(NoopErpProvider),
        issue_im_recipient: None,
        video_result_urls: Arc::new(crate::video_result_urls::NoVideoResultUrlRefresh),
        cloud_runtime_features: wegent_devices::device_upgrade::cloud_restart::from_env()?,
        cloud_device_destroyer: None,
        skill_market: crate::skill_market::SkillMarketRegistry::default(),
        mcp_providers: Arc::default(),
        interactive_form: crate::InteractiveFormRegistry::default(),
        card_tools: crate::CardTools::default(),
        executor_version,
        executor_manager: crate::executor_manager::ExecutorManager::from_env()
            .context("failed to build the executor-manager client")?,
        sites: Arc::new(
            crate::sites::SitesClient::from_env()
                .context("failed to build the Sites HTTP client")?,
        ),
        llm_proxy_credentials: Arc::new(crate::llm_proxy::StoredLlmProxyCredentials),
        repository_tokens: Arc::new(crate::repository_tokens::StoredRepositoryTokens),
        git_repositories,
        // The outbound token issuer's `_collect_extra_claims` seam: the
        // open-source core contributes no extra claims.
        token_issuer_extra_claims: Arc::new(crate::token_issuers::NoExtraClaims),
        // `create_response`'s background dispatch worker is spawned here so the
        // fire-and-forget executor/chat-shell dispatch is initialization-owned.
        responses_dispatch: Arc::new(crate::responses::dispatch::spawn()),
    })
}
