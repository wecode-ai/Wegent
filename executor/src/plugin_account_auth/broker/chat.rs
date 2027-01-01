//! Route a managed command's authorization hint to its own live chat turn.
//! Plugin stdout, error strings and the currently focused pane are not routing identities.
use super::{endpoint, Endpoint, ExecutionRequest};
use crate::{
    local::capabilities::ManagedCapabilityManifest,
    plugin_account_auth::gateway::ExecutionGeneration,
};
mod rejection;
#[cfg(test)]
pub(super) use rejection::issue;
pub(in crate::plugin_account_auth) use rejection::resolve;
pub(super) use rejection::Rejections;
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::{hash_map::RandomState, HashMap},
    future::Future,
    hash::BuildHasher,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
};

pub(in crate::plugin_account_auth) const AUTH_REQUIRED: &str = "connector_auth_required";

pub(super) enum Check {
    Status,
    Rejected(ExecutionGeneration),
}

tokio::task_local! {
    static CHECK: Cell<Option<Check>>;
}

pub(in crate::plugin_account_auth) fn request_check() {
    let _ = CHECK.try_with(|check| check.set(Some(Check::Status)));
}

pub(in crate::plugin_account_auth) fn request_login(generation: Option<ExecutionGeneration>) {
    let _ =
        CHECK.try_with(|check| check.set(Some(generation.map_or(Check::Status, Check::Rejected))));
}

// Never keep business arguments in a chat record. The keyed digest is local
// to this process and is only computed for refusals and potential retries.
fn command_key(request: &ExecutionRequest) -> u64 {
    static HASH: std::sync::LazyLock<RandomState> = std::sync::LazyLock::new(RandomState::new);
    HASH.hash_one(request)
}

const MAX_COMMANDS: usize = 8;

#[derive(Default)]
pub(super) struct Sessions {
    by_task: HashMap<String, String>,
    by_token: HashMap<String, Arc<Session>>,
}

pub(super) type Registry = Arc<Mutex<Sessions>>;

type Installation = Arc<tokio::sync::OnceCell<Option<(String, String)>>>;

struct Pending {
    id: u64,
    slug: String,
    reference: Option<String>,
    installation: Installation,
}

#[derive(Default)]
struct Turn {
    id: String,
    pending: hashlink::LinkedHashMap<u64, Pending>,
}

impl Turn {
    fn insert(
        &mut self,
        key: u64,
        request: &ExecutionRequest,
        reference: Option<String>,
    ) -> Installation {
        let id = request.installed_plugin_id;
        // Concurrent commands from one installation share a single indexed manifest read.
        // Reserve before awaiting it so a successful retry can retire the request in flight.
        let installation = self
            .pending
            .values()
            .find(|p| p.id == id)
            .map(|p| p.installation.clone())
            .unwrap_or_default();
        self.pending.insert(
            key,
            Pending {
                id,
                slug: request.connector_slug.clone(),
                reference,
                installation: installation.clone(),
            },
        );
        if self.pending.len() > MAX_COMMANDS {
            self.pending.pop_front();
        }
        installation
    }

    fn into_hint(self) -> Option<Value> {
        let mut seen = std::collections::HashSet::new();
        let mut targets = self.pending.into_iter().filter_map(|(_, item)| {
            let (plugin, market) = item.installation.get()?.as_ref()?;
            if !seen.insert((item.id, item.slug.clone(), item.reference.clone())) {
                return None;
            }
            let mut hint = json!({
                "code":AUTH_REQUIRED, "pluginKey":plugin, "marketplaceId":market, "connectorSlug":item.slug
            });
            if let Some(reference) = item.reference {
                hint["sdkRejection"] = json!(reference);
            }
            Some(hint)
        });
        let mut hint = targets.next()?;
        let rest: Vec<_> = targets.collect();
        if !rest.is_empty() {
            hint["alternatives"] = Value::Array(rest);
        }
        Some(hint)
    }
}

