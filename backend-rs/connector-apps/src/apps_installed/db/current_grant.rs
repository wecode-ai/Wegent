// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Read the grant, registration and current app under one database snapshot.
//! MySQL coerces JSON scalars in joins, so the projected JSON types must also
//! pass the checks in connector_oauth_registrations.current_grant.

use super::super::connection::ConnectorConnection;
use super::{KIND_COLUMNS, KindRow, quote_sql_literal};
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlResult, MysqlRow, MysqlTransaction};
use serde_json::Value;
use wegent_python_compat::json_compat::{python_str, python_truthy};

/// The actor is authenticated by the users join in both activation reads.
/// Private installations never match a system row, even with the same slug.
fn activation_owner(app: &crate::ConnectorApp) -> std::borrow::Cow<'static, str> {
    match crate::profiles::assistant_id(app) {
        Some(id) => {
            let namespace = crate::profiles::assistant_store::namespace(id);
            format!("app.kind = 'AssistantConnectorApp' AND app.namespace = {} AND app.user_id = users.id",
                quote_sql_literal(&namespace)).into()
        }
        None => "app.kind = 'ConnectorApp' AND app.namespace = 'system' AND app.user_id = 0".into(),
    }
}

/// The immutable activation pins the endpoint, selected tools and roles.
/// After a personal call, read only its generation alongside the activation.
/// Both rows are addressed by primary key, without reloading schemas or secrets.
pub(in crate::apps_installed) async fn visible_activation(
    mysql: &impl Mysql,
    app: &crate::ConnectorApp,
    user_id: i64,
    credential: Option<(i64, &str)>,
) -> MysqlResult<bool> {
    let owner = activation_owner(app);
    let (projection, join) = match credential {
        Some((id, _)) => (
            ", CAST(c.json->>'$.spec.oauthDisconnectId' AS CHAR CHARACTER SET utf8mb4) AS generation",
            format!(
                "JOIN kinds c ON c.id = {id} AND c.user_id = users.id AND c.is_active = 1
                 AND c.kind = 'ConnectorConnection' AND c.namespace = 'system' AND BINARY c.name = app.name
                 AND BINARY c.json->>'$.spec.status' = 'connected' AND BINARY c.json->>'$.spec.tokenType' = 'personal'
                 AND JSON_TYPE(c.json->'$.spec.oauthDisconnectId') = 'STRING'"
            ),
        ),
        None => ("", String::new()),
    };
    let sql = format!(
        "SELECT users.`role` AS actor_role{projection} FROM kinds app
        JOIN users ON users.id = ? AND users.is_active = 1 {join}
        WHERE app.id = ? AND {owner} AND app.name = ? AND app.is_active = 1
        AND JSON_EXTRACT(app.json, '$.spec.enabled') = TRUE
        AND BINARY JSON_UNQUOTE(JSON_EXTRACT(app.json, '$.spec.oauthClientEpoch')) = ?"
    );
    let args = (user_id, app.id, app.slug.as_str(), app.oauth_epoch.as_str());
    let row: Option<MysqlRow> = mysql
        .with_transaction(async move |tx| tx.fetch_optional(sql, args).await)
        .await?;
    let Some(row) = row else { return Ok(false) };
    if let Some((_, expected)) = credential {
        let generation: String = row.get_required("generation")?;
        if generation.is_empty()
            || crate::personal_credentials::revision(app, user_id, Some(&generation)) != expected
        {
            return Ok(false);
        }
    }
    let role: String = row.get_required("actor_role")?;
    Ok(super::super::service::is_visible_for_role(app, &role))
}

