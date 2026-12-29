// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project administration uses explicit store references and the caller's own authority.
use super::*;
use std::sync::LazyLock;

mod templates;
#[cfg(test)]
mod tests;

pub(super) fn handles(name: &str) -> bool {
    project_team::handles(name) || project_rules::handles(name) || templates::handles(name)
}

pub(super) fn allowed(context: &SpaceMcpRequestContext) -> bool {
    context.direct_configuration
        && !is_role_bound(context.grant())
        && context.surface == WeworkMcpSurface::ProjectSpace
        && !context.managed_manager
}

pub(super) fn space_schema() -> Value {
    batch::tools()
        .iter()
        .find(|tool| tool["name"] == "describe_space_board")
        .expect("board discovery defines the project reference")["inputSchema"]["properties"]
        ["space"]
        .clone()
}

pub(super) fn definitions() -> Vec<Value> {
    let mut definitions = project_team::tools();
    definitions.extend(project_rules::tools());
    definitions.extend(templates::tools());
    for definition in &mut definitions {
        let name = definition["name"]
            .as_str()
            .expect("configuration tool name");
        let create = name.starts_with("create_") || name == templates::APPLY;
        let read = name.starts_with("list_") || name == templates::PREVIEW;
        let configures_roles = name == "configure_project_agent_roles";
        definition["annotations"]["readOnlyHint"] = json!(read);
        if create || configures_roles {
            let schema = &mut definition["inputSchema"];
            schema["properties"]["operation_key"] = json!({
                "type":"string","minLength":1,"maxLength":160,
                "description":"Stable key for this creation on the current device. Check the existing project configuration first. After an uncertain result re-read the list, never submit a new key to retry."
            });
            if create {
                schema["required"]
                    .as_array_mut()
                    .expect("required fields")
                    .push(json!("operation_key"));
            }
        }
    }
    definitions
}

enum Project<'a> {
    Device {
        runtime: &'a TaskRuntime,
        project_id: &'a str,
        user: Option<i64>,
    },
    Backend(BackendToolContext<'a>),
}

impl Project<'_> {
    async fn invoke(&self, name: &str, args: &Value) -> Result<Value, String> {
        match self {
            Self::Backend(target) if project_team::handles(name) => {
                project_team::backend(target, name, args).await
            }
            Self::Backend(target) => project_rules::backend(target, name, args).await,
            Self::Device {
                runtime,
                project_id,
                user,
            } if project_team::handles(name) => {
                project_team::local(runtime, project_id, name, args, *user)
            }
            Self::Device {
                runtime,
                project_id,
                user,
            } => project_rules::local(runtime, project_id, name, args, *user),
        }
    }
}

pub(super) async fn call(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    name: &str,
    args: Value,
) -> Value {
    let result = async {
        if !allowed(context) {
            return Err(
                "scope_violation: project configuration requires a direct owner conversation"
                    .to_owned(),
            );
        }
        let definition = tools()
            .iter()
            .find(|tool| tool["name"] == name)
            .ok_or("Unknown project configuration tool")?;
        batch::validate(&definition["inputSchema"], &args)?;
        let space = &args["space"];
        batch::authorize(runtime, context, space, name).await?;
        let id = space["space_id"]
            .as_str()
            .ok_or("Missing project id")?
            .to_owned();
        let backend = space["project_store"] == "backend";
        if !backend && id == wegent_local_task_store::store::DEFAULT_WORK_ITEM_PROJECT_ID {
            return Err(
                "Choose a project space. The personal directory cannot host project configuration."
                    .into(),
            );
        }
        let account = if let (true, Some(caller)) = (backend, &context.personal_project_catalog) {
            Some(
                crate::workbench_control::configuration_connection(caller)
                    .await
                    .map_err(|_| "Project configuration requires a verified personal account")?
                    .ok_or("The current conversation cannot manage project configuration")?,
            )
        } else {
            None
        };
        let project = if backend {
            Project::Backend(backend_context(context, &id, account.as_ref())?)
        } else {
            let user = context
                .principal_id
                .as_deref()
                .and_then(|id| id.parse().ok());
            Project::Device {
                runtime,
                project_id: &id,
                user,
            }
        };
        if templates::handles(name) {
            return templates::run(&project, name, &args, || {
                claim_creation(runtime, context, name, &args)
            })
            .await;
        }
        claim_creation(runtime, context, name, &args)?;
        project.invoke(name, &args).await
    }
    .await;
    match result {
        Ok(value) => text_result(value.to_string(), false),
        Err(error) => text_result(error, true),
    }
}

// Do not cache a project definition or return it after a later access revocation.
// The durable admission also guards an in-flight request or a lost response.
fn claim_creation(
    runtime: &TaskRuntime,
    context: &SpaceMcpRequestContext,
    name: &str,
    args: &Value,
) -> Result<(), String> {
    if !(name.starts_with("create_")
        || name == templates::APPLY
        || name == "configure_project_agent_roles" && args["expected_version"] == 0)
    {
        return Ok(());
    }
    let key = args
        .get("operation_key")
        .filter(|key| key.as_str().is_some_and(|s| !s.trim().is_empty()))
        .ok_or("A non-empty operation_key is required")?;
    let owner = batch::owner(runtime, context);
    let id = batch::hash(&json!(["project-config", owner, args["space"], name, key]));
    let receipt = json!({"payload":batch::hash(args),"state":"submitted"});
    let claimed = runtime
        .stand_in_store()
        .claim_board_operation(&id, &owner, &receipt)
        .map_err(|error| error.to_string())?;
    if !claimed {
        return Err("operation_already_submitted: read the project's current configuration before taking any further action".into());
    }
    Ok(())
}

