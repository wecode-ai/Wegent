// SPDX-License-Identifier: Apache-2.0

mod client;
mod directory;
#[cfg(test)]
pub(crate) use directory::verify_directory;
mod protocol;

use crate::config::AuthConfig;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use brz_redis::RedisService;
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};

use super::{AGENT_KIND, INVOCATION_KIND, database, hook, queue, registration};
use crate::auth::SessionUser;
use crate::background_jobs::project::store::{self, DATABASE_NOW_SQL, Node};
use crate::http_compat::FastApiError;
use crate::socketio::project_chat_messages::{self as messages, MessageRow};
use client::Endpoint;
pub(super) use client::Registration;
use protocol::{Operation, Phase, Update};

// A response belongs to exactly one local invocation. Remote IDs are never
// accepted from the composer, even if multiple services use the same ID.
pub(crate) async fn resume(
    tx: &mut impl MysqlTransaction,
    bound: &MessageRow,
    trigger: &MessageRow,
    actor: i64,
) -> MysqlResult<Option<i64>> {
    let Some(previous) = store::locked(tx, INVOCATION_KIND, &bound.message_id).await? else {
        return Ok(None);
    };
    if previous.cloud_project_id != trigger.project_id
        || previous.task_id != trigger.task_id
        || previous.loop_item_id != bound.agent_id
        || previous.created_by_user_id != actor
        || !matches!(
            previous.status.as_str(),
            "external_a2a_wait" | "external_a2a_done"
        )
    {
        return Ok(None);
    }
    let Ok(agent) = crate::background_jobs::project::authority::agent_on(
        &mut &mut *tx,
        &trigger.project_id,
        &bound.agent_id,
        actor,
        true,
    )
    .await
    else {
        return Ok(None);
    };
    if agent.cloud_project_id != trigger.project_id
        || agent.status != "active"
        || agent.metadata.0["external_transport"] != "a2a"
    {
        return Ok(None);
    }
    let mut link = previous.metadata.0["a2a"].clone();
    if !link.is_object() {
        return Ok(None);
    }
    if previous.status == "external_a2a_wait" {
        tx.execute("UPDATE loop_items SET status='external_finished',metadata=JSON_REMOVE(metadata,'$.a2a') WHERE id=?",(bound.message_id.as_str(),)).await?;
        let mut metadata = bound.metadata();
        metadata["run_status"] = json!("completed");
        metadata["a2a"]["continued"] = json!(true);
        super::protocol::advance_revision(&mut metadata);
        tx.execute(
            "UPDATE project_chat_messages SET status='completed',metadata=? WHERE id=?",
            (Json(metadata), bound.id),
        )
        .await?;
    } else {
        if !link["contextId"].is_string() {
            return Ok(None);
        }
        link = json!({"contextId":link["contextId"]});
    }
    queue::enqueue_with_context(tx, &agent, trigger, actor, Some(link))
        .await
        .map(Some)
}

#[brz_http_server::post(
    "/api/v1/cloud-projects/:project_id/external-agents/:agent_id/invocations/:invocation_id/cancel",
    api_log = false
)]
async fn cancel(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    project_id: i64,
    agent_id: &str,
    invocation_id: &str,
) -> Result<Value, FastApiError> {
    let unavailable = || {
        FastApiError::detail(
            StatusCode::CONFLICT,
            "A2A task is unavailable or already finished",
        )
    };
    let invocation = store::get(mysql, INVOCATION_KIND, invocation_id)
        .await
        .map_err(database)?
        .ok_or_else(unavailable)?;
    if invocation.cloud_project_id != project_id.to_string()
        || invocation.loop_item_id != agent_id
        || invocation.created_by_user_id != i64::from(user.0.id)
        || !invocation.metadata.0["a2a"]["taskId"].is_string()
    {
        return Err(unavailable());
    }
    let config = store::get(mysql, AGENT_KIND, &registration::config_id(agent_id))
        .await
        .map_err(database)?
        .ok_or_else(unavailable)?;
    if !queue::scope_active(mysql, &invocation, &config).await {
        return Err(unavailable());
    }
    if invocation.metadata.0["operation"] == "cancel" {
        return Ok(json!({"requested":true}));
    }
    let result = mysql
        .execute(
            "UPDATE loop_items SET status='external_a2a', due_at=NULL, version=version+1,
           metadata=JSON_REMOVE(JSON_SET(metadata,'$.operation','cancel'),'$.deliveryId')
         WHERE id=? AND resource_type='external_invocation' AND version=?
           AND status IN ('external_a2a','external_a2a_wait')",
            (invocation_id, invocation.version),
        )
        .await
        .map_err(database)?;
    if result.rows_affected != 1 {
        return Err(unavailable());
    }
    Ok(json!({"requested":true}))
}

pub(super) async fn dispatch(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    cursor: &queue::Cursor,
) -> MysqlResult<()> {
    let ids = cursor.ready::<8>(mysql, "external_a2a").await?;
    stream::iter(
        ids.into_iter()
            .map(|id| async move { deliver(mysql, redis, auth_config, &id).await }),
    )
    .buffer_unordered(4)
    // Never drop another in-flight SendMessage on a sibling database error.
    // The peer may already have accepted it and a replay would be unsafe.
    .fold(Ok(()), |result, next| std::future::ready(result.and(next)))
    .await
}

