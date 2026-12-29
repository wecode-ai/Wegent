// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Personal issues use direct invitations, independently of project roles.
use super::*;
use brz_mysql::FromMysqlRow;
use wegent_backend_persistence::sql_support::quote_sql_literal as quote;

#[derive(FromMysqlRow)]
struct Participant {
    loop_items_user_id: i32,
    loop_items_source: Option<String>,
    users_user_name: Option<String>,
}

fn edit_context(metadata: &ItemMetadata, creator: bool, people: Vec<Participant>) -> Value {
    let participants = people
        .into_iter()
        .map(|p| {
            json!({
                "user_id":p.loop_items_user_id,
                "user_name":p.users_user_name,
                "direct":p.loop_items_source.as_deref()!=Some("team_invitation"),
            })
        })
        .collect::<Vec<_>>();
    json!({
        "participants":participants,
        "resources":json_array(metadata.resource_participants.as_ref()),
        "archived":metadata.archived.as_ref().and_then(Value::as_bool)==Some(true),
        "has_shared_source":creator && metadata.share.as_ref().is_some_and(Value::is_object),
    })
}

fn project_fields(out: &mut LoopItemResponse, meta: &ItemMetadata) {
    out.sequence_number = 0;
    if out.due_at.is_none()
        && let Some(raw) = meta.due_at.as_ref().and_then(Value::as_str)
    {
        out.due_at = chrono::DateTime::parse_from_rfc3339(raw)
            .ok()
            .map(|v| v.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true))
            .or_else(|| isoformat(raw.parse::<NaiveDateTime>().ok()));
    }
    let Some(resource) = meta.assignee_resource.as_ref() else {
        return;
    };
    let Some(id) = resource["id"].as_i64().filter(|id| *id > 0) else {
        return;
    };
    let name = out
        .resource_participants
        .iter()
        .find(|v| v["id"] == id && v["kind"] == resource["kind"])
        .and_then(|v| v["name"].as_str())
        .map(str::to_owned);
    match resource["kind"].as_str() {
        Some("agent") => {
            out.assignee_agent_id = Some(id.to_string());
            out.assignee_agent_name = name;
        }
        Some("group") => {
            out.assignee_group_id = Some(id.to_string());
            out.assignee_group_name = name;
        }
        _ => {}
    }
}

#[derive(FromMysqlRow)]
struct VisibleId {
    loop_items_id: String,
}

fn participant_query(ids: &[&str], user: i32) -> String {
    let ids = ids
        .iter()
        .map(|id| quote(id))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "SELECT loop_items.id AS loop_items_id \nFROM loop_items \nWHERE loop_items.id IN ({ids}) AND (loop_items.created_by_user_id = {user} OR loop_items.id IN (SELECT loop_items.loop_item_id \nFROM loop_items \nWHERE loop_items.user_id = {user} AND loop_items.resource_type IN ('collaborator'))) AND loop_items.resource_type IN ('task')"
    )
}

async fn visible_views(
    state: &LoopItemReads<'_>,
    items: &[TaskItemFullRow],
    user: &UserRow,
) -> Result<Vec<LoopItemResponse>, HttpError> {
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let mut context = item_response_context::load_page(state, items, None).await?;
    let others = items
        .iter()
        .filter(|item| item.created_by_user_id != Some(user.id))
        .map(|item| item.id.as_str())
        .collect::<Vec<_>>();
    let invited: Vec<VisibleId> = if others.is_empty() {
        Vec::new()
    } else {
        state
            .mysql
            .fetch_all(participant_query(&others, user.id), ())
            .await
            .map_err(HttpError::internal)?
    };
    let mut views = Vec::new();
    for item in items {
        if item.created_by_user_id != Some(user.id)
            && !invited.iter().any(|r| r.loop_items_id == item.id)
        {
            continue;
        }
        // Visibility was resolved above. There is no project access lookup,
        // project execution permission or local project task binding.
        context.related_ids.insert(item.id.clone());
        let facts = ProjectFacts {
            number: 0,
            visibility: "private",
            provider_is_local: false,
            default_issue_security: "related",
        };
        let mut view =
            response_values_in_context(state, item, user, &facts, None, &context, None, None)
                .await?;
        project_fields(
            &mut view,
            item.metadata().unwrap_or(&ItemMetadata::default()),
        );
        views.push(view);
    }
    Ok(views)
}

pub async fn unlinked_detail(
    state: &LoopItemReads<'_>,
    item: &TaskItemFullRow,
    user: &UserRow,
) -> Result<LoopItemDetailResponse, HttpError> {
    let view = visible_views(state, std::slice::from_ref(item), user)
        .await?
        .pop()
        .ok_or_else(HttpError::todo_not_found)?;
    let related = LoopItemRepository::new(state.mysql)
        .related_task_items(item, false)
        .await
        .map_err(HttpError::internal)?;
    let related_issues = visible_views(state, &related, user).await?;
    let people=state.mysql.fetch_all(format!("SELECT loop_items.user_id AS loop_items_user_id, loop_items.source AS loop_items_source, users.user_name AS users_user_name \nFROM loop_items LEFT OUTER JOIN users ON users.id = loop_items.user_id \nWHERE loop_items.loop_item_id = {} AND loop_items.user_id > 0 AND loop_items.resource_type IN ('collaborator') ORDER BY loop_items.user_id",quote(&item.id)),()).await.map_err(HttpError::internal)?;
    Ok(LoopItemDetailResponse {
        item: view,
        edit_context: Some(edit_context(
            item.metadata().unwrap_or(&ItemMetadata::default()),
            item.created_by_user_id == Some(user.id),
            people,
        )),
        related_issues: related_issues.into_iter().map(RelatedIssue::from).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn personal_issue_shares_are_visible_only_to_the_creator() {
        let meta = ItemMetadata {
            share: Some(json!({})),
            archived: Some(json!(true)),
            ..Default::default()
        };
        let context = edit_context(
            &meta,
            true,
            vec![Participant {
                loop_items_user_id: 7,
                loop_items_source: Some("team_invitation".into()),
                users_user_name: None,
            }],
        );
        assert_eq!(
            context,
            json!({"participants":[{"user_id":7,"user_name":null,"direct":false}],"resources":[],"archived":true,"has_shared_source":true})
        );
        assert_eq!(
            edit_context(&meta, false, vec![])["has_shared_source"],
            false
        );
    }
    #[test]
    fn participation_excludes_assignment_only_access() {
        let sql = participant_query(&["a", "b"], 7);
        assert!(sql.contains("created_by_user_id = 7"));
        assert!(sql.contains("user_id = 7 AND loop_items.resource_type IN ('collaborator')"));
        assert!(!sql.contains("assignee_user_id"));
    }
}
