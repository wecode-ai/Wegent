// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A shared agent permits one Issue turn, never general control of another account.
pub(super) mod binding;
mod inbox;
mod receipts;
use super::*;
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use crate::permissions::ResourceLookup;
use crate::socketio_rpc::SocketIoRpc;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use receipts::{ReceiptQuery, receipt};

use crate::{
    background_jobs::project::{agents, runtime_rpc},
    collaboration_agent_access::routing::personal_offer,
    device_identity::{self, DeviceKindRow, RuntimeRouteIdentity},
    loop_item_executions::agent_offer::AgentOffer,
    responses::create::{ghost, shell, wework},
};
use inbox::{Admission, Context};
use std::{sync::Arc, time::Duration};
use wegent_execution_preparation::mcp_servers;
use wegent_identity::runtime_model_auth::IssueModelRun;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloudModel {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    namespace: String,
    resource_user_id: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Run {
    instance_id: Option<String>,
    request_id: Option<String>,
    message: String,
    device_grant_id: Option<String>,
    model_grant_id: Option<String>,
    device_id: Option<String>,
    model: Option<CloudModel>,
}

impl Run {
    fn selected_offer(&self, mut offer: AgentOffer) -> Option<AgentOffer> {
        if self.device_id.is_some() == self.device_grant_id.is_some()
            || self.model.is_some() == self.model_grant_id.is_some()
        {
            return None;
        }
        if self.device_grant_id.is_none() {
            offer.device = None;
        }
        if self.model_grant_id.is_none() {
            offer.model = None;
        }
        (self.device_grant_id == offer.device.map(|d| d.grant.to_string())
            && self.model_grant_id == offer.model.as_ref().map(|m| m.grant.to_string()))
        .then_some(offer)
    }

    fn selection(&self, offer: &AgentOffer, user: i32) -> Result<Value, FastApiError> {
        let (name, kind, ns, owner) = if let Some(model) = &offer.model {
            (
                model.name.as_str(),
                model.model_type(),
                model.namespace.as_str(),
                i64::from(model.owner),
            )
        } else {
            let model = self
                .model
                .as_ref()
                .ok_or_else(|| invalid("Choose a cloud model"))?;
            let owner = match model.kind.as_str() {
                "user" if model.namespace == "default" => i64::from(user),
                "public" if model.namespace == "default" => 0,
                "group" if model.namespace != "default" => model
                    .resource_user_id
                    .filter(|id| *id > 0)
                    .ok_or_else(|| invalid("Missing group model identity"))?,
                _ => return Err(invalid("Choose an available cloud model")),
            };
            (
                model.name.as_str(),
                model.kind.as_str(),
                model.namespace.as_str(),
                owner,
            )
        };
        if name.trim().is_empty() || ns.trim().is_empty() {
            return Err(invalid("Missing model identity"));
        }
        Ok(json!({"modelName":name,"modelType":kind,"options":{
            "weworkCloudModelNamespace":ns,"weworkCloudModelResourceUserId":owner.to_string()
        }}))
    }
}

struct Scope {
    instance: Option<String>,
    actor: i32,
    team: i64,
    issue: String,
}

impl Scope {
    async fn authority(&self, mysql: &MysqlService) -> Result<AgentOffer, FastApiError> {
        mysql
            .with_transaction(async |tx| self.authority_on(tx).await)
            .await
            .map_err(internal)?
            .ok_or_else(missing)
    }

    async fn authority_on(
        &self,
        tx: &mut impl MysqlTransaction,
    ) -> brz_mysql::MysqlResult<Option<AgentOffer>> {
        if !binding::participates(tx, self.actor, &self.issue, &[self.team], true).await? {
            return Ok(None);
        }
        personal_offer(tx, self.team, self.actor, self.instance.as_deref()).await
    }
}

// Reuse the same Issue participation and per-dimension resolution on every
// inference request. A token expires with the run even if the grant survives.
pub(crate) fn check_issue_grant<'a>(
    tx: &'a mut brz_mysql::MysqlTransactionService,
    run: &'a IssueModelRun,
    principal: i32,
    model: i64,
) -> crate::llm_proxy::IssueGrantCheck<'a> {
    Box::pin(async move {
        let active:Option<(Option<String>,)>=tx.fetch_optional(
            format!("SELECT CAST(r.metadata->>'$.instance_id' AS CHAR CHARACTER SET utf8mb4) AS instance_id
             FROM loop_items r JOIN users u ON u.id=r.created_by_user_id AND u.is_active=TRUE
             WHERE r.id=? AND r.resource_type='agent_run' AND r.status='running'
             AND r.updated_at>={DATABASE_NOW_SQL} - INTERVAL 6 MINUTE AND r.created_by_user_id=?
             AND r.assignee_team_id=? AND r.loop_item_id=? FOR SHARE"),
             (run.run.as_str(),run.actor,run.team,run.issue.as_str())).await?;
        let Some((instance,)) = active else {
            return Ok(false);
        };
        let scope = Scope {
            instance,
            actor: run.actor,
            issue: run.issue.clone(),
            team: run.team,
        };
        let Some(offer) = scope.authority_on(tx).await? else {
            return Ok(false);
        };
        Ok(run
            .device_grant
            .is_none_or(|id| offer.device.is_some_and(|d| d.grant == id))
            && match run.model_grant {
                Some(id) => offer.model.is_some_and(|m| {
                    m.grant == id && m.resource == model && m.grantor == principal
                }),
                None => principal == run.actor,
            })
    })
}

