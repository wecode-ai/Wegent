// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Native assistant observations use the current account's read-only API.
//! The scheduler receives only fingerprints, never the external resource.
use super::*;
use std::collections::BTreeMap;
use wegent_protocol::connector::qualify_tool;

pub(super) const INTERVAL_MS: u64 = 5 * 60 * 1000;
// The default runtime reserves one of its four slots for interactive calls.
const OBSERVATION_CONCURRENCY: usize = 3;
const OBSERVATION_BUSY: &str = "connector_observation_busy";

type Sources = BTreeMap<String, (Value, Vec<Value>)>;
const MAX_BACKOFF_MS: i64 = 60 * 60 * 1000;

// One active account per executor. Cache scheduling metadata only. Durable
// state and event replay always use the store, including after a restart.
pub(super) struct Schedule {
    owner: Option<(i64, i64)>,
    deadlines: BTreeMap<String, Option<i64>>,
    jobs: BTreeMap<String, tokio::task::JoinHandle<()>>,
    slots: Arc<Semaphore>,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            owner: None,
            deadlines: BTreeMap::new(),
            jobs: BTreeMap::new(),
            slots: Arc::new(Semaphore::new(OBSERVATION_CONCURRENCY)),
        }
    }
}

pub(super) fn recipient(identity: &Value, source: &Value) -> Value {
    if source_provider(source) != CONNECTOR_MARKET_PROVIDER {
        return identity.clone();
    }
    // Copy one grant instead of all the assistant's grants for each watch.
    json!({"id":identity["id"],"userId":identity["userId"],
        "enabled":identity["enabled"],"connections":[source]})
}

pub(super) fn validate_version(
    store: &LocalTaskStore,
    user: i64,
    version: &Value,
) -> Result<(), AppIpcError> {
    if store
        .assistant_watch_version_matches(user, version.as_i64().ok_or_else(denied)?)
        .map_err(settings_error)?
    {
        Ok(())
    } else {
        Err(configuration_changed())
    }
}

impl Schedule {
    fn reset(&mut self) {
        for job in std::mem::take(&mut self.jobs).into_values() {
            job.abort();
        }
        self.owner = None;
        self.deadlines.clear();
    }

