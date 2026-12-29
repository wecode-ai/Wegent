// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Immutable, account-owned activations. Assistant identifiers are case
//! sensitive even under the case-insensitive collation of kinds.namespace.

use std::collections::HashSet;

use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlError, MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::{
    assistant_account::{lock_account_owner, role_is_retired},
    sql_support::StatementArg,
    transaction_outcome::{self, Completion},
};

use super::{PREFIX, Profile};
use crate::{
    apps_installed::{
        db::{KIND_COLUMNS, KindRow, SUMMARY_COLUMNS},
        service::{ConnectorApp, row_to_app},
    },
    http_compat::FastApiError,
    oauth::grant,
    personal_credentials::assistant_slug,
};

pub(crate) fn namespace(assistant: &str) -> String {
    // ':' is outside the group name alphabet. Keep the namespace within 64
    // characters, including on installations with the shorter column.
    let hash = format!("{:x}", Sha256::digest(assistant.as_bytes()));
    format!("assistant:{}", &hash[..48])
}

pub(super) fn new_slug() -> Result<String, FastApiError> {
    Ok(format!("ap-self-{}", grant::new_generation()?))
}

fn missing() -> FastApiError {
    FastApiError::not_found("Connector app not found")
}

fn changed() -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, "Assistant connector changed")
}

fn internal<T>(_: T) -> FastApiError {
    FastApiError::internal()
}

const OWNER: &str = "kinds.kind = 'AssistantConnectorApp' AND kinds.user_id = ? \
    AND kinds.namespace = ? AND kinds.is_active = 1";

fn owned_app(row: &KindRow, user: i64, assistant: &str, ns: &str) -> Option<ConnectorApp> {
    if row.kinds_user_id != user
        || row.kinds_kind != "AssistantConnectorApp"
        || row.kinds_namespace != ns
        || !row.kinds_is_active
        || !assistant_slug(&row.kinds_name)
    {
        return None;
    }
    let app = row_to_app(row);
    let profile = app.imported.as_ref()?;
    (profile.assistant.as_ref()?.id == assistant
        && profile.slug == app.slug
        && super::managed(&app))
    .then_some(app)
}

pub(super) async fn list(
    mysql: &impl Mysql,
    user: i64,
    assistant: &str,
    columns: &'static str,
) -> Result<Vec<ConnectorApp>, FastApiError> {
    let ns = namespace(assistant);
    let rows: Vec<KindRow> = mysql
        .fetch_all(
            format!("SELECT {columns} FROM kinds WHERE {OWNER} ORDER BY kinds.id DESC"),
            (user, ns.as_str()),
        )
        .await
        .map_err(internal)?;
    Ok(rows
        .iter()
        .filter_map(|row| owned_app(row, user, assistant, &ns))
        .collect())
}

pub(super) async fn find(
    mysql: &impl Mysql,
    user: i64,
    assistant: &str,
    slug: &str,
) -> Result<ConnectorApp, FastApiError> {
    if !assistant_slug(slug) {
        return Err(missing());
    }
    let ns = namespace(assistant);
    let row: Option<KindRow> = mysql
        .fetch_optional(
            format!("SELECT {KIND_COLUMNS} FROM kinds WHERE {OWNER} AND kinds.name = ? LIMIT 1"),
            (user, ns.as_str(), slug),
        )
        .await
        .map_err(internal)?;
    row.as_ref()
        .filter(|row| row.kinds_name == slug)
        .and_then(|row| owned_app(row, user, assistant, &ns))
        .ok_or_else(missing)
}

// Kinds have no unique natural key. Serialize creation and removal on the
// owner, never on an unrelated user or during remote package inspection.
async fn lock_owner(tx: &mut impl MysqlTransaction, user: i64) -> Result<(), FastApiError> {
    lock_account_owner(tx, user)
        .await
        .map_err(|error| match error {
            MysqlError::RowNotFound => missing(),
            _ => internal(error),
        })
}

