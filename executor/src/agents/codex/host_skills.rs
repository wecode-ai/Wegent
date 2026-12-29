//! Host workflows use the native bundled-plugin and progressive skill loader.

use std::path::Path;

pub(super) const INSTRUCTIONS: &str = "Wework host workflows:\nRead only the relevant default-enabled wework-runtime skill before browser, desktop, GitHub, connector authorization, personal Wework, visualization or artifact delivery. Reload if missing from context or its revision changed. Browser work uses built-in browser_*, desktop uses wework_computer, GitHub uses gh, and personal Wework operations use wework_control. For requested Wework setting changes, use the conversations skill and wework_control get_workbench_settings and update_workbench_settings directly. Standalone Wework tasks are conversations. Use the conversations skill for the four-scenario task-creation routing and wework_control for task lookup, archive recovery and control. Discover those tools before claiming they are unavailable. Skills grant no permissions. Never substitute ChatGPT Browser/Chrome runtimes or bypass tool denials.\n\nFor pending GitHub/GitLab checks, merges or runs (including Goals and implied waits), discover deferred wework_control event tools. Use subscribe_connection_events with wait_for_event:true, verify state once, and yield if pending. Do not use CLI watch commands or status polling to wait. Report the exact blocker if subscription is unavailable.";

pub(super) fn configure(codex_home: &Path, launch: &mut super::CodexLaunchConfig) {
    let plugin = crate::local::plugin_cache::read_codex_plugin_cache(
        codex_home,
        "wework-personal",
        "wework-runtime",
    )
    .ok()
    .flatten();
    // A failed refresh leaves the previous package active. Derive both the
    // revision and optional references from that same installed package.
    let root = plugin.as_ref().map(|plugin| plugin.root.as_path());
    launch.feedback_includes_diagnostics = launch.feedback_includes_diagnostics.filter(|_| {
        root.is_some_and(|root| {
            root.join("skills/conversations/references/feedback.md")
                .is_file()
        })
    });
    launch.runtime_skill_revisions = root.and_then(crate::local::bundled_plugins::runtime_skill_revision).map(|revision| format!(
        "Wework runtime skill revision: {revision}. Reread relevant loaded skills when this revision differs. Replace only superseded skill text. Preserve actual tool results, permission denials, approval decisions and higher-priority instructions."
    ));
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
