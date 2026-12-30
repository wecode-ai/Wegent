// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Record only tags added by the committed edit, under the Issue's write lock.
use super::*;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlService;
use std::sync::Arc;

fn additions(previous: &Value, current: &[String]) -> Vec<String> {
    let mut added: Vec<_> = current
        .iter()
        .filter(|tag| {
            !previous
                .as_array()
                .is_some_and(|values| values.iter().any(|v| v.as_str() == Some(tag.as_str())))
        })
        .cloned()
        .collect();
    added.sort();
    added.dedup();
    added
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(in crate::issue_assignment) async fn stage(
    tx: &mut MysqlTransactionService,
    mysql: &MysqlService,
    user_reader: &Arc<dyn UserByIdReader>,
    id: &str,
    actor: &UserRow,
    access: &ItemReadAccess,
    previous: Option<Value>,
    requested: Option<&str>,
) -> Result<Option<String>, FastApiError> {
    let Some(previous) = previous else {
        return Ok(None);
    };
    let current = repository::refresh_on(&mut &mut *tx, id)
        .await
        .map_err(assignment_write_error)?;
    let view = project_response_on(
        user_reader,
        &TransactionView::new(tx, mysql),
        &current,
        actor,
        access,
    )
    .await?;
    let added = additions(&previous, &view.tags);
    if added.is_empty() {
        return Ok(None);
    }
    let mut payload = json!(view);
    payload["added_tags"] = json!(added);
    let event = wegent_project_scheduler::AutomationEvent {
        event_type: "task.tag_added".into(),
        project_id: view.cloud_project_id,
        subject_id: view.id,
        source: "board".into(),
        actor_user_id: actor.id.into(),
        payload,
        subject_type: "task".into(),
        event_id: String::new(),
        subscription_id: String::new(),
    };
    let rule = crate::cloud_projects::issue_creation::automation::select_edit(
        tx,
        &event,
        &board_metadata(access),
        requested,
    )
    .await
    .map_err(assignment_write_error)??;
    let schema = LoopNodeSchema::load(tx)
        .await
        .map_err(assignment_write_error)?;
    enqueue(
        tx,
        &schema,
        EditEvent {
            project: &event.project_id,
            item: id,
            version: view.version,
            previous_status: None,
            actor: actor.id,
            rule,
            payload: event.payload,
        },
        Vec::new(),
    )
    .await
    .map_err(assignment_write_error)
}

pub(in crate::issue_assignment) async fn dispatch(automation: &AutomationGateway, event: &str) {
    if let Err(error) = automation.process_issue_automation(event).await {
        tracing::warn!(%error,"Issue tag automation deferred to pending event scan");
    }
}

#[test]
fn only_new_tags_dispatch_in_deterministic_order() {
    let old = json!(["stable", "removed"]);
    assert_eq!(
        additions(&old, &["z".into(), "stable".into(), "auto".into()]),
        ["auto", "z"]
    );
    assert!(additions(&old, &["stable".into()]).is_empty());
}
