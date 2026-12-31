//! Resolve opaque chat references on the Executor. No business arguments,
//! account names or connection IDs are carried by the conversation stream.
use super::{endpoint, Check, ExecutionGeneration};
use crate::plugin_account_auth::AuthError;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hashlink::LinkedHashMap;
use ring::hmac;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const MAX_REFERENCES: usize = 256;
const STALE: AuthError = AuthError("plugin_auth_account_mismatch");

pub(in crate::plugin_account_auth) type Rejections =
    Arc<Mutex<LinkedHashMap<String, Arc<Rejection>>>>;

pub(in crate::plugin_account_auth) struct Rejection {
    revision: u64,
    id: u64,
    slug: String,
    account: Option<String>,
    version: Option<ExecutionGeneration>,
}

pub(in crate::plugin_account_auth::broker) fn issue(
    revision: u64,
    id: u64,
    slug: &str,
    account: Option<String>,
    check: Check,
) -> Option<String> {
    let active = endpoint().lock().ok()?;
    let broker = active
        .as_ref()
        .filter(|b| b.pending_logins.revision() == revision)?;
    let mut context = hmac::Context::with_key(&broker.chat_key);
    context.update(b"chat-rejection\0");
    context.update(&revision.to_be_bytes());
    context.update(&id.to_be_bytes());
    context.update(slug.as_bytes());
    context.update(&[0]);
    let version = match check {
        Check::Status => {
            context.update(&[0]);
            None
        }
        Check::Rejected(version) => {
            context.update(&[1]);
            context.update(&version.credential_generation.to_be_bytes());
            context.update(version.connection_id.as_bytes());
            Some(version)
        }
    };
    if let Some(value) = &account {
        context.update(value.as_bytes());
    }
    let key = URL_SAFE_NO_PAD.encode(context.sign().as_ref());
    let mut entries = broker.rejections.lock().ok()?;
    entries.insert(
        key.clone(),
        Arc::new(Rejection {
            revision,
            id,
            slug: slug.into(),
            account,
            version,
        }),
    );
    if entries.len() > MAX_REFERENCES {
        entries.pop_front();
    }
    Some(key)
}

pub(in crate::plugin_account_auth) fn resolve(
    id: u64,
    slug: &str,
    target: &Value,
) -> Result<Arc<Rejection>, AuthError> {
    let key = target["sdkRejection"].as_str().ok_or(STALE)?;
    if key.len() != 43 || target["purpose"] != "managed_recovery" || target["chatRecovery"] != true
    {
        return Err(STALE);
    }
    let active = endpoint().lock().map_err(|_| STALE)?;
    let broker = active.as_ref().ok_or(STALE)?;
    let entries = broker.rejections.lock().map_err(|_| STALE)?;
    entries
        .get(key)
        .filter(|entry| {
            entry.id == id
                && entry.slug == slug
                && entry.revision == broker.pending_logins.revision()
        })
        .cloned()
        .ok_or(STALE)
}

impl Rejection {
    pub(in crate::plugin_account_auth) fn query(&self) -> Value {
        let mut payload =
            json!({"action":"status","installed_plugin_id":self.id,"connector_slug":self.slug});
        if let Some(account) = &self.account {
            payload["account_id"] = json!(account);
        }
        if let Some(version) = &self.version {
            payload["connection_id"] = json!(version.connection_id);
        }
        payload
    }

    pub(in crate::plugin_account_auth) fn apply(
        &self,
        response: &mut Value,
    ) -> Result<(), AuthError> {
        if response["managedState"] == "disabled" || response["probeOutcome"] == "retryable_failure"
        {
            return Ok(());
        }
        if let Some(account) = &self.account {
            if response["account_id"].is_string() && response["account_id"] != *account {
                return Err(STALE);
            }
        }
        let Some(version) = &self.version else {
            // An ungranted device gets no server account metadata. Only reuse
            // the public selector the command already specified.
            if response["probeOutcome"] == "reauth_required" || response["status"].is_null() {
                response["account_id"] = json!(self.account);
            }
            return Ok(());
        };
        if response["connection_id"] != version.connection_id
            || response["credential_generation"] != version.credential_generation
        {
            // A newer, healthy credential needs no interaction. An unverified
            // login response must never be promoted to a card for this command.
            return if response["status"] == "ok" {
                Ok(())
            } else {
                Err(STALE)
            };
        }
        if response["status"] == "ok"
            && response["managedState"] == "ready"
            && response["probeOutcome"] == "confirmed"
            && response["actionScope"] == "managed"
        {
            response["status"] = json!("need_login");
            response["managedState"] = json!("needs_auth");
            response["probeOutcome"] = json!("reauth_required");
            response["reasonCode"] = json!(super::AUTH_REQUIRED);
        }
        Ok(())
    }
}
