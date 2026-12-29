// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Selectively mirror approved upstreams without changing the stored schema.

mod publish;
use crate::background_jobs::{BackgroundJobRegistry, with_lock_watchdog};
use anyhow::Result;
use brz_mysql::FromMysqlRow;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use serde_json::{Value, json};
use std::time::Duration;
use wegent_plugin_package as package;
use wegent_storage::plugin_package as storage;

const SYNC: &str = "app.tasks.plugin_marketplace_tasks.sync_plugin_upstreams";
#[derive(FromMysqlRow)]
pub struct Upstream {
    pub id: i64,
    pub plugin_id: i64,
    pub provider: String,
    pub marketplace_name: String,
    pub remote_plugin_id: String,
    pub upstream_url: String,
    pub sync_policy: String,
}
const COLUMNS: &str =
    "id,plugin_id,provider,marketplace_name,remote_plugin_id,upstream_url,sync_policy";

pub(super) fn register(
    registry: &mut BackgroundJobRegistry,
    mysql: MysqlService,
    redis: Option<RedisService>,
    background_jobs: super::BackgroundJobsClient,
) -> Result<()> {
    registry.register(SYNC, move |context, _| {
        let mysql = mysql.clone();
        let redis = redis.clone();
        let background_jobs = background_jobs.clone();
        async move {
            Ok(with_lock_watchdog(
                &background_jobs,
                &context,
                "wegent:lock:sync_plugin_upstreams",
                Duration::from_secs(3600),
                || sync(&mysql, redis.as_ref(), &context),
            )
            .await?
            .unwrap_or_else(|| json!({"synced":0,"skipped":1})))
        }
    })?;
    registry.max_failures(SYNC, 1)?;
    registry.fixed_rate(SYNC, Duration::from_secs(6 * 3600), false)
}
async fn sync(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    context: &brz_schedule::JobContext,
) -> Result<Value> {
    let upstreams: Vec<Upstream> = mysql
        .fetch_all(
            format!("SELECT {COLUMNS} FROM plugin_upstreams WHERE sync_enabled=1"),
            (),
        )
        .await?;
    let mut synced = 0;
    for upstream in upstreams {
        if context.cancellation.is_cancelled() {
            anyhow::bail!("Plugin upstream sync cancelled")
        }
        if let Err(error) = sync_one(mysql, redis, &upstream).await {
            // Persist only bounded, sanitized errors; request URLs and credentials
            // never enter failure logs or the user-visible sync error.
            let message = error.to_string().chars().take(1000).collect::<String>();
            mysql
                .execute(
                    "UPDATE plugin_upstreams SET last_checked_at=NOW(),last_error=? WHERE id=?",
                    (message, upstream.id),
                )
                .await?;
            tracing::warn!(
                upstream_id = upstream.id,
                "Plugin upstream synchronization failed"
            );
        } else {
            synced += 1;
        }
    }
    Ok(json!({"synced":synced,"skipped":0}))
}
async fn sync_one(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    upstream: &Upstream,
) -> Result<()> {
    let bytes =
        wegent_network_policy::public_download::get(&upstream.upstream_url, package::MAXIMUM, 5)
            .await?;
    let remote = upstream.remote_plugin_id.clone();
    let parsed = tokio::task::spawn_blocking(move || package::prepare(bytes, &remote)).await??;
    publish::store(mysql, redis, upstream, &parsed).await
}
