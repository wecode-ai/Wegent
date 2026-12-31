//! Issue delegation is thread-owned, never a shared app-server startup policy.
use super::*;

fn issue_origin(request: &ExecutionRequest) -> Option<&Value> {
    // Local queue assignments without a group dispatch use project_automation.
    request.extra.get("origin").filter(|origin| {
        matches!(
            origin["type"].as_str(),
            Some("issue_dispatch" | "board_task" | "board_comment" | "project_automation")
        )
    })
}

pub(super) fn is_public_issue_request(request: &ExecutionRequest) -> bool {
    issue_origin(request).is_some_and(|origin| {
        origin["publicConversation"] != false
            && (origin["type"] != "project_automation" || !origin["loopItemId"].is_null())
            && request
                .extra
                .get("conversationContext")
                .is_none_or(Value::is_null)
    })
}

pub(super) fn is_project_collaboration_agent(request: &ExecutionRequest) -> bool {
    issue_origin(request).is_some_and(|origin| {
        matches!(origin["dispatchRole"].as_str(), Some("manager" | "member"))
            && origin["initiatedBy"] != "stand_in"
    })
}

pub(super) fn apply_thread_config(params: &mut Map<String, Value>, request: &ExecutionRequest) {
    let config = thread_config(request);
    if config.is_empty() {
        return;
    }
    params
        .entry("config")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .expect("Thread configuration is an object")
        .extend(config);
}

pub(super) fn thread_config(request: &ExecutionRequest) -> Map<String, Value> {
    let mut config = Map::new();
    if is_project_collaboration_agent(request) {
        config.insert(
            "features.default_mode_request_user_input".into(),
            json!(false),
        );
    }
    let issue = issue_origin(request).is_some();
    let stand_in = request
        .extra
        .get("origin")
        .is_some_and(crate::runtime_work::is_stand_in_origin);
    if !(issue || stand_in) || codex_single_mode(request) {
        return config;
    }
    let policy = concat!(
        "In this Wework execution, the primary agent delegates substantial ",
        "assigned work to native subagents without requiring the user to request delegation. ",
        "Discover collaboration tools through Code Mode, pass the complete requirements ",
        "and authorization limits. When a worker's result is required to complete the assignment, ",
        "keep the current turn open and call the native wait_agent tool after independent work is done. ",
        "Choose a wait duration suited to the delegated work. A timeout or unrelated message does not resolve ",
        "the dependency. Read the completion message and verify the evidence before completing the required ",
        "follow-up actions under the original authorization. Do not finalize the task ",
        "while required work is pending. On a native subagent completion continuation, reconcile the already ",
        "completed steps and finish the remaining work without duplicating external actions. ",
        "Answer simple questions directly. Keep routine execution progress internal by default. ",
        "Honor explicit user requests for progress updates. ",
        "If you are a delegated subagent, perform your bounded assignment and return evidence ",
        "to the parent without publishing on its behalf or recursively delegating by default. ",
        "Child agents share the workspace; preserve shared edits and verify the combined outcome. ",
        "Use inherited model and reasoning settings unless explicitly instructed otherwise. ",
        "Delegation never expands native permissions or bypasses approvals."
    );
    // Native resolves root, mode and spawn-tool guidance independently.
    let policy = if issue {
        format!("{policy} Complete any required Issue writeback or reassignment when authorized. Only post an Issue update when it adds a verified result, a material change or a question that needs an answer.")
    } else {
        format!("{policy} Normally report only a brief useful acknowledgment, verified results, material blockers or required questions.")
    };
    config.extend(
        [
            "root_agent_usage_hint_text",
            "multi_agent_mode_hint_text",
            "usage_hint_text",
        ]
        .into_iter()
        .map(|key| (format!("features.multi_agent_v2.{key}"), json!(&policy))),
    );
    config.insert("agents.enabled".into(), json!(true));
    config.insert("features.multi_agent_v2".into(), json!(true));
    config
}
