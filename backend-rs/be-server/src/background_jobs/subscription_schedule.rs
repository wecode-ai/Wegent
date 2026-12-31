#[path = "subscription_page.rs"]
mod page;

use super::{
    context,
    model::{self, Execution, Subscription},
    state,
};
use crate::background_jobs::BackgroundJobsClient;
use crate::task_store::TaskStore;
use crate::{
    sql_support::{StatementArg, render_source_text},
    transaction_outcome::{self, Completion},
};
use anyhow::Result;
use brz_mysql::MysqlService;
use brz_mysql::{MysqlResult, MysqlTransaction};
use brz_redis::RedisService;
use chrono::{NaiveDateTime, Timelike, Utc};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use wegent_python_compat::py_json::python_dumps;

pub(super) async fn scan(
    app: &wegent_execution_request::RequestServices,
    jobs: &super::super::BackgroundJobsClient,
    ctx: brz_schedule::JobContext,
) -> Result<Value> {
    if !model::enabled("SUBSCRIPTION_SCHEDULER_ENABLED", true) {
        return Ok(json!({"status":"skipped","reason":"scheduler_disabled"}));
    }
    super::super::with_lock_watchdog(
        jobs,
        &ctx,
        "wegent:lock:check_due_subscriptions",
        Duration::from_secs(120),
        || async {
            scan_inner(
                &app.mysql,
                app.redis.as_ref(),
                &app.task_store,
                jobs,
                app.kind_cache_redis.as_ref(),
            )
            .await
        },
    )
    .await
    .map(|v| {
        v.unwrap_or_else(|| json!({"status":"skipped","reason":"lock_held_by_another_instance"}))
    })
}
/// The first page shares the scheduler's transaction with empty stale scans.
/// A page, rejection, or mutation ends the current transaction. Keep the
/// projected candidates so later rows are re-read after that boundary.
#[derive(Default)]
struct Scan {
    pending_checked: bool,
    pending: std::vec::IntoIter<i64>,
    refresh: Option<i64>,
    recovered: usize,
    running_checked: bool,
    filter: Option<page::Filter>,
    cursor: i64,
    remaining: std::vec::IntoIter<page::Candidate>,
    due: usize,
    invalid: usize,
}

enum Step {
    Cleanup(usize, Vec<(i64, i64)>),
    Dispatch(Box<Execution>),
    Continue,
    Finished,
}

impl Scan {
    async fn step(
        &mut self,
        tx: &mut impl MysqlTransaction,
        background_jobs: &BackgroundJobsClient,
        kind_cache_redis: Option<&RedisService>,
    ) -> Result<Completion<Step>> {
        let cache = kind_cache_redis;
        if let Some(id) = self.refresh.take() {
            match dispatch_recovered(background_jobs, tx, id).await {
                Ok(true) => self.recovered += 1,
                Ok(false) => {}
                Err(error) => {
                    tracing::error!(id,%error,"Failed to dispatch recovered execution");
                    return Ok(Completion::Rollback(Step::Continue));
                }
            }
        }
        let mut locked = Vec::new().into_iter();
        if !self.pending_checked {
            self.pending_checked = true;
            let cutoff = chrono::Utc::now().naive_utc()
                - chrono::Duration::hours(model::setting("FLOW_STALE_PENDING_HOURS", 2) as i64);
            let pending: Vec<Execution> = tx.fetch_all(pending_query(cutoff)?, ()).await?;
            locked = pending.into_iter();
        }
        // A commit releases the whole initial selection. Re-lock and recheck
        // later rows before claiming them so concurrent changes win.
        loop {
            let execution = if let Some(row) = locked.next() {
                row
            } else if let Some(id) = self.pending.next() {
                let sql = model::execution_by_id().replace('?', &id.to_string())
                    + " FOR UPDATE SKIP LOCKED";
                let Some(row): Option<Execution> = tx.fetch_optional(sql, ()).await? else {
                    continue;
                };
                if row.status != "PENDING" || row.task_id != 0 {
                    continue;
                }
                row
            } else {
                break;
            };
            let id = execution.id;
            let result = claim_pending(tx, &execution).await;
            if matches!(result, Ok(Claim::Skip)) {
                continue;
            }
            if locked.len() > 0 {
                self.pending = locked.map(|e| e.id).collect::<Vec<_>>().into_iter();
            }
            return Ok(match result {
                Ok(dispatch) => {
                    if let Claim::Running(id) = dispatch {
                        self.refresh = Some(id)
                    }
                    Completion::Commit(Step::Continue)
                }
                Err(error) => {
                    tracing::error!(id,%error,"Failed to recover stale pending execution");
                    Completion::Rollback(Step::Continue)
                }
            });
        }
        if !self.running_checked {
            self.running_checked = true;
            let fallback = model::setting("FLOW_STALE_RUNNING_HOURS", 3) * 3600;
            let now = chrono::Utc::now().naive_utc();
            let cutoff = now - chrono::Duration::seconds(fallback as i64);
            let running: Vec<Execution> = tx.fetch_all(running_query(cutoff)?, ()).await?;
            if !running.is_empty() {
                return Ok(Completion::Commit(
                    cleanup(tx, running, now, fallback).await?,
                ));
            }
        }
        let filter = match self.filter {
            Some(filter) => filter,
            None => *self.filter.insert(page::Filter {
                now: chrono::Utc::now().naive_utc(),
                min_minutes: model::setting("SUBSCRIPTION_MIN_INTERVAL_MINUTES", 15) as i64,
            }),
        };
        if self.remaining.len() == 0 {
            let Some((last, candidates)) = page::load(tx, self.cursor, filter).await? else {
                return Ok(Completion::Rollback(Step::Finished));
            };
            self.cursor = last;
            self.remaining = candidates.into_iter();
        }
        self.process_page(tx, filter, cache).await
    }

