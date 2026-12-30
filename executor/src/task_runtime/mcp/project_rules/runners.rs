// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Read the same project inventory and per-device native identities as the rule editor.
use super::*;
use std::collections::HashSet;

fn option(id: &str) -> Value {
    json!({"environment_id":id,"execution_policy":{"mode":"fixed","environment_id":id}})
}

pub(super) fn local(args: &Value) -> Result<Value, String> {
    // The project configuration boundary has verified this project's owning device.
    let device = args["space"]["device_id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("Missing local project device")?;
    if args.get("environment_id").is_some_and(|id| id != device) {
        return Err("The environment must match the local project's device_id".into());
    }
    Ok(json!({
        "items":[option(device)],
        "model_discovery":"If wework_control.list_models is available on this device, use a matching runtime, provider and model_id from its native catalog. Omit local_model_id and account details."
    }))
}

pub(super) async fn backend(
    context: &BackendToolContext<'_>,
    args: &Value,
) -> Result<Value, String> {
    let inventory =
        project_config::request(context, Method::GET, &["execution-environments"], None).await?;
    let schema = project_team::model_identity_schema();
    let requested = args["environment_id"].as_str();
    let mut items = environments(&inventory, requested, &schema)?;
    if let Some(id) = requested {
        // A catalog read can contact the device. Resolve project access before requesting it.
        let selected = items
            .first_mut()
            .ok_or("This project cannot use that environment")?;
        let catalog = project_config::execution_environment(context, id).await?;
        attach_models(selected, &catalog, args["runtime"].as_str(), &schema)?;
    }
    let mut result = json!({});
    result["items"] = Value::Array(items);
    Ok(result)
}

fn status(row: &Value) -> &'static str {
    match row["status"].as_str() {
        Some("online") => "online",
        Some("offline") => "offline",
        _ => "unknown",
    }
}

fn runtimes(values: &Value, schema: &Value) -> Value {
    let runtime = &schema["properties"]["runtime"];
    Value::Array(
        values
            .as_array()
            .into_iter()
            .flatten()
            .filter(|value| batch::validate(runtime, value).is_ok())
            .cloned()
            .collect(),
    )
}

fn environments(
    inventory: &Value,
    requested: Option<&str>,
    schema: &Value,
) -> Result<Vec<Value>, String> {
    let rows = inventory["items"]
        .as_array()
        .ok_or("Invalid project environment list")?;
    let mut result = Vec::new();
    for row in rows {
        if row["can_use"] != true {
            continue;
        }
        // Project inventory carries a numeric device_id. The catalog uses its decimal string.
        let Some(device) = row["device_id"].as_i64().filter(|id| *id > 0) else {
            continue;
        };
        let id = device.to_string();
        if requested.is_some_and(|target| target != id) {
            continue;
        }
        let mut item = option(&id);
        item["status"] = json!(status(row));
        item["runtimes"] = runtimes(&row["coding_tools"], schema);
        result.push(item);
    }
    Ok(result)
}

fn attach_models(
    item: &mut Value,
    catalog: &Value,
    runtime: Option<&str>,
    schema: &Value,
) -> Result<(), String> {
    let device = catalog
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["id"] == item["environment_id"])
        .filter(|row| row["project_authorized"] == true)
        .ok_or("The selected environment is unavailable to this project")?;
    let rows = device["models"]
        .as_array()
        .ok_or("Invalid native model list")?;
    item["status"] = json!(status(device));
    item["runtimes"] = runtimes(&device["runtimes"], schema);
    item["catalog_error"] = json!(!device["catalog_error"].is_null());
    item["models"] = native_models(rows, runtime, schema);
    Ok(())
}

