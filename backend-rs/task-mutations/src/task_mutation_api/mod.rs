// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Task mutation routes: `DELETE /api/tasks/{task_id}`,
//! `DELETE /api/tasks/bulk`, `PUT /api/tasks/{task_id}`, and
//! `POST /api/tasks/{task_id}/cancel`
//! (`app.api.endpoints.adapter.tasks`).

mod cancel_after_commit;
pub use cancel_after_commit::CancelledTaskPublisher;
mod cancel_task;
pub use cancel_task::cancel_task;
pub(crate) mod delete_task;
mod models;
pub(crate) mod placeholder;
mod project_delete;
pub use models::TaskUpdateBody;
mod router;
mod socketio;
pub(crate) mod task_crd;
mod update_task;
pub use update_task::update_task;

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
