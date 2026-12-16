// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared application state: configuration plus the long-lived MySQL and
//! Redis services, the retained OIDC client, the employee directory, and the
//! graceful-shutdown flag.
use crate::config::AuthConfig;
use crate::config::InternalChatConfig;
use crate::config::OidcConfig;
use crate::erp_provider::ErpProvider;
use crate::oidc_callback::OidcCallbackHandler;
use crate::oidc_service::OidcService;
use crate::shutdown_state::ShutdownState;
use crate::user_reader::UserByIdReader;
use std::sync::Arc;

/// Application-wide state retained for the process lifetime.
pub struct AppState {
    /// Startup-owned, account-coalesced cold-history follow-up admission.
    pub builtin_history: wegent_plugin_runtime::BuiltinHistoryQueue,
    pub(crate) recovery_mode: crate::internal_callback::recovery::RecoveryMode,
    /// Weak access for response streams that outlive their request borrow.
    pub(crate) completion_app: std::sync::OnceLock<std::sync::Weak<AppState>>,
    pub(crate) issue_page_cache: wegent_project_coordination::loop_item_pages::IssuePageCache,
    pub(crate) unbound_projection_cache:
        crate::socketio::device_unbound_projection_cache::UnboundProjectionCache,
    pub(crate) issue_creation_notices: crate::cloud_projects::issue_creation::delivery::Queue,
    /// Explicit Rust task ownership; initialized after deployment-specific injection.
    pub background_jobs: crate::background_jobs::BackgroundJobsClient,
    pub video_extensions: Arc<dyn crate::background_jobs::video::VideoExtensions>,
    pub entity_resolvers: crate::permissions::EntityResolvers,
    /// Default-resource Task/Workspace storage, selected by the application.
    pub seed_tasks: Arc<dyn crate::new_user_resources::tasks::TaskResources>,
    pub user_profile: Arc<dyn crate::user_profile::UserViewExtension>,
    /// Current-user `GET /api/users/me` `git_info` resolution. The public
    /// default renders the stored column.
    pub user_git_info: Arc<dyn crate::user_profile::UserGitInfoProvider>,
    /// Post-update `git_info` masking for `PUT /api/users/me`. The public
    /// default returns no mask, so the public update emits no second write; an
    /// application whose deployment keeps placeholder Git credentials registers
    /// its own implementation before route construction.
    pub user_git_info_mask: Arc<dyn crate::user_profile::UserGitInfoMasker>,
    /// Deployment patch applied to the execution request's `user` object.
    pub user_info_extension: Arc<dyn crate::user_profile::UserInfoExtension>,
    pub media_policy: Arc<dyn crate::media_policy::MediaPolicy>,
    /// `_stream_external_attachment`: the registered external media playback
    /// resolvers and their relay. The public default resolves nothing.
    pub external_media: Arc<dyn crate::attachments::external_media::ExternalMediaRelay>,
    /// `POST /api/attachments/upload`'s application-owned storage backend and
    /// best-effort source image upload. The public default
    /// keeps bytes in `subtask_contexts.binary_data` and uploads no image.
    pub attachment_upload: Arc<dyn crate::attachments::upload::AttachmentUploadBackend>,
    /// `resolve_external_attachment_playback` for the chat-history video
    /// blocks. The public default resolves nothing.
    pub external_playback: Arc<dyn crate::attachments::external_media::ExternalPlaybackResolver>,
    pub document_download_policy: Arc<dyn crate::knowledge_download_policy::DocumentDownloadPolicy>,
    /// Task and subtask row reads. The public default reads the single
    /// `tasks` / `subtasks` tables; an application whose deployment resolves
    /// task storage differently registers its own implementation before route
    /// construction.
    pub task_store: Arc<dyn crate::task_store::TaskStore>,
    /// Lookup strategy for Workspace resources referenced by subscriptions.
    pub workspace_repository: Arc<dyn crate::subscription_workspaces::WorkspaceRepository>,
    pub auth: AuthConfig,
    pub internal_chat: InternalChatConfig,
    /// JWT decode keys for the plugins-installed endpoint (active first,
    /// then `JWT_LEGACY_SECRET_KEYS`), as `Arc<str>` handles.
    pub jwt_secret_keys: Vec<std::sync::Arc<str>>,
    pub jwt_algorithm: String,
    pub mysql: brz_mysql::MysqlService,
    pub(crate) admin_password_setup_required_at_startup: Option<bool>,
    pub redis: Option<brz_redis::RedisService>,
    /// The Socket.IO Redis adapter's own client (`sio.emit`). The source's
    /// adapter keeps a connection separate from the application client, so an
    /// adapter publish must not share a session with plugin-write leases.
    pub socketio_redis: Option<brz_redis::RedisService>,
    /// `session_manager.subscribe_callback_channel`
    /// (`app/services/chat/storage/session.py:613-660`): the provider that
    /// opens the dedicated Redis Pub/Sub subscription the HTTP+Callback
    /// streaming branch reads (`callback:channel:{subtask_id}`).
    pub(crate) callback_subscriptions: Option<
        std::sync::Arc<dyn crate::responses::create::callback_source::CallbackSubscriptions>,
    >,
    /// Process-lifetime Celery publisher for work the source detaches from a
    /// request (`index_document_task.delay(...)`). Its subscriber keeps the
    /// result-backend lane off the shared Redis writer session.
    pub celery: crate::CeleryBroker,
    /// Process-owned Socket.IO Redis-adapter subscription used by migrated
    /// handlers that perform an interactive `sio.call` round trip.
    pub socketio_rpc: Option<std::sync::Arc<crate::socketio_rpc::SocketIoRpc>>,
    pub oidc_config: OidcConfig,
    pub oidc: Arc<OidcService>,
    /// Callback selected by the application before route construction.
    pub oidc_callback: std::sync::Arc<dyn OidcCallbackHandler + Send + Sync>,
    pub(crate) shutdown: std::sync::Arc<ShutdownState>,
    /// Storage-object HTTP client for the attachment download path
    /// (`MinIOStorageBackend`); shares no state with the OIDC client.
    pub attachment_http: brz_http::Client,
    /// `GET /api/utils/url-metadata`'s page-fetch client
    /// (`app.services.url_metadata.fetch_url_metadata`): a process-lifetime
    /// redirect-following client with the source's 5-second timeout.
    pub url_metadata_http: brz_http::Client,
    /// Single-attempt decision provider client: no redirects and a 30s budget.
    pub decision_http: brz_http::Client,
    /// Optional employee directory. The public default returns no external
    /// employee identities or department memberships.
    pub erp: std::sync::Arc<dyn ErpProvider + Send + Sync>,
    pub issue_im_recipient: Option<Arc<dyn wegent_project_notifications::IssueImRecipientResolver>>,
    /// Video URL refresh for assembled task detail responses. The public
    /// default leaves every result payload unchanged.
    pub video_result_urls: Arc<dyn crate::video_result_urls::VideoResultUrlRefresh>,
    /// `userReader.get_by_id` strategy. The public default is the direct
    /// SQL reader; an application whose deployment replaces the reader
    /// (for example with a read-through cache) registers its own
    /// implementation before route construction.
    pub user_reader: Arc<dyn UserByIdReader>,
    /// Skill market providers for `GET /api/skill-market/search`. The public
    /// default registers none; an application with a market registers its
    /// provider before route construction.
    pub skill_market: crate::skill_market::SkillMarketRegistry,
    /// MCP provider plugins for `POST /api/mcp-providers/{provider_key}/servers`.
    /// The public default registers none; an application with providers
    /// registers its plugins before route construction.
    pub mcp_providers: Arc<crate::mcp_providers::McpProviderRegistry>,
    /// `interactive_form_question` question normalizers
    /// (`app/services/interactive_form_extensions.py`). The public default
    /// registers none; an application registers its normalizers before route
    /// construction.
    pub interactive_form: crate::InteractiveFormRegistry,
    /// `GET /api/devices` `runtime_features` projection for the cloud device
    /// group. The public default renders none; an application whose
    /// configured cloud store projects cached Runtime features registers its
    /// own implementation before route construction.
    pub cloud_runtime_features: Arc<dyn crate::devices::CloudRuntimeFeatures>,
    pub cloud_device_destroyer: Option<Arc<dyn crate::cloud_device_deletion::CloudDeviceDestroyer>>,
    /// `executor_version_service`: the cached executor version every device
    /// listing reads, plus the process-owned background refresh its cache miss
    /// starts. Built with the process Redis service at startup.
    pub executor_version: crate::executor_version::ExecutorVersionService,
    /// Retained executor-manager HTTP client for the task delete path's
    /// sandbox/executor cleanup calls.
    pub executor_manager: crate::executor_manager::ExecutorManager,
    /// Retained Sites project-API client for `GET /api/sites`. Built once at
    /// startup from `SITES_API_BASE_URL` / `SITES_API_TOKEN`; a missing base
    /// URL is rendered per request as the `503 sites_not_available` body.
    pub sites: Arc<crate::sites::SitesClient>,
    /// Provider credential resolution shared by the LLM and decision gateways.
    /// The public default returns the processed Model CRD value; an application
    /// whose Model CRDs carry user-scoped
    /// placeholders registers its own resolver before route construction.
    pub llm_proxy_credentials: Arc<dyn crate::llm_proxy::LlmProxyCredentials>,
    /// `gitlab_provider_patch._resolve_tokens_for_user`: stored `"***"` GitLab
    /// tokens for `GET /api/git/repositories`. The public default keeps the
    /// stored value.
    pub repository_tokens: Arc<dyn crate::repository_tokens::RepositoryTokenResolver>,
    /// `GET /api/git/repositories` aggregation: the retained provider HTTP
    /// client, the domain cache adapter, and the background full-fetch worker.
    pub git_repositories: Arc<crate::git_repositories::GitRepositoriesService>,
    /// `create_response`'s background execution dispatch: one process-owned
    /// worker built at startup so the fire-and-forget executor/chat-shell
    /// dispatch is initialization-owned rather than a request-owned task.
    pub responses_dispatch: std::sync::Arc<crate::responses::dispatch::ResponsesDispatch>,
    /// `OutboundTokenService._collect_extra_claims`: extra JWT claims for
    /// `POST /api/v1/token-issuers/{issuer_id}/issue`. The public default
    /// contributes none; an application whose deployment patches the source
    /// service (for example to inject `employee_id`) registers its own
    /// implementation before route construction.
    pub token_issuer_extra_claims: Arc<dyn crate::token_issuers::OutboundTokenExtraClaims>,
    /// `set_external_knowledge_auth_handler`: the external knowledge MCP
    /// caller resolution. The public default resolves a personal API key; an
    /// internal deployment registers a handler that also accepts its gateway
    /// employee header.
    pub external_knowledge_auth: Arc<dyn crate::ExternalKnowledgeAuth>,
}

