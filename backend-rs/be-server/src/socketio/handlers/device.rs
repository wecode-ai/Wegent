// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `app/api/ws/device_namespace.py::DeviceNamespace` inbound event exports.

use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use crate::socketio_rpc::SocketIoRpc;
use crate::task_store::TaskStore;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::sync::Arc;
use wegent_project_notifications::IssueImRecipientResolver;

use brz_socket_io::__private::AckContext;
use brz_socket_io::adapter::LocalAdapter;
use brz_socket_io::extract::{Event, SocketRef, TryData};
use brz_socket_io::{ClientError, ConnectionContext, Reply};
use serde_json::Value;

use super::AuthenticatedUser;
use crate::socketio::device_heartbeat;
use crate::socketio::device_lifecycle;
use crate::socketio::device_responses;
use crate::socketio::device_runtime_event;
use crate::socketio::runtime::SocketRuntime;
use crate::socketio::runtime_event_order::Turn;
use crate::socketio::session::{DeviceSession, SessionSnapshot};
use crate::socketio::terminal_transport::SocketTerminalTransport;

#[brz_socket_io::event("runtime:request", namespace = "/local-executor")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn role_request(
    #[payload] data: (Box<serde_json::value::RawValue>,),
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
) -> Result<Reply<Value>, ClientError> {
    let session = session.snapshot();
    if !matches!(session.auth_type, "jwt" | "api_key") {
        return Err(ClientError::new(
            "PERMISSION_DENIED",
            "Assistant task relay requires a personal device connection",
        ));
    }
    let Some(device) = session
        .device
        .device_id
        .as_deref()
        .filter(|_| session.device.registered)
    else {
        return Err(ClientError::new(
            "PERMISSION_DENIED",
            "Device registration is required",
        ));
    };
    let data: Value = serde_json::from_str(data.0.get())
        .map_err(|_| ClientError::new("INVALID_PAYLOAD", "Invalid event payload"))?;
    if data["method"] == "runtime.plugin.renew" {
        let result = renew_runtime(
            ResourceLookup {
                mysql,
                redis: redis.as_ref(),
                entity_resolvers: resolvers,
            },
            &crate::runtime_work::request_services(
                mysql,
                redis.as_ref(),
                auth_config,
                socketio_rpc,
                socketio_redis.as_ref(),
            ),
            session.user_id,
            device,
            context.id(),
            &data["params"],
        )
        .await;
        return Ok(Reply::payload(
            serde_json::json!({"id":data["id"],"ok":result.is_ok(),"retryable":matches!(result,Err(true)),"result":result.ok()}),
        ));
    }
    if data["method"] == "runtime.collaboration.model_turn" {
        let result = crate::socketio::device_model::turn(
            ResourceLookup {
                mysql,
                redis: redis.as_ref(),
                entity_resolvers: resolvers,
            },
            auth_config,
            &session,
            context.id(),
            &data,
        )
        .await;
        return Ok(Reply::payload(
            serde_json::json!({"id":data["id"],"ok":true,"result":result}),
        ));
    }
    if data["method"] == "runtime.collaboration.manager_profiles" {
        let result = crate::socketio::device_manager_refresh::refresh(
            ResourceLookup {
                mysql,
                redis: redis.as_ref(),
                entity_resolvers: resolvers,
            },
            auth_config,
            erp,
            &session,
            context.id(),
            &data,
        )
        .await;
        return Ok(Reply::payload(
            serde_json::json!({"id":data["id"],"ok":true,"result":result}),
        ));
    }
    if data["method"] == "runtime.stand_in.execution_placement" {
        let result = assistant_execution_placement(
            mysql,
            redis.as_ref(),
            &session,
            device,
            context.id(),
            &data,
        )
        .await?;
        return Ok(Reply::payload(
            serde_json::json!({"id":data["id"],"ok":true,"result":result}),
        ));
    }
    let identity = wegent_runtime_work::RuntimeRequestIdentity {
        user_id: session.user_id,
        user_name: &session.user_name,
        email: None,
        credential_expires_at: None,
        personal_device_read: false,
    };
    let result = wegent_runtime_work::handle_device_role_request(
        &crate::runtime_work::request_services(
            mysql,
            redis.as_ref(),
            auth_config,
            socketio_rpc,
            socketio_redis.as_ref(),
        ),
        identity,
        [
            device,
            session
                .device
                .logical_device_id
                .as_deref()
                .unwrap_or(device),
        ],
        context.id(),
        data,
    )
    .await?;
    Ok(Reply::payload(result))
}