    fn take_due(&mut self, owner: (i64, i64), mut watches: Sources, now: i64) -> Sources {
        if self.owner != Some(owner) {
            self.reset();
            self.owner = Some(owner);
        }
        self.jobs.retain(|_, job| !job.is_finished());
        self.deadlines.retain(|key, due| {
            watches.contains_key(key) && due.is_none_or(|at| at > now && at <= now + MAX_BACKOFF_MS)
        });
        // Bound pending work to one job per installation, even when a
        // queued or running request spans several maintenance ticks.
        watches.retain(|key, (source, _)| {
            self.deadlines.get(key).is_none_or(Option::is_none)
                && !source["profile"]
                    .as_str()
                    .is_some_and(|p| self.jobs.contains_key(p))
        });
        // Manual retry removes the slot, so a late completion cannot reset it.
        self.deadlines
            .extend(watches.keys().map(|key| (key.clone(), None)));
        watches
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn watch_account(&self) -> Option<i64> {
        self.backend_connection
            .lock()
            .ok()?
            .as_ref()?
            .authenticated_user_id
    }

    // Run before filtering out other owners. The active account may not
    // have any assistants, so no replacement schedule is guaranteed.
    pub(super) fn reconcile_watch_account(&self) {
        let current = self.watch_account();
        let mut subscribers = self
            .connection_subscribers
            .lock()
            .expect("connection subscriber lock");
        let schedule = &mut subscribers.watches;
        if schedule.owner.is_some_and(|(id, _)| Some(id) != current) {
            schedule.reset();
        }
    }

    pub(in crate::runtime_work::handler) fn invalidate_watch_deadline(
        &self,
        user: i64,
        source: &Value,
    ) {
        if source_provider(source) == CONNECTOR_MARKET_PROVIDER {
            let mut subscribers = self
                .connection_subscribers
                .lock()
                .expect("connection subscriber lock");
            let schedule = &mut subscribers.watches;
            if schedule.owner.is_some_and(|(id, _)| id == user) {
                schedule.deadlines.remove(&collection_source_key(source));
            }
        }
    }

    // Keep long vendor requests outside the plugin polling budget.
    pub(super) fn schedule_watches(
        &self,
        store: &LocalTaskStore,
        user: i64,
        version: &Value,
        sources: &mut Sources,
    ) -> Result<(), AppIpcError> {
        let watches: Sources = sources
            .extract_if(.., |_, (source, _)| {
                source_provider(source) == CONNECTOR_MARKET_PROVIDER
            })
            .collect();
        if watches.is_empty() || self.watch_account() != Some(user) {
            let mut subscribers = self
                .connection_subscribers
                .lock()
                .expect("connection subscriber lock");
            let schedule = &mut subscribers.watches;
            if schedule.owner.is_some_and(|(id, _)| id == user) {
                schedule.reset();
            }
            return Ok(());
        }
        let owner = (user, version.as_i64().ok_or_else(denied)?);
        let mut subscribers = self
            .connection_subscribers
            .lock()
            .expect("connection subscriber lock");
        let schedule = &mut subscribers.watches;
        let due = schedule.take_due(owner, watches, chrono::Utc::now().timestamp_millis());
        // One installation may share a single browser session across all
        // query parameters. Serialize it without blocking other profiles.
        let mut profiles = BTreeMap::<String, Sources>::new();
        for (key, (source, roles)) in due {
            let profile = source["profile"].as_str().ok_or_else(denied)?;
            profiles
                .entry(profile.to_owned())
                .or_default()
                .insert(key, (source, roles));
        }
        for (profile, watches) in profiles {
            let handler = self.clone();
            let store = store.clone();
            let slots = schedule.slots.clone();
            schedule.jobs.insert(
                profile,
                tokio::spawn(async move {
                    handler
                        .collect_profile(&store, owner, &slots, watches)
                        .await;
                }),
            );
        }
        Ok(())
    }

    async fn collect_profile(
        &self,
        store: &LocalTaskStore,
        owner: (i64, i64),
        slots: &Semaphore,
        watches: Sources,
    ) {
        let version = json!(owner.1);
        for (key, (source, roles)) in watches {
            // Queue a single read at a time so a large installation cannot
            // monopolize the runtime while other installations are waiting.
            let Ok(_slot) = slots.acquire().await else {
                return;
            };
            // A queued read may outlive a logout between maintenance ticks.
            if self.watch_account() != Some(owner.0) {
                return;
            }
            let at = match self
                .poll_stand_in_connection_source(store, owner.0, &source, &roles, &version)
                .await
            {
                Ok(at) => at,
                Err(error) => {
                    log_executor_event("Assistant watch deferred", &[("code", error.code)]);
                    continue;
                }
            };
            let mut subscribers = self
                .connection_subscribers
                .lock()
                .expect("connection subscriber lock");
            let schedule = &mut subscribers.watches;
            if schedule.owner != Some(owner) {
                return;
            }
            if let Some(slot) = schedule.deadlines.get_mut(&key) {
                *slot = at;
            }
        }
    }
}

fn future(due: i64, now: i64) -> bool {
    due > now && due <= now + INTERVAL_MS as i64
}

// No admission means no observation. Keep the cursor and let the next
// maintenance cycle recheck authorization before attempting another read.
pub(super) fn defer_to_next_cycle(source: &Value, code: &str) -> bool {
    source_provider(source) == CONNECTOR_MARKET_PROVIDER
        && matches!(code, OBSERVATION_BUSY | "connection_configuration_changed")
}

pub(super) fn same_checkpoint_source(previous: &Value, source: &Value) -> bool {
    ["enabledAfter", "generation", "subscriptionId"]
        .into_iter()
        .all(|key| previous[key] == source[key])
        && (source_provider(source) != CONNECTOR_MARKET_PROVIDER
            || previous.get("arguments") == source.get("arguments"))
}

pub(super) fn pending(source: &Value, state: &Value) -> bool {
    let now = chrono::Utc::now().timestamp_millis();
    source_provider(source) == CONNECTOR_MARKET_PROVIDER
        && state["checkpoint"]["nextDueMs"]
            .as_i64()
            .is_some_and(|due| future(due, now))
}

fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "Connector watch requires the owning assistant and account",
    )
}

