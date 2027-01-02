//! Project source adapters feed the same DSH Router without exposing private conversations.
use super::stand_in::settings_error;
use super::*;
use crate::task_runtime::{
    project_router_store::{context_id, tracking_context_id},
    LocalComment, LoopItem, TaskRuntimeError,
};

#[path = "project_router_assessment.rs"]
mod assessment;

#[cfg(test)]
#[path = "project_router_tests.rs"]
mod tests;

type BindingProbe = tokio::sync::OnceCell<Result<Arc<Value>, AppIpcError>>;

pub(super) struct BindingDiscovery {
    owner_key: [u8; 32],
    delay: Duration,
    retry_at: tokio::time::Instant,
    probe: Arc<BindingProbe>,
}

fn target(store: &str, project: &str, group: &str, binding: &Value, device: &str) -> Value {
    json!({"projectStore":store,"projectId":project,"groupId":group,"userId":binding["userId"],"deviceId":device,"binding":binding})
}

impl RuntimeWorkRpcHandler {
    fn project_router_device(&self, storage: &str) -> Result<String, AppIpcError> {
        match storage {
            "local" => Ok(self.device_id.clone()),
            "cloud" => self.cloud_device_id(),
            _ => Err(AppIpcError::bad_request("Invalid project storage")),
        }
    }

    pub(super) async fn project_coordination_processing(
        &self,
        method: &str,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let binding = self
            .project_coordination_binding(
                "runtime.project_coordinator.binding.get",
                payload.clone(),
            )
            .await?;
        let storage = payload["projectStore"].as_str().unwrap_or_default();
        let device = self.project_router_device(storage)?;
        if binding["binding"]["enabled"] != true
            || binding["binding"]["userId"] != payload["userId"]
            || binding["binding"]["deviceId"] != device
        {
            return Err(AppIpcError::new(
                "stale_context",
                "Project coordination belongs to another member or device, or is disabled",
            ));
        }
        let target = target(
            storage,
            payload["projectId"].as_str().unwrap_or_default(),
            payload["groupId"].as_str().unwrap_or_default(),
            &binding["binding"],
            &device,
        );
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let id = context_id(&target);
        let gate = self.task_send_gate_for_canonical_id(&tracking_context_id(&target));
        let _guard = gate.lock().await;
        self.current_project_router_context(&target).await?;
        store
            .register_project_router_target(&target)
            .map_err(settings_error)?;
        if method == "runtime.project_coordinator.processing.check" {
            store.project_router_wake(&target).map_err(settings_error)?;
        }
        self.project_router_status(&store, &target, &id).await
    }

    async fn cloud_project_bindings(&self) -> Result<Option<(Arc<Value>, String)>, AppIpcError> {
        let (connection, device, probe) = {
            let mut slot = self.project_binding_discovery.lock().await;
            let device = self.project_router_device("cloud")?;
            let connection = self.require_runtime_connection()?;
            let owner_key = runtime_owner::connection_owner_key(&connection);
            let now = tokio::time::Instant::now();
            if slot
                .as_ref()
                .is_some_and(|state| state.owner_key != owner_key)
            {
                *slot = None;
            }
            let state = slot.get_or_insert_with(|| BindingDiscovery {
                owner_key,
                delay: Duration::ZERO,
                retry_at: now,
                probe: Arc::default(),
            });
            if now < state.retry_at {
                return Ok(None);
            }
            (connection, device, state.probe.clone())
        };
        let value = probe
            .get_or_init(|| self.fetch_project_bindings(&connection, &probe))
            .await
            .clone()?;
        if !self.backend_connection.lock().is_ok_and(|current| {
            current
                .as_ref()
                .is_some_and(|current| runtime_owner::same_credential(&connection, current))
        }) {
            return Err(AppIpcError::new(
                "cloud_unavailable",
                "Runtime connection changed",
            ));
        }
        Ok(Some((value, device)))
    }