pub(super) fn backend_context<'a>(
    context: &'a SpaceMcpRequestContext,
    project_id: &'a str,
    account: Option<&'a crate::config::device::ConnectionConfig>,
) -> Result<BackendToolContext<'a>, String> {
    let (backend_url, auth_token) = account
        .map(|account| (account.backend_url.as_str(), account.auth_token.as_str()))
        .or_else(|| {
            context
                .backend_url
                .as_deref()
                .zip(context.auth_token.as_deref())
        })
        .filter(|(url, token)| !url.trim().is_empty() && !token.trim().is_empty())
        .ok_or("The selected Backend project requires a connected account")?;
    valid_segment(project_id)?;
    Ok(BackendToolContext {
        backend_url,
        auth_token,
        project_id,
        grant: context.grant(),
        collaboration_dispatcher: None,
        comment_origin: None,
    })
}

fn valid_segment(segment: &str) -> Result<(), String> {
    if matches!(segment.trim(), "" | "." | "..")
        || segment.contains(['/', '\\', '?', '#', '%'])
        || segment.chars().any(char::is_control)
    {
        return Err("Invalid project resource identifier".into());
    }
    Ok(())
}

pub(super) async fn request(
    context: &BackendToolContext<'_>,
    method: reqwest::Method,
    segments: &[&str],
    body: Option<&Value>,
) -> Result<Value, String> {
    send(context, method, project_url(context, segments)?, body).await
}

pub(super) async fn get_with_query(
    context: &BackendToolContext<'_>,
    segments: &[&str],
    query: &[(&str, &str)],
) -> Result<Value, String> {
    let mut url = project_url(context, segments)?;
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    send(context, reqwest::Method::GET, url, None).await
}

fn project_url(context: &BackendToolContext<'_>, segments: &[&str]) -> Result<url::Url, String> {
    let root = crate::agents::runtime_capabilities::api_url(
        context.backend_url,
        "/api/v1/cloud-projects",
    )?;
    let mut url = url::Url::parse(&root).map_err(|_| "Invalid project endpoint")?;
    {
        let mut path = url
            .path_segments_mut()
            .map_err(|_| "Invalid project endpoint")?;
        for id in std::iter::once(context.project_id).chain(segments.iter().copied()) {
            valid_segment(id)?;
            path.push(id);
        }
    }
    Ok(url)
}

pub(super) async fn execution_environment(
    context: &BackendToolContext<'_>,
    device_id: &str,
) -> Result<Value, String> {
    valid_segment(context.project_id)?;
    valid_segment(device_id)?;
    let endpoint = crate::agents::runtime_capabilities::api_url(
        context.backend_url,
        "/api/v1/resources/execution-environments",
    )?;
    let mut url = url::Url::parse(&endpoint).map_err(|_| "Invalid environment endpoint")?;
    url.query_pairs_mut()
        .append_pair("project_id", context.project_id)
        .append_pair("device_id", device_id);
    send(context, reqwest::Method::GET, url, None).await
}

async fn send(
    context: &BackendToolContext<'_>,
    method: reqwest::Method,
    url: url::Url,
    body: Option<&Value>,
) -> Result<Value, String> {
    static CLIENT: LazyLock<Result<reqwest::Client, reqwest::Error>> = LazyLock::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(std::time::Duration::from_secs(45))
            .pool_idle_timeout(std::time::Duration::from_secs(60))
            .pool_max_idle_per_host(4)
            .build()
    });
    let client = CLIENT
        .as_ref()
        .map_err(|_| "Cannot initialize project client")?;
    let mut request = client.request(method, url).bearer_auth(context.auth_token);
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request
        .send()
        .await
        .map_err(|_| "No project response. Read current state before retrying a write.")?;
    if !response.status().is_success() {
        let status = response.status();
        let error = response.json::<Value>().await.unwrap_or_default();
        return Err(configuration_error(status, &error));
    }
    backend_json(response).await
}

// Responses may include private validation input. Report only known categories.
fn configuration_error(status: reqwest::StatusCode, error: &Value) -> String {
    let detail = &error["detail"];
    let code = detail["code"]
        .as_str()
        .or_else(|| detail["error_code"].as_str());
    let guidance = match code {
        Some(
            "RUNNER_CONFIGURATION_REQUIRED"
            | "RUNNER_ENVIRONMENT_UNAVAILABLE"
            | "RUNNER_MODEL_REQUIRED"
            | "ISSUE_RUNNER_CONFLICT",
        ) => "Choose an available project runner and compatible model before enabling dispatch.",
        Some("automation_selection_stale") => {
            "The automation no longer matches. Reload project rules."
        }
        _ if matches!(error["status"].as_str(), Some("stale" | "unavailable" | "unclassified")) => {
            "The feedback handoff could not be verified. Record the gap on the source Issue and keep the report there."
        }
        _ if status == reqwest::StatusCode::FORBIDDEN => {
            "The account lacks permission for this project operation."
        }
        _ if status == reqwest::StatusCode::CONFLICT => {
            "Reload the current configuration and compare versions before making changes."
        }
        _ => "Check access and reload the current configuration.",
    };
    format!("Project configuration request failed ({status}). {guidance}")
}
