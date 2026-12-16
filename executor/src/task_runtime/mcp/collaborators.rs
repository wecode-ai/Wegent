// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub(super) const SEARCH: &str = "search_board_item_collaborator_candidates";
pub(super) const LIST: &str = "list_board_item_collaborators";
pub(super) const ADD: &str = "add_board_item_collaborator";
pub(super) const REMOVE: &str = "remove_board_item_collaborator";

pub(super) fn tools() -> impl Iterator<Item = Value> {
    [
        (SEARCH, "Search active accounts by username or email for a cloud project Issue invitation, including users outside the project. Check existing participants separately."),
        (LIST, "List explicit participants of one cloud project Issue. This is separate from the assignee and project roster."),
        (ADD, "Invite a user to one cloud project Issue without adding project membership. Resolve user_id with search_board_item_collaborator_candidates. Clarify ambiguous matches."),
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
