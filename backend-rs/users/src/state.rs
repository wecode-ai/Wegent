//! Retained account services supplied by application composition.
use crate::user_profile::UserGitInfoMasker;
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

/// Revoke live delegated sessions only after a change of authority commits.
#[async_trait::async_trait]
pub trait BotAccessNotifier: Send + Sync {
    async fn revoked(&self, actor_id: i32, bot_id: i32);
}

pub struct AccountNotifications {
    pub default_device: Arc<dyn DefaultDeviceNotifier>,
    pub bot_access: Arc<dyn BotAccessNotifier>,
}

/// Services shared by profile edits and first-login Git account updates.
pub struct ProfileUpdates {
    pub mysql: brz_mysql::MysqlService,
    pub user_git_info_mask: Arc<dyn UserGitInfoMasker>,
    pub user_reader: Arc<dyn wegent_identity::user_reader::UserByIdReader>,
    pub git_http: brz_http::Client,
}
