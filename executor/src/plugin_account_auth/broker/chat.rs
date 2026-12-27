//! Route a managed command's authorization hint to its own live chat turn.
//! Plugin stdout, error strings and the currently focused pane are not routing identities.
use super::{endpoint, Endpoint};
use crate::{
    local::capabilities::ManagedCapabilityManifest,
    plugin_account_auth::gateway::ExecutionGeneration,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ring::hmac;
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
};

pub(in crate::plugin_account_auth) const AUTH_REQUIRED: &str = "connector_auth_required";

enum Check {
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

// The renderer carries only an opaque reference. A new login, account switch
// or credential rotation makes an earlier provider rejection inapplicable.
pub(super) fn rejection_ref(
    id: u64,
    slug: &str,
    connection: &str,
    generation: i64,
) -> Option<String> {
    let active = endpoint().lock().ok()?;
    let endpoint = active.as_ref()?;
    let mut context = hmac::Context::with_key(&endpoint.chat_key);
    context.update(b"sdk-login\0");
    context.update(&endpoint.pending_logins.revision().to_be_bytes());
    context.update(&id.to_be_bytes());
    context.update(&generation.to_be_bytes());
    context.update(slug.as_bytes());
    context.update(&[0]);
    context.update(connection.as_bytes());
    Some(URL_SAFE_NO_PAD.encode(context.sign().as_ref()))
}

pub(in crate::plugin_account_auth) fn apply_sdk_rejection(
    id: u64,
    slug: &str,
    target: &Value,
    response: &mut Value,
) {
    let Some(reference) = target["sdkRejection"].as_str() else {
        return;
    };
    if target["chatRecovery"] != true
        || target["purpose"] != "managed_recovery"
        || response["status"] != "ok"
        || response["managedState"] != "ready"
        || response["probeOutcome"] != "confirmed"
        || response["actionScope"] != "managed"
    {
        return;
    }
    let (Some(connection), Some(generation)) = (
        response["connection_id"].as_str(),
        response["credential_generation"].as_i64(),
    ) else {
        return;
    };
    if rejection_ref(id, slug, connection, generation).as_deref() == Some(reference) {
        response["status"] = json!("need_login");
        response["managedState"] = json!("needs_auth");
        response["probeOutcome"] = json!("reauth_required");
        response["reasonCode"] = json!(AUTH_REQUIRED);
    }
}

type Sessions = Mutex<HashMap<String, Arc<Session>>>;
pub(super) type Registry = Arc<Sessions>;

#[derive(Default)]
struct Turn {
    id: String,
    pending: Option<Value>,
}

pub(super) struct Session {
    revision: u64,
    turn: Mutex<Turn>,
    resolve: tokio::sync::Mutex<()>,
}

pub(crate) struct Lease {
    registry: Registry,
    token: String,
    session: Arc<Session>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut sessions = self.registry.lock().expect("chat broker registry");
        if sessions
            .get(&self.token)
            .is_some_and(|s| Arc::ptr_eq(s, &self.session))
        {
            sessions.remove(&self.token);
        }
    }
}

// Resumed Codex threads retain their shell environment. Keep the same handle
// for that task within a broker lifetime, but accept it only during a live lease.
fn token(endpoint: &Endpoint, task: &str, revision: u64) -> String {
    use std::fmt::Write;
    let mut context = hmac::Context::with_key(&endpoint.chat_key);
    context.update(b"chat-task\0");
    context.update(&revision.to_be_bytes());
    context.update(task.as_bytes());
    let mut result = String::with_capacity(64);
    for byte in context.sign().as_ref() {
        write!(result, "{byte:02x}").expect("string write");
    }
    result
}

pub(crate) fn bind(task: &str) -> Option<Lease> {
    let active = endpoint().lock().ok()?;
    let endpoint = active.as_ref().filter(|_| !task.is_empty())?;
    let revision = endpoint.pending_logins.revision();
    let lease = Lease {
        registry: endpoint.chats.clone(),
        token: token(endpoint, task, revision),
        session: Arc::new(Session {
            revision,
            turn: Mutex::default(),
            resolve: tokio::sync::Mutex::default(),
        }),
    };
    lease
        .registry
        .lock()
        .ok()?
        .insert(lease.token.clone(), lease.session.clone());
    Some(lease)
}

pub(super) fn task_token(endpoint: &Endpoint, task: &str) -> Option<String> {
    if task.is_empty() {
        return None;
    }
    let key = token(endpoint, task, endpoint.pending_logins.revision());
    endpoint
        .chats
        .lock()
        .ok()?
        .contains_key(&key)
        .then_some(key)
}

pub(super) fn lookup(endpoint: &Endpoint, provided: &str) -> Option<Arc<Session>> {
    if provided.len() != 64 {
        return None;
    }
    let session = endpoint.chats.lock().ok()?.get(provided)?.clone();
    (session.revision == endpoint.pending_logins.revision()).then_some(session)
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
    registry: std::sync::Weak<Sessions>,
}

pub(crate) fn delivery(task: &str) -> Option<Delivery> {
    let active = endpoint().lock().ok()?;
    let endpoint = active.as_ref()?;
    let key = token(endpoint, task, endpoint.pending_logins.revision());
    let session = endpoint.chats.lock().ok()?.get(&key)?.clone();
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
                    pending: None,
                };
            }
        } else if turn.id == id && !id.is_empty() {
            let completed = std::mem::take(&mut *turn);
            if matches!(event, "response.completed" | "response.failed")
                && data["silent_exit"] != true
            {
                if let Some(hint) = completed.pending {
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
        id: u64,
        slug: String,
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
        let Some(check) = check else { return result };
        if turn.is_empty() || result.is_ok() {
            return result;
        }
        // Coalesce concurrent refusals before touching the manifest. The caller
        // retains the broker permit until this bounded lookup is complete.
        let _guard = self.resolve.lock().await;
        {
            let current = self.turn.lock().expect("chat authorization turn");
            if current.id != turn || current.pending.is_some() {
                return result;
            }
        }
        let home = home.to_owned();
        let hint = tokio::task::spawn_blocking(move || installed_hint(&home, id, &slug, check))
            .await
            .ok()
            .flatten();
        let mut current = self.turn.lock().expect("chat authorization turn");
        if current.id == turn && current.pending.is_none() {
            current.pending = hint;
        }
        result
    }
}

fn installed_hint(home: &std::path::Path, id: u64, slug: &str, check: Check) -> Option<Value> {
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
    let mut hint = json!({
        "code": AUTH_REQUIRED,
        "pluginKey": entry["name"].as_str()?,
        "connectorSlug": slug,
        "marketplaceId": entry["marketplace"].as_str()?,
    });
    if let Check::Rejected(version) = check {
        hint["sdkRejection"] = json!(rejection_ref(
            id,
            slug,
            &version.connection_id,
            version.credential_generation
        )?);
    }
    Some(hint)
}
