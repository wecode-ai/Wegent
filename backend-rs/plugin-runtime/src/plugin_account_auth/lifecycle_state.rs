//! Shared, side-effect-free projection of the centrally owned credential state.

use serde_json::{Value, json};

use super::{connections, credential_cipher::CredentialCipher, native_credential};

pub(super) fn supports_authorize(definition: &Value) -> bool {
    definition["credentialType"] == "oauth2"
        && definition["oauth2"]
            .as_array()
            .is_some_and(|operations| operations.iter().any(|operation| operation == "authorize"))
}

/// This is called only after validating the server-issued, single-use intent.
/// Authorize invokes the provider callback; export and local login do not.
pub(super) fn fresh_authorization(intent: &Value, definition: &Value) -> bool {
    (intent["operation"] == "authorize"
        && intent["automatic"] != true
        && supports_authorize(definition))
        || (intent["authorization_attempt_id"].is_string()
            && (intent["loginGeneration"].is_string() || intent["local_login"] == true))
}

pub(super) fn require_refresh_replacement(
    spec: &Value,
    fresh_authorization: bool,
    non_oauth_recovery: bool,
    now: f64,
) -> Result<(), connections::AuthFailure> {
    if spec["oauthRefresh"]["state"] == "in_flight"
        && spec["oauthRefresh"]["expiresAt"]
            .as_f64()
            .is_some_and(|expiry| expiry > now)
    {
        return Err(connections::AuthFailure::Refusal(
            "plugin_auth_refresh_in_progress",
        ));
    }
    if refresh_abandoned(spec, now) && !fresh_authorization && !non_oauth_recovery {
        return Err(connections::AuthFailure::Refusal(
            "plugin_auth_reconnect_required",
        ));
    }
    Ok(())
}

/// An unchanged observation can reuse only the current, connected definition.
/// A proven new authorization must still pass through credential activation.
pub(super) fn source_unchanged(
    spec: &Value,
    definition: &Value,
    previous: &Value,
    observed: &Value,
    fresh_authorization: bool,
) -> bool {
    !fresh_authorization
        && spec["status"] == "connected"
        && spec["authDefinition"] == *definition
        && previous == observed
}

pub(super) fn generation(spec: &Value) -> i64 {
    spec["credentialGeneration"].as_i64().unwrap_or(0)
}

pub(super) fn replaced(spec: &mut Value, previous: &Value, raw: &str, source: Option<Value>) {
    spec["credentialGeneration"] = json!(generation(previous).saturating_add(1));
    if let Some(source) = source.or_else(|| previous.get("preferredAuthSource").cloned()) {
        spec["preferredAuthSource"] = source;
    }
    let expiry = serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|value| value.get("expires_at").cloned())
        .filter(Value::is_number);
    spec["credentialExpiresAt"] = expiry.unwrap_or(Value::Null);
    if let Some(mut recovery) = previous.get("authRecovery").cloned() {
        recovery["state"] = json!("completed");
        spec["authRecovery"] = recovery;
    }
}

pub(super) fn refresh_abandoned(spec: &Value, now: f64) -> bool {
    let refresh = &spec["oauthRefresh"];
    refresh["state"] == "uncertain"
        || refresh["state"] == "in_flight"
            && refresh["expiresAt"].as_f64().is_none_or(|end| end <= now)
}

pub(super) fn projected(spec: &Value, connection_id: &str, now: f64) -> Value {
    projected_with_expiry(spec, connection_id, now, &spec["credentialExpiresAt"])
}

/// Legacy connections have no expiry projection. Read their existing envelope
/// without a new query or a status-time write to the credential generation.
pub(super) fn projected_current(
    user: i64,
    spec: &Value,
    connection_id: &str,
    now: f64,
) -> Result<Value, connections::AuthFailure> {
    if spec["status"] == "disconnected" {
        return Ok(disabled("plugin_auth_disconnected"));
    }
    let current = projected(spec, connection_id, now);
    if current["managedState"] != "ready"
        || spec["credentialType"] != "oauth2"
        || spec["credentialExpiresAt"].is_number()
    {
        return Ok(current);
    }
    let raw = CredentialCipher::from_environment()?.decrypt(
        &spec["credential"],
        &connections::credential_context(user, spec),
    )?;
    let payload = native_credential::oauth_payload(&raw)?;
    Ok(projected_with_expiry(
        spec,
        connection_id,
        now,
        &payload["expires_at"],
    ))
}