    async fn process_page(
        &mut self,
        tx: &mut impl MysqlTransaction,
        filter: page::Filter,
        cache: Option<&RedisService>,
    ) -> Result<Completion<Step>> {
        for candidate in self.remaining.by_ref() {
            match page::resolve(tx, candidate, filter).await? {
                None => continue,
                Some(page::Action::Invalid) => self.invalid += 1,
                Some(page::Action::Rejected(id, reason)) => {
                    self.due += 1;
                    tracing::error!(subscription_id=id, %reason, "subscription schedule failed");
                    return Ok(Completion::Rollback(Step::Continue));
                }
                Some(page::Action::Expire(mut row)) => {
                    row.json.0["_internal"]["enabled"] = json!(false);
                    save_schedule(tx, &row, cache).await?;
                    return Ok(Completion::Commit(Step::Continue));
                }
                Some(page::Action::Dispatch(mut row)) => {
                    self.due += 1;
                    let trigger_type = row.json.0["_internal"]["trigger_type"]
                        .as_str()
                        .unwrap_or("");
                    let config = model::trigger_config(&row.json.0);
                    if super::workday::cron_workday_only(trigger_type, &config) {
                        match super::workday::is_china_workday(filter.now) {
                            // Queued scheduled work that reached a China rest day
                            // advances the schedule without creating an execution.
                            Ok(false) => return skip_slot(tx, &mut row, cache).await,
                            // An unsupported calendar leaves the schedule due so a
                            // calendar update can retry it.
                            Err(error) => {
                                tracing::error!(
                                    subscription_id = row.id,
                                    %error,
                                    "subscription workday classification failed"
                                );
                                return Ok(Completion::Rollback(Step::Continue));
                            }
                            Ok(true) => {}
                        }
                    }
                    // Revalidation already loaded the active row in this transaction.
                    return Ok(match create_due(tx, &row).await {
                        Ok(execution) => Completion::Commit(Step::Dispatch(Box::new(execution))),
                        Err(error) if error.is::<context::Permanent>() => {
                            if !page::lock_unchanged(tx, &row).await? {
                                return Ok(Completion::Rollback(Step::Continue));
                            }
                            tracing::warn!(subscription_id=row.id, %trigger_type, %error, "skipping unavailable rental");
                            return skip_slot(tx, &mut row, cache).await;
                        }
                        Err(error) => {
                            tracing::error!(subscription_id=row.id, %error, "subscription creation failed");
                            Completion::Rollback(Step::Continue)
                        }
                    });
                }
            }
        }
        Ok(Completion::Commit(Step::Continue))
    }
}

// Keep future slots available if the source returns to the market.
async fn skip_slot(
    tx: &mut impl MysqlTransaction,
    row: &mut Subscription,
    cache: Option<&RedisService>,
) -> Result<Completion<Step>> {
    if let Err(error) = advance(row, Utc::now().naive_utc()) {
        tracing::error!(subscription_id=row.id, %error, "subscription schedule advance failed");
        return Ok(Completion::Rollback(Step::Continue));
    }
    save_schedule(tx, row, cache).await?;
    Ok(Completion::Commit(Step::Continue))
}

// Python owns Code Wiki schedules, including recovery of stale executions.
const NON_WIKI: &str = "NOT EXISTS (SELECT 1 FROM kinds k WHERE k.id = background_executions.subscription_id AND k.kind = ? AND CAST(JSON_UNQUOTE(JSON_EXTRACT(k.json, ?)) AS SIGNED) > 0)";

