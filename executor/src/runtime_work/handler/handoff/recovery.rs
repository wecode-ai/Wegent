// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

use std::io;

fn lease_name(owner: &str) -> String {
    format!(".handoff-{owner}.lock")
}

impl RuntimeWorkRpcHandler {
    // Acquire before publishing any token. The OS releases this lease even if
    // the owner crashes. Clones of one handler share it for their full lifetime.
    pub(super) fn new_handoff_launch_token(&self) -> Result<String, AppIpcError> {
        let storage = |e: io::Error| AppIpcError::new("storage_error", e.to_string());
        let mut owner = self
            .handoff_owner
            .lock()
            .map_err(|_| storage(io::Error::other("Handoff lease unavailable")))?;
        if owner.is_none() {
            let directory = self.store.handoff_directory().map_err(storage)?;
            let lease = tempfile::Builder::new()
                .prefix(&lease_name(&self.boot_id))
                .rand_bytes(0)
                .tempfile_in(directory)
                .map_err(storage)?;
            fs2::FileExt::try_lock_exclusive(lease.as_file()).map_err(storage)?;
            *owner = Some(lease);
        }
        Ok(format!("{}:{}", self.boot_id, uuid::Uuid::new_v4()))
    }

    fn handoff_owner_alive(&self, owner: &str) -> io::Result<bool> {
        let id = uuid::Uuid::parse_str(owner).map_err(io::Error::other)?;
        if id.to_string() != owner {
            return Err(io::Error::other("Invalid handoff owner"));
        }
        let path = self.store.handoff_directory()?.join(lease_name(owner));
        let file = match std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
        {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e),
        };
        match fs2::FileExt::try_lock_exclusive(&file) {
            Ok(()) => {
                drop(file);
                match std::fs::remove_file(path) {
                    Ok(()) => Ok(false),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
                    Err(e) => Err(e),
                }
            }
            Err(e) if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(true),
            Err(e) => Err(e),
        }
    }

    pub(in crate::runtime_work::handler) fn spawn_handoff_recovery_once(&self) {
        if self.handoff_recovery_started.load(Ordering::Acquire) {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        if self.handoff_recovery_started.swap(true, Ordering::AcqRel) {
            return;
        }
        let handler = self.clone();
        runtime.spawn_blocking(move || handler.reconcile_stale_handoff_segments());
    }

    // A peer may exit after the startup pass. Check only the requested task,
    // and let the launch-token CAS discard stale observations on a racing retry.
    pub(in crate::runtime_work::handler) fn reconcile_task_handoff(
        &self,
        task: &str,
    ) -> Result<bool, AppIpcError> {
        let storage = |error: io::Error| AppIpcError::new("storage_error", error.to_string());
        let Some(attempt) = self
            .store
            .unfinished_handoff_for_task(task)
            .map_err(storage)?
        else {
            return Ok(false);
        };
        if self
            .handoff_needs_recovery(&attempt, &mut HashMap::new())
            .map_err(storage)?
        {
            let token = attempt
                .launch_token
                .as_deref()
                .ok_or_else(|| storage(io::Error::other("Missing handoff token")))?;
            let settled = self
                .store
                .settle_unfinished_handoff(
                    task,
                    &attempt.segment_id,
                    token,
                    HandoffExecutionState::RecoveryRequired,
                )
                .map_err(storage)?;
            if settled.changed {
                if let Some(cleared_thread) = settled.cleared_thread_id.as_deref() {
                    let handler = self.clone();
                    let task_id = task.to_owned();
                    let segment_id = attempt.segment_id.clone();
                    self.schedule_sidebar_task_key_reconcile_then(
                        task,
                        &[Some(cleared_thread)],
                        move || handler.emit_handoff_segment_updated(&task_id, &segment_id),
                    );
                } else {
                    self.emit_handoff_segment_updated(task, &attempt.segment_id);
                }
            }
            // The winning recovery or a racing retry may have changed the session.
            return Ok(true);
        }
        Ok(false)
    }

    pub(in crate::runtime_work::handler) fn reconcile_handoff_before_read(&self, task: &str) {
        // An unreadable lease must not grant launch rights or hide saved history.
        if let Err(error) = self.reconcile_task_handoff(task) {
            log_executor_event(
                "handoff unavailable during history read",
                &[("task_id", task.to_owned()), ("error", error.message)],
            );
        }
    }

    fn handoff_needs_recovery(
        &self,
        attempt: &crate::runtime_work::store::UnfinishedHandoff,
        owners: &mut HashMap<String, bool>,
    ) -> io::Result<bool> {
        let Some(owner) = attempt.foreign_owner(&self.boot_id)? else {
            return Ok(false);
        };
        if self
            .active_local_executions
            .lock()
            .map_err(|_| io::Error::other("Execution state unavailable"))?
            .contains_key(&attempt.task_id)
        {
            return Ok(false);
        }
        if let Some(live) = owners.get(owner) {
            return Ok(!*live);
        }
        let live = self.handoff_owner_alive(owner)?;
        owners.insert(owner.to_owned(), live);
        Ok(!live)
    }

    pub(in crate::runtime_work::handler) fn reconcile_stale_handoff_segments(&self) -> bool {
        const PAGE: usize = 32;
        let mut cursor = None;
        let mut succeeded = true;
        loop {
            let mut page = match self.store.unfinished_handoff_page(PAGE, cursor.take()) {
                Ok(page) => page,
                Err(error) => {
                    log_executor_event(
                        "handoff stale segment reconciliation failed",
                        &[("error", error.to_string())],
                    );
                    return false;
                }
            };
            let more = page.len() == PAGE;
            cursor = page.last().map(|row| {
                (
                    row.execution_state.clone(),
                    row.task_id.clone(),
                    row.segment_seq,
                )
            });
            let mut owners = HashMap::new();
            page.retain(
                |attempt| match self.handoff_needs_recovery(attempt, &mut owners) {
                    Ok(recover) => recover,
                    Err(error) => {
                        succeeded = false;
                        log_executor_event(
                            "handoff owner unavailable",
                            &[
                                ("task_id", attempt.task_id.clone()),
                                ("error", error.to_string()),
                            ],
                        );
                        false
                    }
                },
            );
            if !page.is_empty() {
                match self.store.recover_handoff_batch(&page) {
                    Ok(outcome) => {
                        if !outcome.cleared_threads.is_empty() {
                            self.reconcile_sidebar_task_keys_batch(&outcome.cleared_threads);
                        }
                        for (task, error) in outcome.errors {
                            succeeded = false;
                            log_executor_event(
                                "handoff recovery failed",
                                &[("task_id", task), ("error", error.to_string())],
                            );
                        }
                    }
                    Err(error) => {
                        log_executor_event(
                            "handoff recovery transaction failed",
                            &[("error", error.to_string())],
                        );
                        return false;
                    }
                }
            }
            if !more {
                return succeeded;
            }
        }
    }
}
