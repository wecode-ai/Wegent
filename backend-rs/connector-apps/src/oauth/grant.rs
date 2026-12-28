// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Connector OAuth catalog and grant transactions over the shared Kind schema.

use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};
use chrono::{TimeDelta, Utc};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::sql_support::quote_sql_literal;
use wegent_python_compat::py_json::utc_isoformat;

use super::registration::Profile;
use super::{
    FastApiError, app_not_found, detail, internal, provider::TokenGrant, session::Session,
};
use crate::apps_installed::{
    connection::{ConnectorConnection, is_usable},
    db::{
        GRANT_BINDING_COLUMNS, GRANT_STATUS_COLUMNS, KIND_COLUMNS, KindRow, SUMMARY_COLUMNS,
        USER_COLUMNS, UserRow, user_by_name_query,
    },
    handler::{require_active_user, unauthorized_error},
    service,
};
use crate::sensitive_data::encrypt_sensitive_data;

const DISCONNECT_ID: &str = "oauthDisconnectId";

pub(super) async fn application<M: Mysql>(mysql: &M, id: i64) -> Result<KindRow, FastApiError> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id} \
                 AND (kinds.kind = 'ConnectorApp' OR kinds.kind = 'PersonalConnectorApp') AND kinds.namespace = 'system' \
                 AND kinds.user_id = 0 AND kinds.is_active = 1 LIMIT 1"
            ),
            (),
        )
        .await
        .map_err(internal)?
        .ok_or_else(app_not_found)
}

pub(crate) fn connection_predicate(slug: &str, user_id: i64) -> String {
    format!(
        "kinds.kind = 'ConnectorConnection' AND kinds.namespace = 'system' AND kinds.name = {} AND kinds.user_id = {user_id}",
        quote_sql_literal(slug),
    )
}

pub(super) async fn previous_grant<M: Mysql>(
    mysql: &M,
    app_row: &KindRow,
    user_id: i64,
    external: bool,
) -> Result<(String, Option<i64>), FastApiError> {
    let slug = &app_row.kinds_name;
    let predicate = connection_predicate(slug, user_id);
    let columns = if external {
        GRANT_STATUS_COLUMNS
    } else {
        GRANT_BINDING_COLUMNS
    };
    let row: Option<KindRow> = mysql
        .fetch_optional(
            format!("SELECT {columns} FROM kinds WHERE {predicate} LIMIT 1"),
            (),
        )
        .await
        .map_err(internal)?;
    let Some(row) = row else {
        return Ok((String::new(), None));
    };
    let grant = ConnectorConnection::from_row(&row);
    if external
        && row.kinds_is_active
        && is_usable(Some(&grant))
        && (slug == "github"
            || match grant.oauth_registration_id {
                Some(id) => Profile::from_app(app_row)
                    .has_binding(mysql, id)
                    .await
                    .map_err(internal)?,
                None => false,
            })
    {
        return Err(FastApiError::json_body(
            StatusCode::CONFLICT,
            json!({"detail": {"error_code": "CONNECTOR_ALREADY_AUTHORIZED"}}),
        ));
    }
    Ok((
        disconnect_id(&row.kinds_json.0.to_value()).to_owned(),
        grant.oauth_registration_id,
    ))
}

pub(crate) fn disconnect_id(document: &Value) -> &str {
    document["spec"][DISCONNECT_ID].as_str().unwrap_or_default()
}

pub(crate) fn new_generation() -> Result<String, FastApiError> {
    Ok(super::session::session_id()?.replace('-', ""))
}

