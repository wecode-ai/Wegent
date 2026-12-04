//! Specialist tasks share the existing stand-in task lifecycle.
use super::stand_in_task_results::completion_generation;
use super::*;
use crate::protocol::StandInTaskPermissions;
use crate::task_runtime::personal_stand_in::{
    routine_issue_delegation_allowed, stand_in_team, supports_role_delegation,
    supports_routine_issue_delegation, team_scope_id, RoutineIssueOperation,
};
use crate::task_runtime::{
    mcp::StandInMcpIdentity, personal_stand_in::stand_in_identities, TaskRuntimeError,
};
use sha2::{Digest, Sha256};

mod branches;
mod continuation;
use continuation::role_dependencies;
mod remote;

pub(super) const MAX_ROLE_TASKS: usize = 16;

pub(super) fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "An owned personal assistant task is required",
    )
}

pub(super) fn owned_role_task(link: &RuntimeTaskLink, user: i64, device: &str) -> bool {
    let origin = &link.runtime_handle["origin"];
    !link.ephemeral
        && origin["userId"] == user
        && origin["deviceId"] == device
        && link.runtime_handle["executionRequest"]["user_id"] == user
}

pub(super) fn remote_role_intent_matches_link(link: &RuntimeTaskLink, intent: &Value) -> bool {
    role_intent_matches_link(link, intent)
        && link.runtime_handle["origin"]["sourceDeviceId"] == intent["sourceDevice"]
}

pub(super) fn role_intent_matches_link(link: &RuntimeTaskLink, intent: &Value) -> bool {
    let origin = &link.runtime_handle["origin"];
    origin["type"] == "stand_in_task"
        && origin["standInId"] == intent["roleId"]
        && origin["sourceTaskId"] == intent["sourceTaskId"]
        && origin["roleDelegation"] == intent["roleDelegation"]
}

impl RuntimeWorkRpcHandler {
    async fn validate_routine_role_model(&self, role: &Value) -> Result<(), AppIpcError> {
        let mut config = role.clone();
        config
            .as_object_mut()
            .ok_or_else(denied)?
            .remove("workspace");
        let payload = self.prepare_stand_in_execution(
            json!({"title":"Routine Issue model availability","message":"","origin":{"type":"stand_in_task","initiatedBy":"stand_in","userId":role["userId"]}}),
            &config,
        ).await?;
        self.validate_routine_worker_route(&payload)
    }

    pub(super) fn validate_routine_worker_route(&self, payload: &Value) -> Result<(), AppIpcError> {
        if payload["runtime"] != "codex" {
            return Err(AppIpcError::new(
                "role_unavailable",
                "Routine Issue delegation requires a tool-free Codex role",
            ));
        }
        let mut request = execution_request(payload).ok_or_else(denied)?;
        self.resolve_local_model_reference(
            &mut request,
            runtime_task_id(payload).as_deref().unwrap_or_default(),
        )?;
        crate::agents::validate_routine_issue_model_route(&request)
            .map_err(|error| AppIpcError::new("role_unavailable", error))
    }

    pub(super) async fn validate_routine_issue_target(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        settings: &Value,
        target: &str,
        user: i64,
    ) -> Result<Value, AppIpcError> {
        let origin = &actor.runtime_handle["origin"];
        if !supports_routine_issue_delegation(origin)
            || origin["runtimeTaskId"] != actor.local_task_id
            || !owned_role_task(actor, user, &self.device_id)
            || !settings["lifecycle"]["status"].is_null()
        {
            return Err(denied());
        }
        let source_role = stand_in_identities(settings)
            .into_iter()
            .find(|role| {
                role["id"] == origin["standInId"]
                    && self.stand_in_role_runs_here(role)
                    && routine_issue_delegation_allowed(role, target)
            })
            .ok_or_else(denied)?;
        let (issue, config) = self
            .validated_issue_followup(store, user, &source_role, origin, true, true)
            .await?;
        if origin["askBeforeAct"] == false && config["handlingPolicy"]["askBeforeAct"] != false {
            return Err(denied());
        }
        if origin["projectStore"] == "cloud" && issue["permissions"]["execute"] != true {
            return Err(denied());
        }
        Ok(issue)
    }

    pub(super) fn has_current_stand_in_owner_request(&self, actor: &RuntimeTaskLink) -> bool {
        let owner = &actor.runtime_handle["executionRequest"]
            [super::stand_in_proposal_continuations::OWNER];
        owner["cancelled"] == false
            && self
                .current_stand_in_owner_request(&actor.local_task_id)
                .as_ref()
                == Some(owner)
    }

