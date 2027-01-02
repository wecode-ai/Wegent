// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A business decision may precede completion of the native model turn.
//! Only an already opened manager turn can finish that decision.

use super::*;
use crate::{
    background_jobs::project::runtime_rpc,
    config::AuthConfig,
    permissions::ResourceLookup,
    socketio::{device_manager_refresh, device_pull::pull_command, session::SessionSnapshot},
};
use brz_redis::{Redis, RedisService, SetExpiration, SetOptions};
use serde_json::json;
use wegent_identity::runtime_model_auth::DeviceTurn;

pub(in crate::socketio) async fn turn(
    lookup: ResourceLookup<'_>,
    auth: &AuthConfig,
    session: &SessionSnapshot,
    socket: &str,
    data: &Value,
) -> Value {
    let denied = json!({"success":false,"code":"permission_denied"});
    let Ok(cmd) = pull_command(session, data) else {
        return denied;
    };
    let params = &data["params"];
    let Some(mut binding) = params["scope"]
        .as_str()
        .and_then(|s| DeviceModelBinding::verify_scope(auth, s))
    else {
        return denied;
    };
    let run = &mut binding.execution;
    if session.auth_type != "api_key"
        || data["device_id"] != cmd.runtime_device_id
        || run.device != cmd.runtime_device_id
        || run.owner != cmd.owner_user_id
    {
        return denied;
    }
    let Some(redis) = lookup.redis else {
        return denied;
    };
    if let Some(turn) = &run.turn {
        let refresh = match params["action"].as_str() {
            Some("close") => false,
            Some("keep_alive") if run.instance == cmd.runtime_instance_id => true,
            _ => return denied,
        };
        if refresh
            && device_manager_refresh::online(Some(redis), &cmd, socket)
                .await
                .is_err()
        {
            return denied;
        }
        return json!({"success":update(redis, run, turn, refresh).await.unwrap_or(false)});
    }
    if !matches!(params["action"].as_str(), Some("manager" | "personal"))
        || run.instance != cmd.runtime_instance_id
    {
        return denied;
    }
    if let Err(error) = device_manager_refresh::online(lookup.redis, &cmd, socket).await {
        return error;
    }
    let Some(task) = params["task"].as_str() else {
        return denied;
    };
    // Native models do not pass through the cloud gateway. Check the
    // same task constraint before launch without issuing a model grant.
    if params["action"] == "personal" {
        let allowed = lookup
            .mysql
            .with_transaction(async |tx| {
                require(tx, &binding, Purpose::Personal(task))
                    .await
                    .map_err(claim_error)
            })
            .await
            .is_ok();
        return json!({"success": allowed});
    }
    run.turn = Some(DeviceTurn {
        task: task.into(),
        nonce: store::new_uuid(),
    });
    match prepare(lookup, auth, binding).await {
        Ok(result) => result,
        Err(_) => denied,
    }
}

async fn prepare(
    lookup: ResourceLookup<'_>,
    auth: &AuthConfig,
    binding: DeviceModelBinding,
) -> Result<Value> {
    let authorized = lookup
        .mysql
        .with_transaction(
            async |tx| match require(tx, &binding, Purpose::ManagerOpen).await {
                Ok(()) => Ok(true),
                Err(e) if wegent_project_execution::authority::infrastructure(&e) => {
                    Err(claim_error(e))
                }
                Err(_) => Ok(false),
            },
        )
        .await?;
    ensure!(authorized);
    let proof = runtime_rpc::sign(auth, &serde_json::to_value(&binding)?)?;
    let run = &binding.execution;
    open(
        lookup.redis.context("Device offline")?,
        run,
        run.turn.as_ref().context("Missing turn")?,
    )
    .await?;
    Ok(
        json!({"success":true, "scope":format!("{}{proof}", wegent_protocol::collaboration::DEVICE_MODEL_BINDING_PREFIX)}),
    )
}

// Only liveness is cached. No token or permission is cached. Abandoned turns
// disappear even if a runner exits before acknowledging or closing its turn.
const IDLE_SECONDS: u64 = 900;

fn slot(run: &DeviceExecution, turn: &DeviceTurn) -> String {
    groups::coordination_key(
        "model_turn",
        &[&run.project, &run.issue, &run.device, &turn.task, "turn"],
    )
}

