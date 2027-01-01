// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `/local-executor` `runtime.tasks.pull` — Executor-owned execution delivery.
//!
//! Source: `app/api/ws/device_namespace.py::on_runtime_tasks_pull` and
//! `app/services/loop_item_executions/device_pull.py::pull_execution`.
//!
//! The connected Executor pulls work through its Socket.IO connection:
//!
//! 1. an optional `runner_catalog` capability report is validated and stored
//!    under the device's `spec.runnerCatalog`;
//! 2. the per-runtime Redis lock `wegent:lock:robot_exec:{owner}:runtime:{id}`
//!    serializes claims with a token-owned Redis lease;
//! 3. `runtime.tasks.pull` claims one queued execution for the session's
//!    execution target (unconfirmed redelivery first, then the priority/FIFO
//!    queue);
//! 4. a separate read fills `workspace_cleanup_intents = pull_due(...)`.
//!
//! Eligibility is checked against the indexed candidates, then revalidated
//! under the Issue lock before a task is reserved for delivery.

use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use wegent_project_coordination::project_execution::{Execution, runtime_selection};
use wegent_project_notifications::IssueImRecipientResolver;

#[path = "device_pull_workday.rs"]
pub(crate) mod workday;

use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use brz_redis::{Redis, SetExpiration, SetOptions};
use brz_socket_io::ClientError;
use chrono::{NaiveDateTime, Utc};
use serde_json::{Map, Value, json};

use crate::device_identity::{DeviceKindRow, identity_from_device, resolve_owned_device_alias_on};
use crate::json_compat::python_str;
use crate::socketio::device::DeviceType;
use crate::socketio::device_pull_claim as claim;
use crate::socketio::runner_catalog;
use crate::socketio::session::SessionSnapshot;

/// `DEVICE_PULL_LOCK_SECONDS`.
const DEVICE_PULL_LOCK_SECONDS: u64 = 30;

/// One pull request's session-derived arguments.
#[derive(Debug)]
pub(super) struct PullCommand<'a> {
    pub(super) owner_user_id: i64,
    pub(super) runtime_device_id: &'a str,
    pub(super) execution_target_id: &'a str,
    pub(super) runtime_instance_id: &'a str,
    pub(super) environment: &'static str,
    runner_catalog: Option<&'a Value>,
    dispatch_protocol_version: u64,
    pub(super) device_model_auth: bool,
    pub(super) resume_activity: Option<wegent_identity::runtime_model_auth::ManagerActivity>,
}

/// `on_runtime_tasks_pull`: validate the session, run `pull_execution`, and
/// return its ACK.
pub(crate) async fn pull(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &dyn ErpProvider,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    snapshot: &SessionSnapshot,
    data: &Value,
) -> Result<Value, ClientError> {
    let command = match pull_command(snapshot, data) {
        Ok(command) => command,
        Err(ack) => return Ok(ack),
    };
    pull_execution(lookup, auth_config, erp, issue_im_recipient, &command)
        .await
        .map_err(|error| {
            tracing::error!(%error, "runtime.tasks.pull failed");
            ClientError::new("INTERNAL_ERROR", "Runtime task pull failed")
        })
}

/// `on_runtime_tasks_pull`'s session and payload normalization.
pub(super) fn pull_command<'a>(
    snapshot: &'a SessionSnapshot,
    data: &'a Value,
) -> Result<PullCommand<'a>, Value> {
    let device = &snapshot.device;
    let runtime_device_id = device.device_id.as_deref().unwrap_or("");
    let execution_target_id = device.execution_target_id.as_deref().unwrap_or("");
    let runtime_instance_id = device.runtime_instance_id.as_deref().unwrap_or("");
    if snapshot.user_id == 0
        || runtime_device_id.is_empty()
        || execution_target_id.is_empty()
        || runtime_instance_id.is_empty()
    {
        return Err(json!({"success": false, "error": "Device is not registered"}));
    }
    let environment = match device.device_type {
        Some(DeviceType::Cloud | DeviceType::Remote) => "cloud",
        _ => "local",
    };
    let runner_catalog = data
        .as_object()
        .and_then(|object| object.get("runner_catalog"))
        .filter(|value| !value.is_null());
    Ok(PullCommand {
        owner_user_id: snapshot.user_id,
        runtime_device_id,
        execution_target_id,
        runtime_instance_id,
        environment,
        runner_catalog,
        dispatch_protocol_version: data["dispatch_protocol_version"].as_u64().unwrap_or(1),
        device_model_auth: data["device_model_auth"] == true,
        resume_activity: None,
    })
}