    async fn fetch_project_bindings(
        &self,
        connection: &ConnectionConfig,
        probe: &Arc<BindingProbe>,
    ) -> Result<Arc<Value>, AppIpcError> {
        const PATH: &str = "/v1/me/project-coordinator-bindings";
        let response = Self::runtime_request_on(connection, reqwest::Method::GET, PATH, None).await;
        let denied = response
            .as_ref()
            .is_ok_and(|response| response.status() == reqwest::StatusCode::UNAUTHORIZED);
        let result = match response {
            Ok(response) => Self::read_runtime_response(reqwest::Method::GET, PATH, response).await,
            Err(error) => Err(error),
        };
        // A late response from a replaced credential cannot change the current probe.
        let mut slot = self.project_binding_discovery.lock().await;
        if let Some(state) = slot
            .as_mut()
            .filter(|state| Arc::ptr_eq(&state.probe, probe))
        {
            if denied {
                state.delay =
                    (state.delay * 2).clamp(Duration::from_secs(30), Duration::from_secs(300));
                state.retry_at = tokio::time::Instant::now() + state.delay;
                state.probe = Arc::default();
            } else {
                *slot = None;
            }
        }
        result.map(Arc::new)
    }

    pub(super) async fn project_router_contexts(&self, store: &LocalTaskStore) -> Value {
        let mut targets = Vec::new();
        let mut errors = Vec::new();
        match store.list_projects() {
            Ok(projects)=>for project in projects {
                for (group,binding) in project.metadata["projectCoordination"].as_object().into_iter().flatten() {
                    if binding["enabled"]==true && binding["deviceId"]==self.device_id {
                        targets.push(target("local",&project.id,group,binding,&self.device_id));
                    }
                }
            },
            Err(error)=>errors.push(json!({"contextId":"project:local","code":"source_unavailable","message":error.to_string()})),
        }
        if matches!(self.backend_connection_snapshot(), Ok(Some(_))) {
            match self.cloud_project_bindings().await {
                Ok(None) => {}
                Ok(Some((value, device))) => {
                    for item in value["contexts"].as_array().into_iter().flatten() {
                        if item["binding"]["deviceId"] == device {
                            if let (Some(project), Some(group)) =
                                (item["projectId"].as_str(), item["groupId"].as_str())
                            {
                                targets.push(target(
                                    "cloud",
                                    project,
                                    group,
                                    &item["binding"],
                                    &device,
                                ));
                            }
                        }
                    }
                }
                Err(error) => errors.push(
                    json!({"contextId":"project:cloud","code":error.code,"message":error.message}),
                ),
            }
        }
        let mut contexts = Vec::new();
        for target in targets {
            let id = context_id(&target);
            match store.register_project_router_target(&target) {
                Ok(()) => {
                    let state = store.project_router_state(&target).map_err(settings_error);
                    let processing = state.as_ref().map_or(true, project_processing_due);
                    contexts.push(json!({"id":id,"kind":"project","revision":target["binding"]["generation"],"enabled":true,"needsProcessing":processing}));
                }
                Err(error) => errors.push(
                    json!({"contextId":id,"code":"source_unavailable","message":error.to_string()}),
                ),
            }
        }
        json!({"contexts":contexts,"errors":errors})
    }