    pub(super) async fn request_role_retry(&self, payload: Value) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        let conversation = super::stand_in_tasks::required(&payload, "taskId")?;
        let root = super::stand_in_tasks::required(&payload, "root")?;
        let id = super::stand_in_tasks::required(&payload, "branchTaskId")?;
        let attempt = payload["attempt"].as_u64().ok_or_else(denied)?;
        let reconciliation = self.task_send_gate(&format!("stand-in-role-relay:{user}"));
        let _reconciliation = reconciliation.lock().await;
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _guard = gate.lock().await;
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        if !store
            .owns_stand_in_role_branch(user, &self.device_id, conversation, root, id)
            .map_err(super::stand_in::settings_error)?
        {
            return Err(denied());
        }
        let row = store
            .stand_in_role_request(id, user)
            .map_err(super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        if row["intent"]["roleDelegation"]["routineIssueOperation"].is_string() {
            let actor = self.local_task_link(conversation).ok_or_else(denied)?;
            let settings = store
                .personal_stand_in(user, &self.device_id)
                .map_err(super::stand_in::settings_error)?;
            let target = row["intent"]["roleId"].as_str().ok_or_else(denied)?;
            self.validate_routine_issue_target(&store, &actor, &settings, target, user)
                .await?;
            if row["intent"]["targetDevice"] == self.device_id {
                let role = stand_in_identities(&settings)
                    .into_iter()
                    .find(|role| {
                        role["id"] == target
                            && role["enabled"] == true
                            && role["executionDeviceId"] == self.device_id
                    })
                    .ok_or_else(|| {
                        AppIpcError::new("role_unavailable", "The specialist role is unavailable")
                    })?;
                self.validate_routine_role_model(&role).await?;
            }
        }
        if role_request_is_retry(&row)
            && attempt
                .checked_add(1)
                .is_some_and(|next| row["attempt"] == next)
        {
            return Ok(json!({"accepted":true}));
        }
        let native_failed = row["intent"]["sourceRoute"].is_null()
            && self.local_task_link(id).is_some_and(|link| {
                owned_role_task(&link, user, &self.device_id)
                    && link.status == "failed"
                    && !self.is_busy_local_task(id)
                    && role_attempt(&link) == attempt
            });
        let recorded_failure = row["resultStatus"] == "failed" || row["terminalError"].is_string();
        if !(native_failed || recorded_failure)
            || !store
                .retry_stand_in_role_request(id, user, attempt)
                .map_err(reservation_error)?
        {
            return Err(AppIpcError::new(
                "conflict",
                "This attempt is no longer eligible for retry",
            ));
        }
        Ok(json!({"accepted":true}))
    }

