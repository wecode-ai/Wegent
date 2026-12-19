// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) const SEARCH: &str = "search_board_item_collaborator_candidates";
pub(super) const LIST: &str = "list_board_item_collaborators";
pub(super) const ADD: &str = "add_board_item_collaborator";
pub(super) const REMOVE: &str = "remove_board_item_collaborator";

pub(super) const INVITATION_GUIDE: &str = "resource_participants is read-only and lists agents and groups, not invited users. For a cloud Issue, resolve a username or email with search_board_item_collaborator_candidates, pass the confirmed numeric user_id to add_board_item_collaborator or remove_board_item_collaborator, then verify with list_board_item_collaborators. If those tools are unavailable, report that limitation; do not change project membership or assignment.";

pub(super) fn writes_participants(arguments: &Value) -> bool {
    let item = arguments.get("item").unwrap_or(arguments);
    ["resource_participants", "participants", "collaborators"]
        .iter()
        .any(|field| item.get(*field).is_some())
}

pub(super) fn tools() -> impl Iterator<Item = Value> {
    [
        (SEARCH, "Search active accounts by username or email for a cloud project Issue invitation, including users outside the project. Check existing participants separately."),
        (LIST, "List invited users (Issue 参与者) for one cloud Issue. Verify additions and removals here by user_id, not in get_board_item.resource_participants or the project roster."),
        (ADD, "Add an Issue participant (添加参与者) without adding project membership. Resolve user_id with search_board_item_collaborator_candidates. Clarify ambiguous matches. Verify with list_board_item_collaborators."),
        (REMOVE, "Remove an explicit invitation to one cloud project Issue by user_id from list_board_item_collaborators. Other access, including assignment and project membership, is unchanged."),
    ].into_iter().map(|(name, description)| {
        let mut schema = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "space_id": {"type":"string", "minLength":1},
                "item_id": {"type":"string", "minLength":1}
            },
            "required": ["space_id","item_id"]
        });
        if name == SEARCH {
            schema["properties"]["query"] = json!({"type":"string","minLength":1});
            schema["required"] = json!(["space_id","item_id","query"]);
        } else if name != LIST {
            schema["properties"]["user_id"] = json!({"type":"integer","minimum":1});
            schema["required"] = json!(["space_id","item_id","user_id"]);
        }
        tool(name, description, schema)
    })
}

pub(super) fn request(
    client: &reqwest::Client,
    base: &str,
    context: &BackendToolContext<'_>,
    name: &str,
    item_id: &str,
    arguments: &Value,
) -> Result<reqwest::RequestBuilder, String> {
    let user_id = arguments["user_id"].as_i64().filter(|id| *id > 0);
    let url = format!("{base}/loop-items/{}", encode_segment(item_id));
    let request = match (name, user_id) {
        (SEARCH, _) => {
            let query = arguments["query"]
                .as_str()
                .map(str::trim)
                .filter(|q| !q.is_empty())
                .ok_or("A username or email is required")?;
            let directory = crate::agents::runtime_capabilities::api_url(
                context.backend_url,
                "/api/users/search",
            )?;
            return Ok(client.get(directory).query(&[("q", query)]));
        }
        (LIST, _) => client.get(format!("{url}/collaborators")),
        (ADD, Some(id)) => client
            .post(format!("{url}/collaborators"))
            .json(&json!({"user_id":id})),
        (REMOVE, Some(id)) => client.delete(format!("{url}/collaborators/{id}")),
        _ => return Err("A positive user_id is required".into()),
    };
    Ok(request.query(&[("project_id", context.project_id)]))
}