fn pending_query(cutoff: NaiveDateTime) -> MysqlResult<String> {
    render_source_text(
        &format!(
            "SELECT {} \nFROM background_executions \n\
             WHERE background_executions.status = ? AND background_executions.created_at < ? \
             AND background_executions.task_id = 0 AND {NON_WIKI} \n LIMIT 50 FOR UPDATE SKIP LOCKED",
            model::execution_projection()
        ),
        &[
            StatementArg::Str("PENDING".into()),
            StatementArg::DateTime(cutoff),
            StatementArg::Str("Subscription".into()),
            StatementArg::Str("$.spec.codeWikiRef.id".into()),
        ],
    )
}

fn running_query(cutoff: NaiveDateTime) -> MysqlResult<String> {
    render_source_text(
        &format!(
            "SELECT {} \nFROM background_executions \n\
             WHERE background_executions.status = ? AND background_executions.started_at < ? AND {NON_WIKI} \
             ORDER BY background_executions.started_at ASC \n LIMIT 50",
            model::execution_projection()
        ),
        &[
            StatementArg::Str("RUNNING".into()),
            StatementArg::DateTime(cutoff),
            StatementArg::Str("Subscription".into()),
            StatementArg::Str("$.spec.codeWikiRef.id".into()),
        ],
    )
}

async fn scan_inner(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    task_store: &Arc<dyn TaskStore>,
    background_jobs: &BackgroundJobsClient,
    kind_cache_redis: Option<&RedisService>,
) -> Result<Value> {
    let mut scan = Scan::default();
    let (mut cleaned, mut dispatched) = (0, 0);
    loop {
        let step = transaction_outcome::run(
            mysql,
            async |tx| scan.step(tx, background_jobs, kind_cache_redis).await,
            || anyhow::anyhow!("subscription scan transaction failed"),
        )
        .await?;
        match step {
            Step::Cleanup(count, cancellations) => {
                cleaned = count;
                for (task, runner) in cancellations {
                    if let Err(error) = super::execution::cancel_task(
                        mysql,
                        redis,
                        task_store,
                        background_jobs,
                        task,
                        runner,
                    )
                    .await
                    {
                        tracing::warn!(%error,"timed-out Code Wiki task cancellation failed");
                    }
                }
            }
            Step::Dispatch(execution) => {
                let id = execution.id;
                let result = match advance_due(mysql, kind_cache_redis, execution.subscription_id).await {
                    Ok(row) => dispatch(background_jobs, &row, &execution).await.map_err(|error| format!(
                        "Execution was not dispatched because dispatch failed after scheduler advanced next_execution_time: {error}"
                    )),
                    Err(error) => Err(format!("Execution was not dispatched because scheduler failed to advance next_execution_time: {error}")),
                };
                if let Err(message) = result {
                    // Scheduler failures update the execution without a notification.
                    mysql
                        .with_transaction(async |tx| {
                            state::transition_in(tx, id, "FAILED", None, Some(&message)).await
                        })
                        .await?;
                } else {
                    dispatched += 1;
                }
            }
            Step::Continue => {}
            Step::Finished => break,
        }
    }
    if scan.invalid > 0 {
        tracing::warn!(
            skipped_invalid = scan.invalid,
            "Skipped subscriptions with invalid trigger configuration"
        );
    }
    Ok(json!({
        "due_subscriptions": scan.due,
        "dispatched": dispatched,
        "recovered_pending": scan.recovered,
        "cleaned_running": cleaned,
    }))
}
/// The knowledge worker computes the next local-calendar slot. Serialize claims
/// on the writer so a lost reply or a second scanner cannot create a duplicate.
pub(crate) async fn claim_wiki_slot(
    mysql: &MysqlService,
    kind_cache_redis: Option<&RedisService>,
    id: i64,
    expected: &str,
    next: &str,
) -> Result<Option<i64>> {
    transaction_outcome::run(
        mysql,
        async |tx| -> Result<_> {
            let sql = format!("{} FOR UPDATE", model::subscription_statement(true));
            let Some(mut row) = tx.fetch_optional::<_, _, Subscription>(sql, (id,)).await? else {
                return Ok(Completion::Commit(None));
            };
            let internal = &row.json.0["_internal"];
            let now = Utc::now().naive_utc();
            if model::code_wiki_id(&row).is_none()
                || internal["enabled"] != true
                || internal["next_execution_time"] != expected
                || !model::datetime(&internal["next_execution_time"])
                    .is_some_and(|time| time <= now)
            {
                return Ok(Completion::Commit(None));
            }
            anyhow::ensure!(
                model::datetime(&json!(next)).is_some_and(|time| time > now),
                "invalid next execution time"
            );
            let execution = create_due(tx, &row).await?;
            row.json.0["_internal"]["next_execution_time"] = json!(next);
            save_schedule(tx, &row, kind_cache_redis).await?;
            Ok(Completion::Commit(Some(execution.id)))
        },
        || anyhow::anyhow!("claim subscription slot failed"),
    )
    .await
}

