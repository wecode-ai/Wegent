// SPDX-License-Identifier: Apache-2.0

//! Delegated deliveries keep the author and the owner of the source conversation separate.
use super::*;
use crate::background_jobs::{
    project::runtime_rpc::SharedTask,
    robot::{QueueContext, authority},
};
use crate::mcp::wework_space::authorization;
use brz_mysql::MysqlTransactionService as Tx;
use wegent_project_coordination::{
    project_execution::{COLUMNS, Execution},
    project_store,
};

pub(super) struct Writer<'a> {
    queue: &'a QueueContext,
    task: SharedTask,
}

impl<'a> Writer<'a> {
    pub fn from_header(
        queue: &'a QueueContext,
        header: Option<&str>,
        actor: i32,
    ) -> Result<Option<Self>, HttpError> {
        let Some(identity) = authorization::identity(&queue.auth, header) else {
            return Ok(None);
        };
        let Some(task) = identity.shared_task else {
            return Ok(None);
        };
        if identity.user_id != actor
            || identity.task_id != 0
            || identity.subtask_id != 0
            || !identity.project_group_execution
        {
            return Err(unlinked());
        }
        Ok(Some(Self { queue, task }))
    }

    /// Lock in the same order as reservation. The task token alone does not authorize publishing.
    pub async fn lock(&self, tx: &mut Tx, board: &Board<'_>) -> Result<Issue, HttpError> {
        let issue = project_store::locked(tx, "task", board.item)
            .await
            .map_err(failure)?
            .filter(|item| item.cloud_project_id == board.project)
            .ok_or_else(unlinked)?;
        let run: Execution = tx.fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_item_executions WHERE id=? AND cloud_project_id=? AND loop_item_id=? AND lease_expires_at>UTC_TIMESTAMP(6) FOR UPDATE"),
            (self.task.id, board.project, board.item),
        ).await.map_err(failure)?.ok_or_else(unlinked)?;
        let intent = run.intent();
        let origin = &intent["origin_context"];
        let assigned = match origin["dispatch_role"].as_str() {
            Some("executor") => !run.agent_id.is_empty() && run.agent_id == issue.assignee_agent_id,
            Some("member") => {
                origin["dispatch_protocol_version"] == 2
                    && origin["assignment_id"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                    && origin["coordination_round_id"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                    && wegent_project_coordination::project_group_access::current_dispatch(
                        &issue.metadata.0,
                        origin,
                    )
            }
            Some("manager") => {
                origin["manager_agent_id"] == run.agent_id
                    && wegent_project_coordination::project_group_access::current_dispatch(
                        &issue.metadata.0,
                        origin,
                    )
            }
            _ => false,
        };
        if !assigned
            || !self.task.current(&run, &intent, board.user)
            || !authority::authorized_on(self.queue.resource_lookup(), tx, &run, &issue)
                .await
                .map_err(|_| HttpError::internal_detail())?
        {
            return Err(unlinked());
        }
        Ok(Issue {
            status: issue.status,
            version: issue.version,
            created_by_user_id: i32::try_from(issue.created_by_user_id).ok(),
            metadata: Some(issue.metadata),
        })
    }

    pub async fn source(
        &self,
        tx: &mut impl MysqlTransaction,
        board: &Board<'_>,
        device: &str,
        task: &str,
    ) -> Result<Option<Source>, HttpError> {
        if device != self.task.device || task != self.task.task {
            return Err(unlinked());
        }
        let source = tx.fetch_optional(
            format!("SELECT id,device_id,task_id,metadata,backend_task_id FROM loop_items WHERE {LIVE} AND cloud_project_id=? AND task_user_id=? AND task_id=? AND device_id=? LIMIT 1 FOR UPDATE"),
            (board.item, board.project, self.task.owner, task, device),
        ).await.map_err(failure)?.ok_or_else(unlinked)?;
        Ok(Some(source))
    }

    pub fn task(&self) -> &SharedTask {
        &self.task
    }
}

pub(super) fn verify_draft(
    row: &Delivery,
    actor: i32,
    shared: Option<&Writer<'_>>,
) -> Result<(), HttpError> {
    let stamp = row
        .metadata
        .as_ref()
        .and_then(|meta| meta.0.get("shared_task"));
    match (stamp, shared) {
        (None, None) => Ok(()),
        (Some(stamp), Some(writer))
            if row.created_by_user_id == actor
                && stamp["id"] == writer.task.id
                && stamp["claim"] == writer.task.claim
                && row.source_task_snapshot.as_ref().is_some_and(|snapshot| {
                    snapshot.0["userId"] == writer.task.owner
                        && snapshot.0["taskId"] == writer.task.task
                        && snapshot.0["deviceId"] == writer.task.device
                }) =>
        {
            Ok(())
        }
        _ => Err(unlinked()),
    }
}