pub(super) async fn disconnect<M: Mysql>(
    mysql: &M,
    slug: &str,
    username: &str,
) -> Result<(), FastApiError> {
    let updated = transaction_outcome::run(
        mysql,
        async |tx| {
            let (statement, args) = user_by_name_query(username);
            let user = require_active_user(tx.fetch_optional(statement, args).await, username)
                .map_err(unauthorized_error)?;
            let predicate = connection_predicate(slug, user.users_id);
            let active: Option<KindRow> = tx
                .fetch_optional(
                    format!("SELECT {KIND_COLUMNS} FROM kinds WHERE {predicate} AND kinds.is_active = 1 LIMIT 1"),
                    (),
                )
                .await
                .map_err(internal)?;
            let Some(active) = active else {
                return Ok(Completion::Rollback(None));
            };
            if slug == "github" {
                let token = ConnectorConnection::from_row(&active)
                    .access_token()
                    .unwrap_or_default();
                super::provider::revoke_github_token(&token).await;
            }
            let Some(row) = locked_kind(tx, &predicate)
                .await
                .map_err(internal)?
                .filter(|row| row.kinds_is_active)
            else {
                return Ok(Completion::Commit(None));
            };
            let mut document = row.kinds_json.0.to_value();
            // A credential replacement can commit between the initial read
            // and this lock. Do not disconnect a newer assistant binding.
            if crate::personal_credentials::assistant_slug(&row.kinds_name)
                && (row.kinds_name != slug
                    || row.kinds_id != active.kinds_id
                    || disconnect_id(&document) != disconnect_id(&active.kinds_json.0.to_value()))
            {
                return Err(detail(StatusCode::CONFLICT, "Connector authorization changed"));
            }
            clear_grant(&mut document, new_generation()?);
            update_document(tx, &row, &document, false)
                .await
                .map_err(internal)?;
            Ok(Completion::Commit(Some(row.kinds_id)))
        },
        FastApiError::internal,
    )
    .await?;
    // Source refreshes the committed row before returning the 204 response.
    if let Some(id) = updated {
        transaction_outcome::run(
            mysql,
            async |tx| {
                let _: MysqlRow = tx
                    .fetch_one(kind_by_id_statement(id), ())
                    .await
                    .map_err(internal)?;
                Ok(Completion::Rollback(()))
            },
            FastApiError::internal,
        )
        .await?;
    }
    Ok(())
}

pub(crate) fn clear_grant(document: &mut Value, disconnect_id: String) {
    let spec = &mut document["spec"];
    spec["status"] = json!("disconnected");
    spec[DISCONNECT_ID] = json!(disconnect_id);
    spec["accessTokenEncrypted"] = Value::Null;
    spec["refreshTokenEncrypted"] = Value::Null;
    spec["toolSummaries"] = json!([]);
}

pub(super) enum WriteResult {
    Saved(i64),
    AlreadyAuthorized,
    Disconnected,
    AppUnavailable(FastApiError),
}

pub(super) async fn write<M: Mysql>(
    mysql: &M,
    session: &Session,
    grant: &TokenGrant,
    login: Option<&str>,
) -> Result<WriteResult, FastApiError> {
    let spec = connection_spec(session, grant, login)?;
    mysql
        .with_transaction(async |tx| write_locked(tx, session, spec).await)
        .await
        .map_err(internal)
}

fn superseded(expected: Option<&str>, current: &str) -> bool {
    expected.is_some_and(|marker| marker != current)
}

// Both the pre-exchange read and the locked write verify the same application
// and registration. Never keep a transaction open across the provider request.
async fn callback_binding(
    tx: &mut impl MysqlTransaction,
    session: &Session,
    lock: bool,
) -> MysqlResult<Result<(service::ConnectorApp, Profile), FastApiError>> {
    let predicate = format!(
        "kinds.id = {} AND (kinds.kind = 'ConnectorApp' OR kinds.kind = 'PersonalConnectorApp') AND kinds.namespace = 'system' AND kinds.name = {} AND kinds.user_id = 0 AND kinds.is_active = 1",
        session.app_id,
        quote_sql_literal(&session.slug),
    );
    let suffix = if lock { " FOR UPDATE" } else { "" };
    let sql = format!("SELECT {SUMMARY_COLUMNS} FROM kinds WHERE {predicate}{suffix}");
    let Some(row) = tx.fetch_optional::<_, _, KindRow>(sql, ()).await? else {
        return Ok(Err(app_not_found()));
    };
    let app = service::row_to_app(&row);
    if !session.matches_app(&app) {
        return Ok(Err(detail(
            StatusCode::CONFLICT,
            "Connector app changed during authorization",
        )));
    }
    let profile = Profile::from_app(&row);
    if session.is_dynamic() {
        let registration = match session.oauth_registration_id {
            Some(id) => profile.bound(tx, id).await?,
            None => None,
        };
        if !registration.is_some_and(|reg| profile.matches_callback(&reg.client, session)) {
            return Ok(Err(detail(
                StatusCode::CONFLICT,
                "Connector OAuth registration changed",
            )));
        }
    }
    Ok(Ok((app, profile)))
}

pub(super) async fn callback_application(
    mysql: &impl Mysql,
    session: &Session,
) -> Result<service::ConnectorApp, FastApiError> {
    mysql
        .with_transaction(async |tx| callback_binding(tx, session, false).await)
        .await
        .map_err(internal)?
        .map(|(app, _)| app)
}

