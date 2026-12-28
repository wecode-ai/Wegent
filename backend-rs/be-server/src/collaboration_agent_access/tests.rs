// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_mysql::MysqlService;
use serde_json::{Value, json};

#[test]
fn only_supported_methods_are_selected_and_registered() {
    for (operation, writable) in [
        (":team_id/access", true),
        ("resource-options", false),
        (":team_id/resource-options", false),
        (":team_id/project-options", false),
        (":team_id/profile", true),
        (":team_id/instance", true),
        (":team_id/routing", false),
        ("access-groups", false),
        ("instances", false),
        ("a2a/cards", false),
    ] {
        let pattern = format!("/api/v1/collaboration-agents/{operation}");
        let mut methods = 0;
        for entry in
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
        {
            for route in (entry.0.routes)() {
                if route.path == pattern {
                    methods |= route.methods;
                }
            }
        }
        assert_eq!(methods, (1 << 1) | (u16::from(writable) << 4)); // GET, optional PATCH
    }
}

#[test]
fn only_canonical_subjects_and_explicit_grant_changes_are_accepted() {
    let parse = |body| {
        serde_json::from_value::<Change>(body)
            .ok()?
            .target_id(7)
            .ok()
            .map(str::to_owned)
    };
    let change =
        |kind: &str, id: &str, role| parse(json!({"entity_type":kind,"entity_id":id,"role":role}));
    assert_eq!(
        change("everyone", "all", json!("Developer")).as_deref(),
        Some("all")
    );
    assert_eq!(
        change("everyone", "all", json!(null)).as_deref(),
        Some("all")
    );
    assert_eq!(change("everyone", "all", json!("Maintainer")), None);
    for id in ["1", "ALL", "all ", ""] {
        assert_eq!(change("everyone", id, json!("Developer")), None);
    }
    assert_eq!(
        change("namespace", "7", json!("Developer")),
        Some(7.to_string())
    );
    assert_eq!(change("namespace", "8", json!(null)), Some(8.to_string()));
    assert_eq!(change("workspace", "7", json!("Developer")), None);
    assert_eq!(change("workspace", "7", json!(null)), None);
    assert_eq!(
        change("user", "8", json!("Maintainer")),
        Some(8.to_string())
    );
    assert_eq!(change("user", "8", json!(null)), Some(8.to_string()));
    assert_eq!(parse(json!({"entity_type":"user","entity_id":"8"})), None);
    assert_eq!(
        parse(json!({"entity_type":"user","entity_id":8,"role":null})),
        None
    );
    assert_eq!(change("user", "7", json!("Developer")), None);
    for id in ["+8", "08", "0", "-8", "8 ", "2147483648", "a/b"] {
        assert_eq!(change("user", id, json!("Developer")), None);
        assert_eq!(change("namespace", id, json!("Maintainer")), None);
    }
    assert_eq!(change("workspace", "08", json!("Maintainer")), None);
    assert_eq!(change("user", "8", json!("Owner")), None);
    assert_eq!(
        change("project", "8", json!("Developer")),
        Some(8.to_string())
    );
    assert_eq!(change("project", "8", json!("Maintainer")), None);
    assert_eq!(
        change("project", "9223372036854775807", json!("Developer")),
        Some(i64::MAX.to_string())
    );
    for value in ["0", "01", "-2", " 3", "9223372036854775808"] {
        let input: Change = serde_json::from_value(
            json!({"entity_type":"user","entity_id":"8","role":"Developer","model_id":value}),
        )
        .unwrap();
        assert!(resource_grants::offers(&[&input]).is_err());
    }
    let duplicate: AccessPatch = serde_json::from_value(json!({"changes":[
        {"entity_type":"user","entity_id":"8","role":"Maintainer"},
        {"entity_type":"user","entity_id":"8","role":null}
    ]}))
    .unwrap();
    assert!(duplicate.validate(7).is_err());
    let conflict: AccessPatch = serde_json::from_value(json!({
        "clear_developers":true,
        "changes":[{"entity_type":"user","entity_id":"8","role":"Developer"}]
    }))
    .unwrap();
    assert!(conflict.validate(7).is_err());
}

pub(super) async fn session(state: &AppState, name: &str) -> SessionUser {
    SessionUser(
        state
            .mysql
            .fetch_one(crate::auth::USER_BY_NAME_QUERY, (name,))
            .await
            .unwrap(),
    )
}

