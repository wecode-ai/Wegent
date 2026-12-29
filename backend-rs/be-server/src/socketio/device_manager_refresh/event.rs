// SPDX-License-Identifier: Apache-2.0

//! A connection event continues an existing decision. It never opens a new
//! assignment or requests model credentials. A registered comment keeps
//! the original signer and can only continue its own status decision.
use super::*;
use crate::{project_activity_comments::manager_round_turn, responses::create::tokens};

pub(super) fn comment(request: &Round, root: &Value, turn: &str) -> Option<i64> {
    let id = root["comment_wait"]["execution"].as_i64()?;
    (crate::issue_assignment::current_comment_wait(root, id)
        && (request.arm_comment || root["comment_wait"]["armed"] == true)
        && request.runtime_task_id == format!("{}-manager-initial", request.dispatch_task_id)
        && turn == format!("{}-execution-{id}", request.runtime_task_id))
    .then_some(id)
}

pub(super) fn initial(request: &Round, root: &Value) -> bool {
    request.runtime_task_id == format!("{}-manager-initial", request.dispatch_task_id)
        && request.event_turn.as_deref()
            == Some(format!("{}-initial", request.runtime_task_id).as_str())
        && root["last_batch"].is_null()
        && root["pending_reply"].is_null()
        && root["manager_reply_execution_id"].is_null()
        && root["last_manager_turn"].is_null()
}

pub(super) fn current(request: &Round, root: &Value, turn: &str, round: &str) -> bool {
    !round.is_empty()
        && turn == manager_round_turn(&request.dispatch_id, round)
        && root["last_manager_turn"] != turn
        && root["pending_reply"].is_null()
        && root["manager_reply_execution_id"].is_null()
}

pub(super) async fn callback(
    lookup: ResourceLookup<'_>,
    auth: &AuthConfig,
    cmd: &PullCommand<'_>,
    socket: &str,
    grant: &Grant,
) -> Value {
    let denied = json!({"success":false,"code":"permission_denied"});
    let actor = if grant.reply {
        grant.row.assigner_user_id
    } else {
        cmd.owner_user_id
    };
    let Ok(user): Result<crate::auth::UserRow, _> = lookup
        .mysql
        .fetch_one(crate::user_reader::USER_BY_ID_QUERY, (actor,))
        .await
    else {
        return json!({"success":false,"code":"profiles_unavailable"});
    };
    if let Err(error) = online(lookup.redis, cmd, socket).await {
        return error;
    }
    let mut claims = tokens::scoped_task_claims(
        0,
        0,
        i64::from(user.id),
        &user.user_name,
        Some(grant.row.id),
        true,
    );
    if grant.reply {
        claims["manager_comment_event"] = json!(true);
    }
    match tokens::sign(auth, &claims, "manager event") {
        Ok(token) => json!({"manager_callback_token":token}),
        Err(_) => denied,
    }
}

#[test]
fn event_cannot_cross_turn_question_or_comment_boundaries() {
    let mut r = Round {
        project_id: "7".into(),
        loop_item_id: "B-1".into(),
        dispatch_id: "d".into(),
        dispatch_task_id: "codex-queue-9".into(),
        runtime_task_id: "codex-queue-9-manager-initial".into(),
        round_id: String::new(),
        arm_comment: false,
        event_turn: Some("codex-queue-9-manager-initial-initial".into()),
    };
    let turn = "codex-queue-9-manager-initial-execution-783";
    assert!(initial(&r, &json!({})));
    assert!(!initial(&r, &json!({"last_batch":"b"})));
    r.event_turn = Some(turn.into());
    let mut root = json!({"comment_wait":{"execution":783,"batch":"b"},"last_batch":"b"});
    assert_eq!(comment(&r, &root, turn), None);
    r.arm_comment = true;
    assert_eq!(comment(&r, &root, turn), Some(783));
    r.arm_comment = false;
    root["comment_wait"]["armed"] = json!(true);
    assert_eq!(comment(&r, &root, turn), Some(783));
    for changed in [
        json!({"pending_reply":{}}),
        json!({"last_batch":"c"}),
        json!({"manager_reply_execution_id":11}),
        json!({"comment_wait":{"execution":784,"armed":true,"batch":"b"}}),
    ] {
        let mut stale = root.clone();
        stale
            .as_object_mut()
            .unwrap()
            .extend(changed.as_object().unwrap().clone());
        assert_eq!(comment(&r, &stale, turn), None);
    }
    assert!(!initial(&r, &json!({})));
    r.runtime_task_id = "other".into();
    assert_eq!(comment(&r, &root, turn), None);
    r.event_turn = Some("codex-queue-9-manager-initial-initial".into());
    assert!(!initial(&r, &json!({})));
    let turn = manager_round_turn("d", "2");
    assert!(current(&r, &json!({}), &turn, "2"));
    assert!(!current(&r, &json!({}), &turn, "3"));
    assert!(!current(&r, &json!({"pending_reply":{}}), &turn, "2"));
    assert!(!current(
        &r,
        &json!({"manager_reply_execution_id":12}),
        &turn,
        "2"
    ));
}
