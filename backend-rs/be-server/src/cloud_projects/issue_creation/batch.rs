// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Local provider adapter for the board operation's per-entry transaction.
use super::*;
use crate::{
    issue_assignment::board::Board, issue_notification::Notification,
    issue_write_schema::json_literal,
};
use brz_mysql::{Json, MysqlError, MysqlResult, MysqlTransactionService as Tx};
use std::collections::BTreeMap;
use wegent_backend_persistence::sql_support::quote_sql_literal as literal;
use wegent_project_coordination::{
    cloud_projects::{AccessSession, ProjectAccessRow, project_access_details},
    loop_item_executions::TransactionView,
    loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS,
    project_store as store,
};

type Event = BTreeMap<&'static str, String>;
pub(crate) struct Created {
    pub(crate) id: String,
    project: String,
    notices: Vec<Notification>,
    effects: Option<crate::issue_assignment::InitialEffects>,
    event: Option<Event>,
    pub(in crate::cloud_projects) automation_event: Option<String>,
}
impl Created {
    // Source flushes the dirty operation row before the new incoming event.
    pub(crate) async fn flush_event(
        &mut self,
        tx: &mut Tx,
        schema: &LoopNodeSchema,
    ) -> Result<(), FastApiError> {
        if let Some(fields) = self.event.take() {
            schema
                .insert(tx, fields)
                .await
                .map_err(HttpError::internal)?;
        }
        Ok(())
    }
    pub(crate) async fn publish(self, state: &AppState) {
        crate::issue_notification::deliver(state, self.notices);
        if let Some(effects) = self.effects
            && let Some(app) = state.completion_app.get().and_then(|app| app.upgrade())
        {
            effects.deliver(&app, &self.project).await;
        }
    }
}

pub(super) async fn access(
    tx: &mut Tx,
    state: &AppState,
    project: i64,
    actor: i32,
) -> MysqlResult<Option<ProjectAccessRow>> {
    project_access_details(
        &TransactionView::new(tx, &state.mysql),
        project,
        actor,
        AccessSession::Request,
    )
    .await
}
pub(super) async fn parent(tx: &mut Tx, id: &str) -> MysqlResult<Option<repository::Parent>> {
    tx.fetch_optional(format!("SELECT {CLOUD_CONTEXT_COLUMNS} FROM loop_items WHERE loop_items.id = {} AND loop_items.resource_type IN ('task')",literal(id)),()).await
}
pub(super) async fn lock_assignment(tx: &mut Tx, id: &str) -> MysqlResult<()> {
    let _:(String,)=tx.fetch_one(format!("SELECT loop_items.id AS loop_items_id FROM loop_items WHERE loop_items.id = {} AND loop_items.resource_type IN ('task') FOR UPDATE",literal(id)),()).await?;
    Ok(())
}

pub(crate) async fn create(
    tx: &mut Tx,
    board: &Board<'_>,
    schema: &LoopNodeSchema,
    body: Value,
) -> Result<Created, FastApiError> {
    let context = CreationContext::load(tx, board).await?;
    context.create(tx, board, schema, body).await
}

