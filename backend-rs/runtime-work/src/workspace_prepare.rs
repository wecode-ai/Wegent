// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Prepare a project directory, register it with the runtime, then persist the mapping.
use crate::{
    CallFailure, RuntimeWorkState,
    auth::SessionUser,
    http_compat::FastApiError as Error,
    json_compat::{python_str, python_truthy},
    runtime_work_http::services,
    runtime_work_projection::normalize_workspace_path,
};
use brz_http_server::StatusCode;
use serde_json::{Value, json};
use wegent_devices::{
    device_command::workspace_command,
    device_commands::{DEFAULT_MAX_OUTPUT_BYTES, DeviceCommandRequest, MAX_OUTPUT_BYTES},
};
mod store;
#[cfg(test)]
mod tests;

pub(crate) async fn require_active_project(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    id: i64,
) -> Result<(), Error> {
    store::project(mysql, user, id).await.map(|_| ())
}

struct Request {
    project: i64,
    device: String,
    path: String,
    create: bool,
    label: Option<String>,
}

impl Request {
    fn parse(body: &Value) -> Result<Self, Error> {
        use crate::runtime_work_transcript_request::{
            optional_string_field, pydantic_error, required_nonempty,
        };
        let Value::Object(object) = body else {
            return Err(Error::request_validation([pydantic_error(
                "model_attributes_type",
                &["body"],
                "Input should be a valid dictionary or object to extract fields from",
                body,
                None,
            )]));
        };
        let mut errors = Vec::new();
        let field = if object.contains_key("project_id") && !object.contains_key("projectId") {
            "project_id"
        } else {
            "projectId"
        };
        let location = &["body", field];
        let mut project = 0;
        if let Some(value) = object.get(field) {
            let parsed = value
                .as_i64()
                .or_else(|| value.as_str()?.trim().parse().ok())
                .or_else(|| value.as_bool().map(i64::from))
                .or_else(|| {
                    value
                        .as_f64()
                        .filter(|n| n.fract() == 0.0 && n.abs() < i64::MAX as f64)
                        .map(|v| v as i64)
                });
            match parsed {
                Some(id) if id >= 1 => project = id,
                Some(_) => errors.push(pydantic_error(
                    "greater_than_equal",
                    location,
                    "Input should be greater than or equal to 1",
                    value,
                    Some(json!({"ge":1})),
                )),
                None if value.is_string() => errors.push(pydantic_error(
                    "int_parsing",
                    location,
                    "Input should be a valid integer, unable to parse string as an integer",
                    value,
                    None,
                )),
                None if value.is_number() => errors.push(pydantic_error(
                    "int_from_float",
                    location,
                    "Input should be a valid integer, got a number with a fractional part",
                    value,
                    None,
                )),
                None => errors.push(pydantic_error(
                    "int_type",
                    location,
                    "Input should be a valid integer",
                    value,
                    None,
                )),
            }
        } else {
            errors.push(pydantic_error(
                "missing",
                location,
                "Field required",
                body,
                None,
            ))
        }
        let device = required_nonempty(object, "deviceId", &["deviceId", "device_id"], &mut errors);
        let path = required_nonempty(
            object,
            "workspacePath",
            &["workspacePath", "workspace_path"],
            &mut errors,
        );
        match object.get("action") {
            None => errors.push(pydantic_error(
                "missing",
                &["body", "action"],
                "Field required",
                body,
                None,
            )),
            Some(v) if v != "select" && v != "create" => errors.push(pydantic_error(
                "literal_error",
                &["body", "action"],
                "Input should be 'create' or 'select'",
                v,
                Some(json!({"expected":"'create' or 'select'"})),
            )),
            _ => {}
        }
        let label = optional_string_field(object, "label", &["label"], &mut errors).flatten();
        if !errors.is_empty() {
            return Err(Error::request_validation(errors));
        }
        Ok(Self {
            project,
            device: device.ok_or_else(Error::unhandled)?,
            path: path.ok_or_else(Error::unhandled)?,
            create: body["action"] == "create",
            label,
        })
    }
}

