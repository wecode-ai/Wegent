// SPDX-License-Identifier: Apache-2.0
//! Admin updates for public resources shared by all accounts.
pub(crate) mod model;
#[cfg(test)]
mod tests;
use crate::skills::invalidate_kind;
use crate::{
    ResourceLibraryState, admin_public_ghosts, admin_public_models, auth::AdminUser,
    http_compat::FastApiError,
};
use admin_public_models::KIND_COLUMNS;
use wegent_backend_persistence::sql_support::quote_sql_literal;

use brz_http_server::{Response, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction, MysqlTransactionService};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_python_compat::json_compat::python_json_value;

fn literal(value: &str) -> String {
    quote_sql_literal(value).replace('"', r#"\""#)
}

#[derive(Clone, Copy, PartialEq)]
enum Resource {
    Model,
    Ghost,
}
impl Resource {
    fn kind(self) -> &'static str {
        match self {
            Self::Model => "Model",
            Self::Ghost => "Ghost",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Ghost => "ghost",
        }
    }
}
#[derive(FromMysqlRow)]
struct ResourceRow {
    kinds_id: i64,
    kinds_name: String,
    kinds_namespace: String,
    kinds_json: Json<Value>,
    kinds_is_active: bool,
}
fn bad(msg: String) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, msg)
}
fn invalid(field: &str, msg: &str) -> FastApiError {
    FastApiError::request_validation([
        json!({"type":"value_error","loc":["body",field],"msg":format!("Value error, {msg}"),"ctx":{"error":{}}}),
    ])
}
fn db(_: brz_mysql::MysqlError) -> FastApiError {
    FastApiError::internal()
}
async fn load(
    tx: &mut MysqlTransactionService,
    r: Resource,
    id: i64,
) -> Result<ResourceRow, FastApiError> {
    tx.fetch_optional(
        format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id} AND kinds.user_id = 0 \
                 AND kinds.kind = '{}' LIMIT 1",
            r.kind()
        ),
        (),
    )
    .await
    .map_err(db)?
    .ok_or_else(|| FastApiError::not_found(format!("Public {} with id {id} not found", r.label())))
}
async fn unique(
    tx: &mut MysqlTransactionService,
    r: Resource,
    name: &str,
    ns: &str,
) -> Result<(), FastApiError> {
    let existing: Option<ResourceRow> = tx
        .fetch_optional(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = \
                 '{}' AND kinds.name = ? AND kinds.namespace = ? LIMIT 1",
                r.kind()
            ),
            (name, ns),
        )
        .await
        .map_err(db)?;
    if existing.is_some() {
        return Err(bad(format!(
            "Public {} '{name}' already exists in namespace '{ns}'",
            r.label()
        )));
    }
    Ok(())
}
struct Update<'a> {
    name: Option<&'a str>,
    namespace: Option<&'a str>,
    doc: Option<Value>,
    active: Option<bool>,
    visible: Option<bool>,
    advanced: Option<bool>,
}
fn boolean(v: &Value, k: &str) -> Result<Option<bool>, FastApiError> {
    if v[k].is_null() {
        return Ok(None);
    }
    match v[k]
        .as_str()
        .map(str::to_lowercase)
        .unwrap_or_else(|| v[k].to_string())
        .as_str()
    {
        "true" | "1" | "on" | "yes" | "y" | "t" => Ok(Some(true)),
        "false" | "0" | "off" | "no" | "n" | "f" => Ok(Some(false)),
        _ => Err(invalid(k, "Input should be a valid boolean")),
    }
}
fn parse(r: Resource, v: &Value, create: bool) -> Result<Update<'_>, FastApiError> {
    let name = v["name"].as_str();
    if (create || !v["name"].is_null())
        && name.is_none_or(|s| s.is_empty() || s.chars().count() > 100)
    {
        return Err(invalid(
            "name",
            "Expected a name between 1 and 100 characters",
        ));
    }
    let namespace = v["namespace"].as_str();
    if (!v["namespace"].is_null() || create && v.get("namespace").is_some())
        && namespace.is_none_or(|s| s.chars().count() > 100)
    {
        return Err(invalid("namespace", "Invalid namespace"));
    }
    let doc = v
        .get("json")
        .or_else(|| v.get(format!("{}_json", r.label())))
        .filter(|x| !x.is_null())
        .cloned();
    if (create && doc.is_none()) || doc.as_ref().is_some_and(|x| !x.is_object()) {
        return Err(invalid("json", "Input should be a valid dictionary"));
    }
    let mut update = Update {
        name,
        namespace,
        doc,
        active: if create {
            None
        } else {
            boolean(v, "is_active")?
        },
        visible: None,
        advanced: None,
    };
    if r == Resource::Model {
        if let Some(doc) = &mut update.doc {
            model::validate(doc)?;
        }
        update.visible = boolean(v, "is_visible")?;
        if !create {
            update.advanced = boolean(v, "is_advanced")?;
        }
    }
    Ok(update)
}
#[brz_http_server::post("/api/admin/public-models")]
async fn create_public_model(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] _admin: AdminUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let input = parse(Resource::Model, &body, true)?;
    let name = input.name.unwrap();
    let ns = input.namespace.unwrap_or("default");
    let (id, row) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            unique(tx, Resource::Model, name, ns).await?;
            let doc = model::merge(name, &Value::Null, input)?;
            let result = tx
                .execute(
                    format!("INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
                        VALUES (0, 'Model', {}, {}, {}, 1, now(), now())",literal(name),literal(ns),literal(&python_json_value(&doc))),
                    (),
                )
                .await
                .map_err(db)?;
            let id = result.last_insert_id as i64;
            let model = admin_public_models::refresh_in_transaction(tx, id).await?;
            Ok(Completion::Commit((id, model)))
        },
        FastApiError::internal,
    )
    .await?;
    invalidate_kind(state, "Model", id, 0, ns, name).await;
    let result = admin_public_models::saved_model_response(row)?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&result).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}