/// Reuse the account and project snapshot only within the owning transaction.
pub(crate) struct CreationContext {
    user: Arc<UserRow>,
    project: i64,
    security: &'static str,
}
impl CreationContext {
    pub(crate) async fn load(tx: &mut Tx, board: &Board<'_>) -> Result<Self, FastApiError> {
        let user = crate::issue_assignment::repository::user_by_id(tx, board.actor.id)
            .await
            .map_err(HttpError::internal)?
            .ok_or_else(cloud_project_not_found)?;
        let row = access(tx, board.state, board.project, user.id)
            .await
            .map_err(HttpError::internal)?
            .ok_or_else(cloud_project_not_found)?;
        if !role_at_least(row.priority, "Developer") {
            return Err(FastApiError::forbidden("Insufficient permission"));
        }
        let metadata = row
            .project
            .metadata
            .as_ref()
            .and_then(|m| m.0.value.as_ref());
        if matches!(
            metadata.and_then(|v| v.task_provider.as_deref()),
            Some("github" | "gitlab" | "dingtalk_aitable")
        ) {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "This source does not provide atomic batch mutation receipts",
            ));
        }
        let security =
            if metadata.and_then(|v| v.default_issue_security.as_deref()) == Some("related") {
                "related"
            } else {
                "open"
            };
        Ok(Self {
            user: Arc::new(user),
            project: board.project,
            security,
        })
    }
    pub(crate) async fn create(
        &self,
        tx: &mut Tx,
        board: &Board<'_>,
        schema: &LoopNodeSchema,
        body: Value,
    ) -> Result<Created, FastApiError> {
        if self.project != board.project || self.user.id != board.actor.id {
            return Err(FastApiError::forbidden("Invalid creation context"));
        }
        let input = Input::decode(body)?;
        let (saved, selected) = Box::pin(write_issue(
            board.state,
            tx,
            board.project,
            self.user.clone(),
            &input,
            self.security,
            Some(schema),
        ))
        .await
        .map_err(HttpError::internal)??;
        let mut notices: Vec<_> = saved.assignment_notice.into_iter().collect();
        if let Some(Issued {
            project_name,
            assignee_name,
            bucket_name,
            priority,
            pending: true,
        }) = saved.issued
        {
            let payload = participation_payload(
                &saved.item,
                project_name,
                assignee_name,
                bucket_name,
                priority,
            );
            let created = Utc::now();
            let id = wegent_project_notifications::uuid();
            if let Some(pending) = wegent_project_notifications::issue_created_with_id(
                i64::from(saved.user.id),
                &saved.user.preferences,
                payload,
                id,
            ) {
                notices.push(Notification::at(
                    pending,
                    saved.user.id,
                    created.naive_utc(),
                ));
            }
        }
        let response = board.created_response(tx, &saved.item).await?;
        let (event, automation_event) = if let Some(rule) = selected {
            let id = automation::enqueue(
                tx,
                &saved.item.cloud_project_id,
                saved.user.id,
                &saved.item.id,
                json!(response),
                &rule,
            )
            .await
            .map_err(HttpError::internal)?;
            (None, id)
        } else {
            (
                event(
                    tx,
                    &saved.item.cloud_project_id,
                    &saved.item.id,
                    saved.user.id,
                    json!(response),
                )
                .await
                .map_err(HttpError::internal)?,
                None,
            )
        };
        Ok(Created {
            automation_event,
            id: saved.item.id,
            project: saved.item.cloud_project_id,
            notices,
            effects: saved.effects,
            event,
        })
    }
}

fn public_id(hook: &str, item: &str, payload: &Value) -> String {
    let mut identity = json!({"type":"task.created","subject":item,"payload":payload});
    identity.sort_all_objects();
    let identity = crate::json_compat::python_json_value_no_ascii(&identity);
    wegent_storage::s3_signing::hex_sha256(format!("{hook}:{identity}").as_bytes())[..36].to_owned()
}

async fn event(
    tx: &mut Tx,
    project_id: &str,
    item: &str,
    actor: i32,
    payload: Value,
) -> MysqlResult<Option<Event>> {
    let project = literal(project_id);
    let hook:Option<MysqlRow>=tx.fetch_optional(format!("SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \nWHERE loop_items.cloud_project_id = {project} AND loop_items.source = 'wework' AND (loop_items.deleted_at IS NULL OR loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND loop_items.resource_type IN ('incoming_hook') \n LIMIT 1"),()).await?;
    let (hook_id, metadata): (String, Option<Json<Value>>) = match hook {
        Some(hook) => (
            hook.get_required("loop_items_id")?,
            hook.get("loop_items_metadata")?,
        ),
        None => {
            let hook = crate::cloud_projects::issue_creation::automation::internal_hook(
                tx, project_id, None,
            )
            .await?
            .ok_or(MysqlError::RowNotFound)?;
            (hook.id, hook.metadata)
        }
    };
    let public = literal(&public_id(&hook_id, item, &payload));
    let existing:Option<MysqlRow>=tx.fetch_optional(format!("SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \nWHERE loop_items.public_id = {public} AND loop_items.resource_type IN ('incoming_event') \n LIMIT 1"),()).await?;
    let rule = if payload["workflow"]["advancement_policy"] == "ai" {
        payload["workflow"]["ai_automation_rule_id"].clone()
    } else {
        Value::Null
    };
    if existing.is_some() {
        return Ok(None);
    }
    let metadata = json!({"schema_version":1,"collection_mode":"internal","attempt_count":0,"automation_id":rule,"actor_user_id":actor,"normalized_events":[{"event_type":"task.created","resource":metadata.as_ref().map(|v|&v.0["resource"]),"subject":{"type":"task","id":item}}],"payload":payload});
    let id = store::id();
    Ok(Some(BTreeMap::from([
        ("id", literal(&id)),
        ("resource_type", "'incoming_event'".into()),
        ("cloud_project_id", project),
        ("parent_id", literal(&hook_id)),
        ("public_id", public),
        ("title", "'task.created'".into()),
        ("source", "'wework'".into()),
        ("status", "'received'".into()),
        ("created_by_user_id", actor.to_string()),
        ("metadata", json_literal(&metadata)),
    ])))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn event_identity_matches_sorted_python_json_with_unicode() {
        assert_eq!(
            public_id("hook", "I-1", &json!({"z":"字","a":1})),
            "35422b12193a7d7cc6511a14dfe1da32c872"
        );
    }
}
