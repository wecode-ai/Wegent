// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/kinds/{kind}/skills/{skill_id}/download`.

pub mod auth;
pub mod entity_resolution;
pub mod internal_binary;
pub mod skill_bindings;
pub mod skill_download;

mod skill_options;
mod skills_api;

pub use wegent_capabilities::skills_unified;

mod input;
mod update;
pub(crate) use update::invalidate_kind;

// Preserve the repository spelling and remove credentials from client-visible metadata.
fn sanitize_source(mut source: serde_json::Value) -> serde_json::Value {
    if let Some(serde_json::Value::String(url)) = source.get_mut("repo_url") {
        if let Some(index) = url.find(['?', '#']) {
            url.truncate(index);
        }
        let start = url.find("://").map_or(0, |i| i + 3);
        let authority = url[start..].split('/').next().unwrap_or_default();
        if authority.contains(['[', ']'])
            && url::Url::parse(&format!("https://{authority}")).is_err()
        {
            source.as_object_mut().unwrap().remove("repo_url");
            return source;
        }
        if let Some(index) = authority.rfind('@') {
            url.replace_range(start..=start + index, "");
        }
    }
    source
}

pub(crate) fn saved_git_location(source: &serde_json::Value) -> Option<(&str, &str)> {
    if source["type"] != "git" {
        return None;
    }
    let repo = source["repo_url"]
        .as_str()
        .filter(|value| !value.trim().is_empty())?;
    let path = source["skill_path"]
        .as_str()
        .filter(|value| !value.trim().is_empty())?;
    Some((repo, path))
}