async fn assistant_execution_placement(
    mysql: &MysqlService,
    optional_redis: Option<&RedisService>,
    session: &SessionSnapshot,
    device: &str,
    socket: &str,
    request: &Value,
) -> Result<Value, ClientError> {
    use crate::stand_in_account::{
        execution_placement::{Outcome, record},
        valid_role_id,
    };
    use serde_json::json;
    let role = request["params"]["roleId"]
        .as_str()
        .filter(|id| *id == "@primary" || valid_role_id(id))
        .ok_or_else(|| ClientError::new("INVALID_PAYLOAD", "Valid assistant role is required"))?;
    let internal = || ClientError::new("INTERNAL_ERROR", "Assistant placement is unavailable");
    let redis = optional_redis.ok_or_else(internal)?;
    let online = crate::device_online_state::read_online_state_with(redis, session.user_id, device)
        .await
        .map_err(|_| internal())?;
    if session.user_id <= 0
        || request["params"]["userId"] != session.user_id
        || online
            .as_ref()
            .and_then(|state| state["socket_id"].as_str())
            != Some(socket)
    {
        return Ok(json!({"success":false,"code":"permission_denied"}));
    }
    match record(mysql, session.user_id, role, device)
        .await
        .map_err(|error| {
            tracing::error!(%error, "Assistant execution placement failed");
            internal()
        })? {
        Outcome::Recorded => Ok(json!({"recorded":true})),
        Outcome::LocalRole => Ok(json!({"recorded":false})),
        Outcome::Stopped => Ok(json!({"success":false,"code":"stand_in_role_stopped"})),
        Outcome::MissingDevice => Ok(json!({"success":false,"code":"permission_denied"})),
    }
}

// Only transport and infrastructure failures are retryable.
async fn renew_runtime(
    lookup: ResourceLookup<'_>,
    app: &wegent_runtime_work::RuntimeRequestServices<'_>,
    owner: i64,
    device: &str,
    socket: &str,
    params: &Value,
) -> Result<Value, bool> {
    use crate::socketio::device_pull_claim::QUEUE_EXECUTION_COLUMNS;
    use sha2::{Digest, Sha256};
    use wegent_identity::task_token::{recovery_identity, renewal_identity};
    use wegent_project_coordination::project_execution::Execution;
    let auth = app.auth;
    let credential = params["credential"].as_str().ok_or(false)?;
    let mut identity = if params["recover"] == true {
        recovery_identity(auth, credential, device)
    } else {
        renewal_identity(auth, credential, device)
    }
    .ok_or(false)?;
    let actor = identity.actor;
    let binding = &mut identity.binding;
    let online = crate::device_online_state::read_online_state_with(
        lookup.redis.ok_or(true)?,
        owner,
        device,
    )
    .await
    .map_err(|_| true)?
    .ok_or(true)?;
    if online["socket_id"] != socket {
        return Err(true);
    }
    if let Some(id) = binding.execution {
        let sql = format!(
            "SELECT {QUEUE_EXECUTION_COLUMNS} FROM loop_item_executions \
            WHERE id=? AND executor_owner_user_id=? AND runtime_device_id=? \
            AND assigner_user_id=? AND runtime_task_id=? AND status IN ('claimed','running')"
        );
        let row: Execution = lookup
            .mysql
            .fetch_optional(sql, (id, owner, device, actor, binding.task.as_str()))
            .await
            .map_err(|_| true)?
            .ok_or(false)?;
        if !crate::background_jobs::robot::authority::authorized(lookup, &auth.jwt_key, &row)
            .await
            .map_err(|e| crate::background_jobs::robot::authority::infrastructure(&e))?
        {
            return Err(false);
        }
    } else {
        let task = params["task"].as_str().ok_or(false)?;
        if owner != actor {
            return Err(false);
        }
        // Only a signed private identity can resolve to a rotated conversation.
        // Verify the live task below and pin every renewed credential to that exact task.
        if binding.private_conversation {
            if binding.task != task
                && !task
                    .strip_prefix(&binding.task)
                    .and_then(|suffix| suffix.strip_prefix("-session-"))
                    .is_some_and(|hash| {
                        hash.len() == 64
                            && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                    })
            {
                return Err(false);
            }
            binding.task = task.to_owned();
            binding.private_conversation = false;
        } else if task != binding.task {
            return Err(false);
        }
        let request = serde_json::json!({"method":"runtime.plugin.active","payload":{
            "task":binding.task,"digest":format!("{:x}",Sha256::digest(credential.as_bytes())),"recover":params["recover"]
        }});
        let live = wegent_runtime_work::call_runtime_method_envelope(
            app.transport,
            owner,
            socket,
            request,
            3,
        )
        .await
        .map_err(|_| true)?;
        if live["active"] != true {
            return Err(false);
        }
    }
    let (name,): (String,) = lookup
        .mysql
        .fetch_optional(
            "SELECT user_name FROM users WHERE id=? AND is_active=1",
            (actor,),
        )
        .await
        .map_err(|_| true)?
        .ok_or(false)?;
    let renewed = identity
        .issue(auth, &name, chrono::Utc::now().timestamp())
        .map_err(|_| true)?;
    tracing::info!("Runtime plugin credential renewed");
    Ok(serde_json::json!({"runtime_auth_token":renewed}))
}

