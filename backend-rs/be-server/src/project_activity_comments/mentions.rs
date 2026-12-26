// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project member mentions, durable Issue wakeups and post-commit inbox delivery.
use super::{
    ActivityCommentCreate, bounded,
    repository::{access_point_on, record_sources_on, user_name_on},
};
use crate::{http_compat::FastApiError, issue_assignment::inbox, issue_notification::Notification};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use wegent_identity::auth::UserRow;
use wegent_project_coordination::{
    cloud_projects::{
        members::{self, ProjectEntityRow},
        metadata_board_statuses, role_for_priority,
    },
    loop_tasks::loop_repository::is_related_item_on,
};

fn invalid(message: &'static str) -> FastApiError {
    FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, message)
}

pub(super) fn normalized(input: &ActivityCommentCreate) -> Result<Vec<Value>, FastApiError> {
    input
        .mentions
        .iter()
        .enumerate()
        .map(|(index, value)| {
            let missing_or_invalid = |field: &str, expected: &str, message: &str| {
                let (kind, msg, input) = match value.get(field) {
                    Some(raw) => (expected, message, raw),
                    None => ("missing", "Field required", value),
                };
                FastApiError::request_validation(json!([{
                    "type":kind, "loc":["body","mentions",index,field], "msg":msg, "input":input
                }]))
            };
            if !matches!(value["type"].as_str(), Some("user" | "agent")) {
                return Err(missing_or_invalid(
                    "type",
                    "literal_error",
                    "Input should be 'user' or 'agent'",
                ));
            }
            for (field, max) in [("id", 128), ("label", 255)] {
                let text = value[field].as_str().ok_or_else(|| {
                    missing_or_invalid(field, "string_type", "Input should be a valid string")
                })?;
                bounded(text, 1, max, &format!("mentions.{index}.{field}"))?;
            }
            Ok(json!({"type":value["type"],"id":value["id"],"label":value["label"]}))
        })
        .collect()
}

// A user with an invitation can comment, but may not execute a task via an AI mention.
pub(super) async fn validate_agents(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    item_id: &str,
    user_id: i32,
    mentions: &[Value],
    external: bool,
) -> MysqlResult<Result<(), FastApiError>> {
    use super::repository::{mysql_literal, project_access_details_on};
    use wegent_project_coordination::loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS;
    let mut unknown = false;
    let mut has_agents = false;
    for mention in mentions {
        if mention["type"] != "agent" {
            continue;
        }
        has_agents = true;
        let id = mention["id"].as_str().expect("normalized agent id");
        let row: Option<MysqlRow> = tx.fetch_optional(format!(
            "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND loop_items.cloud_project_id = {} \
             AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
             AND loop_items.status = 'active' AND loop_items.resource_type IN ('chat_agent') LIMIT 1",
            mysql_literal(id), mysql_literal(project_id)), ()).await?;
        unknown |= row.is_none();
    }
    if unknown {
        return Ok(Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Mentioned AI is not a member of this project chat",
        )));
    }
    if !has_agents || external {
        return Ok(Ok(()));
    }
    let task: Option<MysqlRow> = tx.fetch_optional(format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {} \
         AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
         AND loop_items.resource_type IN ('task') LIMIT 1 FOR UPDATE", mysql_literal(item_id)), ()).await?;
    let Some(task) = task else {
        return Ok(Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "TODO not found",
        )));
    };
    if task
        .get::<String>("loop_items_cloud_project_id")?
        .as_deref()
        != Some(project_id)
    {
        return Ok(Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Project task not found",
        )));
    }
    let Ok(number) = project_id.parse::<i64>() else {
        return Ok(Err(FastApiError::forbidden("Insufficient permission")));
    };
    let access = project_access_details_on(&mut &mut *tx, number, user_id).await?;
    if !access
        .and_then(|a| role_for_priority(a.priority))
        .is_some_and(|role| members::has_permission(role, "Developer"))
    {
        return Ok(Err(FastApiError::forbidden("Insufficient permission")));
    }
    Ok(Ok(()))
}

pub(super) fn apply_dispatch(metadata: &mut Value, recipient: Option<Value>) {
    let mentions = metadata["mentions"]
        .as_array()
        .expect("normalized mentions");
    if mentions.is_empty() {
        let Some(recipient) = recipient else {
            return;
        };
        metadata["mentions"] = json!([{"type":"user","id":recipient["user_id"].to_string(),"label":recipient["name"]}]);
        metadata["stand_in_reply_to"] = recipient;
    } else if mentions.iter().any(|m| m["type"] == "agent") {
        return;
    }
    metadata["execution_dispatch"] = json!("comment_only");
}

