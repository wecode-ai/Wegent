//! Target-indexed browser reservations and blocking authorization preparation.
use super::*;
use crate::plugin_account_auth::{
    authorization::{AuthorizationAttempt, AuthorizationScope, CleanupPermit},
    AuthError,
};

pub(super) type Preparation = Box<
    dyn FnOnce(
            Arc<AtomicBool>,
            CleanupPermit,
        ) -> std::pin::Pin<
            Box<
                dyn std::future::Future<Output = Result<Option<AuthorizationAttempt>, AuthError>>
                    + Send,
            >,
        > + Send,
>;

pub(super) fn preparation(
    root: &Path,
    spec: &LocalAuthSpec,
    payload: &Value,
) -> Option<Preparation> {
    if !spec.account_auth || AuthIntent::from_request(payload) != AuthIntent::ManagedRecovery {
        return None;
    }
    let name = spec.managed_recovery_environment.clone()?;
    let root = root.to_path_buf();
    let spec = spec.clone();
    let payload = payload.clone();
    let scope = AuthorizationScope::capture();
    Some(Box::new(move |active, cleanup| {
        Box::pin(async move {
            let current_scope = scope.clone();
            let current = move || {
                if !active.load(Ordering::Acquire) {
                    return Err(AuthError("plugin_auth_execution_cancelled"));
                }
                current_scope.ensure_current()
            };
            let attempt = crate::plugin_account_auth::authorization::begin(
                &root,
                &spec.connector_slug,
                &name,
                &spec.auth_definition,
                &payload,
                current,
                cleanup,
            )
            .await?;
            scope.ensure_current()?;
            Ok(Some(attempt))
        })
    }))
}

pub(super) async fn prepare(
    preparation: Option<Preparation>,
    active: Arc<AtomicBool>,
) -> Result<Option<AuthorizationAttempt>, AuthError> {
    let Some(preparation) = preparation else {
        return Ok(None);
    };
    let cleanup = crate::plugin_account_auth::authorization::reserve_cleanup().await?;
    preparation(active, cleanup).await
}

#[derive(Hash, PartialEq, Eq)]
pub(super) struct BrowserAuthKey {
    pub(super) plugin: String,
    pub(super) connector: String,
    pub(super) root: Option<PathBuf>,
    pub(super) marketplace: Option<String>,
}

impl BrowserAuthSession {
    fn key(&self) -> BrowserAuthKey {
        BrowserAuthKey {
            plugin: self.plugin_key.clone(),
            connector: self.connector_slug.clone(),
            root: self.plugin_root.clone(),
            marketplace: self.marketplace_id.clone(),
        }
    }
}

#[derive(Default)]
pub(super) struct BrowserAuthSessions {
    sessions: HashMap<String, BrowserAuthSession>,
    targets: HashMap<BrowserAuthKey, String>,
}

impl std::ops::Deref for BrowserAuthSessions {
    type Target = HashMap<String, BrowserAuthSession>;
    fn deref(&self) -> &Self::Target {
        &self.sessions
    }
}

impl BrowserAuthSessions {
    pub(super) fn retain(&mut self, mut keep: impl FnMut(&str, &BrowserAuthSession) -> bool) {
        self.sessions.retain(|id, session| {
            if keep(id, session) {
                return true;
            }
            let key = session.key();
            if self.targets.get(&key).is_some_and(|current| current == id) {
                self.targets.remove(&key);
            }
            false
        });
    }

    pub(super) fn insert(&mut self, id: String, session: BrowserAuthSession) {
        self.targets.insert(session.key(), id.clone());
        self.sessions.insert(id, session);
    }

    pub(super) fn remove(&mut self, id: &str) -> Option<BrowserAuthSession> {
        let session = self.sessions.remove(id)?;
        let key = session.key();
        if self.targets.get(&key).is_some_and(|current| current == id) {
            self.targets.remove(&key);
        }
        Some(session)
    }

    pub(super) fn for_target(
        &self,
        key: &BrowserAuthKey,
    ) -> Option<(&String, &BrowserAuthSession)> {
        let id = self.targets.get(key)?;
        self.sessions.get(id).map(|session| (id, session))
    }
}

pub(super) struct BrowserAuthReservation(pub(super) Arc<AtomicBool>);