    pub(super) async fn current_project_router_context(
        &self,
        target: &Value,
    ) -> Result<Value, AppIpcError> {
        let user = target["userId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::permission_denied("Missing project coordination member"))?;
        let storage = target["projectStore"].as_str().unwrap_or_default();
        if target["deviceId"] != self.project_router_device(storage)? {
            return Err(AppIpcError::permission_denied(
                "Project coordination belongs to another device",
            ));
        }
        let project = target["projectId"].as_str().unwrap_or_default();
        let group = target["groupId"].as_str().unwrap_or_default();
        let result = self
            .project_coordination_binding(
                "runtime.project_coordinator.binding.get",
                json!({"userId":user,"projectId":project,"groupId":group,"projectStore":storage}),
            )
            .await?;
        if result["canEnable"] != true
            || result["binding"]["enabled"] != true
            || result["binding"]["userId"] != user
            || result["binding"]["deviceId"] != target["deviceId"]
            || target["deviceId"] != self.project_router_device(storage)?
            || result["binding"]["generation"] != target["binding"]["generation"]
        {
            return Err(AppIpcError::new(
                "stale_context",
                "Project coordination was stopped, revoked or taken over",
            ));
        }
        let context = self
            .project_coordinator_context(user, storage, project, group)
            .await?;
        if !context["agent"].is_object() {
            return Err(AppIpcError::new(
                "leader_not_ai",
                "Project coordination requires an AI leader",
            ));
        }
        Ok(context)
    }

    pub(super) async fn current_project_router_source(
        &self,
        target: &Value,
    ) -> Result<(Value, Value), AppIpcError> {
        let context = self.current_project_router_context(target).await?;
        let project_data = json!({"id":context["project"]["id"],"name":context["project"]["name"],"description":context["project"]["description"],"version":context["project"]["version"]});
        let members: Vec<Value> = context["group"]["members"]
            .as_array()
            .into_iter()
            .flatten()
            .map(shared_participant)
            .collect();
        let group_data = json!({"id":context["group"]["id"],"name":context["group"]["name"],"description":context["group"]["description"],"instructions":context["group"]["instructions"],"leader":shared_participant(&context["group"]["leader"]),"members":members,"version":context["group"]["version"]});
        Ok((project_data, group_data))
    }

    pub(super) async fn project_cloud_feed(
        &self,
        target: &Value,
        cursor: Option<(i64, &Value)>,
        events: &[Value],
    ) -> Result<Value, AppIpcError> {
        self.project_cloud_source(
            target,
            cursor,
            &LocalTaskStore::project_router_cloud_point_keys(events),
        )
        .await
    }

    async fn project_cloud_source(
        &self,
        target: &Value,
        cursor: Option<(i64, &Value)>,
        keys: &[Value],
    ) -> Result<Value, AppIpcError> {
        let project = target["projectId"].as_str().unwrap_or_default();
        let group = target["groupId"].as_str().unwrap_or_default();
        super::project_coordinator::validate_project_coordinator_target(project, group)?;
        self.project_coordination_http(
            reqwest::Method::POST,
            &format!("/v1/cloud-projects/{project}/coordinator-bindings/{group}/source"),
            Some(&json!({"deviceId":target["deviceId"],
                "generation":target["binding"]["generation"],"after":cursor.map(|c|c.0),"issueAfter":cursor.map(|c|c.1),
                "refresh":keys})),
        )
        .await
    }

    // Pending events and in-flight work each have a one-page budget.
    async fn project_cloud_snapshot_page(
        &self,
        target: &Value,
        state: &Value,
        after: i64,
        pending: &[Value],
    ) -> Result<Value, AppIpcError> {
        let ids = LocalTaskStore::project_router_cloud_tracked_ids(state);
        let mut keys = LocalTaskStore::project_router_cloud_point_keys(pending);
        keys.extend(
            ids.iter()
                .map(|id| json!({"kind":"issue","entityId":id,"issueId":id})),
        );
        let cursor = Some((after, &state["cloudIssueCursor"]));
        let mut page = if keys.len() <= 100 {
            let mut page = self.project_cloud_source(target, cursor, &keys).await?;
            let rows = page["refreshed"]
                .as_array_mut()
                .filter(|rows| rows.len() == keys.len())
                .ok_or_else(|| {
                    AppIpcError::new("source_invalid", "Incomplete project work refresh")
                })?;
            let tracked = rows.split_off(pending.len());
            page["tracked"] = Value::Array(tracked);
            page
        } else {
            let (events, work) = keys.split_at(pending.len());
            let (mut page, mut tracked) = tokio::try_join!(
                self.project_cloud_source(target, cursor, events),
                self.project_cloud_source(target, None, work),
            )?;
            page["tracked"] = tracked["refreshed"].take();
            page
        };
        page["trackedIds"] = json!(ids);
        Ok(page)
    }

    async fn project_router_source_events(
        &self,
        store: &LocalTaskStore,
        target: &Value,
    ) -> Result<(Value, Vec<Value>), AppIpcError> {
        let (project, group) = self.current_project_router_source(target).await?;
        let project_id = target["projectId"].as_str().unwrap();
        let issues = self.project_router_issues(store, target).await?;
        let mut items = Vec::new();
        let mut events = Vec::new();
        for issue in issues.as_array().ok_or_else(|| {
            AppIpcError::new("source_invalid", "Project source returned no Issue list")
        })? {
            if issue["can_view_detail"] == false {
                continue;
            }
            let id = issue["id"].as_str().ok_or_else(|| {
                AppIpcError::new(
                    "source_invalid",
                    "Project source returned an invalid Issue identity",
                )
            })?;
            let mut item = shared_issue(issue);
            let binding = work_binding(issue);
            item["binding"] = binding.clone();
            events.push(source_event(
                "issue",
                id,
                &issue["version"],
                &issue["updated_at"],
                &item,
                Value::Null,
                binding.clone(),
            )?);
            if binding.is_null() && issue["status"] != "completed" {
                let comments = if target["projectStore"] == "local" {
                    serde_json::to_value(
                        store
                            .list_comments(project_id, id, 0)
                            .map_err(settings_error)?,
                    )
                    .map_err(|error| AppIpcError::new("source_invalid", error.to_string()))?
                } else {
                    let encoded =
                        url::form_urlencoded::byte_serialize(id.as_bytes()).collect::<String>();
                    self.runtime_http(
                        reqwest::Method::GET,
                        &format!("/v1/loop-items/{encoded}/comments"),
                        None,
                    )
                    .await?
                };
                for comment in comments.as_array().ok_or_else(|| {
                    AppIpcError::new(
                        "source_invalid",
                        "Project source returned no comment history",
                    )
                })? {
                    let comment = shared_comment(comment);
                    events.push(source_event(
                        "comment",
                        id,
                        &comment["id"],
                        &comment["updated_at"],
                        &item,
                        comment.clone(),
                        Value::Null,
                    )?);
                }
            }
            items.push(item);
        }
        Ok((
            json!({"project":project,"group":group,"issues":items}),
            events,
        ))
    }

    async fn project_router_issues(
        &self,
        store: &LocalTaskStore,
        target: &Value,
    ) -> Result<Value, AppIpcError> {
        let project_id = target["projectId"].as_str().unwrap();
        let issues = if target["projectStore"] == "local" {
            serde_json::to_value(store.list_tasks(project_id).map_err(settings_error)?)
                .map_err(|error| AppIpcError::new("source_invalid", error.to_string()))?
        } else {
            self.runtime_http(
                reqwest::Method::GET,
                &format!("/v1/cloud-projects/{project_id}/loop-items"),
                None,
            )
            .await?["items"]
                .clone()
        };
        if !issues.is_array() {
            return Err(AppIpcError::new(
                "source_invalid",
                "Project source returned no Issue list",
            ));
        }
        Ok(issues)
    }

    async fn project_router_status(
        &self,
        store: &LocalTaskStore,
        target: &Value,
        id: &str,
    ) -> Result<Value, AppIpcError> {
        let mut state = store.project_router_state(target).map_err(settings_error)?;
        if state["questions"]
            .as_object()
            .is_some_and(|questions| !questions.is_empty())
        {
            if target["projectStore"] == "local" {
                let project = target["projectId"].as_str().unwrap();
                let questions = state["questions"].as_object_mut().unwrap();
                let mut missing = Vec::new();
                for id in questions.keys() {
                    if !store
                        .project_router_local_issue_exists(project, id)
                        .map_err(settings_error)?
                    {
                        missing.push(id.clone());
                    }
                }
                for id in missing {
                    questions.remove(&id);
                }
            } else if native_cloud_feed(target) {
                let questions = state["questions"].as_object_mut().unwrap();
                let keys: Vec<_> = questions
                    .keys()
                    .map(|id| json!({"sourceKind":"issue","sourceId":id,"issueId":id}))
                    .collect();
                for batch in keys.chunks(100) {
                    let page = self.project_cloud_feed(target, None, batch).await?;
                    let rows = page["refreshed"]
                        .as_array()
                        .filter(|rows| rows.len() == batch.len())
                        .ok_or_else(|| {
                            AppIpcError::new(
                                "source_invalid",
                                "Project source returned invalid question visibility",
                            )
                        })?;
                    for (key, row) in batch.iter().zip(rows) {
                        if row.is_null() {
                            questions.remove(key["issueId"].as_str().unwrap());
                        }
                    }
                }
            } else {
                let issues = self.project_router_issues(store, target).await?;
                state["questions"].as_object_mut().unwrap().retain(|id, _| {
                    issues
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|issue| issue["id"] == *id && issue["can_view_detail"] != false)
                });
            }
        }
        let error = if state["error"].is_null() {
            state["batch"]["error"].clone()
        } else {
            state["error"].clone()
        };
        Ok(
            json!({"contextId":id,"lastReviewAt":state["lastReviewAt"],"nextReviewAt":state["nextReviewAt"],"lastReview":state["lastReview"],"lastCheckAt":state["lastCheckAt"],"nextCheckAt":state["nextWakeAt"],"running":matches!(state["batch"]["status"].as_str(), Some("pending" | "dispatching")),"questions":state["questions"],"error":error,"dispatchFailed":state["batch"]["dispatchFailed"]==true,"lastBatch":state["lastBatch"]["id"]}),
        )
    }

