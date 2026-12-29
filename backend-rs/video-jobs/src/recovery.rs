// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Restart recovery reads the existing sharded subtask rows and schedule lease.

use super::{Poll, schedule};
use crate::VideoJobs;
use anyhow::Result;
use brz_mysql::{Json, MysqlRow};
use brz_schedule::JobContext;
use chrono::{DateTime, NaiveDateTime, Utc};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use wegent_backend_persistence::sql_support::quote_sql_literal;
use wegent_execution_preparation::resolution::KIND_COLUMNS;
use wegent_task_store::{
    task_store_maintenance::MaintenanceScan,
    task_store_statements::{subtask_column_index, task_column_index, task_projection},
};

pub async fn run(state: &Arc<VideoJobs>, context: &JobContext) -> Result<Value> {
    if !state.background_jobs.is_enabled(super::POLL) {
        return Ok(json!({"status":"polling_not_owned"}));
    }
    Ok(wegent_job_runtime::with_lock_watchdog(
        &state.background_jobs,
        context,
        "wegent:lock:video_recovery",
        Duration::from_secs(120),
        || recover(state, context),
    )
    .await?
    .unwrap_or_else(|| json!({"status":"locked"})))
}

async fn recover(state: &Arc<VideoJobs>, context: &JobContext) -> Result<Value> {
    let scan_time = Utc::now();
    let since = scan_time.naive_utc()
        - chrono::Duration::hours(super::setting("VIDEO_RECOVERY_LOOKBACK_HOURS", 1));
    let rows = state
        .task_store
        .scan_maintenance_subtasks(&MaintenanceScan::RunningSince {
            created_after: since,
        })
        .await?;
    // SQLAlchemy labels columns with the physical shard name. All shards
    // share the same mapper order, including the unsharded legacy table.
    let column = |name| subtask_column_index(name).expect("mapped subtask field");
    let result_column = column("result");
    let subtask_id_column = column("id");
    let task_id_column = column("task_id");
    let message_id_column = column("message_id");
    let mut recovered = 0;
    let mut request_id = None;
    for row in rows {
        if context.cancellation.is_cancelled() {
            anyhow::bail!("Video recovery cancelled")
        }
        let Some(result) = row
            .get_at::<Option<Json<Value>>>(result_column)?
            .map(|v| v.0)
        else {
            continue;
        };
        let job = &result["video_job"];
        if !stale(job, scan_time) {
            continue;
        }
        let Some(job_id) = job["job_id"].as_str().filter(|v| !v.is_empty()) else {
            continue;
        };
        let Some(block) = job["video_block_id"].as_str().filter(|v| !v.is_empty()) else {
            continue;
        };
        let has_card = job["query_url"].as_str().is_some_and(|v| !v.is_empty())
            && job["card_type"].as_str().is_some_and(|v| !v.is_empty());
        if !has_card && job["provider"].as_str().is_none_or(str::is_empty) {
            continue;
        }
        let subtask_id = row.get_at::<i64>(subtask_id_column)?;
        let task_id = row.get_at::<i64>(task_id_column)?;
        // Source looks up the owner, then loads the task afresh for the
        // model (including card jobs). Never use the subtask as the owner.
        let user_id = match task(state, task_id).await? {
            Some(task) => task.get_at::<i64>(task_column_index("user_id").unwrap())?,
            None => 0,
        };
        let model_config = match model(state, user_id, task_id, job).await {
            Ok(config) => config,
            Err(error) if error.is::<brz_mysql::MysqlError>() => {
                tracing::warn!(%error, task_id, subtask_id, "video recovery deferred after a model lookup failure");
                continue;
            }
            Err(error) => {
                tracing::warn!(%error, task_id, subtask_id, "video recovery could not resolve the provider configuration");
                json!({})
            }
        };
        let message_id = row.get_at(message_id_column)?;
        let Some(token) = schedule::acquire(state, subtask_id).await? else {
            continue;
        };
        let queued: Result<_> = async {
            if request_id.is_none() {
                request_id = Some(wegent_celery::uuid4()[..8].to_owned());
            }
            let poll = Poll {
                subtask_id,
                task_id,
                user_id,
                job_id: job_id.into(),
                provider_protocol: job["provider"].as_str().unwrap_or("").into(),
                video_block_id: block.into(),
                model_config,
                message_id,
                intent_result: job.get("intent_result").cloned(),
                poll_count: job["poll_count"].as_u64().unwrap_or(0).min(u32::MAX as u64) as u32,
                last_progress: job["progress"].as_i64().unwrap_or(0),
                provider_failures: 0,
                result_pending: false,
                card_context: has_card.then(|| {
                    json!({
                        "query_url": job["query_url"],
                        "card_type": job["card_type"],
                        "preview_title": job["preview_title"],
                        "progress_text": job["progress_text"]
                    })
                }),
                request_id: request_id.clone(),
                scheduled_token: Some(token.clone()),
            };
            let canonical = format!("video_poll_{subtask_id}:{job_id}");
            let key = if state
                .background_jobs
                .snapshot(super::POLL, &canonical)
                .await?
                .is_some_and(|record| record.status.is_terminal())
            {
                format!(
                    "{canonical}:recovery:{}",
                    wegent_job_runtime::client::random_id()?
                )
            } else {
                canonical
            };
            state
                .background_jobs
                .submit(super::POLL, &poll, None, Some(key))
                .await
        }
        .await;
        match queued {
            Ok(brz_schedule::SubmitResult::Inserted) => recovered += 1,
            other => {
                schedule::release(state, subtask_id, &token).await;
                other?;
            }
        }
    }
    Ok(json!({"recovered":recovered}))
}