/// `on_device_register` -> `_register_device_session`.
#[brz_socket_io::event("device:register", namespace = "/local-executor")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn register(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    device_lifecycle::register(
        mysql,
        redis.as_ref(),
        task_store,
        socketio_rpc,
        runtime,
        session,
        context.id(),
        data,
    )
    .await
}

/// `on_device_heartbeat`.
#[brz_socket_io::event("device:heartbeat", namespace = "/local-executor")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn heartbeat(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    device_heartbeat::heartbeat(
        mysql,
        redis.as_ref(),
        task_store,
        socketio_rpc,
        runtime,
        session,
        context.id(),
        data,
    )
    .await
}

/// `on_device_status`.
#[brz_socket_io::event("device:status", namespace = "/local-executor")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn status(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    let Some(_online_write) = session.online_write().await else {
        return Ok(Reply::payload(
            serde_json::json!({"error":"Device connection is closed"}),
        ));
    };
    Ok(Reply::payload(
        crate::socketio::device_status::status(
            mysql,
            redis.as_ref(),
            task_store,
            socketio_rpc,
            runtime,
            &session.snapshot(),
            context.id(),
            &data,
        )
        .await,
    ))
}

/// `on_device_upgrade_status`.
#[brz_socket_io::event("device:upgrade_status", namespace = "/local-executor")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn upgrade_status(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    Ok(Reply::payload(
        crate::socketio::device_status::upgrade_status(
            mysql,
            redis.as_ref(),
            task_store,
            socketio_rpc,
            runtime,
            &session.snapshot(),
            context.id(),
            &data,
        )
        .await,
    ))
}
/// `on_runtime_event`: the relay has no callback, so the reply only carries the
/// source's error shapes when the session is incomplete.
///
/// Registered by hand (see the registration below) because the frame's
/// per-session order must be taken in the handler closure's synchronous
/// section, before the transport spawns the frame's future. The generated
/// `#[brz_socket_io::event]` wrapper takes it inside the spawned future, where
/// arrival order is already lost.
async fn runtime_event(
    data: Value,
    session: &DeviceSession,
    projection: device_runtime_event::Projection<'_>,
    runtime: &Arc<SocketRuntime>,
    turn: device_runtime_event::EventTurn,
) -> Result<Reply<Value>, ClientError> {
    let snapshot = session.snapshot();
    let Some(device_id) = snapshot.device.device_id.clone() else {
        return Ok(Reply::payload(device_runtime_event::unauthenticated()));
    };
    let Value::Object(data) = data else {
        return Ok(Reply::payload(device_runtime_event::invalid_payload()));
    };
    match device_runtime_event::forward(projection, runtime, &snapshot, data, turn).await {
        Ok(reply) => Ok(Reply::payload(reply)),
        Err(error) => {
            tracing::error!(%error, user_id = snapshot.user_id, device_id, "runtime:event failed");
            Err(ClientError::new(
                "RUNTIME_EVENT_FAILED",
                "Runtime event forwarding failed",
            ))
        }
    }
}

