// SPDX-License-Identifier: Apache-2.0
use super::{
    FastApiError, KIND_COLUMNS, KindRow, ResourceLibraryState, TemplateItem, TemplateResources,
    internal, prepare, to_response, unhandled, validate_subscription,
};
use brz_http_server::StatusCode;
use brz_mysql::{MysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::auth::AdminUser;
use wegent_python_compat::json_compat::python_json_value;

fn validate_binding(config: &Value) -> Result<(), FastApiError> {
    let bad = |s: &str| {
        FastApiError::detail(
            StatusCode::BAD_REQUEST,
            format!("Template bot agentConfig {s}"),
        )
    };
    if config.is_null() {
        return Ok(());
    }
    let obj = config
        .as_object()
        .ok_or_else(|| bad("must be a JSON object"))?;
    if obj.is_empty() {
        return Ok(());
    }
    if obj.contains_key("namespace") {
        return Err(bad(
            "must use bind_model_namespace; legacy namespace is not allowed",
        ));
    }
    let mut unsupported = obj
        .keys()
        .filter(|k| {
            !matches!(
                k.as_str(),
                "bind_model" | "bind_model_type" | "bind_model_namespace"
            )
        })
        .collect::<Vec<_>>();
    if !unsupported.is_empty() {
        unsupported.sort();
        let keys = unsupported
            .into_iter()
            .map(|x| format!("'{}'", x.replace('\\', "\\\\").replace('\'', "\\'")))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(bad(&format!(
            "only supports bind_model, bind_model_type, and bind_model_namespace; unsupported keys: [{keys}]"
        )));
    }
    let blank = |key: &str| config[key].as_str().is_none_or(|s| s.trim().is_empty());
    if blank("bind_model") {
        return Err(bad("must provide a non-empty bind_model"));
    }
    if !config["bind_model_type"].is_null()
        && !matches!(
            config["bind_model_type"].as_str(),
            Some("public" | "user" | "group")
        )
    {
        return Err(bad("bind_model_type must be one of public, user, or group"));
    }
    if !config["bind_model_namespace"].is_null() && blank("bind_model_namespace") {
        return Err(bad(
            "bind_model_namespace must be a non-empty string when provided",
        ));
    }
    Ok(())
}
fn parse(body: Value) -> Result<Value, FastApiError> {
    let invalid = |field: &str| {
        FastApiError::request_validation([
            json!({"type":"value_error","loc":["body",field],"msg":"Invalid template field","input":body[field]}),
        ])
    };
    let mut patch = json!({});
    for field in [
        "displayName",
        "description",
        "category",
        "tags",
        "icon",
        "resources",
    ] {
        let v = &body[field];
        if v.is_null() {
            continue;
        }
        patch[field] = match field {
            "resources" => {
                let resources: TemplateResources =
                    serde_json::from_value(v.clone()).map_err(|_| invalid(field))?;
                validate_subscription(&resources).map_err(|_| invalid(field))?;
                serde_json::to_value(resources).map_err(|_| unhandled())?
            }
            "tags" if v.as_array().is_some_and(|a| a.iter().all(Value::is_string)) => v.clone(),
            "tags" => return Err(invalid(field)),
            _ => {
                let s = v.as_str().ok_or_else(|| invalid(field))?;
                if field == "displayName" && !(1..=100).contains(&s.chars().count())
                    || field == "description" && s.chars().count() > 500
                {
                    return Err(invalid(field));
                }
                v.clone()
            }
        };
    }
    Ok(patch)
}
#[brz_http_server::put("/api/admin/templates/:template_id")]
async fn update_template(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] _admin: AdminUser,
    template_id: i64,
    body: Value,
) -> Result<TemplateItem, FastApiError> {
    if template_id < 1 {
        return Err(FastApiError::request_validation([
            json!({"type":"greater_than_equal","loc":["path","template_id"],"msg":"Input should be greater than or equal to 1","input":template_id.to_string(),"ctx":{"ge":1}}),
        ]));
    }
    let patch = parse(body)?;
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            let missing = || FastApiError::not_found("Template not found");
            let row: KindRow = tx
                .fetch_optional(
                    format!(
                        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {template_id} AND \
                 kinds.kind = 'Template' AND kinds.user_id = 0 AND kinds.namespace = 'system' \
                 AND kinds.is_active = true LIMIT 1"
                    ),
                    (),
                )
                .await
                .map_err(internal)?
                .ok_or_else(missing)?;
            let original = row.json.0.to_value();
            if original["spec"]["category"] == "collaboration" {
                return Err(missing());
            }
            if patch["category"] == "collaboration" {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "Use the collaboration template API",
                ));
            }
            validate_binding(&patch["resources"]["bot"]["agentConfig"])?;
            let mut doc = original.clone();
            if !doc.is_object() {
                return Err(unhandled());
            }
            if doc.get("spec").is_none() {
                doc["spec"] = json!({})
            }
            doc["spec"]
                .as_object_mut()
                .ok_or_else(unhandled)?
                .extend(patch.as_object().unwrap().clone());
            if doc != original {
                tx.execute(
                    format!(
                        "UPDATE kinds SET json=?, updated_at=now() WHERE kinds.id = {template_id}"
                    ),
                    (python_json_value(&doc),),
                )
                .await
                .map_err(internal)?;
            }
            Ok(Completion::Commit(()))
        },
        unhandled,
    )
    .await?;
    // ORM refresh returns the original column names, unlike the initial lookup.
    let row: MysqlRow = state.mysql.fetch_one(
        format!("SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, \
                 kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at FROM kinds WHERE kinds.id = {template_id}"),
        (),
    ).await.map_err(internal)?;
    let prepared = prepare(KindRow {
        id: row.get_required("id").map_err(internal)?,
        name: row.get_required("name").map_err(internal)?,
        json: row.get_required("json").map_err(internal)?,
        created_at: row.get_required("created_at").map_err(internal)?,
        updated_at: row.get_required("updated_at").map_err(internal)?,
    })?;
    to_response(&prepared.row, &prepared.spec)
}
#[test]
fn template_bindings_require_canonical_names() {
    assert!(validate_binding(&json!({"namespace":"default","bind_model":"a"})).is_err());
    assert!(
        validate_binding(
            &json!({"bind_model":"a","bind_model_type":"group","bind_model_namespace":"test"})
        )
        .is_ok()
    );
    assert!(validate_binding(&json!({"bind_model":"a","other":1})).is_err());
    assert_eq!(
        parse(json!({"displayName":null,"icon":"a","ignored":true})).unwrap(),
        json!({"icon":"a"})
    );
}
