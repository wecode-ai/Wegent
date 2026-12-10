use super::*;
use crate::runtime_work::handler::acp_providers::model_index::{ModelPage, PAGE_SIZE};
use crate::workbench_control::read_budget::ReadBudget;
use std::time::Duration;

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn control_assert_device_available(
        &self,
        context: &ControlContext,
        device: &str,
    ) -> Result<(), AppIpcError> {
        if device == self.device_id {
            return Ok(());
        }
        let response = self
            .control_http(context, reqwest::Method::GET, "/devices", None)
            .await?;
        let items = response["items"]
            .as_array()
            .ok_or_else(|| invalid_response("Invalid Wework device list"))?;
        let target = items.iter().find(|item| {
            [
                item["device_id"].as_str(),
                item["app_device_id"].as_str(),
                item["runtime_instance_id"].as_str(),
            ]
            .into_iter()
            .flatten()
            .any(|candidate| candidate == device)
        });
        let Some(target) = target else {
            return Err(AppIpcError::new(
                "device_not_found",
                format!("Device {device} is not available to this account"),
            ));
        };
        if !is_online(&target["status"]) {
            return Err(AppIpcError::new(
                "device_offline",
                format!("Device {device} is offline"),
            ));
        }
        Ok(())
    }

    pub(in crate::runtime_work::handler) async fn control_list_devices(
        &self,
        context: &ControlContext,
    ) -> Result<Value, AppIpcError> {
        let response = ReadBudget::catalog()
            .read(
                &self.device_id,
                "devices.list",
                self.control_http(context, reqwest::Method::GET, "/devices", None),
            )
            .await?;
        let items = response["items"]
            .as_array()
            .ok_or_else(|| invalid_response("Invalid Wework device list"))?;
        let mut devices = items
            .iter()
            .filter_map(|device| device_summary(device, &self.device_id))
            .collect::<Vec<_>>();
        devices.sort_by(|left, right| {
            let left_rank = (!is_true(&left["current"]), !is_online(&left["status"]));
            let right_rank = (!is_true(&right["current"]), !is_online(&right["status"]));
            left_rank.cmp(&right_rank).then_with(|| {
                left["name"]
                    .as_str()
                    .unwrap_or_default()
                    .cmp(right["name"].as_str().unwrap_or_default())
            })
        });
        Ok(json!({"items":devices,"total":devices.len()}))
    }

    pub(in crate::runtime_work::handler) fn control_list_projects(
        &self,
        args: &Value,
        local_only: bool,
    ) -> Result<Value, AppIpcError> {
        let query = args["query"]
            .as_str()
            .map(str::to_lowercase)
            .filter(|value| !value.is_empty());
        let index = CodexGlobalProjectIndex::load();
        let mut items = index
            .projects()
            .iter()
            .filter(|project| {
                query.as_ref().is_none_or(|query| {
                    project.key.to_lowercase().contains(query)
                        || project.name.to_lowercase().contains(query)
                        || project.workspace_path.to_lowercase().contains(query)
                }) && (!local_only
                    || crate::runtime_work::handler::stand_in_workspace::is_stand_in_local_project(
                        project,
                    ))
            })
            .map(|project| {
                json!({
                    "key":project.key,
                    "name":project.name,
                    "workspace_path":project.workspace_path,
                    "roots":project.roots,
                    "active":project.active
                })
            })
            .collect::<Vec<_>>();
        items.sort_by(|left, right| {
            (
                !is_true(&left["active"]),
                left["name"].as_str().unwrap_or_default(),
            )
                .cmp(&(
                    !is_true(&right["active"]),
                    right["name"].as_str().unwrap_or_default(),
                ))
        });
        Ok(json!({"items":items,"total":items.len()}))
    }

    pub(super) async fn control_list_devices_filtered(
        &self,
        context: &ControlContext,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let mut result = self.control_list_devices(context).await?;
        let items = result["items"]
            .as_array_mut()
            .expect("validated device catalog");
        items.retain(|device| {
            args["status"].as_array().map_or_else(
                || device["status"] == "online",
                |states| states.contains(&device["status"]),
            ) && args["device_type"]
                .as_str()
                .is_none_or(|value| device["device_type"] == value)
                && args["name"]
                    .as_str()
                    .is_none_or(|value| device["name"] == value)
        });
        result["total"] = json!(items.len());
        Ok(result)
    }

    pub(super) async fn control_list_device_projects(
        &self,
        context: &ControlContext,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let device = args["device_id"].as_str().unwrap_or(&self.device_id);
        let catalog = if device == self.device_id {
            self.control_list_projects(&json!({}), false)?
        } else {
            let budget = ReadBudget::catalog();
            let reader = self.control_runtime_reader(context, budget).await?;
            let result = reader
                .request(device, "runtime.runner.catalog", json!({"codeProjects":{}}))
                .await;
            reader.close().await;
            result?
        };
        project_page(catalog, args)
    }

    pub(super) async fn control_device_models(
        &self,
        context: &ControlContext,
        device: &str,
    ) -> Result<Value, AppIpcError> {
        if device == self.device_id {
            return self.runner_catalog().await;
        }
        let reader = self
            .control_runtime_reader(context, ReadBudget::new(Duration::from_secs(20)))
            .await?;
        let result = reader
            .request(device, "runtime.runner.catalog", json!({}))
            .await;
        reader.close().await;
        result
    }

    pub(super) async fn control_default_model_selection(
        &self,
        context: &ControlContext,
        device: &str,
        runtime: &str,
        provider: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let model = if runtime == "acp" {
            let mut models = self
                .control_acp_model_lookup(context, device, json!({"default":true,"provider":provider}))
                .await?.models.into_iter();
            models.next().filter(|_| models.next().is_none())
        } else {
            let catalog = if device == self.device_id {
                json!({"models": self.built_in_runtime_models(runtime).await})
            } else {
                self.control_device_models(context, device).await?
            };
            default_runner_model(&catalog, runtime, None).cloned()
        }
            .ok_or_else(|| {
                AppIpcError::new(
                    "model_configuration_required",
                    format!(
                        "Device {device} has no unique {runtime} default; use resolve_model to choose an execution tool and model"
                    ),
                )
            })?;
        let model_id = model["model_id"]
            .as_str()
            .or_else(|| model["local_model_id"].as_str())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                AppIpcError::new(
                    "model_configuration_required",
                    format!("Device {device} returned an invalid default model"),
                )
            })?;
        let options = native_model_selection_options(&model, model_id).ok_or_else(|| {
            AppIpcError::new(
                "model_configuration_required",
                "Device returned an invalid execution tool instance",
            )
        })?;
        Ok(json!({
            "modelName":model_id,
            "modelType":"runtime",
            "options":options
        }))
    }

    pub(in crate::runtime_work::handler) async fn control_resolve_model(
        &self,
        context: &ControlContext,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let name = args["name"].as_str().unwrap();
        let device = args["device_id"].as_str().unwrap_or(&self.device_id);
        let runtime = args["runtime"].as_str();
        let provider = args["provider"].as_str();
        let mut candidates = Vec::new();
        let mut failures = Vec::new();

        let cursor = args["cursor"].as_str();
        if runtime == Some("acp") {
            let page = self
                .control_acp_model_lookup(
                    context,
                    device,
                    json!({"name":name,"provider":provider,"paged":true,"cursor":cursor}),
                )
                .await?;
            collect_runtime_candidates(&json!({"models":page.models}), runtime, &mut candidates);
            let is_partial = cursor.is_some() || page.next_cursor.is_some();
            let mut resolved = model_resolution(device, name, candidates, is_partial);
            resolved["next_cursor"] = json!(page.next_cursor);
            return Ok(resolved);
        }
        if cursor.is_some() {
            return Err(AppIpcError::new(
                "bad_request",
                "Model search cursors require the ACP runtime",
            ));
        }

        let catalog = match runtime {
            Some(runtime) if device == self.device_id => Ok(json!({
                "models": self.built_in_runtime_models(runtime).await
            })),
            _ => self.control_device_models(context, device).await,
        };
        match catalog {
            Ok(catalog) => {
                collect_runtime_candidates(&catalog, runtime, &mut candidates);
                if device == self.device_id {
                    collect_configured_candidates(
                        &self.creation_profile_catalog(),
                        runtime,
                        &mut candidates,
                    );
                }
            }
            Err(error) => failures.push(error),
        }

        let restrict_candidates = |candidates: &mut Vec<Value>| {
            candidates.retain(|candidate| {
                runtime.is_none_or(|runtime| candidate["runtime"] == runtime)
                    && provider.is_none_or(|provider| candidate["provider"] == provider)
            });
        };
        restrict_candidates(&mut candidates);
        let mut matched = match_model_candidates(&candidates, name);
        let exact_unique = matched.len() == 1 && candidate_matches(&matched[0], name, true);
        if !exact_unique {
            match self
            .control_http(
                context,
                reqwest::Method::GET,
                "/models/unified?scope=all&include_config=false&model_category_type=llm&client_origin=wework",
                None,
            )
            .await
            {
                Ok(response) => collect_cloud_candidates(&response, runtime, &mut candidates),
                Err(error) => failures.push(error),
            }
            restrict_candidates(&mut candidates);
            matched = match_model_candidates(&candidates, name);
        }

        if matched.is_empty() && !failures.is_empty() {
            return Err(failures.remove(0));
        }
        Ok(model_resolution(device, name, matched, false))
    }

    async fn control_acp_model_lookup(
        &self,
        context: &ControlContext,
        device: &str,
        mut lookup: Value,
    ) -> Result<ModelPage, AppIpcError> {
        if device == self.device_id {
            return self.acp_runner_model_lookup(lookup).await;
        }
        let requested_page = lookup["paged"] == true;
        let cursor = lookup["cursor"].as_str().map(str::to_owned);
        let legacy_cursor = cursor
            .as_deref()
            .is_some_and(|cursor| cursor.starts_with("legacy:"));
        if legacy_cursor {
            lookup["paged"] = json!(false);
            lookup["cursor"] = Value::Null;
        }
        let reader = self
            .control_runtime_reader(context, ReadBudget::catalog())
            .await?;
        let response = reader
            .request(
                device,
                "runtime.runner.catalog",
                json!({"acpLookup":lookup}),
            )
            .await;
        reader.close().await;
        let response = response?;
        let provider = lookup["provider"].as_str();
        if response["acpLookup"] == true && response["paged"] == true {
            let page: ModelPage = serde_json::from_value(response)
                .map_err(|_| invalid_response("Invalid ACP model page"))?;
            if !requested_page
                || page.models.len() > PAGE_SIZE
                || page.models.iter().any(|model| {
                    model["runtime"] != "acp" || provider.is_some_and(|id| model["provider"] != id)
                })
            {
                return Err(invalid_response(
                    "ACP model page did not match the requested search",
                ));
            }
            return Ok(page);
        }
        if cursor.is_some() && !legacy_cursor {
            return Err(AppIpcError::new(
                "configuration_changed",
                "ACP model search changed. Start the search again.",
            ));
        }
        let name = lookup["name"].as_str().unwrap_or_default();
        let models = if response["acpLookup"] == true {
            let models: Vec<Value> = serde_json::from_value(response["models"].clone())
                .map_err(|_| invalid_response("Invalid ACP model lookup response"))?;
            models
                .into_iter()
                .filter(|model| provider.is_none_or(|provider| model["provider"] == provider))
                .collect()
        } else if lookup["default"] == true {
            default_runner_model(&response, "acp", provider)
                .cloned()
                .into_iter()
                .collect()
        } else {
            legacy_acp_matches(&response, name, provider)
        };
        if requested_page {
            legacy_model_page(models, device, name, provider, cursor.as_deref())
        } else {
            Ok(ModelPage {
                models,
                next_cursor: None,
            })
        }
    }
}

