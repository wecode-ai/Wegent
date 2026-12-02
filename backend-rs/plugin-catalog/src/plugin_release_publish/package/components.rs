// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Plugin component inventory discovery (`PluginPackageParser._parse_*`):
//! skills, markdown path components, JSON path components, binaries, and MCP
//! servers.

use serde_json::{Value, json};

use crate::http_compat::FastApiError;

use super::{Archive, py_truthy, read_optional_json};

fn python_stem(name: &str) -> String {
    let basename = name.rsplit('/').next().unwrap_or(name);
    match basename.rfind('.') {
        Some(index) if index > 0 => basename[..index].to_owned(),
        _ => basename.to_owned(),
    }
}

fn python_name(name: &str) -> String {
    name.rsplit('/').next().unwrap_or(name).to_owned()
}

pub(super) fn parse_markdown_files(root: &str, names: &[&String], folder: &str) -> Vec<Value> {
    let prefix = format!("{root}{folder}/");
    let mut matched = names
        .iter()
        .filter(|name| name.starts_with(&prefix) && name.ends_with(".md"))
        .collect::<Vec<_>>();
    matched.sort();
    matched
        .into_iter()
        .map(|name| {
            json!({
                "name": python_stem(name),
                "path": &name[root.len()..],
            })
        })
        .collect()
}

pub(super) fn parse_json_file_components(
    root: &str,
    names: &[&String],
    marker: &str,
) -> Vec<Value> {
    if let Some(marker) = marker.strip_prefix('.') {
        let marker = format!(".{marker}");
        let path = format!("{root}{marker}");
        return if names.contains(&&path) {
            vec![json!({"name": marker, "path": marker})]
        } else {
            Vec::new()
        };
    }
    let prefix = format!("{root}{marker}/");
    let mut matched = names
        .iter()
        .filter(|name| name.starts_with(&prefix) && name.ends_with(".json"))
        .collect::<Vec<_>>();
    matched.sort();
    matched
        .into_iter()
        .map(|name| {
            json!({
                "name": python_stem(name),
                "path": &name[root.len()..],
            })
        })
        .collect()
}

pub(super) fn parse_bin_files(root: &str, names: &[&String]) -> Vec<Value> {
    let prefix = format!("{root}bin/");
    let mut matched = names
        .iter()
        .filter(|name| name.starts_with(&prefix))
        .collect::<Vec<_>>();
    matched.sort();
    matched
        .into_iter()
        .map(|name| {
            json!({
                "name": python_name(name),
                "path": &name[root.len()..],
            })
        })
        .collect()
}

pub(super) fn parse_mcps(
    archive: &Archive,
    root: &str,
    manifest: &Value,
) -> Result<Vec<Value>, FastApiError> {
    let raw = &manifest["mcpServers"];
    let data = if raw.is_object() {
        Some(raw.clone())
    } else if let Some(path) = raw.as_str().filter(|value| !value.trim().is_empty()) {
        read_optional_json(archive, &join_root_path(root, path.trim()))?
    } else {
        read_optional_json(archive, &format!("{root}.mcp.json"))?
    };
    let Some(data) = data.filter(py_truthy) else {
        return Ok(Vec::new());
    };
    let Some(servers) = mcp_server_map(&data) else {
        return Ok(Vec::new());
    };
    let Some(servers) = servers.as_object() else {
        return Ok(Vec::new());
    };
    let mut items = servers.iter().collect::<Vec<_>>();
    items.sort_by_key(|(name, _)| *name);
    Ok(items
        .into_iter()
        .map(|(name, server)| {
            json!({
                "name": name,
                "server": if server.is_object() { server.clone() } else { json!({}) },
            })
        })
        .collect())
}

fn mcp_server_map(data: &Value) -> Option<Value> {
    if let Some(servers) = data.get("mcp_servers") {
        return servers.is_object().then(|| servers.clone());
    }
    if let Some(servers) = data.get("mcpServers") {
        return servers.is_object().then(|| servers.clone());
    }
    Some(data.clone())
}

fn join_root_path(root: &str, path: &str) -> String {
    let normalized = path.strip_prefix("./").unwrap_or(path);
    format!("{root}{normalized}")
}
