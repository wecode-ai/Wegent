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
    if !spec.account_auth || !is_managed_auth(payload) {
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
    target: &Value,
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
