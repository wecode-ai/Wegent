// SPDX-License-Identifier: Apache-2.0
use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Comment {
    pub(super) request_id: String,
    pub(super) target: Target,
    body: String,
    #[serde(default)]
    mentions: Vec<Mention>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mention {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    label: String,
}
impl Comment {
    pub(super) fn valid(&self) -> bool {
        !self.target.item_id.is_empty()
            && !self.body.is_empty()
            && self.mentions.iter().all(|m| {
                matches!(m.kind.as_str(), "user" | "agent")
                    && !m.id.is_empty()
                    && !m.label.is_empty()
            })
    }
    pub(super) async fn apply(
        &self,
        caller: &Caller<'_>,
        tx: &mut Tx,
        raw: &Value,
        key: Option<&str>,
    ) -> Result<(Value, Option<Deferred>), FastApiError> {
        let board = caller.board(&self.target)?;
        board.project(tx, true).await?;
        let id = &self.target.item_id;
        let item = board.read(tx, caller.user_reader, id).await?;
        if !item.permissions.comment {
            return Err(FastApiError::not_found("Target is unavailable"));
        }
        let Some(key) = key else {
            return Ok((
                json!({"request_id":self.request_id,"state":"validated","committed":false,"observed_version":item.version,"business_validation":"revalidated_at_commit","requested_change":raw}),
                None,
            ));
        };
        let mut input = json!({"body":self.body,"client_message_id":receipt::digest(json!([key,self.request_id])),"automation_source":caller.context.automation_source});
        if let Some(mentions) = raw.get("mentions") {
            input["mentions"] = mentions.clone();
        }
        let (result, saved) = crate::project_activity_comments::stage_board_comment(
            tx,
            &caller.scan.queue.auth,
            &caller.scan.attachment_http,
            caller.actor,
            board.project,
            id,
            input,
        )
        .await?;
        Ok((
            json!({"request_id":self.request_id,"target":raw["target"],"state":"succeeded","committed":true,"item_version":null,"result":result}),
            Some(Deferred::Comment(Box::new(saved))),
        ))
    }
}

#[test]
fn comments_reject_extra_authority_and_invalid_mentions() {
    let mut raw = json!({"operation_key":"comments","items":[{"request_id":"one","target":{"space":{"project_store":"backend","space_id":"42"},"item_id":"i"},"body":"comment","mentions":[{"type":"user","id":"7","label":"name"}]}]});
    assert!(Arguments::parse(COMMENT_NAME, &raw).is_ok());
    assert!(Arguments::parse(NAME, &raw).is_err());
    raw["items"][0]["automation_source"] = json!({});
    assert!(Arguments::parse(COMMENT_NAME, &raw).is_err());
    raw["items"][0]
        .as_object_mut()
        .unwrap()
        .remove("automation_source");
    raw["items"][0]["mentions"][0]["type"] = json!("everyone");
    assert!(Arguments::parse(COMMENT_NAME, &raw).is_err());
}