pub(super) async fn grants(state: &AppState, actor: &str, team: i64) -> Result<Value, StatusCode> {
    list_access(
        &state.mysql,
        session(state, actor).await,
        team,
        Query(ListQuery::default()),
    )
    .await
    .map(|grants| serde_json::to_value(grants).unwrap())
    .map_err(|error| error.status())
}

#[test]
fn sparse_roles_resume_after_scanned_keys_without_truncating_dense_roles() {
    let mut rows = (1000..=1000 + SCAN_LIMIT)
        .map(|id| Grant {
            entity_type: "user".into(),
            entity_id: id.to_string(),
            display_name: format!("User {id}"),
            role: "Developer".into(),
            device_id: None,
            model_id: None,
        })
        .collect::<Vec<_>>();
    rows[SCAN_LIMIT].role = "Maintainer".into();
    let first = grant_page(rows, None);
    assert_eq!(first.items.len(), PAGE_SIZE);
    assert_eq!(
        first.next_cursor["Developer"],
        format!("user:{}", 999 + PAGE_SIZE)
    );
    assert_eq!(
        first.next_cursor["Maintainer"],
        format!("user:{}", 999 + SCAN_LIMIT)
    );
    for (role, cursor) in first.next_cursor {
        let request = ListQuery {
            role: Some(role.into()),
            cursor: Some(cursor),
            ..ListQuery::default()
        };
        assert!(request.request(7).is_ok());
    }
}

#[test]
fn invalid_or_ambiguous_grant_queries_are_rejected() {
    for query in [
        json!({"role":"Owner"}),
        json!({"cursor":"user:8"}),
        json!({"role":"Maintainer","cursor":"workspace:012"}),
        json!({"role":"Maintainer","cursor":"workspace:12"}),
        json!({"role":"Maintainer","cursor":"namespace:012"}),
        json!({"targets":"workspace:1"}),
        json!({"targets":"namespace:1","role":"Maintainer"}),
        json!({"targets":"workspace:1","role":"Maintainer"}),
        json!({"targets":"user:7"}),
        json!({"targets":"user:8,project:01"}),
        json!({"targets":vec!["user:8";LOOKUP_LIMIT+1].join(",")}),
    ] {
        assert!(
            serde_json::from_value::<ListQuery>(query)
                .unwrap()
                .request(7)
                .is_err()
        );
    }
}

pub(super) async fn patch(
    state: &AppState,
    actor: &str,
    team_id: i64,
    entity_type: &str,
    entity_id: &str,
    role: Option<&str>,
) -> StatusCode {
    let change = Change {
        entity_type: entity_type.into(),
        entity_id: entity_id.into(),
        role: role.map(String::from),
        device_id: None,
        model_id: None,
    };
    let body = AccessPatch {
        changes: vec![change],
        clear_developers: false,
    };
    match update_access(&state.mysql, session(state, actor).await, team_id, body).await {
        Ok(response) => response.status(),
        Err(error) => error.status(),
    }
}

pub(super) async fn seed(mysql: &MysqlService) -> anyhow::Result<()> {
    mysql.execute("UPDATE users SET git_info=JSON_OBJECT(),created_at=NOW(),updated_at=NOW() WHERE id IN (7,8)", ()).await?;
    mysql
        .execute(
            "INSERT INTO kinds(id,user_id,kind,name,namespace,is_active,json) VALUES
             (3001,7,'Team','Agent','default',TRUE,JSON_OBJECT()),
             (3002,7,'Team','Project agent','projects/1001',TRUE,JSON_OBJECT()),
             (3003,0,'Team','Public','default',TRUE,JSON_OBJECT()),
             (3004,7,'Team','Retired','default',FALSE,JSON_OBJECT()),
             (2002,8,'CollaborationWorkspace','Workspace','default',TRUE,JSON_OBJECT()),
             (2003,7,'CollaborationWorkspace','Archived','default',FALSE,JSON_OBJECT())",
            (),
        )
        .await?;
    // Workspace and group IDs deliberately overlap. Their memberships and
    // sharing records must stay independent, including after a bulk revoke.
    mysql.execute(
        "INSERT INTO namespace(id,name,display_name,owner_user_id,visibility,description,level,is_active) VALUES
         (2001,'qa-group',NULL,7,'private','','group',TRUE),
         (2002,'other-group','Group',8,'private','','group',TRUE),
         (2003,'retired-group',NULL,7,'private','','group',FALSE),
         (2004,'organization',NULL,7,'private','','organization',TRUE)", (),
    ).await?;
    mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,`role`,status,invited_by_user_id,requested_at,created_at,updated_at) VALUES
         ('Workspace',2001,'user','8','Viewer','approved',7,NOW(),NOW(),NOW()),
         ('Workspace',2002,'user','7','Developer','approved',8,NOW(),NOW(),NOW()),
         ('Namespace',2002,'user','7','Viewer','approved',8,NOW(),NOW(),NOW()),
         ('CollaborationAgent',3001,'workspace','2001','Developer','approved',7,NOW(),NOW(),NOW()),
         ('Team',3001,'workspace','2002','Developer','approved',0,NOW(),NOW(),NOW())", (),
    ).await?;
    Ok(())
}