async fn device(
    mysql: &MysqlService,
    actor: i32,
    body: &Run,
    offer: &AgentOffer,
) -> Result<(i64, RuntimeRouteIdentity), FastApiError> {
    let (owner, row) = if let Some(d) = offer.device {
        let row: Option<DeviceKindRow> = mysql
            .fetch_optional(
                "SELECT id AS kinds_id,name AS kinds_name,json AS kinds_json FROM kinds
             WHERE id=? AND user_id=? AND kind='Device' AND is_active=TRUE",
                (d.resource, d.owner),
            )
            .await
            .map_err(internal)?;
        (i64::from(d.owner), row)
    } else {
        let owner = i64::from(actor);
        (
            owner,
            device_identity::resolve_owned_device_alias(
                mysql,
                owner,
                body.device_id.as_deref().unwrap_or_default(),
            )
            .await
            .map_err(internal)?,
        )
    };
    let route = row
        .as_ref()
        .and_then(device_identity::identity_from_device)
        .ok_or_else(|| invalid("Device unavailable"))?;
    Ok((owner, route))
}

pub(crate) async fn a2a_instructions(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    team: i64,
    owner: i64,
) -> Result<String, FastApiError> {
    Ok(definition(lookup, erp, team, owner).await?.prompt)
}

struct Definition {
    runtime: &'static str,
    prompt: String,
    capabilities: ghost::MergedGhostCapabilities,
}

#[derive(brz_mysql::FromMysqlRow)]
struct Leader {
    owner: i64,
    shell_ref: brz_mysql::Json<Value>,
    ghost_name: String,
    ghost_namespace: String,
    follow_device: i32,
    member_prompt: Option<String>,
}