/// The `runtime:event` export, written by hand to use the synchronous part of
/// the handler closure.
///
/// `brz-socketioxide` 0.18.7-brz.1 (`handler/message.rs::call`) runs
/// `let fut = (self.clone())(extractors...); tokio::spawn(fut);`, and the
/// generated `#[brz_socket_io::event]` closure only clones state before
/// returning its `async move` future. Taking the arrival position in that
/// synchronous section is the only way to order a session's frames, so this
/// export keeps the generated wrapper's contract by hand: typed session
/// extraction at the synchronous receive point, handler metrics, and the
/// framework ACK/reply guards. The session is captured before the spawned
/// future can lose a following namespace DISCONNECT, so an event accepted
/// before the close still performs its business side effects while ACK and
/// room mutations remain guarded by `complete_event`.
const _: () = {
    brz_socket_io::__private::inventory::submit! {
        crate::__socket_registry_socket_apis::Event(
            brz_socket_io::__private::EventRegistration {
                namespace: "/local-executor",
                event: Some(device_runtime_event::RUNTIME_EVENT),
                requires: || brz_socket_io::__private::StateTypes {
                    auth: None,
                    session: Some(brz_socket_io::__private::state_type::<DeviceSession>()),
                },
                register: |socket, dependencies, metrics| {
                    let stream = Arc::new(device_runtime_event::EventStream::default());
                    let role_result_in_flight = Arc::new(tokio::sync::Semaphore::new(1));
                    socket.on(
                        device_runtime_event::RUNTIME_EVENT,
                        move |socket: SocketRef<LocalAdapter>,
                              ack: AckContext<LocalAdapter>,
                              raw: TryData<(device_runtime_event::RuntimeFrame,)>| {
                            // Synchronous receive point: the FIFO position and
                            // the accepted session context are fixed here, before
                            // the socketioxide dispatcher can process a following
                            // namespace DISCONNECT packet. The spawned handler must
                            // still run its business effects after that disconnect;
                            // framework ACK/room mutations stay guarded by
                            // `complete_event`/`apply_reply`.
                            let decoded = raw.0.map(|(frame,)| frame.0);
                            let role_result = decoded.as_ref().is_ok_and(|data| {
                                data["event"] == device_runtime_event::ROLE_RESULT_READY_EVENT
                            });
                            let turn = (!role_result).then(|| stream.enter());
                            let accepted_session = brz_socket_io::__private::session::<
                                DeviceSession,
                                _,
                            >(&socket);
                            let role_result = role_result.then(|| {
                                // Drop overload before any owned-device route query.
                                static ROLE_RESULT_LIMIT: tokio::sync::Semaphore =
                                    tokio::sync::Semaphore::const_new(32);
                                let scoped = role_result_in_flight.clone().try_acquire_owned().ok()?;
                                let global = ROLE_RESULT_LIMIT.try_acquire().ok()?;
                                let snapshot = accepted_session.as_ref().ok()?.snapshot();
                                Some((snapshot, scoped, global))
                            });
                            let dependencies = dependencies.clone();
                            async move {
                                let observation = metrics.handler.start();
                                let result: Result<Reply<Value>, ClientError> = async {
                                    let session = accepted_session?;
                                    let data = brz_socket_io::__private::payload(decoded)?;
                                    if let Some(role_result) = role_result {
                                        if let Some((snapshot, _scoped, _global)) = role_result
                                            && let Value::Object(data) = data
                                        {
                                            device_runtime_event::forward_role_result_ready(
                                                crate::runtime_work::request_services(
                                                    &dependencies.mysql, dependencies.redis.as_ref(), &dependencies.auth_config,
                                                    &dependencies.socketio_rpc, dependencies.socketio_redis.as_ref(),
                                                ), &snapshot, &data,
                                            ).await;
                                        }
                                        return Ok(Reply::payload(serde_json::json!({"success":true})));
                                    }
                                    runtime_event(
                                        data,
                                        &session,
                                        device_runtime_event::Projection {
                                            mysql: &dependencies.mysql,
                                            redis: dependencies.redis.as_ref(),
                                            task_store: &dependencies.task_store,
                                            recipient: dependencies.issue_im_recipient.as_deref(),
                                        },
                                        &dependencies.runtime,
                                        turn.expect("ordinary Runtime event has a turn"),
                                    )
                                    .await
                                }
                                .await;
                                observation.finish(result.is_ok());
                                brz_socket_io::__private::complete_event(
                                    &socket, ack, result, &metrics,
                                );
                            }
                        },
                    );
                },
            },
        )
    }
};
use wegent_plugin_runtime::plugin_account_auth;

