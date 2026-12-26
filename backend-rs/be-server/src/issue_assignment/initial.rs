// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    Effects, Scope, repository,
    request::{AssigneeType, AssignmentInput, Trigger},
    runner,
};
use crate::{
    background_jobs::{project::notifications, robot},
    http_compat::FastApiError,
    state::AppState,
};
use brz_mysql::{MysqlError, MysqlResult, MysqlTransactionService};
use std::sync::Arc;
pub(crate) struct InitialAssignment {
    pub(crate) implicit_robot: bool,
    pub(crate) assignee_agent_id: Option<String>,
    pub(crate) assignee_team_id: Option<i64>,
    pub(crate) assignee_group_id: Option<String>,
    pub(crate) runner_selection: Option<serde_json::Value>,
    pub(crate) notify_assignee: bool,
}

/// Only publish effects from a committed creation transaction.
pub(crate) struct InitialEffects(Effects);

impl InitialEffects {
    pub(crate) async fn deliver(self, state: &Arc<AppState>, project: &str) {
        if let Some(notification) = self.0.notification {
            let app = Arc::clone(state);
            tokio::spawn(async move {
                notifications::deliver(&app, notification).await;
            });
        }
        if let Some(execution) = self.0.queued {
            // Only queued assignments need to allocate the execution admission future.
            Box::pin(robot::wake_after_enqueue(state, execution)).await;
        }
        if let Some((user, agent)) = self.0.robot_creator {
            super::push::robot_creator(state, project, user, &agent).await;
        }
    }
}

pub(crate) async fn initial_assignment(
    tx: &mut MysqlTransactionService,
    state: &AppState,
    project: &str,
    issue: &str,
    actor: i32,
    input: InitialAssignment,
) -> MysqlResult<Result<InitialEffects, FastApiError>> {
    let (assignee_type, assignee_id) = if let Some(id) = &input.assignee_agent_id {
        (AssigneeType::Agent, id.clone())
    } else if let Some(id) = input.assignee_team_id {
        (AssigneeType::Team, id.to_string())
    } else if let Some(id) = &input.assignee_group_id {
        (AssigneeType::Group, id.clone())
    } else {
        return Err(MysqlError::RowNotFound);
    };
    let item = repository::item_on(&mut &mut *tx, issue, false)
        .await?
        .ok_or(MysqlError::RowNotFound)?;
    let assignment = AssignmentInput {
        preserve_status: false,
        runner_selection: input.runner_selection.clone(),
        notify_assignee: input.notify_assignee,
        redeliver: false,
        position: None,
        version: item.entity.version,
        assignee_type,
        assignee_id,
        workflow_step: None,
        trigger: if input.implicit_robot {
            Trigger::Automation
        } else {
            Trigger::Manual
        },
    };
    let scope = Scope {
        project,
        issue,
        actor,
    };
    Ok(runner::assign(
        tx,
        state,
        &scope,
        &item,
        &assignment,
        super::AssignmentWrite::Direct(None),
        true,
        None,
    )
    .await?
    .map(InitialEffects))
}