async fn create_due(tx: &mut impl MysqlTransaction, snapshot: &Subscription) -> Result<Execution> {
    create_execution(tx, snapshot, Trigger::Scheduled).await
}

pub(super) enum Trigger<'a> {
    Scheduled,
    Manual,
    Webhook(&'a Value),
}

pub(super) async fn create_execution(
    tx: &mut impl MysqlTransaction,
    snapshot: &Subscription,
    trigger: Trigger<'_>,
) -> Result<Execution> {
    let internal = &snapshot.json.0["_internal"];
    let source = context::rental_source(tx, snapshot).await?;
    let prompt_source = source.as_ref().unwrap_or(snapshot);
    let prompt = model::prompt(
        prompt_source.json.0["spec"]["promptTemplate"]
            .as_str()
            .unwrap_or(""),
        snapshot.json.0["spec"]["displayName"]
            .as_str()
            .unwrap_or(""),
    )
    .await?;
    let (kind, reason, prompt) = match trigger {
        Trigger::Manual => ("manual", "Manually triggered by user".to_owned(), prompt),
        Trigger::Webhook(payload) => (
            "webhook",
            "Triggered by webhook".to_owned(),
            super::webhook::substitute(prompt, payload),
        ),
        Trigger::Scheduled => {
            let kind = internal["trigger_type"].as_str().unwrap_or("");
            (kind, model::reason(snapshot, kind), prompt)
        }
    };
    anyhow::ensure!(!prompt.trim().is_empty(), "Empty subscription prompt");
    let prompt =
        super::directives::append_group_notification_instruction(&prompt, &snapshot.json.0);
    // Keep the response and persisted DATETIME(0) fields identical.
    let now = Utc::now()
        .naive_utc()
        .with_nanosecond(0)
        .expect("valid whole second");
    let statement = render_source_text(
        "INSERT INTO background_executions (user_id, subscription_id, task_id, inbox_message_id, trigger_type, trigger_reason, prompt, status, result_summary, error_message, retry_attempt, version, started_at, completed_at, created_at, updated_at) VALUES (?, ?, 0, 0, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)",
        &[
            StatementArg::Int(snapshot.user_id),
            StatementArg::Int(snapshot.id),
            StatementArg::Str(kind.to_owned()),
            StatementArg::Str(reason.clone()),
            StatementArg::Str(prompt.clone()),
            StatementArg::Str("PENDING".into()),
            StatementArg::Str(String::new()),
            StatementArg::Str(String::new()),
            StatementArg::DateTime(now),
            StatementArg::DateTime(now),
            StatementArg::DateTime(now),
            StatementArg::DateTime(now),
        ],
    )?;
    let id = tx.execute(statement, ()).await?.last_insert_id as i64;
    Ok(Execution {
        id,
        user_id: snapshot.user_id,
        subscription_id: snapshot.id,
        task_id: 0,
        inbox_message_id: 0,
        trigger_type: kind.to_owned(),
        trigger_reason: reason,
        prompt,
        status: "PENDING".into(),
        result_summary: String::new(),
        error_message: String::new(),
        version: 0,
        started_at: now,
        completed_at: now,
        created_at: now,
        updated_at: now,
    })
}

async fn save_schedule(
    tx: &mut impl MysqlTransaction,
    row: &Subscription,
    cache: Option<&RedisService>,
) -> MysqlResult<()> {
    let statement = render_source_text(
        "UPDATE kinds SET json=?, updated_at=now() WHERE kinds.id = ?",
        &[
            StatementArg::Str(python_dumps(&row.json.0)),
            StatementArg::Int(row.id),
        ],
    )?;
    tx.execute(statement, ()).await?;
    wegent_subscriptions::invalidate_kind_cache(
        cache,
        "Subscription",
        row.id,
        row.user_id,
        &row.namespace,
        &row.name,
    )
    .await;
    Ok(())
}

fn kind_query(id: i64) -> String {
    model::kind_by_id_statement().replacen('?', &id.to_string(), 1)
}