fn configuration_changed() -> AppIpcError {
    AppIpcError::new(
        "connection_configuration_changed",
        "Assistant watch settings or connection changed",
    )
}

fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "connector_unavailable",
        "Could not check for connector updates",
    )
}

#[derive(serde::Deserialize)]
struct Observation {
    revision: String,
    digest: Option<String>,
    items: Option<BTreeMap<String, String>>,
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn observe_connector(
        &self,
        store: &LocalTaskStore,
        user: i64,
        source: &Value,
        roles: &[Value],
        checkpoint: &Value,
    ) -> Result<Value, AppIpcError> {
        let [role] = roles else { return Err(denied()) };
        let assistant = role["id"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(denied)?;
        if user <= 0
            || role["userId"].as_i64() != Some(user)
            || role["enabled"] != true
            || source["policy"]["automatic"] != true
            || source["policy"]["askBeforeAct"] != true
            || stand_in_collection_connection(role, source) != Some(source)
        {
            return Err(denied());
        }
        let stopped = || {
            store
                .assistant_is_stopped(user, assistant)
                .map_err(settings_error)
        };
        let connection = self.verified_grant_connection().await?.ok_or_else(denied)?;
        if connection.authenticated_user_id != Some(user) || stopped()? {
            return Err(denied());
        }
        let name = qualify_tool(
            source["profile"].as_str().ok_or_else(denied)?,
            source["kind"].as_str().ok_or_else(denied)?,
        );
        let response = Self::runtime_request_builder(
            &connection,
            reqwest::Method::POST,
            "/assistant-connectors/observe",
        )?
        .timeout(std::time::Duration::from_secs(35))
        .json(&json!({"user_id":user,"assistant_id":assistant,"name":name,
                "arguments":source["arguments"]}))
        .send()
        .await;
        let observation = match response {
            Ok(response) => Observation::read(response).await,
            Err(_) => Err(unavailable()),
        };
        // Even a failed read belongs to the connection that started it.
        // Never back off a replacement credential on a stale rejection.
        if self.backend_connection_snapshot()?.as_ref() != Some(&connection) {
            return Err(configuration_changed());
        }
        if stopped()? {
            return Err(denied());
        }
        observation?.page(source, checkpoint)
    }
}

fn fingerprint(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Observation {
    async fn read(mut response: reqwest::Response) -> Result<Self, AppIpcError> {
        // Keep upstream error bodies out of the saved collection state.
        match response.status().as_u16() {
            200 => {}
            401 | 403 => return Err(denied()),
            429 => {
                return Err(AppIpcError::new(
                    OBSERVATION_BUSY,
                    "Observation capacity busy",
                ))
            }
            428 => {
                return Err(AppIpcError::new(
                    "connector_browser_login_required",
                    "浏览器登录已过期，请本人重新登录此连接器后重试。",
                ))
            }
            404 | 422 => {
                return Err(AppIpcError::new(
                    "source_removed",
                    "Connector watch is unavailable",
                ))
            }
            _ => return Err(unavailable()),
        }
        // 128 fingerprints plus versions fit in 18 KiB. Bound chunked
        // responses as well, before building an index or persisting a cursor.
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
            if bytes.len() + chunk.len() > 32 * 1024 {
                return Err(unavailable());
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| unavailable())
    }

    fn page(self, source: &Value, previous: &Value) -> Result<Value, AppIpcError> {
        let now = chrono::Utc::now();
        let mut next = json!({"revision":self.revision,
            "nextDueMs":now.timestamp_millis() + INTERVAL_MS as i64});
        if !fingerprint(&self.revision) {
            return Err(unavailable());
        }
        let label = source["name"].as_str().ok_or_else(denied)?;
        let same = previous["revision"] == self.revision;
        let mut events = Vec::new();
        let mut changed = |object: &Value, stamp: &str| {
            // A replay after a failed checkpoint write must reuse the same ID,
            // even across restarts. A later A -> B -> A -> B is a new change.
            let version = LocalTaskStore::coordination_event_version(&json!([
                object,
                self.revision,
                stamp,
                previous["nextDueMs"]
            ]));
            events.push(json!({"id":version,"objectId":object,"version":version,
                "text":format!("Connector update: {label}"),"at":now.to_rfc3339()}));
        };
        match (self.digest, self.items) {
            (Some(digest), None) if fingerprint(&digest) => {
                if same
                    && previous["digest"]
                        .as_str()
                        .is_some_and(|old| fingerprint(old) && old != digest)
                {
                    changed(&source["id"], &digest);
                }
                next["digest"] = Value::String(digest);
            }
            (None, Some(items)) if items.len() <= 128 => {
                let prior = previous["items"].as_object().filter(|_| same);
                for (key, stamp) in &items {
                    if !fingerprint(key) || !fingerprint(stamp) {
                        return Err(unavailable());
                    }
                    if prior.is_some_and(|old| old.get(key).and_then(Value::as_str) != Some(stamp))
                    {
                        // Isolate overlapping queries and keep even the remote
                        // fingerprints out of the assistant's task history.
                        let object =
                            LocalTaskStore::coordination_event_version(&json!([source["id"], key]));
                        changed(&Value::String(object), stamp);
                    }
                }
                next["items"] = json!(items);
            }
            _ => return Err(unavailable()),
        }
        Ok(json!({"events":events,"nextCheckpoint":next}))
    }
}

#[cfg(test)]
async fn serve_watch_api(
    handler: &RuntimeWorkRpcHandler,
    observe: axum::routing::MethodRouter,
) -> tokio::task::JoinHandle<()> {
    use axum::{routing::get, Json, Router};
    let api = Router::new()
        .route("/api/users/me", get(|| async { Json(json!({"id":7})) }))
        .route("/api/assistant-connectors/observe", observe);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
        backend_url: format!("http://{}/api", listener.local_addr().unwrap()),
        auth_token: "desktop-session".into(),
        authenticated_user_id: Some(7),
        ..Default::default()
    });
    tokio::spawn(async move { axum::serve(listener, api).await.unwrap() })
}

