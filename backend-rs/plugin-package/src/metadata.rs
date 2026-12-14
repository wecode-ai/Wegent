// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Manifest metadata is validated before a mirrored release enters review.

mod auth;
use super::package::{File, normalize, read_json, text};
use anyhow::{Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

pub fn components(files: &BTreeMap<String, File>, root: &str, manifest: &Value) -> Result<Value> {
    let mut value = json!({"skills":[],"commands":[],"agents":[],"hooks":[],"mcps":[],"connectors":[],"lsps":[],"monitors":[],"bins":[]});
    for (name, file) in files {
        if file.directory {
            continue;
        }
        let Some(relative) = name.strip_prefix(root) else {
            continue;
        };
        let path = Path::new(relative);
        for (folder, suffix, key) in [
            ("commands/", ".md", "commands"),
            ("agents/", ".md", "agents"),
            ("hooks/", ".json", "hooks"),
            ("monitors/", ".json", "monitors"),
        ] {
            if relative.starts_with(folder) && relative.ends_with(suffix) {
                value[key].as_array_mut().unwrap().push(json!({"name":path.file_stem().and_then(|v|v.to_str()).unwrap_or(""),"path":relative}));
            }
        }
        if relative == ".lsp.json" {
            value["lsps"]
                .as_array_mut()
                .unwrap()
                .push(json!({"name":relative,"path":relative}));
        }
        if relative.starts_with("bin/") {
            value["bins"].as_array_mut().unwrap().push(json!({"name":path.file_name().and_then(|v|v.to_str()).unwrap_or(""),"path":relative}));
        }
        if relative.starts_with("skills/") && relative.ends_with("/SKILL.md") {
            let parent = path.parent().unwrap();
            let metadata = std::str::from_utf8(&file.bytes)
                .map(skill_frontmatter)
                .unwrap_or_default();
            value["skills"].as_array_mut().unwrap().push(json!({"name":metadata.get("name").filter(|v|!v.is_empty()).map_or_else(||parent.file_name().and_then(|v|v.to_str()).unwrap_or("").to_owned(),|v|v.clone()),"description":metadata.get("description").cloned().unwrap_or_default(),"path":parent.to_str().unwrap_or("")}));
        }
    }
    let servers = if manifest["mcpServers"].is_object() {
        Some(manifest["mcpServers"].clone())
    } else {
        let path = manifest["mcpServers"]
            .as_str()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or(".mcp.json")
            .trim()
            .trim_start_matches("./");
        read_json(files, &format!("{root}{path}"))?
    };
    if let Some(data) = servers {
        let map = if data.get("mcp_servers").is_some() {
            &data["mcp_servers"]
        } else if data.get("mcpServers").is_some() {
            &data["mcpServers"]
        } else {
            &data
        };
        if let Some(map) = map.as_object() {
            let mut items = map.iter().collect::<Vec<_>>();
            items.sort_by_key(|(key, _)| *key);
            value["mcps"]=json!(items.into_iter().map(|(name,server)|json!({"name":name,"server":if server.is_object(){server.clone()}else{json!({})}})).collect::<Vec<_>>());
        }
    }
    value["connectors"] = auth::connectors(files, root, manifest)?;
    if let Some(settings) = read_json(files, &format!("{root}settings.json"))? {
        value["settings"] = settings;
    }
    if let Some(manifest) = read_json(files, &format!("{root}.wework-plugin/plugin.json"))? {
        value["workbench"] = workbench(files, root, &manifest)?;
    }
    Ok(value)
}

/// Read the Skill identity fields with the Source's frontmatter rules.
///
/// The Source scans `name` and `description` at the frontmatter's own
/// indentation, so nested mapping fields cannot override them, and it expands
/// literal (`|`) and folded (`>`) block scalars plus quoted inline values.
/// Shared with the plugin release parser so both use one Source-compatible
/// implementation.
pub fn skill_frontmatter(text: &str) -> BTreeMap<&'static str, String> {
    let mut lines = text.lines();
    let mut metadata = BTreeMap::new();
    if lines.next().map(str::trim) != Some("---") {
        return metadata;
    }
    let header = lines
        .take_while(|line| line.trim() != "---")
        .collect::<Vec<_>>();
    let base_indent = header
        .iter()
        .filter(|line| is_mapping_line(line))
        .map(|line| indent(line))
        .min()
        .unwrap_or(0);
    let mut lines = header.into_iter().peekable();
    while let Some(line) = lines.next() {
        if indent(line) > base_indent || !is_mapping_line(line) {
            continue;
        }
        let (key, value) = line.split_once(':').unwrap();
        let key = match key.trim() {
            "name" => "name",
            "description" => "description",
            _ => continue,
        };
        let value = value.trim();
        let value = match value.as_bytes().first() {
            Some(b'|' | b'>') => {
                let mut block = Vec::new();
                while lines.peek().is_some_and(|next| {
                    next.trim().is_empty() || indent(next) > base_indent || !next.contains(':')
                }) {
                    block.push(lines.next().unwrap());
                }
                block_value(&block, value.starts_with('>'))
            }
            _ => inline_value(value),
        };
        metadata.insert(key, value);
    }
    metadata
}