pub(super) struct Session {
    pub(super) revoked: tokio::sync::Notify,
    pub(super) runtime: OnceLock<super::runtime::Credential>,
    pub(super) connection: OnceLock<super::runtime::Connection>,
    revision: u64,
    turn: Mutex<Turn>,
    shell: OnceLock<Arc<ShellKey>>,
}

pub(crate) struct Lease {
    registry: Registry,
    task: String,
    token: String,
}

impl Lease {
    pub(crate) fn connection(&self, connection: super::runtime::Connection) {
        if let Ok(registry) = self.registry.lock() {
            if let Some(session) = registry.by_token.get(&self.token) {
                let _ = session.connection.set(connection);
            }
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut sessions = self.registry.lock().expect("chat broker registry");
        // A replacement lease may already own this task.
        if sessions.revoke(&self.token) {
            sessions.by_task.remove(&self.task);
        }
    }
}

pub(crate) fn bind(task: &str) -> Option<Lease> {
    let active = endpoint().lock().ok()?;
    let endpoint = active.as_ref().filter(|_| !task.is_empty())?;
    let revision = endpoint.pending_logins.revision();
    // Detached children retain their environment. Never reactivate an old
    // bearer, even when the owner and task are unchanged.
    let (token, _) = super::new_token().ok()?;
    let session = Arc::new(Session {
        revoked: Default::default(),
        runtime: OnceLock::new(),
        connection: OnceLock::new(),
        revision,
        turn: Mutex::default(),
        shell: OnceLock::new(),
    });
    let mut sessions = endpoint.chats.lock().ok()?;
    if let Some(old) = sessions.by_task.insert(task.to_owned(), token.clone()) {
        sessions.revoke(&old);
    }
    sessions.by_token.insert(token.clone(), session);
    Some(Lease {
        registry: endpoint.chats.clone(),
        task: task.to_owned(),
        token,
    })
}

impl Sessions {
    fn revoke(&mut self, token: &str) -> bool {
        let Some(session) = self.by_token.remove(token) else {
            return false;
        };
        session.revoked.notify_waiters();
        if let Some(shell) = session.shell.get() {
            self.by_token.remove(&shell.token);
        }
        true
    }

