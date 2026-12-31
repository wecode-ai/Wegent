// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{CheckRow, RevisionRow, iso_datetime, text};
use serde::Serialize;
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Revision {
    id: i64,
    number: i64,
    requested_version: String,
    snapshot_sha256: String,
    source_tree_sha256: Option<String>,
    status: String,
    release_notes: Option<String>,
    test_notes: Option<String>,
    source_updated_at: Option<String>,
    created_at: String,
    declarations: Vec<Declaration>,
    manifest: Value,
    package_entries: Vec<String>,
    package_entry_count: i64,
    package_entries_truncated: bool,
    capabilities: Vec<String>,
}
#[derive(Clone, Serialize)]
pub(in crate::plugin_publications) struct Declaration {
    key: &'static str,
    label: &'static str,
    declared: bool,
    detected: Option<bool>,
    confirmed: Option<bool>,
    details: Vec<String>,
}
pub(in crate::plugin_publications) fn trim(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.to_owned();
    }
    let mut result: String = s.chars().take(n - 3).collect();
    result.push_str("...");
    result
}
pub(in crate::plugin_publications) fn safe_manifest(
    v: &Value,
    depth: usize,
    budget: &mut usize,
) -> Value {
    static SENSITIVE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new("(?i)password|passwd|secret|token|credential|private[-_ ]?key|api[-_ ]?key|cookie|authorization").unwrap()
    });
    if depth >= 6 || *budget == 0 {
        return "[truncated]".into();
    }
    *budget -= 1;
    match v {
        Value::Object(map) => {
            let mut selected: Vec<_> = map.iter().take(100).collect();
            selected.sort_by_key(|(k, _)| *k);
            let mut out = serde_json::Map::new();
            for (k, v) in selected {
                let k = trim(k, 200);
                if !out.contains_key(&k) {
                    let val = if SENSITIVE.is_match(&k) {
                        "[redacted]".into()
                    } else {
                        safe_manifest(v, depth + 1, budget)
                    };
                    out.insert(k, val);
                }
            }
            if map.len() > 100 {
                out.insert(
                    "__truncated__".into(),
                    format!("{} keys omitted", map.len() - 100).into(),
                );
            }
            Value::Object(out)
        }
        Value::Array(items) => {
            let mut out: Vec<_> = items
                .iter()
                .take(100)
                .map(|i| safe_manifest(i, depth + 1, budget))
                .collect();
            if items.len() > 100 {
                out.push(format!("[{} items omitted]", items.len() - 100).into());
            }
            Value::Array(out)
        }
        Value::String(s) => trim(s, 1000).into(),
        v => v.clone(),
    }
}
fn strings(v: &Value, n: usize) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .take(500)
        .filter_map(Value::as_str)
        .map(|s| trim(s, n))
        .collect()
}
pub(in crate::plugin_publications) fn declarations(d: &Value, cs: &[CheckRow]) -> Vec<Declaration> {
    let command = cs
        .iter()
        .rev()
        .find(|c| c.check_code == "risk.command_declaration");
    [
        (
            "externalNetworkAccess",
            "External network access",
            "externalDomains",
        ),
        (
            "executesCommands",
            "System commands or scripts",
            "commandExamples",
        ),
        ("readsOrWritesLocalFiles", "Local file access", ""),
        ("usesCredentials", "Credential use", ""),
        (
            "applicationPermissions",
            "Application permissions",
            "applicationPermissions",
        ),
    ]
    .into_iter()
    .map(|(key, label, detail)| {
        let check = command.filter(|_| key == "executesCommands");
        let declared = d[key]
            .as_bool()
            .unwrap_or_else(|| d[key].as_array().is_some_and(|v| !v.is_empty()));
        Declaration {
            key,
            label,
            declared,
            detected: check.map(|c| matches!(c.status.as_str(), "warning" | "blocked")),
            confirmed: check.map(|c| c.acknowledged),
            details: strings(&d[detail], usize::MAX),
        }
    })
    .collect()
}
pub(super) fn revision(r: &RevisionRow, checks: &[CheckRow]) -> Revision {
    let entries = r.package_entries_json.0.to_value();
    let manifest = r.manifest_snapshot.0.to_value();
    let decl = r.risk_declaration.0.to_value();
    let caps = r.capabilities_json.0.to_value();
    Revision {
        id: r.id,
        number: r.revision,
        requested_version: r.requested_version.clone(),
        snapshot_sha256: r.snapshot_sha256.clone(),
        source_tree_sha256: text(&r.source_tree_sha256),
        status: r.status.clone(),
        release_notes: text(&r.release_notes),
        test_notes: text(&r.test_notes),
        source_updated_at: (r.source_updated_at != super::super::EPOCH_TIME)
            .then(|| iso_datetime(r.source_updated_at)),
        created_at: iso_datetime(r.created_at),
        declarations: declarations(&decl, checks),
        manifest: safe_manifest(&manifest, 0, &mut 1000),
        package_entries: strings(&entries, 1000),
        package_entry_count: r.package_entry_count,
        package_entries_truncated: r.package_entry_count
            > entries.as_array().map_or(0, |v| v.len() as i64),
        capabilities: strings(&caps, 300),
    }
}
#[test]
fn review_hides_nested_keys_and_limits_depth() {
    let v = serde_json::json!({"a":{"apiKey":"x","list":[[[[1]]]]},"b":true});
    let out = safe_manifest(&v, 0, &mut 1000);
    assert_eq!(out["a"]["apiKey"], "[redacted]");
    assert_eq!(out["a"]["list"][0][0][0][0], "[truncated]");
    assert_eq!(out["b"], true);
}
