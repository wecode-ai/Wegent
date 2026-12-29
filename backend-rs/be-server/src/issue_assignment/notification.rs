// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::issue_notification::Notification;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlTransaction};
use futures_util::{StreamExt, pin_mut};
use serde_json::{Value, json};
use wegent_identity::auth::UserRow;
use wegent_notification_inbox::NOTIFICATION_COLUMNS;
use wegent_project_coordination::{
    cloud_projects::{members::ProjectEntityRow, metadata_board_statuses},
    loop_tasks::human_task_binding::direct_human_assignment_id,
};

use super::repository::{Item, User};

const KIND: &str = "issue_dispatch_assignment";

#[derive(FromMysqlRow)]
struct Existing {
    #[mysql(rename = "wework_notifications_payload")]
    payload: Json<Value>,
}

async fn duplicate(
    tx: &mut brz_mysql::MysqlTransactionService,
    recipient: i32,
    assignment_id: &str,
) -> MysqlResult<bool> {
    let rows = tx.fetch::<_, _, Existing>(
        format!(
            "SELECT {NOTIFICATION_COLUMNS} FROM wework_notifications \
             WHERE wework_notifications.user_id = {recipient} \
             AND wework_notifications.kind = '{KIND}'"
        ),
        (),
    );
    pin_mut!(rows);
    let mut exists = false;
    while let Some(row) = rows.next().await {
        exists |= row?.payload.0["humanAssignmentId"].as_str() == Some(assignment_id);
    }
    Ok(exists)
}

pub(super) async fn stage(
    tx: &mut brz_mysql::MysqlTransactionService,
    project: &ProjectEntityRow,
    item: &Item,
    actor: &UserRow,
    recipient: (i32, &User),
    assignment: &str,
) -> MysqlResult<Option<Notification>> {
    let metadata = json!({
        "board_config": project.metadata.as_ref()
            .and_then(|meta| meta.0.value.as_ref())
            .and_then(|meta| meta.board_config.as_ref())
            .map(brz_json::OpaqueJson::to_value)
    });
    let status = item.entity.status.as_deref().unwrap_or_default();
    let board = metadata_board_statuses(metadata.as_object().expect("board metadata"));
    let status = board
        .iter()
        .find(|(value, _name)| value == status)
        .map(|(_value, name)| name.as_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(status);
    stage_human(
        tx,
        HumanAssignment {
            project_id: &project.id,
            project_name: project.name.as_deref().unwrap_or_default(),
            item_id: &item.entity.id,
            name: item.name.as_deref(),
            status,
            title: item.entity.title.as_deref().unwrap_or_default(),
            description: item.entity.description.as_deref().unwrap_or_default(),
            priority: item.entity.priority.as_deref(),
            due_at: item.entity.due_at,
            actor,
            recipient_id: recipient.0,
            recipient_name: &recipient.1.user_name,
            preferences: recipient.1.preferences.as_deref(),
            assignment,
        },
    )
    .await
}

pub(crate) struct HumanAssignment<'a> {
    pub project_id: &'a str,
    pub project_name: &'a str,
    pub item_id: &'a str,
    pub name: Option<&'a str>,
    pub status: &'a str,
    pub title: &'a str,
    pub description: &'a str,
    pub priority: Option<&'a str>,
    pub due_at: Option<chrono::NaiveDateTime>,
    pub actor: &'a UserRow,
    pub recipient_id: i32,
    pub recipient_name: &'a str,
    pub preferences: Option<&'a str>,
    pub assignment: &'a str,
}

pub(crate) async fn stage_human(
    tx: &mut brz_mysql::MysqlTransactionService,
    notice: HumanAssignment<'_>,
) -> MysqlResult<Option<Notification>> {
    let HumanAssignment {
        project_id,
        project_name,
        item_id,
        name,
        status,
        title: item_title,
        description,
        priority,
        due_at,
        actor,
        recipient_id,
        recipient_name,
        preferences,
        assignment,
    } = notice;
    let human_id = direct_human_assignment_id(item_id, assignment);
    if duplicate(tx, recipient_id, &human_id).await? {
        return Ok(None);
    }
    let item_key = name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .or_else(|| {
            let (key, number) = item_id.rsplit_once('-')?;
            (!key.is_empty()
                && key.bytes().all(|ch| ch.is_ascii_alphanumeric())
                && !number.is_empty()
                && number.bytes().all(|ch| ch.is_ascii_digit()))
            .then_some(item_id)
        });
    let title = item_title.trim();
    let description = description.trim();
    let instructions = if description.is_empty() {
        title
    } else {
        description
    };
    let mut payload = json!({
        "projectId": project_id,
        "projectName": project_name,
        "itemId": item_id,
        "itemKey": item_key,
        "itemTitle": item_title,
        "itemStatus": status,
        "itemPriority": priority,
        "itemDueAt": due_at.map(|value| value.format("%Y-%m-%dT%H:%M:%S%.f").to_string()),
        "actorName": actor.user_name,
        "assigneeName": recipient_name,
        "action": "open_issue",
        "issueId": item_id,
        "dispatchTaskId": human_id,
        "humanAssignmentId": human_id,
        "dispatchId": format!("direct-human:{assignment}"),
        "roundId": "direct",
        "assignmentId": assignment,
        "taskTitle": title,
        "instructions": instructions,
        "workflowStageId": null,
    });
    if let Some(object) = payload.as_object_mut() {
        object.retain(|key, value| {
            key == "workflowStageId" || (!value.is_null() && value.as_str() != Some(""))
        });
        object.insert(
            "idempotencyKey".into(),
            json!(format!("human-assignment:{human_id}")),
        );
    }
    let body = match description.char_indices().nth(240) {
        Some(_) => {
            let end = description
                .char_indices()
                .nth(239)
                .expect("239th character")
                .0;
            format!("{}…", &description[..end])
        }
        None => description.to_owned(),
    };
    let created = chrono::Utc::now().naive_utc();
    let id = wegent_project_notifications::uuid();
    let pending = wegent_project_notifications::prepare_with_id(
        id,
        i64::from(recipient_id),
        KIND,
        &format!("新任务：{title}"),
        &body,
        payload,
        preferences,
    );
    Ok(Some(Notification::at(pending, actor.id, created)))
}
