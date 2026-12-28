// SPDX-License-Identifier: Apache-2.0

use crate::config::AuthConfig;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use brz_http_server::StatusCode;
use brz_mysql::{Json, MysqlResult, MysqlTransaction};
use hmac::Mac;
use serde_json::{Value, json};

use super::hook::Hook;
use super::protocol::{self, ReplyEvent};
use super::registration::{active_agent, allowed_origins, callback_base, config_id};
use super::{AGENT_KIND, INVOCATION_KIND, database, hex, invalid, mac};
use crate::background_jobs::BackgroundJobRegistry;
use crate::background_jobs::project::{
    authority,
    store::{self, DATABASE_NOW_SQL},
};
use crate::http_compat::FastApiError;
use crate::socketio::device_lifecycle::publish_room_event;
use crate::socketio::device_runtime_event::{
    PROJECT_CHAT_CREATED_EVENT, RUNTIME_NAMESPACE, project_chat_room,
};
use crate::socketio::project_chat_messages::{self as messages, InsertMessage, MessageRow};

pub(crate) async fn enqueue(
    tx: &mut impl MysqlTransaction,
    agent: &store::Node,
    trigger: &MessageRow,
    actor: i64,
) -> MysqlResult<i64> {
    enqueue_with_context(tx, agent, trigger, actor, None).await
}
pub(super) async fn enqueue_with_context(
    tx: &mut impl MysqlTransaction,
    agent: &store::Node,
    trigger: &MessageRow,
    actor: i64,
    context: Option<Value>,
) -> MysqlResult<i64> {
    let id = messages::uuid4();
    let status = match agent.metadata.0["external_transport"].as_str() {
        Some("hook") => "external_hook_pending",
        Some("a2a") => "external_a2a",
        _ => "external_worker_pending",
    };
    let mut metadata = json!({"input":trigger.content});
    if let Some(link) = context {
        metadata["a2a"] = link;
    }
    store::insert(
        tx,
        INVOCATION_KIND,
        json!({
            "id": id, "cloud_project_id": trigger.project_id, "loop_item_id": agent.id,
            "task_id": trigger.task_id, "created_by_user_id":actor,
            "status":status,"metadata":metadata,
        }),
    )
    .await?;
    messages::insert_message_on(
        tx,
        &InsertMessage {
            message_id: &id,
            client_message_id: &id,
            project_id: &trigger.project_id,
            task_id: &trigger.task_id,
            sender_type: "agent",
            sender_id: &agent.id,
            sender_name: &agent.title,
            message_type: "text",
            content: "",
            metadata: json!({"externalInvocation":true,"run_status":"pending"}),
            trigger_message_id: &trigger.message_id,
            reply_to_message_id: &trigger.message_id,
            thread_root_message_id: if trigger.thread_root_message_id.is_empty() {
                &trigger.message_id
            } else {
                &trigger.thread_root_message_id
            },
            agent_id: &agent.id,
            runtime_device_id: "",
            runtime_task_id: "",
            runtime_activity_key: "",
            status: "pending",
        },
    )
    .await
}

pub(super) async fn scope_active(
    mysql: &MysqlService,
    invocation: &store::Node,
    config: &store::Node,
) -> bool {
    if config.cloud_project_id != invocation.cloud_project_id
        || config.loop_item_id != invocation.loop_item_id
        || active_agent(mysql, config, invocation.created_by_user_id)
            .await
            .is_none()
    {
        return false;
    }
    let mut query = mysql;
    let Ok(access) = authority::execution_access_on(
        &mut query,
        &invocation.cloud_project_id,
        invocation.created_by_user_id,
    )
    .await
    else {
        return false;
    };
    let Ok(Some(issue)) = store::get(mysql, "task", &invocation.task_id).await else {
        return false;
    };
    authority::require_issue_with_priority_on(
        &mut query,
        &access.project,
        &issue,
        invocation.created_by_user_id,
        access.priority,
    )
    .await
    .is_ok()
        && !matches!(issue.status.as_str(), "archived" | "deleted")
}

