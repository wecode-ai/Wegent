// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Board tools own their own transaction and receipt. Never dispatch work or
//! commit the Issue independently of that receipt.
use super::*;
use crate::background_jobs::robot::QueueContext;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use crate::user_reader::UserByIdReader;
use brz_mysql::MysqlTransactionService as Tx;
use std::sync::Arc;
use wegent_project_coordination::{
    board_snapshot::repository::{ProjectRow, has_permission},
    cloud_projects::{
        AccessSession, LOOP_ITEMS_COLUMNS, ProjectListRow, WORKSPACE_ID_COLUMN,
        project_access_details, role_for_priority,
    },
    loop_tasks::item_access::require_project_item_access_on,
};

pub(crate) struct Board<'a> {
    pub lookup: ResourceLookup<'a>,
    pub actor: &'a UserRow,
    pub project: i64,
}

impl Board<'_> {
    async fn role(&self, tx: &mut Tx, required: &str) -> Result<&'static str, FastApiError> {
        let access = project_access_details(
            &TransactionView::new(tx, self.lookup.mysql),
            self.project,
            self.actor.id,
            AccessSession::Fresh,
        )
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
        role_for_priority(access.priority)
            .filter(|role| has_permission(role, required))
            .ok_or_else(|| HttpError::insufficient_permission().into_fastapi())
    }

    pub(crate) async fn project(&self, tx: &mut Tx, write: bool) -> Result<(), FastApiError> {
        self.role(tx, "Viewer").await?;
        let sql = format!(
            "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = {} AND loop_items.resource_type IN ('project')",
            self.project
        );
        let row: ProjectListRow = tx
            .fetch_optional(sql, ())
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::cloud_project_not_found)?;
        if write {
            self.role(tx, "Developer").await?;
            if let Some("github" | "gitlab") = row
                .metadata
                .as_ref()
                .and_then(|v| v.0.value.as_ref())
                .and_then(|v| v.task_provider.as_deref())
            {
                return Err(FastApiError::detail(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "This source does not provide atomic batch mutation receipts",
                ));
            }
        }
        Ok(())
    }

    /// Manager workflow admission: Developer role on an existing project,
    /// without the atomic batch receipt provider restriction.
    pub(crate) async fn manager_project(
        &self,
        tx: &mut Tx,
    ) -> Result<(ProjectRow, &'static str), FastApiError> {
        let role = self.role(tx, "Developer").await?;
        let sql = format!(
            "SELECT {WORKSPACE_ID_COLUMN}, {LOOP_ITEMS_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = {} AND loop_items.resource_type IN ('project')",
            self.project
        );
        let project: ProjectRow = tx
            .fetch_optional(sql, ())
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::cloud_project_not_found)?;
        Ok((project, role))
    }

    async fn access(&self, tx: &mut Tx, item: &Item) -> Result<ItemReadAccess, FastApiError> {
        if item.entity.cloud_project_id != self.project.to_string() {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
        let row = project_access_details(
            &TransactionView::new(tx, self.lookup.mysql),
            self.project,
            self.actor.id,
            AccessSession::Fresh,
        )
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
        let role = role_for_priority(row.priority).ok_or_else(HttpError::internal_detail)?;
        let project = row.into_entity();
        Ok(require_project_item_access_on(
            &mut &mut *tx,
            &item.entity.id,
            self.project,
            item.metadata["security_level"].as_str(),
            self.actor.id,
            Some(role),
            Some(&project),
        )
        .await?)
    }

    pub(crate) async fn created_response(
        &self,
        tx: &mut Tx,
        user_reader: &Arc<dyn UserByIdReader>,
        item: &wegent_project_coordination::loop_tasks::loop_repository::TaskItemFullRow,
    ) -> Result<LoopItemResponse, FastApiError> {
        let row = project_access_details(
            &TransactionView::new(tx, self.lookup.mysql),
            self.project,
            self.actor.id,
            AccessSession::Request,
        )
        .await
        .map_err(assignment_write_error)?
        .ok_or_else(HttpError::cloud_project_not_found)?;
        let role = role_for_priority(row.priority).ok_or_else(HttpError::internal_detail)?;
        let project = row.into_entity();
        let security = item
            .metadata()
            .and_then(|m| m.security_level.as_ref())
            .and_then(Value::as_str);
        let access = require_project_item_access_on(
            &mut &mut *tx,
            &item.id,
            self.project,
            security,
            self.actor.id,
            Some(role),
            Some(&project),
        )
        .await?;
        project_response_on(
            user_reader,
            &TransactionView::new(tx, self.lookup.mysql),
            item,
            self.actor,
            &access,
        )
        .await
    }

    pub(crate) async fn read(
        &self,
        tx: &mut Tx,
        user_reader: &Arc<dyn UserByIdReader>,
        id: &str,
    ) -> Result<LoopItemResponse, FastApiError> {
        let item = repository::item_on(&mut &mut *tx, id, false)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::todo_not_found)?;
        let access = self.access(tx, &item).await?;
        project_response_on(
            user_reader,
            &TransactionView::new(tx, self.lookup.mysql),
            &item.entity,
            self.actor,
            &access,
        )
        .await
    }

    pub(crate) async fn update(
        &self,
        tx: &mut Tx,
        user_reader: &Arc<dyn UserByIdReader>,
        id: &str,
        version: i64,
        patch: &Value,
        schema: Option<&LoopNodeSchema>,
    ) -> Result<LoopItemResponse, FastApiError> {
        self.project(tx, true).await?;
        let current = self.read(tx, user_reader, id).await?;
        if !current.permissions.edit_content {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
        if current.version != version {
            return Err(repository::conflict());
        }
        let mut body = patch.clone();
        body["version"] = json!(version);
        let transition_request = Request::parse_patch(&body)?;
        let edit = super::super::patch::schedule_edit(&body)?;
        if transition_request.is_none() && edit.is_none() {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Unsupported board patch",
            ));
        }
        let Some(schema) = schema else {
            return Ok(current);
        };
        let mut item = repository::item_on(&mut &mut *tx, id, true)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::todo_not_found)?;
        let access = self.access(tx, &item).await?;
        if !access.can_assign() || access.provider() != "local" {
            return Err(HttpError::insufficient_permission().into_fastapi());
        }
        if item.entity.version != version {
            return Err(repository::conflict());
        }
        if let Some(edit) = edit {
            super::super::patch::write_locked(
                tx,
                self.actor,
                &edit,
                item,
                access,
                Some(schema),
                None,
            )
            .await?;
            return self.read(tx, user_reader, id).await;
        }
        let request = transition_request.ok_or_else(FastApiError::internal)?;
        let (fields, changed) =
            apply_transition_fields(tx, &mut item, self.actor, &access, &request, Some(schema))
                .await?;
        let staged =
            transition_with_fields(tx, &item, self.actor, &access, &request, fields, changed)
                .await?;
        self.finish_transition(tx, user_reader, &item, staged).await
    }

    /// Stage the local transition after manager admission. The caller must
    /// confirm any provider transition before committing and publishing.
    pub(crate) async fn manager_status(
        &self,
        tx: &mut Tx,
        user_reader: &Arc<dyn UserByIdReader>,
        id: &str,
        version: i64,
        target: &str,
    ) -> Result<LoopItemResponse, FastApiError> {
        let current = self.read(tx, user_reader, id).await?;
        if !current.permissions.edit_content {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
        if current.version != version {
            return Err(repository::conflict());
        }
        let item = repository::item_on(&mut &mut *tx, id, true)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::todo_not_found)?;
        let access = self.access(tx, &item).await?;
        if !access.can_assign() {
            return Err(HttpError::insufficient_permission().into_fastapi());
        }
        if item.entity.version != version {
            return Err(repository::conflict());
        }
        let body = json!({"version": version, "status": target});
        let request = Request::parse_patch(&body)?.ok_or_else(FastApiError::internal)?;
        let staged =
            transition_with_fields(tx, &item, self.actor, &access, &request, vec![], false).await?;
        self.finish_transition(tx, user_reader, &item, staged).await
    }

    async fn finish_transition(
        &self,
        tx: &mut Tx,
        user_reader: &Arc<dyn UserByIdReader>,
        item: &Item,
        staged: Option<(LoopNodeSchema, cleanup::Pending)>,
    ) -> Result<LoopItemResponse, FastApiError> {
        // Use the same post-write snapshot for the receipt and automation filters.
        let updated = self.read(tx, user_reader, &item.entity.id).await?;
        if let Some((schema, pending)) = staged {
            let previous = item.entity.status.as_deref().unwrap_or_default();
            let payload = json!({
                "id": updated.id,
                "title": updated.title,
                "version": updated.version,
                "status": updated.status,
                "previous_status": previous,
                "priority": updated.priority,
                "tags": updated.tags,
                "status_history_length": updated.status_history.len(),
            });
            enqueue(
                tx,
                &schema,
                EditEvent {
                    project: &updated.cloud_project_id,
                    item: &updated.id,
                    version: updated.version,
                    previous_status: Some(previous),
                    actor: self.actor.id,
                    rule: None,
                    payload,
                },
                pending,
            )
            .await
            .map_err(assignment_write_error)?;
        }
        Ok(updated)
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Assignee {
    #[serde(rename = "type")]
    kind: AssigneeType,
    id: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BoardAssignment {
    assignee: Assignee,
    #[serde(default = "notify_by_default")]
    notify_assignee: bool,
}

fn notify_by_default() -> bool {
    true
}

impl BoardAssignment {
    pub(crate) fn valid(&self) -> bool {
        !self.assignee.id.is_empty()
    }

    fn input(&self, version: i64) -> AssignmentInput {
        AssignmentInput {
            resume_dispatch_id: None,
            version,
            assignee_type: self.assignee.kind,
            assignee_id: self.assignee.id.clone(),
            notify_assignee: self.notify_assignee,
            redeliver: false,
            preserve_status: false,
            runner_selection: None,
            position: None,
            workflow_step: None,
            trigger: Default::default(),
        }
    }
}

/// Released to the caller only after the entry and its receipt commit together.
pub(crate) struct Publication {
    effects: Effects,
    agent: Option<(String, String)>,
}

impl Publication {
    pub(crate) async fn publish(self, queue: &QueueContext) {
        if let Some(notice) = self.effects.human_notice {
            crate::issue_notification::deliver(
                &queue.mysql,
                queue.redis.as_ref(),
                queue.socketio_redis.as_ref(),
                vec![notice],
            );
        }
        if let Some(notification) = self.effects.notification {
            notifications::deliver(
                &queue.mysql,
                queue.redis.as_ref(),
                queue.recipient.as_deref(),
                notification,
            )
            .await;
        }
        if let Some((project, id)) = self.agent {
            // The creator can change between assignment and publication.
            match store::get(&queue.mysql, "chat_agent", &id).await {
                Ok(Some(agent)) if agent.created_by_user_id > 0 => {
                    push::robot_creator(
                        queue.redis.as_ref(),
                        queue.socketio_redis.as_ref(),
                        &project,
                        agent.created_by_user_id,
                        &id,
                    )
                    .await;
                }
                Err(error) => tracing::warn!(%error, "failed to reload board assignment robot"),
                _ => {}
            }
        }
    }
}

impl Board<'_> {
    #[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
    pub(crate) async fn assign(
        &self,
        tx: &mut Tx,
        user_reader: &Arc<dyn UserByIdReader>,
        erp: &Arc<dyn ErpProvider + Send + Sync>,
        id: &str,
        version: i64,
        assignment: &BoardAssignment,
        schema: Option<&Arc<LoopNodeSchema>>,
    ) -> Result<(LoopItemResponse, Option<Publication>), FastApiError> {
        self.project(tx, true).await?;
        let current = self.read(tx, user_reader, id).await?;
        if !current.permissions.assign {
            return Err(HttpError::todo_not_found().into_fastapi());
        }
        if current.version != version {
            return Err(repository::conflict());
        }
        let Some(schema) = schema else {
            return Ok((current, None));
        };

        let input = assignment.input(version);
        let item = repository::item_on(&mut &mut *tx, id, true)
            .await
            .map_err(assignment_write_error)?
            .ok_or_else(HttpError::todo_not_found)?;
        let access = self.access(tx, &item).await?;
        if access.provider() != "local"
            || !access.can_assign()
            || (input.assignee_type != AssigneeType::User && !access.can_execute())
        {
            return Err(HttpError::insufficient_permission().into_fastapi());
        }
        if item.entity.version != version {
            return Err(repository::conflict());
        }
        let scope = Scope {
            project: &item.entity.cloud_project_id,
            issue: id,
            actor: self.actor.id,
        };
        let write = AssignmentWrite::Board(Arc::clone(schema));
        let effects = if input.assignee_type == AssigneeType::User {
            assign_human(tx, &scope, &item, self.actor, &access, &input, write, None).await
        } else {
            Box::pin(runner::assign(
                tx,
                self.lookup,
                erp,
                &scope,
                &item,
                &input,
                write,
                false,
                None,
            ))
            .await
        }
        .map_err(assignment_write_error)??;
        repository::refresh_on(&mut &mut *tx, id)
            .await
            .map_err(assignment_write_error)?;
        let agent = (input.assignee_type == AssigneeType::Agent)
            .then(|| (scope.project.to_owned(), input.assignee_id));
        Ok((
            self.read(tx, user_reader, id).await?,
            Some(Publication { effects, agent }),
        ))
    }
}

#[cfg(test)]
mod assignment_tests {
    use super::*;

    #[test]
    fn assignment_defaults_notify_and_preserves_explicit_opt_out() {
        let mut raw = json!({"assignee":{"type":"user","id":"123"}});
        let assignment: BoardAssignment = serde_json::from_value(raw.clone()).unwrap();
        let input = assignment.input(8);
        assert!(input.notify_assignee);
        assert_eq!(input.version, 8);
        assert_eq!(input.assignee_type, AssigneeType::User);
        assert_eq!(input.assignee_id, "123");
        raw["notify_assignee"] = json!(false);
        let assignment: BoardAssignment = serde_json::from_value(raw).unwrap();
        assert!(!assignment.input(8).notify_assignee);
    }
}