// Creation commits before the scheduler advances. Refresh the subscription in
// the new transaction, then dispatch using the committed subscription settings.
async fn advance_due(
    mysql: &MysqlService,
    kind_cache_redis: Option<&RedisService>,
    id: i64,
) -> Result<Subscription> {
    let subscription_id = transaction_outcome::run(
        mysql,
        async |tx| -> Result<_> {
            let mut row: Subscription = tx.fetch_one(kind_query(id), ()).await?;
            anyhow::ensure!(
                model::code_wiki_id(&row).is_none(),
                "Code Wiki schedule excluded"
            );
            advance(&mut row, Utc::now().naive_utc())?;
            save_schedule(tx, &row, kind_cache_redis).await?;
            Ok(Completion::Commit(row.id))
        },
        || anyhow::anyhow!("subscription schedule update failed"),
    )
    .await?;
    Ok(mysql
        .with_transaction(async |tx| tx.fetch_one(kind_query(subscription_id), ()).await)
        .await?)
}

pub(super) fn advance(row: &mut Subscription, now: NaiveDateTime) -> Result<()> {
    if row.json.0["_internal"]["trigger_type"] == "one_time" {
        row.json.0["_internal"]["enabled"] = json!(false);
        row.json.0["_internal"]["next_execution_time"] = Value::Null;
        row.json.0["spec"]["enabled"] = json!(false);
        wegent_subscriptions::normalize_subscription_document(&mut row.json.0);
        return Ok(());
    }
    let kind = row.json.0["_internal"]["trigger_type"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    let config = model::trigger_config(&row.json.0);
    let next = wegent_subscriptions::calculate_next_execution_time_checked(&kind, &config, now)?;
    row.json.0["_internal"]["next_execution_time"] = next
        .map(model::iso)
        .map(Value::String)
        .unwrap_or(Value::Null);
    Ok(())
}
pub(super) async fn dispatch(
    background_jobs: &BackgroundJobsClient,
    row: &Subscription,
    execution: &Execution,
) -> Result<()> {
    dispatch_with_key(
        background_jobs,
        row,
        execution,
        format!("subscription_execution_{}", execution.id),
    )
    .await
}

async fn dispatch_with_key(
    background_jobs: &BackgroundJobsClient,
    row: &Subscription,
    execution: &Execution,
    key: String,
) -> Result<()> {
    anyhow::ensure!(
        model::code_wiki_id(row).is_none(),
        "Code Wiki schedule excluded"
    );
    let payload = model::Execute::new(row, execution);
    background_jobs
        .submit(
            super::EXECUTE,
            serde_json::to_value(payload)?,
            None,
            Some(key),
        )
        .await?;
    Ok(())
}
fn recovery_key(id: i64, version: i64, status: Option<&brz_schedule::JobStatus>) -> Option<String> {
    let base = format!("subscription_execution_{id}");
    match status {
        Some(status) if !status.is_terminal() => None,
        Some(_) => Some(format!("{base}:recovery_{}", version + 1)),
        None => Some(base),
    }
}
enum Claim {
    Skip,
    Cancelled,
    Running(i64),
}
async fn claim_pending(tx: &mut impl MysqlTransaction, execution: &Execution) -> Result<Claim> {
    let subscription: Option<Subscription> = tx
        .fetch_optional(
            model::subscription_statement(true)
                .replace('?', &execution.subscription_id.to_string()),
            (),
        )
        .await?;
    let id = execution.id;
    let Some(subscription) = subscription else {
        let updated = Utc::now();
        let sql = render_source_text(
            "UPDATE background_executions SET status=?, error_message=?, updated_at=? WHERE background_executions.id = ?",
            &[
                StatementArg::Str("CANCELLED".into()),
                StatementArg::Str("Subscription was deleted while execution was pending".into()),
                StatementArg::DateTime(updated.naive_utc()),
                StatementArg::Int(id),
            ],
        )?;
        tx.execute(sql, ()).await?;
        return Ok(Claim::Cancelled);
    };
    if model::code_wiki_id(&subscription).is_some() {
        return Ok(Claim::Skip);
    }
    let started = Utc::now();
    let updated = Utc::now();
    let sql = render_source_text(
        "UPDATE background_executions SET status=?, started_at=?, updated_at=? WHERE background_executions.id = ?",
        &[
            StatementArg::Str("RUNNING".into()),
            StatementArg::DateTime(started.naive_utc()),
            StatementArg::DateTime(updated.naive_utc()),
            StatementArg::Int(id),
        ],
    )?;
    tx.execute(sql, ()).await?;
    Ok(Claim::Running(id))
}

async fn dispatch_recovered(
    background_jobs: &BackgroundJobsClient,
    tx: &mut impl MysqlTransaction,
    id: i64,
) -> Result<bool> {
    let execution: Execution = tx
        .fetch_one(model::execution_by_id().replace('?', &id.to_string()), ())
        .await?;
    let subscription: Subscription = tx
        .fetch_one(kind_query(execution.subscription_id), ())
        .await?;
    if execution.status != "RUNNING" || execution.task_id != 0 {
        return Ok(false);
    }
    let base = format!("subscription_execution_{}", execution.id);
    let record = background_jobs.snapshot(super::EXECUTE, &base).await?;
    let Some(key) = recovery_key(
        execution.id,
        execution.version,
        record.as_ref().map(|record| &record.status),
    ) else {
        return Ok(false);
    };
    dispatch_with_key(background_jobs, &subscription, &execution, key).await?;
    Ok(true)
}
fn timeout_seconds(spec: &Value, fallback: u64) -> u64 {
    let Some(value) = spec.get("timeoutSeconds") else {
        return 600;
    };
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|value| (60..=86_400).contains(value))
        .unwrap_or(fallback)
}