#[cfg(test)]
#[tokio::test]
#[allow(clippy::await_holding_lock)] // Other ingress fixtures switch the process-wide executor home.
async fn private_watch_rebaselines_and_enqueues_only_owned_changes() {
    use crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device;
    use axum::{
        http::{HeaderMap, StatusCode},
        routing::post,
        Json,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device");
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(7, "device").unwrap();
    let mut role = crate::test_env::stand_in_role("device");
    let slug = "ap-self-a1b2c3d4e5f67890123456789abcdef0";
    role["id"] = json!("review");
    role["enabled"] = json!(true);
    role["connections"] = json!([{"providerId":CONNECTOR_MARKET_PROVIDER,"profile":slug,
        "id":"4891b642-1314-46ca-b749-1b632820eceb","kind":"read_issue","name":"Issue 42",
        "arguments":{"issue":42},"policy":{"automatic":true,"askBeforeAct":true}}]);
    settings["roles"] = json!([role]);
    let mut unsafe_settings = settings.clone();
    unsafe_settings["roles"][0]["connections"][0]["policy"]["askBeforeAct"] = json!(false);
    assert!(store
        .save_personal_stand_in(7, "device", unsafe_settings)
        .is_err());
    let settings = store.save_personal_stand_in(7, "device", settings).unwrap();
    let (source, roles) = collection_sources(&stand_in_identities(&settings))
        .into_values()
        .next()
        .unwrap();

    let requests = Arc::new(AtomicUsize::new(0));
    let count = requests.clone();
    let backend = handler.backend_connection.clone();
    let server = serve_watch_api(&handler, post(move |headers: HeaderMap, Json(body): Json<Value>| async move {
            assert_eq!(headers["authorization"],"Bearer desktop-session");
            assert_eq!(body, json!({"user_id":7,"assistant_id":"review",
                "name":format!("{slug}__read_issue"),"arguments":{"issue":42}}));
            let index = count.fetch_add(1, Ordering::SeqCst);
            let (revision,digest) = match index {
                0 | 1 => ("a","1"),
                2 | 3 => ("a","2"),
                4 => ("b","3"),
                6 => return (StatusCode::PRECONDITION_REQUIRED, Json(json!({"detail":"private-report"}))),
                7 => return (StatusCode::TOO_MANY_REQUESTS, Json(json!({"detail":"private-report"}))),
                8 => ("c","4"),
                9 => ("c","5"),
                10 | 11 => {
                    backend.lock().unwrap().as_mut().unwrap().authenticated_user_id = Some(8);
                    if index == 10 {
                        return (StatusCode::BAD_GATEWAY, Json(Value::Null));
                    }
                    ("c","6")
                }
                12 | 13 => {
                    backend.lock().unwrap().as_mut().unwrap().auth_token = "replacement-session".into();
                    if index == 12 {
                        return (StatusCode::FORBIDDEN, Json(Value::Null));
                    }
                    ("c","6")
                }
                14 => return (StatusCode::FORBIDDEN, Json(Value::Null)),
                _ => ("b","?"),
            };
            (StatusCode::OK,Json(json!({"revision":revision.repeat(64),"digest":digest.repeat(64),"result":"private-report"})))
        })).await;
    let duplicate = [roles[0].clone(), roles[0].clone()];
    assert!(handler
        .observe_connector(&store, 7, &source, &duplicate, &Value::Null)
        .await
        .is_err());
    let mut other = roles.clone();
    other[0]["userId"] = json!(8);
    assert!(handler
        .observe_connector(&store, 8, &source, &other, &Value::Null)
        .await
        .is_err());
    store.set_assistant_stopped(7, "review", true).unwrap();
    assert!(handler
        .observe_connector(&store, 7, &source, &roles, &Value::Null)
        .await
        .is_err());
    store.set_assistant_stopped(7, "review", false).unwrap();

    let poll = || {
        handler.poll_stand_in_connection_source(&store, 7, &source, &roles, &settings["version"])
    };
    let read = || store.stand_in_source(7, &source).unwrap();
    let advance = || {
        let mut state = read();
        state["checkpoint"]["nextDueMs"] = json!(0);
        store.save_stand_in_source(7, &source, &state).unwrap();
        state
    };
    let schedule = || {
        let mut sources = collection_sources(&stand_in_identities(&settings));
        handler
            .schedule_watches(&store, 7, &settings["version"], &mut sources)
            .unwrap();
        assert!(sources.is_empty());
        handler
            .connection_subscribers
            .lock()
            .unwrap()
            .watches
            .jobs
            .remove(slug)
    };
    schedule().unwrap().await.unwrap();
    assert!(pending(&source, &read()));
    assert!(schedule().is_none());
    poll().await.unwrap();
    assert_eq!(requests.load(Ordering::SeqCst), 1);
    advance();
    poll().await.unwrap();
    assert!(store.stand_in_events(7).unwrap().is_empty());
    let before_change = advance();
    poll().await.unwrap();
    // Replay a page after interrupted checkpoint persistence.
    store
        .save_stand_in_source(7, &source, &before_change)
        .unwrap();
    poll().await.unwrap();
    advance();
    poll().await.unwrap();
    assert_eq!(read()["checkpoint"]["revision"], "b".repeat(64));
    let events = store.stand_in_events(7).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["roleIds"], json!(["review"]));
    assert_eq!(events[0]["source"]["policy"]["askBeforeAct"], true);
    assert!(!events[0].to_string().contains("private-report"));
    let prior = advance();
    poll().await.unwrap();
    assert_eq!(read()["checkpoint"], prior["checkpoint"]);
    assert!(collection_retry_pending(&read(), &settings["version"]));
    poll().await.unwrap();
    assert_eq!(requests.load(Ordering::SeqCst), 6);
    assert!(!read().to_string().contains("private-report"));
    let retry = || {
        handler
            .retry_connection_source(json!({"userId":7, "source":source}))
            .unwrap()
    };
    retry();
    schedule().unwrap().await.unwrap();
    assert_eq!(read()["error"]["code"], "connector_browser_login_required");
    assert_eq!(read()["checkpoint"], prior["checkpoint"]);
    assert!(!read().to_string().contains("private-report"));
    assert!(schedule().is_none());
    // On restart only the first tick should need to reload a backed-off watch.
    handler.connection_subscribers.lock().unwrap().watches = Schedule::default();
    schedule().unwrap().await.unwrap();
    assert!(schedule().is_none());
    assert_eq!(requests.load(Ordering::SeqCst), 7);
    retry();
    let before_busy = read();
    schedule().unwrap().await.unwrap();
    // A full runtime must not cause an inline replay, a persisted failure
    // or a five-minute delay. Only the next maintenance tick retries.
    assert_eq!(requests.load(Ordering::SeqCst), 8);
    assert_eq!(read(), before_busy);
    assert_eq!(store.stand_in_events(7).unwrap().len(), 1);
    schedule().unwrap().await.unwrap();
    assert_eq!(requests.load(Ordering::SeqCst), 9);
    assert!(read()["error"].is_null());
    assert_eq!(read()["checkpoint"]["revision"], "c".repeat(64));
    assert_eq!(store.stand_in_events(7).unwrap().len(), 1);
    advance();
    poll().await.unwrap();
    assert_eq!(store.stand_in_events(7).unwrap().len(), 2);
    // Hold all permits so the old account still has queued work while the
    // new account has no saved assistants and will never call schedule_watches.
    let slots = handler
        .connection_subscribers
        .lock()
        .unwrap()
        .watches
        .slots
        .clone();
    let held = slots.acquire_many(3).await.unwrap();
    let prior = advance();
    handler.invalidate_watch_deadline(7, &source);
    let mut sources = collection_sources(&stand_in_identities(&settings));
    handler
        .schedule_watches(&store, 7, &settings["version"], &mut sources)
        .unwrap();
    let original = handler.backend_connection_snapshot().unwrap();
    handler
        .backend_connection
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .authenticated_user_id = Some(8);
    handler.poll_connection_stand_ins().await.unwrap();
    assert!(handler
        .connection_subscribers
        .lock()
        .unwrap()
        .watches
        .jobs
        .is_empty());
    drop(held);
    // Both a late failure and a late success must leave the cursor, retry
    // state and event queue untouched when the account or credential changes.
    for expected in 11..=14 {
        *handler.backend_connection.lock().unwrap() = original.clone();
        poll().await.unwrap();
        assert_eq!(requests.load(Ordering::SeqCst), expected);
        assert_eq!(read(), prior);
        assert_eq!(store.stand_in_events(7).unwrap().len(), 2);
    }
    *handler.backend_connection.lock().unwrap() = original;
    poll().await.unwrap();
    assert_eq!(read()["error"]["code"], "permission_denied");
    assert!(collection_retry_pending(&read(), &settings["version"]));
    assert_eq!(read()["checkpoint"], prior["checkpoint"]);
    let mut updated = settings.clone();
    updated["roles"][0]["connections"] = json!([]);
    store.save_personal_stand_in(7, "device", updated).unwrap();
    assert!(validate_version(&store, 7, &settings["version"]).is_err());
    server.abort();
}