async fn update(
    state: &ResourceLibraryState,
    r: Resource,
    id: i64,
    body: Value,
) -> Result<Value, FastApiError> {
    let input = parse(r, &body, false)?;
    let (model, cache_identity) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = load(tx, r, id).await?;
            let mut changes = vec![];
            let ns = input.namespace.unwrap_or(&row.kinds_namespace);
            let name = input.name.unwrap_or(&row.kinds_name);
            if name != row.kinds_name {
                unique(
                    tx,
                    r,
                    name,
                    input
                        .namespace
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&row.kinds_namespace),
                )
                .await?;
                changes.push(format!("name={}", literal(name)));
            }
            if let Some(ns) = input.namespace.filter(|s| *s != row.kinds_namespace) {
                changes.push(format!("namespace={}", literal(ns)));
            }
            // ORM update callbacks also run for assignments equal to the stored value.
            let assigned = input.name.is_some()
                || input.namespace.is_some()
                || input.active.is_some()
                || input.doc.is_some()
                || input.visible.is_some()
                || input.advanced.is_some();
            let active = input.active;
            let old = &row.kinds_json.0;
            let updated = match r {
                Resource::Model => Some(model::merge(name, old, input)?),
                Resource::Ghost => input.doc,
            };
            if let Some(doc) = updated.filter(|doc| doc != old) {
                changes.push(format!("json={}", literal(&python_json_value(&doc))));
            }
            if let Some(active) = active.filter(|x| *x != row.kinds_is_active) {
                changes.push(format!("is_active={}", u8::from(active)));
            }
            if !changes.is_empty() {
                tx.execute(
                    format!(
                        "UPDATE kinds SET {}, updated_at=now() WHERE kinds.id = {id}",
                        changes.join(", ")
                    ),
                    (),
                )
                .await
                .map_err(db)?;
            }
            let model = match r {
                Resource::Model => Some(admin_public_models::refresh_in_transaction(tx, id).await?),
                Resource::Ghost => None,
            };
            let cache_identity = assigned.then(|| (ns.to_owned(), name.to_owned()));
            Ok(Completion::Commit((model, cache_identity)))
        },
        FastApiError::internal,
    )
    .await?;
    if let Some((ns, name)) = cache_identity {
        invalidate_kind(state, r.kind(), id, 0, &ns, &name).await;
    }
    match model {
        Some(model) => admin_public_models::saved_model_response(model),
        None => admin_public_ghosts::refresh(state, id).await,
    }
}
fn references(doc: &Value, r: Resource, name: &str, ns: &str) -> bool {
    let reference = &doc["spec"][match r {
        Resource::Model => "modelRef",
        Resource::Ghost => "ghostRef",
    }];
    reference["name"] == name
        && reference
            .get("namespace")
            .map_or(ns == "default", |x| x == ns)
}
async fn delete(
    state: &ResourceLibraryState,
    r: Resource,
    id: i64,
) -> Result<Response, FastApiError> {
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = load(tx, r, id).await?;
            let bots: Vec<ResourceRow> = tx
                .fetch_all(
                    format!(
                        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = \
                 'Bot'"
                    ),
                    (),
                )
                .await
                .map_err(db)?;
            let names = bots
                .into_iter()
                .filter(|b| references(&b.kinds_json.0, r, &row.kinds_name, &row.kinds_namespace))
                .map(|b| b.kinds_name)
                .collect::<Vec<_>>();
            if !names.is_empty() {
                return Err(bad(format!(
                    "Cannot delete {} '{}' because it is referenced by public bots: {}",
                    r.label(),
                    row.kinds_name,
                    names.join(", ")
                )));
            }
            tx.execute(
                format!("DELETE FROM kinds WHERE kinds.id = {}", row.kinds_id),
                (),
            )
            .await
            .map_err(db)?;
            invalidate_kind(
                state,
                r.kind(),
                id,
                0,
                &row.kinds_namespace,
                &row.kinds_name,
            )
            .await;
            Ok(Completion::Commit(()))
        },
        FastApiError::internal,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}