pub(super) async fn claim_worker(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    config: &store::Node,
) -> Result<Option<Value>, FastApiError> {
    let claimed = mysql.with_transaction(async |tx| {
        let pending: Option<(String,)> = tx.fetch_optional(
            format!("SELECT id FROM loop_items WHERE loop_item_id=? AND resource_type='external_invocation'
             AND (status='external_worker_pending' OR (status='external_worker_leased' AND due_at < ({DATABASE_NOW_SQL})))
             AND created_at > ({DATABASE_NOW_SQL})-INTERVAL 1 DAY
             ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED"),
            (config.loop_item_id.as_str(),)).await?;
        let Some((id,)) = pending else { return Ok(None) };
        claim_on(tx, &id, false).await
    }).await.map_err(database)?;
    let Some((invocation, delivery)) = claimed else {
        return Ok(None);
    };
    if !scope_active(mysql, &invocation, config).await {
        fail(
            mysql,
            redis,
            &invocation.id,
            &delivery,
            "The project or issue grant has changed",
        )
        .await
        .map_err(database)?;
        return Ok(None);
    }
    Ok(Some(task(&invocation, &delivery)))
}

async fn claim_on(
    tx: &mut impl MysqlTransaction,
    id: &str,
    hook: bool,
) -> MysqlResult<Option<(store::Node, String)>> {
    let Some(invocation) = store::locked(tx, INVOCATION_KIND, id).await? else {
        return Ok(None);
    };
    if hook && invocation.status != "external_hook_pending" {
        return Ok(None);
    }
    let delivery = messages::uuid4();
    tx.execute(
        format!(
            "UPDATE loop_items SET status=?,due_at=({DATABASE_NOW_SQL})+INTERVAL 60 SECOND,
         metadata=JSON_SET(metadata,'$.deliveryId',?) WHERE id=?"
        ),
        (
            if hook {
                "external_hook_sent"
            } else {
                "external_worker_leased"
            },
            delivery.as_str(),
            id,
        ),
    )
    .await?;
    tx.execute(
        "UPDATE project_chat_messages SET content='',status='pending',metadata=JSON_REMOVE(
            JSON_SET(metadata,'$.run_status','pending'),'$.externalReplySequence','$.externalProgress')
         WHERE message_id=?",
        (id,),
    ).await?;
    Ok(Some((invocation, delivery)))
}

fn task(invocation: &store::Node, delivery: &str) -> Value {
    json!({
        "invocationId":invocation.id, "deliveryId":delivery, "projectId":invocation.cloud_project_id,
        "issueId":invocation.task_id, "input":invocation.metadata.0["input"],
    })
}

pub(super) async fn renew(
    mysql: &MysqlService,
    config: &store::Node,
    id: &str,
    delivery: &str,
) -> Result<bool, FastApiError> {
    let execution = mysql
        .execute(
            format!("UPDATE loop_items SET due_at=({DATABASE_NOW_SQL})+INTERVAL 60 SECOND
         WHERE id=? AND resource_type='external_invocation' AND loop_item_id=?
           AND JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.deliveryId'))=?
           AND status='external_worker_leased' AND created_at > ({DATABASE_NOW_SQL})-INTERVAL 1 DAY"),
            (id, config.loop_item_id.as_str(), delivery),
        )
        .await
        .map_err(database)?;
    Ok(execution.rows_affected != 0)
}

pub(super) async fn reply(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    worker: Option<&store::Node>,
    event: ReplyEvent,
) -> Result<Value, FastApiError> {
    let id = &event.invocation_id;
    let invocation = store::get(mysql, INVOCATION_KIND, id)
        .await
        .map_err(database)?
        .ok_or_else(stale)?;
    let config = store::get(mysql, AGENT_KIND, &config_id(&invocation.loop_item_id))
        .await
        .map_err(database)?
        .ok_or_else(stale)?;
    if !match worker {
        Some(worker) => worker.id == config.id,
        None => config.metadata.0["hook"].is_string(),
    } || !scope_active(mysql, &invocation, &config).await
    {
        return Err(stale());
    }
    let outcome = mysql.with_transaction(async |tx| {
        let Some(invocation) = store::locked(tx, INVOCATION_KIND, id).await? else { return Ok(Err(stale())) };
        if invocation.metadata.0["deliveryId"] != event.delivery_id {
            return Ok(Err(stale()));
        }
        let recent: Option<(String,)> = tx.fetch_optional(
            format!("SELECT id FROM loop_items WHERE id=? AND created_at > ({DATABASE_NOW_SQL})-INTERVAL 1 DAY"),
            (id.as_str(),),
        ).await?;
        if recent.is_none() {
            return Ok(Err(stale()));
        }
        let Some(message) = lock_message(tx, id).await? else { return Ok(Err(stale())) };
        let projection = match protocol::apply(&event, &message.content, &message.status, message.metadata()) {
            Ok(Some(value)) => value,
            Ok(None) => return Ok(Ok(Some(message.id))),
            Err(message) => return Ok(Err(invalid(message))),
        };
        let terminal = matches!(projection.status, "completed" | "failed");
        tx.execute(
            format!("UPDATE project_chat_messages SET content=?,status=?,metadata=?,updated_at=({DATABASE_NOW_SQL}) WHERE id=?"),
            (projection.text, projection.status,
             Json(projection.metadata), message.id),
        ).await?;
        if terminal {
            tx.execute("UPDATE loop_items SET status='external_finished',metadata=JSON_REMOVE(metadata,'$.input') WHERE id=?", (id.as_str(),)).await?;
        } else if worker.is_some() {
            tx.execute(format!("UPDATE loop_items SET due_at=({DATABASE_NOW_SQL})+INTERVAL 60 SECOND WHERE id=?"), (id.as_str(),)).await?;
        }
        Ok(Ok(Some(message.id)))
    }).await.map_err(database)??;
    if let Some(row_id) = outcome {
        publish(mysql, redis, row_id).await;
    }
    Ok(json!({"ok":true,"sequence":event.seq}))
}

fn stale() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "The invocation or delivery is no longer available",
    )
}