    pub(super) async fn role_delegation_operation(
        &self,
        identity: &StandInMcpIdentity,
        name: &str,
        args: &Value,
        caller_command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let actor = self.local_task_link(&identity.task_id).ok_or_else(denied)?;
        let origin = &actor.runtime_handle["origin"];
        let branch = &origin["roleDelegation"];
        let delegation = &actor.runtime_handle["executionRequest"]["standInDelegation"];
        let identity_conversation = supports_role_delegation(origin);
        let routine_issue = supports_routine_issue_delegation(origin);
        if (routine_issue
            && (origin["runtimeTaskId"] != identity.task_id
                || caller_command.is_none()
                || name == "delegate_role_task"))
            || (!routine_issue && name == "delegate_routine_issue")
        {
            return Err(denied());
        }
        if identity.device != self.device_id
            || !owned_role_task(&actor, identity.user, &self.device_id)
            || matches!(actor.status.as_str(), "archived" | "cancelled")
            || !continuation::matches_delegation_command(&actor, caller_command, false)
            || identity.work.is_some()
            || identity.role.as_deref() != origin["standInId"].as_str()
            || !(identity_conversation
                || routine_issue
                || (origin["type"] == "stand_in_task"
                    && branch.is_object()
                    && branch["routineIssueOperation"].is_null()
                    && delegation["roleDelegation"] == *branch
                    && delegation["userId"] == identity.user
                    && delegation["sourceTaskId"] == origin["sourceTaskId"]))
        {
            return Err(denied());
        }
        if !identity_conversation && branch["team"] == true {
            return Err(denied());
        }
        if name == "list_role_tasks" {
            if routine_issue && !args.as_object().is_some_and(|fields| fields.is_empty()) {
                return Err(denied());
            }
            let optional = |key: &str| args.get(key).filter(|value| !value.is_null());
            return match (optional("scope"), optional("cursor")) {
                (None, None) => {
                    let mut group = self.role_task_status(identity, &delegation_root(&actor)?)?;
                    if group["tasks"].as_array().is_some_and(Vec::is_empty)
                        && continuation::matches_delegation_command(&actor, caller_command, true)
                    {
                        group["previousAssignments"] = self
                            .direct_role_task_history(&actor, identity, caller_command, None)
                            .await?;
                    }
                    Ok(group)
                }
                (Some(scope), cursor) if scope == "conversation" => {
                    self.direct_role_task_history(&actor, identity, caller_command, cursor)
                        .await
                }
                _ => Err(AppIpcError::new(
                    "bad_request",
                    "Invalid role task list scope",
                )),
            };
        }
        if identity_conversation && !self.has_current_stand_in_owner_request(&actor) {
            return Err(denied());
        }
        let gate = self.task_send_gate(&format!("stand-in-processing:{}", identity.user));
        let creates_branch = matches!(name, "delegate_role_task" | "delegate_routine_issue");
        let _guard = if creates_branch {
            Some(gate.lock().await)
        } else {
            None
        };
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        if creates_branch
            && store
                .stand_in_role_cancellation(&identity.task_id, identity.user)
                .map_err(super::stand_in::settings_error)?
                .is_some()
        {
            return Err(AppIpcError::new(
                "delegation_cancelled",
                "This branch was cancelled",
            ));
        }
        let settings = store
            .personal_stand_in(identity.user, &self.device_id)
            .map_err(super::stand_in::settings_error)?;
        let roles = actor_role_directory(&actor, &settings, &delegation["roleDirectory"]);
        let actor_role = identity.role.as_deref().unwrap_or("@primary");
        let source_role = routine_issue
            .then(|| {
                stand_in_identities(&settings)
                    .into_iter()
                    .find(|role| role["id"] == actor_role)
            })
            .flatten();
        if routine_issue && (source_role.is_none() || !settings["lifecycle"]["status"].is_null()) {
            return Err(denied());
        }
        let roles: Vec<_> = roles
            .into_iter()
            .filter(|role| {
                !routine_issue
                    || (role["enabled"] == true
                        && role["id"].as_str().is_some_and(|id| {
                            source_role
                                .as_ref()
                                .is_some_and(|source| routine_issue_delegation_allowed(source, id))
                        }))
            })
            .collect();
        if name == "list_delegate_roles" {
            if routine_issue {
                if let Some(role_id) = roles.first().and_then(|role| role["id"].as_str()) {
                    self.validate_routine_issue_target(
                        &store,
                        &actor,
                        &settings,
                        role_id,
                        identity.user,
                    )
                    .await?;
                }
            }
            let team = team_scope_id(&origin["conversationScope"])
                .and_then(|id| stand_in_team(&settings, id))
                .filter(|team| team.lead_id == actor_role);
            let mut routine_availability = HashMap::new();
            if routine_issue {
                for role in &roles {
                    let Some(id) = role["id"].as_str() else {
                        continue;
                    };
                    if role["executionDeviceId"] == self.device_id {
                        routine_availability.insert(
                            id,
                            json!(self.validate_routine_role_model(role).await.is_ok()),
                        );
                    } else {
                        // The remote device owns its provider configuration. Its route
                        // is checked there before any worker is created.
                        routine_availability.insert(id, Value::Null);
                    }
                }
            }
            let mut directory = json!({
                "roles":roles.iter().filter(|role| role["id"] != "@primary"
                    && (team.is_none() || role["id"] != actor_role))
                .map(|role| {
                    let mut entry = json!({"id":role["id"],"name":role["name"],"responsibilities":if routine_issue { Value::Null } else { role["prompt"].clone() },
                        "enabled":role["enabled"],"deviceId":role["executionDeviceId"],
                        "available":role["enabled"] == true && (role["executionDeviceId"] == self.device_id
                            || self.require_runtime_connection().is_ok())});
                    if routine_issue {
                        entry["available"] = role["id"].as_str().and_then(|id| routine_availability.get(id)).cloned().unwrap_or(Value::Null);
                    }
                    if let Some(duty) = role.get("teamDuty") {
                        entry["teamDuty"] = duty.clone();
                    }
                    entry
                })
                .collect::<Vec<_>>()
            });
            if let Some(team) = team {
                directory["teamLeadDuty"] = json!(team.members.get(actor_role));
            }
            return Ok(directory);
        }
        let role_id = super::stand_in_tasks::required(args, "roleId")?;
        let mut role = roles
            .into_iter()
            .find(|role| {
                role["id"] == role_id && role["id"] != "@primary" && role["enabled"] == true
            })
            .ok_or_else(|| AppIpcError::new("role_unavailable", "Role is paused or unavailable"))?;
        if !settings["lifecycle"]["status"].is_null()
            || (actor_role != "@primary"
                && !settings["roles"].as_array().is_some_and(|roles| {
                    roles
                        .iter()
                        .any(|role| role["id"] == actor_role && role["enabled"] == true)
                }))
        {
            return Err(denied());
        }
        let mut metadata = delegation_metadata(&actor, actor_role, role_id)?;
        let routine_args = if routine_issue {
            let operation: RoutineIssueOperation =
                serde_json::from_value(args["operation"].clone()).map_err(|_| denied())?;
            if !args.as_object().is_some_and(|fields| {
                fields
                    .keys()
                    .all(|key| matches!(key.as_str(), "roleId" | "requestId" | "operation"))
            }) {
                return Err(denied());
            }
            let issue = self
                .validate_routine_issue_target(&store, &actor, &settings, role_id, identity.user)
                .await?;
            if role["executionDeviceId"] == self.device_id {
                self.validate_routine_role_model(&role).await?;
            }
            metadata["routineIssueOperation"] = json!(operation);
            Some(
                json!({"roleId":role_id,"requestId":args["requestId"],"title":routine_issue_title(operation),"message":routine_issue_data(&issue)}),
            )
        } else {
            None
        };
        let args = routine_args.as_ref().unwrap_or(args);
        let root = metadata["root"].as_str().ok_or_else(denied)?;
        let request = super::stand_in_tasks::required(args, "requestId")?;
        let brief = super::stand_in_tasks::required(args, "message")?;
        let message = if routine_issue {
            brief.to_owned()
        } else {
            role["teamDuty"]
                .as_str()
                .filter(|duty| !duty.trim().is_empty())
                .map_or_else(
                    || brief.to_owned(),
                    |duty| format!("Team duty: {duty}\n\n{brief}"),
                )
        };
        let mut intent = json!({
            "sourceDevice":self.device_id, "sourceTaskId":identity.task_id,
            "targetDevice":role["executionDeviceId"], "roleId":role_id, "roleName":role["name"],
            "roleDelegation":metadata, "requestId":request, "message":message, "requestBrief":brief
        });
        let dependencies = role_dependencies(args)?;
        if !dependencies.is_null() {
            intent["dependsOn"] = dependencies;
        }
        if let Some(task_id) = args.get("taskId") {
            intent["taskId"] = task_id.clone();
            return self
                .continue_role_task(&store, &actor, &mut role, intent, caller_command, None)
                .await;
        }
        let id = role_task_id(root, &identity.task_id, request);
        let target = role["executionDeviceId"].as_str().ok_or_else(denied)?;
        let connection = if target == self.device_id {
            None
        } else {
            let connection = self.require_runtime_connection()?;
            if Self::connected_runtime_user(&connection).await? != identity.user {
                return Err(denied());
            }
            Some(connection)
        };
        let source_route = connection
            .as_ref()
            .map(|_| self.cloud_device_id())
            .transpose()?;
        intent["sourceRoute"] = json!(source_route);
        intent["backendUrl"] = json!(connection
            .as_ref()
            .map(|connection| &connection.backend_url));
        intent["title"] = json!(super::stand_in_tasks::required(args, "title")?);
        let reservation = self
            .with_current_delegation_command(&actor, caller_command, false, || {
                if routine_issue
                    && store.personal_stand_in(identity.user, &self.device_id)?["version"]
                        != settings["version"]
                {
                    return Err(TaskRuntimeError::Invalid(
                        "Routine Issue delegation authorization changed".into(),
                    ));
                }
                store.reserve_stand_in_role_request(
                    &id,
                    identity.user,
                    root,
                    &intent,
                    MAX_ROLE_TASKS,
                )
            })
            .await?;
        let intent = &reservation["intent"];
        if reservation["alreadyAccepted"] == true
            && reservation["cancelRequested"] != true
            && (reservation["attempt"].as_u64().unwrap_or(0) > 0
                || !reservation["taskAddress"].is_null()
                || !reservation["terminalError"].is_null())
        {
            return Ok(self.role_submission_response(identity.user, &id, &reservation, true));
        }
        if reservation["cancelRequested"] == true {
            return Ok(
                json!({"accepted":false,"taskId":id,"deviceId":target,"status":"cancelling"}),
            );
        }
        if source_route.is_some() || intent["dependsOn"].is_array() {
            let status = remote_role_status(&reservation);
            return Ok(
                json!({"accepted":status != "failed","taskId":id,"deviceId":target,
                "status":status,"alreadyAccepted":reservation["alreadyAccepted"] == true,"errorCode":reservation["terminalError"]}),
            );
        }
        if let Some(link) = self.local_task_link(&id) {
            let existing = &link.runtime_handle["origin"];
            if !owned_role_task(&link, identity.user, &self.device_id)
                || existing["standInId"] != role_id
                || existing["sourceTaskId"] != identity.task_id
            {
                return Err(denied());
            }
            store
                .record_stand_in_role_task_address(&id, identity.user, 0, &self.device_id)
                .map_err(super::stand_in::settings_error)?;
            return Ok(json!({"taskId":id,"status":link.status,"alreadyExists":true}));
        }
        role["handlingPolicy"] = json!({"automatic":true,"askBeforeAct":true});
        let result = self
            .start_delegated_task(
                intent,
                &id,
                &role,
                json!({
                    "userId": identity.user, "sourceTaskId": identity.task_id,
                    "askBeforeAct": true, "readSources": [], "roleDelegation": metadata,
                    "roleDirectory": delegation["roleDirectory"],
                }),
                Some(if routine_issue {
                    StandInTaskPermissions::default()
                } else {
                    StandInTaskPermissions::from_role(&role)
                }),
                identity_conversation.then_some(&actor),
            )
            .await;
        match &result {
            Ok(result) if result["accepted"] == true => {
                store.record_stand_in_role_task_address(&id, identity.user, 0, &self.device_id)
            }
            outcome => {
                let code = match outcome {
                    Err(error) => &error.code,
                    Ok(result) => result["code"].as_str().unwrap_or("dispatch_rejected"),
                };
                store.record_stand_in_role_route_failure(&id, identity.user, 0, code, false)
            }
        }
        .map_err(super::stand_in::settings_error)?;
        result
    }