/// The account definition transaction already holds the owner lock. Remove
/// both keys and the matching personal grants, even for disabled profiles.
/// An assistant can be recreated under the same ID with new installations.
pub async fn retire_assistant_connectors(
    tx: &mut impl MysqlTransaction,
    user: i64,
    roles: &HashSet<&str>,
) -> MysqlResult<()> {
    if roles.is_empty() {
        return Ok(());
    }
    let placeholders = vec!["?"; roles.len()].join(",");
    let mut args = Vec::with_capacity(roles.len() + 1);
    args.push(StatementArg::Int(user));
    args.extend(roles.iter().map(|role| StatementArg::Str(namespace(role))));
    tx.execute(
        format!(
            "DELETE owned, credential FROM kinds owned
             LEFT JOIN kinds credential ON owned.kind = 'AssistantConnectorApp'
               AND credential.user_id = owned.user_id AND credential.namespace = 'system'
               AND credential.kind = 'ConnectorConnection' AND credential.name = owned.name
               AND CAST(credential.name AS BINARY) = CAST(owned.name AS BINARY)
               AND REGEXP_LIKE(owned.name, '^ap-self-[0-9a-f]{{32}}$', 'c')
             WHERE owned.user_id = ? AND owned.namespace IN ({placeholders})
               AND owned.kind IN ('AssistantConnectorApp', 'AssistantConnectorPiece')"
        ),
        args,
    )
    .await?;
    Ok(())
}

// Use a small indexed key per piece rather than scanning every installation's
// JSON. Both rows are created and removed in the same transaction.
async fn prior(
    tx: &mut impl MysqlTransaction,
    user: i64,
    ns: &str,
    piece: &str,
) -> Result<Option<KindRow>, FastApiError> {
    tx.fetch_optional(
        format!(
            "SELECT {KIND_COLUMNS} FROM kinds link JOIN kinds \
            ON kinds.user_id = link.user_id AND kinds.namespace = link.namespace \
            AND kinds.name = JSON_UNQUOTE(JSON_EXTRACT(link.json, '$.spec.slug')) \
            AND kinds.kind = 'AssistantConnectorApp' AND kinds.is_active = 1 \
            WHERE link.kind = 'AssistantConnectorPiece' AND link.user_id = ? \
            AND link.namespace = ? AND link.name = ? AND link.is_active = 1 LIMIT 1 FOR UPDATE"
        ),
        (user, ns, piece),
    )
    .await
    .map_err(internal)
}

fn same_install(previous: &Profile, requested: &Profile) -> bool {
    let (Some(old), Some(new)) = (&previous.assistant, &requested.assistant) else {
        return false;
    };
    old.id == new.id
        && old.version == new.version
        && old.changes == new.changes
        && previous.release == requested.release
        && previous.piece == requested.piece
        && previous.tools == requested.tools
        && previous.fields == requested.fields
}

