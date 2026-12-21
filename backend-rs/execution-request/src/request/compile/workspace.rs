//! Restore the persisted standalone chat workspace on execution requests.
use serde_json::{Value, json};

/// TaskRequestBuilder._merge_standalone_chat_workspace is a fallback. A
/// project or explicit execution workspace takes precedence over chat labels.
pub(super) fn merge_standalone(workspace: &mut Value, task: &Value, project_id: i64) {
    if workspace["project"]
        .as_object()
        .is_some_and(|p| !p.is_empty())
        || task["spec"]["execution"]["workspace"]["path"]
            .as_str()
            .is_some_and(|p| !p.trim().is_empty())
    {
        return;
    }
    let labels = &task["metadata"]["labels"];
    let Some(path) = labels["standaloneChatWorkspacePath"]
        .as_str()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    else {
        return;
    };
    let source = labels["standaloneChatWorkspaceSource"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("local_path");
    workspace["project"] = json!({
        "project_id": project_id,
        "workspace_source": source,
        "project_workspace_path": path,
        "execution_target_type": "local",
        "device_id": null,
        "checkout_path": null,
        "local_path": path,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_chat_path_and_preserves_zero_project_id() {
        let task = json!({"metadata":{"labels":{"standaloneChatWorkspacePath":" /workspace/chat ", "standaloneChatWorkspaceSource":" "}}});
        let mut workspace = json!({"repository":null,"branch":"","path":""});
        merge_standalone(&mut workspace, &task, 0);
        assert_eq!(
            workspace,
            json!({"repository":null,"branch":"","path":"","project":{
                "project_id":0,"workspace_source":"local_path","project_workspace_path":"/workspace/chat",
                "execution_target_type":"local","device_id":null,"checkout_path":null,"local_path":"/workspace/chat"
            }})
        );
    }

    #[test]
    fn skips_blank_paths_and_does_not_replace_a_project() {
        let mut workspace = json!({});
        merge_standalone(
            &mut workspace,
            &json!({"metadata":{"labels":{"standaloneChatWorkspacePath":" "}}}),
            0,
        );
        assert_eq!(workspace, json!({}));
        let task = json!({"metadata":{"labels":{"standaloneChatWorkspacePath":"chat","standaloneChatWorkspaceSource":"device_path"}}});
        workspace["project"] = json!({"project_id":12});
        merge_standalone(&mut workspace, &task, 12);
        assert_eq!(workspace["project"], json!({"project_id":12}));
    }
}