fn indent(line: &str) -> usize {
    line.len() - line.trim_start().len()
}

fn is_mapping_line(line: &str) -> bool {
    !line.trim_start().starts_with('#') && line.contains(':')
}

fn block_value(lines: &[&str], folded: bool) -> String {
    let base_indent = lines
        .iter()
        .filter(|line| !line.trim().is_empty())
        .map(|line| indent(line))
        .min()
        .unwrap_or(0);
    if !folded {
        return lines
            .iter()
            .map(|line| line.get(base_indent..).unwrap_or(line))
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_owned();
    }
    let mut paragraphs = Vec::new();
    let mut paragraph = Vec::new();
    for line in lines
        .iter()
        .map(|line| line.trim())
        .chain(std::iter::once(""))
    {
        if line.is_empty() {
            if !paragraph.is_empty() {
                paragraphs.push(paragraph.join(" "));
                paragraph.clear();
            }
        } else {
            paragraph.push(line);
        }
    }
    paragraphs.join("\n")
}

fn inline_value(value: &str) -> String {
    if let Some(unquoted) = value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
    {
        return serde_json::from_str(value).unwrap_or_else(|_| unquoted.to_owned());
    }
    if let Some(unquoted) = value
        .strip_prefix('\'')
        .and_then(|value| value.strip_suffix('\''))
    {
        return unquoted.replace("''", "'");
    }
    value.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skill_frontmatter_matches_shared_source_cases() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../shared/protocol/plugin_skill_frontmatter_cases.json"
        )))
        .unwrap();
        for case in cases {
            let metadata = skill_frontmatter(case["content"].as_str().unwrap());
            let name = metadata
                .get("name")
                .filter(|name| !name.is_empty())
                .cloned()
                .unwrap_or_else(|| "example".to_owned());
            assert_eq!(name, case["skill_name"], "case={}", case["name"]);
            assert_eq!(
                metadata.get("description").cloned().unwrap_or_default(),
                case["description"],
                "case={}",
                case["name"]
            );
        }
    }

    #[test]
    fn skill_frontmatter_expands_indented_and_chomped_block_scalars() {
        for (content, expected) in [
            (
                "---\n  name: review\n  description: |\n    First line\n    second line\n---\n",
                "First line\nsecond line",
            ),
            (
                "---\n  name: review\n  description: |-\n    First line\n    second line\n---\n",
                "First line\nsecond line",
            ),
            (
                "---\n  name: review\n  description: >\n    First line\n    second line\n\n    Next paragraph\n---\n",
                "First line second line\nNext paragraph",
            ),
            (
                "---\n  name: review\n  description: >-\n    First line\n    second line\n\n    Next paragraph\n---\n",
                "First line second line\nNext paragraph",
            ),
        ] {
            assert_eq!(
                skill_frontmatter(content)
                    .get("description")
                    .cloned()
                    .unwrap_or_default(),
                expected,
                "content={content:?}"
            );
        }
    }
}

