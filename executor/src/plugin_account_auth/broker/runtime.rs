// SPDX-License-Identifier: Apache-2.0
//! Provide a live turn's plugin credential without granting access to the account broker.
use super::*;
use crate::config::device::ConnectionConfig;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use std::{sync::Weak, time::Duration};
use tokio::sync::Notify;

pub(crate) type Connection = Weak<Mutex<Option<ConnectionConfig>>>;
pub(super) enum Failure {
    Transient,
    Denied,
    IdentityMismatch,
}
pub(super) type Renew = Arc<
    dyn Fn(Value) -> Pin<Box<dyn Future<Output = Result<String, Failure>> + Send>> + Send + Sync,
>;
pub(super) fn transport<T: super::super::PluginAuthTransport>(sender: T) -> Renew {
    Arc::new(move |request| {
        let sender = sender.clone();
        Box::pin(async move {
            let id = request["id"].clone();
            let reply = sender
                .exchange("runtime:request", request, Duration::from_secs(8))
                .await
                .map_err(|_| Failure::Transient)?;
            parse_reply(&reply, &id)
        })
    })
}

fn parse_reply(reply: &Value, id: &Value) -> Result<String, Failure> {
    let reply = reply
        .as_array()
        .and_then(|args| args.first())
        .unwrap_or(reply);
    if reply["id"] != *id {
        return Err(Failure::Transient);
    }
    if reply["ok"] == false && reply["retryable"] == false {
        return Err(Failure::Denied);
    }
    if reply["ok"] != true || !reply["error"].is_null() {
        return Err(Failure::Transient);
    }
    reply["result"]["runtime_auth_token"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(String::from)
        .ok_or(Failure::Transient)
}

static LOCAL_UPDATED: Notify = Notify::const_new();
pub(crate) fn local_updated() {
    LOCAL_UPDATED.notify_waiters();
}

// Allow one default reconnect interval plus a renewal exchange and scheduling margin.
pub(crate) const RESOLVE_SECONDS: u64 = 42;
pub(crate) const MAX_AUTH_WAIT: u64 = 300;

pub(crate) async fn authentication_cooldown(delay: Duration) {
    let sender = endpoint()
        .lock()
        .ok()
        .and_then(|ep| ep.as_ref().map(|e| e.cooldown.clone()));
    let until = tokio::time::Instant::now() + delay;
    struct Reset(Option<tokio::sync::watch::Sender<Option<tokio::time::Instant>>>);
    impl Drop for Reset {
        fn drop(&mut self) {
            if let Some(sender) = &self.0 {
                sender.send_replace(Some(tokio::time::Instant::now()));
            }
        }
    }
    let _reset = Reset(sender.clone());
    if let Some(sender) = sender {
        sender.send_replace(Some(until));
    }
    tokio::time::sleep_until(until).await;
}

async fn renewal_timeout(mut cooldown: tokio::sync::watch::Receiver<Option<tokio::time::Instant>>) {
    let start = tokio::time::Instant::now();
    let normal = Duration::from_secs(RESOLVE_SECONDS);
    let limit = start + normal + Duration::from_secs(MAX_AUTH_WAIT);
    // Short recoveries need no subscription. The last cooldown end is retained.
    tokio::time::sleep_until(start + normal).await;
    let mut deadline = start + normal;
    loop {
        let current = *cooldown.borrow_and_update();
        if let Some(until) = current {
            deadline = (until.max(start) + normal).min(limit);
        }
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => return,
            result = cooldown.changed() => {
                if result.is_err() { return; }
                deadline = (tokio::time::Instant::now() + normal).min(limit);
            }
        }
    }
}

static RECONNECTED: Notify = Notify::const_new();
pub(crate) fn reconnected() {
    RECONNECTED.notify_waiters();
}
struct Current {
    value: String,
    expires: i64,
}

// Refreshing and recovering both retain the last credential until it expires.
// Closing a session drops its reference and cancels the last shared worker.
enum RenewalState {
    Active(Current),
    Denied,
}

