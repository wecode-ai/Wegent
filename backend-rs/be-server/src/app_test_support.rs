// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Public application defaults with explicit, isolated test dependencies.
use crate::{config, state::AppState};
use std::sync::Arc;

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
        user_info_extension: Arc::new(crate::user_profile::NoUserInfoExtension),
        robot_admission_cursor: Default::default(),
        completion_app: std::sync::OnceLock::new(),
        callback_subscriptions: None,
        background_jobs: crate::background_jobs::BackgroundJobsClient::new(
            crate::background_jobs::config::BackgroundJobsConfig {
                scheduler_enabled: true,
                worker_enabled: true,
                job_allowlist: Default::default(),
                shutdown_grace: std::time::Duration::from_secs(30),
            },
        ),
        video_extensions: Arc::new(crate::background_jobs::video::DefaultVideoExtensions),
        entity_resolvers: crate::permissions::EntityResolvers::public(mysql.clone()),
        seed_tasks: crate::new_user_resources::default_tasks(mysql.clone()),
        user_profile: Arc::new(crate::user_profile::DefaultUserViewExtension),
        user_git_info: Arc::new(crate::user_profile::StoredGitInfo),
        user_git_info_mask: Arc::new(crate::user_profile::NoGitInfoMasking),
        media_policy: Arc::new(crate::media_policy::DefaultMediaPolicy),
        external_media: Arc::new(crate::attachments::external_media::NoExternalMediaRelay),
        attachment_upload: Arc::new(crate::attachments::upload::MySqlStorageBackend),
        external_playback: Arc::new(crate::attachments::external_media::NoExternalPlaybackResolver),
        document_download_policy: Arc::new(
            crate::knowledge_download_policy::DefaultDocumentDownloadPolicy,
        ),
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
        redis: None,
        celery: crate::celery_broker::CeleryBroker::new(None),
        socketio_rpc: None,
        oidc: Arc::new(crate::oidc_service::OidcService::new(&oidc_config).unwrap()),
        oidc_config,
        oidc_callback: Arc::new(crate::oidc_callback::DefaultOidcCallbackHandler),
        shutdown: Arc::new(crate::shutdown_state::ShutdownState::default()),
        attachment_http: wegent_storage::minio_client::build_client().unwrap(),
        decision_http: wegent_model_decisions::build_client().unwrap(),
        url_metadata_http: wegent_web_content::build_client().unwrap(),
        erp: Arc::new(crate::erp_provider::NoopErpProvider),
        issue_im_recipient: None,
        video_result_urls: Arc::new(crate::video_result_urls::NoVideoResultUrlRefresh),
        cloud_runtime_features: Arc::new(crate::devices::NoCloudRuntimeFeatures),
        cloud_device_destroyer: None,
        unique_app_device_names: false,
        skill_market: crate::skill_market::SkillMarketRegistry::default(),
        mcp_providers: Arc::default(),
        interactive_form: crate::InteractiveFormRegistry::default(),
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
        external_knowledge_auth: Arc::new(crate::PersonalApiKeyAuth),
        responses_dispatch: Arc::new(crate::responses::dispatch::spawn()),
    })
}

pub(crate) const PROJECT_CHAT_MESSAGES_DDL: &str = "CREATE TABLE project_chat_messages(id BIGINT AUTO_INCREMENT PRIMARY KEY,message_id VARCHAR(64) NOT NULL UNIQUE,client_message_id VARCHAR(64) NOT NULL DEFAULT '',project_id VARCHAR(64) NOT NULL DEFAULT '',task_id VARCHAR(64) NOT NULL DEFAULT '',sender_type VARCHAR(32) NOT NULL DEFAULT 'agent',sender_id VARCHAR(64) NOT NULL DEFAULT '',sender_name VARCHAR(255) NOT NULL DEFAULT '',message_type VARCHAR(32) NOT NULL DEFAULT 'run',content TEXT NOT NULL,metadata JSON NOT NULL,trigger_message_id VARCHAR(64) NOT NULL DEFAULT '',reply_to_message_id VARCHAR(64) NOT NULL DEFAULT '',thread_root_message_id VARCHAR(64) NOT NULL DEFAULT '',agent_id VARCHAR(64) NOT NULL DEFAULT '',runtime_device_id VARCHAR(64) NOT NULL DEFAULT '',runtime_task_id VARCHAR(64) NOT NULL DEFAULT '',runtime_activity_key VARCHAR(64) NULL UNIQUE,deleted_at DATETIME(6) NOT NULL DEFAULT '1970-01-01 00:00:00',status VARCHAR(32) NOT NULL,created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB";