/// Managed OAuth and personal grants must belong to the activation used for
/// this call, even when the API read replica still has the previous catalog.
/// Join the actor, grant and (for OAuth) registration in one writer snapshot.
pub(in crate::apps_installed) async fn load_managed(
    mysql: &impl Mysql,
    app: &crate::ConnectorApp,
    user_id: i64,
) -> MysqlResult<Option<KindRow>> {
    if crate::profiles::binding(app).is_none() {
        return Ok(None);
    }
    let registration = match app.auth_type.as_str() {
        "oauth2" => format!(
            "JOIN kinds registration ON registration.id = CASE WHEN \
             JSON_TYPE(JSON_EXTRACT(c.json, '$.spec.oauthRegistrationId')) = 'INTEGER' \
             THEN CAST(JSON_EXTRACT(c.json, '$.spec.oauthRegistrationId') AS SIGNED) END \
             AND {}",
            super::REGISTRATION_OWNER
        ),
        "bearer" => String::new(),
        _ => return Ok(None),
    };
    let columns = KIND_COLUMNS.replace("kinds.", "app.");
    let owner = activation_owner(app);
    let statement = format!(
        "SELECT c.id, c.user_id, c.kind, c.name, c.namespace, c.json, c.is_active, c.created_at, c.updated_at, \
         {columns}, users.`role` AS actor_role FROM kinds app JOIN users ON users.id = ? AND users.is_active = 1 \
         JOIN kinds c ON c.kind = 'ConnectorConnection' AND c.namespace = 'system' \
         AND c.name = app.name AND c.user_id = users.id AND c.is_active = 1 {registration} \
         WHERE {owner} \
         AND app.name = ? AND app.id = ? AND app.is_active = 1 LIMIT 1"
    );
    let args = (user_id, app.slug.as_str(), app.id);
    let row: Option<MysqlRow> = mysql
        .with_transaction(async move |tx| tx.fetch_optional(statement, args).await)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let grant = crate::oauth::grant::decode_committed_row(&row)?;
    let role: String = row.get_required("actor_role")?;
    let current = super::super::service::row_to_app(&KindRow::from_mysql_row(row)?);
    Ok((grant.kinds_name == app.slug
        && grant.kinds_user_id == user_id
        && current.slug == app.slug
        && current.id == app.id
        && current.oauth_epoch == app.oauth_epoch
        && current.mcp_url == app.mcp_url
        && current.auth_type == app.auth_type
        && super::super::service::is_visible_for_role(&current, &role))
    .then_some(grant))
}

