// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn native_provider_model_config(
        &self,
        runtime: &str,
        selection: &Value,
        name: &str,
        model_type: &str,
    ) -> Result<Option<Value>, AppIpcError> {
        use crate::runtime_work::handler::creation::creation_error;
        if runtime == "acp" {
            let options = &selection["options"];
            if options["providerInstanceId"] == super::acp_providers::ANTIGRAVITY_ID
                && options["weworkAntigravityModel"].is_string()
            {
                return Ok(None);
            }
            if model_type != "runtime" {
                return Err(creation_error("Choose a model from the ACP execution tool"));
            }
            let id = string_field(options, "providerInstanceId")
                .or_else(|| string_field(options, "runnerModelProvider"))
                .ok_or_else(|| creation_error("ACP provider instance is required"))?;
            let handler = self.clone();
            tokio::task::spawn_blocking(move || handler.configured_provider_revision(&id))
                .await
                .map_err(|_| creation_error("Could not read the ACP provider instance"))??;
            let native_name =
                string_field(options, "nativeModelId").unwrap_or_else(|| name.to_owned());
            return Ok(Some(json!({"model_id": native_name})));
        }
        Ok(None)
    }

    pub(in crate::runtime_work::handler) async fn acp_runner_model_lookup(
        &self,
        lookup: Value,
    ) -> Result<crate::runtime_work::handler::acp_providers::model_index::ModelPage, AppIpcError>
    {
        tokio::task::spawn_blocking(move || {
            use crate::runtime_work::handler::acp_providers::model_index::{self, ModelPage};
            if lookup["default"] == true {
                return Ok(ModelPage {
                    models: model_index::default_model(lookup["provider"].as_str())?
                        .into_iter()
                        .collect(),
                    next_cursor: None,
                });
            }
            let name = lookup["name"]
                .as_str()
                .filter(|name| !name.is_empty())
                .ok_or_else(|| AppIpcError::new("bad_request", "Model name is required"))?;
            let provider = lookup["provider"].as_str();
            if lookup["paged"] == true {
                return model_index::search_page(name, provider, lookup["cursor"].as_str());
            }
            Ok(ModelPage {
                models: model_index::search(name, provider)?,
                next_cursor: None,
            })
        })
        .await
        .map_err(|_| {
            AppIpcError::new(
                "acp_provider_store_unavailable",
                "Could not read ACP models",
            )
        })?
    }
}