pub(super) async fn install(
    mysql: &impl Mysql,
    user: i64,
    assistant: &str,
    profile: &Profile,
    tools: Vec<Value>,
) -> Result<ConnectorApp, FastApiError> {
    if !super::assistant::valid_id(assistant)
        || !assistant_slug(&profile.slug)
        || profile
            .assistant
            .as_ref()
            .is_none_or(|binding| binding.id != assistant)
    {
        return Err(changed());
    }
    let ns = namespace(assistant);
    let epoch = format!("{PREFIX}{}:{}", profile.revision, grant::new_generation()?);
    let mut document = profile.document(true, &epoch, tools);
    document["kind"] = json!("AssistantConnectorApp");
    document["metadata"]["namespace"] = json!(ns);
    let payload = crate::json_compat::python_json_value(&document);
    transaction_outcome::run(
        mysql,
        async |tx| {
            lock_owner(tx, user).await?;
            // Inspection happened before the transaction. Deletion may have
            // won the owner lock while the package was being resolved.
            if role_is_retired(tx, user, assistant).await.map_err(internal)? {
                return Err(FastApiError::detail(StatusCode::CONFLICT, "Personal assistant has been retired"));
            }
            if let Some(row) = prior(tx, user, &ns, &profile.piece).await? {
                let app = owned_app(&row, user, assistant, &ns).ok_or_else(changed)?;
                let previous = super::binding(&app).ok_or_else(changed)?;
                if !same_install(previous, profile) {
                    return Err(changed());
                }
                return Ok(Completion::Rollback(app));
            }
            tx.execute(
                "INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES \
                 (?,'AssistantConnectorApp',?,?,?,1,NOW(),NOW()), \
                 (?,'AssistantConnectorPiece',?,?,JSON_OBJECT('spec',JSON_OBJECT('slug',?)),1,NOW(),NOW())",
                (user, profile.slug.as_str(), ns.as_str(), payload.as_str(),
                 user, profile.piece.as_str(), ns.as_str(), profile.slug.as_str()),
            ).await.map_err(internal)?;
            let row: KindRow = tx.fetch_one(
                format!("SELECT {KIND_COLUMNS} FROM kinds WHERE {OWNER} AND kinds.name = ? LIMIT 1"),
                (user, ns.as_str(), profile.slug.as_str()),
            ).await.map_err(internal)?;
            let app = owned_app(&row, user, assistant, &ns)
                .filter(|app| app.enabled && app.oauth_epoch == epoch)
                .ok_or_else(changed)?;
            Ok(Completion::Commit(app))
        },
        FastApiError::internal,
    ).await
}