pub(in crate::socketio) async fn open(
    redis: &RedisService,
    run: &DeviceExecution,
    turn: &DeviceTurn,
) -> Result<()> {
    let options = SetOptions::default().with_expiration(SetExpiration::Seconds(IDLE_SECONDS));
    ensure!(
        redis
            .set_with(slot(run, turn), turn.nonce.as_str(), options)
            .await?
    );
    Ok(())
}

pub(super) async fn live(
    redis: &RedisService,
    run: &DeviceExecution,
    turn: &DeviceTurn,
) -> Result<bool> {
    // Read from the primary so a completed or superseded turn cannot replay.
    let valid: i64 = redis
        .eval(
            "if redis.call('get',KEYS[1]) == ARGV[1] then return 1 else return 0 end",
            [slot(run, turn)],
            [turn.nonce.as_str()],
        )
        .await?;
    Ok(valid == 1)
}

pub(in crate::socketio) async fn update(
    redis: &RedisService,
    run: &DeviceExecution,
    turn: &DeviceTurn,
    refresh: bool,
) -> Result<bool> {
    let seconds = if refresh { IDLE_SECONDS } else { 0 };
    let matched: i64 = redis.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('expire',KEYS[1],ARGV[2]) else return 0 end",
        [slot(run,turn)], [turn.nonce.as_str(),&seconds.to_string()]).await?;
    Ok(matched == 1)
}

// Completing planning precedes consumption of the result by the native model.
// Only an open turn can finish its own handoff or final decision. The private
// root holds the issue identity in metadata, unlike a public planning activity.
pub(super) async fn finishing(
    tx: &mut MysqlTransactionService,
    run: &DeviceExecution,
    root: i64,
    context: &Value,
) -> Result<bool> {
    let Some(turn) = &run.turn else {
        return Ok(false);
    };
    let dispatch = context["dispatch_id"]
        .as_str()
        .context("Missing dispatch")?;
    let id = groups::coordination_key("issue_coordination", &[&run.project, &run.issue, dispatch]);
    let activity = run
        .resume
        .as_ref()
        .map(|activity| activity.message.as_str());
    let receipt: Option<(i64,)> = tx.fetch_optional(
        format!("SELECT c.id FROM project_chat_messages c
            WHERE c.message_id=? AND c.message_type='coordination' AND {}
            AND EXISTS (SELECT 1 FROM loop_item_executions e
                WHERE e.id=? AND e.cloud_project_id=? AND e.loop_item_id=?
                AND e.executor_owner_user_id=? AND BINARY e.runtime_device_id=?
                AND ((c.status='completed' AND e.status='completed'
                    AND BINARY c.metadata->>'$.final_decision.manager_runtime_task_id'=?)
                OR (c.status='active' AND e.status IN ('claimed','running')
                    AND c.project_id='' AND c.task_id=''
                    AND c.metadata->>'$.project_id'=e.cloud_project_id
                    AND c.metadata->>'$.issue_id'=e.loop_item_id
                    AND BINARY c.metadata->>'$.last_manager_run'=?
                    AND JSON_TYPE(c.metadata->'$.last_batch')='STRING'
                    AND EXISTS (SELECT 1 FROM project_chat_messages a
                        WHERE a.message_id=? AND a.project_id=e.cloud_project_id AND a.task_id=e.loop_item_id
                        AND a.sender_type='agent' AND a.agent_id=e.agent_id AND a.status='completed'
                        AND {} AND BINARY a.runtime_task_id=?
                        AND a.metadata->>'$.activity_type'='manager_execution'
                        AND a.metadata->>'$.run_status'='succeeded' AND BINARY a.metadata->>'$.dispatch_id'=?
                        AND BINARY a.metadata->>'$.runtime_turn_id'=c.metadata->>'$.last_manager_turn'))))",
            store::LIVE, store::LIVE),
        (id, root, run.project.as_str(), run.issue.as_str(), run.owner, run.device.as_str(),
            turn.task.as_str(), turn.task.as_str(), activity, turn.task.as_str(), dispatch),
    ).await?;
    Ok(receipt.is_some())
}
