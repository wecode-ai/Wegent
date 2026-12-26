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

    pub(in crate::runtime_work::handler) fn reconcile_stale_handoff_segments_once(&self) {
        let Ok(mut state) = self.handoff_recovery.lock() else {
            return;
        };
        // A live peer can remain busy across many incoming RPCs.
        if state.due() {
            state.completed = self.reconcile_stale_handoff_segments();
            state.last_attempt = Some(Instant::now());
        }
    }

    pub(in crate::runtime_work::handler) fn reconcile_stale_handoff_segments(&self) -> bool {
        let Ok(active) = self.active_local_executions.lock() else {
            return false;
        };
        let active_ids: HashSet<_> = active.keys().cloned().collect();
        drop(active);
        let mut cursor = None;
        let mut owners = std::collections::HashMap::new();
        let mut all_succeeded = true;
        loop {
            let stale = match self.store.stale_unfinished_handoff_segments(
                &self.boot_id,
                &active_ids,
                256,
                cursor.take(),
            ) {
                Ok(rows) => rows,
                Err(error) => {
                    log_executor_event(
                        "handoff stale segment reconciliation failed",
                        &[("error", error.to_string())],
                    );
                    return false;
                }
            };
            let count = stale.len();
            for segment in stale {
                cursor = Some((
                    segment.execution_state.as_str().to_owned(),
                    segment.task_id.clone(),
                    segment.segment_seq,
                ));
                let Some((owner, _)) = segment
                    .launch_token
                    .as_deref()
                    .and_then(|token| token.split_once(':'))
                else {
                    all_succeeded = false;
                    continue;
                };
                let alive = owners
                    .entry(owner.to_owned())
                    .or_insert_with(|| self.handoff_owner_alive(owner));
                match alive {
                    Ok(true) => {
                        all_succeeded = false;
                        continue;
                    }
                    Err(error) => {
                        log_executor_event(
                            "handoff owner unavailable",
                            &[("error", error.to_string())],
                        );
                        all_succeeded = false;
                        continue;
                    }
                    Ok(false) => (),
                }
                if let Err(error) = self.store.recover_handoff_attempt(&segment) {
                    all_succeeded = false;
                    log_executor_event(
                        "handoff recovery failed",
                        &[("task_id", segment.task_id), ("error", error.to_string())],
                    );
                }
            }
            if count < 256 {
                break;
            }
        }
        all_succeeded
    }
}
