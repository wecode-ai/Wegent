// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Archived conversations stay on devices. The server supplies their project
//! identity and combines each device's results in provider order.
use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::{
    CallFailure, RuntimeRequestServices, RuntimeWorkState,
    auth::SessionUser,
    devices::{DeviceItem, DeviceType, list_all_devices},
    http_compat::FastApiError,
    json_compat::{python_str, python_truthy},
    runtime_work_projection::normalize_workspace_path,
};
use brz_http_server::StatusCode;
use chrono::{DateTime, Local, NaiveDateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Value, json};

const SLOW_REQUEST: Duration = Duration::from_secs(3);

fn log_request_id() -> Option<std::sync::Arc<str>> {
    crate::http_compat::fallback::request_log_context().and_then(|(_, id)| id)
}

mod archive_selection;
mod mutation_request;
mod mutations;
mod projects;
use projects::Project;

#[derive(Default)]
struct Filter {
    device_id: Option<String>,
    workspace_path: Option<String>,
    project_id: Option<i64>,
    runtime_project_key: Option<String>,
    search: Option<String>,
    source: String,
    sort: String,
}

impl Filter {
    fn parse(body: Option<Value>) -> Result<Self, FastApiError> {
        let body = body.filter(|v| !v.is_null()).unwrap_or_else(|| json!({}));
        if !body.is_object() {
            return Err(FastApiError::request_validation([
                json!({"type":"model_attributes_type","loc":["body"],"msg":"Input should be a valid dictionary or object to extract fields from","input":body}),
            ]));
        }
        let mut errors = Vec::new();
        let mut text = |name: &str, alias: &str| {
            let value = body.get(name).or_else(|| body.get(alias))?;
            if value.is_null() {
                return None;
            }
            if let Some(s) = value.as_str() {
                return Some(s.to_owned());
            }
            errors.push(json!({"type":"string_type","loc":["body",name],"msg":"Input should be a valid string","input":value}));
            None
        };
        let mut request = Self {
            device_id: text("deviceId", "device_id"),
            workspace_path: text("workspacePath", "workspace_path"),
            runtime_project_key: text("runtimeProjectKey", "runtime_project_key"),
            search: text("search", "search"),
            ..Self::default()
        };
        if let Some(v) = body
            .get("projectId")
            .or_else(|| body.get("project_id"))
            .filter(|v| !v.is_null())
        {
            request.project_id = projects::integer(v);
            match request.project_id {
                Some(id) if id<1 => errors.push(json!({"type":"greater_than_equal","loc":["body","projectId"],"msg":"Input should be greater than or equal to 1","input":v,"ctx":{"ge":1}})),
                None => errors.push(json!({"type":"int_parsing","loc":["body","projectId"],"msg":"Input should be a valid integer, unable to parse string as an integer","input":v})),
                _=>{}
            }
        }
        for (name, allowed, dest) in [
            ("source", ["all", "local", "cloud"], &mut request.source),
            (
                "sort",
                ["updated", "created", "alphabetical"],
                &mut request.sort,
            ),
        ] {
            match body.get(name) {
                None => *dest = allowed[0].into(),
                Some(v) if v.as_str().is_some_and(|s| allowed.contains(&s)) => {
                    *dest = v.as_str().unwrap().into()
                }
                Some(v) => {
                    let expected =
                        format!("'{}', '{}' or '{}'", allowed[0], allowed[1], allowed[2]);
                    errors.push(json!({"type":"literal_error","loc":["body",name],"msg":format!("Input should be {expected}"),"input":v,"ctx":{"expected":expected}}))
                }
            }
        }
        if errors.is_empty() {
            Ok(request)
        } else {
            Err(FastApiError::request_validation(errors))
        }
    }

    fn payload(&self) -> Result<Value, FastApiError> {
        let mut payload = json!({});
        if let Some(path) = self.workspace_path.as_deref().filter(|s| !s.is_empty()) {
            payload["workspacePath"] =
                Value::String(normalize_workspace_path(path).ok_or_else(FastApiError::unhandled)?);
        }
        if let Some(search) = self.search.as_deref().filter(|s| !s.is_empty()) {
            payload["search"] = Value::String(search.trim().to_owned());
        }
        Ok(payload)
    }

