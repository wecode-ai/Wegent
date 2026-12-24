// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn reconcile_stale_handoff_segments_once(&self) {
        let Ok(mut reconciled) = self.handoff_recovery_reconciled.lock() else {
            return;
        };
        if *reconciled {
            return;
        }
        if self.reconcile_stale_handoff_segments() {
            *reconciled = true;
        }
    }

    pub(in crate::runtime_work::handler) fn reconcile_stale_handoff_segments(&self) -> bool {
        let active_ids = self.active_local_task_ids();
        let mut all_succeeded = true;
        loop {
            let stale =
                match self
                    .store
                    .stale_unfinished_handoff_segments(&self.boot_id, &active_ids, 256)
                {
                    Ok(rows) => rows,
                    Err(error) => {
                        log_executor_event(
                            "handoff stale segment reconciliation failed",
                            &[("error", error.to_string())],
                        );
                        return false;
                    }
                };
            let batch_len = stale.len();
            let mut progressed = 0usize;
            for segment in stale {
                let seg_id = segment.segment_id.clone();
                let seg_seq = segment.segment_seq;
                let seg_runtime = segment.runtime.clone();
                let seg_instance = segment.provider_instance_id.clone();
                let seg_rev = segment.provider_revision.clone();
                let seg_native_session = segment.native_session_id.clone();
                let seg_perm = segment
                    .handoff_meta
                    .as_ref()
                    .and_then(|meta| meta.get("permissionProfile"))
                    .filter(|v| !v.is_null())
                    .cloned();
                let seg_model_sel = segment
                    .handoff_meta
                    .as_ref()
                    .and_then(|meta| meta.get("modelSelection"))
                    .filter(|v| v.is_object())
                    .cloned();
                // Reconcile `runtime_work_tasks` metadata BEFORE transitioning the segment
                // out of the unfinished partial index (`pending_launch`/`running`). If
                // metadata repair fails or crashes, keep the segment discoverable on the
                // next boot instead of leaving `runtime_work_tasks` permanently desynced.
                let (needs_reconcile, needs_stale_session_clear) = self
                    .store
                    .read_task(&segment.task_id, |task| {
                        let meta_mismatch =
                            task.active_segment_id.as_deref() != Some(seg_id.as_str());
                        let stale_unbound_session = segment.native_session_id.is_none()
                            && (task.thread_id.is_some()
                                || task.runtime_handle.get("executorSession").is_some());
                        (meta_mismatch, stale_unbound_session)
                    })
                    .unwrap_or((false, false));
                if needs_reconcile {
                    // `segment_seq` is 0-based (initial segment is 0, k-th handoff is k),
                    // so `handoff_count` equals `seg_seq` without an extra SQLite read.
                    let seg_count = u64::try_from(seg_seq).unwrap_or(0);
                    let updated = self.store.update_task_metadata(&segment.task_id, |task| {
                        task.runtime = seg_runtime.clone();
                        task.active_segment_id = Some(seg_id.clone());
                        task.active_segment_seq = Some(seg_seq);
                        task.handoff_count = seg_count;
                        // Preserve bound Codex `thread_id` if the segment already bound one
                        // before crash (since recovery marks bound segments `completed`).
                        task.thread_id = (seg_runtime == "codex")
                            .then(|| seg_native_session.clone())
                            .flatten();
                        if let Some(handle) = task.runtime_handle.as_object_mut() {
                            handle.insert("runtime".to_owned(), json!(seg_runtime));
                            if seg_runtime == "codex" {
                                handle.remove("messages");
                            }
                            handle.remove("executorSession");
                            crate::runtime_work::store::clear_session_scoped_handle_keys(handle);
                            if seg_runtime != "codex" {
                                if let Some(ref sid) = seg_native_session {
                                    handle.insert(
                                        "executorSession".to_owned(),
                                        json!({ "sessionId": sid }),
                                    );
                                }
                            }
                            handle.remove("providerInstanceId");
                            handle.remove("providerRevision");
                            handle.remove("modelSelection");
                            handle.remove("model_selection");
                            handle.remove("runtimePermissionProfile");
                            handle.remove("claudePermissionMode");
                            handle.remove("runtimeExecutablePath");
                            handle.remove("executionRequest");
                            if let Some(ref inst) = seg_instance {
                                handle.insert("providerInstanceId".to_owned(), json!(inst));
                            }
                            if let Some(ref rev) = seg_rev {
                                handle.insert("providerRevision".to_owned(), json!(rev));
                            }
                            if let Some(ref perm) = seg_perm {
                                handle.insert("runtimePermissionProfile".to_owned(), perm.clone());
                            }
                            if let Some(ref sel) = seg_model_sel {
                                handle.insert("modelSelection".to_owned(), sel.clone());
                            }
                        }
                        task.updated_at = now_ms();
                    });
                    if updated.is_none() {
                        all_succeeded = false;
                        continue;
                    }
                } else if needs_stale_session_clear {
                    // Clear any pre-bound aborted `thread_id` / `executorSession` on an
                    // unbound crashed Turn 1 without disturbing persisted segment metadata.
                    let updated = self.store.update_task_metadata(&segment.task_id, |task| {
                        task.thread_id = None;
                        if let Some(handle) = task.runtime_handle.as_object_mut() {
                            handle.remove("executorSession");
                        }
                        task.updated_at = now_ms();
                    });
                    if updated.is_none() {
                        all_succeeded = false;
                        continue;
                    }
                }
                match self
                    .store
                    .mark_single_handoff_segment_recovery_required(&segment.task_id, &seg_id)
                {
                    Ok(true) => {
                        progressed += 1;
                        log_executor_event(
                            "handoff segment marked recovery_required",
                            &[
                                ("task_id", segment.task_id.clone()),
                                ("segment_id", segment.segment_id.clone()),
                                ("runtime", segment.runtime.clone()),
                            ],
                        );
                    }
                    Ok(false) => {}
                    Err(error) => {
                        all_succeeded = false;
                        log_executor_event(
                            "handoff segment mark recovery_required failed",
                            &[
                                ("task_id", segment.task_id.clone()),
                                ("segment_id", segment.segment_id.clone()),
                                ("error", error.to_string()),
                            ],
                        );
                    }
                }
            }
            if batch_len < 256 || progressed == 0 {
                break;
            }
        }
        all_succeeded
    }

    pub(in crate::runtime_work::handler) fn active_local_task_ids(&self) -> HashSet<String> {
        self.active_local_executions
            .lock()
            .map(|guard| guard.keys().cloned().collect())
            .unwrap_or_default()
    }
}