    fn lookup(&self, revision: u64, token: &str) -> Option<&Arc<Session>> {
        let session = self.by_token.get(token)?;
        (session.revision == revision).then_some(session)
    }
}

// A retained Codex thread pins its shell environment at load. Keep its key
// separate from the lease bearer used by other runtimes. Only the native
// thread observer may return an unexposed key for another lease.
#[cfg_attr(test, derive(Default))]
pub(crate) struct ShellKey {
    pub(crate) runtime_key: String,
    token: String,
    task: String,
    revision: u64,
    registry: Weak<Mutex<Sessions>>,
    used: AtomicBool,
}

#[cfg(test)]
pub(crate) fn bind_shell(
    task: &str,
    bearer: &mut String,
    unused: Option<Arc<ShellKey>>,
) -> Option<Arc<ShellKey>> {
    bind_thread(task, bearer, None, unused)
}

pub(super) fn mark_runtime_used(session: &Session) {
    if let Some(key) = session.shell.get() {
        key.used.store(true, Ordering::Release);
    }
}

pub(super) fn runtime_key(session: &Session) -> Option<&str> {
    session.shell.get().map(|shell| shell.runtime_key.as_str())
}

pub(crate) fn bind_thread(
    task: &str,
    bearer: &mut String,
    runtime_key: Option<&str>,
    unused: Option<Arc<ShellKey>>,
) -> Option<Arc<ShellKey>> {
    let active = endpoint().lock().ok()?;
    let endpoint = active.as_ref()?;
    let revision = endpoint.pending_logins.revision();
    let mut sessions = endpoint.chats.lock().ok()?;
    let lease = sessions.by_task.get(task)?;
    let business = lease == bearer;
    let session = sessions.lookup(revision, lease)?.clone();
    if !business
        && !runtime_key.is_some_and(|key| {
            session
                .runtime
                .get()
                .is_some_and(|runtime| runtime.key == key)
        })
    {
        return None;
    }
    let key = match unused {
        Some(key)
            if key.task == task
                && key.revision == revision
                && key.registry.as_ptr() == Arc::as_ptr(&endpoint.chats)
                && !key.used.load(Ordering::Relaxed)
                && !sessions.by_token.contains_key(&key.token) =>
        {
            key
        }
        _ => Arc::new(ShellKey {
            runtime_key: super::new_token().ok()?.0,
            token: super::new_token().ok()?.0,
            task: task.to_owned(),
            revision,
            registry: Arc::downgrade(&endpoint.chats),
            used: AtomicBool::new(false),
        }),
    };
    session.shell.set(key.clone()).ok()?;
    if business {
        sessions.by_token.insert(key.token.clone(), session);
        bearer.clone_from(&key.token);
    }
    Some(key)
}

pub(super) fn current_session(endpoint: &Endpoint, task: &str) -> Option<Arc<Session>> {
    let revision = endpoint.pending_logins.revision();
    let sessions = endpoint.chats.lock().ok()?;
    sessions
        .lookup(revision, sessions.by_task.get(task)?)
        .cloned()
}

pub(super) fn task_token(endpoint: &Endpoint, task: &str) -> Option<String> {
    if task.is_empty() {
        return None;
    }
    let revision = endpoint.pending_logins.revision();
    let sessions = endpoint.chats.lock().ok()?;
    let token = sessions.by_task.get(task)?;
    sessions.lookup(revision, token)?;
    Some(token.clone())
}

pub(super) fn lookup(endpoint: &Endpoint, provided: &str) -> Option<Arc<Session>> {
    if provided.len() != 64 {
        return None;
    }
    let revision = endpoint.pending_logins.revision();
    let sessions = endpoint.chats.lock().ok()?;
    let session = sessions.lookup(revision, provided)?;
    if let Some(key) = session.shell.get() {
        key.used.store(true, Ordering::Relaxed);
    }
    Some(session.clone())
}

pub(crate) fn is_bound(provided: &str) -> bool {
    let active = endpoint().lock().expect("plugin broker");
    active
        .as_ref()
        .is_some_and(|endpoint| lookup(endpoint, provided).is_some())
}

// Codex delivers its terminal notification independently of the shell future.
// Keep only a read-once result on its route. The lease still revokes command
// access as soon as the shell exits, even if delivery has not run yet.
pub(crate) struct Delivery {
    session: Arc<Session>,
    registry: std::sync::Weak<Mutex<Sessions>>,
}

pub(crate) fn delivery(task: &str) -> Option<Delivery> {
    let active = endpoint().lock().ok()?;
    let endpoint = active.as_ref()?;
    let revision = endpoint.pending_logins.revision();
    let sessions = endpoint.chats.lock().ok()?;
    let session = sessions
        .lookup(revision, sessions.by_task.get(task)?)?
        .clone();
    Some(Delivery {
        session,
        registry: Arc::downgrade(&endpoint.chats),
    })
}

impl Delivery {
    pub(crate) fn matches(&self, turn: &str) -> bool {
        !turn.is_empty()
            && self
                .session
                .turn
                .lock()
                .expect("chat authorization turn")
                .id
                == turn
    }

    pub(crate) fn finish(&self, turn: &str, event: &str, data: &mut Value) {
        let active = endpoint().lock().expect("plugin broker");
        if active.as_ref().is_some_and(|endpoint| {
            self.registry.as_ptr() == Arc::as_ptr(&endpoint.chats)
                && self.session.revision == endpoint.pending_logins.revision()
        }) {
            self.session.project(turn, event, data);
        }
    }
}

pub(crate) fn project(task: &str, turn: &str, event: &str, data: &mut Value) {
    if let Some(route) = delivery(task) {
        route.session.project(turn, event, data);
    }
}

impl Session {
    fn project(&self, id: &str, event: &str, data: &mut Value) {
        let mut turn = self.turn.lock().expect("chat authorization turn");
        if event == "response.created" {
            if turn.id != id {
                *turn = Turn {
                    id: id.to_owned(),
                    pending: Default::default(),
                };
            }
        } else if turn.id == id && !id.is_empty() {
            let completed = std::mem::take(&mut *turn);
            if matches!(event, "response.completed" | "response.failed")
                && data["silent_exit"] != true
            {
                if let Some(hint) = completed.into_hint() {
                    data["connectorAuth"] = hint;
                }
            }
        }
    }