async fn claim_on(
    tx: &mut impl MysqlTransaction,
    id: &str,
    lease: &str,
) -> MysqlResult<Option<Node>> {
    // On a lost response, only a read is safe. A new SendMessage could
    // create a second remote task on peers without deduplication.
    let Some(mut invocation) = store::locked(tx, INVOCATION_KIND, id).await? else {
        return Ok(None);
    };
    let result = tx
        .execute(
            format!(
                "UPDATE loop_items SET due_at=({DATABASE_NOW_SQL})+INTERVAL 30 SECOND,
            version=version+1,metadata=JSON_SET(metadata,'$.deliveryId',?,'$.operation','get')
            WHERE id=? AND status='external_a2a'
            AND (due_at IS NULL OR due_at<=({DATABASE_NOW_SQL}))"
            ),
            (lease, id),
        )
        .await?;
    invocation.version += 1;
    Ok((result.rows_affected == 1).then_some(invocation))
}

async fn deliver(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    id: &str,
) -> MysqlResult<()> {
    let lease = messages::uuid4();
    let claim = mysql
        .with_transaction(async |tx| claim_on(tx, id, &lease).await)
        .await?;
    let Some(invocation) = claim else {
        return Ok(());
    };
    let config = store::get(
        mysql,
        AGENT_KIND,
        &registration::config_id(&invocation.loop_item_id),
    )
    .await?;
    let Some(config) = config else {
        return queue::fail(mysql, redis, id, &lease, "Agent unavailable").await;
    };
    if !queue::scope_active(mysql, &invocation, &config).await {
        return queue::fail(
            mysql,
            redis,
            id,
            &lease,
            "The project or issue grant has changed",
        )
        .await;
    }
    let previous = &invocation.metadata.0["a2a"];
    let op = match invocation.metadata.0["operation"].as_str() {
        Some("cancel") => Operation::Cancel,
        Some("get") => Operation::Get,
        _ => Operation::Send,
    };
    if op == Operation::Get && !previous["taskId"].is_string() {
        return queue::fail(
            mysql,
            redis,
            id,
            &lease,
            "A2A delivery status unknown. Verify with the service before sending again.",
        )
        .await;
    }
    let endpoint = config.metadata.0["a2a"]
        .as_str()
        .and_then(|encrypted| {
            hook::unprotect(&auth_config.jwt_key, &invocation.loop_item_id, encrypted)
        })
        .and_then(|bytes| serde_json::from_slice::<Endpoint>(&bytes).ok());
    let Some(endpoint) = endpoint else {
        return queue::fail(mysql, redis, id, &lease, "A2A configuration unavailable").await;
    };
    let response = endpoint
        .invoke(
            &registration::allowed_origins(),
            op.request(&lease, id, &invocation.metadata.0),
        )
        .await;
    let Some(update) = response
        .ok()
        .and_then(|v| protocol::decode(op, &lease, previous, &v))
    else {
        // Preserve known task IDs for a bounded recovery via GetTask.
        if previous["taskId"].is_string()
            && invocation.metadata.0["failures"]
                .as_u64()
                .unwrap_or_default()
                < 5
        {
            mysql.execute("UPDATE loop_items SET metadata=JSON_SET(metadata,'$.failures',COALESCE(JSON_EXTRACT(metadata,'$.failures'),0)+1)
             WHERE id=? AND version=? AND status='external_a2a'",(id,invocation.version)).await?;
            return Ok(());
        }
        return queue::fail(
            mysql,
            redis,
            id,
            &lease,
            "A2A status unknown. Verify the task with the service before sending again.",
        )
        .await;
    };
    if !queue::scope_active(mysql, &invocation, &config).await {
        return queue::fail(
            mysql,
            redis,
            id,
            &lease,
            "The project or issue grant has changed",
        )
        .await;
    }
    save(mysql, redis, &invocation, update).await
}

async fn save(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    invocation: &Node,
    update: Update,
) -> MysqlResult<()> {
    let row_id = mysql
        .with_transaction(async |tx| save_on(tx, invocation, &update).await)
        .await?;
    if let Some(row) = row_id {
        queue::publish(mysql, redis, row).await;
    }
    Ok(())
}

async fn save_on(
    tx: &mut impl MysqlTransaction,
    invocation: &Node,
    update: &Update,
) -> MysqlResult<Option<i64>> {
    let status = match update.phase {
        Phase::Active => "external_a2a",
        Phase::Waiting => "external_a2a_wait",
        Phase::Finished => "external_a2a_done",
    };
    let metadata = json!({"a2a":update.reference,"operation":"get"});
    let saved = tx
        .execute(
            format!(
                "UPDATE loop_items SET status=?,metadata=?,version=version+1,
         due_at=({DATABASE_NOW_SQL})+INTERVAL 3 SECOND,updated_at=({DATABASE_NOW_SQL})
         WHERE id=? AND version=? AND status='external_a2a'"
            ),
            (
                status,
                Json(metadata),
                invocation.id.as_str(),
                invocation.version,
            ),
        )
        .await?;
    if saved.rows_affected == 0 {
        return Ok(None);
    }
    let Some(message) = queue::lock_message(tx, &invocation.id).await? else {
        return Ok(None);
    };
    let mut data = message.metadata();
    // The Issue only needs presentation state. Keep all remote identifiers
    // inside the authorized invocation, scoped by agent, Issue and actor.
    let reference = json!({"state":update.reference["state"], "actorId":invocation.created_by_user_id.to_string()});
    if data["a2a"] == reference
        && message.content == update.text
        && data["run_status"] == update.status
    {
        return Ok(None);
    }
    data["run_status"] = json!(update.status);
    data["a2a"] = reference;
    super::protocol::advance_revision(&mut data);
    let message_status = if update.phase == Phase::Waiting {
        "pending"
    } else {
        update.status
    };
    tx.execute(
        format!("UPDATE project_chat_messages SET content=?,status=?,metadata=?,updated_at=({DATABASE_NOW_SQL}) WHERE id=?"),
        (update.text.as_str(),message_status,Json(data),message.id)
    ).await?;
    Ok(Some(message.id))
}

#[cfg(test)]
#[test]
fn registered_cancel_action() {
    for (path, method) in [
        (
            "/api/v1/cloud-projects/:project_id/external-agents/:agent_id/invocations/:invocation_id/cancel",
            1 << 5,
        ),
        (
            "/api/v1/cloud-projects/:project_id/external-agents/a2a",
            1 << 1,
        ),
    ] {
        assert!(
            brz_http_server::__private::inventory::iter::<crate::__http_registry_http_apis::Entry>
                .into_iter()
                .flat_map(|entry| (entry.0.routes)())
                .any(|route| route.path == path && route.methods & method != 0)
        );
    }
}

// An interactive delegation uses the registered project binding and principal.
// It must not manufacture an Issue or post a private reply to the project.
pub(crate) async fn recipient(
    mut mysql: &MysqlService,
    auth_config: &AuthConfig,
    actor: i32,
    project: &str,
    agent: &str,
) -> Result<(String, Endpoint), FastApiError> {
    let unavailable = || FastApiError::not_found("A2A binding unavailable");
    let config = store::get(mysql, AGENT_KIND, &registration::config_id(agent))
        .await
        .map_err(database)?
        .ok_or_else(unavailable)?;
    if config.cloud_project_id != project || config.loop_item_id != agent {
        return Err(unavailable());
    }
    let identity = registration::active_agent(mysql, &config, i64::from(actor))
        .await
        .ok_or_else(unavailable)?;
    if identity.metadata.0["external_transport"] != "a2a" {
        return Err(unavailable());
    }
    crate::background_jobs::project::authority::execution_access_on(
        &mut mysql,
        &config.cloud_project_id,
        actor.into(),
    )
    .await
    .map_err(|_| unavailable())?;
    let endpoint = config.metadata.0["a2a"]
        .as_str()
        .and_then(|encrypted| registered_endpoint(auth_config, agent, encrypted))
        .ok_or_else(unavailable)?;
    Ok((identity.name, endpoint))
}

fn registered_endpoint(auth_config: &AuthConfig, agent: &str, encrypted: &str) -> Option<Endpoint> {
    let bytes = hook::unprotect(&auth_config.jwt_key, agent, encrypted)?;
    serde_json::from_slice(&bytes).ok()
}

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub(crate) async fn send_direct<F: std::future::Future<Output = Result<(), FastApiError>>>(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    actor: i32,
    project: &str,
    agent: &str,
    input: &str,
    invocation: &str,
    active: impl Fn() -> F,
) -> Result<String, FastApiError> {
    let failed = || FastApiError::detail(StatusCode::BAD_GATEWAY, "External A2A execution failed");
    let mut metadata = json!({"input":input});
    let mut operation = Operation::Send;
    let mut delay = 2;
    loop {
        let (_, endpoint) = recipient(mysql, auth_config, actor, project, agent).await?;
        if active().await.is_err() {
            if operation == Operation::Send {
                return Err(failed());
            }
            operation = Operation::Cancel;
        }
        let id = messages::uuid4();
        let response = endpoint
            .invoke(
                &registration::allowed_origins(),
                operation.request(&id, invocation, &metadata),
            )
            .await
            .map_err(|_| failed())?;
        if operation == Operation::Cancel {
            return Err(failed());
        }
        let update =
            protocol::decode(operation, &id, &metadata["a2a"], &response).ok_or_else(failed)?;
        match update.phase {
            Phase::Finished if update.status == "completed" => return Ok(update.text),
            Phase::Active => {
                metadata["a2a"] = update.reference;
                operation = Operation::Get;
                tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
                delay = (delay * 2).min(10);
            }
            _ => return Err(failed()),
        }
    }
}