type Digest = [u8; 32];
pub(super) type Pool = Arc<Mutex<HashMap<Digest, Weak<Shared>>>>;
pub(super) struct Shared {
    demand: Arc<Notify>,
    changed: Notify,
    initial: Digest,
    pool: Weak<Mutex<HashMap<Digest, Weak<Shared>>>>,
    timer: std::sync::OnceLock<tokio::task::AbortHandle>,
    current: Mutex<RenewalState>,
}
impl Drop for Shared {
    fn drop(&mut self) {
        if let Some(timer) = self.timer.get() {
            timer.abort();
        }
        if let Some(pool) = self.pool.upgrade() {
            if let Ok(mut entries) = pool.lock() {
                if entries
                    .get(&self.initial)
                    .is_some_and(|old| std::ptr::eq(old.as_ptr(), self))
                {
                    entries.remove(&self.initial);
                }
            }
        }
    }
}
pub(super) struct Credential {
    pub(super) key: String,
    user: i64,
    source: Source,
}

enum Source {
    Local { backend: String },
    Remote(Arc<Shared>),
}
fn claims(token: &str) -> Option<Value> {
    let raw = URL_SAFE_NO_PAD.decode(token.split('.').nth(1)?).ok()?;
    serde_json::from_slice(&raw).ok()
}
// Registration and heartbeats share the executor's single active backend.
static SERVER_OFFSET_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

fn server_offset(sent: i64, received: i64, server: i64) -> Option<i64> {
    let elapsed = received.checked_sub(sent)?;
    if !(0..=10_000).contains(&elapsed) || server <= 0 {
        return None;
    }
    // Account for the full round trip so a slow device never overstates validity.
    server.checked_sub(sent)
}

pub(crate) fn sync_clock(sent: i64, server: Option<i64>, registration: bool) {
    let received = chrono::Utc::now().timestamp_millis();
    if let Some(offset) = server.and_then(|ms| server_offset(sent, received, ms)) {
        SERVER_OFFSET_MS.store(offset, std::sync::atomic::Ordering::Relaxed);
    } else if registration {
        SERVER_OFFSET_MS.store(0, std::sync::atomic::Ordering::Relaxed);
    }
}

fn now() -> i64 {
    chrono::Utc::now()
        .timestamp_millis()
        .saturating_add(SERVER_OFFSET_MS.load(std::sync::atomic::Ordering::Relaxed))
        .div_euclid(1000)
}

fn same_local_identity(
    current: &ConnectionConfig,
    token: &str,
    user: i64,
    backend_url: Option<&str>,
    login: Option<&str>,
) -> bool {
    if current.authenticated_user_id != Some(user) {
        return false;
    }
    if current.runtime_auth_token == token {
        return true;
    }
    login.is_some_and(|v| !v.is_empty() && v == current.auth_token)
        && backend_url.is_some_and(|v| {
            !v.is_empty() && v.trim_end_matches('/') == current.backend_url.trim_end_matches('/')
        })
        && claims(&current.runtime_auth_token).is_some_and(|p| p["user_id"] == user)
}

pub(crate) fn launch(
    task: &str,
    token: &str,
    backend_url: Option<&str>,
    login: Option<&str>,
    origin: Option<&Value>,
) -> Option<(String, String)> {
    let endpoint = endpoint().lock().ok()?.clone()?;
    let session = chat::current_session(&endpoint, task)?;
    if session.runtime.get().is_none() {
        let mut payload = claims(token)?;
        let user = payload["user_id"].as_i64().filter(|id| *id > 0)?;
        let expires = payload["exp"].as_i64()?;
        let binding = payload
            .get_mut("runtime_binding")
            .map(Value::take)
            .unwrap_or_default();
        let source = if binding.is_null() {
            let conn = session.connection.get()?.upgrade()?;
            let guard = conn.lock().ok()?;
            let current = guard.as_ref()?;
            if !same_local_identity(current, token, user, backend_url, login) {
                return None;
            }
            Source::Local {
                backend: current.backend_url.clone(),
            }
        } else {
            let binding = bind_remote(binding, task, user, origin)?;
            Source::Remote(acquire(&endpoint, task, token, expires, user, binding)?)
        };
        let _ = session.runtime.set(Credential {
            source,
            user,
            key: new_token().ok()?.0,
        });
    }
    Some((
        endpoint.url.replace("/v1/run", "/v1/runtime"),
        session.runtime.get()?.key.clone(),
    ))
}