fn timeout_message(elapsed: chrono::Duration, timeout: u64) -> Option<String> {
    if elapsed <= chrono::Duration::try_seconds(timeout.try_into().ok()?)? {
        return None;
    }
    let hours = elapsed.as_seconds_f64() / 3600.0;
    Some(format!(
        "Execution timed out after {hours:.1} hour(s) (stuck in RUNNING state, exceeded subscription timeout {:.1}h)",
        timeout as f64 / 3600.0
    ))
}

// Use the scan's clock for eligibility and the actual write clocks for the
// two audit fields. Flush changes in primary-key order, as the ORM does.
async fn cleanup(
    tx: &mut impl MysqlTransaction,
    rows: Vec<Execution>,
    now: NaiveDateTime,
    fallback: u64,
) -> Result<Step> {
    let mut writes = Vec::new();
    for execution in rows {
        let id = execution.subscription_id.to_string();
        let subscription: Option<Subscription> = tx
            .fetch_optional(model::subscription_statement(true).replace('?', &id), ())
            .await?;
        let policy: Option<Subscription> = tx
            .fetch_optional(model::kind_by_id_statement().replace('?', &id), ())
            .await?;
        let wiki = policy.as_ref().filter(|s| model::code_wiki_id(s).is_some());
        let timeout = wiki
            .or(subscription.as_ref())
            .map_or(fallback, |s| timeout_seconds(&s.json.0["spec"], fallback));
        let Some(message) = timeout_message(now - execution.started_at, timeout) else {
            continue;
        };
        let cancel =
            if wiki.is_some() && execution.task_id > 0 {
                let generation: Option<brz_mysql::MysqlRow> = tx.fetch_optional(
                "SELECT user_id FROM wiki_generations WHERE task_id=? ORDER BY id DESC LIMIT 1",
                (execution.task_id,),
            ).await?;
                let runner = generation
                    .map(|g| g.get_at::<i64>(0))
                    .transpose()?
                    .unwrap_or(execution.user_id);
                Some((execution.task_id, runner))
            } else {
                None
            };
        let completed = Utc::now();
        let updated = Utc::now();
        // A concurrent completion must win over this snapshot.
        let sql = render_source_text(
            "UPDATE background_executions SET status=?, error_message=?, version=?, completed_at=?, updated_at=? WHERE background_executions.id = ? AND background_executions.status = ? AND background_executions.version = ?",
            &[
                StatementArg::Str("FAILED".into()),
                StatementArg::Str(message),
                StatementArg::Int(execution.version + 1),
                StatementArg::DateTime(completed.naive_utc()),
                StatementArg::DateTime(updated.naive_utc()),
                StatementArg::Int(execution.id),
                StatementArg::Str("RUNNING".into()),
                StatementArg::Int(execution.version),
            ],
        )?;
        writes.push((execution.id, sql, cancel));
    }
    writes.sort_unstable_by_key(|(id, _, _)| *id);
    let mut cancellations = Vec::new();
    let mut cleaned = 0;
    for (_, sql, cancel) in writes {
        if tx.execute(sql, ()).await?.rows_affected > 0 {
            cleaned += 1;
            cancellations.extend(cancel);
        }
    }
    Ok(Step::Cleanup(cleaned, cancellations))
}