async fn pull_execution(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &dyn ErpProvider,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    command: &PullCommand<'_>,
) -> anyhow::Result<Value> {
    let catalog_runner = if let Some(catalog) = command.runner_catalog {
        let Some(normalized) = runner_catalog::normalize(catalog) else {
            return Ok(json!({"success": false, "error": "Invalid runner capability report"}));
        };
        match save_catalog(lookup.mysql, command, &normalized).await? {
            CatalogOutcome::Unchanged(runner) => Some(runner),
            CatalogOutcome::Saved => None,
            CatalogOutcome::NotAuthorized => {
                return Ok(json!({"success": false, "error": "Runner is no longer authorized"}));
            }
        }
    } else {
        None
    };

    let key = lock_key(command.owner_user_id, command.runtime_instance_id);
    let mut ack = match acquire_lock(lookup.redis, &key).await {
        PullLock::Busy => Ok(json!({"success": true, "task": null})),
        lock => {
            let result = claim_execution(
                lookup,
                auth_config,
                erp,
                issue_im_recipient,
                command,
                catalog_runner,
            )
            .await;
            if let PullLock::Owned(token) = lock {
                release_lock(lookup.redis, &key, &token).await;
            }
            result
        }
    }?;
    ack["workspace_cleanup_intents"] = Value::Array(
        pull_due(
            lookup.mysql,
            command.owner_user_id,
            command.runtime_device_id,
        )
        .await?,
    );
    Ok(ack)
}

fn supports_dispatch(command: &PullCommand<'_>, intent: &Value) -> bool {
    intent["origin_context"]["dispatch_protocol_version"]
        .as_u64()
        .unwrap_or(1)
        <= command.dispatch_protocol_version
}