    async fn direct_role_task_history(
        &self,
        actor: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        caller_command: Option<&str>,
        cursor: Option<&Value>,
    ) -> Result<Value, AppIpcError> {
        let before: Option<(String, String)> = cursor
            .map(|value| {
                value
                    .as_str()
                    .filter(|key| key.len() <= 1024)
                    .and_then(|key| serde_json::from_str(key).ok())
                    .ok_or_else(|| {
                        AppIpcError::new("bad_request", "Invalid role task history cursor")
                    })
            })
            .transpose()?;
        self.with_current_delegation_command(actor, caller_command, true, || {
            LocalTaskStore::open(self.task_store_path.as_ref())?.direct_role_request_page(
                identity.user,
                &identity.device,
                &identity.task_id,
                before
                    .as_ref()
                    .map(|(date, id)| (date.as_str(), id.as_str())),
            )
        })
        .await
    }

    fn role_task_status(
        &self,
        identity: &StandInMcpIdentity,
        root: &str,
    ) -> Result<Value, AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let mut tasks = Vec::new();
        let mut local_ids = HashSet::new();
        for link in self.local_task_links(false) {
            let origin = &link.runtime_handle["origin"];
            if !owned_role_task(&link, identity.user, &self.device_id)
                || origin["roleDelegation"]["root"] != root
                || !origin["roleDelegation"]["ancestors"]
                    .as_array()
                    .is_some_and(|ancestors| ancestors.iter().any(|id| id == &identity.task_id))
            {
                continue;
            }
            let error = if link.status == "failed" {
                role_failure_error_code(&link)
            } else {
                link.runtime_handle["lastErrorCode"].clone()
            };
            let mut row = json!({"taskId":link.local_task_id,"parentTaskId":origin["sourceTaskId"],
                "roleId":origin["standInId"],"title":link.title,"status":link.status,
                "interaction":link.interaction_status,"errorCode":error});
            if let Some(request) = store
                .stand_in_role_request(&link.local_task_id, identity.user)
                .map_err(super::stand_in::settings_error)?
                .filter(|request| {
                    let intent = &request["intent"];
                    request["root"] == root
                        && intent["sourceRoute"].is_null()
                        && intent["sourceDevice"] == self.device_id
                        && intent["targetDevice"] == self.device_id
                        && role_intent_matches_link(&link, intent)
                        && request["attempt"].as_u64().unwrap_or(0) > role_attempt(&link)
                })
            {
                let status = remote_role_status(&request);
                row["status"] = json!(if status == "dispatched" {
                    if role_request_is_retry(&request) {
                        "retrying"
                    } else {
                        "running"
                    }
                } else {
                    status
                });
                row["interaction"] = Value::Null;
                row["errorCode"] = request["lastError"].clone();
            }
            local_ids.insert(link.local_task_id);
            tasks.push(row);
        }
        let additional = store
            .remote_stand_in_role_requests(identity.user, &self.device_id, root)
            .map_err(super::stand_in::settings_error)?;
        tasks.extend(additional.into_iter().filter_map(|(id, metadata)| {
            let intent = &metadata["intent"];
            if local_ids.contains(&id) || !intent["roleDelegation"]["ancestors"]
                .as_array()
                .is_some_and(|path| path.iter().any(|ancestor| ancestor == &identity.task_id))
            {
                return None;
            }
            Some(
                json!({"taskId":id,"parentTaskId":intent["sourceTaskId"],"roleId":intent["roleId"],
                "title":intent["title"],"deviceId":intent["targetDevice"],"status":remote_role_status(&metadata),
                "errorCode":metadata["lastError"]}),
            )
        }));
        Ok(json!({"tasks":tasks}))
    }
}