impl Drop for BrowserAuthReservation {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

pub(super) fn active_browser_auth_state(
    sessions: &BrowserAuthSessions,
    plugin_key: &str,
    connector_slug: &str,
    root: Option<&Path>,
    marketplace_id: Option<&str>,
    target: &BrowserAuthTarget,
) -> Result<Option<Arc<Mutex<Value>>>, AppIpcError> {
    let key = BrowserAuthKey {
        plugin: plugin_key.into(),
        connector: connector_slug.into(),
        root: root.map(Path::to_path_buf),
        marketplace: marketplace_id.map(str::to_owned),
    };
    let session = sessions
        .for_target(&key)
        .map(|(_, session)| session)
        .filter(|session| !session.task.is_finished());
    match session {
        Some(session) if session.target != *target => Err(AppIpcError::new(
            "plugin_auth_source_busy",
            "Another account authorization is in progress",
        )),
        Some(session) => Ok(Some(Arc::clone(&session.state))),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reuses_active_browser_auth_session_state() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let plugin_key = format!("plugin-{}", Uuid::new_v4());
        let connector_slug = "browser-auth".to_owned();
        let session_id = Uuid::new_v4().to_string();
        let state = Arc::new(tokio::sync::Mutex::new(browser_session_state(
            "waiting_browser",
            "Complete authorization in the browser",
            &session_id,
        )));
        let task = tokio::spawn(async { std::future::pending::<()>().await });
        browser_auth_sessions().lock().await.insert(
            session_id.clone(),
            BrowserAuthSession {
                plugin_key: plugin_key.clone(),
                connector_slug: connector_slug.clone(),
                marketplace_id: None,
                plugin_root: Some(root.clone()),
                target: browser_auth_target(&Value::Null, true),
                state,
                task,
            },
        );

        let state = {
            let sessions = browser_auth_sessions().lock().await;
            active_browser_auth_state(
                &sessions,
                &plugin_key,
                &connector_slug,
                Some(&root),
                None,
                &browser_auth_target(&Value::Null, true),
            )
            .unwrap()
            .expect("active session")
        };
        let reused = state.lock().await;

        assert_eq!(
            reused.get("sessionId").and_then(Value::as_str),
            Some(session_id.as_str())
        );
        {
            let sessions = browser_auth_sessions().lock().await;
            let session = sessions.get(&session_id).unwrap();
            let request = json!({"pluginKey":plugin_key,"connectorSlug":connector_slug});
            validate_session_identity(&request, session).unwrap();
            for (key, value) in [
                ("purpose", "local"),
                ("actionScope", "local"),
                ("purpose", "managed_recovery"),
                ("actionScope", "managed"),
                ("accountId", "account-b"),
                ("connectionId", "connection-b"),
            ] {
                let mut different = request.clone();
                different[key] = json!(value);
                assert_eq!(
                    validate_session_identity(&different, session)
                        .unwrap_err()
                        .code,
                    "local_auth_session_mismatch"
                );
                assert!(
                    matches!(active_browser_auth_state(&sessions, &plugin_key, &connector_slug, Some(&root), None, &browser_auth_target(&different, true)), Err(error) if error.code == "plugin_auth_source_busy")
                );
            }
            assert!(!session.task.is_finished());
        }
        let session = browser_auth_sessions()
            .lock()
            .await
            .remove(&session_id)
            .expect("inserted session");
        session.task.abort();
    }

    #[test]
    fn local_intent_wins_and_legacy_registration_does_not_request_recovery() {
        for payload in [
            json!({"purpose":"local","actionScope":"managed"}),
            json!({"purpose":"managed_recovery","actionScope":"local"}),
        ] {
            let intent = browser_auth_target(&payload, true).intent;
            assert_eq!(intent, AuthIntent::Local);
            assert!(!intent.registers(true));
        }
        for payload in [
            json!({"purpose":"managed_recovery"}),
            json!({"actionScope":"managed"}),
        ] {
            let intent = browser_auth_target(&payload, true).intent;
            assert_eq!(intent, AuthIntent::ManagedRecovery);
            assert!(intent.registers(true));
        }
        let legacy = browser_auth_target(&json!({}), true).intent;
        assert_eq!(legacy, AuthIntent::Legacy);
        assert!(legacy.registers(true));
        assert!(!legacy.registers(false));
    }

    #[tokio::test]
    async fn local_logout_and_cancellation_leave_pending_account_logins_intact() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().canonicalize().unwrap();
        let plugin = format!("auth-{}", Uuid::new_v4());
        fs::create_dir(root.join(".codex-plugin")).unwrap();
        fs::write(
            root.join(".codex-plugin/plugin.json"),
            json!({
                "name":plugin, "connectors":[{"slug":"mail","accountAuth":{},
                "localAuth":{"kind":"browser_oauth","health":["auth.sh"],"start":["auth.sh"]}}]
            })
            .to_string(),
        )
        .unwrap();
        let mut local = json!({"pluginRoot":root,"pluginKey":plugin,"connectorSlug":"mail","actionScope":"local"});
        for intent in [Value::Null, json!("managed"), json!("local")] {
            let id = Uuid::new_v4().to_string();
            let mut request = local.clone();
            request["sessionId"] = json!(id);
            if intent.is_null() {
                request.as_object_mut().unwrap().remove("actionScope");
            } else {
                request["actionScope"] = intent.clone();
            }
            browser_auth_sessions().lock().await.insert(
                id.clone(),
                BrowserAuthSession {
                    plugin_key: plugin.clone(),
                    connector_slug: "mail".into(),
                    marketplace_id: None,
                    plugin_root: Some(root.clone()),
                    target: browser_auth_target(&request, true),
                    state: Arc::new(Mutex::new(browser_session_state(
                        "waiting_browser",
                        "",
                        &id,
                    ))),
                    task: tokio::spawn(std::future::pending()),
                },
            );
            local["sessionId"] = json!(id);
            if intent != "local" {
                assert_eq!(
                    start(local.clone()).await.unwrap_err().code,
                    "plugin_auth_source_busy"
                );
                assert_eq!(
                    cancel(local.clone()).await.unwrap_err().code,
                    "local_auth_session_mismatch"
                );
                assert_eq!(
                    poll(local.clone()).await.unwrap_err().code,
                    "local_auth_session_mismatch"
                );
            }
            if intent == "managed" {
                // A package change must not reclassify the already running login.
                let path = root.join(".codex-plugin/plugin.json");
                let mut updated: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                updated["connectors"][0]
                    .as_object_mut()
                    .unwrap()
                    .remove("accountAuth");
                fs::write(path, updated.to_string()).unwrap();
            }
            assert_eq!(logout(local.clone()).await.unwrap()["status"], "ok");
            if intent == "local" {
                assert_eq!(
                    poll(request).await.unwrap_err().code,
                    "local_auth_session_missing"
                );
            } else {
                assert_eq!(
                    poll(request.clone()).await.unwrap()["status"],
                    "waiting_browser"
                );
                assert_eq!(cancel(request).await.unwrap()["status"], "cancelled");
            }
        }
    }
}