pub fn interface(files: &BTreeMap<String, File>, root: &str, raw: &Value) -> Result<Value> {
    if !raw.is_object() {
        return Ok(json!({}));
    }
    // Keep the public PluginInterface order used by the Python package writer.
    let mut interface = json!({});
    for key in [
        "displayName",
        "shortDescription",
        "longDescription",
        "developerName",
        "category",
    ] {
        if let Some(text) = text(&raw[key]) {
            interface[key] = text.into();
        }
    }
    let items = |key: &str| {
        raw[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(text)
            .collect::<Vec<_>>()
    };
    interface["capabilities"] = json!(items("capabilities"));
    for (key, alias) in [
        ("websiteUrl", "websiteURL"),
        ("privacyPolicyUrl", "privacyPolicyURL"),
        ("termsOfServiceUrl", "termsOfServiceURL"),
    ] {
        if let Some(text) = text(&raw[key]).or_else(|| text(&raw[alias])) {
            interface[key] = text.into();
        }
    }
    let prompts = if let Some(prompt) = raw["defaultPrompt"].as_str() {
        vec![prompt.trim().to_owned()]
    } else {
        raw["defaultPrompt"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .take(3)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    if !prompts.is_empty() && prompts.iter().any(|p| !p.is_empty()) {
        interface["defaultPrompt"] = json!(prompts);
    }
    for key in ["brandColor", "composerIcon", "logo", "logoDark"] {
        if let Some(text) = text(&raw[key]) {
            interface[key] = text.into();
        }
    }
    interface["screenshots"] = json!(items("screenshots"));
    for key in ["composerIcon", "logo", "logoDark"] {
        let Some(path) = interface[key].as_str() else {
            continue;
        };
        let path = path.trim_start_matches("./");
        if path.contains(':') || path.starts_with('/') || path.split('/').any(|p| p == "..") {
            continue;
        }
        let media = match Path::new(path)
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or("")
            .to_lowercase()
            .as_str()
        {
            "gif" => "image/gif",
            "jpeg" | "jpg" => "image/jpeg",
            "png" => "image/png",
            "svg" => "image/svg+xml",
            "webp" => "image/webp",
            _ => continue,
        };
        if let Some(file) = files.get(&format!("{root}{path}"))
            && file.bytes.len() <= 512 * 1024
        {
            interface[key] = format!("data:{media};base64,{}", STANDARD.encode(&file.bytes)).into();
        }
    }
    Ok(interface)
}

#[cfg(test)]
#[test]
fn interface_serializes_in_the_source_model_field_order() {
    let raw = json!({
        "screenshots": ["example.png"],
        "defaultPrompt": "Choose a plugin",
        "websiteURL": "https://example.test",
        "logo": "logo.png",
        "capabilities": ["Review"],
        "displayName": "Example",
        "category": "Tool",
    });
    let parsed = interface(&BTreeMap::new(), "", &raw).unwrap();
    assert_eq!(
        parsed
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            "displayName",
            "category",
            "capabilities",
            "websiteUrl",
            "defaultPrompt",
            "logo",
            "screenshots",
        ]
    );
    assert_eq!(parsed["websiteUrl"], "https://example.test");
    assert_eq!(parsed["defaultPrompt"], json!(["Choose a plugin"]));
}

fn workbench(files: &BTreeMap<String, File>, root: &str, raw: &Value) -> Result<Value> {
    if text(&raw["apiVersion"]).as_deref().unwrap_or("1") != "1" {
        bail!("Unsupported workbench API version")
    }
    let required = raw["required"].as_bool().unwrap_or(false);
    let pinned = raw["pinnedToClientVersion"].as_bool().unwrap_or(false);
    let version = text(&raw["clientVersion"]);
    if required && !pinned || pinned && version.is_none() {
        bail!("Required workbench plugins must pin a client version")
    }
    let mut value = json!({"apiVersion":"1","required":required,"pinnedToClientVersion":pinned});
    if let Some(version) = version {
        value["clientVersion"] = version.into();
    }
    for (kind, field) in [("frontend", "entry"), ("desktop", "command")] {
        let declaration = &raw[kind];
        if declaration.is_null() {
            continue;
        }
        if !declaration.is_object() {
            bail!("Workbench declaration must be an object")
        }
        let path = text(&declaration[field])
            .ok_or_else(|| anyhow::anyhow!("Workbench package path is missing"))?;
        let path = normalize(&path)?;
        if path.is_empty()
            || files
                .get(&format!("{root}{path}"))
                .is_none_or(|file| file.directory)
        {
            bail!("Workbench entry is missing")
        }
        let digest = text(&declaration["sha256"])
            .unwrap_or_default()
            .to_lowercase();
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("Workbench SHA-256 is invalid")
        }
        let mut parsed = json!({field:path,"sha256":digest});
        if kind == "frontend" {
            parsed["export"] = text(&declaration["export"])
                .unwrap_or_else(|| "default".into())
                .into();
        } else {
            for key in ["args", "capabilities"] {
                let items = match declaration.get(key) {
                    None | Some(Value::Null) => vec![],
                    Some(Value::Array(items)) if items.iter().all(Value::is_string) => {
                        items.clone()
                    }
                    _ => bail!("Workbench arguments must be string arrays"),
                };
                parsed[key] = json!(if key == "capabilities" {
                    items
                        .into_iter()
                        .filter_map(|v| text(&v))
                        .map(Value::String)
                        .collect::<Vec<_>>()
                } else {
                    items
                });
            }
        }
        value[kind] = parsed;
    }
    if value.get("frontend").is_none() && value.get("desktop").is_none() {
        bail!("Workbench plugin must declare frontend or desktop")
    }
    Ok(value)
}