async fn definition(
    lookup: ResourceLookup<'_>,
    erp: &Arc<dyn ErpProvider + Send + Sync>,
    team: i64,
    device_owner: i64,
) -> Result<Definition, FastApiError> {
    // Resolve the Leader without importing the owner's Bot model or device policy.
    let row: Option<Leader> = lookup.mysql.fetch_optional(
        "SELECT t.user_id AS owner, b.json->'$.spec.shellRef' AS shell_ref,
                g.name AS ghost_name, g.namespace AS ghost_namespace,
                IF(b.json->>'$.spec.capability_mode'='follow_device',1,0) AS follow_device,
                CAST(JSON_UNQUOTE(JSON_EXTRACT(t.json,CONCAT(leader.path,'.prompt'))) AS CHAR CHARACTER SET utf8mb4) AS member_prompt
         FROM kinds t JOIN LATERAL (
            SELECT COALESCE(SUBSTRING_INDEX(JSON_UNQUOTE(JSON_SEARCH(t.json,'one','leader',NULL,
                '$.spec.members[*].role')),'.role',1),'$.spec.members[0]') AS path
         ) leader ON TRUE
         JOIN kinds b ON b.user_id=t.user_id AND b.kind='Bot' AND b.is_active=TRUE
          AND b.namespace=COALESCE(JSON_UNQUOTE(JSON_EXTRACT(t.json,CONCAT(leader.path,'.botRef.namespace'))),'default')
          AND b.name=JSON_UNQUOTE(JSON_EXTRACT(t.json,CONCAT(leader.path,'.botRef.name')))
         JOIN kinds g ON g.user_id=t.user_id AND g.kind='Ghost' AND g.is_active=TRUE
          AND g.namespace=COALESCE(JSON_UNQUOTE(b.json->'$.spec.ghostRef.namespace'),'default')
          AND g.name=JSON_UNQUOTE(b.json->'$.spec.ghostRef.name')
         WHERE t.id=? AND t.kind='Team' AND t.is_active=TRUE",(team,)
    ).await.map_err(internal)?;

    let leader = row.ok_or_else(|| invalid("Agent definition unavailable"))?;
    let resolvers = lookup.entity_resolvers.for_execution();
    let reference = &leader.shell_ref.0;
    let shell = shell::resolve_shell(
        lookup.mysql,
        &resolvers,
        lookup.redis,
        leader.owner,
        reference["name"].as_str().unwrap_or_default(),
        reference["namespace"].as_str().unwrap_or("default"),
    )
    .await
    .map_err(internal)?
    .ok_or_else(|| execution_error("agent_shell_unavailable", "Agent shell unavailable"))?;
    let (shell_type, _) = shell::shell_info(&shell.json.0);
    let runtime = agents::native_runtime(&Value::String(shell_type))
        .filter(|runtime| *runtime != "acp")
        .ok_or_else(|| {
            execution_error(
                "agent_shell_unavailable",
                "Agent shell does not support shared cloud model execution",
            )
        })?;
    let cache = crate::task_skills::kinds::KindCacheStore::new(
        lookup.mysql,
        lookup.redis,
        lookup.entity_resolvers.execution_directory(erp.as_ref()),
        &resolvers,
    );
    let chain = ghost::load_ghost_chain(
        &cache,
        leader.owner,
        &leader.ghost_namespace,
        &leader.ghost_name,
    )
    .await
    .map_err(|_| {
        execution_error(
            "agent_capabilities_unavailable",
            "Agent capabilities unavailable",
        )
    })?;
    compile_leader(leader, runtime, &chain, device_owner)
}

fn compile_leader(
    leader: Leader,
    runtime: &'static str,
    chain: &[ghost::GhostNode],
    device_owner: i64,
) -> Result<Definition, FastApiError> {
    let own = chain
        .last()
        .ok_or_else(|| invalid("Agent definition unavailable"))?;
    let base = own.spec["systemPrompt"].as_str().unwrap_or_default();
    let member = leader.member_prompt.unwrap_or_default();
    let capabilities = if leader.follow_device != 0 {
        ghost::MergedGhostCapabilities::default()
    } else {
        ghost::merge_ghost_capabilities(chain)
    };
    // A shared definition does not transfer private MCP configuration to another device owner.
    if leader.owner != device_owner && !capabilities.mcp_servers.is_empty() {
        return Err(execution_error(
            "agent_mcp_device_required",
            "Agent MCP requires a device owned by the agent owner",
        ));
    }
    Ok(Definition {
        runtime,
        prompt: format!("{base}\n\n{member}").trim().to_owned(),
        capabilities,
    })
}

struct Turn {
    context: Option<Context>,
    scope: Scope,
    id: String,
    message_id: String,
    owner: i64,
    route: RuntimeRouteIdentity,
    body: Run,
}

