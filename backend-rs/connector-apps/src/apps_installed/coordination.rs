// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Optional cluster coordination. Redis holds only opaque keys, permits and deadlines.
use super::{
    connection::ConnectorConnection,
    mcp::{McpError, UpstreamTool},
    service,
};
use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::time::{Instant, timeout};

tokio::task_local! {static REDIS:Option<RedisService>;}
pub(crate) async fn scope<T>(state: &crate::ConnectorState, work: impl Future<Output = T>) -> T {
    REDIS.scope(state.redis.clone(), work).await
}
fn redis() -> Option<RedisService> {
    REDIS.try_with(Clone::clone).ok().flatten()
}
const BUDGET: Duration = Duration::from_millis(150);
fn owner() -> Option<String> {
    let mut id = [0u8; 16];
    getrandom::getrandom(&mut id).ok()?;
    Some(format!("{:032x}", u128::from_le_bytes(id)))
}

pub(super) struct Lease {
    redis: RedisService,
    key: String,
    owner: String,
    cleanup: Option<&'static str>,
}
const FREE: &str = "return redis.call('zrem',KEYS[1],ARGV[1])";
const UNLOCK: &str =
    "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) end return 0";
impl Lease {
    pub(super) async fn release(mut self) {
        if let Some(script) = self.cleanup {
            let _: Option<i64> =
                timeout(BUDGET, self.redis.eval(script, [&self.key], [&self.owner]))
                    .await
                    .ok()
                    .and_then(Result::ok);
            self.cleanup = None;
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        static CLEANUP: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(256);
        if let Some(script) = self.cleanup.take()
            && let Ok(permit) = CLEANUP.try_acquire()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let redis = self.redis.clone();
            let key = self.key.clone();
            let owner = self.owner.clone();
            runtime.spawn(async move {
                let _permit = permit;
                let _ = timeout(BUDGET, redis.eval::<_, _, _, i64>(script, [key], [owner])).await;
            });
        }
    }
}

// A process still enforces its own limits during a Redis outage. Expiry also
// releases a slot after cancellation or process death.
const ENTER: &str = r#"
local clock=redis.call('TIME')
local now=clock[1]*1000+math.floor(clock[2]/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now)
if redis.call('ZCARD',KEYS[1])>=128 then return 0 end
redis.call('ZADD',KEYS[1],now+180000,ARGV[1])
redis.call('EXPIRE',KEYS[1],181)
return 1
"#;
pub(super) async fn enter(origin: &str) -> Result<Option<Lease>, McpError> {
    let (Some(redis), Some(owner)) = (redis(), owner()) else {
        return Ok(None);
    };
    let key = format!("wegent:mcp:active:{:x}", Sha256::digest(origin));
    let allowed: Option<i64> = timeout(BUDGET, redis.eval(ENTER, [&key], [&owner]))
        .await
        .ok()
        .and_then(Result::ok);
    match allowed {
        Some(1) => Ok(Some(Lease {
            redis,
            key,
            owner,
            cleanup: Some(FREE),
        })),
        Some(_) => Err(super::admission::busy()),
        None => {
            tracing::warn!("MCP cluster admission unavailable, using process limits");
            Ok(None)
        }
    }
}

pub(super) enum Turn {
    Local,
    Leader(Lease),
    Follower,
}
pub(super) async fn turn(hash: &[u8; 32]) -> Result<Turn, McpError> {
    let (Some(redis), Some(owner)) = (redis(), owner()) else {
        return Ok(Turn::Local);
    };
    let key = format!("wegent:mcp:discovery:{:x}", Sha256::digest(hash));
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Seconds(40))
        .if_absent();
    match timeout(BUDGET, redis.set_with(&key, &owner, options)).await {
        Ok(Ok(true)) => {
            return Ok(Turn::Leader(Lease {
                redis,
                key,
                owner,
                cleanup: Some(UNLOCK),
            }));
        }
        Ok(Ok(false)) => {}
        _ => return Ok(Turn::Local),
    }
    let start = Instant::now();
    let mut wait = Duration::from_millis(40);
    while start.elapsed() < Duration::from_secs(33) {
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(Duration::from_millis(800));
        match timeout(BUDGET, redis.get::<_, String>(&key)).await {
            Ok(Ok(None)) => return Ok(Turn::Follower),
            Ok(Ok(Some(_))) => {}
            _ => return Ok(Turn::Local),
        }
    }
    Err(super::admission::busy())
}

pub(super) async fn published(
    mysql: &impl brz_mysql::Mysql,
    app: &service::ConnectorApp,
    user: i64,
    access: &str,
    previous: &ConnectorConnection,
) -> Result<Vec<UpstreamTool>, McpError> {
    // The follower observes publication immediately after the writer releases the lease.
    // Read the bound grant on the writer to avoid a stale replica.
    let row = super::refresh::load_refresh_row_from_writer(mysql, app, user)
        .await
        .map_err(|_| super::admission::busy())?;
    let current = ConnectorConnection::from_row(&row);
    if current.access_token_encrypted != access {
        return Err(super::admission::busy());
    }
    if let Some(message) = current.last_error {
        if current.last_error_at <= previous.last_error_at {
            return Err(super::admission::busy());
        }
        return Err(match current.status.as_str() {
            "expired" => McpError::Unauthorized(message),
            "connected" => McpError::Transport(message),
            _ => super::admission::busy(),
        });
    }
    if super::connection::response(Some(&current)).status != "connected" {
        return Err(super::admission::busy());
    }
    // Cancellation also releases the lease. A fresh but unchanged directory
    // does not establish that discovery completed.
    if current.tools_discovered_at <= previous.tools_discovered_at {
        return Err(super::admission::busy());
    }
    if current.tool_summaries.is_empty() {
        return Ok(Vec::new());
    }
    if !service::fresh_surface(&current, app) {
        return Err(super::admission::busy());
    }
    current
        .tool_summaries
        .into_iter()
        .map(|s| {
            let meta = s
                .runtime_metadata
                .ok_or_else(super::admission::busy)?
                .to_value();
            Ok(UpstreamTool {
                name: s.raw_tool_name.ok_or_else(super::admission::busy)?,
                title: s.title,
                description: Some(s.description),
                input_schema: s.input_schema,
                annotations: meta
                    .get("annotations")
                    .filter(|v| !v.is_null())
                    .cloned()
                    .map(Into::into),
                output_schema: meta
                    .get("outputSchema")
                    .filter(|v| !v.is_null())
                    .cloned()
                    .map(Into::into),
            })
        })
        .collect()
}