async fn plugin_auth_reply(
    mysql: &MysqlService,
    redis: Option<&RedisService>,
    session: &DeviceSession,
    socket_id: &str,
    operation: &str,
    data: &Value,
) -> Reply<Value> {
    let session = session.snapshot();
    let identity = plugin_account_auth::SocketIdentity {
        user_id: session.user_id,
        device_id: session.device.device_id.as_deref(),
        runtime_instance_id: session.device.runtime_instance_id.as_deref(),
    };
    Reply::payload(
        plugin_account_auth::exchange(mysql, redis, identity, socket_id, operation, data).await,
    )
}

/// A `plugin.auth.*` export whose body is `plugin_auth_broker.exchange`.
macro_rules! plugin_auth {
    ($event:literal, $name:ident, $operation:expr) => {
        #[brz_socket_io::event($event, namespace = "/local-executor")]
        async fn $name(
            #[payload] data: Value,
            #[session] session: &DeviceSession,
            #[context] context: &ConnectionContext,
            #[inject(mysql)] mysql: &brz_mysql::MysqlService,
            #[inject(redis)] redis: &Option<brz_redis::RedisService>,
        ) -> Result<Reply<Value>, ClientError> {
            Ok(plugin_auth_reply(
                mysql,
                redis.as_ref(),
                session,
                context.id(),
                $operation,
                &data,
            )
            .await)
        }
    };
}