/// `_claim_execution`: redeliver an unconfirmed claim, otherwise claim the
/// next eligible queued run.
async fn claim_execution(
    mut lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &dyn ErpProvider,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    command: &PullCommand<'_>,
    catalog_runner: Option<(DeviceKindRow, bool)>,
) -> anyhow::Result<Value> {
    if let Some(reserved) = unconfirmed_claim(lookup.mysql, command).await?
        && supports_dispatch(command, &reserved.intent())
    {
        let Some(mut prepared) = claim::redelivery_preparation(&reserved, None) else {
            return Ok(json!({
                "success": false, "task": null, "error": "Claimed execution has no Runtime task identity"
            }));
        };
        if claim::renew_redelivery(lookup, command, &reserved).await?
            && workday::eligible(lookup.mysql, lookup.redis, issue_im_recipient, &reserved).await?
        {
            let payload = super::device_pull_payload::compile_request(
                lookup,
                auth_config,
                erp,
                command,
                &reserved,
                &mut prepared,
            )
            .await?;
            return Ok(delivery(reserved.id, &prepared.runtime_task_id, payload));
        }
    }
    let redis = lookup.redis;
    let indexed_route = if let Some(id) =
        crate::device_identity::record_id_from_route(command.execution_target_id)
    {
        let window = crate::background_jobs::robot::ready::window(
            redis,
            id,
            command.environment,
            command.dispatch_protocol_version,
        )
        .await?;
        if window.is_empty() {
            tracing::debug!(
                device_id = id,
                protocol = command.dispatch_protocol_version,
                "Runtime pull found no ready executions"
            );
            return Ok(json!({"success": true, "task": null}));
        }
        Some(window)
    } else {
        None
    };
    // Reuse this pull's unchanged primary snapshot for selection only.
    // Reservation still checks authority inside its own transaction.
    let runner = match catalog_runner {
        Some(runner) => Some(runner),
        None => session_runner(&mut lookup.mysql, command).await?,
    };
    let Some((runner, group)) = runner.as_ref() else {
        tracing::debug!("Runtime pull has no authorized runner");
        return Ok(json!({"success": true, "task": null}));
    };
    let window = match indexed_route {
        Some(window) => window,
        None => {
            crate::background_jobs::robot::ready::window(
                redis,
                runner.id,
                command.environment,
                command.dispatch_protocol_version,
            )
            .await?
        }
    };
    let identities = crate::device_identity::device_identity_ids(runner);
    let mut queued = claim::indexed_rows(lookup.mysql, &window).await?;
    queued.retain(|candidate| {
        let row = &candidate.execution;
        let target_matches = row.execution_device_id.is_empty()
            || (row.execution_environment == command.environment
                && identities.contains(&row.execution_device_id));
        let matches = target_matches && {
            let intent = row.intent();
            let routing = &runtime_selection(&intent)["runner_routing"];
            (!*group || routing["project_device_offer"].is_string())
                && (row.executor_owner_user_id == command.owner_user_id || routing.is_object())
                && supports_dispatch(command, &intent)
        };
        if !matches {
            tracing::debug!(
                execution_id = row.id,
                device_id = runner.id,
                protocol = command.dispatch_protocol_version,
                "Runtime pull target or protocol mismatch"
            );
        }
        matches
    });
    let candidate = claim::select_claimable(
        lookup,
        auth_config,
        issue_im_recipient,
        command.owner_user_id,
        command.execution_target_id,
        Some(runner),
        queued,
        claim::CandidateSource::ReadyIndex,
    )
    .await?;
    // Everything before the selected candidate was rejected or became stale.
    // Retire those entries from this generation so later pulls make progress.
    let rejected: Vec<_> = window
        .executions()
        .map(|(id, _)| id)
        .take_while(|id| candidate.as_ref().is_none_or(|(row, _)| row.id != *id))
        .collect();
    window.discard(redis, &rejected).await;
    let Some((candidate, coordinator)) = candidate else {
        return Ok(json!({"success": true, "task": null}));
    };
    if let Some(mut prepared) =
        claim::prepare_candidate(lookup, &candidate, coordinator, runner, command).await?
    {
        let payload = match super::device_pull_payload::compile_request(
            lookup,
            auth_config,
            erp,
            command,
            &candidate,
            &mut prepared,
        )
        .await
        {
            Ok(payload) => payload,
            Err(error) if crate::background_jobs::robot::authority::infrastructure(&error) => {
                return Err(error);
            }
            Err(error) => {
                tracing::warn!(execution_id = candidate.id, %error, "queued Runtime preflight failed");
                let detail = error
                    .downcast_ref::<crate::background_jobs::project::runtime_rpc::IncompleteCloudModelIdentity>()
                    .map(ToString::to_string)
                    .unwrap_or_else(|| "Execution configuration is unavailable".to_owned());
                crate::background_jobs::robot::fail_preparation(
                    lookup.mysql,
                    lookup.redis,
                    issue_im_recipient,
                    &candidate,
                    &detail,
                )
                .await?;
                window.discard(redis, &[candidate.id]).await;
                return Ok(json!({"success": false, "error": detail, "task": null}));
            }
        };
        let identity = identity_from_device(runner);
        let canonical = identity
            .as_ref()
            .map_or(command.execution_target_id, |identity| {
                identity.runtime_device_id.as_str()
            });
        if claim::reserve(
            lookup,
            issue_im_recipient,
            command,
            &candidate,
            &prepared,
            canonical,
        )
        .await?
        {
            tracing::info!(
                execution_id = candidate.id,
                device = command.runtime_device_id,
                runtime_task_id = prepared.runtime_task_id,
                "Queued Runtime execution claimed"
            );
            window.discard(redis, &[candidate.id]).await;
            return Ok(delivery(candidate.id, &prepared.runtime_task_id, payload));
        }
    } else {
        tracing::info!(
            execution_id = candidate.id,
            device_id = runner.id,
            "Runtime preparation skipped after offer or model change"
        );
    }
    window.discard(redis, &[candidate.id]).await;
    Ok(json!({"success": true, "task": null}))
}