fn bind_remote(mut binding: Value, task: &str, user: i64, origin: Option<&Value>) -> Option<Value> {
    if !binding.is_object() {
        return None;
    }
    if binding["private_conversation"] == true {
        let identity = binding["task"].as_str()?;
        if identity != task {
            let source = origin?;
            if source["type"] != "stand_in_identity"
                || source["userId"] != user
                || !source["conversationScope"].is_null()
                || source["runtimeTaskId"] != task
                || source["conversationIdentityTaskId"] != identity
                || !crate::runtime_work::store::is_rotated_identity_task_id(task, identity)
            {
                return None;
            }
        }
        // A successful first renewal must pin the actual active task.
        binding.as_object_mut()?.remove("private_conversation");
        binding["task"] = json!(task);
    } else if binding["execution"].is_null() && binding["task"] != task {
        return None;
    }
    Some(binding)
}

fn acquire(
    ep: &Endpoint,
    task: &str,
    token: &str,
    expires: i64,
    user: i64,
    binding: Value,
) -> Option<Arc<Shared>> {
    use sha2::{Digest as _, Sha256};
    let mut digest = Sha256::new();
    digest.update(token.as_bytes());
    if binding["execution"].is_null() {
        digest.update([0]);
        digest.update(task.as_bytes());
    }
    let initial = digest.finalize().into();
    let handle = tokio::runtime::Handle::try_current().ok()?;
    let mut pool = ep.pool.lock().ok()?;
    if let Some(shared) = pool.get(&initial).and_then(Weak::upgrade) {
        return Some(shared);
    }
    let shared = Arc::new(Shared {
        demand: Default::default(),
        changed: Default::default(),
        pool: Arc::downgrade(&ep.pool),
        initial,
        timer: Default::default(),
        current: Mutex::new(RenewalState::Active(Current {
            value: token.into(),
            expires,
        })),
    });
    pool.insert(initial, Arc::downgrade(&shared));
    drop(pool);
    let job = handle.spawn(schedule(
        Arc::downgrade(&shared),
        ep.renew.clone(),
        task.to_owned(),
        expires,
        user,
        binding,
        &RECONNECTED,
    ));
    let _ = shared.timer.set(job.abort_handle());
    Some(shared)
}

fn proof(shared: &Shared, recover: bool) -> Option<String> {
    let guard = shared.current.lock().ok()?;
    let RenewalState::Active(current) = &*guard else {
        return None;
    };
    if !recover {
        return Some(current.value.clone());
    }
    let payload = claims(&current.value)?;
    if now() >= current.expires + 86400 {
        return None;
    }
    Some(payload["renewal_proof"].as_str()?.to_owned())
}

pub(crate) fn active(params: &Value) -> Option<bool> {
    use sha2::{Digest as _, Sha256};
    let ep = endpoint().lock().ok()?.clone()?;
    let session = chat::current_session(&ep, params["task"].as_str()?)?;
    let credential = session.runtime.get()?;
    let Source::Remote(shared) = &credential.source else {
        return None;
    };
    let current = proof(shared, params["recover"] == true)?;
    Some(params["digest"] == format!("{:x}", Sha256::digest(current.as_bytes())))
}

async fn wait_for_window(
    demand: &Notify,
    reconnect: &Notify,
    deadline: i64,
    clock: impl Fn() -> i64,
) {
    loop {
        let reconnected = reconnect.notified();
        let remaining = deadline - clock();
        if remaining <= 0 {
            return;
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(remaining as u64)) => {},
            _ = demand.notified() => {},
            _ = reconnected => {},
        }
    }
}