fn legacy_acp_matches(response: &Value, name: &str, provider: Option<&str>) -> Vec<Value> {
    let models = response["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|model| {
            model["runtime"] == "acp"
                && provider.is_none_or(|provider| model["provider"] == provider)
        });
    let lowered = name.to_lowercase();
    let exact: Vec<_> = models
        .clone()
        .filter(|model| {
            ["model_id", "label"].iter().any(|key| {
                model[*key]
                    .as_str()
                    .is_some_and(|candidate| candidate.eq_ignore_ascii_case(name))
            })
        })
        .cloned()
        .collect();
    if !exact.is_empty() {
        return exact;
    }
    models
        .filter(|model| {
            ["model_id", "label"].iter().any(|key| {
                model[*key]
                    .as_str()
                    .is_some_and(|candidate| candidate.to_lowercase().contains(&lowered))
            })
        })
        .cloned()
        .collect()
}

fn legacy_model_page(
    models: Vec<Value>,
    device: &str,
    name: &str,
    provider: Option<&str>,
    cursor: Option<&str>,
) -> Result<ModelPage, AppIpcError> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    let invalid = || AppIpcError::new("bad_request", "Invalid ACP model cursor for this search");
    use sha2::{Digest, Sha256};
    let query = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(device, name, provider, &models)).map_err(|_| invalid())?
        )
    );
    let offset = if let Some(cursor) = cursor {
        let encoded = cursor.strip_prefix("legacy:").ok_or_else(invalid)?;
        let bytes = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?;
        let (cursor_query, offset): (String, usize) =
            serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        if cursor_query != query || offset >= models.len() {
            return Err(AppIpcError::new(
                "configuration_changed",
                "ACP model search changed. Start the search again.",
            ));
        }
        offset
    } else {
        0
    };
    let next = offset.saturating_add(PAGE_SIZE);
    let next_cursor = if next < models.len() {
        let bytes = serde_json::to_vec(&(query, next)).map_err(|_| invalid())?;
        Some(format!("legacy:{}", URL_SAFE_NO_PAD.encode(bytes)))
    } else {
        None
    };
    Ok(ModelPage {
        models: models.into_iter().skip(offset).take(PAGE_SIZE).collect(),
        next_cursor,
    })
}

