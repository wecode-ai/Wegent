// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Public application defaults with explicit, isolated test dependencies.
use crate::{config, state::AppState};
use std::sync::Arc;
use std::time::Duration;

#[path = "../tests/support/engineio_poll_client.rs"]
pub(crate) mod engineio_poll_client;

/// Real authentication requests can include cold signing-key setup or Redis
/// lease work before the server sends the first response byte.
pub(crate) fn auth_http_client_builder() -> brz_http::ClientBuilder {
    brz_http::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .read_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
}

/// Exercise a prospective route cutover without changing the shipped table.
pub(crate) fn cutover_route_table(rules: &[(&str, &[&str])]) -> crate::RouteTable {
    let routes = rules
        .iter()
        .map(|&(path, methods)| crate::RouteRule {
            path: path.into(),
            methods: methods.iter().map(|method| (*method).into()).collect(),
            admission: None,
        })
        .collect();
    crate::RouteTable::compile(crate::RoutesConfig {
        routes,
        ..Default::default()
    })
    .expect("test cutover rules compile")
}

pub(crate) fn app(mysql: brz_mysql::MysqlService) -> Arc<AppState> {
    let auth = config::AuthConfig {
        jwt_key: "attachment-contract-test-key".into(),
        legacy_jwt_keys: vec![],
        algorithm: "HS256".into(),
    };
    let oidc_config = config::OidcConfig::default();
    Arc::new(AppState {
        plugins: Default::default(),
        devices: Default::default(),
        builtin_history: Default::default(),
        plugin_write_tracker: Arc::default(),
        recovery_mode: Default::default(),
        user_info_extension: Arc::new(crate::user_profile::NoUserInfoExtension),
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
        callback_subscriptions: None,
        background_jobs: crate::background_jobs::BackgroundJobsClient::new(
            crate::background_jobs::config::BackgroundJobsConfig {
                scheduler_enabled: true,
                worker_enabled: true,
                shutdown_grace: std::time::Duration::from_secs(30),
            },
        ),
        video_extensions: Arc::new(crate::background_jobs::video::DefaultVideoExtensions),
        entity_resolvers: crate::permissions::EntityResolvers::public(mysql.clone()),
        seed_tasks: crate::new_user_resources::default_tasks(mysql.clone()),
        user_profile: Arc::new(crate::user_profile::DefaultUserViewExtension),
        user_git_info: Arc::new(crate::user_profile::StoredGitInfo),
        dingtalk_channels: Default::default(),
        user_git_info_mask: Arc::new(crate::user_profile::NoGitInfoMasking),
        media_policy: Arc::new(crate::media_policy::DefaultMediaPolicy),
        external_media: Arc::new(crate::attachments::external_media::NoExternalMediaRelay),
        attachment_upload: Arc::new(crate::attachments::upload::MySqlStorageBackend),
        external_playback: Arc::new(crate::attachments::external_media::NoExternalPlaybackResolver),
        task_store: Arc::new(crate::task_store::DefaultTaskStore::new(mysql.clone())),
        workspace_repository: Arc::new(crate::subscription_workspaces::BaseWorkspaceRepository),
        user_reader: Arc::new(crate::user_reader::PublicUserReader::new(mysql.clone())),
        jwt_secret_keys: vec![Arc::from(auth.jwt_key.as_str())],
        jwt_algorithm: auth.algorithm.clone(),
        auth,
        internal_chat: config::InternalChatConfig {
            internal_service_token: None,
            max_extracted_text_length: 500_000,
            attachment_inject_max_chars: 32_000,
        },
        mysql,
        kind_cache_redis: None,
        admin_password_setup_required_at_startup: None,
        redis: None,
        socketio_redis: None,
        celery: crate::celery_broker::CeleryBroker::new(None, None),
        socketio_rpc: None,
        oidc: Arc::new(crate::oidc_service::OidcService::new(&oidc_config).unwrap()),
        oidc_config,
        oidc_callback: Arc::new(crate::oidc_callback::DefaultOidcCallbackHandler),
        shutdown: Arc::new(crate::shutdown_state::ShutdownState::default()),
        attachment_http: wegent_storage::minio_client::build_client().unwrap(),
        decision_http: wegent_model_decisions::build_client().unwrap(),
        model_discovery_http: crate::models_available::client().unwrap(),
        image_http: wegent_mcp_apis::image_client().unwrap(),
        url_metadata_http: wegent_web_content::build_client().unwrap(),
        erp: Arc::new(crate::erp_provider::NoopErpProvider),
        issue_im_recipient: None,
        video_result_urls: Arc::new(crate::video_result_urls::NoVideoResultUrlRefresh),
        cloud_runtime_features: Arc::new(crate::devices::NoCloudRuntimeFeatures),
        cloud_device_destroyer: None,
        skill_market: crate::skill_market::SkillMarketRegistry::default(),
        mcp_providers: Arc::default(),
        interactive_form: crate::InteractiveFormRegistry::default(),
        card_tools: crate::CardTools::default(),
        executor_version: crate::executor_version::ExecutorVersionService::from_redis(None)
            .unwrap(),
        executor_manager: crate::executor_manager::ExecutorManager::new("http://127.0.0.1:1")
            .unwrap(),
        sites: Arc::new(
            crate::sites::SitesClient::with_settings("", "", std::time::Duration::from_secs(1))
                .unwrap(),
        ),
        llm_proxy_credentials: Arc::new(crate::llm_proxy::StoredLlmProxyCredentials),
        repository_tokens: Arc::new(crate::repository_tokens::StoredRepositoryTokens),
        git_repositories: Arc::new(
            crate::git_repositories::GitRepositoriesService::new(None).unwrap(),
        ),
        token_issuer_extra_claims: Arc::new(crate::token_issuers::NoExtraClaims),
        responses_dispatch: Arc::new(crate::responses::dispatch::spawn()),
    })
}

pub(crate) use wegent_backend_test_support::PROJECT_CHAT_MESSAGES_DDL;

pub(crate) const WEWORK_NOTIFICATIONS_DDL: &str = "CREATE TABLE wework_notifications (
    id VARCHAR(36) PRIMARY KEY,
    user_id BIGINT NOT NULL,
    actor_user_id BIGINT NOT NULL,
    kind VARCHAR(64) NOT NULL,
    title VARCHAR(256) NOT NULL,
    body TEXT NOT NULL,
    url VARCHAR(2048) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME(6) NOT NULL,
    is_read BOOLEAN NOT NULL,
    read_status_changed_at DATETIME(6) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4";

pub(crate) fn server_routes(
    state: Arc<AppState>,
) -> Result<brz_http_server::Router<crate::auth::AppAuthenticator>, brz_http_server::RegistryError>
{
    let mutations = state.completion_hooks().mutations.clone();
    let project = crate::startup::routes::project_state(&state);
    crate::startup::routes::server_routes(&state, project, mutations, state.onboarding_resources())
}