fn delivery(execution_id: i64, runtime_task_id: &str, payload: Value) -> Value {
    let prompt = payload["executionRequest"]["prompt"].as_str();
    json!({"success": true, "task": {
        "execution_id": execution_id, "runtime_task_id": runtime_task_id,
        "payload": payload, "prompt": prompt
    }})
}

/// `_unconfirmed_claim`: work reserved by this Runtime but not acknowledged.
async fn unconfirmed_claim(
    mysql: &MysqlService,
    command: &PullCommand<'_>,
) -> MysqlResult<Option<Execution>> {
    mysql
        .fetch_optional(
            format!(
                "SELECT {} \
             FROM loop_item_executions \
             WHERE loop_item_executions.executor_owner_user_id = ? \
             AND loop_item_executions.runtime_device_id = ? \
             AND loop_item_executions.runtime_instance_id = ? \
             AND loop_item_executions.execution_environment = ? \
             AND loop_item_executions.status = 'claimed' \
             AND (loop_item_executions.start_requested_at IS NULL \
                  OR loop_item_executions.start_requested_at IN \
                     ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) \
             ORDER BY loop_item_executions.claimed_at ASC, loop_item_executions.id ASC \
             LIMIT 1",
                claim::QUEUE_EXECUTION_COLUMNS
            ),
            (
                command.owner_user_id,
                command.runtime_device_id,
                command.runtime_instance_id,
                command.environment,
            ),
        )
        .await
}

// A capability report identifies the connected Runtime, not an agent grant.
// Only the registered owner and instance can report a group device. Execution
// still requires the specific project offer at selection and under the claim lock.
async fn session_runner(
    query: &mut impl brz_mysql::MysqlExecutor,
    command: &PullCommand<'_>,
) -> MysqlResult<Option<(DeviceKindRow, bool)>> {
    let target = command.execution_target_id;
    let owner = command.owner_user_id;
    if let Some(personal) = resolve_owned_device_alias_on(query, owner, target).await? {
        return Ok(Some((personal, false)));
    }
    let id = crate::device_identity::record_id_from_route(target);
    let key = if id.is_some() { "d.id=?" } else { "d.name=?" };
    let rows: Vec<DeviceKindRow> = query
        .fetch_all(
            format!(
                "SELECT d.id AS kinds_id,d.name AS kinds_name,d.json AS kinds_json
        FROM kinds d JOIN namespace n ON n.name=d.namespace AND n.is_active=TRUE
        AND BINARY n.name=BINARY d.namespace AND BINARY n.level='group'
        WHERE {key} AND d.user_id=? AND d.kind='Device' AND d.is_active=TRUE
        AND d.namespace<>'default' AND d.namespace NOT LIKE 'projects/%'
        AND JSON_EXTRACT(d.json,'$.spec.workspaceOwnerId') IS NULL
        AND BINARY JSON_UNQUOTE(JSON_EXTRACT(d.json,'$.spec.runtimeInstanceId'))=BINARY ?
        LIMIT 2"
            ),
            (
                id.map_or_else(|| target.to_owned(), |id| id.to_string()),
                owner,
                command.runtime_instance_id,
            ),
        )
        .await?;
    let [runner] = rows.as_slice() else {
        return Ok(None);
    };
    Ok(identity_from_device(runner)
        .filter(|route| {
            route.logical_device_id == target
                && route.runtime_device_id == command.runtime_device_id
        })
        .map(|_| (runner.clone(), true)))
}

enum CatalogOutcome {
    Unchanged((DeviceKindRow, bool)),
    Saved,
    NotAuthorized,
}

#[derive(FromMysqlRow)]
struct KindsJsonRow {
    #[mysql(rename = "json")]
    kinds_json: Value,
}

