// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Process budgets for upstream MCP traffic. Network permits are cancellation safe.
use super::{mcp::McpError, service::ConnectorApp};
use std::{
    cell::Cell,
    collections::{BTreeMap, HashMap},
    sync::{Arc, LazyLock, Mutex, Weak},
    time::Duration,
};
use tokio::{sync::Semaphore, time::Instant};

static WAITING: Semaphore = Semaphore::const_new(512);
static TOTAL: Semaphore = Semaphore::const_new(256);
static DISCOVERY: Semaphore = Semaphore::const_new(64);
static LIMITS: LazyLock<Mutex<HashMap<String, Weak<Limit>>>> = LazyLock::new(Default::default);
struct Limit {
    key: String,
    permits: Semaphore,
}
impl Limit {
    fn get(key: String, n: usize) -> Arc<Self> {
        let mut map = LIMITS.lock().unwrap();
        if let Some(limit) = map.get(&key).and_then(Weak::upgrade) {
            return limit;
        }
        let limit = Arc::new(Self {
            key: key.clone(),
            permits: Semaphore::new(n),
        });
        map.insert(key, Arc::downgrade(&limit));
        limit
    }
}
impl Drop for Limit {
    fn drop(&mut self) {
        let mut map = LIMITS.lock().unwrap();
        if map.get(&self.key).is_some_and(|w| w.strong_count() == 0) {
            map.remove(&self.key);
        }
    }
}

#[derive(Default)]
struct Failures {
    entries: HashMap<String, (u8, Instant)>,
    expiry: BTreeMap<(Instant, String), ()>,
}
impl Failures {
    fn record(&mut self, key: String, threshold: u8, delay: Duration) {
        let now = Instant::now();
        let mut count = 1;
        if let Some((prev, at)) = self.entries.remove(&key) {
            self.expiry.remove(&(at, key.clone()));
            if at > now {
                count = prev.saturating_add(1);
            }
        }
        if self.entries.len() >= 4096
            && let Some(((_, old), _)) = self.expiry.pop_first()
        {
            self.entries.remove(&old);
        }
        let until = now + delay;
        self.entries
            .insert(key.clone(), (count.min(threshold), until));
        self.expiry.insert((until, key), ());
    }
    fn clear(&mut self, key: &str) {
        if let Some((_, at)) = self.entries.remove(key) {
            self.expiry.remove(&(at, key.to_owned()));
        }
    }
    fn blocked(&self, key: &str, threshold: u8) -> bool {
        self.entries
            .get(key)
            .is_some_and(|(n, until)| *n >= threshold && *until > Instant::now())
    }
}
static FAILURES: LazyLock<Mutex<Failures>> = LazyLock::new(Default::default);
tokio::task_local! {static STATUS:Cell<(u16,u64)>;}
pub(super) fn observe(response: &brz_http::Response) {
    let code = response.status().as_u16();
    if code < 400 {
        return;
    }
    let delay = response
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| {
            s.parse::<u64>().ok().or_else(|| {
                chrono::DateTime::parse_from_rfc2822(s)
                    .ok()
                    .map(|at| (at.timestamp() - chrono::Utc::now().timestamp()).max(1) as u64)
            })
        })
        .unwrap_or(5);
    let _ = STATUS.try_with(|s| s.set((code, delay.clamp(1, 86400))));
}
pub(super) fn busy() -> McpError {
    McpError::Busy
}
pub(crate) async fn run<T>(
    app: &ConnectorApp,
    user: i64,
    discovery: bool,
    work: impl Future<Output = Result<T, McpError>>,
) -> Result<T, McpError> {
    let origin = url::Url::parse(&app.mcp_url)
        .map_err(|_| McpError::Transport("Invalid MCP URL".into()))?
        .origin()
        .ascii_serialization();
    let personal = format!("{user}:{origin}");
    let probe = format!("probe:{user}:{}", app.id);
    let ready = || {
        let f = FAILURES.lock().unwrap();
        !f.blocked(&origin, 5) && !f.blocked(&personal, 1) && (!discovery || !f.blocked(&probe, 1))
    };
    if !ready() {
        return Err(busy());
    }
    let (result, (code, delay)) = with_capacity(&origin, user, discovery, async {
        if !ready() {
            return Err(busy());
        }
        Ok(STATUS
            .scope(Cell::new((0, 0)), async {
                let work = crate::oauth::personal::PUBLIC
                    .scope(crate::oauth::personal::custom(&app.slug), work);
                let result = if discovery {
                    tokio::time::timeout(Duration::from_secs(30), work)
                        .await
                        .unwrap_or_else(|_| {
                            Err(McpError::Transport("MCP discovery timed out".into()))
                        })
                } else {
                    work.await
                };
                (result, STATUS.with(Cell::get))
            })
            .await)
    })
    .await??;
    let mut f = FAILURES.lock().unwrap();
    if code == 429 {
        f.record(personal, 1, Duration::from_secs(delay));
    } else if code >= 500 {
        f.record(origin, 5, Duration::from_secs(10));
    } else if result.is_ok() {
        f.clear(&origin);
        f.clear(&probe);
    } else if discovery && code == 0 {
        f.record(probe, 1, Duration::from_secs(3));
    }
    result
}

pub(crate) async fn with_capacity<T>(
    origin: &str,
    user: i64,
    discovery: bool,
    work: impl Future<Output = T>,
) -> Result<T, McpError> {
    let waiting = WAITING.try_acquire().map_err(|_| busy())?;
    let target = Limit::get(origin.to_owned(), 32);
    let caller = Limit::get(format!("user:{user}"), 8);
    let _permits = tokio::time::timeout(Duration::from_secs(2), async {
        let u = caller.permits.acquire().await.unwrap();
        let t = target.permits.acquire().await.unwrap();
        let d = if discovery {
            Some(DISCOVERY.acquire().await.unwrap())
        } else {
            None
        };
        (u, t, d, TOTAL.acquire().await.unwrap())
    })
    .await
    .map_err(|_| busy())?;
    drop(waiting);
    let lease = super::coordination::enter(origin, discovery).await?;
    let result = work.await;
    if let Some(lease) = lease {
        lease.release().await;
    }
    Ok(result)
}

#[tokio::test(start_paused = true)]
async fn server_failures_open_only_one_origin_and_backoff_expires() {
    let mut failures = Failures::default();
    for _ in 0..4 {
        failures.record("a".into(), 5, Duration::from_secs(10));
    }
    assert!(!failures.blocked("a", 5));
    failures.record("a".into(), 5, Duration::from_secs(10));
    assert!(failures.blocked("a", 5));
    assert!(!failures.blocked("b", 5));
    tokio::time::advance(Duration::from_secs(10)).await;
    assert!(!failures.blocked("a", 5));
}

#[tokio::test(start_paused = true)]
async fn saturated_caller_cannot_start_discovery_for_another_origin() {
    let user = 912345;
    let caller = Limit::get(format!("user:{user}"), 8);
    let permits = caller.permits.acquire_many(8).await.unwrap();
    let blocked = with_capacity("https://other.example", user, true, async {
        panic!("discovery started without a user permit");
    })
    .await;
    assert!(matches!(blocked, Err(McpError::Busy)));
    drop(permits);
    assert!(
        with_capacity("https://other.example", user, true, async {})
            .await
            .is_ok()
    );
}
