use super::*;

pub(super) async fn verify(state: &AppState) {
    let parent = create_issue(state, user(7), input("Reports", None, vec![8]))
        .await
        .unwrap();
    let check = async |actor, issue_ids| {
        progress::progress(
            state,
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
        update_issue(state, user(recipient), &child.id, patch)
            .await
            .unwrap()
    };
    let mut children = Vec::new();
    for recipient in [9, 11, 12, 13, 14] {
        let mut body = input("Report", None, vec![recipient]);
        body.assignee_id = Some(recipient);
        body.parent_id = Some(parent.id.clone());
        body.due_at = Some("2027-01-05".into());
        let child = create_issue(state, user(7), body).await.unwrap();
        children.push(if children.len() < 3 {
            submit(&child).await
        } else {
            child
        });
    }
    assert_eq!(
        get_issue(state, user(9), &children[1].id)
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
    let detail = create_issue(state, user(7), nested).await.unwrap();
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
    update_issue(state, user(7), &child.id, reopen)
        .await
        .unwrap();
    let shared = check(8, ids()).await.unwrap();
    assert_eq!(shared["completed"], 0);
    assert_eq!(shared["unavailable"], 4);
    assert_eq!(shared["items"][0]["assignee_id"], 8);
    assert_eq!(check(7, ids()).await.unwrap()["completed"], 4);
    invitations::remove_collaborator(
        state,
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
