// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Gateway workers for reconnect and heartbeat execution reconciliation.

use std::sync::{Arc, Weak};
use std::time::Duration;
use wegent_project_notifications::IssueImRecipientResolver;

use tokio::sync::mpsc;
use wegent_runtime_execution::device_reconcile::{ReconcileServices, reconcile_after_register};

use super::{
    runtime::SocketRuntime,
    runtime_projection::{self, ProjectActivities},
};
use wegent_devices::DevicesState;

pub use wegent_runtime_execution::device_reconcile::ReconcileJob;
pub(super) use wegent_runtime_execution::device_reconcile::apply_snapshot;

/// Startup-owned reconcile workers; several jobs run independently, like the
/// source's per-registration `asyncio` tasks.
pub(crate) const RECONCILE_WORKER_COUNT: usize = 4;

/// Takes the next job, holding the receiver lock only for the receive.
///
/// The caller processes the job after this returns, so another worker can take
/// the next one while a slow `runtime.tasks.list` RPC is in flight.
pub(super) async fn next_job(
    jobs: &Arc<tokio::sync::Mutex<mpsc::Receiver<ReconcileJob>>>,
) -> Option<ReconcileJob> {
    let mut jobs = jobs.lock().await;
    jobs.recv().await
}

/// The reconcile worker. Runs until the queue closes or the service stops.
pub(crate) async fn run_worker(
    jobs: Arc<tokio::sync::Mutex<mpsc::Receiver<ReconcileJob>>>,
    state: Arc<DevicesState>,
    shutdown: Arc<crate::shutdown_state::ShutdownState>,
    recipient: Option<Arc<dyn IssueImRecipientResolver>>,
    runtime: Weak<SocketRuntime>,
) {
    loop {
        let job = tokio::select! {
            job = next_job(&jobs) => job,
            () = tokio::time::sleep(Duration::from_secs(1)) => {
                if shutdown.is_terminating() {
                    return;
                }
                continue;
            }
        };
        let Some(job) = job else {
            return;
        };
        if shutdown.is_terminating() {
            return;
        }
        let Some(runtime) = runtime.upgrade() else {
            return;
        };
        reconcile_after_register(
            &ReconcileServices {
                cursors: &runtime.reconcile_cursors,
                mysql: &state.mysql,
                transport: crate::runtime_work::transport(
                    state.redis.as_ref(),
                    &state.socketio_rpc,
                    state.socketio_redis.as_ref(),
                ),
            },
            &ProjectActivities,
            job.user_id,
            &job.device_id,
            job.needs_confirmation_only,
            |mut effects| {
                super::runtime_projection_metrics::record_row(
                    effects.matched.as_ref(),
                    Some(effects.detail.as_str()),
                );
                // Snapshot diagnostics belong to metrics, not the notification.
                // A server-requested stop retains its reason on the execution.
                if effects
                    .matched
                    .as_ref()
                    .is_some_and(|row| matches!(row.status_or_empty(), "failed" | "cancelled"))
                {
                    effects.detail.clear();
                }
                runtime_projection::deliver(
                    effects,
                    &state.mysql,
                    state.redis.as_ref(),
                    recipient.as_deref(),
                    &runtime,
                )
            },
        )
        .await;
    }
}

#[cfg(test)]
pub(crate) async fn verify_reconnect_projection(
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    super::project_chat_snapshot::verify_revoked_snapshot(mysql).await?;
    wegent_runtime_execution::device_reconcile::verify_reconnect_projection(
        mysql,
        &ProjectActivities,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::Mutex;
    #[tokio::test]
    async fn a_slow_first_job_does_not_block_the_second_worker() {
        let (sender, receiver) = mpsc::channel(4);
        let receiver = Arc::new(Mutex::new(receiver));
        sender
            .send(ReconcileJob {
                user_id: 1,
                device_id: "device-a".into(),
                needs_confirmation_only: false,
            })
            .await
            .expect("queue the first job");
        sender
            .send(ReconcileJob {
                user_id: 2,
                device_id: "device-b".into(),
                needs_confirmation_only: true,
            })
            .await
            .expect("queue the second job");
        // The first worker takes its job and parks on a slow RPC; the receive
        // lock is released before processing, so the second worker still
        // reads its own job immediately.
        let first = next_job(&receiver).await.expect("the first job");
        let second = tokio::time::timeout(Duration::from_millis(200), next_job(&receiver))
            .await
            .expect("the second job is not queued behind the first")
            .expect("the second job");
        assert_eq!(first.device_id, "device-a");
        assert!(!first.needs_confirmation_only);
        assert_eq!(second.device_id, "device-b");
        assert!(second.needs_confirmation_only);
    }
}
