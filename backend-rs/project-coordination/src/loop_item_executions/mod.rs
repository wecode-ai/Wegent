// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Execution endpoints: the retired claim compatibility route, the
//! Executor round-barrier human status read, and the project execution queue.

pub mod agent_offer;
mod comment_authority;
pub use comment_authority::CommentExecution;
mod executions;
pub use executions::{ACTIVE_STATUSES, ExecutionRow, execution_response};
mod handler;
pub mod queue_targets;
pub(crate) mod runner_annotation;
pub(crate) mod runner_eligibility;
mod runner_group_authority;
mod statuses;
pub(crate) use statuses::assignment_progress;
pub(crate) use statuses::list_questions_sql;
pub use statuses::{manager_round_finished, manager_round_outcomes, manager_round_waiting};
pub use wegent_backend_persistence::transaction_view::TransactionView;
pub(crate) mod revocation;
pub use revocation::{
    CancellationPublication, ExecutionCancellations, PendingCancellations, REVOCATION_NOTE_PREFIX,
    SweepAuthority, cancel_archived, recheck_removed_member, recheck_workspace_device,
    recheck_workspace_scope, refresh_cancellations, revoke_workspace_work, sweep_revoked_work,
    workspace_project_ids,
};
pub(crate) use revocation::{recheck_updated_project, revoke_unauthorized_project_work};
#[cfg(feature = "test-support")]
pub use revocation::{verify_revocation_request, verify_revocation_scope};
