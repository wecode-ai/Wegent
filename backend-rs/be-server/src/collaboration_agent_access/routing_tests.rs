// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::AppState;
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
    read_routing(&state.mysql, session(state, actor).await, 3001)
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
    let everyone = |role| patch(state, "qa-owner", 3001, "everyone", "all", role);
    assert_eq!(everyone(Some("Developer")).await, StatusCode::NO_CONTENT);
    assert_eq!(recipient().await.unwrap(), selection);
    assert_eq!(everyone(None).await, StatusCode::NO_CONTENT);
    assert_eq!(recipient().await, Err(StatusCode::NOT_FOUND));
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
    verify_resource_priority(state).await?;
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

async fn verify_resource_priority(state: &AppState) -> anyhow::Result<()> {
    use crate::collaboration_agent_access::{instance, update_access};
    use wegent_identity::runtime_model_auth::IssueModelRun;
    state
        .mysql
        .execute(
            "INSERT INTO kinds(id,user_id,kind,name,namespace,is_active,json) VALUES
        (3301,7,'Device','Laptop','default',TRUE,JSON_OBJECT()),
        (3302,7,'Model','Via group','default',TRUE,JSON_OBJECT()),
        (3303,7,'Model','Direct','default',TRUE,JSON_OBJECT())",
            (),
        )
        .await?;
    // Granting access to the second group requires more than the fixture's Viewer role.
    let other_group = async |role: &str| {
        state
            .mysql
            .execute(
                "UPDATE resource_members SET `role`=? WHERE resource_type='Namespace'
             AND resource_id=2002 AND entity_type='user' AND entity_id='7'",
                (role,),
            )
            .await
    };
    other_group("Developer").await?;
    let changes = json!({"changes":[
        {"entity_type":"everyone","entity_id":"all","role":"Developer","device_id":"3301","model_id":"3303"},
        {"entity_type":"namespace","entity_id":"2001","role":"Developer","device_id":"3301","model_id":"3302"},
        {"entity_type":"namespace","entity_id":"2002","role":"Developer","device_id":"3301"},
        {"entity_type":"user","entity_id":"8","role":"Developer","model_id":"3303"}
    ]});
    update_access(
        &state.mysql,
        session(state, "qa-owner").await,
        3001,
        serde_json::from_value(changes)?,
    )
    .await
    .unwrap();
    let resolve = async || {
        state
            .mysql
            .with_transaction(async |tx| personal_offer(tx, 3001, 8, None).await)
            .await
    };
    let offer = resolve().await?.unwrap();
    let device = offer.device.unwrap();
    let model = offer.model.unwrap();
    assert_eq!((device.resource, model.resource), (3301, 3303));

    // A direct Model and a group Device must both remain valid for this
    // exact recipient and live Issue run. Revocation cannot switch Models.
    let run = IssueModelRun {
        run: "issue-test-run".into(),
        issue: "issue-test".into(),
        team: 3001,
        actor: 8,
        device_grant: Some(device.grant),
        model_grant: Some(model.grant),
    };
    state
        .mysql
        .with_transaction(async |tx| {
            use wegent_project_coordination::project_store::insert;
            insert(
                tx,
                "task",
                json!({"id":run.issue,"created_by_user_id":8,"status":"pending",
            "metadata":{"resource_participants":[{"kind":"agent","id":3001}]}}),
            )
            .await?;
            insert(
                tx,
                "agent_run",
                json!({"id":run.run,"loop_item_id":run.issue,"created_by_user_id":8,
            "status":"running","assignee_team_id":3001}),
            )
            .await
        })
        .await?;
    let check = async |request: &IssueModelRun, principal, kind| {
        state
            .mysql
            .with_transaction(async |tx| {
                crate::personal_issues::agent_runs::check_issue_grant(tx, request, principal, kind)
                    .await
            })
            .await
    };
    let allowed = |principal, kind| check(&run, principal, kind);
    assert!(allowed(7, 3303).await?);
    assert!(!allowed(7, 3302).await?);
    assert!(!allowed(8, 3303).await?);

    // A live grant cannot keep an addressed run authorized after retirement.
    let publish = async |address, enabled| {
        instance::set(
            state,
            session(state, "qa-owner").await,
            run.team,
            address,
            enabled,
        )
        .await
        .unwrap()
    };
    let address = publish(None, true).await.unwrap();
    let addressed = IssueModelRun {
        run: "issue-addressed-run".into(),
        ..run.clone()
    };
    state
        .mysql
        .with_transaction(async |tx| {
            wegent_project_coordination::project_store::insert(
                tx,
                "agent_run",
                json!({"id":addressed.run,"loop_item_id":run.issue,"created_by_user_id":run.actor,
                    "status":"running","assignee_team_id":run.team,"metadata":{"instance_id":address}}),
            )
            .await
        })
        .await?;
    assert!(check(&addressed, 7, 3303).await?);
    publish(Some(address), false).await;
    assert!(!check(&addressed, 7, 3303).await?);
    assert!(allowed(7, 3303).await?);

    // Losing the selected membership invalidates the running grant, even
    // though a second group still offers the same device to the same user.
    let membership = async |status: &str| {
        state
            .mysql
            .execute(
                "UPDATE resource_members SET status=? WHERE resource_type='Namespace'
             AND resource_id=2001 AND entity_type='user' AND entity_id='8'",
                (status,),
            )
            .await
    };
    membership("pending").await?;
    let next = resolve().await?.unwrap();
    let alternate = next.device.unwrap();
    assert_eq!(alternate.resource, device.resource);
    assert_ne!(alternate.grant, device.grant);
    assert_eq!(next.model.unwrap().grant, model.grant);
    assert!(!allowed(7, 3303).await?);
    membership("approved").await?;
    assert_eq!(resolve().await?.unwrap().device, Some(device));
    assert_eq!(
        patch(state, "qa-owner", 3001, "namespace", "2002", None).await,
        StatusCode::NO_CONTENT
    );
    other_group("Viewer").await?;
    assert!(allowed(7, 3303).await?);
    state
        .mysql
        .execute(
            "UPDATE loop_items SET status='completed' WHERE id='issue-test'",
            (),
        )
        .await?;
    assert!(!allowed(7, 3303).await?);
    state
        .mysql
        .execute(
            "UPDATE loop_items SET status='pending' WHERE id='issue-test'",
            (),
        )
        .await?;
    assert!(allowed(7, 3303).await?);

    assert_eq!(
        read(state, "qa-observer").await.unwrap(),
        json!({
            "execution_policy":{"mode":"user_select"}, "model_policy":{"mode":"user_select"},
            "offered_device":{"grant_id":device.grant.to_string(),"name":"Laptop"},
            "offered_model":{"grant_id":model.grant.to_string(),"name":"Direct"}
        })
    );
    assert_eq!(
        patch(state, "qa-owner", 3001, "user", "8", None).await,
        StatusCode::NO_CONTENT
    );
    let remaining = resolve().await?.unwrap();
    assert_eq!(remaining.device, Some(device));
    assert!(!allowed(7, 3303).await?);
    assert_eq!(remaining.model.unwrap().resource, 3302);

    // After group access ends, a fresh run can use the explicit Everyone
    // grants. Old grant ids cannot be replayed, even for identical resources.
    membership("pending").await?;
    let public = resolve().await?.unwrap();
    let public_device = public.device.unwrap();
    let public_model = public.model.unwrap();
    assert_eq!(
        (public_device.resource, public_model.resource),
        (3301, 3303)
    );
    assert_ne!(public_device.grant, device.grant);
    assert_ne!(public_model.grant, model.grant);
    assert!(!allowed(7, 3303).await?);
    let mut public_run = run.clone();
    public_run.device_grant = Some(public_device.grant);
    public_run.model_grant = Some(public_model.grant);
    let public_allowed = || check(&public_run, 7, 3303);
    assert!(public_allowed().await?);
    assert_eq!(
        patch(state, "qa-owner", 3001, "everyone", "all", None).await,
        StatusCode::NO_CONTENT
    );
    assert!(!public_allowed().await?);
    assert!(resolve().await?.is_none());
    membership("approved").await?;
    state
        .mysql
        .execute("UPDATE kinds SET is_active=FALSE WHERE id=3301", ())
        .await?;
    let remaining = resolve().await?.unwrap();
    assert!(remaining.device.is_none());
    assert_eq!(remaining.model.unwrap().resource, 3302);
    Ok(())
}