#[brz_http_server::post("/api/runtime-work/device-workspaces/prepare")]
async fn prepare(
    #[inject(state)] state: &RuntimeWorkState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, Error> {
    let mut request = Request::parse(&body)?;
    let owner = i64::from(user.id);
    let mysql = &state.devices.mysql;
    let project = store::project(mysql, owner, request.project).await?;
    request.path = normalize_workspace_path(&request.path).ok_or_else(Error::unhandled)?;
    let config = project.projects_config.unwrap_or_default();
    let repo = workspace_repository(&config)?;
    let device = Device {
        state,
        owner,
        request: &request,
    };
    let status = device
        .run(
            "project_folder_status",
            vec![&request.path],
            "Failed to inspect project folder",
        )
        .await?;
    let status = folder_status(&status)?;
    let action = plan(&status, request.create, repo)?;
    device.apply(action, repo, &config["git"]).await?;
    let mut payload = json!({"workspacePath":request.path});
    let name = project.projects_name.trim();
    if !name.is_empty() {
        payload["label"] = json!(name)
    }
    let result = crate::call_owned_runtime(
        &services(state),
        owner,
        &request.device,
        "runtime.workspaces.open",
        payload,
        60,
        false,
        None,
    )
    .await
    .map_err(|e| match e {
        CallFailure::Rpc(e) => Error::detail(StatusCode::BAD_GATEWAY, e.message),
        CallFailure::Internal => Error::unhandled(),
    })?;
    if result["success"] == false || result["accepted"] == false {
        return Err(Error::detail(
            StatusCode::BAD_GATEWAY,
            detail(&result, &["error"], "Runtime workspace registration failed"),
        ));
    }
    require_active_project(mysql, owner, request.project).await?;
    let mapping = store::save(mysql, owner, &request, repo).await?;
    Ok(json!({"mapping":mapping,"preparedAction":action.name()}))
}