    fn includes(&self, item: &Item) -> bool {
        self.project_id.is_none_or(|id| item.project_id == Some(id))
            && self
                .runtime_project_key
                .as_deref()
                .is_none_or(|k| k.is_empty() || item.project_key == k)
            && self.search.as_deref().is_none_or(|s| {
                format!(
                    "{} {} {} {}",
                    item.title, item.project_name, item.workspace_path, item.task_id
                )
                .to_lowercase()
                .contains(&s.trim().to_lowercase())
            })
    }
}

fn source(kind: DeviceType) -> &'static str {
    match kind {
        DeviceType::App | DeviceType::Local => "local",
        DeviceType::Cloud | DeviceType::Remote => "cloud",
    }
}

fn address<'a>(device: &'a Value, id: &'a str) -> &'a str {
    let string = |v: &'a Value| v.as_str().map(str::trim).filter(|v| !v.is_empty());
    for key in [
        "runtime_transfer_host",
        "runtimeTransferHost",
        "client_ip",
        "clientIp",
        "ip",
        "ip_address",
        "ipAddress",
        "private_ip",
        "privateIp",
        "public_ip",
        "publicIp",
        "host",
        "hostname",
    ] {
        if let Some(value) = string(&device[key]) {
            return value;
        }
    }
    for config in [
        "remote_config",
        "remoteConfig",
        "cloud_config",
        "cloudConfig",
    ] {
        for key in [
            "ip",
            "ipAddress",
            "host",
            "hostname",
            "deviceId",
            "deviceName",
        ] {
            if let Some(value) = string(&device[config][key]) {
                return value;
            }
        }
    }
    string(&device["device_id"]).unwrap_or(id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    id: String,
    task_id: String,
    thread_id: Option<String>,
    title: String,
    model_name: Option<String>,
    model_provider: Option<String>,
    project_id: Option<i64>,
    project_key: String,
    project_name: String,
    workspace_path: String,
    workspace_kind: String,
    device_id: String,
    device_name: String,
    device_address: String,
    source: &'static str,
    runtime: Option<String>,
    runtime_handle: Option<Value>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

struct Device<'a> {
    id: &'a str,
    name: &'a str,
    address: &'a str,
    source: &'static str,
}

struct ProjectIndex<'a> {
    by_device_path: HashMap<&'a str, HashMap<&'a str, &'a Project>>,
}

impl<'a> ProjectIndex<'a> {
    fn new(projects: &'a [Project]) -> Self {
        let mut by_device_path: HashMap<&'a str, HashMap<&'a str, &'a Project>> =
            HashMap::with_capacity(projects.len());
        // Python processes mappings newest first and overwrites duplicate keys,
        // so the oldest mapping for one device/path pair remains authoritative.
        for project in projects {
            by_device_path
                .entry(project.device.as_str())
                .or_default()
                .insert(project.path.as_str(), project);
        }
        Self { by_device_path }
    }

    fn find(&self, device: &str, path: &str) -> Option<&'a Project> {
        self.by_device_path.get(device)?.get(path).copied()
    }
}