fn model_resolution(device: &str, name: &str, matched: Vec<Value>, is_partial: bool) -> Value {
    let resolution = match (is_partial, matched.len()) {
        (false, 0) => "missing",
        (false, 1) => "unique",
        _ => "ambiguous",
    };
    let model = if resolution == "unique" {
        matched[0].clone()
    } else {
        Value::Null
    };
    json!({
        "device_id":device,
        "name":name,
        "resolution":resolution,
        "model":model,
        "candidates":matched
    })
}

fn default_runner_model<'a>(
    catalog: &'a Value,
    runtime: &str,
    provider: Option<&str>,
) -> Option<&'a Value> {
    let models = catalog["models"].as_array()?;
    let mut models = models.iter().filter(|model| {
        model["runtime"] == runtime
            && provider.is_none_or(|provider| model["provider_instance_id"] == provider)
    });
    let first = models.next()?;
    if runtime != "acp" {
        return Some(if first["is_default"] == true {
            first
        } else {
            models
                .find(|model| model["is_default"] == true)
                .unwrap_or(first)
        });
    }
    let instance = first["provider_instance_id"].as_str()?;
    let mut selected = first;
    for model in models {
        if model["provider_instance_id"] != instance {
            return None;
        }
        if model["is_default"] == true {
            if selected["is_default"] == true {
                return None;
            }
            selected = model;
        }
    }
    Some(selected)
}