async fn write_locked(
    tx: &mut impl MysqlTransaction,
    session: &Session,
    mut spec: Value,
) -> MysqlResult<WriteResult> {
    let (app, profile) = match callback_binding(tx, session, true).await? {
        Ok(binding) => binding,
        Err(error) => return Ok(WriteResult::AppUnavailable(error)),
    };
    let user: Option<UserRow> = tx
        .fetch_optional(
            format!(
                "SELECT {USER_COLUMNS} FROM users WHERE users.id = {}",
                session.user_id
            ),
            (),
        )
        .await?;
    let Some(user) = user.filter(|user| user.users_is_active) else {
        return Ok(WriteResult::AppUnavailable(app_not_found()));
    };
    if !service::is_visible(&app, &user) {
        return Ok(WriteResult::AppUnavailable(app_not_found()));
    }
    let row = locked_kind(tx, &connection_predicate(&session.slug, session.user_id)).await?;
    let mut document = grant_document(row.as_ref(), &session.slug);
    let current_disconnect_id = disconnect_id(&document);
    if superseded(
        session.oauth_disconnect_id.as_deref(),
        current_disconnect_id,
    ) {
        return Ok(WriteResult::Disconnected);
    }
    if session.external
        && let Some(active) = row.as_ref().filter(|row| row.kinds_is_active)
    {
        let grant = ConnectorConnection::from_row(active);
        if is_usable(Some(&grant))
            && (session.slug == "github"
                || match grant.oauth_registration_id {
                    Some(id) => profile.bound(tx, id).await?.is_some(),
                    None => false,
                })
        {
            return Ok(WriteResult::AlreadyAuthorized);
        }
    }
    if !current_disconnect_id.is_empty() {
        spec[DISCONNECT_ID] = json!(current_disconnect_id);
    }
    if let Some(id) = session.oauth_registration_id {
        spec["oauthRegistrationId"] = json!(id);
    }
    document["spec"] = spec;
    let id = store_grant(tx, row.as_ref(), &session.slug, session.user_id, &document).await?;
    Ok(WriteResult::Saved(id))
}

pub(crate) fn grant_document(row: Option<&KindRow>, slug: &str) -> Value {
    row.map(|row| row.kinds_json.0.to_value())
        .unwrap_or_else(|| {
            json!({
                "apiVersion": "agent.wecode.io/v1",
                "kind": "ConnectorConnection",
                "metadata": { "name": slug, "namespace": "system" },
            })
        })
}

pub(crate) async fn store_grant(
    tx: &mut impl MysqlTransaction,
    row: Option<&KindRow>,
    slug: &str,
    user_id: i64,
    document: &Value,
) -> MysqlResult<i64> {
    if let Some(row) = row {
        update_document(tx, row, document, true).await?;
        return Ok(row.kinds_id);
    }
    let payload = crate::json_compat::python_json_value(document);
    let inserted = tx.execute(format!(
        "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES ({user_id}, 'ConnectorConnection', {}, 'system', {}, 1, NOW(), NOW())",
        quote_sql_literal(slug), quote_sql_literal(&payload),
    ), ()).await?;
    i64::try_from(inserted.last_insert_id).map_err(|_| MysqlError::InvalidQuery {
        reason: "connector grant id exceeds the kinds primary key range".into(),
    })
}

pub(super) async fn reload_saved_grant(mysql: &impl Mysql, id: i64) -> Result<(), FastApiError> {
    // The saved grant must be visible immediately, including with a read replica.
    transaction_outcome::run(
        mysql,
        async |tx| {
            let row: MysqlRow = tx
                .fetch_one(kind_by_id_statement(id), ())
                .await
                .map_err(internal)?;
            decode_committed_row(&row).map_err(internal)?;
            Ok(Completion::Rollback(()))
        },
        FastApiError::internal,
    )
    .await
}