plugin_auth!(
    "plugin.auth.local_lifecycle",
    local_lifecycle,
    plugin_account_auth::LOCAL_LIFECYCLE
);
/// `on_plugin_auth_automatic`: `exchange(operation="automatic")`.
#[brz_socket_io::event("plugin.auth.automatic", namespace = "/local-executor")]
async fn automatic(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
) -> Result<Reply<Value>, ClientError> {
    Ok(plugin_auth_reply(
        mysql,
        redis.as_ref(),
        session,
        context.id(),
        plugin_account_auth::AUTOMATIC,
        &data,
    )
    .await)
}
plugin_auth!("plugin.auth.prepare", prepare, plugin_account_auth::PREPARE);
plugin_auth!(
    "plugin.auth.transfer.stage",
    transfer_stage,
    plugin_account_auth::TRANSFER_STAGE
);
plugin_auth!(
    "plugin.auth.transfer.prepare",
    transfer_prepare,
    plugin_account_auth::TRANSFER_PREPARE
);
plugin_auth!(
    "plugin.auth.transfer.finish",
    transfer_finish,
    plugin_account_auth::TRANSFER_FINISH
);
plugin_auth!(
    "plugin.auth.transfer.abort",
    transfer_abort,
    plugin_account_auth::TRANSFER_ABORT
);
plugin_auth!(
    "plugin.auth.accounts",
    accounts,
    plugin_account_auth::ACCOUNTS
);
plugin_auth!("plugin.auth.execute", execute, plugin_account_auth::EXECUTE);
plugin_auth!(
    "plugin.auth.oauth.begin",
    oauth_begin,
    plugin_account_auth::OAUTH_BEGIN
);
plugin_auth!(
    "plugin.auth.oauth.finish",
    oauth_finish,
    plugin_account_auth::OAUTH_FINISH
);
/// `on_plugin_auth_oauth_revocations`: `exchange(operation="oauth_revocations")`.
#[brz_socket_io::event("plugin.auth.oauth.revocations", namespace = "/local-executor")]
async fn oauth_revocations(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
) -> Result<Reply<Value>, ClientError> {
    Ok(plugin_auth_reply(
        mysql,
        redis.as_ref(),
        session,
        context.id(),
        plugin_account_auth::OAUTH_REVOCATIONS,
        &data,
    )
    .await)
}
plugin_auth!(
    "plugin.auth.oauth.revoke_begin",
    oauth_revoke_begin,
    plugin_account_auth::OAUTH_REVOKE_BEGIN
);
plugin_auth!(
    "plugin.auth.oauth.revoke_finish",
    oauth_revoke_finish,
    plugin_account_auth::OAUTH_REVOKE_FINISH
);
plugin_auth!("plugin.auth.enroll", enroll, plugin_account_auth::ENROLL);
plugin_auth!("plugin.auth.read", read, plugin_account_auth::READ);
plugin_auth!(
    "plugin.auth.recovery",
    recovery,
    plugin_account_auth::RECOVERY
);
/// `on_runtime_tasks_pull`: one Executor-owned execution claim plus its due
/// workspace cleanup intents.
#[brz_socket_io::event("runtime.tasks.pull", namespace = "/local-executor")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn pull_tasks(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    #[inject(issue_im_recipient)] issue_im_recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
) -> Result<Reply<Value>, ClientError> {
    Ok(Reply::payload(
        crate::socketio::device_pull::pull(
            ResourceLookup {
                mysql,
                redis: redis.as_ref(),
                entity_resolvers: resolvers,
            },
            auth_config,
            erp.as_ref(),
            issue_im_recipient.as_deref(),
            &session.snapshot(),
            &data,
        )
        .await?,
    ))
}
/// `on_runtime_tasks_accept`: record the Executor's response to a pulled run.
#[brz_socket_io::event("runtime.tasks.accept", namespace = "/local-executor")]
async fn accept_tasks(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(runtime)] runtime: &Arc<SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    Ok(Reply::payload(
        crate::socketio::device_runtime_tasks::accept(
            mysql,
            redis.as_ref(),
            runtime,
            &session.snapshot(),
            &data,
        )
        .await?,
    ))
}
/// `on_runtime_workspace_cleanup_claim`: claim one cleanup desired-state
/// version before the executor mutates local state.
#[brz_socket_io::event("runtime.workspace_cleanup.claim", namespace = "/local-executor")]
async fn claim_cleanup(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[inject(mysql)] mysql: &MysqlService,
) -> Result<Reply<Value>, ClientError> {
    Ok(Reply::payload(
        crate::socketio::workspace_cleanup_intents::claim(mysql, &session.snapshot(), &data)
            .await?,
    ))
}
/// `on_runtime_workspace_cleanup_accept`: acknowledge one applied cleanup
/// version.
#[brz_socket_io::event("runtime.workspace_cleanup.accept", namespace = "/local-executor")]
async fn accept_cleanup(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[inject(mysql)] mysql: &MysqlService,
) -> Result<Reply<Value>, ClientError> {
    Ok(Reply::payload(
        crate::socketio::workspace_cleanup_intents::accept(mysql, &session.snapshot(), &data)
            .await?,
    ))
}
/// `on_runtime_task_updated`: project a terminal watcher update into the
/// project chat.
#[brz_socket_io::event("runtime.tasks.updated", namespace = "/local-executor")]
async fn tasks_updated(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(task_store)] task_store: &Arc<dyn TaskStore>,
    #[inject(issue_im_recipient)] issue_im_recipient: &Option<Arc<dyn IssueImRecipientResolver>>,
    #[inject(runtime)] runtime: &Arc<crate::socketio::runtime::SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    Ok(Reply::payload(
        crate::socketio::device_runtime_tasks::updated(
            device_runtime_event::Projection {
                mysql,
                redis: redis.as_ref(),
                task_store,
                recipient: issue_im_recipient.as_deref(),
            },
            runtime,
            &session.snapshot(),
            &data,
        )
        .await?,
    ))
}
/// `on_terminal_output`: forward executor PTY output to the browser terminal
/// namespace.
#[brz_socket_io::event("terminal:output", namespace = "/local-executor")]
async fn terminal_output(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
    #[inject(runtime)] runtime: &Arc<crate::socketio::runtime::SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    Ok(Reply::payload(
        SocketTerminalTransport::new(redis, socketio_rpc, socketio_redis, runtime)
            .relay_device_event(&session.snapshot(), context.id(), &data, true)
            .await?,
    ))
}
/// `on_terminal_exit`: forward executor PTY exit and remove the terminal
/// session record.
#[brz_socket_io::event("terminal:exit", namespace = "/local-executor")]
async fn terminal_exit(
    #[payload] data: Value,
    #[session] session: &DeviceSession,
    #[context] context: &ConnectionContext,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[inject(socketio_redis)] socketio_redis: &Option<RedisService>,
    #[inject(runtime)] runtime: &Arc<crate::socketio::runtime::SocketRuntime>,
) -> Result<Reply<Value>, ClientError> {
    Ok(Reply::payload(
        SocketTerminalTransport::new(redis, socketio_rpc, socketio_redis, runtime)
            .relay_device_event(&session.snapshot(), context.id(), &data, false)
            .await?,
    ))
}