pub(super) async fn lock_message(
    tx: &mut impl MysqlTransaction,
    id: &str,
) -> MysqlResult<Option<MessageRow>> {
    tx.fetch_optional(
        format!(
            "SELECT {} FROM project_chat_messages WHERE message_id=? AND {} FOR UPDATE",
            messages::MESSAGE_COLUMNS,
            store::LIVE
        ),
        (id,),
    )
    .await
}

pub(crate) async fn publish(mysql: &MysqlService, redis: Option<&RedisService>, row_id: i64) {
    if let Ok(Some(row)) = messages::load_message_by_id(mysql, row_id).await {
        let view = messages::shared_message_payload(&messages::message_view(&row));
        let room = project_chat_room(&row.project_id, Some(&row.task_id));
        crate::socketio::runtime::deliver_local_emit(
            RUNTIME_NAMESPACE,
            PROJECT_CHAT_CREATED_EVENT,
            &room,
            None,
            &view,
        )
        .await;
        publish_room_event(
            redis,
            PROJECT_CHAT_CREATED_EVENT,
            &view,
            RUNTIME_NAMESPACE,
            &room,
        )
        .await;
    }
}

pub(super) async fn fail(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    id: &str,
    delivery: &str,
    reason: &str,
) -> MysqlResult<()> {
    let row_id = mysql.with_transaction(async |tx| {
        let Some(invocation) = store::locked(tx, INVOCATION_KIND, id).await? else { return Ok(None) };
        if invocation.status == "external_finished"
            || invocation.metadata.0["deliveryId"].as_str().unwrap_or_default() != delivery
        {
            return Ok(None);
        }
        tx.execute("UPDATE loop_items SET status='external_finished',metadata=JSON_REMOVE(metadata,'$.input') WHERE id=?", (id,)).await?;
        let Some(message) = lock_message(tx, id).await? else { return Ok(None) };
        tx.execute(
            format!("UPDATE project_chat_messages SET status='failed',message_type='text',metadata=JSON_SET(
             metadata,'$.run_status','failed','$.externalProgress',?,'$.externalReplyRevision',
             CAST(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.externalReplyRevision')),0)+1 AS CHAR)),
             updated_at=({DATABASE_NOW_SQL}) WHERE id=?"),
            (reason, message.id),
        ).await?;
        Ok(Some(message.id))
    }).await?;
    if let Some(row_id) = row_id {
        publish(mysql, redis, row_id).await;
    }
    Ok(())
}

async fn send_hook(
    mysql: &MysqlService,
    auth_config: &AuthConfig,
    invocation: &store::Node,
    delivery: &str,
) -> anyhow::Result<()> {
    use anyhow::{Context, anyhow};
    let config = store::get(mysql, AGENT_KIND, &config_id(&invocation.loop_item_id))
        .await?
        .context("External agent configuration was removed")?;
    if !scope_active(mysql, invocation, &config).await {
        anyhow::bail!("The project or issue grant has changed");
    }
    let encrypted = config.metadata.0["hook"]
        .as_str()
        .context("Hook configuration is missing")?;
    let secret = super::hook::unprotect(&auth_config.jwt_key, &invocation.loop_item_id, encrypted)
        .context("Cannot decrypt Hook configuration")?;
    let hook: Hook = serde_json::from_slice(&secret)?;
    let url = hook
        .validate(&allowed_origins())
        .map_err(|error| anyhow!(error))?;
    let callback = callback_base()
        .context("Callback origin is missing")?
        .join("/api/v1/external-agent-replies")?;
    let mut data = task(invocation, delivery);
    let token = mac(
        &auth_config.jwt_key,
        "external-hook-callback",
        &[&invocation.id, delivery],
    );
    data["callbackUrl"] = json!(callback.as_str());
    data["callbackToken"] = json!(hex(&token.finalize().into_bytes()));
    let body = hook.render(&data).map_err(|error| anyhow!(error))?;
    let client = super::CLIENT
        .as_ref()
        .map_err(|_| anyhow!("External HTTP client unavailable"))?;
    let method = brz_http::Method::from_bytes(hook.method.as_bytes())?;
    let mut request = client
        .request(method, url)?
        .header("content-type", hook.content_type)
        .header("idempotency-key", invocation.id.as_str());
    for (key, value) in hook.headers {
        request = request.header(key, value);
    }
    if !request
        .body(body)
        .send()
        .await
        .map_err(|_| anyhow!("Hook delivery status is unknown"))?
        .status()
        .is_success()
    {
        anyhow::bail!("Hook rejected the request");
    }
    Ok(())
}

const EXPIRED: &str = "External agent did not finish within the delivery window.";
const DELIVERY_JOB: &str = "external_agent_delivery";

// The status index is ordered by primary key within each status. Page before
// checking timestamps so a backlog of unexpired leases cannot cause a full scan.
#[derive(Default)]
pub(super) struct Cursor(Mutex<(String, String)>);

impl Cursor {
    fn position(&self) -> (String, String) {
        self.0.lock().expect("external delivery cursor").clone()
    }

    fn advance(&self, next: Option<(&str, &str)>) {
        *self.0.lock().expect("external delivery cursor") = next
            .map(|(status, id)| (status.to_owned(), id.to_owned()))
            .unwrap_or_default();
    }

    pub(super) async fn ready<const LIMIT: usize>(
        &self,
        mysql: &MysqlService,
        status: &str,
    ) -> MysqlResult<Vec<String>> {
        Ok(self
            .page::<LIMIT>(mysql, status)
            .await?
            .into_iter()
            .filter_map(|(id, ready)| ready.then_some(id))
            .collect())
    }

    async fn page<const LIMIT: usize>(
        &self,
        mysql: &MysqlService,
        status: &str,
    ) -> MysqlResult<Vec<(String, bool)>> {
        let (_, last) = self.position();
        let page: Vec<(String, Option<i64>)> = mysql.fetch_all(
            format!("SELECT id, CASE WHEN resource_type='external_invocation' THEN
                CASE status
                   WHEN 'external_hook_pending' THEN created_at > ({DATABASE_NOW_SQL})-INTERVAL 1 DAY
                   WHEN 'external_finished' THEN created_at <= ({DATABASE_NOW_SQL})-INTERVAL 2 DAY
                   WHEN 'external_a2a' THEN due_at IS NULL OR due_at<=({DATABASE_NOW_SQL})
                 END END
              FROM loop_items FORCE INDEX (idx_loop_items_status)
              WHERE status=? AND id>? ORDER BY id LIMIT {LIMIT}"),
            (status, last)
        ).await?;
        self.advance(page.get(LIMIT - 1).map(|(id, _)| (status, id.as_str())));
        Ok(page
            .into_iter()
            .filter_map(|(id, ready)| ready.map(|value| (id, value == 1)))
            .collect())
    }
}

pub(crate) fn register_jobs(
    registry: &mut BackgroundJobRegistry,
    mysql: MysqlService,
    redis: Option<RedisService>,
    auth: AuthConfig,
) -> anyhow::Result<()> {
    // Each interval skips overlapping executions. Slow HTTP hooks must not
    // delay polling A2A tasks or expiring worker leases.
    enum Queue {
        Hooks(Cursor),
        A2a(Cursor),
        Expiry { active: Cursor, history: Cursor },
    }
    let auth = Arc::new(auth);
    for (job, queue) in [
        (DELIVERY_JOB, Queue::Hooks(Cursor::default())),
        ("external_agent_a2a", Queue::A2a(Cursor::default())),
        (
            "external_agent_expiry",
            Queue::Expiry {
                active: Cursor::default(),
                history: Cursor::default(),
            },
        ),
    ] {
        let mysql = mysql.clone();
        let redis = redis.clone();
        let auth = auth.clone();
        let queue = Arc::new(queue);
        registry.register(job, move |_, _| {
            let queue = queue.clone();
            let mysql = mysql.clone();
            let redis = redis.clone();
            let auth = auth.clone();
            async move {
                match queue.as_ref() {
                    Queue::Hooks(cursor) => {
                        dispatch_hooks(&mysql, redis.as_ref(), &auth, cursor).await?
                    }
                    Queue::A2a(cursor) => {
                        super::a2a::dispatch(&mysql, redis.as_ref(), &auth, cursor).await?
                    }
                    Queue::Expiry { active, history } => {
                        let (expired, cleaned) = tokio::join!(
                            expire(&mysql, redis.as_ref(), active),
                            cleanup(&mysql, history)
                        );
                        expired?;
                        cleaned?;
                    }
                }
                Ok(json!({}))
            }
        })?;
        registry.interval(job, Duration::from_secs(3), false)?;
    }
    Ok(())
}

async fn dispatch_hooks(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    auth_config: &AuthConfig,
    cursor: &Cursor,
) -> anyhow::Result<()> {
    let ids = cursor.page::<8>(mysql, "external_hook_pending").await?;
    // Finish every claimed delivery even when another transaction fails.
    let deliveries = ids.into_iter().map(|(id, ready)| async move {
        if !ready {
            return fail(mysql, redis, &id, "", EXPIRED).await;
        }
        let claim = mysql
            .with_transaction(async |tx| claim_on(tx, &id, true).await)
            .await?;
        if let Some((invocation, delivery)) = claim
            && send_hook(mysql, auth_config, &invocation, &delivery)
                .await
                .is_err()
        {
            tracing::warn!(invocation_id = id, "External Hook delivery failed");
            fail(
                mysql,
                redis,
                &id,
                &delivery,
                "Hook delivery failed. Check the endpoint configuration.",
            )
            .await?;
        }
        Ok(())
    });
    for result in futures_util::future::join_all(deliveries).await {
        result?;
    }
    Ok(())
}

async fn expire(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    cursor: &Cursor,
) -> MysqlResult<()> {
    let (status, last) = cursor.position();
    let page: Vec<(String, String, Option<String>)> = mysql
        .fetch_all(
            format!(
                "SELECT status,id,CASE WHEN resource_type='external_invocation'
            AND created_at <= ({DATABASE_NOW_SQL})-INTERVAL 1 DAY
            THEN COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.deliveryId')),'') END
          FROM loop_items FORCE INDEX (idx_loop_items_status)
          WHERE status IN ('external_worker_pending','external_worker_leased',
              'external_hook_pending','external_hook_sent')
            AND (status>? OR (status=? AND id>?))
          ORDER BY status,id LIMIT 32"
            ),
            (status.as_str(), status.as_str(), last),
        )
        .await?;
    cursor.advance(
        page.get(31)
            .map(|(status, id, _)| (status.as_str(), id.as_str())),
    );
    for (_, id, delivery) in page {
        let Some(delivery) = delivery else { continue };
        fail(mysql, redis, &id, &delivery, EXPIRED).await?;
    }
    Ok(())
}

// Historical volume must not delay expiry of active invocations.
async fn cleanup(mysql: &MysqlService, cursor: &Cursor) -> MysqlResult<()> {
    let finished = cursor.ready::<32>(mysql, "external_finished").await?;
    if finished.is_empty() {
        return Ok(());
    }
    let placeholders = crate::sql_support::placeholders(finished.len());
    let ids: Vec<_> = finished
        .into_iter()
        .map(crate::sql_support::StatementArg::Str)
        .collect();
    mysql.execute(
        format!("DELETE FROM loop_items WHERE id IN ({placeholders}) AND resource_type='external_invocation'
         AND status='external_finished' AND created_at <= ({DATABASE_NOW_SQL})-INTERVAL 2 DAY"),
        ids,
    ).await?;
    Ok(())
}