impl Turn {
    async fn valid(&self, mysql: &MysqlService) -> bool {
        let Ok(offer) = self.scope.authority(mysql).await else {
            return false;
        };
        let Some(offer) = self.body.selected_offer(offer) else {
            return false;
        };
        self.same_device(mysql, &offer).await
    }

    async fn same_device(&self, mysql: &MysqlService, offer: &AgentOffer) -> bool {
        device(mysql, self.scope.actor, &self.body, offer)
            .await
            .is_ok_and(|(owner, route)| owner == self.owner && route == self.route)
    }

    async fn payload(
        &self,
        lookup: ResourceLookup<'_>,
        auth_config: &AuthConfig,
        erp: &Arc<dyn ErpProvider + Send + Sync>,
        offer: &AgentOffer,
    ) -> Result<Value, FastApiError> {
        let actor = self.scope.actor;
        let user = lookup
            .mysql
            .fetch_one(crate::user_reader::USER_BY_ID_QUERY, (actor,))
            .await
            .map_err(internal)?;
        let selection = self.body.selection(offer, actor)?;
        let mut request = runtime_rpc::direct_execution(
            lookup,
            auth_config,
            runtime_rpc::DirectExecution {
                user: &user,
                task_id: &self.id,
                device_id: &self.route.runtime_device_id,
                message: &self.body.message,
                selection: Some(&selection),
                device_manager_execution_id: None,
                project_group_execution: false,
                offer,
                issue_run: Some(IssueModelRun {
                    issue: self.scope.issue.clone(),
                    team: self.scope.team,
                    actor,
                    run: self.id.clone(),
                    model_grant: offer.model.as_ref().map(|m| m.grant),
                    device_grant: offer.device.map(|d| d.grant),
                }),
                feedback_execution_id: None,
            },
        )
        .await
        .map_err(|_| invalid("Cloud model unavailable"))?;
        let definition = definition(lookup, erp, self.scope.team, self.owner).await?;
        request["system_prompt"] = Value::String(definition.prompt);
        request["mcp_servers"] =
            Value::Array(mcp_servers::request_mcp_servers(&definition.capabilities));
        // The model credential expires at completion, even when the transcript persists.
        request["origin"] = json!({"type":"personal_issue_agent_run"});
        request["standalone_chat_workspace"] = json!(true);
        request["new_session"] = json!(true);
        request["client_user_message_id"] = json!(self.message_id);
        request["runtime_permission_profile"] = json!(":workspace");
        let title = request["task_title"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let mut payload = wework::task_payload(
            request,
            &self.body.message,
            &title,
            &self.id,
            &self.message_id,
            selection,
        );
        payload["runtime"] = json!(definition.runtime);
        payload["additionalSkills"] =
            Value::Array(agents::additional_skills(&definition.capabilities));
        Ok(payload)
    }

    async fn save(
        &self,
        mysql: &MysqlService,
        status: &str,
        output: &str,
    ) -> Result<(), FastApiError> {
        mysql
            .with_transaction(async |tx| inbox::save(tx, self, status, output).await)
            .await
            .map_err(internal)
    }

    async fn cancel(
        &self,
        mysql: &MysqlService,
        redis: Option<&RedisService>,
        socketio_rpc: &Option<Arc<SocketIoRpc>>,
    ) {
        let reply = runtime_rpc::call_on_route(
            mysql,
            redis,
            socketio_rpc,
            self.owner,
            &self.route,
            "runtime.tasks.cancel",
            json!({"taskId":self.id}),
            Duration::from_secs(15),
        )
        .await;
        if !reply.is_ok_and(|result| result["success"] == true) {
            tracing::warn!("Issue run cancellation not acknowledged");
        }
    }

    async fn observe(
        self,
        mysql: MysqlService,
        redis: RedisService,
        socketio_rpc: Option<Arc<SocketIoRpc>>,
        subscription: brz_redis::RedisSubscription,
    ) {
        let snapshot =
            wework::queued_snapshot(&self.id, chrono::Utc::now().timestamp(), "", None, &self.id);
        let response =
            wework::wait_for_terminal(snapshot, subscription, &self.id, &self.message_id);
        let response = tokio::time::timeout(Duration::from_secs(300), response);
        tokio::pin!(response);
        let mut checks = tokio::time::interval(Duration::from_secs(5));
        checks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let result = loop {
            tokio::select! {
                result = &mut response => break result.ok().and_then(Result::ok),
                _ = checks.tick() => if !self.valid(&mysql).await { break None; }
            }
        };
        if result.is_none() {
            self.cancel(&mysql, Some(&redis), &socketio_rpc).await;
        }
        let (status, text) = match result.as_ref() {
            Some(done) if done["status"] == "completed" && self.valid(&mysql).await => (
                "completed",
                done["output"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|item| item["type"] == "message")
                    .flat_map(|item| item["content"].as_array().into_iter().flatten())
                    .filter(|part| part["type"] == "output_text")
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Some(done) if done["status"] == "cancelled" => ("cancelled", String::new()),
            _ => ("failed", String::new()),
        };
        if self.save(&mysql, status, &text).await.is_err() {
            tracing::error!("Unable to store Issue agent result");
        }
    }
}

fn execution_error(code: &str, message: &str) -> FastApiError {
    FastApiError::json_body(
        StatusCode::UNPROCESSABLE_ENTITY,
        json!({"error_code":code,"detail":message}),
    )
}

fn receipt_index(actor: i32, team: i64, issue: &str) -> String {
    wegent_project_participation::assignment_index::index_id(
        "agent-run",
        &format!("{actor}:{team}:{issue}"),
    )
}

#[brz_http_server::post(
    "/api/v1/personal-issues/:issue_id/agents/:team_id/runs",
    api_log = false
)]
#[tracing::instrument(skip_all, name = "collaboration.agent_run")]
#[expect(clippy::too_many_arguments, reason = "Breeze route parameters")]
async fn start(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] entity_resolvers: &EntityResolvers,
    #[inject(auth_config)] auth_config: &AuthConfig,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    #[inject(socketio_rpc)] socketio_rpc: &Option<Arc<SocketIoRpc>>,
    #[auth] user: SessionUser,
    issue_id: &str,
    team_id: i64,
    body: Run,
) -> Result<Value, FastApiError> {
    if body.message.trim().is_empty() {
        return Err(invalid("Empty message"));
    }
    let scope = Scope {
        instance: body.instance_id.clone(),
        actor: user.id,
        team: team_id,
        issue: issue_id.to_owned(),
    };
    let run_id = scope.run_id(body.request_id.as_deref())?;
    let offer = body
        .selected_offer(scope.authority(mysql).await?)
        .ok_or_else(|| {
            execution_error(
                "agent_offer_changed",
                "Agent resource authorization changed",
            )
        })?;
    let (owner, route) = device(mysql, user.id, &body, &offer).await?;
    let mut turn = Turn {
        context: None,
        scope,
        id: run_id,
        message_id: wework::uuid_v4(),
        owner,
        route,
        body,
    };
    turn.context = Context::new(&turn, &offer)?;
    let mut payload = turn
        .payload(
            ResourceLookup {
                mysql,
                redis: redis.as_ref(),
                entity_resolvers,
            },
            auth_config,
            erp,
            &offer,
        )
        .await?;
    let channel = wework::live_channel(owner, &turn.route.runtime_device_id, &turn.id);
    let redis = redis.as_ref().ok_or_else(FastApiError::internal)?;
    let subscription = redis
        .subscribe(channel.as_str())
        .await
        .map_err(|_| FastApiError::internal())?;
    if !turn.same_device(mysql, &offer).await {
        return Err(missing());
    }
    match mysql
        .with_transaction(async |tx| inbox::reserve(tx, &mut turn).await)
        .await
        .map_err(internal)?
    {
        Admission::Accepted => {}
        Admission::Replay => {
            return receipt(
                mysql,
                user.id,
                issue_id,
                team_id,
                &turn.id,
                ReceiptQuery { history: true },
            )
            .await;
        }
        Admission::Conflict => {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Request id already used",
            ));
        }
        Admission::Retired => return Err(missing()),
        Admission::Active => {
            return Err(FastApiError::json_body(
                StatusCode::CONFLICT,
                json!({"error_code":"agent_run_active","detail":"An execution is already in progress"}),
            ));
        }
    }
    if let Some(context) = &turn.context {
        context.apply(&mut payload);
    }
    let response = runtime_rpc::call_on_route(
        mysql,
        Some(redis),
        socketio_rpc,
        owner,
        &turn.route,
        "runtime.tasks.create",
        payload,
        Duration::from_secs(30),
    )
    .await;
    match response {
        Ok(reply)
            if reply["success"] != false
                && reply["accepted"] != false
                && (reply["success"] == true || reply["accepted"] == true) => {}
        Ok(reply) => {
            turn.save(mysql, "failed", "").await?;
            let code = reply["code"].as_str().unwrap_or("unknown");
            tracing::warn!(code, "Personal issue execution rejected");
            if code == "remote_control_disabled" {
                return Err(FastApiError::json_body(
                    StatusCode::FORBIDDEN,
                    json!({"error_code":code,"detail":"Device owner must enable remote task creation on this device"}),
                ));
            }
            return Err(invalid("Execution rejected by the device"));
        }
        Err(error) => {
            tracing::warn!(%error, "Personal issue dispatch failed");
            turn.cancel(mysql, Some(redis), socketio_rpc).await;
            turn.save(mysql, "failed", "").await?;
            return Err(invalid("Device unavailable"));
        }
    }
    let mut reply = json!({"run_id":turn.id,"status":"running"});
    if let Some(address) = &turn.scope.instance {
        reply["instance_id"] = json!(address);
    }
    tokio::spawn(turn.observe(
        mysql.clone(),
        redis.clone(),
        socketio_rpc.clone(),
        subscription,
    ));
    Ok(reply)
}