fn routine_issue_title(operation: RoutineIssueOperation) -> &'static str {
    match operation {
        RoutineIssueOperation::Summarize => "Issue summary",
        RoutineIssueOperation::Classify => "Issue classification",
        RoutineIssueOperation::StatusSummary => "Issue status summary",
    }
}

pub(super) fn routine_issue_data(issue: &Value) -> String {
    let bounded = |key: &str, limit| {
        let mut chars = issue[key].as_str().unwrap_or_default().chars();
        let mut text = chars.by_ref().take(limit).collect::<String>();
        if chars.next().is_some() {
            text.push_str(" [truncated]");
        }
        text
    };
    json!({
        "title":bounded("title", 300),"description":bounded("description", 4000),
        "status":bounded("status", 64),"priority":bounded("priority", 64)
    })
    .to_string()
}

pub(super) fn role_attempt(link: &RuntimeTaskLink) -> u64 {
    link.runtime_handle["executionRequest"]["standInDelegation"]["attempt"]
        .as_u64()
        .unwrap_or(0)
}

fn role_failure_error_code(link: &RuntimeTaskLink) -> Value {
    let recorded = &link.runtime_handle["standInResult"];
    if recorded.is_null() {
        return link.runtime_handle["lastErrorCode"].clone();
    }
    if recorded["status"] == "failed"
        && recorded["generation"] == completion_generation(&link.runtime_handle)
    {
        return recorded["errorCode"].clone();
    }
    Value::Null
}

