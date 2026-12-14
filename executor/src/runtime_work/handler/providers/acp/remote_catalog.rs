// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::handler::providers::{ModelPage, PAGE_SIZE};

impl RuntimeWorkRpcHandler {
    pub(super) async fn control_acp_model_lookup(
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

pub(super) fn legacy_model_page(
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