fn stale(job: &Value, now: DateTime<Utc>) -> bool {
    if job["status"] != "polling" {
        return false;
    }
    let Some(raw) = job["last_poll_at"].as_str() else {
        return true;
    };
    let at = DateTime::parse_from_rfc3339(raw)
        .map(|v| v.with_timezone(&Utc))
        .ok()
        .or_else(|| {
            NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f")
                .ok()
                .map(|v| v.and_utc())
        });
    at.is_none_or(|at| {
        (now - at).num_seconds() >= super::setting("VIDEO_RECOVERY_STALE_SECONDS", 10)
    })
}

fn task_sql(table: &str, id: i64) -> String {
    format!(
        "SELECT {} \nFROM {table} \nWHERE {table}.id = {id} \n LIMIT 1",
        task_projection(table)
    )
}

async fn task(state: &VideoJobs, id: i64) -> Result<Option<MysqlRow>> {
    let tables = state.task_store.message_edit_tables(id).await?;
    let Some(row) = state
        .mysql
        .fetch_optional::<_, _, MysqlRow>(task_sql(&tables.tasks, id), ())
        .await?
    else {
        return Ok(None);
    };
    let kind: String = row.get_at(task_column_index("kind").unwrap())?;
    Ok((kind == "Task").then_some(row))
}

fn kind_sql(kind: &str, owner: i64, name: &str, namespace: Option<&str>) -> String {
    let kind = quote_sql_literal(kind);
    let name = quote_sql_literal(name);
    let lookup = match namespace {
        Some(ns) => format!(
            "kinds.user_id = {owner} AND kinds.kind = {kind} AND kinds.name = {name} AND kinds.namespace = {}",
            quote_sql_literal(ns)
        ),
        None => format!("kinds.kind = {kind} AND kinds.name = {name} AND kinds.user_id = {owner}"),
    };
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE {lookup} AND kinds.is_active = true \n LIMIT 1"
    )
}

async fn kind(
    state: &VideoJobs,
    kind: &str,
    user_id: i64,
    name: &str,
    namespace: Option<&str>,
) -> Result<Option<Value>> {
    let row = state
        .mysql
        .fetch_optional::<_, _, MysqlRow>(kind_sql(kind, user_id, name, namespace), ())
        .await?;
    row.map(|row| Ok(row.get_required::<Json<Value>>("kinds_json")?.0))
        .transpose()
}