pub(crate) async fn verify(mysql: &MysqlService) -> anyhow::Result<()> {
    seed(mysql).await?;
    let state = crate::app_test_support::app(mysql.clone());
    super::routing::tests::verify(&state).await?;
    let user = |team, role| patch(&state, "qa-owner", team, "user", "8", role);
    for team in [2001, 3002, 3003, 3004] {
        assert_eq!(user(team, Some("Developer")).await, StatusCode::NOT_FOUND);
        assert_eq!(
            grants(&state, "qa-owner", team).await,
            Err(StatusCode::NOT_FOUND)
        );
    }
    verify_resource_grants(&state).await?;
    verify_batches(&state).await;
    super::profile::tests::verify(&state).await?;
    verify_paging(&state).await?;
    assert_eq!(user(3001, Some("Maintainer")).await, StatusCode::NO_CONTENT);
    // Even a named Maintainer cannot expose or administer the grant list.
    assert_eq!(
        grants(&state, "qa-observer", 3001).await,
        Err(StatusCode::NOT_FOUND)
    );
    let denied = patch(
        &state,
        "qa-observer",
        3001,
        "namespace",
        "2002",
        Some("Maintainer"),
    )
    .await;
    assert_eq!(denied, StatusCode::NOT_FOUND);
    verify_namespace(&state).await?;
    mysql
        .execute("UPDATE users SET is_active=FALSE WHERE id=8", ())
        .await?;
    assert_eq!(user(3001, Some("Developer")).await, StatusCode::NOT_FOUND);
    assert_eq!(user(3001, None).await, StatusCode::NO_CONTENT);
    assert_eq!(
        grants(&state, "qa-owner", 3001).await.unwrap(),
        json!({"items":[]})
    );
    let rows: Vec<(String, String, String)> = mysql.fetch_all(
        "SELECT resource_type,entity_type,entity_id FROM resource_members WHERE resource_id=3001 ORDER BY resource_type", (),
    ).await?;
    assert_eq!(
        rows,
        [
            (
                "CollaborationAgent".into(),
                "workspace".into(),
                "2001".into()
            ),
            ("Team".into(), "workspace".into(), "2002".into()),
        ]
    );
    mysql
        .execute("UPDATE users SET is_active=TRUE WHERE id=8", ())
        .await?;
    access_groups::verify(&state).await?;
    // Existing schemas may lack the optional directory and document indexes.
    mysql
        .execute("DROP INDEX ix_kinds_user_kind_ns_active ON kinds", ())
        .await?;
    mysql
        .execute(
            "DROP INDEX ix_knowledge_documents_kind_active_created ON knowledge_documents",
            (),
        )
        .await?;
    super::a2a::tests::verify(&state).await?;
    let owner = || session(&state, "qa-owner");
    let observer = || session(&state, "qa-observer");
    a2a::verify_card(&state, owner().await.into(), 3001, None).await;
    let address = instance::set(&state, owner().await, 3001, None, true)
        .await
        .unwrap()
        .unwrap();
    a2a::verify_card(&state, owner().await.into(), 3001, Some(&address)).await;
    a2a::verify_card(&state, observer().await.into(), 3001, None).await;
    assert_eq!(user(3001, Some("Developer")).await, StatusCode::NO_CONTENT);
    a2a::verify_card(&state, observer().await.into(), 3001, Some(&address)).await;
    assert_eq!(user(3001, None).await, StatusCode::NO_CONTENT);
    a2a::verify_card(&state, observer().await.into(), 3001, None).await;
    Ok(())
}