/// Reserve the subtask's position in the synchronous receive closure, before
/// Socket.IO spawns the event future and the scheduler can reorder frames.
const _: () = {
    brz_socket_io::__private::inventory::submit! {
        crate::__socket_registry_socket_apis::Event(
            brz_socket_io::__private::EventRegistration {
                namespace: "/local-executor",
                event: None,
                requires: || brz_socket_io::__private::StateTypes {
                    auth: Some(brz_socket_io::__private::state_type::<AuthenticatedUser>()),
                    session: Some(brz_socket_io::__private::state_type::<DeviceSession>()),
                },
                register: |socket, dependencies, metrics| {
                    socket.on_fallback(
                        move |socket: SocketRef<LocalAdapter>,
                              ack: AckContext<LocalAdapter>,
                              Event(name): Event,
                              raw: TryData<Value>| {
                            let accepted = (|| {
                                brz_socket_io::__private::ensure_active(&socket)?;
                                let input = brz_socket_io::__private::payload(raw.0)?;
                                let session = brz_socket_io::__private::session::<DeviceSession, _>(
                                    &socket,
                                )?.snapshot();
                                brz_socket_io::__private::auth::<AuthenticatedUser, _>(&socket)?;
                                let turn = reserve_response_turn(
                                    &dependencies.runtime, &session, &name, &input,
                                )?;
                                Ok::<_, ClientError>((session, input, turn))
                            })();
                            let dependencies = dependencies.clone();
                            async move {
                                let observation = metrics.handler.start();
                                let result = match accepted {
                                    Ok((session, input, turn)) => {
                                        let reply = in_response_turn(
                                            turn,
                                            || device_responses::handle(
                                                &dependencies.dispatch.hooks, &dependencies.dispatch.interactive_form, &dependencies.runtime,
                                                &session, &name, input,
                                            ),
                                        ).await;
                                        Ok(Reply::payload(reply))
                                    }
                                    Err(error) => Err(error),
                                };
                                observation.finish(result.is_ok());
                                brz_socket_io::__private::complete_event(
                                    &socket, ack, result, &metrics,
                                );
                            }
                        },
                    );
                },
            },
        )
    }
};

async fn in_response_turn<T, F: std::future::Future<Output = T>>(
    turn: Option<Turn<i64>>,
    work: impl FnOnce() -> F,
) -> T {
    if let Some(turn) = &turn {
        turn.wait().await;
    }
    work().await
}

fn reserve_response_turn(
    runtime: &SocketRuntime,
    session: &SessionSnapshot,
    name: &str,
    input: &Value,
) -> Result<Option<Turn<i64>>, ClientError> {
    if !is_responses_event(name, input) {
        return Err(ClientError::new(
            "UNSUPPORTED_EVENT",
            "Unsupported executor event",
        ));
    }
    Ok(device_responses::response_subtask_id(input, session)
        .map(|subtask_id| runtime.response_event_order().enter(&subtask_id)))
}

