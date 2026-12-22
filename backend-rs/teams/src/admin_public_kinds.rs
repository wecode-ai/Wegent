// SPDX-License-Identifier: Apache-2.0
//! Public Team and Bot writes share the owner-zero namespace and name rules.
use crate::{TeamsState, auth::AdminUser, http_compat::FastApiError};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_python_compat::json_compat::python_json_value;
use wegent_resource_store::kind_rows::{KIND_COLUMNS, KindRow};

pub(super) fn bad(msg: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, msg)
}
pub(super) fn db(_: brz_mysql::MysqlError) -> FastApiError {
    FastApiError::internal()
}
pub(super) fn invalid(field: &str) -> FastApiError {
    FastApiError::request_validation([
        json!({"loc":["body",field],"type":"value_error","msg":"Invalid resource field"}),
    ])
}
pub(super) struct Input<'a> {
    pub name: Option<&'a str>,
    pub ns: Option<&'a str>,
    pub doc: Option<&'a Value>,
    pub active: Option<bool>,
}
pub(super) fn parse<'a>(
    body: &'a Value,
    alias: &str,
    create: bool,
) -> Result<Input<'a>, FastApiError> {
    let name = body["name"].as_str();
    if (create || !body["name"].is_null())
        && name.is_none_or(|s| s.is_empty() || s.chars().count() > 100)
    {
        return Err(invalid("name"));
    }
    let ns = body["namespace"].as_str();
    if (create && body.get("namespace").is_some() || !body["namespace"].is_null())
        && ns.is_none_or(|s| s.chars().count() > 100)
    {
        return Err(invalid("namespace"));
    }
    let doc = body
        .get("json")
        .or_else(|| body.get(alias))
        .filter(|v| !v.is_null());
    if doc.is_some_and(|v| !v.is_object()) || alias == "team_json" && create && doc.is_none() {
        return Err(invalid("json"));
    }
    let active = if !create && !body["is_active"].is_null() {
        Some(
            body["is_active"]
                .as_bool()
                .ok_or_else(|| invalid("is_active"))?,
        )
    } else {
        None
    };
    Ok(Input {
        name,
        ns,
        doc,
        active,
    })
}
pub(super) async fn lookup(
    tx: &mut Tx,
    kind: &str,
    name: &str,
    ns: &str,
    active: bool,
) -> Result<Option<KindRow>, FastApiError> {
    let condition = if active {
        " AND kinds.is_active = true"
    } else {
        ""
    };
    tx.fetch_optional(
        format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = \
                 '{kind}' AND kinds.name = ? AND kinds.namespace = ?{condition} LIMIT 1"
        ),
        (name, ns),
    )
    .await
    .map_err(db)
}
pub(super) async fn unique(
    tx: &mut Tx,
    kind: &str,
    name: &str,
    ns: &str,
) -> Result<(), FastApiError> {
    if lookup(tx, kind, name, ns, false).await?.is_some() {
        return Err(bad(format!(
            "Public {} '{name}' already exists in namespace '{ns}'",
            kind.to_lowercase()
        )));
    }
    Ok(())
}
pub(super) async fn load(tx: &mut Tx, kind: &str, id: i64) -> Result<KindRow, FastApiError> {
    tx.fetch_optional(
        format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {id} AND kinds.user_id = 0 \
                 AND kinds.kind = '{kind}' LIMIT 1"
        ),
        (),
    )
    .await
    .map_err(db)?
    .ok_or_else(|| {
        FastApiError::not_found(format!(
            "Public {} with id {id} not found",
            kind.to_lowercase()
        ))
    })
}
pub(super) async fn refresh_row(
    mut mysql: impl brz_mysql::MysqlExecutor,
    id: i64,
) -> Result<brz_mysql::MysqlRow, FastApiError> {
    mysql.fetch_one(
        format!(
            "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, kinds.json, \
         kinds.is_active, kinds.created_at, kinds.updated_at FROM kinds WHERE kinds.id = {id}"
        ),
        (),
    )
    .await
    .map_err(db)
}

pub(super) async fn invalidate(state: &TeamsState, kind: &str, id: i64, ns: &str, name: &str) {
    use brz_redis::Redis;
    if let Some(redis) = &state.redis
        && let Err(error) = redis
            .del_many(crate::create::keys(kind, id, 0, ns, name))
            .await
    {
        tracing::warn!(%error,"public Kind cache invalidation failed");
    }
}