async fn verify_paging(state: &AppState) -> anyhow::Result<()> {
    let groups = (1000..=1000 + SCAN_LIMIT).collect::<Vec<_>>();
    state
        .mysql
        .execute(
            "INSERT INTO resource_members
         (resource_type,resource_id,entity_type,entity_id,`role`,status,invited_by_user_id,
          requested_at,created_at,updated_at)
         SELECT 'CollaborationAgent',3001,'namespace',c.id,'Developer','approved',7,NOW(),NOW(),NOW()
         FROM JSON_TABLE(?, '$[*]' COLUMNS (id INT PATH '$')) c
         UNION ALL SELECT 'CollaborationAgent',3001,'user','1000','Developer','approved',7,NOW(),NOW(),NOW()",
            (Json(groups),),
        )
        .await?;
    let group = |role| patch(state, "qa-owner", 3001, "namespace", "2001", role);
    assert_eq!(group(Some("Maintainer")).await, StatusCode::NO_CONTENT);
    let first = grants(state, "qa-owner", 3001).await.unwrap();
    assert_eq!(first["items"].as_array().unwrap().len(), PAGE_SIZE);
    let read = async |actor, query| {
        list_access(
            &state.mysql,
            session(state, actor).await,
            3001,
            Query(query),
        )
        .await
    };
    let next = |role: &str| ListQuery {
        role: Some(String::from(role)),
        cursor: first["next_cursor"][role].as_str().map(String::from),
        ..ListQuery::default()
    };
    let members = read("qa-owner", next("Developer")).await.unwrap();
    assert_eq!(members.items[0].entity_id, (1000 + PAGE_SIZE).to_string());
    let maintainers = read("qa-owner", next("Maintainer")).await.unwrap();
    assert_eq!(maintainers.items.len(), 1);
    assert_eq!(maintainers.items[0].entity_id, "2001");
    assert!(maintainers.next_cursor.is_empty());
    let lookup = || ListQuery {
        targets: Some("user:8,namespace:2001,namespace:2002".into()),
        ..ListQuery::default()
    };
    assert_eq!(read("qa-owner", lookup()).await.unwrap().items.len(), 2);
    assert_eq!(
        read("qa-observer", lookup()).await.err().unwrap().status(),
        StatusCode::NOT_FOUND
    );
    verify_scope_change(state).await;
    assert_eq!(group(None).await, StatusCode::NO_CONTENT);
    Ok(())
}