    pub(super) fn active(&self, endpoint: &Endpoint, provided: &str) -> bool {
        lookup(endpoint, provided).is_some_and(|session| std::ptr::eq(self, session.as_ref()))
    }

    pub(super) async fn observe(
        &self,
        home: &std::path::Path,
        request: &ExecutionRequest,
        run: impl Future<Output = Result<String, super::AuthError>>,
    ) -> Result<String, super::AuthError> {
        let turn = self
            .turn
            .lock()
            .expect("chat authorization turn")
            .id
            .clone();
        let (result, check) = CHECK
            .scope(Cell::new(None), async {
                let result = run.await;
                (result, CHECK.with(Cell::take))
            })
            .await;
        if turn.is_empty() {
            return result;
        }
        if result.is_ok() {
            let mut current = self.turn.lock().expect("chat authorization turn");
            if current.id == turn && !current.pending.is_empty() {
                current.pending.remove(&command_key(request));
            }
            return result;
        }
        let Some(check) = check else { return result };
        let id = request.installed_plugin_id;
        let reference = if request.account_id.is_some() || matches!(check, Check::Rejected(_)) {
            let Some(key) = rejection::issue(
                self.revision,
                id,
                &request.connector_slug,
                request.account_id.clone(),
                check,
            ) else {
                return result;
            };
            Some(key)
        } else {
            None
        };
        let installation = {
            let mut current = self.turn.lock().expect("chat authorization turn");
            if current.id != turn {
                return result;
            }
            current.insert(command_key(request), request, reference)
        };
        installation
            .get_or_init(|| async {
                let home = home.to_owned();
                tokio::task::spawn_blocking(move || installed_identity(&home, id))
                    .await
                    .ok()
                    .flatten()
            })
            .await;
        result
    }
}

fn installed_identity(home: &std::path::Path, id: u64) -> Option<(String, String)> {
    let path = super::super::migration::manifest_path_for_home(home);
    let manifest = ManagedCapabilityManifest::new(path)
        .load_installed_snapshot()
        .ok()?;
    let entry = manifest.installed_plugin(id).ok()??;
    if entry["managed"] != true
        || entry["enabled"] != true
        || !manifest.manifest()["plugin_sync"]["removals"][id.to_string()].is_null()
    {
        return None;
    }
    Some((
        entry["name"].as_str()?.to_owned(),
        entry["marketplace"].as_str()?.to_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_the_successful_retry_retires_its_own_command() {
        let session = Session {
            revoked: Default::default(),
            runtime: OnceLock::new(),
            connection: OnceLock::new(),
            revision: 0,
            turn: Mutex::default(),
            shell: OnceLock::new(),
        };
        let home = tempfile::tempdir().unwrap();
        let path = super::super::super::migration::manifest_path_for_home(home.path());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, json!({"plugins":{"mail@corp":{
            "name":"mail","marketplace":"corp","installed_plugin_id":42,"managed":true,"enabled":true
        }}}).to_string()).unwrap();
        let command = |arg: &str| ExecutionRequest {
            installed_plugin_id: 42,
            connector_slug: "mail".into(),
            account_id: None,
            args: vec!["read".into(), arg.into()],
            working_directory: None,
        };
        for retry in ["inbox", "other"] {
            session.project(retry, "response.created", &mut json!({}));
            let failed = session
                .observe(home.path(), &command("inbox"), async {
                    request_check();
                    Err(crate::plugin_account_auth::AuthError(
                        "plugin_auth_device_not_granted",
                    ))
                })
                .await;
            assert!(failed.is_err());
            session
                .observe(home.path(), &command(retry), async { Ok("done".into()) })
                .await
                .unwrap();
            let mut data = json!({});
            session.project(retry, "response.completed", &mut data);
            assert_eq!(data.get("connectorAuth").is_some(), retry != "inbox");
        }
    }
}