fn validate_rotation(
    token: String,
    user: i64,
    binding: &Value,
    expires: i64,
) -> Result<(String, i64), Failure> {
    let mut parts = token.split('.');
    if !(0..3).all(|_| parts.next().is_some_and(|part| !part.is_empty())) || parts.next().is_some()
    {
        return Err(Failure::Transient);
    }
    let payload = claims(&token).ok_or(Failure::Transient)?;
    if !payload["user_id"].is_i64() || !payload["runtime_binding"].is_object() {
        return Err(Failure::Transient);
    }
    if payload["user_id"] != user || &payload["runtime_binding"] != binding {
        return Err(Failure::IdentityMismatch);
    }
    if !payload["renewal_proof"]
        .as_str()
        .is_some_and(|p| !p.trim().is_empty())
    {
        return Err(Failure::Transient);
    }
    let next = payload["exp"].as_i64().ok_or(Failure::Transient)?;
    if next <= expires || next <= now() {
        return Err(Failure::Transient);
    }
    Ok((token, next))
}

async fn schedule(
    weak: Weak<Shared>,
    renew: Renew,
    task: String,
    mut expires: i64,
    user: i64,
    binding: Value,
    reconnect: &Notify,
) {
    // Every exit ends renewal for this credential, including cancellation.
    struct EndRenewal(Weak<Shared>);
    impl Drop for EndRenewal {
        fn drop(&mut self) {
            if let Some(shared) = self.0.upgrade() {
                if let Ok(mut current) = shared.current.lock() {
                    *current = RenewalState::Denied;
                }
                shared.changed.notify_waiters();
            }
        }
    }
    let _end = EndRenewal(weak.clone());
    let mut alternate = None;
    let mut backoff = 1u64;
    let mut next_demand = tokio::time::Instant::now();
    loop {
        let Some((id, random)) = new_token().ok() else {
            return;
        };
        let delay = expires - now() - 1800 - i64::from(random);
        if alternate.is_none() && delay > 0 {
            // A suspended device can advance wall time without advancing Tokio's clock.
            let Some(demand) = weak.upgrade().map(|shared| shared.demand.clone()) else {
                return;
            };
            wait_for_window(&demand, reconnect, expires - 1800 - i64::from(random), now).await;
        } else if alternate.is_none() && expires > now() {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        let second_attempt = alternate.is_some();
        let recover = alternate.take().unwrap_or_else(|| expires <= now());
        let Some(previous) = weak.upgrade().and_then(|shared| proof(&shared, recover)) else {
            return;
        };
        let request = json!({"type":"request","id":id,"method":"runtime.plugin.renew",
            "params":{"task":task,"credential":previous,"recover":recover},
            "device_id":binding["device"],"timeout_seconds":8});
        let Some(demand) = weak.upgrade().map(|shared| shared.demand.clone()) else {
            return;
        };
        let requested = demand.notified();
        let reconnected = reconnect.notified();
        let (token, next) = match renew(request)
            .await
            .and_then(|token| validate_rotation(token, user, &binding, expires))
        {
            Ok(token) => token,
            Err(Failure::IdentityMismatch) => return,
            Err(Failure::Denied) => {
                // The server alone decides which signed credential is in its time window.
                if !second_attempt
                    && expires.abs_diff(now()) <= 300
                    && weak.upgrade().and_then(|s| proof(&s, !recover)).is_some()
                {
                    alternate = Some(!recover);
                    continue;
                }
                return;
            }
            Err(Failure::Transient) => {
                let jitter = backoff * 4 * u64::from(random);
                let delay = Duration::from_millis(backoff * 1000 + jitter);
                tokio::select! {
                    _ = tokio::time::sleep(delay) => backoff = (backoff * 2).min(60),
                    _ = reconnected => backoff = 1,
                    _ = requested => {
                        // Bound demand retries even when the endpoint fails immediately.
                        tokio::select! {
                            _ = tokio::time::sleep_until(next_demand) => {},
                            _ = reconnect.notified() => backoff = 1,
                        }
                        backoff = (backoff * 2).min(60);
                        next_demand = tokio::time::Instant::now() + Duration::from_secs(5);
                    }
                }
                continue;
            }
        };
        backoff = 1;
        let Some(shared) = weak.upgrade() else {
            return;
        };
        let Ok(mut current) = shared.current.lock() else {
            return;
        };
        expires = next;
        *current = RenewalState::Active(Current {
            value: token,
            expires,
        });
        shared.changed.notify_waiters();
    }
}

// Leave room for interpreter startup and MCP initialization before authentication.
fn usable_token(value: &str, expiry: i64, current: i64) -> Option<String> {
    (expiry > current + 2).then(|| value.to_owned())
}

type Denial = (StatusCode, &'static str);
const DENIED: Denial = (StatusCode::FORBIDDEN, "");

impl Credential {
    fn read(&self, session: &chat::Session) -> Result<Option<String>, Denial> {
        match &self.source {
            Source::Local { backend } => {
                let conn = session
                    .connection
                    .get()
                    .and_then(Weak::upgrade)
                    .ok_or(DENIED)?;
                let guard = conn.lock().map_err(|_| DENIED)?;
                let current = guard.as_ref().ok_or(DENIED)?;
                let payload = claims(&current.runtime_auth_token).ok_or(DENIED)?;
                if current.authenticated_user_id != Some(self.user)
                    || &current.backend_url != backend
                    || payload["user_id"] != self.user
                {
                    return Err(DENIED);
                }
                Ok(usable_token(
                    &current.runtime_auth_token,
                    payload["exp"].as_i64().ok_or(DENIED)?,
                    now(),
                ))
            }
            Source::Remote(shared) => match &*shared.current.lock().map_err(|_| DENIED)? {
                RenewalState::Denied => Err((StatusCode::FORBIDDEN, "renewal_denied")),
                RenewalState::Active(current) => {
                    Ok(usable_token(&current.value, current.expires, now()))
                }
            },
        }
    }

    async fn get_valid_token(
        &self,
        session: &chat::Session,
        ep: &Endpoint,
        live: impl Fn() -> bool,
    ) -> Result<String, Denial> {
        let changed = match &self.source {
            Source::Local { .. } => &LOCAL_UPDATED,
            Source::Remote(shared) => &shared.changed,
        };
        let revoked = session.revoked.notified();
        let timeout = async {
            match &self.source {
                Source::Local { .. } => {
                    tokio::time::sleep(Duration::from_secs(RESOLVE_SECONDS)).await
                }
                Source::Remote(_) => renewal_timeout(ep.cooldown.subscribe()).await,
            }
        };
        tokio::pin!(revoked, timeout);
        loop {
            let updated = changed.notified();
            let token = self.read(session)?;
            if !live() {
                return Err(DENIED);
            }
            if let Some(token) = token {
                return Ok(token);
            }
            if let Source::Remote(shared) = &self.source {
                shared.demand.notify_one();
            }
            tokio::select! {
                _ = updated => {},
                _ = &mut revoked => return Err(DENIED),
                _ = &mut timeout => return Err(DENIED),
            }
        }
    }
}

pub(super) async fn resolve<T: super::super::PluginAuthTransport>(
    State(state): State<BrokerState<T>>,
    headers: HeaderMap,
    Json(task): Json<String>,
) -> Result<impl IntoResponse, (StatusCode, &'static str)> {
    let key = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(DENIED)?;
    let ep = &state.endpoint;
    let active = || chat::current_session(ep, &task);
    let session = active().ok_or(DENIED)?;
    let credential = session.runtime.get().ok_or(DENIED)?;
    if key != credential.key && chat::runtime_key(&session) != Some(key) {
        return Err(DENIED);
    }
    chat::mark_runtime_used(&session);
    let token = credential
        .get_valid_token(&session, ep, || {
            active().is_some_and(|current| Arc::ptr_eq(&current, &session))
        })
        .await?;
    Ok(([("cache-control", "no-store")], token))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_matching_denial_is_permanent() {
        let id = json!("request");
        for reply in [
            Value::Null,
            json!({"id":"other","ok":false,"retryable":false}),
            json!({"id":id,"ok":false}),
            json!({"id":id,"ok":true,"result":{}}),
            json!({"id":id,"ok":false,"retryable":true}),
        ] {
            assert!(matches!(parse_reply(&reply, &id), Err(Failure::Transient)));
        }
        assert!(matches!(
            parse_reply(&json!([{"id":id,"ok":false,"retryable":false}]), &id),
            Err(Failure::Denied)
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn terminal_failure_wakes_waiters() {
        for proof in [Value::Null, json!("proof")] {
            let shared = Arc::new(Shared {
                demand: Default::default(),
                changed: Default::default(),
                initial: [0; 32],
                pool: Weak::new(),
                timer: Default::default(),
                current: Mutex::new(RenewalState::Active(Current {
                    value: format!(
                        "test.{}.test",
                        URL_SAFE_NO_PAD.encode(json!({"renewal_proof":proof}).to_string())
                    ),
                    expires: now() - 1,
                })),
            });
            let changed = shared.changed.notified();
            schedule(
                Arc::downgrade(&shared),
                Arc::new(|_| {
                    Box::pin(async {
                        Ok(format!(
                            "test.{}.test",
                            URL_SAFE_NO_PAD.encode(r#"{"user_id":8,"runtime_binding":{}}"#)
                        ))
                    })
                }),
                "task".into(),
                now() - 1,
                7,
                json!({}),
                &Notify::new(),
            )
            .await;
            tokio::time::timeout(Duration::from_secs(1), changed)
                .await
                .unwrap();
            assert!(matches!(
                *shared.current.lock().unwrap(),
                RenewalState::Denied
            ));
        }
    }

    #[test]
    fn slow_device_does_not_extend_server_expiry() {
        let offset = server_offset(100_000, 100_120, 220_070).unwrap();
        assert!((100_120 + offset) / 1000 >= 220);
        assert_eq!(server_offset(100_000, 99_000, 220_000), None);
        assert_eq!(server_offset(100_000, 120_000, 220_000), None);
    }

    #[test]
    fn all_launches_wait_for_rotation_near_expiry() {
        assert_eq!(usable_token("old", 101, 100), None);
        assert_eq!(usable_token("old", 102, 100), None);
        assert_eq!(usable_token("new", 103, 100).as_deref(), Some("new"));
    }

    #[test]
    fn rotation_requires_the_same_account_login_and_backend() {
        let current = ConnectionConfig {
            authenticated_user_id: Some(7),
            auth_token: "login".into(),
            runtime_auth_token: format!("test.{}.test", URL_SAFE_NO_PAD.encode(r#"{"user_id":7}"#)),
            backend_url: "https://example.test".into(),
            ..Default::default()
        };
        let check =
            |user, url, login| same_local_identity(&current, "old", user, Some(url), Some(login));
        assert!(check(7, "https://example.test/", "login"));
        assert!(!check(8, "https://example.test", "login"));
        assert!(!check(7, "https://other.test", "login"));
        assert!(!check(7, "https://example.test", "other"));
    }

    #[tokio::test(start_paused = true)]
    async fn cooldown_extends_wait_only_until_reauthentication() {
        use tokio::time::{sleep, Instant};
        let start = Instant::now();
        let (tx, rx) = tokio::sync::watch::channel(Some(start + Duration::from_secs(300)));
        let wait = tokio::spawn(renewal_timeout(rx));
        sleep(Duration::from_secs(65)).await;
        assert!(!wait.is_finished());
        tx.send_replace(None);
        sleep(Duration::from_secs(10)).await;
        tx.send_replace(Some(start + Duration::from_secs(200)));
        sleep(Duration::from_secs(60)).await;
        assert!(!wait.is_finished());
        tx.send_replace(None);
        wait.await.unwrap();
        assert_eq!(start.elapsed().as_secs(), 135 + RESOLVE_SECONDS);
    }

    #[tokio::test(start_paused = true)]
    async fn wall_clock_resume_interrupts_a_long_timer() {
        let demand = Notify::new();
        let reconnect = Notify::new();
        let clock = std::cell::Cell::new(0);
        for via_reconnect in [false, true] {
            clock.set(0);
            let wait = wait_for_window(&demand, &reconnect, 80000, || clock.get());
            tokio::pin!(wait);
            assert!(
                std::future::poll_fn(|cx| std::task::Poll::Ready(
                    wait.as_mut().poll(cx).is_pending()
                ))
                .await
            );
            clock.set(86400);
            if via_reconnect {
                reconnect.notify_waiters();
            } else {
                demand.notify_one();
            }
            tokio::time::timeout(Duration::from_secs(1), wait)
                .await
                .unwrap();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn expired_callers_interrupt_backoff_and_share_one_recovery() {
        let expires = now() - 10;
        let binding = json!({"device":"test","task":"task"});
        let jwt =
            |payload: Value| format!("test.{}.test", URL_SAFE_NO_PAD.encode(payload.to_string()));
        let shared = Arc::new(Shared {
            demand: Default::default(),
            changed: Default::default(),
            initial: [0; 32],
            pool: Weak::new(),
            timer: Default::default(),
            current: Mutex::new(RenewalState::Active(Current {
                value: jwt(json!({"renewal_proof":"proof"})),
                expires,
            })),
        });
        let next = jwt(
            json!({"runtime_binding":binding,"user_id":7,"exp":now()+86400,"renewal_proof":"next-proof"}),
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let renew: Renew = Arc::new(move |request| {
            let (reply, wait) = tokio::sync::oneshot::channel();
            assert!(tx.send((request, reply)).is_ok());
            Box::pin(async move { wait.await.unwrap() })
        });
        // Reconnects bypass the demand throttle, including those from parallel tests.
        static RECONNECT: Notify = Notify::const_new();
        let job = tokio::spawn(schedule(
            Arc::downgrade(&shared),
            renew,
            "task".into(),
            expires,
            7,
            binding,
            &RECONNECT,
        ));
        for response in [
            Ok("invalid".into()),
            Ok(jwt(
                json!({"runtime_binding":{"device":"test","task":"task"},"user_id":7,"exp":now()+86400}),
            )),
            Ok(jwt(
                json!({"user_id":7,"renewal_proof":"proof","runtime_binding":{"device":"test","task":"task"}}),
            )),
            Ok(jwt(
                json!({"user_id":7,"renewal_proof":"proof","runtime_binding":{"device":"test","task":"task"},"exp":expires}),
            )),
            Ok(jwt(
                json!({"user_id":7,"renewal_proof":"proof","runtime_binding":{"device":"test","task":"task"},"exp":expires+1}),
            )),
            Err(Failure::Transient),
        ] {
            let (request, reply) = rx.recv().await.unwrap();
            assert_eq!(request["params"]["credential"], "proof");
            assert!(reply.send(response).is_ok());
        }
        tokio::task::yield_now().await;
        let changed = shared.changed.notified();
        for _ in 0..10 {
            shared.demand.notify_one();
        }
        let (request, reply) = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(request["params"]["recover"], true);
        let started = tokio::time::Instant::now();
        assert!(reply.send(Err(Failure::Transient)).is_ok());
        shared.demand.notify_one();
        let (_, reply) = rx.recv().await.unwrap();
        assert!(started.elapsed() >= Duration::from_secs(5));
        assert!(reply.send(Err(Failure::Denied)).is_ok());
        let (alternate, reply) = rx.recv().await.unwrap();
        assert_eq!(alternate["params"]["recover"], false);
        assert!(reply.send(Ok(next.clone())).is_ok());
        changed.await;
        assert!(
            matches!(&*shared.current.lock().unwrap(), RenewalState::Active(current) if current.value == next)
        );
        assert!(rx.is_empty());
        job.abort();
    }
}