/// Resolve on the primary: replica lag could hide a changed report or revocation.
/// An identical report needs no write. Claims independently recheck authority.
async fn save_catalog(
    mysql: &MysqlService,
    command: &PullCommand<'_>,
    normalized: &Value,
) -> MysqlResult<CatalogOutcome> {
    mysql
        .with_transaction(async |transaction| {
            let mut transaction = transaction;
            let Some((device, group)) = session_runner(&mut transaction, command).await? else {
                return Ok(CatalogOutcome::NotAuthorized);
            };
            if device.json["spec"].get("runnerCatalog") == Some(normalized) {
                return Ok(CatalogOutcome::Unchanged((device, group)));
            }
            // Merge only into the locked current row to preserve concurrent heartbeats.
            let refreshed: Option<KindsJsonRow> = transaction
                .fetch_optional(
                    "SELECT kinds.json \
                     FROM kinds \
                     WHERE kinds.id = ? AND kinds.user_id=? AND kinds.kind='Device' AND kinds.is_active=TRUE \
                     AND (kinds.namespace='default' OR BINARY JSON_UNQUOTE(JSON_EXTRACT(kinds.json,'$.spec.runtimeInstanceId'))=BINARY ?) FOR UPDATE",
                    (device.id, command.owner_user_id, command.runtime_instance_id),
                )
                .await?;
            let Some(refreshed) = refreshed else {
                return Ok(CatalogOutcome::NotAuthorized);
            };
            let mut payload = match refreshed.kinds_json {
                Value::Object(values) => values,
                _ => Map::new(),
            };
            let mut spec = match payload.remove("spec") {
                Some(Value::Object(values)) => values,
                _ => Map::new(),
            };
            if spec.get("runnerCatalog") == Some(normalized) {
                return Ok(CatalogOutcome::Saved);
            }
            spec.insert("runnerCatalog".to_owned(), normalized.clone());
            payload.insert("spec".to_owned(), Value::Object(spec));
            transaction
                .execute(
                    "UPDATE kinds SET json=? WHERE kinds.id=?",
                    (Value::Object(payload).to_string(), device.id),
                )
                .await?;
            Ok(CatalogOutcome::Saved)
        })
        .await
}

/// `pull_due`: due or cancelled cleanup intents addressed to this Runtime.
async fn pull_due(
    mysql: &MysqlService,
    owner_user_id: i64,
    runtime_device_id: &str,
) -> MysqlResult<Vec<Value>> {
    let rows: Vec<CleanupIntentRow> = mysql
        .fetch_all(
            "SELECT id, loop_item_id, status, version, metadata, due_at \
                 FROM loop_items \
                 WHERE loop_items.task_user_id = ? \
                 AND loop_items.device_id = ? \
                 AND loop_items.status IN ('pending', 'executing', 'cancelled') \
                 AND loop_items.resource_type IN ('workspace_cleanup') \
                 AND (loop_items.status = 'cancelled' OR loop_items.due_at IS NOT NULL) \
                 ORDER BY loop_items.updated_at ASC, loop_items.id ASC",
            (owner_user_id, runtime_device_id),
        )
        .await?;
    // Include intents that became due while the query was running.
    let now = Utc::now().naive_utc();
    Ok(rows
        .iter()
        .filter_map(|row| cleanup_intent(row, now))
        .collect())
}

#[derive(FromMysqlRow)]
struct CleanupIntentRow {
    id: String,
    loop_item_id: String,
    status: String,
    version: i64,
    metadata: Value,
    due_at: Option<NaiveDateTime>,
}

/// `pull_due`'s per-row projection; due time and cancellation decide whether a
/// pending/executing intent is visible.
fn cleanup_intent(row: &CleanupIntentRow, now: NaiveDateTime) -> Option<Value> {
    if matches!(row.status.as_str(), "pending" | "executing") {
        let due_at = row.due_at?;
        if due_at > now {
            return None;
        }
    }
    let runtime_task_ids = row
        .metadata
        .get("runtime_task_ids")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .map(python_str)
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Some(json!({
        "intent_id": row.id,
        "issue_id": row.loop_item_id,
        "issue_version": row.version,
        "action": if row.status == "cancelled" { "retain" } else { "release" },
        "runtime_task_ids": runtime_task_ids,
    }))
}

/// `distributed_lock`'s complete key: `wegent:lock:{lock_name}`.
fn lock_key(owner_user_id: i64, runtime_instance_id: &str) -> String {
    format!("wegent:lock:robot_exec:{owner_user_id}:runtime:{runtime_instance_id}")
}

