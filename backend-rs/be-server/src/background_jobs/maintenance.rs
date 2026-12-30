//! Periodic maintenance handlers over the final application dependencies.

use crate::repository_tokens::{RepositoryCredential, RepositoryTokenResolver};
use anyhow::{Context, Result};
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json};
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use wegent_identity::repository_credentials::{decrypt_git_token, is_token_encrypted};

use super::BackgroundJobRegistry;

const ISSUE_SHARE_CLEANUP: &str = "issue_share_cleanup";
pub(super) const COMMENT_RETENTION: &str = "stand_in_comment_retention";
const REPOSITORY_UPDATE: &str = "repository_update";

#[derive(FromMysqlRow)]
struct RepositoryUser {
    id: i32,
    user_name: String,
    // SQL NULL and a JSON null both represent a user without credentials.
    git_info: Option<Json<Option<Vec<RepositoryCredential>>>>,
}

impl RepositoryUser {
    fn credentials(&mut self) -> &mut [RepositoryCredential] {
        self.git_info
            .as_mut()
            .and_then(|v| v.0.as_deref_mut())
            .unwrap_or_default()
    }
}

// Share cleanup and comment retention are independent of repository updates.
pub(super) fn register_native(
    registry: &mut BackgroundJobRegistry,
    mysql: MysqlService,
    redis: Option<RedisService>,
    background_jobs: super::BackgroundJobsClient,
    http: brz_http::Client,
) -> Result<()> {
    let cleanup_mysql = mysql.clone();
    registry.register(ISSUE_SHARE_CLEANUP, move |_, _| {
        let mysql = cleanup_mysql.clone();
        let http = http.clone();
        async move { crate::personal_issues::share::retry_deleted_shares(&mysql, &http).await }
    })?;
    registry.interval(ISSUE_SHARE_CLEANUP, Duration::from_secs(600), false)?;
    registry.register(COMMENT_RETENTION, move |context, _| {
        let mysql = mysql.clone();
        let redis = redis.clone();
        let background_jobs = background_jobs.clone();
        async move {
            Ok(super::with_lock_watchdog(
                &background_jobs,
                &context,
                "wegent:lock:stand_in_comment_retention",
                Duration::from_secs(60),
                || {
                    crate::stand_in_comment_events::retention::prune(
                        &mysql,
                        redis.as_ref(),
                        &context,
                    )
                },
            )
            .await?
            .unwrap_or_else(|| json!({"skipped":"lock_busy"})))
        }
    })?;
    registry.interval(COMMENT_RETENTION, Duration::from_secs(60), false)?;
    Ok(())
}

pub(super) fn register(
    registry: &mut BackgroundJobRegistry,
    mysql: MysqlService,
    redis: Option<RedisService>,
    background_jobs: super::BackgroundJobsClient,
    repository_tokens: Arc<dyn RepositoryTokenResolver>,
    git_repositories: Arc<crate::GitRepositoriesService>,
) -> Result<()> {
    let interval = crate::config::env_or_dotenv("REPO_UPDATE_INTERVAL_SECONDS")
        .map(|value| value.parse::<u64>())
        .transpose()?
        .unwrap_or(3600);
    registry.register(REPOSITORY_UPDATE, move |context, _| {
        let mysql = mysql.clone();
        let redis = redis.clone();
        let background_jobs = background_jobs.clone();
        let repository_tokens = repository_tokens.clone();
        let git_repositories = git_repositories.clone();
        async move {
            Ok(super::with_lock_watchdog(
                &background_jobs,
                &context,
                "repository_update_lock",
                Duration::from_secs(interval.saturating_sub(10).max(10)),
                || {
                    refresh_repositories(
                        &mysql,
                        redis.as_ref(),
                        &repository_tokens,
                        &git_repositories,
                        context.clone(),
                    )
                },
            )
            .await?
            .unwrap_or_else(|| json!({"skipped":"lock_busy"})))
        }
    })?;
    registry.max_failures(REPOSITORY_UPDATE, 1)?;
    registry.timeout(REPOSITORY_UPDATE, None)?;
    registry.startup(REPOSITORY_UPDATE, Duration::ZERO)?;
    registry.interval(REPOSITORY_UPDATE, Duration::from_secs(interval), false)
}