fn current_recovery(spec: &Value) -> &Value {
    let recovery = &spec["authRecovery"];
    if recovery["credential_generation"].as_i64() == Some(generation(spec)) {
        recovery
    } else {
        &Value::Null
    }
}

fn pending_recovery_state(recovery: &Value, now: f64) -> Option<&'static str> {
    if !matches!(recovery["state"].as_str(), Some("pending" | "claimed")) {
        return None;
    }
    Some(
        if recovery["expires_at"].as_f64().is_some_and(|end| end > now) {
            "recovering"
        } else {
            "waiting_source"
        },
    )
}

fn default_reason(state: &str) -> &'static str {
    match state {
        "needs_auth" => "plugin_auth_reconnect_required",
        "refreshing" => "plugin_auth_refresh_in_progress",
        "refresh_required" => "plugin_auth_refresh_required",
        "recovering" => "plugin_auth_recovery_pending",
        "waiting_source" => "plugin_auth_source_unavailable",
        _ => "",
    }
}

fn projected_with_expiry(spec: &Value, connection_id: &str, now: f64, expiry: &Value) -> Value {
    let recovery = current_recovery(spec);
    let state = if spec["oauthRefresh"]["state"] == "in_flight" && !refresh_abandoned(spec, now) {
        "refreshing"
    } else if let Some(state) = pending_recovery_state(recovery, now) {
        state
    } else if recovery["state"] == "needs_auth" {
        "needs_auth"
    } else if recovery["state"] == "unavailable" {
        "unavailable"
    } else if refresh_abandoned(spec, now) {
        "needs_auth"
    } else if spec["credentialType"] == "oauth2"
        && expiry.as_f64().is_some_and(|expiry| expiry <= now + 30.0)
    {
        "refresh_required"
    } else {
        "ready"
    };
    let status = match state {
        "needs_auth" => "need_login",
        "unavailable" => "error",
        "ready" => "ok",
        other => other,
    };
    let reason = if !recovery.is_null() && matches!(state, "needs_auth" | "unavailable") {
        recovery["reason"]
            .as_str()
            .unwrap_or("plugin_auth_reconnect_required")
    } else {
        default_reason(state)
    };
    json!({
        "status":status,"managedState":state,
        "probeOutcome":match state { "needs_auth" => "reauth_required", "unavailable" => "retryable_failure", _ => "confirmed" },
        "reasonCode":reason,"actionScope":"managed", "connection_id":connection_id,
        "account_id":spec["accountId"],"credential_generation":generation(spec),
        "credential_expires_at":expiry
    })
}

pub(super) const AUTH_REQUIRED: &str = "connector_auth_required";

// An execution rejection asks the host to check the current policy. Only status
// can authorize an interactive prompt (a logout can race the failed command).
pub(super) fn check_after_refusal(reason: &str) -> bool {
    matches!(
        reason,
        "plugin_auth_device_not_granted" | "plugin_auth_reconnect_required"
    )
}

pub(super) fn interactive_operation(operation: &str) -> bool {
    matches!(
        operation,
        super::EXECUTE | super::OAUTH_BEGIN | super::OAUTH_FINISH
    )
}

pub(super) fn mark_chat_check(operation: &str, reply: &mut Value) {
    // A committed refresh can succeed as a transaction while the provider
    // rejected the refresh. Keep that distinction for existing callers.
    if interactive_operation(operation)
        && (reply["error"].as_str().is_some_and(check_after_refusal)
            || operation == super::OAUTH_FINISH && reply["state"] == "uncertain")
    {
        reply["code"] = json!(AUTH_REQUIRED);
    }
}

pub(super) fn selection_required() -> Value {
    json!({"status":"error","managedState":"unavailable","probeOutcome":"confirmed",
        "reasonCode":"plugin_auth_account_selection_required","actionScope":"managed"})
}

pub(super) fn no_device_grant<T>(rows: &[T], spec: impl Fn(&T) -> &Value, now: f64) -> Value {
    if rows.is_empty() {
        return json!({"status":Value::Null});
    }
    if rows.iter().any(|row| spec(row)["status"] == "disconnected") {
        return disabled("plugin_auth_disconnected");
    }
    let [row] = rows else {
        return selection_required();
    };
    // Do not disclose an ungranted account or connection to the caller.
    if let Some(state) = pending_recovery_state(current_recovery(spec(row)), now) {
        return json!({"status":state,"managedState":state,"probeOutcome":"confirmed",
            "reasonCode":default_reason(state),"actionScope":"managed"});
    }
    json!({"status":"need_login","managedState":"needs_auth","probeOutcome":"reauth_required",
        "reasonCode":"plugin_auth_device_not_granted","actionScope":"managed"})
}