fn normalize_item(
    raw: &Value,
    device: &Device<'_>,
    projects: &ProjectIndex<'_>,
) -> Result<Option<Item>, FastApiError> {
    let Some(task) = ["taskId", "localTaskId", "local_task_id", "id"]
        .iter()
        .map(|k| &raw[*k])
        .find(|v| python_truthy(v))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return Ok(None);
    };
    let Some(path) = raw["workspacePath"]
        .as_str()
        .and_then(normalize_workspace_path)
    else {
        return Ok(None);
    };
    let project = projects.find(device.id, &path);
    let project_key = project.map_or_else(
        || format!("{}:{path}", device.id),
        |p| format!("project:{}", p.id),
    );
    let project_name = project
        .and_then(|p| p.name.as_deref())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.rsplit('/').next().unwrap_or(""))
        .to_owned();
    let kind = if python_truthy(&raw["workspaceKind"]) {
        raw["workspaceKind"].as_str().unwrap_or("")
    } else {
        "workspace"
    };
    if !matches!(kind, "workspace" | "worktree" | "chat")
        || !matches!(&raw["threadId"], Value::String(_) | Value::Null)
    {
        return Err(FastApiError::unhandled());
    }
    let title = if python_truthy(&raw["title"]) {
        python_str(&raw["title"])
    } else {
        task.to_owned()
    };
    let text = |key: &str| raw[key].as_str().map(str::to_owned);
    Ok(Some(Item {
        id: format!("{}:{}", device.id, task.trim()),
        task_id: task.trim().into(),
        thread_id: text("threadId"),
        title: title.trim().into(),
        model_name: text("modelName"),
        model_provider: text("modelProvider"),
        project_id: project.map(|p| p.id),
        project_key,
        project_name,
        workspace_path: path,
        workspace_kind: kind.into(),
        device_id: device.id.into(),
        device_name: if device.name.is_empty() {
            device.id
        } else {
            device.name
        }
        .into(),
        device_address: device.address.into(),
        source: device.source,
        runtime: text("runtime").filter(|r| matches!(r.as_str(), "codex" | "claude_code" | "acp")),
        runtime_handle: raw["runtimeHandle"]
            .is_object()
            .then(|| raw["runtimeHandle"].clone()),
        created_at: timestamp(&raw["createdAt"]),
        updated_at: timestamp(&raw["updatedAt"]),
    }))
}

fn timestamp(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        return (!s.trim().is_empty()).then(|| s.trim().to_owned());
    }
    let mut n = v.as_f64()?;
    if n.abs() >= 10_000_000_000.0 {
        n /= 1000.0
    }
    if !(-62135596800.0..253402300800.0).contains(&n) {
        return None;
    }
    let ts = DateTime::<Utc>::from_timestamp_micros((n * 1e6).round_ties_even() as i64)?;
    Some(ts.to_rfc3339_opts(
        if ts.timestamp_subsec_micros() == 0 {
            SecondsFormat::Secs
        } else {
            SecondsFormat::Micros
        },
        true,
    ))
}

fn time_key(value: Option<&str>) -> i64 {
    let Some(s) = value else { return 0 };
    if let Ok(t) = DateTime::parse_from_rfc3339(s) {
        return t.timestamp_micros();
    }
    let naive = NaiveDateTime::parse_from_str(&s.replace('T', " "), "%Y-%m-%d %H:%M:%S%.f")
        .ok()
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .ok()?
                .and_hms_opt(0, 0, 0)
        });
    naive
        .and_then(|t| t.and_local_timezone(Local).earliest())
        .map_or(0, |t| t.timestamp_micros())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Group<'a> {
    project_id: Option<i64>,
    project_key: &'a str,
    project_name: &'a str,
    count: usize,
}

fn response(mut items: Vec<Item>, sort: &str) -> Value {
    match sort {
        "alphabetical" => items.sort_by_cached_key(|i| i.title.to_lowercase()),
        "created" => {
            items.sort_by_cached_key(|i| std::cmp::Reverse(time_key(i.created_at.as_deref())))
        }
        _ => items.sort_by_cached_key(|i| {
            std::cmp::Reverse(time_key(
                i.updated_at.as_deref().or(i.created_at.as_deref()),
            ))
        }),
    }
    let mut groups: Vec<Group<'_>> = Vec::new();
    let mut group_index: HashMap<(Option<i64>, &str, &str), usize> = HashMap::new();
    for i in &items {
        let key = (
            i.project_id,
            i.project_key.as_str(),
            i.project_name.as_str(),
        );
        if let Some(index) = group_index.get(&key) {
            groups[*index].count += 1;
        } else {
            group_index.insert(key, groups.len());
            groups.push(Group {
                project_id: i.project_id,
                project_key: &i.project_key,
                project_name: &i.project_name,
                count: 1,
            });
        }
    }
    groups.sort_by_cached_key(|g| g.project_name.to_lowercase());
    json!({"items":items,"projectGroups":groups,"total":items.len()})
}