fn statement(slug: &str, user_id: i64, app_id: i64) -> String {
    let slug = quote_sql_literal(slug);
    let field = |table: &str, key: &str| {
        format!(r#"JSON_EXTRACT(JSON_EXTRACT({table}.json, '$.\"spec\"'), '$.\"{key}\"')"#)
    };
    let owner = field("kinds_1", "appId");
    let epoch = field("kinds_1", "epoch");
    let current = field("kinds_2", "oauthClientEpoch");
    let enabled = field("kinds_2", "enabled");
    let url = field("kinds_2", "mcpUrl");
    let registration = field("kinds", "oauthRegistrationId");
    let auth = field("kinds_2", "authType");
    format!(
        "SELECT {KIND_COLUMNS}, kinds_1.id AS kinds_1_id, {owner} AS anon_1, {epoch} AS anon_2, \
         {current} AS anon_3, {enabled} AS anon_4, {url} AS anon_5 \n\
         FROM kinds INNER JOIN kinds AS kinds_1 ON kinds_1.id = CASE {registration} WHEN 'null' THEN NULL \
         ELSE CAST({registration} AS SIGNED INTEGER) END INNER JOIN kinds AS kinds_2 ON kinds_2.id = {app_id} \n\
         WHERE kinds.kind = 'ConnectorConnection' AND kinds.namespace = 'system' AND kinds.name = {slug} \
         AND kinds.user_id = {user_id} AND kinds.is_active = 1 AND kinds_1.kind = 'ConnectorOAuthRegistration' \
         AND kinds_1.namespace = 'system' AND kinds_1.user_id = 0 AND kinds_1.is_active = 1 \
         AND (kinds_2.kind = 'ConnectorApp' OR kinds_2.kind = 'PersonalConnectorApp') AND kinds_2.namespace = 'system' AND kinds_2.user_id = 0 \
         AND kinds_2.name = {slug} AND kinds_2.is_active = 1 AND CASE {auth} WHEN 'null' THEN NULL \
         ELSE JSON_UNQUOTE({auth}) END = 'oauth2' \n LIMIT 1"
    )
}

struct Binding {
    registration_id: i64,
    owner: Value,
    registered_epoch: Value,
    current_epoch: Value,
    enabled: Value,
    resource: Value,
}

impl Binding {
    fn read(row: &MysqlRow) -> MysqlResult<Self> {
        let field = |name: &str| -> MysqlResult<Value> {
            Ok(row
                .get::<Json<Value>>(name)?
                .map_or(Value::Null, |json| json.0))
        };
        Ok(Self {
            registration_id: row.get_required("kinds_1_id")?,
            owner: field("anon_1")?,
            registered_epoch: field("anon_2")?,
            current_epoch: field("anon_3")?,
            enabled: field("anon_4")?,
            resource: field("anon_5")?,
        })
    }

    fn matches(&self, grant_id: Option<i64>, app_id: i64, resource: &str) -> bool {
        let epoch = if python_truthy(&self.current_epoch) {
            python_str(&self.current_epoch)
        } else {
            String::new()
        };
        // Python's membership test against (None, True) also accepts numeric 1.
        let enabled = self.enabled.is_null()
            || self.enabled.as_bool() == Some(true)
            || self.enabled.as_f64() == Some(1.0);
        grant_id == Some(self.registration_id)
            && self.owner.as_i64() == Some(app_id)
            && self.registered_epoch.as_str() == Some(epoch.as_str())
            && enabled
            && self.resource.as_str() == Some(resource)
    }
}

pub(super) async fn load<M: Mysql>(
    mysql: &M,
    slug: &str,
    user_id: i64,
    app_id: i64,
    resource: &str,
) -> MysqlResult<Option<KindRow>> {
    let row = mysql
        .fetch_optional(statement(slug, user_id, app_id), ())
        .await?;
    decode(row, slug, user_id, app_id, resource)
}

pub(in crate::apps_installed) async fn load_from_writer<M: Mysql>(
    mysql: &M,
    slug: &str,
    user_id: i64,
    app_id: i64,
    resource: &str,
) -> MysqlResult<Option<KindRow>> {
    let sql = statement(slug, user_id, app_id);
    let row = mysql
        .with_transaction(async move |tx| tx.fetch_optional(sql, ()).await)
        .await?;
    decode(row, slug, user_id, app_id, resource)
}

fn decode(
    row: Option<MysqlRow>,
    slug: &str,
    user_id: i64,
    app_id: i64,
    resource: &str,
) -> MysqlResult<Option<KindRow>> {
    let Some(row) = row else {
        return Ok(None);
    };
    let binding = Binding::read(&row)?;
    let grant = KindRow::from_mysql_row(row)?;
    if grant.kinds_user_id != user_id
        || grant.kinds_name != slug
        || grant.kinds_kind != "ConnectorConnection"
        || grant.kinds_namespace != "system"
        || !grant.kinds_is_active
    {
        return Ok(None);
    }
    let id = ConnectorConnection::from_row(&grant).oauth_registration_id;
    Ok(binding.matches(id, app_id, resource).then_some(grant))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sql_test_support::mysql_rows::{MysqlRows, Row, Value as Sql};
    use serde_json::json;

    const RESOURCE: &str = "https://example.test/mcp";

    fn grant(id: Value) -> Row {
        let doc = json!({"spec":{"oauthRegistrationId":id,"status":"connected"}});
        vec![
            ("kinds_id", Sql::I64(4)),
            ("kinds_user_id", Sql::I64(42)),
            ("kinds_kind", Sql::Text("ConnectorConnection".into())),
            ("kinds_name", Sql::Text("sample".into())),
            ("kinds_namespace", Sql::Text("system".into())),
            ("kinds_json", Sql::Text(doc.to_string())),
            ("kinds_is_active", Sql::I8(1)),
            ("kinds_created_at", Sql::DateTime),
            ("kinds_updated_at", Sql::DateTime),
            ("kinds_1_id", Sql::I64(7)),
            ("anon_1", Sql::Text("11".into())),
            ("anon_2", Sql::Text(json!("").to_string())),
            ("anon_3", Sql::Null),
            ("anon_4", Sql::Text("true".into())),
            ("anon_5", Sql::Text(json!(RESOURCE).to_string())),
        ]
    }

    #[tokio::test]
    async fn runtime_reads_current_grant_then_separate_schema_and_tool_snapshots() {
        let fixture = MysqlRows::start_results(|sql| {
            let mut row = grant(json!(7));
            if !sql.contains("INNER JOIN") {
                row.truncate(9)
            }
            (row.clone(), vec![row])
        })
        .await;
        let mysql = &fixture.mysql;
        assert!(
            super::super::find_bound_app_connection(mysql, "sample", 42, Some((11, RESOURCE)))
                .await
                .unwrap()
                .is_some()
        );
        for _ in 0..2 {
            assert!(
                super::super::find_connector_connection(mysql, "sample", 42)
                    .await
                    .unwrap()
                    .is_some()
            );
        }
        let sql = fixture.queries();
        assert_eq!(sql.len(), 3);
        assert_eq!(sql[0].matches("INNER JOIN kinds AS").count(), 2);
        assert!(sql[0].contains("kinds_2.id = 11"));
        assert!(sql[0].contains("kinds.user_id = 42"));
        assert!(sql[0].contains("kinds_1.user_id = 0"));
        assert!(sql[0].contains("kinds_2.user_id = 0"));
        assert!(sql[0].contains("END = 'oauth2'"));
        assert!(sql[0].contains(r#"'$.\"oauthRegistrationId\"'"#));
        assert!(!sql[0].contains('?'));
        assert!(!sql[1].contains("JOIN"));
        assert_eq!(sql[1], sql[2]);
    }

    #[tokio::test]
    async fn rejects_coerced_registration_ids_and_cross_account_grants() {
        for id in [json!("7"), json!(7.0), json!(true), json!(8), Value::Null] {
            let fixture = MysqlRows::start_results(move |_| {
                let row = grant(id.clone());
                (row.clone(), vec![row])
            })
            .await;
            assert!(
                load(&fixture.mysql, "sample", 42, 11, RESOURCE)
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        let fixture = MysqlRows::start_results(|_| {
            let row = grant(json!(7));
            (row.clone(), vec![row])
        })
        .await;
        assert!(
            load(&fixture.mysql, "sample", 41, 11, RESOURCE)
                .await
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn registration_owner_epoch_and_resource_must_match_current_app() {
        let mut binding = Binding {
            registration_id: 7,
            owner: json!(11),
            registered_epoch: json!("v1"),
            current_epoch: json!("v1"),
            enabled: Value::Null,
            resource: json!(RESOURCE),
        };
        assert!(binding.matches(Some(7), 11, RESOURCE));
        assert!(!binding.matches(Some(7), 12, RESOURCE));
        assert!(!binding.matches(Some(7), 11, "https://example.test/MCP"));
        for enabled in [json!(false), json!("true"), json!(0)] {
            binding.enabled = enabled;
            assert!(!binding.matches(Some(7), 11, RESOURCE));
        }
        binding.enabled = json!(true);
        for owner in [json!("11"), json!(11.0), json!(true)] {
            binding.owner = owner;
            assert!(!binding.matches(Some(7), 11, RESOURCE));
        }
        binding.owner = json!(11);
        binding.current_epoch = json!("V1");
        assert!(!binding.matches(Some(7), 11, RESOURCE));
        binding.registered_epoch = Value::Null;
        binding.current_epoch = Value::Null;
        assert!(!binding.matches(Some(7), 11, RESOURCE));
    }
}
