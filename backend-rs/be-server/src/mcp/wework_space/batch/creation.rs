// SPDX-License-Identifier: Apache-2.0
//! Creation has no target until the local provider has allocated an Issue.
use super::*;
use crate::{cloud_projects::issue_creation::batch, issue_write_schema::LoopNodeSchema};
use std::sync::Arc;

pub(super) enum Deferred {
    Assignment(Box<Publication>),
    Created(Box<batch::Created>),
    Comment(Box<crate::project_activity_comments::BoardComment>),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CreateEntry {
    pub request_id: String,
    pub space: BoardSpace,
    pub(super) item: serde_json::Map<String, Value>,
}

pub(super) fn blocking_key(entry: &Value) -> String {
    receipt::digest(
        entry
            .get("target")
            .cloned()
            .unwrap_or_else(|| json!(["create", entry["request_id"]])),
    )
}

impl CreateEntry {
    /// Only the protocol schema is checked before a preview. The provider
    /// validates the domain model separately for each committed entry.
    pub(super) fn valid(&self) -> bool {
        self.item
            .get("title")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
            && self.item.iter().all(|(key, value)| match key.as_str() {
                "title" | "description" | "assignee_type" | "assignee_id" => value.is_string(),
                "status" => value.as_str().is_some_and(|s| !s.is_empty()),
                "priority" => matches!(
                    value.as_str(),
                    Some("none" | "low" | "medium" | "high" | "urgent")
                ),
                "parent_id" | "milestone_id" | "start_at" | "due_at" | "assignee_agent_id"
                | "assignee_group_id" => value.is_null() || value.is_string(),
                "assignee_user_id" => value.is_null() || value.is_i64() || value.is_u64(),
                "notify_assignee" => value.is_boolean(),
                "workflow" => value.is_object() || value.is_null(),
                "tags" => value.as_array().is_some_and(|tags| {
                    tags.iter()
                        .all(|t| t.as_str().is_some_and(|s| !s.is_empty()))
                }),
                _ => false,
            })
    }

    pub(super) async fn apply(
        &self,
        caller: &Caller<'_>,
        tx: &mut Tx,
        raw: &Value,
        schema: Option<&Arc<LoopNodeSchema>>,
    ) -> Result<(Value, Option<Deferred>), FastApiError> {
        let board = caller.board_space(&self.space)?;
        board.project(tx, true).await?;
        let Some(schema) = schema else {
            return Ok((
                json!({"request_id":self.request_id,"state":"validated","committed":false,"observed_version":null,"business_validation":"revalidated_at_commit","requested_change":raw}),
                None,
            ));
        };
        let created = batch::create(
            tx,
            &board,
            caller.user_reader,
            &caller.scan.queue.erp,
            schema,
            raw["item"].clone(),
        )
        .await?;
        let result = board.read(tx, caller.user_reader, &created.id).await?;
        let outcome = json!({"request_id":self.request_id,"target":{"space":raw["space"],"item_id":result.id},"state":"succeeded","committed":true,"item_version":result.version,"result":result});
        Ok((outcome, Some(Deferred::Created(Box::new(created)))))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn creation_uses_space_and_distinct_request_ids_without_target_or_version() {
        let item = json!({"request_id":"a","space":{"project_store":"backend","space_id":"42"},"item":{"title":"Child","parent_id":"EX-2","assignee_user_id":7,"notify_assignee":true,"status":"todo"}});
        let mut raw = json!({"operation_key":"one","preview":true,"items":[item]});
        assert!(Arguments::parse(CREATE_NAME, &raw).is_ok());
        assert!(Arguments::parse(NAME, &raw).is_err());
        assert!(matches!(
            parse_tool(Some(&json!({"name":CREATE_NAME,"arguments":raw}))),
            Ok(BoardTool::BatchCreateBoardItems(_))
        ));
        assert!(
            listing()["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == CREATE_NAME)
        );
        let mut second = item.clone();
        second["request_id"] = json!("b");
        assert_ne!(blocking_key(&item), blocking_key(&second));
        raw["items"] = json!([item, item]);
        assert!(Arguments::parse(CREATE_NAME, &raw).is_err());
        raw["items"] = json!([item, second]);
        assert!(Arguments::parse(CREATE_NAME, &raw).is_ok());
        raw["items"][0]["item"] =
            json!({"title":"Assigned","assignee_type":"user","assignee_id":"7"});
        assert!(Arguments::parse(CREATE_NAME, &raw).is_ok());
        raw["items"][0]["item"]["assignee_user_id"] = json!(8);
        assert!(Arguments::parse(CREATE_NAME, &raw).is_err());
        raw["items"][0]["item"]
            .as_object_mut()
            .unwrap()
            .remove("assignee_user_id");
        raw["items"][0]["item"]["version"] = json!(3);
        assert!(Arguments::parse(CREATE_NAME, &raw).is_err());
    }
}