async fn model(state: &VideoJobs, user_id: i64, task_id: i64, job: &Value) -> Result<Value> {
    use wegent_execution_preparation::resolution::{
        ModelResolutionError, RecordedModel, resolve_execution_model, resolve_recorded_model,
    };

    let Some(task) = task(state, task_id).await? else {
        return Ok(json!({}));
    };
    let task = task
        .get_at::<Json<Value>>(task_column_index("json").unwrap())?
        .0;
    let labels = &task["metadata"]["labels"];
    if labels["forceOverrideBotModel"] == "true"
        && let Some(name) = labels["modelId"].as_str().filter(|v| !v.is_empty())
    {
        let owner = if labels["forceOverrideBotModelType"]
            .as_str()
            .unwrap_or("public")
            == "public"
        {
            0
        } else {
            user_id
        };
        if let Some(model) = kind(state, "Model", owner, name, None).await?
            && let Ok(config) =
                wegent_execution_preparation::model_config::extract_model_config(&model["spec"])
        {
            return Ok(Value::Object(config));
        }
    }

    let username: Option<(String,)> = state
        .mysql
        .fetch_optional(
            "SELECT user_name FROM users WHERE id=? AND is_active=1",
            (user_id,),
        )
        .await?;
    let username = username.map(|v| v.0).unwrap_or_default();
    if let Some(name) = job["model_name"].as_str().filter(|name| !name.is_empty()) {
        // A job already exists at this provider. Re-resolve credentials with
        // the original caller's access and keep the recorded model identity.
        let model = resolve_recorded_model(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            user_id,
            RecordedModel {
                name,
                namespace: job["model_namespace"].as_str(),
                owner_id: job["model_owner_id"].as_i64(),
            },
        )
        .await?
        .ok_or_else(|| anyhow::anyhow!("Recorded video model is unavailable"))?;
        return (state.model_config)(&model.json.0["spec"], user_id, &username);
    }
    let reference = &task["spec"]["teamRef"];
    let owner = reference["user_id"].as_i64().unwrap_or(user_id);
    let Some(name) = reference["name"].as_str() else {
        return Ok(json!({}));
    };
    let Some(team) = kind(
        state,
        "Team",
        owner,
        name,
        Some(reference["namespace"].as_str().unwrap_or("default")),
    )
    .await?
    else {
        return Ok(json!({}));
    };
    if let Some(members) = team["spec"]["members"].as_array() {
        for member in members {
            let reference = &member["botRef"];
            let owner = reference["user_id"].as_i64().unwrap_or(owner);
            let Some(name) = reference["name"].as_str() else {
                continue;
            };
            let Some(bot) = kind(
                state,
                "Bot",
                owner,
                name,
                Some(reference["namespace"].as_str().unwrap_or("default")),
            )
            .await?
            else {
                continue;
            };
            let Some(name) = wegent_execution_preparation::resolution::resolve_model_name(
                &bot["spec"],
                false,
                None,
            ) else {
                continue;
            };
            let model = match resolve_execution_model(
                &state.mysql,
                &state.entity_resolvers,
                state.redis.as_ref(),
                owner,
                &name,
            )
            .await
            {
                Ok(model) => model,
                Err(ModelResolutionError::Mysql(error)) => return Err(error.into()),
                Err(ModelResolutionError::Invalid(_)) => continue,
            };
            if let Some(model) = model
                && let Ok(config) = (state.model_config)(&model.json.0["spec"], user_id, &username)
            {
                return Ok(config);
            }
        }
    }
    Ok(json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_lookup_labels_the_physical_table_without_an_active_filter() {
        for table in ["tasks", "tasks_0001"] {
            let sql = task_sql(table, 42);
            assert!(sql.starts_with(&format!("SELECT {table}.id AS {table}_id, ")));
            assert_eq!(sql.matches(" AS ").count(), 12);
            assert!(sql.ends_with(&format!(
                " \nFROM {table} \nWHERE {table}.id = 42 \n LIMIT 1"
            )));
            assert!(!sql.contains('?'));
        }
    }

    #[test]
    fn override_lookup_uses_owner_and_quoted_name_without_namespace() {
        let sql = kind_sql("Model", 0, "model's", None);
        assert!(sql.ends_with(" \nFROM kinds \nWHERE kinds.kind = 'Model' AND kinds.name = 'model\\'s' AND kinds.user_id = 0 AND kinds.is_active = true \n LIMIT 1"));
        assert!(sql.contains("kinds.json AS kinds_json"));
        let sql = kind_sql("Team", 7, "ops", Some("dev"));
        assert!(sql.contains("kinds.user_id = 7 AND kinds.kind = 'Team' AND kinds.name = 'ops' AND kinds.namespace = 'dev'"));
    }

    #[test]
    fn recovery_uses_utc_for_naive_legacy_timestamps_and_only_recovers_polling() {
        let now = DateTime::parse_from_rfc3339("2026-10-23T10:00:10Z")
            .unwrap()
            .with_timezone(&Utc);
        // The scan can finish long after this poll. Only the scan start counts.
        let recent = json!({"status":"polling","last_poll_at":"2026-10-23T10:00:00.000001Z"});
        assert!(!stale(&recent, now));
        assert!(stale(&recent, now + chrono::Duration::microseconds(1)));
        assert!(stale(
            &json!({"status":"polling","last_poll_at":"2026-10-23T10:00:00"}),
            now
        ));
        assert!(!stale(
            &json!({"status":"polling","last_poll_at":"2026-10-23T10:00:09Z"}),
            now
        ));
        assert!(stale(
            &json!({"status":"polling","last_poll_at":"bad"}),
            now
        ));
        assert!(!stale(&json!({"status":"completed"}), now));
    }
}