    pub(super) async fn project_router_rpc(
        &self,
        store: &LocalTaskStore,
        method: &str,
        payload: &Value,
    ) -> Result<Value, AppIpcError> {
        let id = payload["contextId"]
            .as_str()
            .ok_or_else(|| AppIpcError::bad_request("Missing project coordination context"))?;
        let target = store.project_router_target(id).map_err(settings_error)?;
        let gate = self.task_send_gate_for_canonical_id(&tracking_context_id(&target));
        let _guard = gate.lock().await;
        match method {
            "runtime.coordination.status" => {
                self.current_project_router_context(&target).await?;
                self.project_router_status(store, &target, id).await
            }
            "runtime.coordination.wake" => {
                self.current_project_router_source(&target).await?;
                store.project_router_wake(&target).map_err(settings_error)?;
                Ok(json!({"accepted":true}))
            }
            "runtime.coordination.snapshot" => {
                if payload["revision"] != target["binding"]["generation"] {
                    return Err(AppIpcError::new(
                        "stale_context",
                        "Project coordination revision changed",
                    ));
                }
                self.advance_project_router_batch(store, &target).await?;
                let state = store
                    .project_router_state(&target)
                    .map_err(settings_error)?;
                if state["batch"].is_object() || !project_processing_due(&state) {
                    return Ok(json!({"skip":true}));
                }
                if target["projectStore"] == "local" {
                    let (project, group) = self.current_project_router_source(&target).await?;
                    return store
                        .project_router_feed_snapshot(
                            &target,
                            &project,
                            &group,
                            local_issue_view,
                            local_comment_view,
                            local_source_event,
                        )
                        .map_err(settings_error);
                }
                if native_cloud_feed(&target) {
                    let (project, group) = self.current_project_router_source(&target).await?;
                    let (after, pending) = store
                        .project_router_cloud_request(&target)
                        .map_err(settings_error)?;
                    let page = self
                        .project_cloud_snapshot_page(&target, &state, after, &pending)
                        .await?;
                    return store
                        .project_router_cloud_snapshot(
                            &target,
                            &project,
                            &group,
                            (after, &pending),
                            &page,
                            cloud_event,
                        )
                        .map_err(settings_error);
                }
                let (source, events) = self.project_router_source_events(store, &target).await?;
                store
                    .project_router_snapshot(&target, &source, &events)
                    .map_err(settings_error)
            }
            "runtime.coordination.commit" => {
                self.current_project_router_source(&target).await?;
                let result = store
                    .commit_project_router_plan(&target, payload)
                    .map_err(settings_error)?;
                self.advance_project_router_batch(store, &target).await?;
                Ok(result)
            }
            _ => Err(AppIpcError::new(
                "method_not_found",
                "Unknown project coordination operation",
            )),
        }
    }
}

