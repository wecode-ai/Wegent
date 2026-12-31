// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Inspect a publication snapshot once for automatic checks, reviewer metadata,
//! and (only for slug submissions) personal release publication.

use std::collections::BTreeSet;

use serde_json::Value;

use super::detail::{safe_manifest, trim};
use crate::http_compat::FastApiError;
use crate::plugin_release_publish::{UploadInfo, artifact, inspect_package};

mod checks;
pub(super) use checks::Check;

pub(super) struct Inspection {
    pub parsed: UploadInfo,
    pub security_report: Value,
    pub checks: Vec<Check>,
    pub status: &'static str,
    pub risk_level: &'static str,
    pub source_tree_sha256: String,
    pub manifest_snapshot: Value,
    pub package_entries: Vec<String>,
    pub package_entry_count: usize,
    pub capabilities: Vec<String>,
    pub release_tree_validation: Result<(), FastApiError>,
}

fn detail(error: FastApiError) -> String {
    error
        .detail_message()
        .unwrap_or("Invalid plugin ZIP")
        .to_owned()
}

pub(super) fn inspect(
    package: &[u8],
    slug: &str,
    version: &str,
    declaration: &Value,
    test_notes: &str,
) -> Result<Inspection, String> {
    let (parsed, security_report, entries) = inspect_package(package).map_err(detail)?;
    if parsed.name != slug {
        return Err("Plugin manifest name does not match the submitted slug".into());
    }
    if parsed.version.as_deref() != Some(version) {
        return Err("Plugin manifest version does not match requestedVersion".into());
    }
    let files = artifact::canonical_plugin_files(package, entries).map_err(detail)?;
    let checks = checks::automatic(&parsed, &security_report, declaration, test_notes);
    let (status, risk_level) = checks::outcome(&checks);
    Ok(Inspection {
        manifest_snapshot: safe_manifest(&parsed.manifest, 0, &mut 1000),
        capabilities: inventory(&parsed),
        source_tree_sha256: artifact::canonical_source_tree_sha256_from_files(&files),
        package_entries: files
            .keys()
            .take(500)
            .map(|path| trim(path, 1000))
            .collect(),
        package_entry_count: files.len(),
        release_tree_validation: artifact::validate_release_tree(&files),
        parsed,
        security_report,
        checks,
        status,
        risk_level,
    })
}

fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn inventory(parsed: &UploadInfo) -> Vec<String> {
    let mut result = Vec::new();
    let mut seen = BTreeSet::new();
    let mut append = |kind: &str, name: &str| {
        if result.len() < 500 {
            let capability = trim(format!("{kind}:{name}").trim(), 300);
            if seen.insert(capability.clone()) {
                result.push(capability);
            }
        }
    };
    let components = &parsed.components;
    for group in [
        "skills",
        "commands",
        "agents",
        "hooks",
        "mcps",
        "connectors",
        "lsps",
        "monitors",
        "bins",
    ] {
        for item in items(&components[group]) {
            if let Some(name) = ["name", "slug"]
                .iter()
                .filter_map(|key| item[*key].as_str())
                .find(|s| !s.is_empty())
            {
                append(&group[..group.len() - 1], name);
            }
        }
    }
    let workbench = &components["workbench"];
    if workbench["frontend"]
        .as_object()
        .is_some_and(|map| !map.is_empty())
    {
        append("workbench", "frontend");
    }
    let desktop = &workbench["desktop"];
    if desktop.is_object() {
        append("workbench", "desktop");
        for capability in items(&desktop["capabilities"]).filter_map(Value::as_str) {
            append("workbench", capability);
        }
    }
    if let Some(interface) = &parsed.interface {
        for capability in items(&interface["capabilities"]).filter_map(Value::as_str) {
            append("interface", capability);
        }
    }
    result
}

#[test]
fn undeclared_commands_block_publication_without_changing_snapshot_identity() {
    use serde_json::json;
    use std::io::{Cursor, Write};
    use zip::{ZipWriter, write::SimpleFileOptions};

    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (path, content) in [
        ("demo/commands/run.md", "run"),
        ("demo/plugin-risk.json", "{}"),
        (
            "demo/.codex-plugin/plugin.json",
            r#"{"name":"demo","version":"1.0.0","apiKey":"redact me"}"#,
        ),
    ] {
        zip.start_file(path, SimpleFileOptions::default()).unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }
    let package = zip.finish().unwrap().into_inner();
    let submit = |declared| {
        inspect(
            &package,
            "demo",
            "1.0.0",
            &json!({"executesCommands":declared}),
            "verified",
        )
        .unwrap()
    };
    let blocked = submit(false);
    assert_eq!(blocked.status, "automatic_check_failed");
    assert_eq!(blocked.risk_level, "critical");
    assert_eq!(blocked.manifest_snapshot["apiKey"], "[redacted]");
    assert_eq!(blocked.capabilities, ["command:run"]);
    assert_eq!(
        blocked.package_entries,
        [".codex-plugin/plugin.json", "commands/run.md"]
    );
    // Legacy's hash includes original manifest bytes, not the review projection.
    assert_eq!(
        blocked.source_tree_sha256,
        "76c2d9562d747e7526706f64e2db93536b8ad90bbb7f6fc3816424ed433bcabc"
    );
    let declared = submit(true);
    assert_eq!(declared.source_tree_sha256, blocked.source_tree_sha256);
    assert_eq!(declared.status, "awaiting_admin");
    assert_eq!(declared.risk_level, "low");
    let command = declared
        .checks
        .iter()
        .find(|check| check.code == "risk.command_declaration")
        .unwrap();
    assert!(command.acknowledgement_required);
    assert_eq!(command.evidence, ["commands:run"]);
}
