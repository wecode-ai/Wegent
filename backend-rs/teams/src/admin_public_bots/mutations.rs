// SPDX-License-Identifier: Apache-2.0
use super::{FastApiError, KIND_COLUMNS, KindRow, PublicBotItem, TeamsState, expand};
use crate::{
    admin_public_kinds::{
        bad, db, invalid, invalidate, literal, load, lookup, parse, references, refresh_row, save,
        unique,
    },
    auth::AdminUser,
    bots::{document, dump},
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{MysqlTransaction, MysqlTransactionService as Tx};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_python_compat::json_compat::python_json_value;
use wegent_resource_store::kind_rows::KindRow as Resource;

fn category(row: &Resource) -> String {
    let spec = &row.json.0["spec"];
    spec["modelType"]
        .as_str()
        .or_else(|| spec["modelConfig"]["modelType"].as_str())
        .unwrap_or("llm")
        .trim()
        .to_lowercase()
}
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}
async fn validate(tx: &mut Tx, doc: &Value) -> Result<(), FastApiError> {
    let Some(spec) = doc.get("spec") else {
        return Ok(());
    };
    if !spec.is_object() {
        return Err(bad("Invalid bot JSON: 'spec' must be an object"));
    }
    let mut video = false;
    for (key, kind) in [
        ("ghostRef", "Ghost"),
        ("shellRef", "Shell"),
        ("modelRef", "Model"),
        ("secondaryModelRef", "Model"),
    ] {
        let r = &spec[key];
        if !truthy(r) {
            continue;
        }
        if !r.is_object() {
            return Err(bad(format!(
                "Invalid bot JSON: 'spec.{key}' must be an object"
            )));
        }
        let Some(name) = r["name"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let ns = r
            .get("namespace")
            .map_or("default", |v| v.as_str().unwrap_or("None"));
        let row=lookup(tx,kind,name,ns,true).await?.ok_or_else(||bad(format!("{kind} '{ns}/{name}' is not a public resource. Please create it as a public {} first.",kind.to_lowercase())))?;
        if key == "modelRef" {
            video = category(&row) == "video"
        }
        if key == "secondaryModelRef" && category(&row) != "llm" {
            return Err(bad(
                "Invalid bot JSON: 'spec.secondaryModelRef' must reference an LLM model",
            ));
        }
    }
    if video && !truthy(&spec["secondaryModelRef"]) {
        return Err(bad(
            "Invalid bot JSON: video Bots require 'spec.secondaryModelRef' to reference an LLM model",
        ));
    }
    Ok(())
}
const GHOST_FIELDS: [(&str, &str); 7] = [
    ("system_prompt", "systemPrompt"),
    ("mcp_servers", "mcpServers"),
    ("skills", "skills"),
    ("skill_refs", "skill_refs"),
    ("preload_skills", "preload_skills"),
    ("preload_skill_refs", "preload_skill_refs"),
    ("default_knowledge_base_refs", "defaultKnowledgeBaseRefs"),
];
fn prepare(body: &mut Value) -> Result<(), FastApiError> {
    for key in [
        "shell_name",
        "system_prompt",
        "secondary_model_name",
        "secondary_model_namespace",
    ] {
        if !body[key].is_null() && !body[key].is_string() {
            return Err(invalid(key));
        }
    }
    for key in ["skills", "preload_skills", "default_knowledge_base_refs"] {
        if !body[key].is_null()
            && body[key].as_array().is_none_or(|a| {
                !a.iter().all(if key == "default_knowledge_base_refs" {
                    Value::is_object
                } else {
                    Value::is_string
                })
            })
        {
            return Err(invalid(key));
        }
    }
    for key in [
        "agent_config",
        "mcp_servers",
        "skill_refs",
        "preload_skill_refs",
    ] {
        if body[key].is_null() {
            continue;
        }
        let map = body[key].as_object_mut().ok_or_else(|| invalid(key))?;
        if !key.ends_with("skill_refs") {
            continue;
        }
        for v in map.values_mut() {
            if !v["skill_id"].is_i64() {
                return Err(invalid(key));
            }
            let mut normalized = json!({"skill_id":v["skill_id"],"namespace":v["namespace"].as_str().unwrap_or("default"),"is_public":v["is_public"].as_bool().unwrap_or(false),"content_hash":v["content_hash"]});
            if !v["bind_shells"].is_null() {
                normalized["bind_shells"] = v["bind_shells"].clone()
            }
            *v = normalized;
        }
    }
    Ok(())
}
fn ghost_spec(body: &Value, partial: bool, new: bool) -> Value {
    let mut changes = json!({});
    for (field, key) in GHOST_FIELDS {
        let v = &body[field];
        if partial && v.is_null() {
            continue;
        }
        if truthy(v) {
            changes[key] = v.clone()
        } else if key == "systemPrompt" {
            changes[key] = json!("")
        } else if key == "mcpServers" {
            changes[key] = json!({})
        } else if !new {
            changes[key] = if key.ends_with("skill_refs") {
                Value::Null
            } else {
                json!([])
            }
        }
    }
    changes
}
#[derive(Default)]
struct PendingKinds {
    inserts: Vec<(&'static str, String, Value)>,
    updates: Vec<(Resource, String)>,
}

impl PendingKinds {
    async fn invalidate_updates(&self, state: &TeamsState) {
        for (row, _) in &self.updates {
            invalidate(state, &row.kind, row.id, &row.namespace, &row.name).await;
        }
    }
    async fn flush(
        &mut self,
        state: &TeamsState,
        tx: &mut Tx,
        ns: &str,
    ) -> Result<Option<i64>, FastApiError> {
        for (row, payload) in &self.updates {
            tx.execute(
                format!(
                    "UPDATE kinds SET json={}, updated_at=now() WHERE kinds.id = {}",
                    literal(payload),
                    row.id
                ),
                (),
            )
            .await
            .map_err(db)?;
        }
        let rows = self
            .inserts
            .iter_mut()
            .map(|(kind, name, doc)| crate::create::NewKind {
                kind,
                name,
                document: doc.take(),
            })
            .collect::<Vec<_>>();
        Ok(crate::create::flush(state, tx, 0, ns, &rows)
            .await
            .map_err(db)?
            .last()
            .copied())
    }
}

async fn ghost(
    tx: &mut Tx,
    pending: &mut PendingKinds,
    body: &Value,
    name: &str,
    ns: &str,
    old: Option<&Value>,
) -> Result<String, FastApiError> {
    let generated = format!("{name}-ghost");
    let mut target = old
        .and_then(|s| s["ghostRef"]["name"].as_str())
        .unwrap_or(&generated);
    if old.is_some() && !GHOST_FIELDS.iter().any(|(key, _)| !body[*key].is_null()) {
        return Ok(target.into());
    }
    let mut existing = lookup(tx, "Ghost", target, ns, false).await?;
    let partial = old.is_some() && existing.is_some();
    if old.is_some() && existing.is_none() {
        target = &generated;
        existing = lookup(tx, "Ghost", target, ns, false).await?;
    }
    let changes = ghost_spec(body, partial, existing.is_none());
    if let Some(mut row) = existing {
        row.json.0["spec"]
            .as_object_mut()
            .ok_or_else(FastApiError::internal)?
            .extend(changes.as_object().unwrap().clone());
        let payload = dump(&row.json.0, false);
        pending.updates.push((row, payload));
    } else {
        pending.inserts.push((
            "Ghost",
            target.to_owned(),
            document("Ghost", target, ns, changes),
        ));
    }
    Ok(target.into())
}
fn predefined(config: &Value) -> bool {
    config["bind_model"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
        && config.as_object().is_some_and(|o| {
            o.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "bind_model" | "bind_model_type" | "bind_model_namespace"
                )
            })
        })
}
async fn check_model(
    tx: &mut Tx,
    name: &str,
    ns: &str,
    secondary: bool,
) -> Result<(), FastApiError> {
    let row = lookup(tx, "Model", name, ns, true)
        .await?
        .ok_or_else(|| bad(format!("Model '{ns}/{name}' is not a public resource.")))?;
    if secondary && category(&row) != "llm" {
        return Err(bad("The secondary planning model must be an LLM."));
    }
    Ok(())
}
async fn custom_model(
    tx: &mut Tx,
    pending: &mut PendingKinds,
    name: &str,
    ns: &str,
    mut config: Value,
) -> Result<String, FastApiError> {
    let model = format!("{name}-model");
    let protocol = config.as_object_mut().unwrap().remove("protocol");
    let patch = json!({"modelConfig":config,"isCustomConfig":true,"protocol":protocol});
    if let Some(mut row) = lookup(tx, "Model", &model, ns, false).await? {
        let spec = row.json.0["spec"]
            .as_object_mut()
            .ok_or_else(FastApiError::internal)?;
        spec.extend(patch.as_object().unwrap().clone());
        spec.entry("isVisible").or_insert(json!(true));
        spec.entry("modelType").or_insert(json!("llm"));
        let payload = python_json_value(&row.json.0);
        pending.updates.push((row, payload));
    } else {
        pending.inserts.push((
            "Model",
            model.to_owned(),
            document("Model", &model, ns, patch),
        ));
    }
    Ok(model)
}
async fn form(
    tx: &mut Tx,
    pending: &mut PendingKinds,
    body: &Value,
    name: &str,
    ns: &str,
    old: Option<&Value>,
) -> Result<Value, FastApiError> {
    let previous = old.unwrap_or(&Value::Null);
    let shell = if let Some(shell) = body["shell_name"].as_str().filter(|s| !s.is_empty()) {
        let row: Option<Resource> = tx
            .fetch_optional(
                format!(
                    "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = \
                 'Shell' AND kinds.name = ? AND kinds.is_active = true LIMIT 1"
                ),
                (shell,),
            )
            .await
            .map_err(db)?;
        let extra = if old.is_none() {
            " Please create it as a public shell first."
        } else {
            ""
        };
        let row =
            row.ok_or_else(|| bad(format!("Shell '{shell}' is not a public resource.{extra}")))?;
        json!({"name":shell,"namespace":row.namespace})
    } else if old.is_some() {
        json!({"name":previous["shellRef"]["name"],"namespace":previous["shellRef"]["namespace"].as_str().unwrap_or("default")})
    } else {
        return Err(bad(
            "Either 'json' (bot_json) or 'shell_name' must be provided",
        ));
    };
    let ghost = ghost(tx, pending, body, name, ns, old).await?;
    let mut spec = json!({"ghostRef":{"name":ghost,"namespace":ns},"shellRef":shell});
    let config = &body["agent_config"];
    if predefined(config) {
        let model = config["bind_model"].as_str().unwrap();
        let scope = config["bind_model_namespace"].as_str().unwrap_or("default");
        check_model(tx, model, scope, false).await?;
        spec["modelRef"] = json!({"name":model,"namespace":scope});
    } else if truthy(config) {
        let model = custom_model(tx, pending, name, ns, config.clone()).await?;
        spec["modelRef"] = json!({"name":model,"namespace":ns});
    } else if config.is_null() && truthy(&previous["modelRef"]["name"]) {
        spec["modelRef"] = json!({"name":previous["modelRef"]["name"],"namespace":previous["modelRef"]["namespace"].as_str().unwrap_or(ns)});
    }
    let (secondary, scope) = if body.get("secondary_model_name").is_some() {
        (
            body["secondary_model_name"].as_str(),
            body["secondary_model_namespace"]
                .as_str()
                .filter(|s| !s.is_empty()),
        )
    } else {
        (
            previous["secondaryModelRef"]["name"].as_str(),
            previous["secondaryModelRef"]["namespace"].as_str(),
        )
    };
    if let Some(model) = secondary.filter(|s| !s.is_empty()) {
        let scope = scope.unwrap_or("default");
        check_model(tx, model, scope, true).await?;
        spec["secondaryModelRef"] = json!({"name":model,"namespace":scope});
    }
    Ok(document("Bot", name, ns, spec))
}
async fn refresh(mysql: impl brz_mysql::MysqlExecutor, id: i64) -> Result<KindRow, FastApiError> {
    let raw = refresh_row(mysql, id).await?;
    let row = KindRow {
        id: raw.get_required("id").map_err(db)?,
        name: raw.get_required("name").map_err(db)?,
        namespace: raw.get_required("namespace").map_err(db)?,
        json: raw.get_required("json").map_err(db)?,
        is_active: raw.get_required("is_active").map_err(db)?,
        created_at: raw.get_required("created_at").map_err(db)?,
        updated_at: raw.get_required("updated_at").map_err(db)?,
    };
    Ok(row)
}
#[brz_http_server::post("/api/admin/public-bots",group=teams)]
async fn create_public_bot(
    #[inject(state)] state: &TeamsState,
    #[auth] _admin: AdminUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let mut body = body;
    prepare(&mut body)?;
    let input = parse(&body, "bot_json", true)?;
    let name = input.name.unwrap();
    let ns = input.ns.unwrap_or("default");
    let row = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            unique(tx, "Bot", name, ns).await?;
            let mut pending = PendingKinds::default();
            let doc = if let Some(doc) = input.doc.filter(|v| truthy(v)) {
                validate(tx, doc).await?;
                doc.clone()
            } else {
                form(tx, &mut pending, &body, name, ns, None).await?
            };
            pending.inserts.push(("Bot", name.to_owned(), doc));
            let id = pending
                .flush(state, tx, ns)
                .await?
                .ok_or_else(FastApiError::internal)?;
            pending.invalidate_updates(state).await;
            Ok(Completion::Commit(refresh(tx, id).await?))
        },
        FastApiError::internal,
    )
    .await?;
    let item = expand(state, &row).await?;
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&item).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}
#[brz_http_server::put("/api/admin/public-bots/:bot_id",group=teams)]
async fn update_public_bot(
    #[inject(state)] state: &TeamsState,
    #[auth] _admin: AdminUser,
    bot_id: i64,
    body: Value,
) -> Result<PublicBotItem, FastApiError> {
    let mut body = body;
    prepare(&mut body)?;
    let input = parse(&body, "bot_json", false)?;
    let row = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = load(tx, "Bot", bot_id).await?;
            let name = input.name.unwrap_or(&row.name);
            let ns = input.ns.filter(|s| !s.is_empty()).unwrap_or(&row.namespace);
            if name != row.name {
                unique(tx, "Bot", name, ns).await?
            }
            let mut pending = PendingKinds::default();
            if let Some(doc) = input.doc.filter(|v| truthy(v)) {
                validate(tx, doc).await?;
                save(tx, &row, &input, Some(doc), false).await?;
            } else if GHOST_FIELDS.iter().any(|(k, _)| !body[*k].is_null())
                || !body["shell_name"].is_null()
                || !body["agent_config"].is_null()
                || body.get("secondary_model_name").is_some()
            {
                let doc =
                    form(tx, &mut pending, &body, name, ns, Some(&row.json.0["spec"])).await?;
                pending.flush(state, tx, ns).await?;
                save(tx, &row, &input, Some(&doc), true).await?;
            } else {
                save(tx, &row, &input, None, false).await?;
            }
            pending.invalidate_updates(state).await;
            invalidate(state, "Bot", bot_id, ns, name).await;
            Ok(Completion::Commit(refresh(tx, bot_id).await?))
        },
        FastApiError::internal,
    )
    .await?;
    expand(state, &row).await
}
#[brz_http_server::delete("/api/admin/public-bots/:bot_id",group=teams)]
async fn delete_public_bot(
    #[inject(state)] state: &TeamsState,
    #[auth] _admin: AdminUser,
    bot_id: i64,
) -> Result<Response, FastApiError> {
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let row = load(tx, "Bot", bot_id).await?;
            let teams: Vec<Resource> = tx
                .fetch_all(
                    format!(
                        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = \
                 'Team'"
                    ),
                    (),
                )
                .await
                .map_err(db)?;
            let names = teams
                .into_iter()
                .filter(|t| references(&t.json.0, &row.name, &row.namespace))
                .map(|t| t.name)
                .collect::<Vec<_>>();
            if !names.is_empty() {
                return Err(bad(format!(
                    "Cannot delete bot '{}' because it is referenced by public teams: {}",
                    row.name,
                    names.join(", ")
                )));
            }
            tx.execute(format!("DELETE FROM kinds WHERE kinds.id = {bot_id}"), ())
                .await
                .map_err(db)?;
            invalidate(state, "Bot", bot_id, &row.namespace, &row.name).await;
            Ok(Completion::Commit(()))
        },
        FastApiError::internal,
    )
    .await?;
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}
#[test]
fn ghost_partial_updates_preserve_unspecified_fields_and_clear_empty_refs() {
    assert_eq!(
        ghost_spec(&json!({"skills":[],"skill_refs":{}}), true, false),
        json!({"skills":[],"skill_refs":null})
    );
    assert_eq!(
        ghost_spec(&json!({}), false, true),
        json!({"systemPrompt":"","mcpServers":{}})
    );
    assert!(predefined(
        &json!({"bind_model":"x","bind_model_namespace":"n"})
    ));
    assert!(!predefined(&json!({"bind_model":"x","protocol":"p"})));
}