pub(super) async fn save_tool_summaries(
    mysql: &impl Mysql,
    slug: &str,
    user_id: i64,
    expected_access: &str,
    summaries: Vec<Value>,
) -> Result<(), FastApiError> {
    let predicate = connection_predicate(slug, user_id);
    let saved = mysql
        .with_transaction(async |tx| {
            let Some(row) = locked_kind(tx, &predicate)
                .await?
                .filter(|row| row.kinds_is_active)
            else {
                return Ok(None);
            };
            let mut document = row.kinds_json.0.to_value();
            let Some(spec) = document.get_mut("spec").filter(|spec| spec.is_object()) else {
                return Ok(None);
            };
            if spec["accessTokenEncrypted"].as_str().unwrap_or_default() != expected_access {
                return Ok(None);
            }
            spec["toolSummaries"] = Value::Array(summaries);
            spec["toolsDiscoveredAt"] = json!(utc_isoformat(Utc::now()));
            spec["lastError"] = Value::Null;
            update_document(tx, &row, &document, row.kinds_is_active).await?;
            Ok(Some(row.kinds_id))
        })
        .await
        .map_err(internal)?;
    if let Some(id) = saved {
        reload_saved_grant(mysql, id).await?;
    }
    Ok(())
}

pub(crate) fn decode_committed_row(row: &MysqlRow) -> MysqlResult<KindRow> {
    Ok(KindRow {
        kinds_id: row.get_at(0)?,
        kinds_user_id: row.get_at(1)?,
        kinds_kind: row.get_at(2)?,
        kinds_name: row.get_at(3)?,
        kinds_namespace: row.get_at(4)?,
        kinds_json: row.get_at(5)?,
        kinds_is_active: row.get_at(6)?,
        kinds_created_at: row.get_at(7)?,
        kinds_updated_at: row.get_at(8)?,
    })
}

pub(crate) fn kind_by_id_statement(id: i64) -> String {
    format!(
        "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, \
         kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at \
         FROM kinds WHERE kinds.id = {id}"
    )
}

fn connection_spec(
    session: &Session,
    grant: &TokenGrant,
    login: Option<&str>,
) -> Result<Value, FastApiError> {
    let scopes = grant
        .scope
        .as_deref()
        .unwrap_or_default()
        .split(|character: char| character == ',' || character.is_whitespace())
        .filter(|scope| !scope.is_empty())
        .collect::<std::collections::BTreeSet<_>>();
    let expires_at = grant
        .expires_in
        .filter(|seconds| *seconds != 0)
        .map(|seconds| {
            TimeDelta::try_seconds(seconds)
                .and_then(|duration| Utc::now().naive_utc().checked_add_signed(duration))
                .map(|time| time.format("%Y-%m-%dT%H:%M:%S%.6f").to_string())
                .ok_or_else(FastApiError::internal)
        })
        .transpose()?;
    let refresh = grant
        .refresh_token
        .as_deref()
        .filter(|token| !token.is_empty())
        .map(encrypt_sensitive_data)
        .transpose()
        .map_err(internal)?;
    Ok(json!({
        "connectorAppSlug": session.slug,
        "status": "connected",
        "externalAccountName": login,
        "grantedScopes": scopes,
        "expiresAt": expires_at,
        "accessTokenEncrypted": encrypt_sensitive_data(&grant.access_token).map_err(internal)?,
        "refreshTokenEncrypted": refresh,
        "tokenType": grant.token_type.as_deref().filter(|value| !value.is_empty()).unwrap_or("bearer"),
    }))
}

pub(crate) async fn locked_kind(
    tx: &mut impl MysqlTransaction,
    predicate: &str,
) -> MysqlResult<Option<KindRow>> {
    tx.fetch_optional(
        format!("SELECT {KIND_COLUMNS} FROM kinds WHERE {predicate} LIMIT 1 FOR UPDATE"),
        (),
    )
    .await
}

pub(crate) async fn update_document(
    tx: &mut impl MysqlTransaction,
    row: &KindRow,
    document: &Value,
    active: bool,
) -> MysqlResult<()> {
    let sql = update_statement(row.kinds_id, document, row.kinds_is_active, active);
    tx.execute(sql, ()).await?;
    Ok(())
}