async fn verify_scope_change(state: &AppState) {
    let clear = async |actor, changes| {
        let body = serde_json::from_value(json!({
            "clear_developers":true,
            "changes":changes
        }))
        .unwrap();
        update_access(&state.mysql, session(state, actor).await, 3001, body).await
    };
    assert_eq!(
        clear("qa-observer", json!([]))
            .await
            .err()
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let promote = json!([{"entity_type":"user","entity_id":"8","role":"Maintainer"}]);
    assert_eq!(
        clear("qa-owner", promote).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let final_page = grants(state, "qa-owner", 3001).await.unwrap();
    let items = final_page["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["entity_id"], "2001");
    assert_eq!(items[1]["entity_id"], "8");
    assert!(items.iter().all(|grant| grant["role"] == "Maintainer"));
}

async fn verify_batches(state: &AppState) {
    let save = async |changes| {
        let patch = serde_json::from_value(json!({"changes":changes})).unwrap();
        update_access(&state.mysql, session(state, "qa-owner").await, 3001, patch).await
    };
    let added = save(json!([
        {"entity_type":"namespace","entity_id":"2001","role":"Developer"},
        {"entity_type":"user","entity_id":"8","role":"Maintainer"}
    ]))
    .await
    .unwrap();
    assert_eq!(added.status(), StatusCode::NO_CONTENT);
    let before = grants(state, "qa-owner", 3001).await.unwrap();
    assert_eq!(before["items"].as_array().unwrap().len(), 2);
    let denied = save(json!([
        {"entity_type":"namespace","entity_id":"2001","role":null},
        {"entity_type":"user","entity_id":"8","role":"Developer"},
        {"entity_type":"namespace","entity_id":"2002","role":"Developer"}
    ]))
    .await
    .err()
    .unwrap();
    assert_eq!(denied.status(), StatusCode::NOT_FOUND);
    assert_eq!(grants(state, "qa-owner", 3001).await.unwrap(), before);
    let changed = save(json!([
        {"entity_type":"namespace","entity_id":"2001","role":null},
        {"entity_type":"user","entity_id":"8","role":"Developer"}
    ]))
    .await
    .unwrap();
    assert_eq!(changed.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        grants(state, "qa-owner", 3001).await.unwrap(),
        json!({"items":[
            {"entity_type":"user","entity_id":"8","display_name":"qa-observer","role":"Developer"}
        ]})
    );
}

async fn verify_namespace(state: &AppState) -> anyhow::Result<()> {
    let grant = |id, role| patch(state, "qa-owner", 3001, "namespace", id, role);
    assert_eq!(
        patch(
            state,
            "qa-owner",
            3001,
            "workspace",
            "2001",
            Some("Developer")
        )
        .await,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    for id in ["8", "2002", "2003", "2004", "3001", "9999"] {
        assert_eq!(grant(id, Some("Developer")).await, StatusCode::NOT_FOUND);
    }
    assert_eq!(
        grant("2001", Some("Developer")).await,
        StatusCode::NO_CONTENT
    );
    state
        .mysql
        .execute("UPDATE namespace SET is_active=FALSE WHERE id=2001", ())
        .await?;
    assert_eq!(
        grant("2001", Some("Maintainer")).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        grants(state, "qa-owner", 3001).await.unwrap()["items"][0],
        json!({"entity_type":"namespace","entity_id":"2001","display_name":"qa-group","role":"Developer"})
    );
    assert_eq!(grant("2001", None).await, StatusCode::NO_CONTENT);
    state
        .mysql
        .execute("UPDATE namespace SET is_active=TRUE WHERE id=2001", ())
        .await?;
    state.mysql.execute("UPDATE resource_members SET `role`='Developer' WHERE resource_type='Namespace' AND resource_id=2002", ()).await?;
    assert_eq!(
        grant("2002", Some("Maintainer")).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        grants(state, "qa-owner", 3001).await.unwrap(),
        json!({"items":[
            {"entity_type":"namespace","entity_id":"2002","display_name":"Group","role":"Maintainer"},
            {"entity_type":"user","entity_id":"8","display_name":"qa-observer","role":"Maintainer"}
        ]})
    );
    let recipients: Vec<(i32,)> = state
        .mysql
        .fetch_all(
            "SELECT user_id FROM resource_members WHERE resource_type='CollaborationAgent'
         AND resource_id=3001 AND entity_type IN ('user','namespace') ORDER BY entity_type",
            (),
        )
        .await?;
    assert_eq!(recipients, [(0,), (8,)]);
    state
        .mysql
        .execute("UPDATE kinds SET user_id=8 WHERE id=3001", ())
        .await?;
    assert_eq!(
        grants(state, "qa-observer", 3001).await.unwrap(),
        json!({"items":[]})
    );
    state
        .mysql
        .execute("UPDATE kinds SET user_id=7 WHERE id=3001", ())
        .await?;
    state.mysql.execute("UPDATE resource_members SET status='rejected' WHERE resource_type='Namespace' AND resource_id=2002", ()).await?;
    assert_eq!(
        grant("2002", Some("Developer")).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(grant("2002", None).await, StatusCode::NO_CONTENT);
    Ok(())
}

async fn verify_everyone(state: &AppState) -> anyhow::Result<()> {
    let save = async |change: Value| {
        let body = serde_json::from_value(json!({"changes":[change]})).unwrap();
        update_access(&state.mysql, session(state, "qa-owner").await, 3001, body).await
    };
    let allowed = async |actor, edit| {
        let sql = authorization::agent_access(actor, edit);
        let (n,): (i64,) = state
            .mysql
            .fetch_one(
                format!("SELECT COUNT(*) FROM kinds k WHERE k.id=3001 AND {sql}"),
                (),
            )
            .await
            .unwrap();
        n == 1
    };
    let mut all = json!({"entity_type":"everyone","entity_id":"all","role":"Developer"});
    save(all.clone()).await.unwrap();
    assert!(allowed(8, false).await);
    assert!(!allowed(8, true).await);
    assert!(!allowed(0, false).await);
    let listed = grants(state, "qa-owner", 3001).await.unwrap();
    assert_eq!(
        listed["items"][0],
        json!({"entity_type":"everyone","entity_id":"all","role":"Developer","display_name":"Everyone"})
    );
    all["device_id"] = json!("4503");
    assert_eq!(
        save(all.clone()).await.err().unwrap().status(),
        StatusCode::NOT_FOUND
    );
    all["device_id"] = json!("4501");
    all["model_id"] = json!("4502");
    save(all.clone()).await.unwrap();
    let listed = grants(state, "qa-owner", 3001).await.unwrap();
    assert_eq!(listed["items"][0]["device_id"], "4501");
    assert_eq!(listed["items"][0]["model_id"], "4502");
    // A malformed public grant cannot confer access or revive old offers when repaired.
    state
        .mysql
        .execute(
            "UPDATE resource_members SET `role`='Maintainer'
        WHERE resource_type='CollaborationAgent' AND resource_id=3001 AND entity_type='everyone'",
            (),
        )
        .await?;
    assert!(!allowed(8, false).await);
    assert!(!allowed(8, true).await);
    save(json!({"entity_type":"everyone","entity_id":"all","role":"Developer"}))
        .await
        .unwrap();
    let repaired = grants(state, "qa-owner", 3001).await.unwrap();
    assert!(repaired["items"][0].get("device_id").is_none());
    assert!(repaired["items"][0].get("model_id").is_none());
    save(all).await.unwrap();
    save(json!({"entity_type":"everyone","entity_id":"all","role":null}))
        .await
        .unwrap();
    assert!(!allowed(8, false).await);
    Ok(())
}

async fn verify_resource_grants(state: &AppState) -> anyhow::Result<()> {
    state.mysql.execute("INSERT INTO kinds(id,user_id,kind,name,namespace,is_active,json) VALUES
        (4501,7,'Device','Own','default',TRUE,JSON_OBJECT()),
        (4502,7,'Model','Model','default',TRUE,JSON_OBJECT()),
        (4503,8,'Device','Other','default',TRUE,JSON_OBJECT()),
        (4504,7,'Device','Workspace','default',TRUE,JSON_OBJECT('spec',JSON_OBJECT('workspaceOwnerId',2001))),
        (4505,7,'Device','Retired','default',FALSE,JSON_OBJECT())",()).await?;
    let save = async |changes: Value| {
        let body = serde_json::from_value(json!({"changes":changes})).unwrap();
        update_access(&state.mysql, session(state, "qa-owner").await, 3001, body).await
    };
    verify_everyone(state).await?;
    let user = json!({"entity_type":"user","entity_id":"8","role":"Developer","device_id":"4501","model_id":"4502"});
    let namespace =
        json!({"entity_type":"namespace","entity_id":"2001","role":"Developer","model_id":"4502"});
    let project =
        json!({"entity_type":"project","entity_id":"1001","role":"Developer","device_id":"4501"});
    assert_eq!(
        save(json!([project])).await.err().unwrap().status(),
        StatusCode::NOT_FOUND
    );
    state.mysql.execute("INSERT INTO loop_items (id,resource_type,name,description,status,metadata,cloud_project_id,created_by_user_id,created_at,updated_at) VALUES ('grant-test','chat_agent','Reviewer','','active',JSON_OBJECT('wegent_team_id',3001),'1001',7,NOW(),NOW())",()).await?;
    resource_options::verify(state).await?;
    save(json!([user, namespace, project])).await.unwrap();
    let before = grants(state, "qa-owner", 3001).await.unwrap();
    let rows = before["items"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["model_id"], "4502");
    assert!(rows[0].get("device_id").is_none());
    assert_eq!(rows[1]["entity_type"], "project");
    assert_eq!(rows[1]["device_id"], "4501");
    assert!(rows[1].get("model_id").is_none());
    assert_eq!(rows[2]["device_id"], "4501");
    assert_eq!(rows[2]["model_id"], "4502");
    for id in ["4502", "4503", "4504", "4505"] {
        let mut invalid = user.clone();
        invalid["device_id"] = json!(id);
        assert_eq!(
            save(json!([invalid,{"entity_type":"namespace","entity_id":"2001","role":null}]))
                .await
                .err()
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(before, grants(state, "qa-owner", 3001).await.unwrap());
    save(
        json!([{"entity_type":"user","entity_id":"8","role":"Developer","device_id":null},
        {"entity_type":"namespace","entity_id":"2001","role":null}]),
    )
    .await
    .unwrap();
    let after = grants(state, "qa-owner", 3001).await.unwrap();
    assert_eq!(after["items"][1]["model_id"], "4502");
    assert!(after["items"][1].get("device_id").is_none());
    let body = AccessPatch {
        changes: vec![],
        clear_developers: true,
    };
    update_access(&state.mysql, session(state, "qa-owner").await, 3001, body)
        .await
        .unwrap();
    let (n,): (i64,) = state
        .mysql
        .fetch_one(
            "SELECT COUNT(*) FROM resource_members WHERE entity_type='agent_grant'",
            (),
        )
        .await?;
    assert_eq!(n, 0);
    Ok(())
}
