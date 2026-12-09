// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Skill discovery for the plugin release package parser.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};

use super::{Archive, bad_request, normalize_relative};
use crate::http_compat::FastApiError;

pub(super) fn parse_skills(
    archive: &Archive,
    root: &str,
    manifest: &Value,
) -> Result<Vec<Value>, FastApiError> {
    let entries = normalized_entries(archive, root)?;
    let paths = skill_files(&entries, manifest.get("skills"))?;
    paths
        .into_iter()
        .map(|path| {
            let original = entries[path];
            let bytes = archive
                .read(original)
                .ok_or_else(|| bad_request(format!("Missing {original}")))?;
            let text = std::str::from_utf8(bytes).map_err(|_| {
                bad_request(format!(
                    "Plugin Skill file {original} must be UTF-8. Save it as UTF-8 and retry."
                ))
            })?;
            let metadata = skill_frontmatter(text);
            let directory = path.rsplit_once('/').map_or(".", |(parent, _)| parent);
            let fallback = if directory == "." {
                manifest["name"].as_str().unwrap_or_default()
            } else {
                directory.rsplit('/').next().unwrap_or(directory)
            };
            let name = metadata
                .get("name")
                .filter(|name| !name.is_empty())
                .map_or(fallback, String::as_str);
            Ok(json!({
                "name": name,
                "description": metadata.get("description").map_or("", String::as_str),
                "path": directory,
            }))
        })
        .collect()
}

fn normalized_entries<'a>(
    archive: &'a Archive,
    root: &str,
) -> Result<BTreeMap<String, &'a str>, FastApiError> {
    let root = normalize_relative(root);
    let prefix = format!("{root}/");
    let mut entries = BTreeMap::new();
    for original in &archive.names {
        let normalized = normalize_relative(original);
        let relative = if root.is_empty() {
            normalized.as_str()
        } else if let Some(relative) = normalized.strip_prefix(&prefix) {
            relative
        } else {
            continue;
        };
        let path = if original.ends_with('/') {
            format!("{relative}/")
        } else {
            relative.to_owned()
        };
        if entries.insert(path, original.as_str()).is_some() {
            return Err(bad_request("Duplicate normalized path in plugin ZIP"));
        }
    }
    Ok(entries)
}

fn skill_files<'a>(
    entries: &'a BTreeMap<String, &str>,
    declarations: Option<&Value>,
) -> Result<BTreeSet<&'a str>, FastApiError> {
    let mut files = BTreeSet::new();
    collect_skill_files(entries, "skills/", &mut files);
    if let Some(declarations) = declarations {
        let directories = match declarations {
            Value::String(_) => std::slice::from_ref(declarations),
            Value::Array(directories) => directories.as_slice(),
            _ => {
                return Err(bad_request(
                    "Plugin skills must be a path or an array of paths",
                ));
            }
        };
        let mut visited = BTreeSet::new();
        for directory in directories {
            let directory = declared_skill_directory(directory)?;
            if !visited.insert(directory.clone()) {
                continue;
            }
            let mut ancestor = directory.as_str();
            while !ancestor.is_empty() {
                if entries.contains_key(ancestor) {
                    return Err(bad_request("Plugin skill paths must identify directories"));
                }
                ancestor = ancestor.rsplit_once('/').map_or("", |(parent, _)| parent);
            }
            let prefix = if directory.is_empty() {
                directory
            } else {
                format!("{directory}/")
            };
            if let Some((path, _)) = entries.get_key_value(&format!("{prefix}SKILL.md")) {
                files.insert(path.as_str());
            } else if prefix != "skills/" {
                collect_skill_files(entries, &prefix, &mut files);
            }
        }
    } else if !entries
        .range("skills/".to_owned()..)
        .next()
        .is_some_and(|(path, _)| path.starts_with("skills/"))
        && let Some((path, _)) = entries.get_key_value("SKILL.md")
    {
        files.insert(path.as_str());
    }
    Ok(files)
}

fn declared_skill_directory(value: &Value) -> Result<String, FastApiError> {
    let path = value
        .as_str()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| bad_request("Plugin skill paths must be non-empty strings"))?;
    let normalized = normalize_relative(path);
    let drive = normalized
        .as_bytes()
        .get(..2)
        .is_some_and(|prefix| prefix[0].is_ascii_alphabetic() && prefix[1] == b':');
    if path.starts_with('/')
        || path.contains(['\\', '\0'])
        || drive
        || path.split('/').any(|part| part == "..")
    {
        return Err(bad_request(
            "Plugin skill paths must stay inside the plugin",
        ));
    }
    Ok(normalized)
}

fn collect_skill_files<'a>(
    entries: &'a BTreeMap<String, &str>,
    prefix: &str,
    files: &mut BTreeSet<&'a str>,
) {
    for (path, _) in entries
        .range(prefix.to_owned()..)
        .take_while(|(path, _)| path.starts_with(prefix))
    {
        if path == "SKILL.md" || path.ends_with("/SKILL.md") {
            files.insert(path.as_str());
        }
    }
}

fn skill_frontmatter(text: &str) -> BTreeMap<&'static str, String> {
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
    let mut paragraphs = Vec::new();
    let mut paragraph = Vec::new();
    if !folded {
        return lines
            .iter()
            .map(|line| line.get(base_indent..).unwrap_or(line))
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_owned();
    }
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
