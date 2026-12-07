//! Shared, side-effect-free projection of the centrally owned credential state.

use serde_json::{Value, json};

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
    let recovery = &spec["authRecovery"];
    let current_recovery = recovery["credential_generation"].as_i64() == Some(generation(spec));
    let recovering =
        current_recovery && matches!(recovery["state"].as_str(), Some("pending" | "claimed"));
    let state = if spec["oauthRefresh"]["state"] == "in_flight" && !refresh_abandoned(spec, now) {
        "refreshing"
    } else if recovering
        && recovery["expires_at"]
            .as_f64()
            .is_some_and(|expires| expires > now)
    {
        "recovering"
    } else if current_recovery && recovery["state"] == "needs_auth" {
        "needs_auth"
    } else if current_recovery && recovery["state"] == "unavailable" {
        "unavailable"
    } else if recovering {
        "waiting_source"
    } else if refresh_abandoned(spec, now) {
        "needs_auth"
    } else if spec["credentialType"] == "oauth2"
        && spec["credentialExpiresAt"]
            .as_f64()
            .is_some_and(|expiry| expiry <= now + 30.0)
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
    let reason = if current_recovery && matches!(state, "needs_auth" | "unavailable") {
        if recovering {
            "plugin_auth_recovery_expired"
        } else {
            recovery["reason"]
                .as_str()
                .unwrap_or("plugin_auth_reconnect_required")
        }
    } else {
        match state {
            "needs_auth" => "plugin_auth_reconnect_required",
            "refreshing" => "plugin_auth_refresh_in_progress",
            "refresh_required" => "plugin_auth_refresh_required",
            "recovering" => "plugin_auth_recovery_pending",
            "waiting_source" => "plugin_auth_source_unavailable",
            _ => "",
        }
    };
    json!({
        "status":status,"managedState":state,
        "probeOutcome":match state { "needs_auth" => "reauth_required", "unavailable" => "retryable_failure", _ => "confirmed" },
        "reasonCode":reason,"actionScope":"managed", "connection_id":connection_id,
        "account_id":spec["accountId"],"credential_generation":generation(spec),
        "credential_expires_at":spec["credentialExpiresAt"]
    })
}

pub(super) fn disabled(reason: &str) -> Value {
    json!({"status":"need_login","managedState":"disabled","probeOutcome":"confirmed", "reasonCode":reason,"actionScope":"managed"})
}

#[cfg(test)]
mod tests {
    use super::*;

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
