// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Ordinary administrator mutations. Check ownership on the same locked row
//! used for the update or deletion, including when a profile is suspended.

use brz_http_server::{HttpResponse, Response, StatusCode};
use brz_mysql::{Mysql, MysqlTransaction, RequestMysql};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

use super::{
    db::CatalogRow,
    handler::ensure_admin,
    input::{Change, validate_configuration},
    models::ConnectorAppAdminResponse,
    service::admin_response,
};
use crate::{
    apps_installed::{
        db::{KIND_COLUMNS, KindRow, lock_catalog_creation},
        service::row_to_app,
    },
    auth::SessionUser,
    http_compat::FastApiError,
    json_compat::python_json_value,
    oauth::grant,
    profiles,
};

const APP: &str = "kinds.kind = 'ConnectorApp' AND kinds.namespace = 'system' AND kinds.user_id = 0 AND kinds.is_active = 1";

#[brz_http_server::post("/api/admin/connector-apps")]
async fn create_connector_app(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] admin: SessionUser,
    body: &[u8],
) -> Result<HttpResponse<ConnectorAppAdminResponse>, FastApiError> {
    ensure_admin(&admin)?;
    Ok(HttpResponse::new(create(&mysql, admin.id.into(), body).await?).status(StatusCode::CREATED))
}

#[brz_http_server::patch("/api/admin/connector-apps/:app_id")]
async fn update_connector_app(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] admin: SessionUser,
    app_id: i64,
    body: &[u8],
) -> Result<ConnectorAppAdminResponse, FastApiError> {
    ensure_admin(&admin)?;
    patch(&mysql, app_id, body).await
}

#[brz_http_server::delete("/api/admin/connector-apps/:app_id")]
async fn delete_connector_app(
    #[inject(mysql)] mysql: RequestMysql<'_>,
    #[auth] admin: SessionUser,
    app_id: i64,
) -> Result<Response, FastApiError> {
    ensure_admin(&admin)?;
    delete(&mysql, app_id).await?;
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

fn internal<E>(_: E) -> FastApiError {
    FastApiError::unhandled()
}

fn metadata(slug: &str, spec: &Value) -> Value {
    let display = spec["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(slug);
    json!({"name":slug,"namespace":"system","displayName":display})
}

pub(crate) async fn create(
    mysql: &impl Mysql,
    admin_id: i64,
    body: &[u8],
) -> Result<ConnectorAppAdminResponse, FastApiError> {
    let (slug, spec) = Change::create(body, admin_id)?;
    let mut document = json!({
        "apiVersion":"agent.wecode.io/v1", "kind":"ConnectorApp", "metadata":metadata(&slug, &spec)
    });
    document["spec"] = spec;
    let payload = python_json_value(&document);
    let id = transaction_outcome::run(mysql, async |tx| {
        lock_catalog_creation(tx).await.map_err(internal)?;
        let existing: Option<brz_mysql::MysqlRow> = tx.fetch_optional(
            format!("SELECT id FROM kinds WHERE {APP} AND name = ? LIMIT 1 FOR UPDATE"), (slug.as_str(),)
        ).await.map_err(internal)?;
        if existing.is_some() {
            return Err(FastApiError::detail(StatusCode::CONFLICT,"Connector slug already exists"));
        }
        let inserted = tx.execute(
            "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
             VALUES (0, 'ConnectorApp', ?, 'system', CAST(? AS JSON), 1, NOW(), NOW())",
            (slug.as_str(), payload)
        ).await.map_err(internal)?;
        let id = i64::try_from(inserted.last_insert_id).map_err(internal)?;
        Ok(Completion::Commit(id))
    }, FastApiError::unhandled).await?;
    response(mysql, id, &slug).await
}

async fn ordinary_app(tx: &mut impl MysqlTransaction, id: i64) -> Result<KindRow, FastApiError> {
    let row = grant::locked_kind(tx, &format!("kinds.id = {id} AND {APP}"))
        .await
        .map_err(internal)?
        .ok_or_else(|| FastApiError::not_found("Connector app not found"))?;
    // Pre-existing ordinary apps can have a reserved slug. Their original
    // administrator must still be able to edit or remove them.
    if profiles::managed(&row_to_app(&row)) {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Managed connector apps must be changed through their profile",
        ));
    }
    Ok(row)
}

