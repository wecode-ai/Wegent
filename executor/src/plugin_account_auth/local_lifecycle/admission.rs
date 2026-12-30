//! Fence commands still preparing a runtime or obtaining credentials when logout commits.
use super::*;
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock, Weak},
};

type Key = (PathBuf, u64, String);
type Registry = Mutex<HashMap<Key, Weak<Fence>>>;

fn registry() -> &'static Registry {
    static ACTIVE: OnceLock<Registry> = OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

struct Fence {
    key: Key,
    valid: AtomicBool,
}

impl Drop for Fence {
    fn drop(&mut self) {
        if let Ok(mut active) = registry().lock() {
            if active
                .get(&self.key)
                .is_some_and(|f| std::ptr::eq(f.as_ptr(), self))
            {
                active.remove(&self.key);
            }
        }
    }
}

pub(super) fn invalidate(owner: &Path, id: u64, slug: &str) {
    let entry = registry()
        .lock()
        .expect("active connector commands")
        .remove(&(owner.to_owned(), id, slug.to_owned()));
    if let Some(fence) = entry.and_then(|f| f.upgrade()) {
        fence.valid.store(false, Ordering::Release);
    }
}

pub(crate) struct CommandPermit {
    scope: AuthorizationScope,
    fence: Option<Arc<Fence>>,
    pub(crate) local: bool,
    pub(crate) revoking: bool,
}

impl CommandPermit {
    pub(crate) async fn acquire(id: u64, slug: &str) -> Result<Self, AuthError> {
        let scope = AuthorizationScope::capture();
        let fence = if let (Some(home), Some(account)) = (&scope.home, &scope.account) {
            let key = (authorization::directory(home, account), id, slug.to_owned());
            let mut active = registry().lock().expect("active connector commands");
            Some(active.get(&key).and_then(Weak::upgrade).unwrap_or_else(|| {
                let fence = Arc::new(Fence {
                    key: key.clone(),
                    valid: AtomicBool::new(true),
                });
                active.insert(key, Arc::downgrade(&fence));
                fence
            }))
        } else {
            None
        };
        let state = outbox::device_login(id, slug).await?;
        if state.login == Some(false) {
            return Err(AuthError("plugin_auth_disconnected"));
        }
        let permit = Self {
            scope,
            fence,
            local: state.login == Some(true),
            revoking: state.revoking,
        };
        permit.check()?;
        Ok(permit)
    }

    pub(crate) fn check(&self) -> Result<(), AuthError> {
        if let Err(error) = self.scope.ensure_current() {
            // Match ConnectionAccount::authorize for an account switch. Broker shutdown
            // remains a cancellation, so callers must not retry the command locally.
            if super::super::broker::account_scope()
                .is_some_and(|account| self.scope.account.as_ref() != Some(&account))
            {
                return Err(AuthError("plugin_auth_broker_unavailable"));
            }
            return Err(error);
        }
        if self
            .fence
            .as_ref()
            .is_some_and(|f| !f.valid.load(Ordering::Acquire))
        {
            return Err(AuthError("plugin_auth_disconnected"));
        }
        Ok(())
    }
}