fn native_model_selection_options(
    model: &Value,
    model_id: &str,
) -> Option<serde_json::Map<String, Value>> {
    let mut options = serde_json::Map::new();
    let provider = model["provider"].as_str();
    if let Some(provider) = provider {
        options.insert("runnerModelProvider".into(), json!(provider));
    }
    if model["runtime"] == "acp" {
        let instance = model["provider_instance_id"]
            .as_str()
            .filter(|id| !id.is_empty())?;
        if provider != Some(instance) {
            return None;
        }
        options.insert("providerInstanceId".into(), json!(instance));
        options.insert("nativeModelId".into(), json!(model_id));
    }
    Some(options)
}

fn device_summary(device: &Value, current_device: &str) -> Option<Value> {
    let id = device["device_id"]
        .as_str()
        .filter(|value| !value.is_empty())
        .or_else(|| device["runtime_instance_id"].as_str())?;
    let aliases = [
        id,
        device["device_id"].as_str().unwrap_or_default(),
        device["app_device_id"].as_str().unwrap_or_default(),
        device["socket_device_id"].as_str().unwrap_or_default(),
        device["runtime_instance_id"].as_str().unwrap_or_default(),
    ];
    let capabilities = device["capabilities"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect::<Vec<_>>();
    Some(json!({
        "device_id":id,
        "name":device["name"].as_str().unwrap_or(id),
        "status":device["status"].as_str().unwrap_or("unknown"),
        "device_type":device["device_type"].as_str().unwrap_or("unknown"),
        "bind_shell":device["bind_shell"].as_str().unwrap_or("unknown"),
        "is_default":is_true(&device["is_default"]),
        "current":aliases.contains(&current_device),
        "runtime_instance_id":device["runtime_instance_id"].clone(),
        "app_device_id":device["app_device_id"].clone(),
        "capabilities":capabilities
    }))
}

fn collect_runtime_candidates(catalog: &Value, runtime: Option<&str>, output: &mut Vec<Value>) {
    for model in catalog["models"].as_array().into_iter().flatten() {
        let model_runtime = model["runtime"].as_str().unwrap_or("codex");
        if runtime.is_some_and(|requested| requested != model_runtime) {
            continue;
        }
        let Some(model_id) = model["model_id"]
            .as_str()
            .or_else(|| model["local_model_id"].as_str())
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let provider = model["provider"].as_str();
        let Some(options) = native_model_selection_options(model, model_id) else {
            continue;
        };
        output.push(json!({
            "source":"runtime",
            "model_name":model_id,
            "label":model["label"].as_str().unwrap_or(model_id),
            "runtime":model_runtime,
            "provider":provider,
            "model_type":"runtime",
            "selection":{"modelName":model_id,"modelType":"runtime","options":options}
        }));
    }
}

fn collect_configured_candidates(
    profiles: &[Value],
    runtime: Option<&str>,
    output: &mut Vec<Value>,
) {
    for profile in profiles {
        let model_runtime = profile["runtime"].as_str().unwrap_or("codex");
        if runtime.is_some_and(|requested| requested != model_runtime) {
            continue;
        }
        let Some(name) = profile["modelName"]
            .as_str()
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        output.push(json!({
            "source":"configured",
            "model_name":name,
            "label":profile["label"].as_str().unwrap_or(name),
            "runtime":model_runtime,
            "provider":Value::Null,
            "model_type":"runtime",
            "selection":{"modelName":name,"modelType":"runtime","options":{}}
        }));
    }
}

fn collect_cloud_candidates(response: &Value, runtime: Option<&str>, output: &mut Vec<Value>) {
    if runtime == Some("acp") {
        return;
    }
    for model in response["data"].as_array().into_iter().flatten() {
        let Some(name) = model["name"].as_str().filter(|value| !value.is_empty()) else {
            continue;
        };
        let Some(model_type) = model["type"].as_str() else {
            continue;
        };
        let Some(namespace) = model["namespace"]
            .as_str()
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        let Some(owner) = model["resourceUserId"]
            .as_i64()
            .filter(|value| *value > 0 || (*value == 0 && model_type == "public"))
        else {
            continue;
        };
        let harness = runtime.unwrap_or("codex");
        output.push(json!({
            "source":"cloud",
            "model_name":name,
            "label":model["displayName"].as_str().unwrap_or(name),
            "runtime":harness,
            "provider":model["provider"].as_str(),
            "model_type":model_type,
            "selection":{"modelName":name,"modelType":model_type,"options":{
                "weworkCloudModelNamespace":namespace,
                "weworkCloudModelResourceUserId":owner.to_string()
            }}
        }));
    }
}

fn match_model_candidates(candidates: &[Value], query: &str) -> Vec<Value> {
    let exact = candidates
        .iter()
        .filter(|candidate| candidate_matches(candidate, query, true))
        .cloned()
        .collect::<Vec<_>>();
    if !exact.is_empty() {
        return exact;
    }
    candidates
        .iter()
        .filter(|candidate| candidate_matches(candidate, query, false))
        .cloned()
        .collect()
}

fn candidate_matches(candidate: &Value, query: &str, exact: bool) -> bool {
    [
        candidate["model_name"].as_str(),
        candidate["label"].as_str(),
        candidate["selection"]["modelName"].as_str(),
    ]
    .into_iter()
    .flatten()
    .any(|value| {
        if exact {
            value.eq_ignore_ascii_case(query)
        } else {
            value.to_lowercase().contains(&query.to_lowercase())
        }
    })
}

fn is_true(value: &Value) -> bool {
    value.as_bool() == Some(true)
}

fn is_online(value: &Value) -> bool {
    matches!(value.as_str(), Some("online" | "busy"))
}

fn invalid_response(message: &str) -> AppIpcError {
    AppIpcError::new("invalid_response", message)
}

fn project_page(catalog: Value, args: &Value) -> Result<Value, AppIpcError> {
    let mut items = catalog["items"]
        .as_array()
        .ok_or_else(|| invalid_response("Invalid code project catalog"))?
        .iter()
        .map(|row| {
            let id = row["key"]
                .as_str()
                .ok_or_else(|| invalid_response("Invalid code project ID"))?;
            let name = row["name"]
                .as_str()
                .ok_or_else(|| invalid_response("Invalid code project name"))?;
            let path = row["workspace_path"]
                .as_str()
                .ok_or_else(|| invalid_response("Invalid code project path"))?;
            Ok((name, path, id))
        })
        .collect::<Result<Vec<_>, AppIpcError>>()?;
    if let Some(query) = args["query"].as_str() {
        let query = query.to_lowercase();
        items.retain(|(name, path, _)| {
            let value = if args["match_by"] == "path" {
                path
            } else {
                name
            };
            value.to_lowercase().contains(&query)
        });
    }
    items.sort_unstable();
    items.dedup();
    if let Some(cursor) = args["cursor"].as_str() {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
        let boundary: (String, String, String) = URL_SAFE_NO_PAD
            .decode(cursor)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid project cursor"))?;
        items.retain(|item| {
            *item
                > (
                    boundary.0.as_str(),
                    boundary.1.as_str(),
                    boundary.2.as_str(),
                )
        });
    }
    let count = args["count"].as_u64().unwrap_or(20) as usize;
    let more = items.len() > count;
    items.truncate(count);
    let next_cursor = if more {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
        items.last().map(|item| {
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(item).expect("project cursor key"))
        })
    } else {
        None
    };
    let items: Vec<_> = items
        .into_iter()
        .map(|(name, path, id)| json!({"project_id":id,"name":name,"workspace_path":path}))
        .collect();
    Ok(json!({"items":items,"next_cursor":next_cursor}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acp_legacy_final_page_does_not_become_a_unique_match() {
        let models: Vec<_> = (0..=PAGE_SIZE).map(|id| json!({"model_id":id})).collect();
        let first =
            legacy_model_page(models.clone(), "device", "model", Some("provider"), None).unwrap();
        assert_eq!(first.models.len(), PAGE_SIZE);
        let last = legacy_model_page(
            models.clone(),
            "device",
            "model",
            Some("provider"),
            first.next_cursor.as_deref(),
        )
        .unwrap();
        assert_eq!(last.models, [json!({"model_id":PAGE_SIZE})]);
        assert!(last.next_cursor.is_none());
        let result = model_resolution("device", "model", last.models, true);
        assert_eq!(result["resolution"], "ambiguous");
        assert_eq!(result["model"], Value::Null);
        assert!(legacy_model_page(
            models,
            "another",
            "model",
            Some("provider"),
            first.next_cursor.as_deref()
        )
        .is_err());
    }

    #[test]
    fn acp_choices_preserve_instance_identity_and_never_pick_an_ambiguous_default() {
        let catalog = json!({"models":[
            {"runtime":"acp","provider":"left","provider_instance_id":"left","model_id":"shared","is_default":true},
            {"runtime":"acp","provider":"right","provider_instance_id":"right","model_id":"shared","is_default":true}
        ]});
        assert!(default_runner_model(&catalog, "acp", None).is_none());
        assert_eq!(
            default_runner_model(&catalog, "acp", Some("right")).unwrap()["provider"],
            "right"
        );
        let mut candidates = Vec::new();
        collect_runtime_candidates(&catalog, Some("acp"), &mut candidates);
        assert_eq!(
            candidates[0]["selection"]["options"],
            json!({
                "runnerModelProvider":"left","providerInstanceId":"left","nativeModelId":"shared"
            })
        );
        assert_eq!(
            candidates[1]["selection"]["options"]["providerInstanceId"],
            "right"
        );
    }

    #[test]
    fn model_resolution_prefers_exact_and_returns_ambiguous_candidates() {
        let mut candidates = Vec::new();
        collect_runtime_candidates(
            &json!({"models":[
                {"runtime":"codex","provider":"openai","model_id":"gpt-6.2-sol","label":"GPT-6.2-Sol"},
                {"runtime":"codex","provider":"openai","model_id":"gpt-6.2-sol-alt","label":"GPT-6.2-Sol Alt"}
            ]}),
            Some("codex"),
            &mut candidates,
        );
        let exact = match_model_candidates(&candidates, "gpt-6.2-sol");
        assert_eq!(exact.len(), 1);
        assert_eq!(exact[0]["selection"]["modelType"], "runtime");
        assert_eq!(
            exact[0]["selection"]["options"]["runnerModelProvider"],
            "openai"
        );
        let ambiguous = match_model_candidates(&candidates, "GPT");
        assert_eq!(ambiguous.len(), 2);
    }

    #[test]
    fn cloud_candidates_require_a_complete_cloud_selection() {
        let mut candidates = Vec::new();
        collect_cloud_candidates(
            &json!({"data":[
                {"name":"cloud-sol","type":"public","namespace":"default","resourceUserId":0,
                 "displayName":"Cloud Sol","runtime":{"family":"openai"}},
                {"name":"incomplete","type":"public","namespace":"default"},
                {"name":"private-without-owner","type":"user","namespace":"default","resourceUserId":0}
            ]}),
            Some("claude_code"),
            &mut candidates,
        );
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0]["selection"]["modelType"], "public");
        assert_eq!(candidates[0]["runtime"], "claude_code");
        assert_eq!(
            candidates[0]["selection"]["options"]["weworkCloudModelResourceUserId"],
            "0"
        );
    }

    #[test]
    fn device_summary_does_not_leak_configuration_or_tokens() {
        let summary = device_summary(
            &json!({"device_id":"remote-1","name":"Remote","status":"online",
                "device_type":"remote","bind_shell":"claudecode","is_default":true,
                "capabilities":["codex"],"config":{"secret":"present-in-input"}}),
            "electron-local",
        )
        .unwrap();
        assert_eq!(summary["device_id"], "remote-1");
        assert_eq!(summary["current"], false);
        assert_eq!(summary["capabilities"], json!(["codex"]));
        assert!(summary.get("config").is_none());
    }
}
