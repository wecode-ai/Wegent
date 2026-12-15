// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::collaboration_agent_access::tests::{patch, session};
use brz_http_server::StatusCode;
use serde_json::json;

#[test]
fn only_routing_fields_survive_owner_projection() {
    let policies = serde_json::from_value::<OwnerPolicies>(json!({
        "system_prompt":"private", "mcp_servers":{},
        "execution_policy":{"mode":"fixed","environment_id":"92","unknown":true},
        "model_policy":{"mode":"fixed","model":{
            "runtime":"codex","provider":"openai","model_id":"fixed","source":"cloud",
            "local_model_id":"private",
            "cloud_model":{"type":"user","namespace":"default","resource_user_id":7,
                           "name":"configured","private":true}
        }}
    }))
    .unwrap();
    assert_eq!(
        serde_json::to_value(Routing::Owner(Box::new(policies))).unwrap(),
        json!({
            "execution_policy":{"mode":"fixed","environment_id":"92"},
            "model_policy":{"mode":"fixed","model":{
                "runtime":"codex","provider":"openai","model_id":"fixed","source":"cloud",
                "cloud_model":{"type":"user","namespace":"default","resource_user_id":7,
                               "name":"configured"}
            }}
        })
    );
}

async fn read(state: &AppState, actor: &str) -> Result<Value, StatusCode> {
    read_routing(state, session(state, actor).await, 3001)
        .await
        .map(|routing| serde_json::to_value(routing).unwrap())
        .map_err(|error| error.status())
}

pub(in crate::collaboration_agent_access) async fn verify(state: &AppState) -> anyhow::Result<()> {
    let team = json!({"spec":{"members":[
        {"botRef":{"name":"first"}},
        {"role":"leader","botRef":{"name":"runner","namespace":"custom"}}
    ]}});
    let bot = json!({"spec":{
        "execution_policy":{"mode":"fixed","environment_id":"92"},
        "model_policy":{"mode":"fixed","model":{"runtime":"codex","provider":"openai","model_id":"fixed"}},
        "agent_config":{"private":true}
    }});
    state
        .mysql
        .execute("UPDATE kinds SET json=? WHERE id=3001", (Json(team),))
        .await?;
    state
        .mysql
        .execute(
            "INSERT INTO kinds(id,user_id,kind,name,namespace,is_active,json) VALUES
         (3101,7,'Bot','runner','custom',TRUE,?),
         (3102,7,'Bot','runner','default',TRUE,JSON_OBJECT()),
         (3103,8,'Bot','runner','custom',TRUE,JSON_OBJECT()),
         (3104,7,'Ghost','runner','custom',TRUE,JSON_OBJECT())",
            (Json(bot),),
        )
        .await?;
    assert_eq!(
        read(state, "qa-owner").await.unwrap(),
        json!({
            "execution_policy":{"mode":"fixed","environment_id":"92"},
            "model_policy":{"mode":"fixed","model":{"runtime":"codex","provider":"openai","model_id":"fixed",
                                                    "source":null,"cloud_model":null}}
        })
    );
    state
        .mysql
        .execute("UPDATE kinds SET is_active=FALSE WHERE id=3101", ())
        .await?;
    assert_eq!(read(state, "qa-owner").await, Err(StatusCode::NOT_FOUND));
    state
        .mysql
        .execute("UPDATE kinds SET is_active=TRUE WHERE id=3101", ())
        .await?;
    verify_recipient(state).await
}

async fn verify_recipient(state: &AppState) -> anyhow::Result<()> {
    // A Team workspace share and a historical workspace agent grant confer no personal use.
    let recipient = || read(state, "qa-observer");
    assert_eq!(recipient().await, Err(StatusCode::NOT_FOUND));
    let selection = json!({
        "execution_policy":{"mode":"user_select"}, "model_policy":{"mode":"user_select"}
    });
    let direct = |role| patch(state, "qa-owner", 3001, "user", "8", role);
    for role in ["Developer", "Maintainer"] {
        assert_eq!(direct(Some(role)).await, StatusCode::NO_CONTENT);
        assert_eq!(recipient().await.unwrap(), selection);
    }
    assert_eq!(direct(None).await, StatusCode::NO_CONTENT);
    assert_eq!(recipient().await, Err(StatusCode::NOT_FOUND));
    state.mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,`role`,status,requested_at,created_at,updated_at)
         VALUES ('Namespace',2001,'user','8','Viewer','approved',NOW(),NOW(),NOW())", ()
    ).await?;
    // The group shares an ID with the old workspace grant.
    assert_eq!(recipient().await, Err(StatusCode::NOT_FOUND));
    let grant = |role| patch(state, "qa-owner", 3001, "namespace", "2001", role);
    assert_eq!(grant(Some("Developer")).await, StatusCode::NO_CONTENT);
    assert_eq!(recipient().await.unwrap(), selection);
    state
        .mysql
        .execute(
            "DELETE FROM resource_members WHERE resource_type='Namespace' AND resource_id=2001
         AND entity_type='user' AND entity_id='8'",
            (),
        )
        .await?;
    assert_eq!(recipient().await, Err(StatusCode::NOT_FOUND));
    assert_eq!(grant(None).await, StatusCode::NO_CONTENT);
    Ok(())
}
