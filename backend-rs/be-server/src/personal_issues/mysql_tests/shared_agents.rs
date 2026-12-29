use super::*;

fn agent(id: i64) -> ResourceInvitation {
    ResourceInvitation {
        kind: "agent".into(),
        id,
    }
}

fn invitation(ids: &[i64]) -> Input {
    let mut body = input("Independent agent use", None, vec![8]);
    body.resource_participants = ids.iter().copied().map(agent).collect();
    body
}

fn assignment(row: &Issue, id: i64) -> Input {
    let mut body = input(&row.title, Some(row.version), vec![8]);
    body.resource_participants = participants::references(&row.metadata.0.resource_participants);
    body.assignee_resource = Some(agent(id));
    body
}

async fn seed(state: &AppState) {
    state.mysql.execute(
        "INSERT INTO kinds(id,user_id,name,kind,namespace,is_active,json) VALUES
         (2201,7,'Shared space','CollaborationWorkspace','default',true,JSON_OBJECT()),
         (3101,9,'Direct','Team','default',true,JSON_OBJECT('spec',JSON_OBJECT('instructions','secret'))),
         (3102,9,'By group','Team','default',true,JSON_OBJECT()),
         (3103,9,'Private','Team','default',true,JSON_OBJECT()),
         (3104,0,'Public','Team','default',true,JSON_OBJECT()),
         (3105,9,'Project only','Team','projects/1001',true,JSON_OBJECT()),
         (3106,9,'Inactive','Team','default',false,JSON_OBJECT()),
         (3107,7,'Own','Team','default',true,JSON_OBJECT()),
         (3108,9,'Old workspace grant','Team','default',true,JSON_OBJECT())", (),
    ).await.unwrap();
    state
        .mysql
        .execute(
            "INSERT INTO namespace(id,owner_user_id,level,is_active) VALUES
         (2201,7,'group',TRUE),(2202,7,'organization',TRUE),(2203,9,'group',TRUE)",
            (),
        )
        .await
        .unwrap();
    state.mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,status,role,invited_by_user_id) VALUES
         ('CollaborationAgent',3101,'user','7','approved','Developer',9),
         ('CollaborationAgent',3102,'namespace','2201','approved','Maintainer',9),
         ('CollaborationAgent',3102,'workspace','2201','approved','Maintainer',9),
         ('Workspace',2201,'user','8','approved','Viewer',7),
         ('Namespace',2201,'user','8','approved','RestrictedAnalyst',7),
         ('Namespace',2201,'user','9','approved','Developer',7),
         ('Namespace',2203,'user','07','approved','Developer',9),
         ('Namespace',2203,'namespace','7','approved','Developer',9),
         ('Team',3103,'workspace','2201','approved','Developer',9),
         ('Team',3103,'user','7','approved','Developer',9),
         ('Team',3103,'project','1001','approved','Developer',9),
         ('CollaborationAgent',3103,'user','07','approved','Developer',9),
         ('CollaborationAgent',3103,'workspace','02201','approved','Developer',9),
         ('CollaborationAgent',3103,'namespace','02201','approved','Developer',9),
         ('CollaborationAgent',3103,'namespace','2201','approved','Viewer',9),
         ('CollaborationAgent',3103,'namespace','2202','approved','Developer',9),
         ('CollaborationAgent',3103,'namespace','2203','approved','Developer',9),
         ('CollaborationAgent',3103,'user','7','approved','Developer',8),
         ('CollaborationAgent',3103,'workspace','2201','approved','Viewer',9),
         ('CollaborationAgent',3104,'user','7','approved','Developer',0),
         ('CollaborationAgent',3105,'user','7','approved','Developer',9),
         ('CollaborationAgent',3106,'user','7','approved','Developer',9),
         ('CollaborationAgent',3108,'workspace','2201','approved','Maintainer',9)", (),
    ).await.unwrap();
}

