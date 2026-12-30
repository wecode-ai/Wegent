// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::AppState;
use crate::collaboration_agent_access::tests::{patch, session};
use serde_json::json;

#[test]
fn profile_validates_character_limits_and_rejects_private_settings() {
    let mut body = json!({
        "display_name":"人".repeat(100), "description":"字".repeat(20_000),
        "category":"类".repeat(64), "instructions":"行".repeat(50_000), "version":"v1"
    });
    let read = |value| serde_json::from_value::<Profile>(value);
    assert!(read(body.clone()).unwrap().validate().is_ok());
    for key in ["display_name", "description", "category", "instructions"] {
        let mut invalid = body.clone();
        invalid[key] = json!(format!("{}X", body[key].as_str().unwrap()));
        assert!(read(invalid).unwrap().validate().is_err());
    }
    body["display_name"] = json!("  ");
    assert!(read(body.clone()).unwrap().validate().is_err());
    body["display_name"] = json!("Agent");
    body["botRef"] = json!({"name":"other"});
    assert!(read(body).is_err());
}

async fn read(state: &AppState, actor: &str) -> Result<Profile, StatusCode> {
    read_profile(&state.mysql, session(state, actor).await, 3001)
        .await
        .map_err(|e| e.status())
}

async fn save(state: &AppState, actor: &str, profile: Profile) -> StatusCode {
    match update_profile(&state.mysql, session(state, actor).await, 3001, profile).await {
        Ok(response) => response.status(),
        Err(error) => error.status(),
    }
}

pub(in crate::collaboration_agent_access) async fn verify(state: &AppState) -> anyhow::Result<()> {
    let mut document = json!({
        "metadata":{"name":"Agent","labels":{"another_label":"kept"}},
        "spec":{"members":[
            {"role":"member","prompt":"Other","botRef":{"name":"first"}},
            {"role":"leader","prompt":"Original","botRef":{"name":"second"},"custom":true}
        ], "unrelated":{"private":"hidden"}},
        "status":{"state":"Available"}
    });
    state
        .mysql
        .execute("UPDATE kinds SET json=? WHERE id=3001", (Json(&document),))
        .await?;
    let owner = read(state, "qa-owner").await.unwrap();
    assert_eq!(
        serde_json::to_value(&owner)?,
        json!({
            "display_name":"Agent","description":"","instructions":"Original","category":"","version":owner.version
        })
    );
    assert_eq!(
        read(state, "qa-observer").await.err(),
        Some(StatusCode::NOT_FOUND)
    );
    assert_eq!(
        save(state, "qa-observer", owner).await,
        StatusCode::NOT_FOUND
    );
    verify_maintainer(state).await?;
    document["metadata"]["displayName"] = json!("Review");
    document["metadata"]["labels"]["collaboration_category"] = json!("dev");
    document["spec"]["description"] = json!("Code review");
    document["spec"]["members"][1]["prompt"] = json!("New instructions");
    let (Json(stored),): (Json<Value>,) = state
        .mysql
        .fetch_one("SELECT json FROM kinds WHERE id=3001", ())
        .await?;
    assert_eq!(stored, document);
    let mut owner = read(state, "qa-owner").await.unwrap();
    owner.category.clear();
    assert_eq!(save(state, "qa-owner", owner).await, StatusCode::NO_CONTENT);
    let (Json(labels),): (Json<Value>,) = state
        .mysql
        .fetch_one(
            "SELECT json->'$.metadata.labels' FROM kinds WHERE id=3001",
            (),
        )
        .await?;
    assert_eq!(labels, json!({"another_label":"kept"}));
    Ok(())
}

async fn verify_maintainer(state: &AppState) -> anyhow::Result<()> {
    state.mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,`role`,status,requested_at,created_at,updated_at)
         VALUES ('Namespace',2001,'user','8','RestrictedAnalyst','approved',NOW(),NOW(),NOW())", (),
    ).await?;
    let grant = |role| patch(state, "qa-owner", 3001, "namespace", "2001", role);
    assert_eq!(grant(Some("Maintainer")).await, StatusCode::NO_CONTENT);
    let owner = read(state, "qa-owner").await.unwrap();
    let mut edit = read(state, "qa-observer").await.unwrap();
    assert_eq!(owner.version, edit.version);
    edit.display_name = "Review".into();
    edit.description = "Code review".into();
    edit.category = "dev".into();
    edit.instructions = "New instructions".into();
    assert_eq!(
        save(state, "qa-observer", edit).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(save(state, "qa-owner", owner).await, StatusCode::CONFLICT);
    let pending = read(state, "qa-observer").await.unwrap();
    assert_eq!(pending.instructions, "New instructions");
    state.mysql.execute(
        "UPDATE resource_members SET status='rejected'
         WHERE resource_type='Namespace' AND resource_id=2001 AND entity_type='user' AND entity_id='8'", (),
    ).await?;
    assert_eq!(
        save(state, "qa-observer", pending).await,
        StatusCode::NOT_FOUND
    );
    state.mysql.execute(
        "UPDATE resource_members SET status='approved'
         WHERE resource_type='Namespace' AND resource_id=2001 AND entity_type='user' AND entity_id='8'", (),
    ).await?;
    let pending = read(state, "qa-observer").await.unwrap();
    assert_eq!(grant(None).await, StatusCode::NO_CONTENT);
    assert_eq!(
        save(state, "qa-observer", pending).await,
        StatusCode::NOT_FOUND
    );
    Ok(())
}