fn native_cloud_feed(target: &Value) -> bool {
    target["projectStore"] == "cloud" && target["binding"]["sourceProtocol"] == "cloud-native-seq"
}

fn cloud_event(row: &Value) -> Result<Option<Value>, TaskRuntimeError> {
    let raw = &row["issue"];
    let id = raw["id"]
        .as_str()
        .ok_or_else(|| TaskRuntimeError::Invalid("Missing native cloud Issue identity".into()))?;
    let mut item = shared_issue(raw);
    let binding = work_binding(raw);
    item["binding"] = binding.clone();
    let kind = row["kind"].as_str().unwrap_or_default();
    let (timestamp, comment) = match kind {
        "issue" => (&item["updated_at"], Value::Null),
        "comment" | "chat_comment" if !binding.is_null() => return Ok(None),
        "comment" | "chat_comment" => (
            &row["comment"]["updated_at"],
            shared_comment(&row["comment"]),
        ),
        _ => {
            return Err(TaskRuntimeError::Invalid(
                "Invalid native cloud event kind".into(),
            ))
        }
    };
    let version = if row["sequence"].is_null() {
        item["version"].clone()
    } else {
        json!(["cloud-sequence", row["sequence"]])
    };
    source_event(kind, id, &version, timestamp, &item, comment, binding)
        .map(Some)
        .map_err(|error| TaskRuntimeError::Invalid(error.message))
}

fn local_issue_view(item: &LoopItem) -> Value {
    let value = serde_json::to_value(item).expect("Local Issue serializes");
    let mut view = shared_issue(&value);
    view["binding"] = work_binding(&value);
    view
}

fn local_comment_view(comment: &LocalComment) -> Value {
    shared_comment(&serde_json::to_value(comment).expect("Local comment serializes"))
}