#[cfg(test)]
#[tokio::test]
async fn pending_installation_does_not_block_another_due_watch() {
    let owner = (7, 12);
    let watches = || {
        Sources::from([
            ("a".into(), (json!({"profile":"slow"}), vec![])),
            ("b".into(), (json!({"profile":"ready"}), vec![])),
        ])
    };
    let mut schedule = Schedule::default();
    let _ = schedule.take_due(owner, watches(), 0);
    let (held, canceled) = oneshot::channel::<()>();
    let slow = tokio::spawn(async move {
        let _held = held;
        std::future::pending::<()>().await;
    });
    schedule.jobs.insert("slow".into(), slow);
    let due = INTERVAL_MS as i64;
    schedule.deadlines.insert("b".into(), Some(due));
    assert!(schedule.take_due(owner, watches(), due - 1).is_empty());
    let ready = schedule.take_due(owner, watches(), due);
    assert_eq!(ready.keys().collect::<Vec<_>>(), ["b"]);
    assert_eq!(schedule.take_due((7, 13), watches(), due).len(), 2);
    tokio::time::timeout(std::time::Duration::from_secs(1), canceled)
        .await
        .expect("a new activation must cancel pending reads")
        .unwrap_err();
}

#[cfg(test)]
#[test]
fn only_due_watches_reopen_their_checkpoints() {
    let watches: Sources = (0..64)
        .map(|id| (id.to_string(), (Value::Null, Vec::new())))
        .collect();
    let owner = (7, 12);
    let mut schedule = Schedule::default();
    assert_eq!(schedule.take_due(owner, watches.clone(), 0).len(), 64);
    schedule.deadlines = watches
        .keys()
        .map(|key| (key.clone(), Some(INTERVAL_MS as i64)))
        .collect();
    for tick in 1..20 {
        assert!(schedule
            .take_due(owner, watches.clone(), tick * 15_000)
            .is_empty());
    }
    schedule.deadlines.insert("19".into(), Some(MAX_BACKOFF_MS));
    schedule.deadlines.insert("42".into(), Some(290_000));
    assert_eq!(schedule.take_due(owner, watches.clone(), 290_000).len(), 1);
    assert_eq!(schedule.take_due(owner, watches.clone(), 301_000).len(), 63);
    assert_eq!(schedule.take_due((7, 13), watches, 290_000).len(), 64);
}

