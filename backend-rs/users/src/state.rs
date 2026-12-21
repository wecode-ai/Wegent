//! Retained account services supplied by application composition.
use crate::user_profile::{UserGitInfoMasker, UserGitInfoProvider, UserViewExtension};
use std::sync::Arc;

/// Deployments route the owner-scoped task lookup to their task store.
#[async_trait::async_trait]
pub trait RuntimeTaskScope: Send + Sync {
    async fn is_project_group(&self, task: i64, owner: i64) -> brz_mysql::MysqlResult<bool>;
}

/// Runs on the application's channel and device services after a profile commit.
#[async_trait::async_trait]
pub trait DefaultDeviceNotifier: Send + Sync {
    async fn changed(&self, user_id: i32, target: &str);
}

pub struct AppState {
    pub onboarding: Arc<wegent_onboarding::state::AppState>,
    pub seed_tasks: Arc<dyn wegent_onboarding::new_user_resources::tasks::TaskResources>,
    pub device_notifier: Arc<dyn DefaultDeviceNotifier>,
    pub runtime_task_scope: Arc<dyn RuntimeTaskScope>,
    pub mysql: brz_mysql::MysqlService,
    pub auth: wegent_backend_config::AuthConfig,
    pub user_profile: Arc<dyn UserViewExtension>,
    pub user_git_info: Arc<dyn UserGitInfoProvider>,
    pub user_git_info_mask: Arc<dyn UserGitInfoMasker>,
    pub user_reader: Arc<dyn wegent_identity::user_reader::UserByIdReader>,
    pub git_http: brz_http::Client,
}
