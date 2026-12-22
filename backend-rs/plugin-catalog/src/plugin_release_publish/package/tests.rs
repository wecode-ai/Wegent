// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::io::{Cursor, Write};

use zip::write::SimpleFileOptions;

use super::*;

fn archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in entries {
        writer
            .start_file(*name, SimpleFileOptions::default())
            .unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[test]
fn parses_the_codex_manifest_and_component_inventory() {
    let package = archive(&[
        (
            ".codex-plugin/plugin.json",
            br#"{"name":"pipeline-plugin","version":"1.2.3","description":"Pipeline contract","interface":{"logo":"assets/logo.svg"}}"#,
        ),
        ("commands/run.md", b"run"),
        (
            "skills/demo/SKILL.md",
            b"---\nname: demo-skill\ndescription: Demo\n---\n",
        ),
        ("assets/logo.svg", b"<svg/>"),
    ]);
    let parsed = parse(&package).expect("valid package");
    assert_eq!(parsed.name, "pipeline-plugin");
    assert_eq!(parsed.version.as_deref(), Some("1.2.3"));
    assert_eq!(parsed.description, "Pipeline contract");
    assert_eq!(parsed.components["commands"][0]["name"], "run");
    assert_eq!(parsed.components["skills"][0]["name"], "demo-skill");
    assert!(
        parsed.interface.as_ref().unwrap()["logo"]
            .as_str()
            .unwrap()
            .starts_with("data:image/svg+xml;base64,")
    );
}

#[test]
fn connection_bundle_requires_declared_files_and_release_confirmation() {
    let mut manifest = json!({
        "name": "sample", "version": "1.0.0", "main": "index.js",
        "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
        "wework": {"connections": {"apiVersion": 1, "providers": [{
            "id":"release","displayName":"Release","uses":[],"collectionModes":["poll"],
            "resourceKinds":["package"],"resourceLabels":{"package":"Package"},
            "eventTypes":["npm.release"],"versionedEventTypes":[]
        }]}}
    });
    let bundle = |manifest: &Value| {
        archive(&[
            ("package.json", manifest.to_string().as_bytes()),
            ("index.js", b"export default {}"),
            ("cordis.patch.yml", b"[]"),
            ("nested/.codex-plugin/plugin.json", br#"{"name":"nested"}"#),
        ])
    };
    let (parsed, security) = super::super::analyze_package(&bundle(&manifest)).unwrap();
    assert_eq!(parsed.name, "sample");
    let report = super::super::scan_report(&parsed, &security, Value::Null);
    assert_eq!(report["connectionBundle"], true);
    let mut with_cli = manifest.clone();
    let source = json!({"marketplaceId":"tools","pluginId":"cli"});
    with_cli["wework"]["connections"]["providers"][0]["uses"] = json!(["cli"]);
    with_cli["wework"]["connections"]["dependencies"] = json!({"cli":null});
    assert!(parse(&bundle(&with_cli)).is_err());
    with_cli["wework"]["connections"]["dependencies"]["cli"] =
        json!({"kind":"codexPlugin","version":"^1.0.0","source":source});
    assert!(parse(&bundle(&with_cli)).is_ok());
    with_cli["wework"]["connections"]["dependencies"]["cli"]["alternateSources"] = json!([source]);
    assert!(parse(&bundle(&with_cli)).is_err());
    for path in ["missing.js", "../index.js", "/index.js", "index.js/"] {
        manifest["main"] = json!(path);
        assert!(parse(&bundle(&manifest)).is_err());
    }
    manifest["main"] = json!("index.js");
    let valid = manifest["wework"]["connections"]["providers"][0].clone();
    let mut invalid_id = valid.clone();
    invalid_id["id"] = json!("..");
    for providers in [
        json!([]),
        json!([null]),
        json!([{"id":"one"}]),
        json!([invalid_id]),
        json!([valid, valid]),
    ] {
        manifest["wework"]["connections"]["providers"] = providers;
        assert!(parse(&bundle(&manifest)).is_err());
    }
}

#[test]
fn a_package_without_a_manifest_is_rejected() {
    let package = archive(&[("readme.md", b"hello")]);
    let error = parse(&package).unwrap_err();
    assert_eq!(
        error.detail_message(),
        Some("Plugin must include .codex-plugin/plugin.json or .claude-plugin/plugin.json")
    );
}

#[test]
fn version_is_optional_and_name_is_required() {
    let package = archive(&[(".codex-plugin/plugin.json", br#"{"name":"demo"}"#)]);
    let parsed = parse(&package).unwrap();
    assert_eq!(parsed.version, None);

    let package = archive(&[(".codex-plugin/plugin.json", br#"{"version":"1.0.0"}"#)]);
    assert_eq!(
        parse(&package).unwrap_err().detail_message(),
        Some("Plugin manifest must include a non-empty name")
    );
}

#[test]
fn account_auth_adapters_must_be_packaged() {
    let manifest = br#"{"name":"demo","version":"1.0.0","connectors":[{"slug":"demo","accountAuth":{"credentialType":"bearer","adapter":"auth/demo.py"}}]}"#;
    let package = archive(&[(".codex-plugin/plugin.json", manifest)]);
    assert_eq!(
        parse(&package).unwrap_err().detail_message(),
        Some("Account auth adapter is missing from plugin package")
    );
    let package = archive(&[
        (".codex-plugin/plugin.json", manifest),
        ("auth/demo.py", b""),
    ]);
    let parsed = parse(&package).unwrap();
    assert_eq!(parsed.components["connectors"][0]["slug"], "demo");
}

#[test]
fn managed_recovery_retains_only_a_declared_source_directory() {
    let manifest = json!({"name":"managed","connectors":[{"slug":"managed","localAuth":{"kind":"browser_oauth","health":["auth.py","health"],"start":["auth.py","login"],"managedRecovery":{"sourceDirectoryEnvironment":"GLAB_CONFIG_DIR"}},"accountAuth":{"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.py","oauth2":["refresh"],"exportMode":"exclusive","localEnvironment":{"GLAB_CONFIG_DIR":{"type":"directory"}}}}]});
    let build = |manifest: &Value| {
        archive(&[
            (".codex-plugin/plugin.json", manifest.to_string().as_bytes()),
            ("auth.py", b""),
        ])
    };
    let parsed = parse(&build(&manifest)).unwrap();
    assert_eq!(
        parsed.components["connectors"][0]["localAuth"]["managedRecovery"]["sourceDirectoryEnvironment"],
        "GLAB_CONFIG_DIR"
    );
    let cases: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../shared/protocol/plugin_managed_recovery_cases.json"
    )))
    .unwrap();
    for case in cases {
        let mut candidate = manifest.clone();
        let connector = &mut candidate["connectors"][0];
        connector["localAuth"]["kind"] = case["kind"].clone();
        connector["localAuth"]["poll"] = json!(["auth.py", "poll"]);
        match case.get("managedRecovery") {
            Some(value) => connector["localAuth"]["managedRecovery"] = value.clone(),
            None => {
                connector["localAuth"]
                    .as_object_mut()
                    .unwrap()
                    .remove("managedRecovery");
            }
        }
        connector["accountAuth"]["credentialType"] = case["credentialType"].clone();
        if case["credentialType"] != "oauth2" {
            connector["accountAuth"]
                .as_object_mut()
                .unwrap()
                .remove("oauth2");
            connector["accountAuth"]
                .as_object_mut()
                .unwrap()
                .remove("exportMode");
        }
        if case["directory"] == true {
            connector["accountAuth"]["localEnvironment"] = json!({"AUTH_DIR":{"type":"directory"}});
        } else {
            connector["accountAuth"]
                .as_object_mut()
                .unwrap()
                .remove("localEnvironment");
        }
        let result = parse(&build(&candidate));
        assert_eq!(result.is_ok(), case["valid"] == true, "{}", case["name"]);
        if let Ok(parsed) = result {
            let actual = parsed.components["connectors"][0]["localAuth"].get("managedRecovery");
            assert_eq!(
                actual,
                case.get("managedRecovery").filter(|value| !value.is_null())
            );
        }
    }
    let mut invalid = manifest;
    invalid["connectors"][0]["accountAuth"]["localEnvironment"] = json!({});
    assert!(parse(&build(&invalid)).is_err());
}

#[test]
fn release_skill_layouts_match_shared_package_fixtures() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../shared/protocol/plugin_skill_discovery_cases.json"
    )))
    .unwrap();
    for case in cases {
        for prefix in ["", "package/", "package/./"] {
            let manifest = format!("{prefix}.claude-plugin/plugin.json");
            let manifest_bytes = case["manifest"].to_string();
            let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
            let options = SimpleFileOptions::default();
            writer.start_file(manifest, options).unwrap();
            writer.write_all(manifest_bytes.as_bytes()).unwrap();
            for directory in case["directories"].as_array().unwrap() {
                writer
                    .add_directory(format!("{prefix}{}", directory.as_str().unwrap()), options)
                    .unwrap();
            }
            for path in case["files"].as_array().unwrap() {
                writer
                    .start_file(format!("{prefix}{}", path.as_str().unwrap()), options)
                    .unwrap();
                writer.write_all(b"# Skill").unwrap();
            }

            let parsed = parse(&writer.finish().unwrap().into_inner()).unwrap();

            let skills = parsed.components["skills"].as_array().unwrap();
            let paths = skills
                .iter()
                .map(|skill| &skill["path"])
                .collect::<Vec<_>>();
            assert_eq!(
                json!(paths),
                case["paths"],
                "case={} prefix={prefix}",
                case["name"]
            );
            for skill in skills {
                let path = skill["path"].as_str().unwrap();
                let name = if path == "." {
                    case["manifest"]["name"].as_str().unwrap()
                } else {
                    path.rsplit('/').next().unwrap()
                };
                assert_eq!(skill["name"], name);
            }
        }
    }
}

#[test]
fn release_skill_metadata_matches_shared_frontmatter_fixtures() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../shared/protocol/plugin_skill_frontmatter_cases.json"
    )))
    .unwrap();
    for case in cases {
        let package = archive(&[
            (".claude-plugin/plugin.json", br#"{"name":"example"}"#),
            ("SKILL.md", case["content"].as_str().unwrap().as_bytes()),
        ]);

        let parsed = parse(&package).unwrap();

        assert_eq!(
            parsed.components["skills"],
            json!([{"name":case["skill_name"],"description":case["description"],"path":"."}]),
            "case={}",
            case["name"]
        );
    }
}

#[test]
fn release_skills_report_invalid_declared_directories_or_encoding() {
    for declaration in [
        json!("../outside"),
        json!("./C:outside"),
        Value::Null,
        json!("readme/child"),
    ] {
        let manifest = json!({"name":"demo","skills":declaration}).to_string();
        let package = archive(&[
            (".codex-plugin/plugin.json", manifest.as_bytes()),
            ("readme", b"file"),
        ]);
        assert!(parse(&package).is_err(), "skills={declaration}");
    }

    let package = archive(&[
        (
            ".codex-plugin/plugin.json",
            br#"{"name":"demo","skills":"review"}"#,
        ),
        ("review/SKILL.md", b"\xff"),
    ]);
    let error = parse(&package).unwrap_err();
    assert!(error.detail_message().unwrap().contains("review/SKILL.md"));
    assert!(error.detail_message().unwrap().contains("UTF-8"));
}