pub(super) fn literal(value: &str) -> String {
    crate::sql_support::quote_sql_literal(value).replace('"', r#"\""#)
}

pub(super) async fn save(
    tx: &mut Tx,
    row: &KindRow,
    input: &Input<'_>,
    doc: Option<&Value>,
    force: bool,
) -> Result<(), FastApiError> {
    let mut changes = vec![];
    if let Some(name) = input.name.filter(|x| *x != row.name) {
        changes.push(format!("name={}", literal(name)));
    }
    if let Some(ns) = input.ns.filter(|x| *x != row.namespace) {
        changes.push(format!("namespace={}", literal(ns)));
    }
    if let Some(doc) = doc.filter(|x| force || **x != row.json.0) {
        changes.push(format!("json={}", literal(&python_json_value(doc))));
    }
    if let Some(v) = input.active.filter(|x| *x != (row.is_active != 0)) {
        changes.push(format!("is_active={}", u8::from(v)));
    }
    if !changes.is_empty() {
        tx.execute(
            format!(
                "UPDATE kinds SET {}, updated_at=now() WHERE kinds.id = {}",
                changes.join(", "),
                row.id
            ),
            (),
        )
        .await
        .map_err(db)?;
    }
    Ok(())
}
fn members(doc: &Value) -> Result<&[Value], FastApiError> {
    let Some(spec) = doc.get("spec") else {
        return Ok(&[]);
    };
    if !spec.is_object() {
        return Err(bad("Invalid team JSON: 'spec' must be an object"));
    }
    let Some(list) = spec.get("members") else {
        return Ok(&[]);
    };
    list.as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| bad("Invalid team JSON: 'spec.members' must be an array"))
}
pub(super) fn references(doc: &Value, name: &str, ns: &str) -> bool {
    members(doc).unwrap_or_default().iter().any(|m| {
        let r = &m["botRef"];
        r["name"] == name && r.get("namespace").map_or(ns == "default", |v| v == ns)
    })
}
async fn validate(tx: &mut Tx, doc: &Value) -> Result<(), FastApiError> {
    for member in members(doc)? {
        let r = &member["botRef"];
        let Some(name) = r["name"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let ns = r
            .get("namespace")
            .map_or("default", |v| v.as_str().unwrap_or("None"));
        if lookup(tx, "Bot", name, ns, true).await?.is_none() {
            return Err(bad(format!(
                "Bot '{ns}/{name}' is not a public resource. Please create it as a public bot first."
            )));
        }
    }
    Ok(())
}
#[brz_http_server::post("/api/admin/public-teams",group=teams)]
async fn create_public_team(
    #[inject(state)] state: &TeamsState,
    #[auth] _admin: AdminUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let input = parse(&body, "team_json", true)?;
    let name = input.name.unwrap();
    let ns = input.ns.unwrap_or("default");
    let doc = input.doc.unwrap();
    let value = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            unique(tx, "Team", name, ns).await?;
            validate(tx, doc).await?;
            let rows = [crate::create::NewKind {
                kind: "Team",
                name,
                document: doc.clone(),
            }];
            let ids = crate::create::flush(state, tx, 0, ns, &rows)
                .await
                .map_err(db)?;
            Ok(Completion::Commit(
                crate::admin_public_teams::refresh(tx, ids[0]).await?,
            ))
        },
        FastApiError::internal,
    )
    .await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&value).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}
#[brz_http_server::put("/api/admin/public-teams/:team_id",group=teams)]
async fn update_public_team(
    #[inject(state)] state: &TeamsState,
    #[auth] _admin: AdminUser,
    team_id: i64,
    body: Value,
) -> Result<Value, FastApiError> {
    let input = parse(&body, "team_json", false)?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = load(tx, "Team", team_id).await?;
            if let Some(name) = input.name.filter(|s| *s != row.name) {
                unique(
                    tx,
                    "Team",
                    name,
                    input.ns.filter(|s| !s.is_empty()).unwrap_or(&row.namespace),
                )
                .await?;
            }
            if let Some(doc) = input.doc {
                validate(tx, doc).await?;
            }
            save(tx, &row, &input, input.doc, false).await?;
            if input.name.is_some()
                || input.ns.is_some()
                || input.active.is_some()
                || input.doc.is_some()
            {
                invalidate(
                    state,
                    "Team",
                    team_id,
                    input.ns.unwrap_or(&row.namespace),
                    input.name.unwrap_or(&row.name),
                )
                .await;
            }
            Ok(Completion::Commit(
                crate::admin_public_teams::refresh(tx, team_id).await?,
            ))
        },
        FastApiError::internal,
    )
    .await
}
#[brz_http_server::delete("/api/admin/public-teams/:team_id",group=teams)]
async fn delete_public_team(
    #[inject(state)] state: &TeamsState,
    #[auth] _admin: AdminUser,
    team_id: i64,
) -> Result<Response, FastApiError> {
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = load(tx, "Team", team_id).await?;
            tx.execute(format!("DELETE FROM kinds WHERE kinds.id = {team_id}"), ())
                .await
                .map_err(db)?;
            invalidate(state, "Team", team_id, &row.namespace, &row.name).await;
            Ok(Completion::Commit(()))
        },
        FastApiError::internal,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}
#[test]
fn member_references_use_namespaces_and_validate_arrays() {
    let doc = json!({"spec":{"members":[null,{"botRef":{"name":"x"}}]}});
    assert!(references(&doc, "x", "default"));
    assert!(!references(&doc, "x", "other"));
    assert!(members(&json!({"spec":{"members":false}})).is_err());
    assert!(parse(&json!({"name":"t","team_json":doc}), "team_json", true).is_ok());
}
