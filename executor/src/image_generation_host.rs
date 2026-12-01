// SPDX-License-Identifier: Apache-2.0

//! OpenAI Images tools and plugin-owned compatible providers.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{image_generation::ImageProvider, protocol::ExecutionRequest};

mod environment;
mod mcp;
mod providers;

pub const SERVER_NAME: &str = "wework_images";
const CONTEXT_ENV: &str = "WEWORK_IMAGE_CONTEXT";

#[derive(Clone, Serialize, Deserialize)]
struct Context {
    home: PathBuf,
    workspace: PathBuf,
    default_provider: Option<ImageProvider>,
    project_plugins: BTreeSet<String>,
}

/// Keep credentials in the MCP child's private environment, not argv or disk.
pub(crate) fn definition(request: &ExecutionRequest) -> Result<Option<Value>, String> {
    if request.extra.get("enable_tools") == Some(&json!(false)) {
        return Ok(None);
    }
    let home = crate::agents::instance_home::request_home(request)
        .unwrap_or_else(crate::agents::wework_codex_home);
    let default_provider = default_provider(&request.model_config);
    let project_plugins = wegent_plugin_packages::codex_configuration::project_plugin_ids(request);
    let plugins = providers::discover(&home, &project_plugins);
    if default_provider.is_none() {
        let plugins = plugins.as_ref().map_err(Clone::clone)?;
        if plugins.providers.is_empty() && plugins.unavailable.is_empty() {
            return Ok(None);
        }
    }
    let task_config = crate::agents::task_identity_thread_config(request);
    let mut environment: BTreeMap<String, String> =
        crate::agents::task_identity::TASK_SCOPED_ENV_KEYS
            .iter()
            .map(|key| {
                let path = wegent_mcp_runtime::toml_encoding::toml_key_path(&[
                    "shell_environment_policy",
                    "set",
                    key,
                ]);
                (
                    (*key).to_owned(),
                    task_config
                        .get(&path)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                )
            })
            .collect();
    environment.insert(
        "WEGENT_EXECUTOR_HOME".into(),
        crate::agents::executor_home().display().to_string(),
    );
    let workspace = environment
        .get("WEGENT_TASK_WORKSPACE")
        .map(PathBuf::from)
        .ok_or("Image generation requires a task workspace")?;
    environment.insert(
        CONTEXT_ENV.into(),
        serde_json::to_string(&Context {
            home,
            workspace,
            default_provider,
            project_plugins,
        })
        .map_err(|error| error.to_string())?,
    );
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut environment_names: BTreeSet<&str> = environment::PYTHON_RUNNER_ENV_VARS
        .iter()
        .copied()
        .collect();
    if let Ok(plugins) = &plugins {
        environment_names.extend(
            plugins
                .providers
                .values()
                .flat_map(|plugin| plugin.env_vars.iter().map(String::as_str)),
        );
    }
    Ok(Some(json!({
        "command": executable, "args": ["image-generation-mcp-server"],
        "env_vars": environment_names,
        "env": environment, "required": false,
        "tool_timeout_sec": crate::python_runtime::PYTHON_RUNTIME_ENSURE_TIMEOUT_SECONDS + 620,
        "default_tools_approval_mode": "writes",
    })))
}

pub(crate) fn uses_default_images_provider(model: &Value) -> bool {
    default_provider(model).is_some()
}

fn default_provider(model: &Value) -> Option<ImageProvider> {
    let enabled = [
        "image_generation",
        "imageGeneration",
        "image_generation_enabled",
        "imageGenerationEnabled",
    ]
    .iter()
    .find_map(|key| model[*key].as_bool())
    .unwrap_or(false);
    if !enabled {
        return None;
    }
    let base_url = model["base_url"].as_str()?;
    let url = reqwest::Url::parse(base_url).ok()?;
    // Official subscription authentication belongs to the native Codex route.
    if url.host_str() == Some("chatgpt.com") || url.path().contains("backend-api") {
        return None;
    }
    let format = model["upstream_api_format"]
        .as_str()
        .or_else(|| model["protocol"].as_str())
        .unwrap_or_default();
    if !format.starts_with("openai") && format != "responses" {
        return None;
    }
    let key = model["api_key"].as_str()?.trim();
    if key.is_empty() || key == "dummy" {
        return None;
    }
    Some(ImageProvider {
        base_url: base_url.to_owned(),
        api_key: Some(key.to_owned()),
        default_model: Some(
            model["image_model"]
                .as_str()
                .unwrap_or("gpt-image-1.5")
                .to_owned(),
        ),
    })
}

pub fn is_image_generation_mcp_command() -> bool {
    std::env::args().nth(1).as_deref() == Some("image-generation-mcp-server")
}

pub async fn run() -> Result<(), String> {
    let context: Context = serde_json::from_str(
        &std::env::var(CONTEXT_ENV).map_err(|_| "Image tool execution context is unavailable")?,
    )
    .map_err(|_| "Image tool execution context is invalid")?;
    mcp::serve(
        context,
        tokio::io::BufReader::new(tokio::io::stdin()),
        tokio::io::stdout(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_image_credentials_never_use_subscription_or_other_protocols() {
        let base = json!({"image_generation":true,"api_key":"test-key", "base_url":"https://api.openai.com/v1", "upstream_api_format":"openai-responses"});
        assert!(default_provider(&base).is_some());
        for patch in [
            json!({"base_url":"https://chatgpt.com/backend-api/codex"}),
            json!({"upstream_api_format":"anthropic-messages"}),
            json!({"api_key":"dummy"}),
            json!({"image_generation":false}),
            json!({"image_generation":false,"image_generation_enabled":true}),
        ] {
            let mut value = base.clone();
            value
                .as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            assert!(default_provider(&value).is_none());
        }
    }

    #[test]
    fn image_generation_project_tools_keep_native_credential_boundaries() {
        let mut request = ExecutionRequest {
            task_id: "image-task".into(),
            auth_token: Some("private-task-token".into()),
            runtime_auth_token: Some("private-runtime-token".into()),
            model_config: json!({"image_generation":true,"api_key":"private-model-key","base_url":"https://api.openai.com/v1","protocol":"openai-responses"}),
            ..ExecutionRequest::default()
        };
        request
            .extra
            .insert("origin".into(), json!({"type":"issue_dispatch"}));
        let server = definition(&request)
            .unwrap()
            .expect("image tools remain available to project execution");
        assert_eq!(server["env"]["AUTH_TOKEN"], "");
        assert_eq!(server["env"]["WEGENT_RUNTIME_AUTH_TOKEN"], "");
        assert!(!server["env"]["WEGENT_EXECUTOR_HOME"]
            .as_str()
            .unwrap()
            .is_empty());
        assert!(!server["args"].to_string().contains("private-"));
        assert!(server["env"][CONTEXT_ENV]
            .as_str()
            .unwrap()
            .contains("private-model-key"));
        assert_eq!(server["default_tools_approval_mode"], "writes");
    }
}