pub(crate) async fn patch(
    mysql: &impl Mysql,
    id: i64,
    body: &[u8],
) -> Result<ConnectorAppAdminResponse, FastApiError> {
    let change = Change::patch(body)?;
    let slug = transaction_outcome::run(
        mysql,
        async |tx| {
            let row = ordinary_app(tx, id).await?;
            let mut document = row.kinds_json.0.to_value();
            let spec = &mut document["spec"];
            let replaced = ["mcpUrl", "authType"]
                .iter()
                .any(|key| change.fields.get(*key).is_some_and(|v| v != &spec[*key]));
            let fields = spec.as_object_mut().ok_or_else(FastApiError::unhandled)?;
            fields.extend(change.fields);
            if change.clear_headers {
                fields.remove("providerHeadersEncrypted");
            }
            if change.clear_client || replaced {
                fields.remove("oauthClientEncrypted");
                fields.remove("oauthClientRegistered");
                fields.insert("oauthClientEpoch".into(), json!(grant::new_generation()?));
            }
            validate_configuration(spec, false)?;
            document["metadata"] = metadata(&row.kinds_name, spec);
            if replaced {
                // A grant for one upstream must never reach a replacement.
                clear_connections(tx, &row.kinds_name).await?;
            }
            grant::update_document(tx, &row, &document, true)
                .await
                .map_err(internal)?;
            Ok(Completion::Commit(row.kinds_name))
        },
        FastApiError::unhandled,
    )
    .await?;
    response(mysql, id, &slug).await
}

async fn clear_connections(tx: &mut impl MysqlTransaction, slug: &str) -> Result<(), FastApiError> {
    tx.execute(
        "DELETE FROM kinds WHERE kind = 'ConnectorConnection' AND namespace = 'system' AND name = ?",
        (slug,),
    ).await.map_err(internal)?;
    Ok(())
}

pub(crate) async fn delete(mysql: &impl Mysql, id: i64) -> Result<(), FastApiError> {
    transaction_outcome::run(
        mysql,
        async |tx| {
            let row = ordinary_app(tx, id).await?;
            clear_connections(tx, &row.kinds_name).await?;
            // Restrict all registration epochs to this app's indexed name range
            // and verify the persisted owner before deleting.
            tx.execute(
                "DELETE kinds FROM kinds FORCE INDEX (idx_kinds_name_kind_ns_active) \
             WHERE name LIKE ? AND kind = 'ConnectorOAuthRegistration' AND namespace = 'system' \
             AND user_id = 0 AND JSON_EXTRACT(json, '$.spec.appId') = CAST(? AS JSON)",
                (format!("dcr:{id}:%"), id),
            )
            .await
            .map_err(internal)?;
            tx.execute(
                format!("DELETE FROM kinds WHERE {APP} AND id = ? AND name = ?"),
                (id, row.kinds_name),
            )
            .await
            .map_err(internal)?;
            Ok(Completion::Commit(()))
        },
        FastApiError::unhandled,
    )
    .await
}

async fn response(
    mysql: &impl Mysql,
    id: i64,
    slug: &str,
) -> Result<ConnectorAppAdminResponse, FastApiError> {
    // Refresh the exact committed identity and count its active grants in a
    // single writer snapshot. Neither the count nor projection holds the
    // mutation lock. A recycled slug can still have historical grants.
    let sql = format!(
        "SELECT {KIND_COLUMNS}, (SELECT COUNT(*) FROM kinds c WHERE c.kind = 'ConnectorConnection' \
         AND c.namespace = 'system' AND c.name = kinds.name AND c.is_active = 1) AS connection_count \
         FROM kinds WHERE {APP} AND kinds.id = ? AND kinds.name = ?"
    );
    let row: CatalogRow = mysql
        .with_transaction(async move |tx| tx.fetch_optional(sql, (id, slug)).await)
        .await
        .map_err(internal)?
        .ok_or_else(|| FastApiError::not_found("Connector app not found"))?;
    admin_response(&row).map_err(internal)
}