fn is_responses_event(name: &str, input: &Value) -> bool {
    if ["response.", "error", "image_generation."]
        .into_iter()
        .any(|prefix| name.starts_with(prefix))
    {
        return true;
    }
    // `_is_responses_api_event` also requires a dict payload whose `data`
    // member is a dict, then accepts any task-addressed envelope.
    let Some(object) = input.as_object() else {
        return false;
    };
    if !object.get("data").is_some_and(Value::is_object) {
        return false;
    }
    ["task_id", "subtask_id", "local_task_id"]
        .into_iter()
        .any(|key| object.contains_key(key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn late_terminal_ack_releases_the_subtask_turn() {
        let (runtime, _workers) = SocketRuntime::new();
        let mut device = crate::socketio::session::DeviceSessionState::default();
        device.device_id = Some("device".into());
        let session = SessionSnapshot {
            user_id: 7,
            user_name: "device-owner".into(),
            auth_type: "jwt",
            client_ip: None,
            device,
        };
        let input = json!({"task_id":41,"subtask_id":42,"data":{}});
        let turn = reserve_response_turn(&runtime, &session, "response.completed", &input).unwrap();
        assert_eq!(runtime.response_event_order().tracked_sessions(), 1);
        let reply = in_response_turn(turn, || async { json!({"success":true}) }).await;
        assert_eq!(reply, json!({"success":true}));
        assert_eq!(runtime.response_event_order().tracked_sessions(), 0);
    }

    #[test]
    fn dynamic_responses_keep_open_event_names() {
        for event in ["response.new_event", "error", "image_generation.progress"] {
            assert!(is_responses_event(event, &Value::Null));
        }
        assert!(is_responses_event(
            "future.runtime.event",
            &json!({"data": {}, "task_id": 7})
        ));
        assert!(!is_responses_event("unrelated", &json!({"task_id": 7})));
        assert!(!is_responses_event("unrelated", &json!({"data": {}})));
        // The Source's payload branch needs a dict `data` member.
        assert!(!is_responses_event(
            "unrelated",
            &json!({"data": null, "task_id": 7})
        ));
        assert!(!is_responses_event(
            "unrelated",
            &json!({"data": "text", "subtask_id": 7})
        ));
        assert!(is_responses_event(
            "unrelated",
            &json!({"data": {}, "local_task_id": "local"})
        ));
    }

    #[test]
    fn the_dynamic_fallback_keeps_the_device_session_binding() {
        let entry = brz_socket_io::__private::inventory::iter::<
            crate::__socket_registry_socket_apis::Event,
        >
            .into_iter()
            .find(|entry| entry.0.namespace == "/local-executor" && entry.0.event.is_none())
            .expect("the dynamic fallback is registered");
        let requires = (entry.0.requires)();
        assert_eq!(
            requires.session.map(|state| state.id),
            Some(std::any::TypeId::of::<DeviceSession>())
        );
        assert!(requires.auth.is_some());
    }

    #[tokio::test]
    async fn responses_follow_receive_order_when_completion_is_polled_first() {
        use std::task::Poll;

        let (runtime, _workers) = SocketRuntime::new();
        let mut device = crate::socketio::session::DeviceSessionState::default();
        device.device_id = Some("test-device".into());
        let session = SessionSnapshot {
            user_id: 7,
            user_name: "test-user".into(),
            auth_type: "jwt",
            client_ip: None,
            device,
        };
        let receive = |event, payload: Value| {
            reserve_response_turn(&runtime, &session, event, &payload)
                .expect("supported Responses event")
                .expect("subtask receive-order position")
        };
        let first = receive(
            "response.output_text.delta",
            json!({"task_id": 1, "subtask_id": 2, "data": {"delta": "first", "offset": 0}}),
        );
        let second = receive(
            "response.output_text.delta",
            json!({"task_id": 1, "subtask_id": "2", "data": {"delta": "second", "offset": 5}}),
        );
        let completed = receive(
            "response.completed",
            json!({"task_id": 1, "subtask_id": 2, "data": {"response": {"output": []}}}),
        );
        let independent = receive(
            "response.output_text.delta",
            json!({"task_id": 1, "subtask_id": 3, "data": {"delta": "independent"}}),
        );

        // Poll the futures in reverse order to reproduce the scheduler race
        // without depending on timing or a particular worker assignment.
        {
            let mut completion = std::pin::pin!(completed.wait());
            let mut next_delta = std::pin::pin!(second.wait());
            assert_eq!(futures_util::poll!(&mut completion), Poll::Pending);
            assert_eq!(futures_util::poll!(&mut next_delta), Poll::Pending);
            assert_eq!(
                futures_util::poll!(std::pin::pin!(independent.wait())),
                Poll::Ready(())
            );
            assert_eq!(
                futures_util::poll!(std::pin::pin!(first.wait())),
                Poll::Ready(())
            );
            drop(first);
            assert_eq!(futures_util::poll!(&mut next_delta), Poll::Ready(()));
            assert_eq!(futures_util::poll!(&mut completion), Poll::Pending);
        }
        drop(second);
        assert_eq!(
            futures_util::poll!(std::pin::pin!(completed.wait())),
            Poll::Ready(())
        );
    }

    #[test]
    fn runtime_event_keeps_its_typed_session_binding() {
        let entry = brz_socket_io::__private::inventory::iter::<
            crate::__socket_registry_socket_apis::Event,
        >
            .into_iter()
            .find(|entry| {
                entry.0.namespace == "/local-executor"
                    && entry.0.event == Some(device_runtime_event::RUNTIME_EVENT)
            })
            .expect("runtime:event is registered");
        let requires = (entry.0.requires)();
        assert_eq!(
            requires.session.map(|state| state.id),
            Some(std::any::TypeId::of::<DeviceSession>())
        );
        assert!(requires.auth.is_none());
    }
}
