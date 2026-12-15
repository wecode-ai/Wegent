// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) fn add_claude_catalog(catalog: &mut RunnerCatalog) {
    let RunnerCatalog {
        models,
        runtimes,
        errors,
        ..
    } = catalog;
    // Installed harnesses can serve cloud models without a native account.
    if !std::path::Path::new(&wegent_runtime_config::executables::resolve_claude_binary()).is_file()
    {
        return;
    }
    runtimes.push("claude_code");
    let path = std::env::var_os("WEGENT_CLAUDE_HOME")
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".claude"))
        .join("settings.json");
    match fs::read_to_string(&path) {
        Ok(contents) => match serde_json::from_str::<Value>(&contents) {
            Ok(settings) => match claude_runner_models(&settings) {
                Ok(mut claude_models) => {
                    if !runtimes.contains(&"claude_code") {
                        runtimes.push("claude_code");
                    }
                    for model in &mut claude_models {
                        model["provider_instance_id"] = json!("claude_code");
                    }
                    models.extend(claude_models);
                }
                Err(_) => errors.push("claude_catalog_invalid"),
            },
            Err(_) => errors.push("claude_catalog_invalid"),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => errors.push("claude_catalog_unreadable"),
    }
}