fn update_statement(id: i64, document: &Value, was_active: bool, active: bool) -> String {
    // SQLAlchemy writes the activity column only on an actual transition.
    let activity = match (was_active, active) {
        (false, true) => ", is_active = 1",
        (true, false) => ", is_active = 0",
        _ => "",
    };
    let payload = crate::json_compat::python_json_value(document);
    format!(
        "UPDATE kinds SET json = {}{activity}, updated_at = NOW() WHERE kinds.id = {id}",
        quote_sql_literal(&payload)
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    async fn disconnect_fixture(mysql: &brz_mysql::MysqlService, id: i64, user_id: i64) {
        let row = application(mysql, id).await.unwrap();
        assert!(
            matches!(previous_grant(mysql, &row, user_id, true).await, Err(e) if e.status() == StatusCode::CONFLICT)
        );
        mysql.execute(
            "UPDATE kinds SET is_active = 0, json = JSON_SET(json, '$.spec.oauthDisconnectId', 'revoked') \
             WHERE kind = 'ConnectorConnection' AND namespace = 'system' AND name = 'github' AND user_id = ?",
            (user_id,),
        ).await.unwrap();
        assert_eq!(
            previous_grant(mysql, &row, user_id, false).await.unwrap(),
            ("revoked".into(), None)
        );
    }

    pub(crate) async fn check_pending_authorization(mysql: &brz_mysql::MysqlService, user_id: i64) {
        use crate::admin_connector_apps::{create, delete, patch};
        use crate::oauth::configured::for_callback;
        const BODY: &[u8] = br#"{"slug":"github","name":"GitHub","mcp_url":"https://old.example","auth_type":"oauth2","enabled":true}"#;
        let app = create(mysql, user_id, BODY).await.unwrap();
        let mut pending: Session = serde_json::from_value(json!({
            "app_id":app.id, "slug":"github", "user_id":user_id, "poll_token":"poll",
            "nonce":"test", "expires_at":1, "oauth":"github",
            "resource":"https://old.example", "oauth_disconnect_id":""
        }))
        .unwrap();
        assert!(
            matches!(for_callback(mysql, &pending).await, Err(e) if e.status() == StatusCode::CONFLICT)
        );
        pending.app_epoch = Some(String::new());
        let persist = || async {
            mysql
                .with_transaction(async |tx| {
                    write_locked(tx, &pending, json!({"status":"connected"})).await
                })
                .await
                .unwrap()
        };
        assert!(for_callback(mysql, &pending).await.unwrap().is_none());
        assert!(matches!(persist().await, WriteResult::Saved(_)));

        disconnect_fixture(mysql, app.id, user_id).await;
        assert!(matches!(persist().await, WriteResult::Disconnected));

        // An in-flight exchange must also fail if the administrator changes
        // the upstream and then restores its original URL before the write.
        for body in [
            br#"{"mcp_url":"https://new.example"}"#,
            br#"{"mcp_url":"https://old.example"}"#,
        ] {
            patch(mysql, app.id, body).await.unwrap();
            assert!(
                matches!(for_callback(mysql, &pending).await, Err(e) if e.status() == StatusCode::CONFLICT)
            );
            assert!(
                matches!(persist().await, WriteResult::AppUnavailable(e) if e.status() == StatusCode::CONFLICT)
            );
            assert!(
                crate::apps_installed::db::find_connector_connection(mysql, "github", user_id)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        delete(mysql, app.id).await.unwrap();
        assert_ne!(create(mysql, user_id, BODY).await.unwrap().id, app.id);
        assert!(
            matches!(for_callback(mysql, &pending).await, Err(e) if e.status() == StatusCode::NOT_FOUND)
        );
    }

    #[test]
    fn disconnect_marker_protects_the_first_dynamic_grant_and_reauthorization() {
        assert!(superseded(Some(""), "disconnected"));
        assert!(superseded(Some("previous"), "disconnected"));
        assert!(!superseded(Some("previous"), "previous"));
        assert!(!superseded(None, "disconnected"));
    }

    #[test]
    fn grant_updates_only_write_changed_activity() {
        for before in [true, false] {
            for after in [true, false] {
                let sql = update_statement(17, &json!({}), before, after);
                assert_eq!(sql.contains("is_active"), before != after);
                if before != after {
                    assert!(sql.contains(&format!("is_active = {}", u8::from(after))));
                }
                assert!(sql.ends_with("updated_at = NOW() WHERE kinds.id = 17"));
            }
        }
    }

    #[test]
    fn disconnect_replaces_the_grant_and_preserves_connection_metadata() {
        let mut connection = json!({
            "kind": "ConnectorConnection",
            "spec": {
                "status": "connected",
                "oauthDisconnectId": "previous",
                "accessTokenEncrypted": "access",
                "refreshTokenEncrypted": "refresh",
                "toolSummaries": [{"name": "tool"}],
                "externalAccountName": "account",
            },
        });

        clear_grant(&mut connection, "next".to_owned());

        assert_eq!(
            connection,
            json!({
                "kind": "ConnectorConnection",
                "spec": {
                    "status": "disconnected",
                    "oauthDisconnectId": "next",
                    "accessTokenEncrypted": null,
                    "refreshTokenEncrypted": null,
                    "toolSummaries": [],
                    "externalAccountName": "account",
                },
            })
        );
    }
}