#[brz_http_server::put("/api/admin/public-models/:model_id")]
async fn update_public_model(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] _admin: AdminUser,
    model_id: i64,
    body: Value,
) -> Result<Value, FastApiError> {
    update(state, Resource::Model, model_id, body).await
}
#[brz_http_server::put("/api/admin/public-ghosts/:ghost_id")]
async fn update_public_ghost(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] _admin: AdminUser,
    ghost_id: i64,
    body: Value,
) -> Result<Value, FastApiError> {
    update(state, Resource::Ghost, ghost_id, body).await
}
#[brz_http_server::delete("/api/admin/public-models/:model_id")]
async fn delete_public_model(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] _admin: AdminUser,
    model_id: i64,
) -> Result<Response, FastApiError> {
    delete(state, Resource::Model, model_id).await
}
#[brz_http_server::delete("/api/admin/public-ghosts/:ghost_id")]
async fn delete_public_ghost(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] _admin: AdminUser,
    ghost_id: i64,
) -> Result<Response, FastApiError> {
    delete(state, Resource::Ghost, ghost_id).await
}
#[test]
fn guard_uses_exact_resource_and_only_defaults_absent_namespaces() {
    let doc = json!({"spec":{"ghostRef":{"name":"g"},"modelRef":{"name":"g","namespace":null}}});
    assert!(references(&doc, Resource::Ghost, "g", "default"));
    assert!(!references(&doc, Resource::Ghost, "g", "other"));
    assert!(!references(&doc, Resource::Model, "g", "default"));
    assert!(!references(
        &json!({"spec":[]}),
        Resource::Ghost,
        "g",
        "default"
    ));
}

pub(super) fn refresh_statement(id: i64) -> String {
    format!(
        "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at FROM kinds WHERE kinds.id = {id}"
    )
}

pub(super) async fn refresh_row(
    state: &ResourceLibraryState,
    id: i64,
) -> Result<brz_mysql::MysqlRow, FastApiError> {
    let raw: brz_mysql::MysqlRow = state
        .mysql
        .fetch_one(refresh_statement(id), ())
        .await
        .map_err(|_| FastApiError::internal())?;
    Ok(raw)
}