pub(super) fn disabled(reason: &str) -> Value {
    json!({"status":"need_login","managedState":"disabled","probeOutcome":"confirmed", "reasonCode":reason,"actionScope":"managed"})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_device_grant_allows_interaction_but_does_not_expose_account_identity() {
        let status = |rows: &[Value]| no_device_grant(rows, |spec| spec, 99.0);
        let required = status(&[json!({"status":"connected"})]);
        assert_eq!(required["status"], "need_login");
        assert_eq!(required["managedState"], "needs_auth");
        assert_eq!(required["probeOutcome"], "reauth_required");
        assert!(required.get("account_id").is_none());
        assert!(required.get("connection_id").is_none());
        assert_eq!(
            status(&[json!({"status":"disconnected"})]),
            disabled("plugin_auth_disconnected")
        );
        assert_eq!(status(&[json!({}), json!({})]), selection_required());
        let mut claimed = json!({"credentialGeneration":2,"authRecovery":{"credential_generation":2,"state":"claimed","expires_at":100}});
        assert_eq!(
            status(std::slice::from_ref(&claimed))["managedState"],
            "recovering"
        );
        claimed["authRecovery"]["expires_at"] = json!(99);
        let waiting = status(std::slice::from_ref(&claimed));
        assert_eq!(waiting["managedState"], "waiting_source");
        assert_eq!(waiting["probeOutcome"], "confirmed");
        assert_eq!(waiting["reasonCode"], "plugin_auth_source_unavailable");
        claimed["credentialGeneration"] = json!(3);
        assert_eq!(status(&[claimed]), required);
        assert!(!check_after_refusal("plugin_auth_permission_denied"));
        assert!(!check_after_refusal("plugin_auth_sync_disabled"));
    }

    #[test]
    fn only_a_live_refresh_lease_can_be_presented_as_refreshing() {
        let mut spec =
            json!({"accountId":"account", "oauthRefresh":{"state":"in_flight","expiresAt":190}});
        assert_eq!(
            projected(&spec, "connection", 100.0)["managedState"],
            "refreshing"
        );
        let expired = projected(&spec, "connection", 190.0);
        assert_eq!(expired["status"], "need_login");
        assert_eq!(expired["probeOutcome"], "reauth_required");
        spec["oauthRefresh"]["state"] = json!("uncertain");
        assert_eq!(
            projected(&spec, "connection", 100.0)["managedState"],
            "needs_auth"
        );
    }

    #[test]
    fn credential_replacement_advances_only_the_credential_generation() {
        let old = json!({"credentialGeneration":2,"revision":9,"preferredAuthSource":{"kind":"native","id":"key"},"authRecovery":{"state":"claimed","request_id":"request"}});
        let mut next = json!({"revision":10});
        replaced(&mut next, &old, r#"{"expires_at":200}"#, None);
        assert_eq!(next["credentialGeneration"], 3);
        assert_eq!(next["revision"], 10);
        assert_eq!(next["authRecovery"]["state"], "completed");
        assert_eq!(next["preferredAuthSource"], old["preferredAuthSource"]);
    }

    #[test]
    fn expired_and_terminal_recovery_cannot_report_ready_or_recover_forever() {
        let mut spec = json!({"credentialGeneration":2,"authRecovery":{"credential_generation":2,"state":"pending","expires_at":100}});
        assert_eq!(
            projected(&spec, "connection", 99.0)["managedState"],
            "recovering"
        );
        let expired = projected(&spec, "connection", 100.0);
        assert_eq!(expired["managedState"], "waiting_source");
        assert_eq!(expired["reasonCode"], "plugin_auth_source_unavailable");
        spec["authRecovery"]["state"] = json!("needs_auth");
        spec["authRecovery"]["reason"] = json!("plugin_auth_reconnect_required");
        assert_eq!(
            projected(&spec, "connection", 100.0)["probeOutcome"],
            "reauth_required"
        );
        spec["authRecovery"]["state"] = json!("unavailable");
        spec["authRecovery"]["reason"] = json!("plugin_auth_source_unavailable");
        assert_eq!(
            projected(&spec, "connection", 100.0)["reasonCode"],
            "plugin_auth_source_unavailable"
        );
        spec["credentialGeneration"] = json!(3);
        spec["authRecovery"]["state"] = json!("completed");
        assert_eq!(
            projected(&spec, "connection", 100.0)["managedState"],
            "ready"
        );
    }
}