fn remote_role_status(metadata: &Value) -> &str {
    if metadata["cancelRequested"] == true && metadata["resultReceipt"].is_null() {
        if metadata["resultStatus"] == "cancelling_waiting_for_device" {
            "cancelling_waiting_for_device"
        } else {
            "cancelling"
        }
    } else if let Some(status) = metadata["resultStatus"].as_str() {
        status
    } else if metadata["terminalError"].is_string() {
        "failed"
    } else if metadata["taskAddress"].is_object() {
        "dispatched"
    } else if metadata["intent"]["dependsOn"].is_array()
        && !metadata["dependencyEvidence"].is_array()
    {
        if metadata["dependencyStatus"] == "blocked_by_dependency" {
            "blocked_by_dependency"
        } else {
            "waiting_for_dependencies"
        }
    } else if role_request_is_retry(metadata) {
        "retrying"
    } else if metadata["intent"]["sourceRoute"].is_null() {
        "running"
    } else {
        "waiting_for_device"
    }
}

pub(super) fn role_request_is_retry(request: &Value) -> bool {
    // Before follow-ups, a nonzero attempt always meant a manual retry.
    request["retrying"]
        .as_bool()
        .unwrap_or_else(|| request["attempt"].as_u64().unwrap_or(0) > 0)
}

pub(super) fn actor_role_directory(
    actor: &RuntimeTaskLink,
    settings: &Value,
    routes: &Value,
) -> Vec<Value> {
    let origin = &actor.runtime_handle["origin"];
    let mut roles = role_directory(settings, routes);
    if let Some(id) = team_scope_id(&origin["conversationScope"]) {
        let Some(team) = stand_in_team(settings, id)
            .filter(|team| team.lead_id == origin["standInId"].as_str().unwrap_or("@primary"))
        else {
            return Vec::new();
        };
        // An explicit member device belongs to this team. The destination
        // independently verifies the current owner, role and enabled state.
        let mut routes = team.member_routes;
        roles.retain_mut(|role| {
            let Some(id) = role["id"].as_str() else {
                return false;
            };
            let Some(duty) = team.members.get(id) else {
                return false;
            };
            if let Some(route) = routes.get(id) {
                if role["executionDeviceId"] != route.execution_device_id {
                    return false;
                }
                routes.remove(id);
            }
            role["teamDuty"] = json!(duty);
            true
        });
        roles.extend(routes.into_iter().filter_map(|(id, route)| {
            let duty = team.members.get(&id)?;
            (route.execution_device_id != settings["executionDeviceId"]).then(|| {
                json!({"id":id,"name":route.name,"enabled":true,
                    "executionDeviceId":route.execution_device_id,"teamDuty":duty})
            })
        }));
    }
    roles
}

fn role_directory(settings: &Value, verified_routes: &Value) -> Vec<Value> {
    let mut roles = stand_in_identities(settings);
    for route in [&settings["delegationRoutes"], verified_routes]
        .into_iter()
        .flat_map(|routes| routes.as_array().into_iter().flatten())
    {
        // A peer's directory can locate another device. This device always uses
        // its current saved role configuration for local execution.
        if route["executionDeviceId"].is_string()
            && route["executionDeviceId"] != settings["executionDeviceId"]
            && route["id"]
                .as_str()
                .is_some_and(|id| id != "@primary" && !roles.iter().any(|role| role["id"] == id))
        {
            roles.push(route.clone());
        }
    }
    roles
}

