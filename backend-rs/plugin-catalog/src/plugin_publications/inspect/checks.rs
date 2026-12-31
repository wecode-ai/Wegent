// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{UploadInfo, Value, items};

pub(crate) struct Check {
    pub code: &'static str,
    pub title: &'static str,
    pub severity: &'static str,
    pub status: &'static str,
    pub summary: String,
    pub evidence: Vec<String>,
    pub acknowledgement_required: bool,
    pub execution_environment: &'static str,
}

impl Check {
    fn backend(
        code: &'static str,
        title: &'static str,
        severity: &'static str,
        status: &'static str,
        summary: &str,
        evidence: Vec<String>,
    ) -> Self {
        Self {
            code,
            title,
            severity,
            status,
            summary: summary.to_owned(),
            evidence,
            acknowledgement_required: status == "warning",
            execution_environment: "backend",
        }
    }

    fn native(
        code: &'static str,
        title: &'static str,
        environment: &'static str,
        os: &str,
    ) -> Self {
        Self {
            code,
            title,
            severity: "info",
            status: "not_run",
            summary: format!("Runs in the GitLab MR pipeline on a native {os} runner"),
            evidence: Vec::new(),
            acknowledgement_required: false,
            execution_environment: environment,
        }
    }
}

pub(super) fn outcome(checks: &[Check]) -> (&'static str, &'static str) {
    if checks
        .iter()
        .any(|check| check.severity == "blocker" && matches!(check.status, "blocked" | "failed"))
    {
        return ("automatic_check_failed", "critical");
    }
    let warnings = checks
        .iter()
        .filter(|check| check.status == "warning")
        .count();
    (
        "awaiting_admin",
        match warnings {
            0 => "none",
            1 => "low",
            2 => "medium",
            _ => "high",
        },
    )
}

pub(super) fn automatic(
    parsed: &UploadInfo,
    report: &Value,
    declaration: &Value,
    notes: &str,
) -> Vec<Check> {
    let mut checks = Vec::with_capacity(10);
    checks.push(Check::backend(
        "package.archive_safety",
        "Package archive safety",
        "blocker",
        "passed",
        "ZIP paths, links, encryption, secrets, and size passed",
        vec![
            format!("entries={}", report["entryCount"]),
            format!("expandedBytes={}", report["expandedSizeBytes"]),
        ],
    ));
    checks.push(Check::backend(
        "package.manifest_contract",
        "Manifest and version contract",
        "blocker",
        "passed",
        "Manifest name and version match the submitted snapshot",
        vec![
            format!("name={}", parsed.name),
            format!("version={}", parsed.version.as_deref().unwrap_or_default()),
        ],
    ));
    checks.push(command_declaration(
        &parsed.components,
        report,
        declaration["executesCommands"] == true,
    ));
    checks.extend(declared_risks(declaration));
    checks.push(test_notes(notes.trim()));
    checks.push(Check::native(
        "compatibility.windows_native",
        "Windows native compatibility",
        "gitlab/windows",
        "Windows",
    ));
    checks.push(Check::native(
        "compatibility.macos_native",
        "macOS native compatibility",
        "gitlab/macos",
        "macOS",
    ));
    checks
}

fn command_declaration(components: &Value, report: &Value, declared: bool) -> Check {
    let paths = items(&report["executablePaths"])
        .filter_map(Value::as_str)
        .take(50)
        .map(str::to_owned);
    let runtime = ["commands", "hooks", "bins", "mcps"]
        .into_iter()
        .flat_map(|kind| {
            items(&components[kind])
                .filter(|item| item.is_object())
                .map(move |item| format!("{kind}:{}", item["name"].as_str().unwrap_or_default()))
        })
        .take(50);
    let evidence: Vec<_> = paths.chain(runtime).collect();
    let (severity, status, summary) = if evidence.is_empty() {
        ("info", "passed", "No executable capabilities were detected")
    } else if declared {
        (
            "warning",
            "warning",
            "Declared executable capabilities require admin acknowledgement",
        )
    } else {
        (
            "blocker",
            "blocked",
            "Executable capabilities were detected but not declared",
        )
    };
    Check::backend(
        "risk.command_declaration",
        "Command and executable declaration",
        severity,
        status,
        summary,
        evidence,
    )
}

fn declared_risks(declaration: &Value) -> impl Iterator<Item = Check> {
    [
        (
            "risk.external_network",
            "External network access",
            "externalNetworkAccess",
            Some("externalDomains"),
        ),
        (
            "risk.local_files",
            "Local file access",
            "readsOrWritesLocalFiles",
            None,
        ),
        (
            "risk.credentials",
            "Credential use",
            "usesCredentials",
            None,
        ),
        (
            "risk.application_permissions",
            "Application permissions",
            "applicationPermissions",
            Some("applicationPermissions"),
        ),
    ]
    .into_iter()
    .map(move |(code, title, key, list)| {
        let evidence: Vec<String> = list
            .into_iter()
            .flat_map(|field| items(&declaration[field]))
            .filter_map(Value::as_str)
            .take(100)
            .map(|item| item.chars().take(500).collect())
            .collect();
        let declared = if key == "applicationPermissions" {
            !evidence.is_empty()
        } else {
            declaration[key] == true
        };
        if declared {
            Check::backend(
                code,
                title,
                "warning",
                "warning",
                "Declared by the submitter and requires acknowledgement",
                evidence,
            )
        } else {
            Check::backend(code, title, "info", "passed", "Not declared", evidence)
        }
    })
}

fn test_notes(notes: &str) -> Check {
    let (severity, status, summary, evidence) = if notes.is_empty() {
        (
            "warning",
            "warning",
            "No submitter testing notes were provided",
            Vec::new(),
        )
    } else {
        (
            "info",
            "passed",
            "Submitter testing notes were provided",
            vec![notes.chars().take(500).collect()],
        )
    };
    Check::backend(
        "evidence.test_notes",
        "Testing evidence",
        severity,
        status,
        summary,
        evidence,
    )
}