pub(super) async fn remove(
    mysql: &impl Mysql,
    user: i64,
    assistant: &str,
    slug: &str,
) -> Result<(), FastApiError> {
    if !assistant_slug(slug) {
        return Err(missing());
    }
    let ns = namespace(assistant);
    transaction_outcome::run(
        mysql,
        async |tx| {
            lock_owner(tx, user).await?;
            // The old slug must still be present before touching its grant or
            // piece key. Reinstalling a piece always allocates a new slug.
            let row: KindRow = tx.fetch_optional(
                format!("SELECT {SUMMARY_COLUMNS} FROM kinds WHERE {OWNER} AND kinds.name = ? LIMIT 1 FOR UPDATE"),
                (user, ns.as_str(), slug),
            ).await.map_err(internal)?.ok_or_else(missing)?;
            if row.kinds_name != slug || row.kinds_namespace != ns || row.kinds_user_id != user {
                return Err(missing());
            }
            let piece = row.kinds_json.0.to_value()["spec"]["pieceProfile"]["piece"]
                .as_str().ok_or_else(changed)?.to_owned();
            let predicate = grant::connection_predicate(slug, user);
            if let Some(connection) = grant::locked_kind(tx, &predicate).await.map_err(internal)? {
                if connection.kinds_name != slug || connection.kinds_user_id != user {
                    return Err(changed());
                }
                let mut document = connection.kinds_json.0.to_value();
                grant::clear_grant(&mut document, grant::new_generation()?);
                grant::update_document(tx, &connection, &document, false).await.map_err(internal)?;
            }
            tx.execute(
                "DELETE FROM kinds WHERE user_id = ? AND namespace = ? AND \
                 ((kind = 'AssistantConnectorApp' AND id = ? AND name = ?) OR \
                  (kind = 'AssistantConnectorPiece' AND name = ? AND JSON_UNQUOTE(JSON_EXTRACT(json, '$.spec.slug')) = ?))",
                (user, ns.as_str(), row.kinds_id, slug, piece.as_str(), slug),
            ).await.map_err(internal)?;
            Ok(Completion::Commit(()))
        },
        FastApiError::internal,
    ).await
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) async fn check_retirement(mysql: &brz_mysql::MysqlService, user: i64) {
        let slug = new_slug().unwrap();
        let other = new_slug().unwrap();
        let legacy = new_slug().unwrap();
        for (owner, id, name) in [
            (user, "support", &slug),
            (user, "legacy", &legacy),
            (user, "Support", &other),
            (user + 1, "support", &slug),
        ] {
            let ns = namespace(id);
            mysql.execute(
                "INSERT INTO kinds (user_id,kind,name,namespace,json,created_at,updated_at) VALUES
                 (?,'AssistantConnectorApp',?,?,'{}',NOW(),NOW()),
                 (?,'AssistantConnectorPiece','docs',?,JSON_OBJECT('spec',JSON_OBJECT('slug',?)),NOW(),NOW()),
                 (?,'ConnectorConnection',?,'system','{}',NOW(),NOW())",
                (owner, name.as_str(), ns.as_str(), owner, ns.as_str(), name.as_str(), owner, name.as_str()),
            ).await.unwrap();
        }
        mysql.with_transaction(async |tx| {
            lock_account_owner(tx, user).await?;
            retire_assistant_connectors(tx, user, &HashSet::from(["support", "legacy"])).await?;
            tx.execute(
                "INSERT INTO kinds (user_id,kind,name,namespace,json,created_at,updated_at)
                 VALUES (?,'PersonalAssistantSettings','primary','personal-assistant',?,NOW(),NOW())",
                (user, r#"{"spec":{"retiredRoleIds":["support","legacy"]}}"#),
            ).await?;
            Ok(())
        }).await.unwrap();
        let remaining: Vec<(i64, String, String)> = mysql.fetch_all(
            "SELECT user_id,namespace,name FROM kinds WHERE kind IN ('AssistantConnectorApp','AssistantConnectorPiece')
             OR (kind='ConnectorConnection' AND name LIKE 'ap-self-%') ORDER BY user_id,kind",
            (),
        ).await.unwrap();
        assert_eq!(
            remaining,
            vec![
                (user, namespace("Support"), other.clone()),
                (user, namespace("Support"), "docs".into()),
                (user, "system".into(), other),
                (user + 1, namespace("support"), slug.clone()),
                (user + 1, namespace("support"), "docs".into()),
                (user + 1, "system".into(), slug),
            ]
        );
        let pending = request("support", "1.0.0", "read");
        let error = install(mysql, user, "support", &pending, vec![])
            .await
            .err()
            .unwrap();
        assert_eq!(error.status(), StatusCode::CONFLICT);
        assert_eq!(
            error.detail_message(),
            Some("Personal assistant has been retired")
        );
    }

    #[test]
    fn assistant_namespace_is_group_safe_and_case_sensitive() {
        let ns = namespace("@primary");
        assert!(ns.starts_with("assistant:") && ns.len() <= 64);
        assert_ne!(ns, namespace("@Primary"));
        assert_ne!(namespace("é"), namespace("e"));
        let slug = new_slug().unwrap();
        assert!(assistant_slug(&slug));
        assert!(!assistant_slug(&slug.to_uppercase()));
        assert!(!assistant_slug("ap-self-example"));
    }

    fn request(id: &str, version: &str, tool: &str) -> Profile {
        serde_json::from_value(json!({
            "slug":new_slug().unwrap(), "piece":"docs", "name":"Docs", "tools":[tool],
            "assistant":{"id":id, "version":version}
        }))
        .unwrap()
    }

    #[test]
    fn only_identical_requests_reuse_a_private_activation() {
        let first = request("@primary", "1.0.0", "read");
        assert!(same_install(&first, &request("@primary", "1.0.0", "read")));
        let mut with_form = request("@primary", "1.0.0", "read");
        with_form.fields.push(crate::profiles::CredentialField {
            key: "credential".into(),
            label: "Personal credential".into(),
            secret: true,
        });
        assert!(!same_install(&first, &with_form));
        assert!(!same_install(&first, &request("other", "1.0.0", "read")));
        assert!(!same_install(&first, &request("@primary", "2.0.0", "read")));
        assert!(!same_install(&first, &request("@primary", "1.0.0", "list")));
    }
}
