// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Persist a provider rotation under the app and grant locks, in that order.

use super::{ConnectorApp, KindRow, RefreshDisposition, RefreshError, db::KIND_COLUMNS};
use crate::apps_installed::service::row_to_app;
use crate::oauth::grant::{decode_committed_row, kind_by_id_statement};
use brz_mysql::{Mysql, MysqlError, MysqlRow, MysqlTransaction};
use serde_json::Value;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::sql_support::quote_sql_literal;

fn same_grant(current: &Value, expected: &str, expected_access: &str) -> bool {
    let refresh = current["refreshTokenEncrypted"]
        .as_str()
        .unwrap_or_default();
    refresh == expected
        || (refresh.is_empty()
            && current["status"] == "expired"
            && current["accessTokenEncrypted"].as_str().unwrap_or_default() == expected_access)
}

/// Replace only the spec. A concurrent discovery can have populated the cache
/// while the token request was in flight, so take it from the locked grant.
fn merged(mut stored: Value, document: &Value) -> Value {
    let current = &stored["spec"];
    let mut spec = document["spec"].clone();
    if let Some(marker) = current["oauthDisconnectId"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        // Python appends the registration after the disconnect marker.
        let registration = spec
            .as_object_mut()
            .and_then(|map| map.remove("oauthRegistrationId"));
        spec["oauthDisconnectId"] = Value::String(marker.to_owned());
        if let Some(id) = registration {
            spec["oauthRegistrationId"] = id;
        }
    }
    for key in ["toolSummaries", "toolsDiscoveredAt"] {
        if let Some(value) = current.get(key) {
            spec[key] = value.clone();
        }
    }
    stored["spec"] = spec;
    stored
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn save<M: Mysql>(
    mysql: &M,
    app: &ConnectorApp,
    user_id: i64,
    row: &KindRow,
    document: &Value,
    expected: &str,
    expected_access: &str,
    registration: Option<(i64, i64)>,
) -> Result<RefreshDisposition, RefreshError> {
    let slug = quote_sql_literal(&app.slug);
    let (persisted, enabled) = transaction_outcome::run(
        mysql,
        async |tx| {
            let mut enabled = true;
            if let Some((app_id, registration_id)) = registration {
                let lock = format!(
                    "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {app_id} AND (kinds.kind = 'ConnectorApp' OR kinds.kind = 'PersonalConnectorApp') \
                     AND kinds.namespace = 'system' AND kinds.name = {slug} AND kinds.user_id = 0 LIMIT 1 LOCK IN SHARE MODE"
                );
                let locked: Option<KindRow> = tx.fetch_optional(lock, ()).await.map_err(RefreshError::Database)?;
                let uncertain = || RefreshError::ProviderUncertain("OAuth client changed during refresh".into());
                let locked = locked.filter(|r| r.kinds_is_active).ok_or_else(uncertain)?;
                let current = row_to_app(&locked);
                if app_id != app.id || current.oauth_epoch != app.oauth_epoch || current.auth_type != "oauth2"
                    || document["spec"]["oauthRegistrationId"].as_i64() != Some(registration_id) {
                    return Err(uncertain());
                }
                enabled = current.enabled;
            }
            let lock = format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = 'ConnectorConnection' \
                 AND kinds.namespace = 'system' AND kinds.name = {slug} AND kinds.user_id = {user_id} LIMIT 1 FOR UPDATE"
            );
            let locked: Option<KindRow> = tx.fetch_optional(lock, ()).await.map_err(RefreshError::Database)?;
            let Some(locked) = locked.filter(|r| r.kinds_is_active && r.kinds_id == row.kinds_id) else {
                return Ok(Completion::Commit((false, enabled)));
            };
            let stored = locked.kinds_json.0.to_value();
            let spec = &stored["spec"];
            if !same_grant(spec, expected, expected_access)
                || registration.is_some_and(|(_, id)| spec["oauthRegistrationId"].as_i64() != Some(id)) {
                return Ok(Completion::Commit((false, enabled)));
            }
            let payload = crate::json_compat::python_json_value(&merged(stored, document));
            let update = format!("UPDATE kinds SET json={}, updated_at=now() WHERE kinds.id = {}",
                quote_sql_literal(&payload), locked.kinds_id);
            tx.execute(update, ()).await.map_err(RefreshError::Database)?;
            Ok(Completion::Commit((true, enabled)))
        },
        || RefreshError::Database(MysqlError::InvalidQuery {reason: "connector refresh transaction failed".into()}),
    ).await?;
    if persisted {
        let saved: MysqlRow = mysql
            .fetch_one(kind_by_id_statement(row.kinds_id), ())
            .await
            .map_err(RefreshError::Database)?;
        decode_committed_row(&saved).map_err(RefreshError::Database)?;
    }
    // The provider may already have consumed the old token. Keep its rotation
    // while paused, but do not expose it to callers of a disabled app.
    if !enabled {
        return Err(RefreshError::Unavailable);
    }
    Ok(if persisted {
        RefreshDisposition::Persisted
    } else {
        RefreshDisposition::Superseded
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejection_recovery_requires_the_original_access_token_and_expired_status() {
        let mut current = json!({"status":"expired","accessTokenEncrypted":"a"});
        assert!(same_grant(&current, "r", "a"));
        assert!(!same_grant(&current, "r", "changed"));
        current["status"] = json!("disconnected");
        assert!(!same_grant(&current, "r", "a"));
        current["refreshTokenEncrypted"] = json!("other");
        assert!(!same_grant(&current, "r", "a"));
    }

    #[test]
    fn keeps_latest_discovery_and_metadata_but_drops_lease() {
        let stored = json!({"metadata":{"name":"demo"},"spec":{"oauthRefreshOwner":"old",
            "oauthDisconnectId":"marker","toolSummaries":[],"toolsDiscoveredAt":null}});
        let document = json!({"spec":{"status":"connected","oauthRegistrationId":3}});
        let updated = merged(stored, &document);
        assert_eq!(
            updated,
            json!({"metadata":{"name":"demo"},"spec":{"status":"connected",
            "oauthDisconnectId":"marker","oauthRegistrationId":3,"toolSummaries":[],"toolsDiscoveredAt":null}})
        );
        assert_eq!(merged(json!({"spec":{}}), &document), document);
    }
}