#[cfg(test)]
#[tokio::test]
#[allow(clippy::await_holding_lock)] // Keep the global provider registry isolated during replay.
async fn watch_lists_keep_identity_across_order_changes_restarts_and_replays() {
    use crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device;

    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device");
    let open = || LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let source = json!({"providerId":CONNECTOR_MARKET_PROVIDER,"profile":format!("ap-self-{}", "c".repeat(32)),
        "id":"12599adb-0a69-4aa0-93cc-e5de06192fb8","kind":"list","name":"Recent issues",
        "enabledAfter":"2020-01-01T00:00:00Z","arguments":{},
        "policy":{"automatic":true,"askBeforeAct":true}});
    let roles = [json!({"id":"@primary","userId":7,"enabled":true,"connections":[source]})];
    let revision = "c".repeat(64);
    let stamp = |n: usize| format!("{n:064x}");
    let snapshot = |count: usize| Observation {
        revision: revision.clone(),
        digest: None,
        items: Some((0..count).map(|n| (stamp(n), stamp(n))).collect()),
    };
    let baseline = snapshot(0).page(&source, &Value::Null).unwrap();
    assert_eq!(baseline["events"], json!([]));
    let previous = &baseline["nextCheckpoint"];
    assert!(snapshot(129).page(&source, previous).is_err());
    let mut invalid = snapshot(2);
    invalid
        .items
        .as_mut()
        .unwrap()
        .insert(stamp(1), "private-report".into());
    assert!(invalid.page(&source, previous).is_err());
    open()
        .save_stand_in_source(7, &source, &json!({"checkpoint":previous}))
        .unwrap();

    for _ in 0..2 {
        let store = open();
        let old = store.stand_in_source(7, &source).unwrap();
        let mut page = snapshot(128).page(&source, &old["checkpoint"]).unwrap();
        let messages = page["events"].take().as_array().unwrap().clone();
        assert_eq!(messages.len(), 128);
        assert!(page["nextCheckpoint"].get("digest").is_none());
        assert!(!messages[0].to_string().contains(&stamp(0)));
        handler
            .collect_connection_page(&store, 7, &source, &roles, (messages, Value::Null))
            .await
            .unwrap();
    }
    assert_eq!(open().pending_stand_in_events(7).unwrap().len(), 128);
    let prior = json!({"revision":revision, "items":{
        (stamp(3)):stamp(3), (stamp(1)):stamp(9), (stamp(0)):stamp(0)
    }});
    let page = snapshot(3).page(&source, &prior).unwrap();
    // 0 is unchanged, 1 was edited, 2 is new and 3 was removed.
    assert_eq!(page["events"].as_array().unwrap().len(), 2);
    let mut rotated = snapshot(2);
    rotated.revision = "e".repeat(64);
    assert_eq!(rotated.page(&source, &prior).unwrap()["events"], json!([]));
    assert_eq!(
        snapshot(3).page(&source, &page["nextCheckpoint"]).unwrap()["events"],
        json!([])
    );
}