impl AppState {
    pub(crate) fn unbound_projection_redis(&self) -> Option<&brz_redis::RedisService> {
        self.redis.as_ref().or(self.socketio_redis.as_ref())
    }

    pub(crate) async fn invalidate_unbound_projection(&self, runtime_task_id: &str) {
        let task_id = runtime_task_id.trim();
        if task_id.is_empty() {
            return;
        }
        self.unbound_projection_cache.invalidate(task_id);
        let Some(primary) = self.unbound_projection_redis() else {
            return;
        };
        if let Err(error) =
            crate::socketio::device_unbound_projection_cache::redis_mark_bound(primary, task_id)
                .await
        {
            if let (Some(_), Some(secondary)) = (self.redis.as_ref(), self.socketio_redis.as_ref())
                && crate::socketio::device_unbound_projection_cache::redis_mark_bound(
                    secondary, task_id,
                )
                .await
                .is_ok()
            {
                return;
            }
            tracing::warn!(
                %error,
                task_id,
                "Cross-replica unbound projection tombstone write failed"
            );
        }
    }

    pub(crate) fn llm_model_lookup(&self) -> crate::llm_proxy::ModelLookup<'_> {
        crate::llm_proxy::ModelLookup {
            mysql: &self.mysql,
            redis: self.redis.as_ref(),
            entity_resolvers: &self.entity_resolvers,
        }
    }

    pub(crate) fn plugin_runtime_state(&self) -> wegent_plugin_runtime::PluginState {
        wegent_plugin_runtime::PluginState {
            builtin_history: self.builtin_history.clone(),
            mysql: self.mysql.clone(),
            redis: self.redis.clone(),
            socketio_redis: self.socketio_redis.clone(),
            auth: self.auth.clone(),
            attachment_http: self.attachment_http.clone(),
            entity_resolvers: self.entity_resolvers.clone(),
            socketio_rpc: self.socketio_rpc.clone(),
        }
    }

    pub(crate) fn devices_state(&self) -> wegent_devices::DevicesState {
        wegent_devices::DevicesState {
            mysql: self.mysql.clone(),
            redis: self.redis.clone(),
            socketio_redis: self.socketio_redis.clone(),
            task_store: Arc::clone(&self.task_store),
            cloud_runtime_features: Arc::clone(&self.cloud_runtime_features),
            executor_version: self.executor_version.clone(),
            socketio_rpc: self.socketio_rpc.clone(),
        }
    }

    /// Build identity dependencies after all deployment-owned services have been injected.
    pub fn authentication_services(&self) -> Arc<wegent_identity::AuthServices> {
        Arc::new(wegent_identity::AuthServices {
            auth: self.auth.clone(),
            mysql: self.mysql.clone(),
            admin_password_setup_required_at_startup: self.admin_password_setup_required_at_startup,
            jwt_secret_keys: self.jwt_secret_keys.clone(),
            jwt_algorithm: self.jwt_algorithm.clone(),
            internal_chat: self.internal_chat.clone(),
            user_reader: Arc::clone(&self.user_reader),
            runtime_model_keys: Arc::new(crate::runtime_model_auth::RuntimeModelKeys(
                self.mysql.clone(),
            )),
        })
    }
}