#[cfg(test)]
#[path = "subscription_schedule/rental_tests.rs"]
mod rental_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timeout_uses_the_scan_instant_including_fractional_seconds() {
        assert_eq!(timeout_seconds(&json!({}), 10800), 600);
        assert_eq!(
            timeout_seconds(&json!({"timeoutSeconds":"3600"}), 10800),
            3600
        );
        assert_eq!(
            timeout_seconds(&json!({"timeoutSeconds":null}), 10800),
            10800
        );
        assert_eq!(timeout_seconds(&json!({"timeoutSeconds":0}), 10800), 10800);
        let boundary = chrono::Duration::seconds(600);
        assert_eq!(timeout_message(boundary, 600), None);
        assert!(timeout_message(boundary + chrono::Duration::microseconds(1), 600).is_some());
        assert_eq!(
            timeout_message(chrono::Duration::hours(3), 600).unwrap(),
            "Execution timed out after 3.0 hour(s) (stuck in RUNNING state, exceeded subscription timeout 0.2h)"
        );
    }

    #[test]
    fn stale_scans_render_the_utc_cutoff_at_microsecond_precision() {
        let at = "2025-07-02T00:00:00.000003".parse().unwrap();
        let pending = pending_query(at).unwrap();
        let running = running_query(at).unwrap();
        for sql in [&pending, &running] {
            assert!(sql.contains("background_executions.id AS background_executions_id,"));
            assert!(sql.contains("< '2025-07-02 00:00:00.000003'"));
            assert!(!sql.contains('?'));
            assert!(sql.contains("NOT EXISTS (SELECT 1 FROM kinds"));
            assert!(sql.contains("JSON_EXTRACT(k.json, '$.spec.codeWikiRef.id')"));
        }
        assert!(pending.contains("status = 'PENDING' AND background_executions.created_at"));
        assert!(!pending.contains("ORDER BY"));
        assert!(pending.ends_with("LIMIT 50 FOR UPDATE SKIP LOCKED"));
        assert!(running.contains("status = 'RUNNING' AND background_executions.started_at"));
        assert!(running.contains("ORDER BY background_executions.started_at ASC"));
        assert!(running.ends_with("LIMIT 50"));
    }

    #[tokio::test]
    async fn scan_commits_pages_and_rolls_back_each_rejected_dispatch_before_continuing() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};
        let fixture = MysqlRows::start_results(|sql| {
            if sql.contains("JSON_EXTRACT") {
                let projection = |id, trigger: Value| vec![
                    ("kinds_id", I32(id)),
                    ("enabled", Null),
                    ("expires_at", Null),
                    ("trigger_type", Text(trigger["type"].to_string())),
                    ("next_execution_time", Text(r#""2001-01-01T00:00:00""#.into())),
                    ("trigger", Text(trigger.to_string())),
                    ("wiki_ref", Null)
                ];
                let schema = projection(1, json!({"type":"one_time"}));
                let rows = if sql.contains("kinds.id > 0 ") {
                    vec![projection(12, json!({"type":"interval","interval":{"unit":"minutes","value":0}}))]
                } else if sql.contains("kinds.id > 12 ") {
                    vec![projection(13, json!({"type":"one_time"})), projection(15, json!({"type":"one_time"}))]
                } else {
                    vec![]
                };
                return (schema, rows);
            }
            if sql.contains("AS kinds_json") {
                let id = if sql.contains("kinds.id = 13 ") { 13 } else { 15 };
                let mut doc = json!({
                    "metadata":{"name":"sample"},
                    "spec":{"displayName":"Demo","promptTemplate":"Hello","trigger":{"type":"one_time"}},
                    "_internal":{"trigger_type":"one_time","next_execution_time":"2001-01-01T00:00:00"}
                });
                if id == 13 {
                    doc["spec"]["teamRef"] = json!({"name":"team"});
                    doc["spec"]["promptTemplate"] = json!("");
                }
                let row = vec![
                    ("kinds_id", I32(id)), ("kinds_user_id", I32(1)), ("kinds_name", Text("sample".into())), ("kinds_namespace", Text("default".into())),
                    ("kinds_json", Text(doc.to_string())), ("kinds_is_active", I8(1)),
                ];
                return (row.clone(), vec![row]);
            }
            (vec![("background_executions_id", I32(0))], vec![])
        }).await;
        let app = crate::app_test_support::app(fixture.mysql.clone());
        let stats = scan_inner(
            &app.mysql,
            app.redis.as_ref(),
            &app.task_store,
            &app.background_jobs,
            app.kind_cache_redis.as_ref(),
        )
        .await
        .unwrap();
        assert_eq!(
            stats,
            json!({
                "due_subscriptions": 2,
                "dispatched": 0,
                "recovered_pending": 0,
                "cleaned_running": 0,
            })
        );
        let sql: Vec<_> = fixture
            .requests()
            .into_iter()
            .map(|q| q.sql)
            .skip_while(|s| s != "BEGIN")
            .filter(|s| !s.starts_with("SET sql_mode="))
            .collect();
        let verbs: Vec<_> = sql
            .iter()
            .map(|s| s.split_whitespace().next().unwrap())
            .collect();
        assert_eq!(
            verbs,
            [
                "BEGIN", "SELECT", "SELECT", "SELECT", "COMMIT", "BEGIN", "SELECT", "SELECT",
                "ROLLBACK", "BEGIN", "SELECT", "ROLLBACK", "BEGIN", "SELECT", "ROLLBACK"
            ]
        );
        assert!(sql[1].ends_with("FOR UPDATE SKIP LOCKED"));
        assert!(sql[2].contains("status = 'RUNNING'"));
        assert!(sql[3].contains("kinds.id > 0 "));
        assert!(sql[6].contains("kinds.id > 12 "));
        assert!(sql[7].contains("kinds.id = 13 "));
        assert!(sql[10].contains("kinds.id = 15 "));
        assert!(sql[13].contains("kinds.id > 15 "));
    }

    #[tokio::test]
    async fn due_subscription_commits_creation_before_advancing_and_reloads_the_committed_settings()
    {
        use crate::internal_callback::completion::subscription::boundary_tests::execution_row;
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value::*};
        let fixture = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("UPDATE") {
                return (vec![],vec![]);
            }
            let row = if sql.contains("FROM background_executions") {
                execution_row("PENDING")
            } else {
                let doc = json!({
                    "metadata":{"name":"job"},
                    "spec":{"displayName":"Demo","promptTemplate":"Sam's {{custom}}","teamRef":{"name":"a"},
                            "trigger":{"type":"interval","interval":{"value":45,"unit":"minutes"}}},
                    "_internal":{"trigger_type":"interval","next_execution_time":"2001-01-01T00:00:00"}
                });
                vec![("kinds_id",I32(264_564)),("kinds_user_id", I32(3)), ("kinds_name",Text("job".into())),("kinds_namespace",Text("default".into())),("kinds_json",Text(doc.to_string())),("kinds_is_active",I8(1))]
            };
            (row.clone(),vec![row])
        }).await;
        let app = crate::app_test_support::app(fixture.mysql.clone());
        let mut scan = Scan {
            pending_checked: true,
            running_checked: true,
            remaining: vec![page::Candidate::Reload(264_564)].into_iter(),
            ..Default::default()
        };
        let step = transaction_outcome::run(
            &app.mysql,
            async |tx| {
                scan.step(tx, &app.background_jobs, app.kind_cache_redis.as_ref())
                    .await
            },
            || anyhow::anyhow!("scan"),
        )
        .await
        .unwrap();
        let Step::Dispatch(execution) = step else {
            panic!("expected a pending execution");
        };
        let subscription = advance_due(
            &app.mysql,
            app.kind_cache_redis.as_ref(),
            execution.subscription_id,
        )
        .await
        .unwrap();
        assert_eq!(subscription.name, "job");
        let sql: Vec<_> = fixture
            .requests()
            .into_iter()
            .map(|q| q.sql)
            .skip_while(|s| s != "BEGIN")
            .filter(|s| !s.starts_with("SET sql_mode="))
            .collect();
        let verbs: Vec<_> = sql
            .iter()
            .map(|q| q.split_whitespace().next().unwrap())
            .collect();
        assert_eq!(
            verbs,
            [
                "BEGIN", "SELECT", "INSERT", "COMMIT", "BEGIN", "SELECT", "UPDATE", "COMMIT",
                "BEGIN", "SELECT", "COMMIT"
            ]
        );
        assert!(
            sql[2].contains(r"'Scheduled (interval: 45 minutes)', 'Sam\'s {{custom}}', 'PENDING'")
        );
        assert_eq!(execution.subscription_id, 264_564);
        assert!(sql[6].contains("updated_at=now() WHERE kinds.id = 264564"));
        assert_eq!(sql[5], sql[9]);
    }

    #[test]
    fn recovery_preserves_active_jobs_but_a_queue_terminal_does_not_finish_business_work() {
        use brz_schedule::JobStatus::*;
        assert_eq!(
            recovery_key(7, 3, None).as_deref(),
            Some("subscription_execution_7")
        );
        for active in [Queued, Running] {
            assert!(recovery_key(7, 3, Some(&active)).is_none());
        }
        for terminal in [Succeeded, Failed, Cancelled] {
            assert_eq!(
                recovery_key(7, 3, Some(&terminal)).as_deref(),
                Some("subscription_execution_7:recovery_4")
            );
        }
    }
}