pub(super) async fn verify(state: &AppState) {
    seed(state).await;
    let maintain = crate::collaboration_agent_access::authorization::agent_access(7, true);
    let editable: Vec<(i64,)> = state.mysql.fetch_all(
        format!("SELECT k.id FROM kinds k WHERE k.id BETWEEN 3101 AND 3108 AND {maintain} ORDER BY k.id FOR SHARE"),
        (),
    ).await.unwrap();
    assert_eq!(editable, [(3102,), (3107,)], "Maintainer and owner only");
    for id in [3103, 3104, 3105, 3106, 3108] {
        assert_eq!(
            create_issue(
                &state.mysql,
                &state.redis,
                &state.issue_im_recipient,
                user(7),
                invitation(&[3101, id])
            )
            .await
            .unwrap_err()
            .status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "ineligible agent {id}"
        );
    }
    let mut body = invitation(&[3101, 3102]);
    body.assignee_resource = Some(agent(3102));
    let row = create_issue(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(7),
        body,
    )
    .await
    .unwrap();
    assert_eq!(row.metadata.0.participants, [8]);
    agent_runs::verify_receipt_recovery(state, &row.id, user).await;
    assert_eq!(
        processing_resource(&state.mysql, user(7), &row.id, "agent", "3101")
            .await
            .unwrap(),
        json!({"team_id":3101,"name":"Direct","instructions":""})
    );
    for id in [8, 9] {
        assert_eq!(
            processing_resource(&state.mysql, user(id), &row.id, "agent", "3101")
                .await
                .unwrap_err()
                .status(),
            StatusCode::NOT_FOUND,
            "both a current invitation and agent authority are required"
        );
    }
    assert_eq!(
        processing_resource(&state.mysql, user(7), &row.id, "agent", "3107")
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND,
        "an owned agent must still be invited to the Issue"
    );
    assert_eq!(
        update_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(8),
            &row.id,
            assignment(&row, 3101)
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let row = update_issue(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(7),
        &row.id,
        assignment(&row, 3101),
    )
    .await
    .unwrap();
    project_boundary(state, &row).await;
    owner_deactivation(state, &row).await;
    group_revocation(state, &row).await;
    direct_revocation(state, &row).await;
}

async fn owner_deactivation(state: &AppState, row: &Issue) {
    let set_active = |active: bool| {
        state
            .mysql
            .execute("UPDATE users SET is_active=? WHERE id=9", (active,))
    };
    set_active(false).await.unwrap();
    assert_eq!(
        processing_resource(&state.mysql, user(7), &row.id, "agent", "3101")
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        update_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(7),
            &row.id,
            assignment(row, 3102)
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        create_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(7),
            invitation(&[3107, 3101])
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    set_active(true).await.unwrap();
}

async fn project_boundary(state: &AppState, row: &Issue) {
    let request = |id| CreateLoopIssue {
        issue: Input {
            assignee_resource: Some(agent(id)),
            ..invitation(&[id])
        },
        project_id: Some("1001".into()),
        project_status: None,
        request_id: Some("01".repeat(16)),
    };
    for id in [3101, 3102] {
        assert_eq!(
            create_loop_issue(
                &state.mysql,
                state.redis.as_ref(),
                state.issue_im_recipient.as_deref(),
                user(7),
                request(id)
            )
            .await
            .unwrap_err()
            .status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
    project_grant(state, &request).await;
    create_loop_issue(
        &state.mysql,
        state.redis.as_ref(),
        state.issue_im_recipient.as_deref(),
        user(7),
        request(3107),
    )
    .await
    .unwrap();
    let target = ProjectInput {
        project_id: "1001".into(),
        version: row.version,
        status: None,
    };
    assert_eq!(
        associate_project(&state.mysql, user(7), &row.id, target)
            .await
            .unwrap_err()
            .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        get_issue(&state.mysql, user(7), &row.id)
            .await
            .unwrap()
            .version,
        row.version
    );
}

async fn group_revocation(state: &AppState, row: &Issue) {
    let use_agent = |id| processing_resource(&state.mysql, user(id), &row.id, "agent", "3102");
    assert_eq!(use_agent(8).await.unwrap()["name"], "By group");
    // The same user's workspace membership remains approved throughout.
    for (role, status) in [
        ("Unknown", "approved"),
        ("Viewer", "pending"),
        ("Viewer", "rejected"),
    ] {
        state
            .mysql
            .execute(
                "UPDATE resource_members SET role=?,status=? WHERE resource_type='Namespace'
             AND resource_id=2201 AND entity_type='user' AND entity_id='8'",
                (role, status),
            )
            .await
            .unwrap();
        assert_eq!(
            use_agent(8).await.unwrap_err().status(),
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        update_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(8),
            &row.id,
            assignment(row, 3102)
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(use_agent(7).await.unwrap()["team_id"], 3102);
    state
        .mysql
        .execute("UPDATE namespace SET is_active=false WHERE id=2201", ())
        .await
        .unwrap();
    assert_eq!(
        use_agent(7).await.unwrap_err().status(),
        StatusCode::NOT_FOUND
    );
}

async fn direct_revocation(state: &AppState, row: &Issue) {
    use crate::collaboration_agent_access::instance::{set, verify_direct_visibility};

    // Both users participate in the Issue, but only one has a direct grant.
    let address = set(state, user(9), 3101, None, true)
        .await
        .unwrap()
        .unwrap();
    verify_direct_visibility(state, || user(7), Some(&address)).await;
    verify_direct_visibility(state, || user(8), None).await;
    // A prior consistent read in the transaction must not preserve an old grant.
    state.mysql.with_transaction(async |tx| {
        let (status,): (String,) = tx.fetch_one(
            "SELECT status FROM resource_members WHERE resource_type='CollaborationAgent' AND resource_id=3101",
            (),
        ).await?;
        assert_eq!(status, "approved");
        state.mysql.execute(
            "UPDATE resource_members SET status='rejected' WHERE resource_type='CollaborationAgent' AND resource_id=3101",
            (),
        ).await?;
        assert!(participants::resolve(tx, 7, &[agent(3101)], None).await?.is_none());
        Ok(())
    }).await.unwrap();
    verify_direct_visibility(state, || user(7), None).await;
    verify_direct_visibility(state, || user(9), Some(&address)).await;
    assert_eq!(
        processing_resource(&state.mysql, user(7), &row.id, "agent", "3101")
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        create_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(7),
            invitation(&[3101])
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let mut edit = assignment(row, 3101);
    edit.title = "Existing work".into();
    let updated = update_issue(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(7),
        &row.id,
        edit,
    )
    .await
    .unwrap();
    assert_eq!(updated.metadata.0.resource_participants[0].name, "Direct");
    assert_eq!(updated.metadata.0.assignee_resource, Some(agent(3101)));
    let mut clear = assignment(&updated, 3101);
    clear.assignee_resource = None;
    let unassigned = update_issue(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(7),
        &row.id,
        clear,
    )
    .await
    .unwrap();
    assert_eq!(
        update_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(7),
            &row.id,
            assignment(&unassigned, 3101)
        )
        .await
        .unwrap_err()
        .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
}

async fn project_grant(state: &AppState, request: impl Fn(i64) -> CreateLoopIssue) {
    let create = || {
        let mut body = request(3101);
        body.request_id = Some("02".repeat(16));
        create_loop_issue(
            &state.mysql,
            state.redis.as_ref(),
            state.issue_im_recipient.as_deref(),
            user(7),
            body,
        )
    };
    state.mysql.execute(
        "INSERT INTO loop_items(id,resource_type,cloud_project_id,status,description,metadata,created_by_user_id)
         VALUES ('4101','chat_agent','1001','active','',JSON_OBJECT('wegent_team_id',3101),7)",()
    ).await.unwrap();
    state.mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,status,role,invited_by_user_id)
         VALUES ('Team',3101,'workspace','2001','approved','Developer',9)",()
    ).await.unwrap();
    assert_eq!(
        create().await.unwrap_err().status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    state.mysql.execute(
        "INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,status,role,invited_by_user_id)
         VALUES ('CollaborationAgent',3101,'project','1001','approved','Developer',9)",()
    ).await.unwrap();
    for sql in [
        "UPDATE loop_items SET status='disabled' WHERE id='4101'",
        "UPDATE loop_items SET status='active', metadata=JSON_OBJECT('wegent_team_id',3101,'visibility','private') WHERE id='4101'",
        "UPDATE resource_members SET status='rejected' WHERE resource_id=3101 AND resource_type='Team'",
        "UPDATE loop_items SET metadata=JSON_OBJECT('wegent_team_id',3101) WHERE id='4101'",
    ] {
        state.mysql.execute(sql, ()).await.unwrap();
        assert_eq!(
            create().await.unwrap_err().status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
    }
    state.mysql.execute("UPDATE resource_members SET status='approved' WHERE resource_id=3101 AND resource_type='Team'",()).await.unwrap();
    create().await.unwrap();
    state.mysql.execute(
        "DELETE FROM resource_members WHERE resource_type='CollaborationAgent' AND resource_id=3101 AND entity_type='project'",()
    ).await.unwrap();
}