fn role_task_id(root: &str, actor: &str, request: &str) -> String {
    format!(
        "stand-in-role-task-{:x}",
        Sha256::digest(json!([root, actor, request]).to_string())
    )
}

pub(super) async fn connect_role_relay(
    connection: &ConnectionConfig,
) -> Result<crate::runtime_work::reader::RuntimeReader, AppIpcError> {
    let request = ExecutionRequest {
        backend_url: Some(connection.backend_url.clone()),
        auth_token: Some(connection.auth_token.clone()),
        ..Default::default()
    };
    crate::runtime_work::reader::RuntimeReader::connect(
        &request,
        connection,
        crate::workbench_control::read_budget::ReadBudget::new(Duration::from_secs(45)),
    )
    .await
}

pub(super) fn reservation_error(error: TaskRuntimeError) -> AppIpcError {
    match error {
        TaskRuntimeError::StandInRoleRequestLimit => {
            AppIpcError::new("delegation_limit", error.to_string())
        }
        TaskRuntimeError::StandInRoleRequestCancelled => {
            AppIpcError::new("delegation_cancelled", error.to_string())
        }
        TaskRuntimeError::StandInRoleDependencyInvalid => {
            AppIpcError::new("delegation_dependency_invalid", error.to_string())
        }
        TaskRuntimeError::StandInRoleTurnIncomplete => {
            AppIpcError::new("conflict", error.to_string())
        }
        TaskRuntimeError::VersionConflict => AppIpcError::new(
            "conflict",
            "The request ID is already bound to a different specialist task",
        ),
        error => super::stand_in::settings_error(error),
    }
}

pub(super) fn retryable_role_dispatch(code: &str) -> bool {
    matches!(
        code,
        "device_offline"
            | "device_disconnected"
            | "device_timeout"
            | "runtime_rpc_timeout"
            | "runtime_route_missing"
            | "cloud_unavailable"
            | "device_query_failed"
            | "query_timeout"
            | "invalid_response"
    )
}

pub(super) fn validate_remote_intent<'a>(
    intent: &'a Value,
    id: &str,
) -> Result<&'a str, AppIpcError> {
    use super::stand_in_tasks::required;
    for key in [
        "title",
        "message",
        "sourceDevice",
        "sourceRoute",
        "targetDevice",
    ] {
        required(intent, key)?;
    }
    let role = required(intent, "roleId")?;
    let source = required(intent, "sourceTaskId")?;
    let request = required(intent, "requestId")?;
    let branch = &intent["roleDelegation"];
    let root = required(branch, "root")?;
    let ancestors = branch["ancestors"].as_array().ok_or_else(denied)?;
    let roles = branch["roles"].as_array().ok_or_else(denied)?;
    let expected = if role == "@primary" {
        let user = intent["userId"].as_i64().ok_or_else(denied)?;
        super::stand_in_tasks::primary_task_id(user, source, request)
    } else {
        if intent.get("execution").is_some() {
            return Err(denied());
        }
        role_task_id(root, source, request)
    };
    if id != expected
        || root.len() != 64
        || !root.bytes().all(|byte| byte.is_ascii_hexdigit())
        || ancestors.last().and_then(Value::as_str) != Some(source)
        || roles.last().and_then(Value::as_str) != Some(role)
        || roles.len() != ancestors.len() + 1
        || ancestors.len() > MAX_ROLE_TASKS
        || !ancestors.iter().all(Value::is_string)
        || roles
            .iter()
            .filter_map(Value::as_str)
            .collect::<HashSet<_>>()
            .len()
            != roles.len()
    {
        return Err(denied());
    }
    Ok(root)
}

fn delegation_root(actor: &RuntimeTaskLink) -> Result<String, AppIpcError> {
    let handle = &actor.runtime_handle;
    let branch = &handle["origin"]["roleDelegation"];
    let request = &handle["executionRequest"];
    if let Some(root) = branch["root"]
        .as_str()
        .or_else(|| request["standInRoleResultRoot"].as_str())
    {
        return Ok(root.to_owned());
    }
    let command = request["runtime_command_id"].as_str().ok_or_else(denied)?;
    Ok(format!(
        "{:x}",
        Sha256::digest(json!([actor.local_task_id, command]).to_string())
    ))
}

