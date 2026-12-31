use serde_json::Value;
use std::borrow::Cow;

/// A signed execution binding is not a bearer credential. Only the trusted
/// gateway transport can combine it with a live device key.
pub const DEVICE_MODEL_BINDING_PREFIX: &str = "wec1.";

/// A personal model request can carry a restriction, never a project grant.
pub const TASK_RESTRICTION_HEADER: &str = "x-wegent-task-restriction";

/// Only automatic Issue activity uses a preview. Never shorten an explicit
/// question, a directed reply or the report evaluated by the manager.
pub const ACTIVITY_PREVIEW_CHARS: usize = 500;

pub fn activity_preview(text: &str) -> Cow<'_, str> {
    match text.char_indices().nth(ACTIVITY_PREVIEW_CHARS) {
        Some((end, _)) => {
            let prefix = &text[..end];
            let summary = prefix
                .rsplit_once('\n')
                .map(|(lines, _)| lines.trim_end())
                .filter(|lines| !lines.is_empty())
                .unwrap_or(prefix);
            Cow::Owned(format!("{summary}…"))
        }
        None => Cow::Borrowed(text),
    }
}

/// Group references include its working lead, members and stage assignees.
pub fn group_references_agent(group: &Value, agent_id: &str, source_team_id: Option<i64>) -> bool {
    let source_id = source_team_id.filter(|id| *id > 0).map(|id| id.to_string());
    group_agent_ids(group).any(|id| id == agent_id || source_id.as_deref() == Some(id))
}

/// Canonical Agent references used by group validation and deletion guards.
pub fn group_agent_ids(group: &Value) -> impl Iterator<Item = &str> {
    std::iter::once(&group["leader"])
        .chain(group["members"].as_array().into_iter().flatten())
        .chain(
            group["stages"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|stage| &stage["assignee"]),
        )
        .filter(|member| member["kind"] == "agent")
        .filter_map(|member| member["id"].as_str())
}

pub fn is_managed_project_agent(name: &str) -> bool {
    matches!(name, "current-device-agent" | "current-device-assistant")
}

/// Project the accepted round's owner onto a matching stage board. Only
/// replace labels that are both group stages and columns of the same view.
/// A manager returning to review a round has no stage and keeps the last one.
pub fn round_stage_tags(
    views: &Value,
    group: &Value,
    owner: &Value,
    current: &Value,
) -> Option<Value> {
    let id = owner["workflow_stage_id"]
        .as_str()
        .filter(|s| !s.is_empty())?;
    let stages = group["stages"].as_array()?;
    let name = stages.iter().find(|s| s["id"] == id)?["name"].as_str()?;
    if name.is_empty() || name.trim() != name || name.chars().count() > 32 {
        return None;
    }
    let columns = views["views"].as_array()?.iter().find_map(|view| {
        let columns = view["columns"].as_array()?;
        columns
            .iter()
            .any(|c| c["type"] == "tag" && c["value"] == name)
            .then_some(columns)
    })?;
    let mut tags = current.as_array().cloned().unwrap_or_default();
    tags.retain(|tag| {
        !columns
            .iter()
            .any(|c| c["type"] == "tag" && c["value"] == *tag)
            || !stages.iter().any(|stage| stage["name"] == *tag)
    });
    // Never evict a business label to make room at the Issue tag limit.
    if tags.len() >= 20 {
        return None;
    }
    tags.push(Value::String(name.to_owned()));
    (current.as_array() != Some(&tags)).then_some(Value::Array(tags))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stage_tags_respect_custom_columns_business_tags_and_replay() {
        let views = json!({"views":[{"columns":[{"type":"tag","value":"Design"},
            {"type":"tag","value":"Code"},{"type":"tag","value":"Priority"}]}]});
        let group = json!({"stages":[{"id":"a","name":"Design"},{"id":"b","name":"Code"},
            {"id":"c","name":"Review"}]});
        let owner = json!({"workflow_stage_id":"b"});
        let tags = json!(["Priority", "Design", "Review", "Release"]);
        let updated = round_stage_tags(&views, &group, &owner, &tags).unwrap();
        assert_eq!(updated, json!(["Priority", "Review", "Release", "Code"]));
        assert_eq!(round_stage_tags(&views, &group, &owner, &updated), None);
        assert_eq!(round_stage_tags(&views, &group, &Value::Null, &tags), None);
        assert_eq!(round_stage_tags(&Value::Null, &group, &owner, &tags), None);
    }

    #[test]
    fn shared_source_references_also_protect_the_project_definition() {
        let group = json!({"members":[{"kind":"agent","id":"4001"}]});
        assert!(group_references_agent(&group, "project-agent", Some(4001)));
        assert!(!group_references_agent(&group, "project-agent", Some(4002)));
        assert!(!group_references_agent(
            &json!({"leader":{"kind":"human","id":"4001"}}),
            "project-agent",
            Some(4001)
        ));
    }

    #[test]
    fn references_cover_leaders_members_and_stages_without_matching_humans() {
        for group in [
            json!({"leader":{"kind":"agent","id":"a"}}),
            json!({"members":[{"kind":"agent","id":"a"}]}),
            json!({"stages":[{"assignee":{"kind":"agent","id":"a"}}]}),
        ] {
            assert!(group_references_agent(&group, "a", None));
            assert!(!group_references_agent(&group, "b", None));
        }
        assert!(!group_references_agent(
            &json!({"members":[{"kind":"human","id":"a"}]}),
            "a",
            None
        ));
    }
}