enum PullLock {
    Busy,
    Unavailable,
    Owned(String),
}

/// Redis is advisory. The database still arbitrates ownership when it is unavailable.
async fn acquire_lock(optional_redis: Option<&RedisService>, key: &str) -> PullLock {
    let Some(redis) = optional_redis else {
        return PullLock::Unavailable;
    };
    let token = crate::device_identity_lock::lock_token();
    let options = SetOptions::default()
        .with_expiration(SetExpiration::Seconds(DEVICE_PULL_LOCK_SECONDS))
        .if_absent();
    match redis.set_with(key, token.as_str(), options).await {
        Ok(true) => PullLock::Owned(token),
        Ok(false) => PullLock::Busy,
        Err(error) => {
            tracing::warn!(%error, "robot execution lock acquisition failed; proceeding");
            PullLock::Unavailable
        }
    }
}

async fn release_lock(optional_redis: Option<&RedisService>, key: &str, token: &str) {
    let Some(redis) = optional_redis else {
        return;
    };
    // A long preflight may outlive the TTL. Release only our own lease.
    let released: Result<i64, _> = redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
        [key], [token],
    ).await;
    if let Err(error) = released {
        tracing::warn!(%error, "robot execution lock release failed");
    }
}

#[cfg(test)]
pub(crate) use tests::verify_catalog_during_heartbeat;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::socketio::session::DeviceSessionState;

    fn snapshot(state: DeviceSessionState) -> SessionSnapshot {
        SessionSnapshot {
            user_id: 167,
            user_name: "tester".into(),
            auth_type: "jwt",
            client_ip: None,
            device: state,
        }
    }

    fn registered(device_type: DeviceType) -> DeviceSessionState {
        let mut state = DeviceSessionState::default();
        state.device_id = Some("app-record-271206".into());
        state.reported_device_id = Some("local-device".into());
        state.logical_device_id = Some("app-record-271206".into());
        state.runtime_instance_id = Some("runtime-ebd1102bbcde088793edb840".into());
        state.device_type = Some(device_type);
        state.execution_target_id = Some("app-record-271206".into());
        state.registered = true;
        state
    }

    pub(crate) async fn verify_catalog_during_heartbeat(mysql: MysqlService) {
        mysql
            .execute(
                "CREATE TABLE kinds (id BIGINT PRIMARY KEY, user_id INT, name TEXT,
                kind VARCHAR(50), namespace VARCHAR(64), is_active BOOL, json JSON) ENGINE=InnoDB",
                (),
            )
            .await
            .unwrap();
        mysql
            .execute(
                "INSERT INTO kinds VALUES (271206,167,'local-device','Device','default',
                TRUE,JSON_OBJECT('spec',JSON_OBJECT('deviceType','app')))",
                (),
            )
            .await
            .unwrap();
        let session = snapshot(registered(DeviceType::App));
        let data = json!({});
        let command = pull_command(&session, &data).unwrap();
        let catalog = runner_catalog::normalize(&json!({"runtimes":["codex"]})).unwrap();
        assert!(matches!(
            save_catalog(&mysql, &command, &catalog).await.unwrap(),
            CatalogOutcome::Saved
        ));
        mysql
            .with_transaction(async |tx| {
                tx.execute(
                    "UPDATE kinds SET json=JSON_SET(json,'$.status',JSON_OBJECT('lastSeenAt',1))
                     WHERE id=271206",
                    (),
                )
                .await?;
                let result = tokio::time::timeout(
                    std::time::Duration::from_secs(2),
                    save_catalog(&mysql, &command, &catalog),
                )
                .await
                .expect("unchanged report waited for the heartbeat lock")?;
                let CatalogOutcome::Unchanged((runner, false)) = result else {
                    panic!("expected the unchanged personal runner for this pull");
                };
                assert_eq!(runner.id, 271206);
                assert_eq!(runner.json["spec"]["runnerCatalog"], catalog);
                Ok(())
            })
            .await
            .unwrap();
    }

    #[test]
    fn an_unregistered_session_reports_the_source_ack() {
        let snapshot = snapshot(DeviceSessionState::default());
        let data = json!({});
        let ack = pull_command(&snapshot, &data)
            .expect_err("missing session identity is a business error");
        assert_eq!(
            ack,
            json!({"success": false, "error": "Device is not registered"})
        );
    }

    #[test]
    fn app_and_local_sessions_pull_local_work() {
        for device_type in [DeviceType::App, DeviceType::Local] {
            let snapshot = snapshot(registered(device_type));
            let data = json!({});
            let command = pull_command(&snapshot, &data).expect("registered session");
            assert_eq!(command.environment, "local");
            assert_eq!(command.runtime_device_id, "app-record-271206");
            assert_eq!(command.execution_target_id, "app-record-271206");
        }
    }

    #[test]
    fn cloud_and_remote_sessions_pull_cloud_work() {
        for device_type in [DeviceType::Cloud, DeviceType::Remote] {
            let snapshot = snapshot(registered(device_type));
            let data = json!({});
            let command = pull_command(&snapshot, &data).expect("registered session");
            assert_eq!(command.environment, "cloud");
        }
    }

    #[test]
    fn dispatch_v2_does_not_require_device_model_auth() {
        let snapshot = snapshot(registered(DeviceType::Cloud));
        let intent = json!({"origin_context":{"dispatch_protocol_version":2}});
        let mut data = json!({"dispatch_protocol_version":2,"runner_catalog":{"runtimes":["codex"],"models":[]}});
        let legacy = pull_command(&snapshot, &data).unwrap();
        assert!(supports_dispatch(&legacy, &intent));
        assert!(!legacy.device_model_auth);

        data["device_model_auth"] = json!(true);
        let current = pull_command(&snapshot, &data).unwrap();
        assert!(supports_dispatch(&current, &intent));
        assert!(current.device_model_auth);
    }

    #[test]
    fn the_pull_lock_uses_the_source_prefix_and_components() {
        assert_eq!(
            lock_key(167, "runtime-ebd1102bbcde088793edb840"),
            "wegent:lock:robot_exec:167:runtime:runtime-ebd1102bbcde088793edb840"
        );
    }

    #[test]
    fn runner_catalog_is_only_read_from_an_object_payload() {
        let snapshot = snapshot(registered(DeviceType::App));

        let data = json!("not-an-object");
        let command = pull_command(&snapshot, &data).expect("registered session");
        assert!(command.runner_catalog.is_none());

        let catalog = json!({"errors": [], "runtimes": [], "models": []});
        let data = json!({"runner_catalog": catalog});
        let command = pull_command(&snapshot, &data).expect("registered session");
        assert_eq!(command.runner_catalog, Some(&catalog));

        let data = json!({"runner_catalog": null});
        let command = pull_command(&snapshot, &data).expect("registered session");
        assert!(command.runner_catalog.is_none());
    }

    #[test]
    fn cleanup_intents_require_a_due_time_and_include_the_boundary() {
        let now = NaiveDateTime::default();
        let mut row = CleanupIntentRow {
            id: "cleanup-1".into(),
            loop_item_id: "issue-1".into(),
            status: "pending".into(),
            version: 3,
            metadata: json!({"runtime_task_ids": ["task-1", "", 7]}),
            due_at: None,
        };
        for status in ["pending", "executing"] {
            row.status = status.into();
            row.due_at = None;
            assert!(cleanup_intent(&row, now).is_none());
            row.due_at = Some(now);
            assert!(cleanup_intent(&row, now - chrono::Duration::seconds(1)).is_none());
            assert_eq!(cleanup_intent(&row, now).unwrap()["action"], "release");
        }
    }

    #[test]
    fn cleanup_intents_project_the_source_fields() {
        let now = NaiveDateTime::default();
        let row = CleanupIntentRow {
            id: "cleanup-1".into(),
            loop_item_id: "issue-1".into(),
            status: "executing".into(),
            version: 3,
            metadata: json!({"runtime_task_ids": ["task-1", "", 7]}),
            due_at: Some(now - chrono::Duration::seconds(30)),
        };
        assert_eq!(
            cleanup_intent(&row, now).expect("due intent"),
            json!({
                "intent_id": "cleanup-1",
                "issue_id": "issue-1",
                "issue_version": 3,
                "action": "release",
                "runtime_task_ids": ["task-1", "7"],
            })
        );
        let cancelled = CleanupIntentRow {
            status: "cancelled".into(),
            due_at: None,
            ..row
        };
        assert_eq!(
            cleanup_intent(&cancelled, now).expect("cancelled intent")["action"],
            json!("retain")
        );
    }

    #[test]
    fn cleanup_intents_without_task_ids_report_an_empty_list() {
        let now = NaiveDateTime::default();
        let row = CleanupIntentRow {
            id: "cleanup-1".into(),
            loop_item_id: "issue-1".into(),
            status: "cancelled".into(),
            version: 1,
            metadata: json!(null),
            due_at: None,
        };
        assert_eq!(
            cleanup_intent(&row, now).expect("cancelled intent")["runtime_task_ids"],
            json!([])
        );
    }

    #[test]
    fn the_no_work_ack_matches_the_source_shape() {
        let mut ack = json!({"success": true, "task": null});
        ack["workspace_cleanup_intents"] = Value::Array(Vec::new());
        assert_eq!(
            ack,
            json!({"success": true, "task": null, "workspace_cleanup_intents": []})
        );
    }
}