/// A legacy project's Git metadata does not turn it into a Git workspace.
/// Reject incompatible workspace sources before issuing any device command.
fn workspace_repository(config: &Value) -> Result<Option<&str>, Error> {
    if !python_truthy(config) {
        return Ok(None);
    }
    if !config.is_object() || (!config["mode"].is_null() && config["mode"] != "workspace") {
        return Err(Error::unhandled());
    }
    let git = &config["git"];
    let repo = if git.is_null() {
        None
    } else {
        for key in ["branch", "domain", "repo"] {
            if !git[key].is_null() && !git[key].is_string() {
                return Err(Error::unhandled());
            }
        }
        Some(
            git["url"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(Error::unhandled)?,
        )
    };
    if config["mode"].is_null() {
        return Ok(None);
    }
    let workspace = &config["workspace"];
    if workspace.is_null() {
        return Ok(repo);
    }
    let execution = &config["execution"];
    let local = execution["targetType"] == "local"
        || (execution.is_null() && python_truthy(&config["device_id"]));
    let valid = match workspace["source"].as_str() {
        Some("git") => {
            repo.is_some()
                && !(execution["targetType"] == "cloud"
                    && workspace["checkoutPath"]
                        .as_str()
                        .is_some_and(|p| p.starts_with('/')))
        }
        Some("local_path") => repo.is_none() && local && python_truthy(&workspace["localPath"]),
        Some("device_path") => {
            repo.is_none()
                && matches!(execution["targetType"].as_str(), Some("cloud" | "remote"))
                && python_truthy(&execution["deviceId"])
                && python_truthy(&workspace["devicePath"])
        }
        _ => false,
    };
    valid.then_some(repo).ok_or_else(Error::unhandled)
}

fn git_branch(git: &Value) -> Option<&str> {
    git.get("branch")
        .map_or(Some("main"), Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn detail(result: &Value, keys: &[&str], fallback: &str) -> String {
    keys.iter()
        .map(|k| &result[*k])
        .find(|v| python_truthy(v))
        .map(python_str)
        .unwrap_or_else(|| fallback.into())
}

fn folder_status(output: &Value) -> Result<Value, Error> {
    let msg = "Invalid project folder status response";
    let parsed = if let Some(s) = output.as_str() {
        serde_json::from_str(s)
            .map_err(|e| Error::detail(StatusCode::BAD_GATEWAY, format!("{msg}: {e}")))?
    } else {
        output.clone()
    };
    if !parsed.is_object() {
        return Err(Error::detail(StatusCode::BAD_GATEWAY, msg));
    }
    Ok(parsed)
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Action {
    Mkdir,
    ExistingEmpty,
    Select,
    Clone,
    Reuse,
}
impl Action {
    fn name(self) -> &'static str {
        match self {
            Self::Mkdir | Self::ExistingEmpty => "created",
            Self::Select => "selected",
            Self::Clone => "cloned",
            Self::Reuse => "reused_git",
        }
    }
}

fn plan(status: &Value, create: bool, repo: Option<&str>) -> Result<Action, Error> {
    let exists = python_truthy(&status["exists"]);
    let empty = python_truthy(&status["isEmpty"]);
    if repo.is_some() && (!exists || empty) {
        return Ok(Action::Clone);
    }
    if create && !exists {
        return Ok(Action::Mkdir);
    }
    if !exists {
        return Err(Error::detail(
            StatusCode::NOT_FOUND,
            "Project folder does not exist",
        ));
    }
    if !python_truthy(&status["isDirectory"]) {
        return Err(Error::detail(
            StatusCode::BAD_REQUEST,
            "Project folder path is not a directory",
        ));
    }
    if let Some(url) = repo {
        if !python_truthy(&status["isGitRepo"]) {
            return Err(Error::detail(
                StatusCode::CONFLICT,
                "Project folder has existing content and is not a Git repository",
            ));
        }
        if normalize_url(status["remoteUrl"].as_str().unwrap_or_default()) != normalize_url(url) {
            return Err(Error::detail(
                StatusCode::CONFLICT,
                "Project folder is linked to another repository",
            ));
        }
        Ok(Action::Reuse)
    } else if !create {
        Ok(Action::Select)
    } else if empty {
        Ok(Action::ExistingEmpty)
    } else {
        Err(Error::detail(
            StatusCode::CONFLICT,
            "Project folder already exists",
        ))
    }
}

fn normalize_url(url: &str) -> String {
    let url = url.trim();
    let expanded;
    let url = if let Some((host, path)) = url.strip_prefix("git@").and_then(|v| v.split_once(':')) {
        expanded = format!("https://{host}/{path}");
        &expanded
    } else {
        url
    };
    let lower = url
        .split_once("://")
        .map_or(url, |(_, v)| v.split(['?', '#']).next().unwrap_or_default())
        .to_lowercase();
    lower
        .strip_suffix(".git")
        .unwrap_or(&lower)
        .trim_end_matches('/')
        .into()
}

struct Device<'a> {
    state: &'a RuntimeWorkState,
    owner: i64,
    request: &'a Request,
}
impl Device<'_> {
    async fn run(&self, key: &str, args: Vec<&str>, message: &str) -> Result<Value, Error> {
        let long = matches!(key, "git_fetch" | "git_clone");
        let request = DeviceCommandRequest {
            command_key: key.into(),
            path: matches!(key, "git_fetch" | "git_checkout" | "git_config")
                .then(|| self.request.path.clone()),
            args: args.into_iter().map(str::to_owned).collect(),
            cwd: None,
            env: vec![],
            timeout_seconds: if long { 600 } else { 30 },
            max_output_bytes: if long {
                MAX_OUTPUT_BYTES
            } else {
                DEFAULT_MAX_OUTPUT_BYTES
            },
        };
        let mut result = workspace_command(
            &self.state.devices,
            self.owner,
            &self.request.device,
            request,
        )
        .await
        .map_err(|_| Error::unhandled())?;
        if !python_truthy(&result["success"]) || result["exit_code"] != 0 {
            return Err(Error::detail(
                StatusCode::BAD_REQUEST,
                detail(&result, &["stderr", "error"], message),
            ));
        }
        Ok(result["stdout"].take())
    }
    async fn apply(&self, action: Action, repo: Option<&str>, git: &Value) -> Result<(), Error> {
        let path = self.request.path.as_str();
        let branch = git_branch(git);
        match action {
            Action::Mkdir => {
                self.run("mkdir_p", vec![path], "Failed to create project folder")
                    .await?;
                return Ok(());
            }
            Action::ExistingEmpty | Action::Select => return Ok(()),
            Action::Clone => {
                if let Some((parent, _)) = path.rsplit_once('/') {
                    let parent = if parent.is_empty() { "/" } else { parent };
                    if parent != "." {
                        self.run("mkdir_p", vec![parent], "Failed to create parent folder")
                            .await?;
                    }
                }
                let mut args = vec![];
                if let Some(branch) = branch {
                    args.extend(["--branch", branch, "--single-branch"])
                }
                args.extend([repo.ok_or_else(Error::unhandled)?, path]);
                self.run("git_clone", args, "Failed to clone Git repository")
                    .await?;
            }
            Action::Reuse => {
                self.run("git_fetch", vec![], "Failed to fetch Git repository")
                    .await?;
                if let Some(branch) = branch {
                    self.run("git_checkout", vec![branch], "Failed to checkout branch")
                        .await?;
                }
            }
        }
        if let Some((name, email)) = store::identity(
            &self.state.devices.mysql,
            self.owner,
            git["domain"].as_str(),
        )
        .await?
        {
            for (key, value) in [("user.name", name), ("user.email", email)] {
                self.run(
                    "git_config",
                    vec![key, &value],
                    &format!("Failed to configure Git {key}"),
                )
                .await?;
            }
        }
        Ok(())
    }
}