pub(super) fn delegation_metadata(
    actor: &RuntimeTaskLink,
    actor_role: &str,
    role: &str,
) -> Result<Value, AppIpcError> {
    let branch = &actor.runtime_handle["origin"]["roleDelegation"];
    let root = delegation_root(actor)?;
    let mut roles = branch["roles"].as_array().cloned().unwrap_or_default();
    if roles.is_empty() {
        roles.push(json!(actor_role));
    }
    if roles.iter().any(|seen| seen == role) {
        return Err(AppIpcError::new(
            "delegation_cycle",
            "This role is already in the current delegation branch",
        ));
    }
    roles.push(json!(role));
    let mut ancestors = branch["ancestors"].as_array().cloned().unwrap_or_default();
    ancestors.push(json!(actor.local_task_id));
    let root_device = branch
        .get("rootDevice")
        .unwrap_or(&actor.runtime_handle["origin"]["deviceId"]);
    let mut metadata =
        json!({"root":root,"roles":roles,"ancestors":ancestors,"rootDevice":root_device});
    if team_scope_id(&actor.runtime_handle["origin"]["conversationScope"]).is_some() {
        metadata["team"] = json!(true);
    }
    Ok(metadata)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_status_distinguishes_legacy_retries_from_followup_work() {
        let mut row = json!({"attempt":1,"intent":{"sourceRoute":"relay"}});
        assert_eq!(remote_role_status(&row), "retrying");
        row["retrying"] = json!(false);
        assert_eq!(remote_role_status(&row), "waiting_for_device");
        row["intent"]["sourceRoute"] = Value::Null;
        assert_eq!(remote_role_status(&row), "running");
        row["intent"]["dependsOn"] = json!(["review"]);
        assert_eq!(remote_role_status(&row), "waiting_for_dependencies");
        row["retrying"] = json!(true);
        row["dependencyStatus"] = json!("blocked_by_dependency");
        assert_eq!(remote_role_status(&row), "blocked_by_dependency");
    }

    #[test]
    fn specialist_directory_adds_verified_routes_without_restoring_revoked_local_roles() {
        let settings = json!({"executionDeviceId":"target","roles":[
            {"id":"existing","enabled":false}
        ]});
        let routes = json!([
            {"id":"@primary","executionDeviceId":"source","enabled":true},
            {"id":"existing","executionDeviceId":"source","enabled":true},
            {"id":"removed","executionDeviceId":"target","enabled":true},
            {"id":"database","executionDeviceId":"source","enabled":true},
        ]);
        let directory = role_directory(&settings, &routes);
        assert_eq!(directory.len(), 2);
        assert_eq!(directory[0]["id"], "existing");
        assert_eq!(directory[0]["enabled"], false);
        assert_eq!(directory[1]["id"], "database");
        assert_eq!(directory[1]["executionDeviceId"], "source");
    }

    #[test]
    fn team_directory_only_resolves_its_members_and_current_duties() {
        let id = "0cad1151-ed2d-4456-9546-d3954d3314c9";
        let actor = RuntimeTaskLink {
            runtime_handle: json!({"origin":{"type":"stand_in_identity","conversationScope":format!("team:{id}")}}),
            ..Default::default()
        };
        let mut settings = json!({"executionDeviceId":"local","roles":[{"id":"outside"},{"id":"data","executionDeviceId":"local","enabled":true}],
            "teams":[{"id":id,"name":"Reports","leadId":"@primary","members":{"@primary":"","data":"weekly metrics"},
            "memberRoutes":{"data":{"executionDeviceId":"remote","name":"Data"}}}]});
        let directory = actor_role_directory(&actor, &settings, &Value::Null);
        assert_eq!(directory.len(), 1);
        assert_eq!(directory[0]["id"], "data");
        assert_eq!(directory[0]["teamDuty"], "weekly metrics");
        assert_eq!(directory[0]["executionDeviceId"], "remote");
        settings["teams"][0]["members"] = json!({"@primary":""});
        assert!(actor_role_directory(&actor, &settings, &Value::Null).is_empty());
    }

    #[test]
    fn specialist_split_preserves_root_and_rejects_recursive_role_cycles() {
        let root = RuntimeTaskLink {
            local_task_id: "original".into(),
            runtime_handle: json!({"executionRequest":{"runtime_command_id":"owner-turn"}}),
            ..Default::default()
        };
        let engineering = delegation_metadata(&root, "@primary", "engineering").unwrap();
        let writing = delegation_metadata(&root, "@primary", "writing").unwrap();
        assert_eq!(engineering["root"], writing["root"]);
        let worker = RuntimeTaskLink {
            local_task_id: "engineering-task".into(),
            runtime_handle: json!({"origin":{"roleDelegation":engineering}}),
            ..Default::default()
        };
        let nested = delegation_metadata(&worker, "engineering", "database").unwrap();
        assert_eq!(nested["root"], writing["root"]);
        assert_eq!(nested["ancestors"], json!(["original", "engineering-task"]));
        assert_eq!(
            delegation_metadata(&worker, "engineering", "engineering")
                .unwrap_err()
                .code,
            "delegation_cycle"
        );
    }
}