fn native_models(rows: &[Value], runtime: Option<&str>, schema: &Value) -> Value {
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for row in rows {
        if runtime.is_some_and(|required| row["runtime"] != required)
            || !row["cloud_model"].is_null()
            || (!row["source"].is_null() && row["source"] != "native")
        {
            continue;
        }
        let (Some(kind), Some(provider), Some(id)) = (
            row["runtime"].as_str(),
            row["provider"].as_str(),
            row["model_id"].as_str(),
        ) else {
            continue;
        };
        if provider.trim().is_empty() || id.trim().is_empty() || !seen.insert((kind, provider, id))
        {
            continue;
        }
        let mut identity = json!({"runtime":kind,"provider":provider,"model_id":id});
        if row["source"] == "native" {
            identity["source"] = json!("native");
        }
        if batch::validate(schema, &identity).is_ok() {
            models.push(identity);
        }
    }
    Value::Array(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::Uri, routing::get, Json, Router};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    const ID: &str = "9007199254740993";

    async fn inventory() -> Json<Value> {
        Json(json!({"items":[
            {"device_id":5,"can_use":false,"status":"online"},
            {"device_id":6,"status":"online"},
            {"device_id":9007199254740993_i64,"id":ID,"device_key":"private-device",
             "owner_name":"private-owner","can_use":true,"status":"online",
             "coding_tools":["codex","private-tool"]},
        ]}))
    }

    fn catalog() -> Value {
        let model = json!({"runtime":"codex","provider":"test","model_id":"model-a",
            "source":null,"cloud_model":null,"local_model_id":"private-local",
            "is_default":true,"account_label":"private-account"});
        json!([
            {"id":"5","project_authorized":true,"models":[{"runtime":"codex","provider":"foreign","model_id":"other"}]},
            {"id":ID,"project_authorized":true,"device_key":"private-device","status":"offline",
             "catalog_error":"private-error","runtimes":["codex","acp"],"models":[
                model,model,
                {"runtime":"codex","provider":"test","model_id":"model-b","source":"native"},
                {"runtime":"codex","provider":null,"model_id":"bad"},
                {"runtime":"codex","provider":"test","model_id":"other","source":"cloud"},
                {"runtime":"acp","provider":"test","model_id":"other"}
             ]}
        ])
    }

    #[tokio::test]
    async fn catalog_is_queried_only_for_one_explicit_project_device() {
        let calls = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&calls);
        let app = Router::new()
            .route(
                "/api/v1/cloud-projects/42/execution-environments",
                get(inventory),
            )
            .route(
                "/api/v1/resources/execution-environments",
                get(move |uri: Uri| async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(
                        uri.query().unwrap(),
                        format!("project_id=42&device_id={ID}")
                    );
                    Json(catalog())
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let context = BackendToolContext {
            backend_url: &url,
            auth_token: "unit-token",
            project_id: "42",
            grant: None,
            collaboration_dispatcher: None,
            comment_origin: None,
        };
        let mut args = json!({"space":{"project_store":"backend","space_id":"42"}});
        let inventory = backend(&context, &args).await.unwrap();
        assert_eq!(
            inventory,
            json!({"items":[{
                "environment_id":ID,"execution_policy":{"mode":"fixed","environment_id":ID},
                "status":"online","runtimes":["codex"]
            }]})
        );
        args["environment_id"] = json!("5");
        assert!(backend(&context, &args).await.is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        args["environment_id"] = json!(ID);
        args["runtime"] = json!("codex");
        let result = backend(&context, &args).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            result,
            json!({"items":[{
                "environment_id":ID,"execution_policy":{"mode":"fixed","environment_id":ID},
                "status":"offline","catalog_error":true,"runtimes":["codex","acp"],
                "models":[{"runtime":"codex","provider":"test","model_id":"model-a"},
                          {"runtime":"codex","provider":"test","model_id":"model-b","source":"native"}]
            }]})
        );
        server.abort();
    }

    #[test]
    fn revoked_or_mismatched_catalog_and_cross_device_local_selections_fail_closed() {
        let schema = project_team::model_identity_schema();
        let mut response = catalog();
        response[1]["project_authorized"] = json!(false);
        assert!(attach_models(&mut option(ID), &response, None, &schema).is_err());
        assert!(attach_models(&mut option("7"), &response, None, &schema).is_err());
        let mut args = json!({"space":{"project_store":"local","device_id":"local-1"}});
        let result = local(&args).unwrap();
        assert_eq!(
            result["items"][0]["execution_policy"],
            json!({"mode":"fixed","environment_id":"local-1"})
        );
        args["environment_id"] = json!("device:local-1");
        assert!(local(&args).is_err());
    }
}