async fn refresh_repositories(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    repository_tokens: &Arc<dyn RepositoryTokenResolver>,
    git_repositories: &Arc<crate::git_repositories::GitRepositoriesService>,
    context: brz_schedule::JobContext,
) -> Result<Value> {
    redis.context("repository maintenance requires durable Redis cache")?;
    // Read snapshots without holding a transaction during provider HTTP calls.
    let sql = "SELECT id, user_name, git_info FROM users WHERE is_active = true";
    let mut users: Vec<RepositoryUser> = mysql
        .fetch_all(sql, ())
        .await
        .context("failed to load repository users")?;
    prepare_snapshots(&mut users, repository_tokens.as_ref(), || {
        context.cancellation.is_cancelled()
    })
    .await?;
    let mut refreshed = 0;
    let mut skipped = 0;
    let mut failed = 0;
    for user in users {
        if context.cancellation.is_cancelled() {
            anyhow::bail!("repository refresh cancelled");
        }
        let result = git_repositories
            .refresh_user_repositories(
                user.id,
                &user.user_name,
                user.git_info.and_then(|value| value.0).unwrap_or_default(),
            )
            .await;
        refreshed += result.refreshed;
        skipped += result.skipped;
        failed += result.failed;
    }
    Ok(json!({"refreshed":refreshed,"skipped":skipped,"failed":failed}))
}

async fn prepare_snapshots(
    users: &mut [RepositoryUser],
    resolver: &dyn RepositoryTokenResolver,
    cancelled: impl Fn() -> bool,
) -> Result<()> {
    for user in users.iter_mut() {
        for entry in user.credentials() {
            if is_token_encrypted(&entry.git_token) {
                entry.git_token = decrypt_git_token(&entry.git_token).map_err(|_| {
                    anyhow::anyhow!("repository credential decryption is misconfigured")
                })?;
            }
        }
    }
    // get_all_users resolves each user's masked credentials, in row order,
    // before the job begins any per-domain cache or HTTP operations.
    for user in users.iter_mut() {
        if cancelled() {
            anyhow::bail!("repository refresh cancelled");
        }
        if let Some(Json(Some(entries))) = &mut user.git_info
            && entries
                .iter()
                .any(RepositoryCredential::is_gitlab_placeholder)
        {
            resolver.prepare_snapshot(&user.user_name, entries).await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Lookup(std::sync::Mutex<Vec<String>>);

    #[async_trait::async_trait]
    impl RepositoryTokenResolver for Lookup {
        async fn prepare_snapshot(&self, username: &str, _entries: &mut [RepositoryCredential]) {
            self.0.lock().unwrap().push(username.to_owned());
        }
    }

    fn user(name: &str, info: Value) -> RepositoryUser {
        RepositoryUser {
            id: 1,
            user_name: name.into(),
            git_info: Some(Json(serde_json::from_value(info).unwrap())),
        }
    }

    #[tokio::test]
    async fn resolves_once_per_active_user_in_snapshot_order() {
        let masked = json!({"type":"gitlab", "git_token":"***", "git_login":"another-login"});
        let mut users = vec![
            user("first", json!([masked, masked])),
            user("empty", Value::Null),
            user("stored", json!([{"type":"gitlab","git_token":"abc"}])),
            user("other", json!([{"type":"github","git_token":"***"}])),
            user("last", json!([masked])),
        ];
        let lookup = Lookup::default();
        prepare_snapshots(&mut users, &lookup, || false)
            .await
            .unwrap();
        assert_eq!(users.len(), 5);
        assert_eq!(*lookup.0.lock().unwrap(), ["first", "last"]);
    }
}
