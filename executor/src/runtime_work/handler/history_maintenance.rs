// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;

impl RuntimeWorkRpcHandler {
    pub(super) fn start_history_maintenance(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let Some(index_root) = self.store.index_path().parent().map(Path::to_owned) else {
            return;
        };
        let roots = [index_root, crate::agents::executor_home().join("data")];
        let handler = self.clone();
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(super::stand_in::scheduler_interval(
                "WEWORK_E2E_HISTORY_MAINTENANCE_INTERVAL_MS",
                Duration::from_secs(60 * 60),
            ));
            let mut segment_cursor = None;
            let mut measurement_cursor = None;
            let mut closed_measurement_cursor = None;
            let mut segments = tokio::time::interval(super::stand_in::scheduler_interval(
                "WEWORK_E2E_ASSISTANT_HISTORY_MAINTENANCE_INTERVAL_MS",
                Duration::from_secs(60),
            ));
            segments.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = segments.tick() => {
                        handler.recover_segment_measurements(&mut measurement_cursor, &mut closed_measurement_cursor);
                        handler.maintain_conversation_segments(&mut segment_cursor).await;
                        continue;
                    }
                    _ = interval.tick() => {}
                    _ = handler.history_maintenance_wakeup.notified() => {}
                }
                handler
                    .maintain_conversation_segments(&mut segment_cursor)
                    .await;
                let roots = roots.clone();
                let sweep = tokio::task::spawn_blocking(move || {
                    for root in roots {
                        if let Err(error) =
                            super::super::transcript_transport::remove_expired_transfers(&root)
                        {
                            log_executor_event(
                                "transcript snapshot maintenance failed",
                                &[("error", error.message)],
                            );
                        }
                    }
                })
                .await;
                if let Err(error) = sweep {
                    log_executor_event(
                        "snapshot sweep interrupted",
                        &[("error", error.to_string())],
                    );
                }
                for (home, client) in handler.codex_app_server.history_clients() {
                    if let Err(error) = handler.maintain_native_home(&home, &client).await {
                        log_executor_event("history inventory unavailable", &[("error", error)]);
                    }
                }
            }
        });
    }

    async fn maintain_native_home(
        &self,
        home: &Path,
        client: &CodexAppServerClient,
    ) -> Result<(), String> {
        let legacy = (!client.has_dedicated_home())
            .then(crate::local::command::configured_home_dir)
            .flatten()
            .map(|path| path.join(".wecode/wegent-executor/codex"));
        let state = if client.has_dedicated_home() {
            home.to_owned()
        } else {
            super::super::native_transcript::codex_state_home(home)
        };
        let mut cursor = String::new();
        loop {
            let batch_home = home.to_owned();
            let db = state.join("state_5.sqlite");
            let legacy = legacy.clone();
            let batch = tokio::task::spawn_blocking(move || {
                super::history_inventory::history_batch(
                    &batch_home,
                    &db,
                    legacy.as_deref(),
                    &cursor,
                )
            })
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())?;
            if batch.cursor.is_empty() {
                let home = home.to_owned();
                let store = self.store.clone();
                let tasks = self.task_store_path.clone();
                return tokio::task::spawn_blocking(move || {
                    super::orphan_archives::collect(&home, &state, &store, &tasks)
                })
                .await
                .map_err(|err| err.to_string())?
                .map_err(|err| err.to_string());
            }
            cursor = batch.cursor;
            for guardian in batch.independent {
                if let Err(error) = self.collect_independent_guardian(client, &guardian).await {
                    log_executor_event(
                        "guardian history maintenance deferred",
                        &[("thread_id", guardian.id), ("error", error)],
                    );
                }
            }
        }
    }

    async fn collect_independent_guardian(
        &self,
        client: &CodexAppServerClient,
        guardian: &super::history_inventory::Guardian,
    ) -> Result<(), String> {
        let cutoff = chrono::Utc::now().timestamp() - 30 * 24 * 60 * 60;
        let parent_deleted = if let Some(id) = guardian.parent.clone() {
            let store = self.store.clone();
            tokio::task::spawn_blocking(move || store.is_deleted_archived_task_id(&id))
                .await
                .map_err(|err| err.to_string())?
        } else {
            false
        };
        if !parent_deleted && guardian.updated_at >= cutoff {
            return Ok(());
        }
        if let Some(parent) = &guardian.parent {
            // State-only discovery cannot rule out an unindexed parent rollout.
            match client
                .request(
                    "thread/read",
                    json!({"threadId":parent,"includeTurns":false}),
                )
                .await
            {
                Ok(_) => return Ok(()),
                Err(error)
                    if super::archives::codex_thread_is_already_deleted(&error, parent)
                        || codex_error_is_missing_rollout(&error, parent)
                        || error.contains(&format!("thread not loaded: {parent}")) => {}
                Err(error) => return Err(error),
            }
        }
        let params = json!({"threadId":guardian.id});
        let read = client.request("thread/read", params.clone()).await?;
        let thread = &read["thread"];
        if thread["id"] != guardian.id
            || thread["threadSource"] != "guardian_review"
            || super::super::response::codex_thread_status_type(thread).as_deref()
                != Some("notLoaded")
        {
            return Ok(());
        }
        if !parent_deleted {
            if thread["updatedAt"]
                .as_i64()
                .is_none_or(|time| time >= cutoff)
            {
                return Ok(());
            }
            let turns = client.request("thread/turns/list",
                json!({"threadId":guardian.id,"sortDirection":"desc","limit":1,"itemsView":"notLoaded"})).await?;
            let last = &turns["data"][0];
            let finished = if last.is_null() {
                guardian.completed_at.is_some_and(|time| time < cutoff)
            } else {
                matches!(
                    last["status"].as_str(),
                    Some("completed" | "failed" | "interrupted")
                ) && last["completedAt"]
                    .as_i64()
                    .is_none_or(|time| time < cutoff)
            };
            if !finished {
                return Ok(());
            }
        }
        client.request("thread/delete", params).await.map(|_| ())
    }
}