#[brz_http_server::post("/api/runtime-work/archived-conversations/list")]
async fn list(
    #[inject(state)] state: &RuntimeWorkState,
    #[header("x-request-id")] request_id: Option<String>,
    #[auth] user: SessionUser,
    body: Option<Value>,
) -> Result<Value, FastApiError> {
    let started = Instant::now();
    let filter = Filter::parse(body)?;
    let owner = i64::from(user.id);
    let mut devices = list_all_devices(&state.devices, user.id, request_id.as_deref()).await?;
    if let Some(selected) = filter.device_id.as_deref().filter(|id| !id.is_empty()) {
        if crate::device_identity::resolve_owned_device_alias(&state.devices.mysql, owner, selected)
            .await
            .map_err(|_| FastApiError::unhandled())?
            .is_none()
            && crate::device_identity::resolve_runtime_route_identity(
                &state.devices.mysql,
                owner,
                selected,
            )
            .await
            .map_err(|_| FastApiError::unhandled())?
            .is_none()
        {
            return Err(FastApiError::detail(
                StatusCode::NOT_FOUND,
                "Device not found or access denied",
            ));
        }
        devices.retain(|device| device.device_id() == selected);
    }
    let devices_done = Instant::now();
    let projects = projects::load(&state.devices.mysql, owner).await?;
    let projects = ProjectIndex::new(&projects);
    let services = RuntimeRequestServices {
        auth: &state.auth,
        mysql: &state.devices.mysql,
        transport: state.devices.as_ref().into(),
        proxy: state.proxy.as_ref(),
    };
    let mut items = Vec::new();
    let projects_done = Instant::now();
    let mut rpc_total = Duration::ZERO;
    let mut slowest = Duration::ZERO;
    let mut attempted = 0usize;
    let mut failed = 0usize;
    let mut timed_out = 0usize;
    for device in devices {
        if !eligible(&device, &filter) {
            continue;
        }
        let id = device.device_id();
        let payload = filter.payload()?;
        let rpc_started = Instant::now();
        let result = crate::call_owned_runtime(
            &services,
            owner,
            id,
            "runtime.archived_conversations.list",
            payload,
            30,
            false,
            None,
        )
        .await;
        let elapsed = rpc_started.elapsed();
        attempted += 1;
        rpc_total += elapsed;
        slowest = slowest.max(elapsed);
        let result = match result {
            Ok(value) => value,
            Err(CallFailure::Rpc(error)) => {
                failed += 1;
                timed_out += usize::from(error.code == "runtime_rpc_timeout");
                continue;
            }
            Err(CallFailure::Internal) => return Err(FastApiError::unhandled()),
        };
        let data = serde_json::to_value(&device).map_err(|_| FastApiError::unhandled())?;
        let device = Device {
            id,
            name: device.name(),
            address: address(&data, id),
            source: source(device.device_type()),
        };
        for raw in result
            .get("items")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let Some(item) = normalize_item(raw, &device, &projects)?
                && filter.includes(&item)
            {
                items.push(item)
            }
        }
    }
    let count = items.len();
    let result = response(items, &filter.sort);
    let elapsed = started.elapsed();
    if elapsed >= SLOW_REQUEST {
        tracing::warn!(
            request_id = ?log_request_id(),
            total_ms = elapsed.as_millis() as u64,
            devices_ms = (devices_done - started).as_millis() as u64,
            projects_ms = (projects_done - devices_done).as_millis() as u64,
            rpc_ms = rpc_total.as_millis() as u64,
            max_rpc_ms = slowest.as_millis() as u64,
            processing_ms = elapsed.saturating_sub(projects_done - started).saturating_sub(rpc_total).as_millis() as u64,
            attempted, failed, timed_out, count,
            "slow archived conversation list"
        );
    }
    Ok(result)
}

fn eligible(device: &DeviceItem, filter: &Filter) -> bool {
    !device.device_id().is_empty()
        && matches!(device.status(), "online" | "busy")
        && (filter.source == "all" || filter.source == source(device.device_type()))
}

#[cfg(test)]
mod tests;
