use super::*;

pub(super) async fn verify(state: &AppState) {
    let parent = create_issue(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(7),
        input("Reports", None, vec![8]),
    )
    .await
    .unwrap();
    let check = async |actor, issue_ids| {
        progress::progress(
            &state.mysql,
            user(actor),
            &parent.id,
            progress::Batch { issue_ids },
        )
        .await
    };
    state
        .mysql
        .execute(
            "INSERT INTO users(id,user_name,is_active) VALUES
         (11,'Finance',true),(12,'Sales',true),(13,'Design',true),(14,'Support',true)",
            (),
        )
        .await
        .unwrap();
    let submit = async |child: &Issue| {
        let recipient = child.assignee_id.unwrap();
        let mut patch = input("Report", Some(child.version), vec![recipient]);
        patch.assignee_id = Some(recipient);
        patch.due_at = Some("2027-01-05".into());
        patch.description = format!("Report by {recipient} at version {}", child.version);
        patch.status = "completed".into();
        update_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(recipient),
            &child.id,
            patch,
        )
        .await
        .unwrap()
    };
    let mut children = Vec::new();
    for recipient in [9, 11, 12, 13, 14] {
        let mut body = input("Report", None, vec![recipient]);
        body.assignee_id = Some(recipient);
        body.parent_id = Some(parent.id.clone());
        body.due_at = Some("2027-01-05".into());
        let child = create_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(7),
            body,
        )
        .await
        .unwrap();
        children.push(if children.len() < 3 {
            submit(&child).await
        } else {
            child
        });
    }
    assert_eq!(
        get_issue(&state.mysql, user(9), &children[1].id)
            .await
            .unwrap_err()
            .status(),
        StatusCode::NOT_FOUND
    );
    let ids = || {
        children
            .iter()
            .map(|child| child.id.clone())
            .collect::<Vec<_>>()
    };
    let mut nested = input("Details", None, vec![]);
    nested.parent_id = Some(children[0].id.clone());
    nested.status = "completed".into();
    let detail = create_issue(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(7),
        nested,
    )
    .await
    .unwrap();
    let mut references = ids();
    references.extend([children[0].id.clone(), detail.id, "missing".into()]);
    let partial = check(7, references).await.unwrap();
    assert_eq!(partial["requested"], 7);
    assert_eq!(partial["completed"], 3);
    assert_eq!(partial["unavailable"], 2);
    assert_eq!(partial["items"].as_array().unwrap().len(), 5);
    assert_eq!(
        partial["items"][0],
        json!({"issue_id":children[0].id, "assignee_id":9,
        "status":"completed","version":children[0].version,"due_at":"2027-01-05","archived":false})
    );
    // Neither a parent invitation nor a child assignment opens the other scope.
    assert_eq!(
        check(8, ids()).await.unwrap(),
        json!({"parent_id":parent.id,
        "requested":5,"completed":0,"unavailable":5,"items":[]})
    );
    assert_eq!(
        check(9, ids()).await.unwrap_err().status(),
        StatusCode::NOT_FOUND
    );

    for child in [&children[0], &children[3], &children[4]] {
        submit(child).await;
    }
    let final_view = check(7, ids()).await.unwrap();
    assert_eq!(final_view["completed"], 5);
    assert_eq!(final_view["requested"], 5);
    assert_eq!(final_view["items"][0]["version"], children[0].version + 1);

    let child = &children[1];
    let mut reopen = input("Needs revision", Some(child.version), vec![8, 11]);
    reopen.assignee_id = Some(8);
    let reopened = update_issue(
        &state.mysql,
        &state.redis,
        &state.issue_im_recipient,
        user(7),
        &child.id,
        reopen,
    )
    .await
    .unwrap();
    verify_reminders(state, &reopened, child.version).await;
    let shared = check(8, ids()).await.unwrap();
    assert_eq!(shared["completed"], 0);
    assert_eq!(shared["unavailable"], 4);
    assert_eq!(shared["items"][0]["assignee_id"], 8);
    assert_eq!(check(7, ids()).await.unwrap()["completed"], 4);
    invitations::remove_collaborator(
        &state.mysql,
        &state.redis,
        TransactionFlexibleUser::Session("Owner".into()),
        &child.id,
        8,
        Query(Default::default()),
    )
    .await
    .unwrap();
    let revoked = check(8, ids()).await.unwrap();
    assert_eq!(revoked["unavailable"], 5);
    assert_eq!(revoked["items"], json!([]));
}

async fn verify_reminders(state: &AppState, issue: &Issue, old_version: i64) {
    let key = crate::wework_auth_tokens::uuid4_hex().unwrap();
    let send = |person, version, replayable: bool| {
        comment(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(7),
            &issue.id,
            CommentInput {
                body: "Please confirm".into(),
                assistant_generated: true,
                request_id: replayable.then(|| key.clone()),
                mentioned_user_ids: vec![person],
                assignment_version: version,
                ..Default::default()
            },
        )
    };
    let messages = || discussion_ids(&state.mysql, "", &issue.id);
    let before = messages().await;
    // The previous assignee still participates. Neither a stale version nor
    // a stale recipient may create a new assignment reminder.
    for (person, version) in [(11, old_version), (8, old_version), (11, issue.version)] {
        assert_eq!(
            send(person, Some(version), false)
                .await
                .unwrap_err()
                .status(),
            StatusCode::CONFLICT
        );
    }
    assert_eq!(messages().await, before);
    send(11, None, false).await.unwrap();
    let observed = get_issue(&state.mysql, user(7), &issue.id)
        .await
        .unwrap()
        .version;
    let remind = || send(8, Some(observed), true);
    let receipt = remind().await.unwrap();
    let published = messages().await;
    assert_eq!(published.len(), before.len() + 2);

    let change = async |version, status: &str, archived| {
        let mut patch = input("Needs revision", Some(version), vec![8, 11]);
        patch.assignee_id = Some(8);
        patch.archived = archived;
        patch.status = status.into();
        update_issue(
            &state.mysql,
            &state.redis,
            &state.issue_im_recipient,
            user(7),
            &issue.id,
            patch,
        )
        .await
        .unwrap()
        .version
    };
    let mut version = get_issue(&state.mysql, user(7), &issue.id)
        .await
        .unwrap()
        .version;
    for (status, archived) in [("pending", true), ("completed", false)] {
        version = change(version, status, archived).await;
        assert_eq!(remind().await.unwrap(), receipt);
        assert_eq!(
            send(8, Some(version), false).await.unwrap_err().status(),
            StatusCode::CONFLICT
        );
        assert_eq!(messages().await, published);
    }
    change(version, "pending", false).await;
}
