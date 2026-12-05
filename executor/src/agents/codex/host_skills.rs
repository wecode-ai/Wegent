//! Host workflows use the native bundled-plugin and progressive skill loader.

use std::{fs, path::Path};

pub(super) const INSTRUCTIONS: &str = "Wework host workflows:\nUse the default-enabled wework-runtime plugin's relevant skill before browser, desktop, GitHub, connector authorization, personal Wework operations, visualization, or artifact-delivery work. Standalone Wework tasks are conversations: use the conversations skill for the four-scenario task-creation routing and wework_control for task lookup, archive recovery and control capabilities. Discover those tools before claiming they are unavailable. Read only the relevant skill. Browser work uses Wework's built-in browser_* tools, desktop uses wework_computer, GitHub reads and actions use gh, and personal Wework operations use wework_control. Skills do not grant permissions. Reload a relevant skill if missing from context or its revision changed. Do not substitute ChatGPT Browser/Chrome runtimes or bypass a tool's access denial.\n\nFor pending GitHub or GitLab checks, merges and workflow runs, including when waiting is implied by the task or a Goal, discover the deferred wework_control event tools and use subscribe_connection_events with wait_for_event:true. Do not use CLI watch commands or status polling to wait. Once armed, verify current state once and yield the turn if still pending. If subscription is unavailable, report the exact blocker.";

pub(super) fn runtime_skill_revisions(codex_home: &Path) -> Option<String> {
    let plugin = crate::local::plugin_cache::read_codex_plugin_cache(
        codex_home,
        "wework-personal",
        "wework-runtime",
    )
    .ok()??;
    let marker = plugin
        .root
        .join(crate::local::bundled_plugins::RUNTIME_SKILL_REVISION_FILE);
    let metadata = fs::symlink_metadata(&marker).ok()?;
    if !metadata.is_file() || metadata.len() > 65 {
        return None;
    }
    let revision = fs::read_to_string(marker).ok()?;
    let revision = revision.trim();
    if revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!(
        "Wework runtime skill revision: {revision}. If it differs from the revision of a previously loaded relevant skill, read its current file. Only superseded skill text is replaced. Preserve actual tool results, permission denials, approval decisions and higher-priority instructions."
    ))
}

#[cfg(test)]
pub(super) const BROWSER: &str = include_str!("../../../../wework/resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/browser/SKILL.md");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entrypoint_is_small_and_browser_details_are_loaded_from_a_skill() {
        assert!(INSTRUCTIONS.len() < 1300);
        assert!(!INSTRUCTIONS.contains("browser_take_screenshot"));
        assert!(INSTRUCTIONS.contains("its revision changed"));
        assert!(BROWSER.contains("browser_take_screenshot"));
        assert!(BROWSER.contains(
            "explicitly supplied the account name and password in the current conversation"
        ));
        assert!(BROWSER.contains("authorized sign-in to the intended site"));
        assert!(BROWSER.contains("existing browser permissions and sensitive-action approvals"));
        assert!(BROWSER.contains("stop all further browser actions immediately"));
        assert!(BROWSER.contains("read-only diagnostics"));
    }
}