#[cfg(test)]
#[path = "device_pull_mysql_tests.rs"]
mod mysql_tests;
#[cfg(test)]
pub(crate) use mysql_tests::verify_candidate_selection;

/// Recompile only the scoped manager callback and model settings for the same active dispatch.
pub(crate) async fn resume_profiles(
    lookup: ResourceLookup<'_>,
    auth_config: &AuthConfig,
    erp: &dyn ErpProvider,
    row: &Execution,
    renewed_claim: Option<i64>,
) -> anyhow::Result<Value> {
    anyhow::ensure!(
        !row.execution_device_id.is_empty()
            && crate::background_jobs::robot::authority::authorized(
                lookup,
                &auth_config.jwt_key,
                row
            )
            .await?,
        "Inactive execution"
    );
    let mut prepared = claim::redelivery_preparation(row, renewed_claim)
        .ok_or_else(|| anyhow::anyhow!("Unbound execution"))?;
    let command = PullCommand {
        owner_user_id: row.executor_owner_user_id,
        runtime_device_id: &row.runtime_device_id,
        execution_target_id: &row.execution_device_id,
        runtime_instance_id: "",
        environment: if row.execution_environment == "cloud" {
            "cloud"
        } else {
            "local"
        },
        runner_catalog: None,
        dispatch_protocol_version: 2,
        device_model_auth: false,
        resume_activity: None,
    };
    let payload = super::device_pull_payload::compile_request(
        lookup,
        auth_config,
        erp,
        &command,
        row,
        &mut prepared,
    )
    .await?;
    let manager = &payload["managerRuntimeRequest"];
    let request = &manager["executionRequest"];
    // The transport session belongs to the device. The scoped callback must
    // keep the same principal and reservation used for the initial turn.
    let owner = row.executor_owner_user_id;
    let actor =
        crate::background_jobs::project::runtime_rpc::dispatch_actor(row, &prepared.intent, owner);
    anyhow::ensure!(
        request["auth_token"].is_string()
            && request["user_id"] == actor
            && actor > 0
            && (actor == owner
                || (prepared.intent["origin_context"]["dispatch_protocol_version"] == 2
                    && prepared.intent["origin_context"]["dispatch_role"] == "manager"
                    && prepared.intent["shared_task_claim"]
                        .as_i64()
                        .is_some_and(|claim| claim > 0))),
        "Manager profile unavailable"
    );
    Ok(
        json!({"manager_callback_token":request["auth_token"],"manager_runtime_auth_token":request["runtime_auth_token"],"manager_model_config":request["model_config"],"manager_model_selection":manager["modelSelection"],"member_runtime_profiles":payload["memberRuntimeProfiles"]}),
    )
}