#[derive(FromMysqlRow)]
pub(super) struct Issue {
    #[mysql(rename = "loop_items_name")]
    pub(super) name: Option<String>,
    #[mysql(rename = "loop_items_status")]
    pub(super) status: Option<String>,
    #[mysql(rename = "loop_items_priority")]
    pub(super) priority: Option<String>,
    #[mysql(rename = "loop_items_title")]
    pub(super) title: Option<String>,
    #[mysql(rename = "loop_items_due_at")]
    pub(super) due_at: Option<NaiveDateTime>,
    #[mysql(rename = "loop_items_metadata")]
    pub(super) metadata: Option<Json<Value>>,
    #[mysql(rename = "loop_items_assignee_user_id")]
    pub(super) assignee: Option<i32>,
}
#[derive(Default)]
pub(super) struct Staged {
    pub(super) recipients: BTreeSet<i32>,
    pub(super) recipient_names: std::collections::BTreeMap<i32, String>,
    wake: Value,
    notices: Vec<Notification>,
}
pub(super) fn excerpt(body: &str) -> String {
    let single = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if single.chars().nth(200).is_some() {
        format!("{}…", single.chars().take(199).collect::<String>())
    } else {
        single
    }
}

fn item_key<'a>(name: Option<&'a str>, id: &'a str) -> Option<&'a str> {
    name.map(str::trim).filter(|n| !n.is_empty()).or_else(|| {
        let (key, number) = id.rsplit_once('-')?;
        (!key.is_empty()
            && key.bytes().all(|c| c.is_ascii_alphanumeric())
            && !number.is_empty()
            && number.bytes().all(|c| c.is_ascii_digit()))
        .then_some(id)
    })
}

pub(super) enum Audience {
    Discussion,
    Blocking,
}