fn local_source_event(
    sequence: Option<i64>,
    item: &Value,
    comment: Option<&LocalComment>,
) -> Result<Option<Value>, TaskRuntimeError> {
    let id = item["id"]
        .as_str()
        .ok_or_else(|| TaskRuntimeError::Invalid("Missing Issue identity".into()))?;
    let (kind, timestamp, comment) = match comment {
        Some(_) if !item["binding"].is_null() => return Ok(None),
        Some(comment) => (
            "comment",
            json!(comment.updated_at),
            local_comment_view(comment),
        ),
        None => ("issue", item["updated_at"].clone(), Value::Null),
    };
    let version = sequence.map_or_else(
        || {
            if kind == "comment" {
                comment["id"].clone()
            } else {
                item["version"].clone()
            }
        },
        |sequence| json!(["sqlite-sequence", sequence]),
    );
    source_event(
        kind,
        id,
        &version,
        &timestamp,
        item,
        comment,
        item["binding"].clone(),
    )
    .map(Some)
    .map_err(|error| TaskRuntimeError::Invalid(error.message))
}

fn project_processing_due(state: &Value) -> bool {
    if state["force"] == true {
        return true;
    }
    if state["batch"].is_object() {
        return state["batch"]["status"] != "failed";
    }
    if state["sourceMore"] == true
        || state["nextReviewAt"]
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .is_some_and(|at| at <= chrono::Utc::now())
    {
        return true;
    }
    let now = chrono::Utc::now();
    state["lastCheckAt"]
        .as_str()
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
        .is_none_or(|at| at + chrono::Duration::minutes(5) <= now)
        || state["nextWakeAt"]
            .as_str()
            .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
            .is_some_and(|at| at <= now)
}

fn shared_issue(issue: &Value) -> Value {
    json!({"id":issue["id"],"title":issue["title"],"description":issue["description"],"status":issue["status"],"priority":issue["priority"],"executionState":issue["execution_state"],"version":issue["version"],"created_at":issue["created_at"],"updated_at":issue["updated_at"]})
}

fn shared_participant(member: &Value) -> Value {
    json!({"kind":member["kind"],"id":member["id"],"name":member["name"]})
}

fn shared_comment(comment: &Value) -> Value {
    json!({"id":comment.get("message_id").unwrap_or(&comment["id"]),"body":comment.get("body").unwrap_or(&comment["content"]),"author":comment.get("author").unwrap_or(&comment["sender_name"]),"created_at":comment["created_at"],"updated_at":comment["updated_at"]})
}

fn work_binding(issue: &Value) -> Value {
    let assigned = issue["assignee_agent_id"]
        .as_str()
        .is_some_and(|id| !id.is_empty())
        || issue["assignee_user_id"].as_i64().is_some_and(|id| id != 0)
        || issue["assignee_team_id"].as_i64().is_some_and(|id| id != 0)
        || issue["assignee_group_id"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
        || issue["metadata"]["collaboration_group"].is_object()
        || matches!(
            issue["execution_state"].as_str(),
            Some(
                "pending_approval"
                    | "waiting_runtime"
                    | "queued"
                    | "claimed"
                    | "running"
                    | "cancel_requested"
                    | "cancelled"
            )
        )
        || issue["status"] == "completed";
    if !assigned {
        return Value::Null;
    }
    json!({"workId":issue["id"],"revision":issue["version"].to_string(),"awaitingApproval":issue["execution_state"]=="pending_approval","awaitingUser":false})
}

fn source_event(
    kind: &str,
    issue: &str,
    version: &Value,
    timestamp: &Value,
    item: &Value,
    comment: Value,
    binding: Value,
) -> Result<Value, AppIpcError> {
    let time = timestamp.as_str().ok_or_else(|| {
        AppIpcError::new("source_invalid", "Project source event has no timestamp")
    })?;
    let parsed = chrono::DateTime::parse_from_rfc3339(time)
        .map(|time| time.with_timezone(&chrono::Utc))
        .or_else(|_| {
            chrono::NaiveDateTime::parse_from_str(time, "%Y-%m-%dT%H:%M:%S%.f")
                .map(|time| time.and_utc())
        })
        .map_err(|_| {
            AppIpcError::new(
                "source_invalid",
                "Project source event has an invalid UTC timestamp",
            )
        })?;
    Ok(
        json!({"id":LocalTaskStore::coordination_event_version(&json!([kind,issue,version,time])),"kind":"connection","sourceKey":"project","issueId":issue,
        "receivedAt":parsed.to_rfc3339(),"processingMode":"silent","binding":binding,"issue":item,"comment":comment}),
    )
}
