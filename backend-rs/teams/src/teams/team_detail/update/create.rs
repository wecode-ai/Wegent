// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Creating a team uses the same bot permissions, shell checks and
//! post-commit summary as editing one.
use super::{Document, FastApiError, TeamsState, bad, check_group, replace_members, response};
use crate::{
    auth::SessionUser,
    create::{NewKind, created, exists, flush},
};
use brz_http_server::Response;

#[brz_http_server::post("/api/teams", group = teams)]
async fn create_team(
    #[inject(state)] state: &TeamsState,
    #[auth] user: SessionUser,
    body: serde_json::Value,
) -> Result<Response, FastApiError> {
    let mut body = super::validation::decode(body, true)?;
    let owner = i64::from(user.id);
    let bots = body
        .bots
        .take()
        .flatten()
        .ok_or_else(FastApiError::internal)?;
    let name = body.name.take().ok_or_else(FastApiError::internal)?;
    let scope = body
        .namespace
        .take()
        .flatten()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "default".into());
    let mut doc = Document::new_team(name, scope, body)?;
    let scope = &doc.metadata.namespace;
    if scope != "default" && !check_group(state, owner, scope, "Developer").await? {
        return Err(FastApiError::forbidden(format!(
            "You need at least Developer role in group '{scope}' to create teams"
        )));
    }
    if exists(state, "Team", owner, &doc.metadata.name, scope).await? {
        return Err(bad("Team name already exists, please modify the name"));
    }
    replace_members(state, owner, owner, &mut doc, bots).await?;
    let row = NewKind {
        kind: "Team",
        name: &doc.metadata.name,
        document: doc.create_document()?,
    };
    let saved = state
        .mysql
        .with_transaction(async |tx| {
            let ids = flush(state, tx, owner, &doc.metadata.namespace, &[row]).await?;
            response::refresh(tx, ids[0]).await
        })
        .await
        .map_err(super::internal)?;
    created(response::summary(state, saved).await?)
}
#[cfg(test)]
mod tests {
    use super::super::Update;
    use super::*;
    use serde_json::json;

    #[test]
    fn creation_keeps_explicit_false_and_member_reference() {
        let mut input: Update = serde_json::from_value(json!({
            "displayName":"Example","workflow":{"mode":"solo","leader_bot_id":9},
            "bind_mode":["chat"],"bots":[{"bot_id":9,"role":"leader","bot_prompt":""}],
            "display_config":{"show_final_answer_only":false},"requires_workspace":true,
            "inputPlaceholder":null,"quick_phrases":[]
        }))
        .unwrap();
        let member = input
            .bots
            .take()
            .flatten()
            .unwrap()
            .pop()
            .unwrap()
            .member("helper".into(), "default".into());
        let mut team = Document::new_team("demo".into(), "default".into(), input).unwrap();
        team.spec.members.push(member);
        assert_eq!(
            team.create_document().unwrap(),
            json!({
                "kind":"Team","spec":{"members":[{"botRef":{"name":"helper","namespace":"default"},"prompt":"","role":"leader","requireConfirmation":false,"contextPassing":"none"}],
                    "collaborationModel":"solo","bind_mode":["chat"],"displayConfig":{"show_final_answer_only":false},"requiresWorkspace":true,"quick_phrases":[]},
                "status":{"state":"Available"},"metadata":{"name":"demo","namespace":"default","displayName":"Example"},"apiVersion":"agent.wecode.io/v1"
            })
        );
    }

    #[test]
    fn creation_defaults_to_pipeline_without_null_update_fields() {
        let team = Document::new_team("sample".into(), "group".into(), Update::default()).unwrap();
        assert_eq!(
            team.create_document().unwrap()["spec"],
            json!({"members":[],"collaborationModel":"pipeline","quick_phrases":[]})
        );
    }
}