impl Audience {
    fn minimum_role(&self) -> &'static str {
        match self {
            Self::Discussion => "Viewer",
            Self::Blocking => "Developer",
        }
    }

    fn eligible(&self, role: &str) -> bool {
        members::has_permission(role, self.minimum_role())
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn stage_as(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    item_id: &str,
    actor: &UserRow,
    actor_name: &str,
    body: &str,
    mentions: &[Value],
    audience: Audience,
    reply_preview: Option<&str>,
    comment_id: &str,
    issue: Option<&Issue>,
    project: Option<&ProjectEntityRow>,
    external: Option<&super::external::ExternalIssue<'_>>,
) -> MysqlResult<Result<Staged, FastApiError>> {
    let mut staged = Staged::default();
    if mentions.is_empty() {
        return Ok(Ok(staged));
    }
    let denied = || invalid("Mentioned user cannot view this issue");
    let Ok(id) = project_id.parse::<i64>() else {
        return Ok(Err(denied()));
    };
    // An explicit invitation grants an Issue comment without a project role.
    // Mention recipients still need their own project membership and access.
    let invited_project;
    let project = if let Some(project) = project {
        project
    } else {
        invited_project = members::project_entity_on(&mut &mut *tx, id).await?;
        let Some(project) = invited_project.as_ref() else {
            return Ok(Err(denied()));
        };
        project
    };
    let config = project.metadata.as_ref().and_then(|m| m.0.value.as_ref());
    let mode = config.map_or("inherit", |v| v.membership_mode());
    for value in mentions.iter().filter(|m| m["type"] == "user") {
        let Some(recipient) = value["id"]
            .as_str()
            .and_then(|s| s.trim().parse::<i32>().ok())
        else {
            return Ok(Err(invalid("Mentioned user is invalid")));
        };
        staged.recipients.insert(recipient);
    }
    if staged.recipients.is_empty() {
        return Ok(Ok(staged));
    }
    // A question can only be answered by someone who can execute the
    // continuation. Keep ordinary notifications available to readers.
    let ids = staged.recipients.iter().copied().collect();
    let selected = members::mention_members_on(
        &mut &mut *tx,
        id,
        project.workspace_id,
        mode,
        &ids,
        audience.minimum_role(),
    )
    .await?;
    if !staged.recipients.iter().all(|id| selected.contains_key(id)) {
        return Ok(Err(invalid(match audience {
            Audience::Blocking => {
                "A blocking question requires a user who can execute this Agent in this project"
            }
            Audience::Discussion => "Mentioned user is not a project member",
        })));
    }
    if matches!(audience, Audience::Blocking) {
        staged.recipient_names = selected
            .values()
            .map(|user| (user.id, user.user_name.clone()))
            .collect();
    }
    let board =
        json!({"board_config":config.and_then(|m|m.board_config.as_ref()).map(|v|v.to_value())});
    let statuses = metadata_board_statuses(board.as_object().expect("board"));
    let mut provider_issue = None;
    staged.wake = json!({"projectId":project_id,"itemId":item_id,"commentId":comment_id});
    for &recipient in &staged.recipients {
        let resolved;
        let issue = if let Some(external) = external {
            resolved = match external
                .for_recipient(tx, recipient, &mut provider_issue)
                .await
            {
                Ok(issue) => issue,
                Err(error) => return Ok(Err(error)),
            };
            &resolved
        } else {
            let Some(issue) = issue else {
                return Ok(Err(denied()));
            };
            let security = issue
                .metadata
                .as_ref()
                .and_then(|m| m.0["security_level"].as_str())
                .filter(|s| matches!(*s, "related" | "open"))
                .or_else(|| config.and_then(|m| m.default_issue_security.as_deref()));
            let Some(access) = access_point_on(&mut &mut *tx, id, recipient).await? else {
                return Ok(Err(denied()));
            };
            let Some(role) = role_for_priority(access.priority) else {
                return Ok(Err(denied()));
            };
            record_sources_on(&mut &mut *tx, id, recipient, access.workspace_id).await?;
            if !audience.eligible(role)
                || (!members::has_permission(role, "Maintainer")
                    && security == Some("related")
                    && !is_related_item_on(&mut &mut *tx, item_id, recipient).await?)
            {
                return Ok(Err(denied()));
            }
            issue
        };
        let key = if external.is_some() {
            Some(item_id)
        } else {
            item_key(issue.name.as_deref(), item_id)
        };
        let raw = issue.status.as_deref().unwrap_or_default();
        let status = statuses
            .iter()
            .find(|(id, _)| id == raw)
            .map(|(_, name)| name.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(raw);
        let assignee = match issue.assignee {
            Some(user) if user == actor.id => Some(actor.user_name.clone()),
            Some(user) if user > 0 => user_name_on(&mut &mut *tx, i64::from(user)).await?,
            _ => None,
        };
        if recipient == actor.id {
            continue;
        }
        let preferences = selected
            .get(&recipient)
            .and_then(|user| user.preferences.as_deref());
        let preview = excerpt(body);
        let title = match issue.title.as_deref().filter(|v| !v.is_empty()) {
            Some(name) => format!("{} 在「{name}」提到了你", actor_name),
            None => format!("{} 在评论中提到了你", actor_name),
        };
        let mut payload = json!({
            "projectId":project_id,"projectName":project.name,"itemId":item_id,
            "itemKey":key,"itemTitle":issue.title,
            "itemStatus":status,"itemPriority":issue.priority,
            "itemDueAt":issue.due_at.map(|date|date.format(if date.and_utc().timestamp_subsec_micros()==0{"%Y-%m-%dT%H:%M:%S"}else{"%Y-%m-%dT%H:%M:%S%.6f"}).to_string()),
            "assigneeName":assignee,"actorName":actor_name,"replyPreview":reply_preview,"commentId":comment_id,"commentPreview":preview
        });
        payload.as_object_mut().expect("payload").retain(|key, v| {
            matches!(key.as_str(), "projectName" | "commentPreview" | "actorName")
                || (!v.is_null() && v.as_str() != Some(""))
        });
        let pending = wegent_project_notifications::prepare(
            i64::from(recipient),
            "mention",
            &title,
            &preview,
            payload,
            preferences,
        );
        staged.notices.push(Notification::new(pending, actor.id));
    }
    Ok(Ok(staged))
}

impl Staged {
    pub(super) async fn advance(
        &self,
        tx: &mut impl MysqlTransaction,
        item_id: &str,
    ) -> MysqlResult<()> {
        // Complete every visibility and group check before locking inbox owners.
        for &recipient in &self.recipients {
            inbox::stage_wakeup(tx, item_id, recipient, self.wake.clone())
                .await?
                .flush(tx)
                .await?;
        }
        Ok(())
    }
    pub(super) async fn flush(
        self,
        tx: &mut impl MysqlTransaction,
    ) -> MysqlResult<Vec<Notification>> {
        for notice in &self.notices {
            notice.flush(tx).await?;
        }
        Ok(self.notices)
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_public_mention_does_not_grant_execution_of_a_blocking_reply() {
        for role in ["Viewer", "Reporter"] {
            assert!(Audience::Discussion.eligible(role));
            assert!(!Audience::Blocking.eligible(role));
        }
        assert!(Audience::Blocking.eligible("Developer"));
    }

    #[test]
    fn mention_accepts_only_schema_fields() {
        let mut input: ActivityCommentCreate = serde_json::from_value(json!({
            "body": "Hi", "mentions": [{"type":"user","id":"42","label":"Alex","extra":true}]
        }))
        .unwrap();
        assert_eq!(
            normalized(&input).ok(),
            Some(vec![json!({"type":"user","id":"42","label":"Alex"})])
        );
        input.mentions[0]["id"] = Value::Null;
        assert_eq!(
            normalized(&input).unwrap_err().body_json()["errors"][0]["loc"],
            json!(["body", "mentions", 0, "id"])
        );
    }

    #[test]
    fn implicit_stand_in_mention_only_when_there_is_no_explicit_recipient() {
        let recipient = json!({"user_id":7,"name":"Alex","role_id":"writer"});
        let mut metadata = json!({"mentions":[]});
        apply_dispatch(&mut metadata, None);
        assert_eq!(metadata, json!({"mentions":[]}));
        apply_dispatch(&mut metadata, Some(recipient.clone()));
        assert_eq!(
            metadata["mentions"],
            json!([{"type":"user","id":"7","label":"Alex"}])
        );
        assert_eq!(metadata["stand_in_reply_to"], recipient);
        assert_eq!(metadata["execution_dispatch"], "comment_only");
        let mut explicit = json!({"mentions":[{"type":"user","id":"8","label":"Pat"}]});
        apply_dispatch(&mut explicit, Some(recipient));
        assert_eq!(explicit["mentions"][0]["id"], "8");
        assert!(explicit.get("stand_in_reply_to").is_none());
        assert_eq!(explicit["execution_dispatch"], "comment_only");
    }

    #[tokio::test]
    async fn agent_must_be_active_and_local_execution_requires_a_project_role() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::Text};
        let fixture = MysqlRows::start_results(|sql| {
            let row = vec![("loop_items_cloud_project_id", Text("42".into()))];
            if sql.contains("resource_type IN ('chat_agent')") {
                assert!(
                    sql.contains("loop_items.status = 'active'")
                        && sql.contains("loop_items.cloud_project_id = '42'")
                );
                if sql.contains("id = 'missing'") {
                    return (row, vec![]);
                }
                return (row.clone(), vec![row]);
            }
            if sql.contains("resource_type IN ('task')") {
                assert!(sql.contains("FOR UPDATE"));
                return (row.clone(), vec![row]);
            }
            (row, vec![])
        })
        .await;
        let result = fixture
            .mysql
            .with_transaction(async |tx| {
                for (id, status) in [
                    ("missing", StatusCode::CONFLICT),
                    ("active", StatusCode::FORBIDDEN),
                ] {
                    let agent = json!({"type":"agent","id":id,"label":"Writer"});
                    let error = validate_agents(tx, "42", "A-1", 7, &[agent], false)
                        .await?
                        .unwrap_err();
                    assert_eq!(error.status(), status);
                }
                Ok(())
            })
            .await;
        result.unwrap();
    }

    #[test]
    fn agent_mention_keeps_execution_enabled() {
        let mut input: ActivityCommentCreate = serde_json::from_value(json!({
            "body":"Hi", "mentions":[{"type":"user","id":"9","label":"Pat"},{"type":"agent","id":"bot","label":"Agent"}]
        })).unwrap();
        let mut metadata = json!({"mentions":normalized(&input).unwrap()});
        apply_dispatch(
            &mut metadata,
            Some(json!({"user_id":7,"name":"Alex","role_id":"writer"})),
        );
        assert_eq!(metadata["mentions"][1]["type"], "agent");
        assert!(metadata.get("execution_dispatch").is_none());
        assert!(metadata.get("stand_in_reply_to").is_none());
        input.mentions[1]["type"] = json!("system");
        assert!(normalized(&input).is_err());
    }

    #[test]
    fn preview_collapses_whitespace_then_limits_unicode_characters() {
        assert_eq!(excerpt(" hi\n\t你好 "), "hi 你好");
        assert_eq!(excerpt(&"甲".repeat(200)), "甲".repeat(200));
        assert_eq!(excerpt(&"甲".repeat(201)), format!("{}…", "甲".repeat(199)));
    }

    #[test]
    fn item_key_prefers_name_and_never_exposes_opaque_ids() {
        assert_eq!(item_key(Some(" A-2 "), "id"), Some("A-2"));
        assert_eq!(item_key(None, "AB-1"), Some("AB-1"));
        assert_eq!(item_key(None, "abc-def-1"), None);
    }
}