#[cfg(test)]
#[tokio::test]
#[allow(clippy::await_holding_lock)] // The provider registry uses process-wide test configuration.
async fn watches_serialize_each_installation_but_different_profiles_overlap() {
    use crate::runtime_work::handler::tests::isolated_runtime_work_handler_for_device;
    use axum::{http::StatusCode, routing::post, Json};
    use std::collections::BTreeSet;

    let _lock = crate::test_env::lock();
    let root = tempfile::tempdir().unwrap();
    let handler = isolated_runtime_work_handler_for_device(root.path(), "device");
    let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
    let mut settings = store.personal_stand_in(7, "device").unwrap();
    let mut role = crate::test_env::stand_in_role("device");
    role["enabled"] = json!(true);
    let watch = |profile: usize, id: u128| {
        json!({
            "providerId": CONNECTOR_MARKET_PROVIDER, "profile":format!("ap-self-{profile:032x}"),
            "id": uuid::Uuid::from_u128(id).to_string(),"kind":"read_issue","name":"Issue",
            "arguments":{"issue":id as u64}, "policy":{"automatic":true,"askBeforeAct":true}
        })
    };
    role["connections"] = json!([
        watch(1, 1),
        watch(1, 2),
        watch(2, 3),
        watch(3, 4),
        watch(4, 5)
    ]);
    settings["roles"] = json!([role]);
    let settings = store.save_personal_stand_in(7, "device", settings).unwrap();
    let mut sources = collection_sources(&stand_in_identities(&settings));
    let active = Arc::new(Mutex::new(BTreeSet::new()));
    let seen = Arc::new(Mutex::new(BTreeSet::new()));
    let first_wave = Arc::new(tokio::sync::Barrier::new(3));
    let server = serve_watch_api(
        &handler,
        post(move |Json(body): Json<Value>| {
            let (active, seen, first_wave) = (active.clone(), seen.clone(), first_wave.clone());
            async move {
                let key = body["name"].as_str().unwrap().to_owned();
                {
                    let mut active = active.lock().unwrap();
                    if active.len() >= 3 || !active.insert(key.clone()) {
                        return (StatusCode::TOO_MANY_REQUESTS, Json(Value::Null));
                    }
                }
                let first = {
                    let mut seen = seen.lock().unwrap();
                    seen.insert(key.clone()) && seen.len() <= 3
                };
                if first {
                    first_wave.wait().await;
                    tokio::task::yield_now().await;
                }
                active.lock().unwrap().remove(&key);
                (
                    StatusCode::OK,
                    Json(json!({"revision":"b".repeat(64),"digest":"d".repeat(64)})),
                )
            }
        }),
    )
    .await;
    handler
        .schedule_watches(&store, 7, &settings["version"], &mut sources)
        .unwrap();
    let jobs = std::mem::take(&mut handler.connection_subscribers.lock().unwrap().watches.jobs);
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        futures_util::future::try_join_all(jobs.into_values()),
    )
    .await
    .expect("three distinct connector profiles should reach the server together")
    .unwrap();
    for source in settings["roles"][0]["connections"].as_array().unwrap() {
        let state = store.stand_in_source(7, source).unwrap();
        assert_eq!(state["checkpoint"]["digest"], "d".repeat(64));
    }
    server.abort();
}