#[brz_http_server::get(
    "/api/v1/personal-issues/:issue_id/agents/:team_id/runs",
    api_log = false
)]
async fn latest(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    issue_id: &str,
    team_id: i64,
    query: Query<ReceiptQuery>,
) -> Result<Value, FastApiError> {
    let key = receipt_index(user.id, team_id, issue_id);
    let row:Option<(String,)> = mysql.fetch_optional(
        "SELECT task_id FROM loop_items WHERE id=? AND resource_type='agent_run_index' AND created_by_user_id=? AND assignee_team_id=? AND loop_item_id=?",
        (key.as_str(),user.id,team_id,issue_id)
    ).await.map_err(internal)?;
    match row {
        Some((id,)) => receipt(mysql, user.id, issue_id, team_id, &id, query.0).await,
        None => Ok(Value::Null),
    }
}

#[brz_http_server::get(
    "/api/v1/personal-issues/:issue_id/agents/:team_id/runs/:run_id",
    api_log = false
)]
async fn read(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    issue_id: &str,
    team_id: i64,
    run_id: &str,
    query: Query<ReceiptQuery>,
) -> Result<Value, FastApiError> {
    receipt(mysql, user.id, issue_id, team_id, run_id, query.0).await
}

#[cfg(test)]
pub(super) async fn verify_receipt_recovery(
    state: &crate::AppState,
    issue: &str,
    user: fn(i32) -> SessionUser,
) {
    binding::tests::verify(state, issue, user).await;
    let current_run = async |actor, team| {
        latest(
            &state.mysql,
            user(actor),
            issue,
            team,
            Query(Default::default()),
        )
        .await
        .unwrap()
    };
    let submit = async |id: &str| {
        let scope = Scope {
            actor: 7,
            team: 3101,
            issue: issue.into(),
            instance: None,
        };
        matches!(
            state
                .mysql
                .with_transaction(async |tx| inbox::admit(tx, &scope, id, None).await)
                .await
                .unwrap(),
            Admission::Accepted
        )
    };
    assert!(current_run(7, 3101).await.is_null());
    assert!(submit("first-turn").await);
    assert!(!submit("blocked-turn").await);
    let current = current_run(7, 3101).await;
    assert_eq!(current["run_id"], "first-turn");
    assert_eq!(current["status"], "running");
    assert!(current_run(8, 3101).await.is_null());
    assert!(current_run(7, 3102).await.is_null());
    state
        .mysql
        .execute(
            "UPDATE loop_items SET status='completed',description='done' WHERE id='first-turn'",
            (),
        )
        .await
        .unwrap();
    assert!(submit("second-turn").await);
    assert_eq!(current_run(7, 3101).await["run_id"], "second-turn");
    assert_eq!(
        receipt(
            &state.mysql,
            7,
            issue,
            3101,
            "first-turn",
            ReceiptQuery::default()
        )
        .await
        .unwrap(),
        json!({"run_id":"first-turn","status":"completed","output":"done"})
    );
    inbox::verify(state, issue, user).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::loop_item_executions::agent_offer::{DeviceOffer, ModelOffer};

    #[test]
    fn shared_leader_keeps_skill_scope_and_does_not_export_mcp_credentials() {
        let leader = |follow_device| Leader {
            owner: 5,
            shell_ref: brz_mysql::Json(json!({"name":"claude-code"})),
            ghost_name: "review".into(),
            ghost_namespace: "group".into(),
            follow_device,
            member_prompt: Some("leader".into()),
        };
        let chain = [ghost::GhostNode {
            namespace: "group".into(),
            spec: json!({"systemPrompt":"review","skills":["audit"],
                "skill_refs":{"audit":{"namespace":"tools","private":"never copy"}},
                "mcpServers":{"internal":{"headers":{"Authorization":"private"}}}}),
        }];
        assert!(compile_leader(leader(0), "claude_code", &chain, 6).is_err());
        let local = compile_leader(leader(0), "claude_code", &chain, 5).unwrap();
        assert_eq!(local.prompt, "review\n\nleader");
        assert_eq!(
            agents::additional_skills(&local.capabilities),
            vec![json!({"name":"audit","namespace":"tools"})]
        );
        let device = compile_leader(leader(1), "claude_code", &chain, 6).unwrap();
        assert!(device.capabilities.mcp_servers.is_empty());
        assert!(device.capabilities.skills.is_empty());
    }

    #[test]
    fn stale_grants_and_mixed_credentials_cannot_override_the_live_offer() {
        let mut offer = AgentOffer {
            device: Some(DeviceOffer {
                resource: 45,
                grant: 51,
                owner: 7,
                group: false,
            }),
            model: Some(ModelOffer {
                resource: 89,
                grant: 52,
                owner: 8,
                grantor: 7,
                name: "qa-model".into(),
                namespace: "qa-group".into(),
            }),
        };
        let mut body: Run = serde_json::from_value(json!({
            "device_grant_id":"51","model_grant_id":"52","message":"review"
        }))
        .unwrap();
        assert!(body.selected_offer(offer.clone()).is_some());
        assert_eq!(
            body.selection(&offer, 9).unwrap()["options"]["weworkCloudModelResourceUserId"],
            "8"
        );
        body.device_id = Some("other".into());
        assert!(body.selected_offer(offer.clone()).is_none());
        body.device_grant_id = None;
        let personal_device = body.selected_offer(offer.clone()).unwrap();
        assert!(personal_device.device.is_none());
        assert_eq!(personal_device.model.unwrap().grant, 52);
        body.device_grant_id = Some("51".into());
        body.device_id = None;
        offer.model.as_mut().unwrap().grant = 53;
        assert!(body.selected_offer(offer.clone()).is_none());
        offer.model = None;
        assert!(body.selected_offer(offer.clone()).is_none());
        assert!(serde_json::from_value::<Run>(json!({"message":"review","model":{"name":"x","type":"user","namespace":"default","api_key":"x"}})).is_err());
    }
}
