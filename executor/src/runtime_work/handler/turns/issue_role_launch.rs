//! A specialist may start only with a current Issue grant and an owned reservation.
use super::super::collection::TaskSendGuard;
use super::super::stand_in_role_delegation::VerifiedIssueRoleLaunch;
use super::*;

pub(in crate::runtime_work::handler) struct IssueRoleLaunch {
    pub(super) proof: VerifiedIssueRoleLaunch,
    pub(super) processing: TaskSendGuard,
    pub(super) send: TaskSendGuard,
    pub(super) handing_off: bool,
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn wait_for_saved_issue_role_launch(
        &self,
        turn: &SpawnTurnRequest,
        restore_permit: &mut Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> Option<Result<IssueRoleLaunch, AppIpcError>> {
        let restoring = restore_permit.take().is_some();
        tokio::select! {
            biased;
            _ = self.wait_for_issue_grant_cancellation(turn) => None,
            result = tokio::time::timeout(
                ISSUE_ACCOUNT_GRANT_TIMEOUT,
                super::super::dispatch::boxed_rpc(|| {
                    self.verify_issue_role_handoff(turn, restoring, restore_permit)
                }),
            ) => Some(result.unwrap_or_else(|_| Err(AppIpcError::new(
                "cloud_unavailable", "Timed out verifying the original Issue",
            )))),
        }
    }

    pub(in crate::runtime_work::handler) async fn verify_issue_role_handoff(
        &self,
        turn: &SpawnTurnRequest,
        restoring: bool,
        restore_permit: &mut Option<tokio::sync::OwnedSemaphorePermit>,
    ) -> Result<IssueRoleLaunch, AppIpcError> {
        let task = &turn.local_task_id;
        loop {
            // The source Executor owns the Issue. Never wait on local gates with
            // an old proof or hold those gates during the source round trip.
            let proof = {
                let _permit = self
                    .restore_issue_materialization_semaphore
                    .acquire()
                    .await
                    .map_err(|_| {
                        AppIpcError::new("runtime_unavailable", "Issue verification is unavailable")
                    })?;
                self.verify_saved_issue_role_launch(turn).await?
            };
            let account = self.task_send_gate(&format!("stand-in-processing:{}", proof.user));
            let Ok(processing) = Arc::clone(&account).try_lock_owned() else {
                drop(account.lock_owned().await);
                continue;
            };
            let gate = self.task_send_gate(task);
            let Ok(send) = Arc::clone(&gate).try_lock_owned() else {
                drop(processing);
                drop(gate.lock_owned().await);
                continue;
            };
            let Ok(_queue) = self.turn_queue_operation.try_lock() else {
                drop(send);
                drop(processing);
                drop(self.turn_queue_operation.lock().await);
                continue;
            };
            // Do not occupy a startup slot while waiting for a lock or the network.
            if restoring {
                let startup = &self.restore_startup_semaphore;
                let Ok(permit) = Arc::clone(startup).try_acquire_owned() else {
                    drop(_queue);
                    drop(send);
                    drop(processing);
                    drop(Arc::clone(startup).acquire_owned().await.map_err(|_| {
                        AppIpcError::new(
                            "runtime_unavailable",
                            "Unable to acquire an Issue restore permit",
                        )
                    })?);
                    continue;
                };
                *restore_permit = Some(permit);
            }
            let handing_off = self
                .turn_scheduler
                .lock()
                .expect("turn scheduler poisoned")
                .set_reservation_handoff(task, turn.reservation_owner(), true);
            return Ok(IssueRoleLaunch {
                proof,
                processing,
                send,
                handing_off,
            });
        }
    }
}
