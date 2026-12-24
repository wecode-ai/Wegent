//! Conversation reads reuse native transcripts and revalidate live actor authority.
use super::*;
use crate::task_runtime::mcp::StandInMcpIdentity;
use crate::task_runtime::personal_stand_in::{connection_memory_scope, stand_in_connection};
use crate::task_runtime::stand_in_projection::{
    project_visible_work, source_bindings_visible, VisibleWork,
};
use std::collections::BTreeSet;

mod personal_review;
pub(super) use personal_review::{personal_review_policy, personal_review_source};

fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "Conversation access is no longer authorized",
    )
}

fn history_role<'a>(settings: &'a Value, role: Option<&str>) -> Result<&'a Value, AppIpcError> {
    match role.filter(|id| *id != "@primary") {
        Some(id) => settings["roles"]
            .as_array()
            .and_then(|roles| roles.iter().find(|role| role["id"] == id))
            .ok_or_else(denied),
        None => Ok(&settings["primary"]),
    }
}

fn connected_history_work(
    store: &LocalTaskStore,
    identity: &StandInMcpIdentity,
    settings: &Value,
    role: &Value,
    id: &str,
) -> Result<VisibleWork, AppIpcError> {
    let work = store
        .stand_in_work(identity.user, id)
        .map_err(super::stand_in::settings_error)?;
    if work["roleId"].as_str() != identity.role.as_deref() {
        return Err(denied());
    }
    let visible = project_history_work(store, identity.user, settings, work)?;
    if !history_source_matches(role, &visible) {
        return Err(denied());
    }
    Ok(visible)
}

fn project_history_work(
    store: &LocalTaskStore,
    user: i64,
    settings: &Value,
    work: Value,
) -> Result<VisibleWork, AppIpcError> {
    let messages = store
        .stand_in_messages(user, work["id"].as_str().ok_or_else(denied)?)
        .map_err(super::stand_in::settings_error)?;
    project_visible_work(settings, work, messages).ok_or_else(denied)
}

fn history_source_matches(role: &Value, visible: &VisibleWork) -> bool {
    let source = &visible.work["source"];
    let scope = source_scope(source);
    stand_in_connection(role, source).is_some()
        && visible.messages.iter().all(|message| {
            stand_in_connection(role, &message["source"]).is_some()
                && source_scope(&message["source"]) == scope
        })
}

pub(super) fn history_owned(link: &RuntimeTaskLink, user: i64) -> bool {
    link.runtime_handle["executionRequest"]["user_id"] == user
        && link.runtime_handle["origin"]
            .get("userId")
            .is_none_or(|owner| owner == user)
        && !link.ephemeral
        && !matches!(
            link.runtime_handle["origin"]["type"].as_str(),
            Some("stand_in_coordinator" | "stand_in_processing" | "project_coordinator")
        )
}

fn time(args: &Value, key: &str) -> Result<Option<i64>, AppIpcError> {
    args.get(key)
        .filter(|value| !value.is_null())
        .map(|value| {
            value
                .as_str()
                .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                .map(|at| at.timestamp_millis())
                .ok_or_else(|| AppIpcError::new("bad_request", format!("Invalid {key}")))
        })
        .transpose()
}

pub(super) fn filter_history_page(page: &mut Value, since: Option<i64>, until: Option<i64>) {
    let mut unknown = false;
    if let Some(messages) = page["messages"].as_array_mut() {
        messages.retain(|message| {
            let at = timestamp_ms_field(message, "createdAt");
            unknown |= at.is_none();
            at.is_none_or(|at| {
                since.is_none_or(|start| at >= start) && until.is_none_or(|end| at < end)
            })
        });
    }
    // Canonical turns and navigation may contain text outside the selected window.
    if let Some(object) = page.as_object_mut() {
        object.retain(|key, _| {
            matches!(
                key.as_str(),
                "success"
                    | "code"
                    | "error"
                    | "taskId"
                    | "messages"
                    | "fullContent"
                    | "fullItemContent"
                    | "beforeCursor"
                    | "afterCursor"
                    | "hasMoreBefore"
                    | "hasMoreAfter"
            )
        });
    }
    page["unknownTimestamps"] = json!(unknown);
    page["contentMayBeTruncated"] =
        json!(page["fullContent"] != true && page["fullItemContent"] != true);
}

fn source_scope(source: &Value) -> Value {
    let mut scope = connection_memory_scope(source);
    scope["transport"] = source["transport"].clone();
    scope
}

enum ReadTaskScope {
    Listed(BTreeSet<String>),
    DelegationBranch { root: String },
    PersonalReview(personal_review::Review),
}

pub(super) struct ReadScope {
    source: Option<Value>,
    role: Value,
    tasks: Option<ReadTaskScope>,
    can_orchestrate: bool,
    window: Option<(i64, i64)>,
}

pub(super) enum ContextSearchCandidate {
    Found(Box<RuntimeTaskLink>),
    Continue { updated_at: i64, task_id: String },
    Exhausted,
}

impl RuntimeWorkRpcHandler {
    pub(super) fn next_context_search_candidate(
        &self,
        identity: &StandInMcpIdentity,
        scope: &ReadScope,
        store: &LocalTaskStore,
        after: Option<(i64, &str)>,
    ) -> ContextSearchCandidate {
        if matches!(&scope.tasks, Some(ReadTaskScope::PersonalReview(_))) {
            return ContextSearchCandidate::Exhausted;
        }
        let visible =
            |link: &RuntimeTaskLink| self.context_search_visible(link, identity, scope, store);
        if let Some(ReadTaskScope::Listed(ids)) = &scope.tasks {
            use std::cmp::Reverse;
            return ids
                .iter()
                .filter_map(|id| {
                    self.store
                        .read_task(id, RuntimeTaskLink::context_search_summary)
                })
                .filter(|link| {
                    after.is_none_or(|(at, id)| {
                        (Reverse(link.updated_at), link.local_task_id.as_str()) > (Reverse(at), id)
                    })
                })
                .filter(visible)
                .min_by(|a, b| {
                    b.updated_at
                        .cmp(&a.updated_at)
                        .then(a.local_task_id.cmp(&b.local_task_id))
                })
                .map_or(ContextSearchCandidate::Exhausted, |link| {
                    ContextSearchCandidate::Found(Box::new(link))
                });
        }

        const BATCH_SIZE: usize = 64;
        let mut batch = if let Some(ReadTaskScope::DelegationBranch { root }) = &scope.tasks {
            self.store.role_history_search_batch(
                identity.user,
                &self.device_id,
                root,
                &identity.task_id,
                after,
                BATCH_SIZE + 1,
            )
        } else {
            self.store
                .history_search_batch(identity.user, after, BATCH_SIZE + 1)
        };
        let resume = if batch.len() > BATCH_SIZE {
            batch.pop();
            batch.last().map(|link| ContextSearchCandidate::Continue {
                updated_at: link.updated_at,
                task_id: link.local_task_id.clone(),
            })
        } else {
            None
        };
        batch.into_iter().find(visible).map_or_else(
            || resume.unwrap_or(ContextSearchCandidate::Exhausted),
            |link| ContextSearchCandidate::Found(Box::new(link)),
        )
    }

    pub(super) fn memory_review_window(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
    ) -> Result<(String, i64), AppIpcError> {
        if !identity.memory_review || identity.review || identity.readonly_worker {
            return Err(denied());
        }
        let (_, through) = self
            .conversation_scope(identity, store)?
            .window
            .ok_or_else(denied)?;
        let actor = self.local_task_link(&identity.task_id).ok_or_else(denied)?;
        let run = actor.runtime_handle["executionRequest"]["standInSchedule"]["runId"]
            .as_str()
            .ok_or_else(denied)?;
        Ok((run.to_owned(), through))
    }

    pub(super) fn capture_scheduled_history(
        &self,
        identity: &StandInMcpIdentity,
        tasks: &Value,
    ) -> Result<Vec<String>, AppIpcError> {
        if identity.work.is_some()
            || identity.readonly_worker
            || !matches!(identity.role.as_deref(), None | Some("@primary"))
        {
            return Err(denied());
        }
        let tasks = tasks
            .as_array()
            .filter(|items| !items.is_empty() && items.len() <= 50)
            .ok_or_else(denied)?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let scope = self.conversation_scope(identity, &store)?;
        let mut ids = Vec::new();
        for item in tasks {
            let id = item.as_str().ok_or_else(denied)?;
            let task = self.local_task_link(id).ok_or_else(denied)?;
            if ids.iter().any(|existing| existing == id)
                || !self.conversation_visible(&task, identity, &scope, &store)
            {
                return Err(denied());
            }
            ids.push(id.to_owned());
        }
        Ok(ids)
    }

    fn history_actor(&self, identity: &StandInMcpIdentity) -> Result<RuntimeTaskLink, AppIpcError> {
        if identity.device != self.device_id {
            return Err(denied());
        }
        let actor = self
            .stand_in_orchestration_task(&identity.task_id)
            .ok_or_else(denied)?;
        let origin = &actor.runtime_handle["origin"];
        let issue_delegation =
            crate::task_runtime::personal_stand_in::supports_issue_role_delegation(origin);
        if identity.project.as_ref().is_some_and(|project| {
            !issue_delegation
                || project["kind"] != "issue_work"
                || project["id"] != origin["cloudProjectId"]
                || project["store"] != origin["projectStore"]
                || project["itemId"] != origin["loopItemId"]
        }) {
            return Err(denied());
        }
        let scheduled_history =
            origin["type"] == "stand_in_schedule" && origin["scheduledHistoryRead"] == true;
        if actor.ephemeral
            || self.archived_link_is_deleted(&actor)
            || actor.status == "archived"
            || actor.runtime_handle["executionRequest"]["user_id"] != identity.user
            || origin["userId"] != identity.user
            || origin["deviceId"] != self.device_id
            || origin["standInId"].as_str() != identity.role.as_deref()
            || origin["workId"].as_str() != identity.work.as_deref()
            || (origin["type"] == "stand_in_task" || scheduled_history) != identity.readonly_worker
        {
            return Err(denied());
        }
        Ok(actor)
    }

    fn history_settings(
        &self,
        identity: &StandInMcpIdentity,
        store: &LocalTaskStore,
    ) -> Result<Value, AppIpcError> {
        let settings = store
            .personal_stand_in(identity.user, &self.device_id)
            .map_err(super::stand_in::settings_error)?;
        if settings["executionDeviceId"] != self.device_id {
            return Err(denied());
        }
        Ok(settings)
    }

    pub(super) fn conversation_scope(
        &self,
        identity: &StandInMcpIdentity,
        store: &LocalTaskStore,
    ) -> Result<ReadScope, AppIpcError> {
        let actor = self.history_actor(identity)?;
        let origin = &actor.runtime_handle["origin"];
        let issue_delegation =
            crate::task_runtime::personal_stand_in::supports_issue_role_delegation(origin);
        let scheduled_history =
            origin["type"] == "stand_in_schedule" && origin["scheduledHistoryRead"] == true;
        let settings = self.history_settings(identity, store)?;
        let role = history_role(&settings, identity.role.as_deref())?;
        if issue_delegation {
            if actor.status == "cancelled"
                || role["enabled"] != true
                || origin["runtimeTaskId"] != identity.task_id
            {
                return Err(denied());
            }
            let requests = store
                .role_requests_for_conversation(identity.user, &self.device_id, &identity.task_id)
                .map_err(super::stand_in::settings_error)?;
            let tasks = requests
                .into_iter()
                .filter(|(task_id, _, metadata)| {
                    let intent = &metadata["intent"];
                    intent["sourceTaskId"] == identity.task_id
                        && intent["sourceDevice"] == self.device_id
                        && self.local_task_link(task_id).is_some_and(|link| {
                            super::stand_in_role_delegation::owned_role_task(
                                &link,
                                identity.user,
                                &self.device_id,
                            ) && super::stand_in_role_delegation::role_intent_matches_link(
                                &link, intent,
                            )
                        })
                })
                .map(|(task_id, _, _)| task_id)
                .collect();
            return Ok(ReadScope {
                source: None,
                role: role.clone(),
                tasks: Some(ReadTaskScope::Listed(tasks)),
                can_orchestrate: false,
                window: None,
            });
        }
        if scheduled_history {
            if role["enabled"] != true {
                return Err(denied());
            }
            let (entry, run) = self
                .scheduled_read_binding(&actor, identity)
                .ok_or_else(denied)?;
            if super::automation_rpc::has_rolling_grant(&entry)
                || crate::task_runtime::memory_policy::PersonalReviewGrant::requested(origin)
            {
                let review = self.personal_review_grant(&entry, &run, origin, role, store)?;
                return Ok(ReadScope {
                    source: None,
                    role: Value::Null,
                    tasks: Some(ReadTaskScope::PersonalReview(review)),
                    can_orchestrate: false,
                    window: None,
                });
            }
            let ids = entry.task_request["standInCalendar"]["historyTaskIds"]
                .as_array()
                .ok_or_else(denied)?;
            return Ok(ReadScope {
                source: None,
                role: role.clone(),
                tasks: Some(ReadTaskScope::Listed(
                    ids.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                )),
                can_orchestrate: false,
                window: None,
            });
        }
        let coordinator = identity.coordinator_batch.is_some();
        if identity.memory_review && !settings["lifecycle"]["status"].is_null() {
            return Err(denied());
        }
        if identity.review || identity.memory_review {
            if identity.work.is_some()
                || coordinator
                || identity.readonly_worker
                || !matches!(identity.role.as_deref(), None | Some("@primary"))
            {
                return Err(denied());
            }
            let end = if identity.memory_review {
                self.scheduled_review_run_end(&actor, identity.user, true)?
            } else {
                self.review_run_end(&actor, identity.user)?
            };
            return Ok(ReadScope {
                source: None,
                role: role.clone(),
                tasks: None,
                can_orchestrate: false,
                window: Some((
                    if identity.memory_review {
                        0
                    } else {
                        (end - chrono::Duration::days(7)).timestamp_millis()
                    },
                    end.timestamp_millis(),
                )),
            });
        }
        let mut tasks = None;
        if coordinator {
            let state = store
                .stand_in_processing_state(identity.user)
                .map_err(super::stand_in::settings_error)?;
            if origin["type"] != "stand_in_coordinator"
                || origin["batchId"].as_str() != identity.coordinator_batch.as_deref()
                || state["batchId"].as_str() != identity.coordinator_batch.as_deref()
            {
                return Err(denied());
            }
            tasks = Some(ReadTaskScope::Listed(
                state["snapshot"]["works"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|work| work["taskId"].as_str().map(str::to_owned))
                    .collect(),
            ));
        } else if identity.readonly_worker {
            let delegation = &actor.runtime_handle["executionRequest"]["standInDelegation"];
            if !delegation.is_null()
                && (delegation["sourceTaskId"] != origin["sourceTaskId"]
                    || delegation["userId"] != identity.user)
            {
                return Err(denied());
            }
            if origin["roleDelegation"].is_object() {
                if role["enabled"] != true
                    || delegation["roleDelegation"] != origin["roleDelegation"]
                {
                    return Err(denied());
                }
                // A direct owner's generic task retains its existing read-only
                // history when its dispatch uses the role ledger.
                let admitted = self
                    .local_owner_history_task_request(store, &actor, identity.user)?
                    .is_some_and(|row| {
                        self.role_attempt_is_admitted(
                            &actor,
                            identity.user,
                            row["attempt"].as_u64().unwrap_or(0),
                        )
                    });
                if !admitted {
                    return Ok(ReadScope {
                        source: None,
                        role: role.clone(),
                        tasks: Some(ReadTaskScope::DelegationBranch {
                            root: origin["roleDelegation"]["root"]
                                .as_str()
                                .filter(|root| !root.is_empty())
                                .ok_or_else(denied)?
                                .to_owned(),
                        }),
                        can_orchestrate: false,
                        window: None,
                    });
                }
            }

            let parent = self
                .stand_in_orchestration_task(origin["sourceTaskId"].as_str().ok_or_else(denied)?)
                .ok_or_else(denied)?;
            if delegation["sourceMessageId"].is_string() {
                self.source_task_parent(&actor)?;
                return Ok(ReadScope {
                    source: None,
                    role: role.clone(),
                    tasks: Some(ReadTaskScope::Listed(BTreeSet::from([identity
                        .task_id
                        .clone()]))),
                    can_orchestrate: false,
                    window: None,
                });
            }
            let parent_origin = &parent.runtime_handle["origin"];
            if !history_owned(&parent, identity.user)
                || self.archived_link_is_deleted(&parent)
                || parent.status == "archived"
                || parent_origin["type"] != "stand_in_identity"
                || parent_origin["deviceId"] != self.device_id
                || parent_origin["userId"] != identity.user
                || !matches!(parent_origin["standInId"].as_str(), None | Some("@primary"))
                || !matches!(identity.role.as_deref(), None | Some("@primary"))
                || identity.work.is_some()
            {
                return Err(denied());
            }
        } else if !matches!(
            origin["type"].as_str(),
            Some("stand_in_identity" | "connection_work" | "dingtalk_work")
        ) {
            return Err(denied());
        }
        let source = identity
            .work
            .as_deref()
            .map(|id| {
                let visible = connected_history_work(store, identity, &settings, role, id)?;
                Ok(source_scope(&visible.work["source"]))
            })
            .transpose()?;
        if matches!(
            origin["type"].as_str(),
            Some("connection_work" | "dingtalk_work")
        ) && source.is_none()
        {
            return Err(denied());
        }
        Ok(ReadScope {
            source,
            role: role.clone(),
            tasks,
            window: None,
            can_orchestrate: !identity.readonly_worker
                && identity.work.is_none()
                && matches!(identity.role.as_deref(), None | Some("@primary")),
        })
    }

    pub(super) fn authorize_work_source_read(
        &self,
        identity: &StandInMcpIdentity,
        requested: &Value,
    ) -> Result<Value, AppIpcError> {
        self.authorize_source_work(identity, requested)
            .map(|(source, _)| source)
    }

    pub(super) fn authorize_source_work(
        &self,
        identity: &StandInMcpIdentity,
        requested: &Value,
    ) -> Result<(Value, VisibleWork), AppIpcError> {
        if identity.readonly_worker
            || identity.coordinator_batch.is_some()
            || identity.review
            || identity.memory_review
        {
            return Err(denied());
        }
        let work_id = identity.work.as_deref().ok_or_else(denied)?;
        let actor = self.history_actor(identity)?;
        if !matches!(
            actor.runtime_handle["origin"]["type"].as_str(),
            Some("connection_work" | "dingtalk_work")
        ) {
            return Err(denied());
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let settings = self.history_settings(identity, &store)?;
        let role = history_role(&settings, identity.role.as_deref())?;
        let visible = connected_history_work(&store, identity, &settings, role, work_id)?;
        if visible.work["taskId"] != identity.task_id {
            return Err(denied());
        }
        if !source_bindings_visible(
            &settings,
            &visible.work["roleId"],
            actor.runtime_handle["executionRequest"].get("standInSourceBindings"),
            &visible.messages,
        ) {
            return Err(denied());
        }
        let work = &visible.work;
        let mut source = stand_in_connection(role, &work["source"])
            .ok_or_else(denied)?
            .clone();
        for key in ["id", "kind", "profile", "name"] {
            source[key] = work["source"][key].clone();
        }
        source.as_object_mut().ok_or_else(denied)?.remove("scope");
        // Only the live binding selects a resource. Caller fields can only constrain it.
        if source["id"] == "*"
            || (!requested.is_null()
                && (!requested.is_object()
                    || requested.get("scope").is_some()
                    || ["providerId", "profile", "kind", "id", "transport"]
                        .iter()
                        .any(|key| {
                            requested
                                .get(*key)
                                .is_some_and(|value| value != &source[*key])
                        })))
        {
            return Err(denied());
        }
        Ok((source, visible))
    }

    pub(super) fn conversation_visible(
        &self,
        link: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        scope: &ReadScope,
        store: &LocalTaskStore,
    ) -> bool {
        if ((identity.review || identity.memory_review) && link.local_task_id == identity.task_id)
            || (identity.memory_review && link.runtime_handle["origin"]["memoryReview"] == true)
            || !history_owned(link, identity.user)
            || self.archived_link_is_deleted(link)
        {
            return false;
        }
        let origin = &link.runtime_handle["origin"];
        if let Some(tasks) = &scope.tasks {
            let in_scope = match tasks {
                // A rolling review may only use the bounded, time-filtered projection below.
                ReadTaskScope::PersonalReview(_) => false,
                ReadTaskScope::Listed(ids) => ids.contains(&link.local_task_id),
                ReadTaskScope::DelegationBranch { root } => {
                    link.local_task_id == identity.task_id
                        || (link.status != "archived"
                            && origin["sourceTaskId"] == identity.task_id
                            && origin["roleDelegation"]["root"].as_str() == Some(root.as_str())
                            && super::stand_in_role_delegation::owned_role_task(
                                link,
                                identity.user,
                                &self.device_id,
                            ))
                }
            };
            if origin["type"] == "stand_in_identity" || !in_scope {
                return false;
            }
        }
        if identity.memory_review && !self.memory_review_source_visible(link, identity.user, store)
        {
            return false;
        }
        if matches!(
            origin["type"].as_str(),
            Some("connection_work" | "dingtalk_work")
        ) {
            return self
                .visible_connection_work(link, identity, scope, store)
                .is_some();
        }
        let Some(_source) = &scope.source else {
            return true;
        };
        if origin["type"] == "stand_in_task"
            && origin["sourceTaskId"] == identity.task_id
            && link.runtime_handle["executionRequest"]["standInDelegation"]["sourceMessageId"]
                .is_string()
        {
            return self.source_task_parent(link).is_ok();
        }
        false
    }

    fn visible_connection_work(
        &self,
        link: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        scope: &ReadScope,
        store: &LocalTaskStore,
    ) -> Option<VisibleWork> {
        let origin = &link.runtime_handle["origin"];
        if !matches!(
            origin["type"].as_str(),
            Some("connection_work" | "dingtalk_work")
        ) {
            return None;
        }
        let settings = store
            .personal_stand_in(identity.user, &self.device_id)
            .ok()?;
        let work = store
            .stand_in_work(
                identity.user,
                origin["workId"].as_str().unwrap_or(&link.local_task_id),
            )
            .ok()?;
        let primary_reader = identity.work.is_none()
            && !identity.readonly_worker
            && matches!(identity.role.as_deref(), None | Some("@primary"));
        if !primary_reader
            && (origin["standInId"].as_str() != identity.role.as_deref()
                || work["roleId"].as_str() != identity.role.as_deref())
        {
            return None;
        }
        let visible = project_history_work(store, identity.user, &settings, work).ok()?;
        if !primary_reader && !history_source_matches(&scope.role, &visible) {
            return None;
        }
        if !source_bindings_visible(
            &settings,
            &visible.work["roleId"],
            link.runtime_handle["executionRequest"].get("standInSourceBindings"),
            &visible.messages,
        ) {
            return None;
        }
        if let Some(source) = &scope.source {
            if source_scope(&visible.work["source"]) != *source {
                return None;
            }
        }
        Some(visible)
    }

    fn conversation_title(
        &self,
        link: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        scope: &ReadScope,
        store: &LocalTaskStore,
    ) -> String {
        self.visible_connection_work(link, identity, scope, store)
            .and_then(|visible| visible.work["title"].as_str().map(str::to_owned))
            .unwrap_or_else(|| link.title.clone())
    }

    pub(super) fn context_search_visible(
        &self,
        link: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        scope: &ReadScope,
        store: &LocalTaskStore,
    ) -> bool {
        link.local_task_id != identity.task_id
            && self.conversation_visible(link, identity, scope, store)
            && self.source_visible_for_search(link, identity, scope, store)
    }

    fn source_visible_for_search(
        &self,
        link: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        scope: &ReadScope,
        store: &LocalTaskStore,
    ) -> bool {
        let primary_connection_work = identity.work.is_none()
            && !identity.readonly_worker
            && matches!(identity.role.as_deref(), None | Some("@primary"))
            && matches!(
                link.runtime_handle["origin"]["type"].as_str(),
                Some("connection_work" | "dingtalk_work")
            )
            && link.runtime_handle["origin"]["workId"].is_string();
        if primary_connection_work {
            return self
                .visible_connection_work(link, identity, scope, store)
                .is_some();
        }
        self.memory_review_source_visible(link, identity.user, store)
    }

    pub(super) fn memory_review_source_visible(
        &self,
        link: &RuntimeTaskLink,
        user: i64,
        store: &LocalTaskStore,
    ) -> bool {
        use crate::task_runtime::personal_stand_in::{role_project_matches, stand_in_identities};
        let Ok(settings) = store.personal_stand_in(user, &self.device_id) else {
            return false;
        };
        let roles = stand_in_identities(&settings);
        let origin = &link.runtime_handle["origin"];
        if let Some(work_id) = origin["workId"].as_str() {
            let Ok(work) = store.stand_in_work(user, work_id) else {
                return false;
            };
            return roles.iter().any(|role| {
                role["id"] == work["roleId"]
                    && project_history_work(store, user, &settings, work.clone())
                        .is_ok_and(|visible| history_source_matches(role, &visible))
            });
        }
        if let Some(project) = origin["cloudProjectId"].as_str() {
            return roles.iter().any(|role| {
                role_project_matches(
                    role,
                    project,
                    origin["projectStore"].as_str().unwrap_or_default(),
                )
            });
        }
        !matches!(
            origin["type"].as_str(),
            Some("connection_work" | "dingtalk_work" | "issue_dispatch")
        )
    }

    pub(super) fn validate_history_delivery(
        &self,
        identity: &StandInMcpIdentity,
        original: &RuntimeTaskLink,
        store: &LocalTaskStore,
    ) -> Result<(), AppIpcError> {
        let scope = self.conversation_scope(identity, store)?;
        let current = self
            .local_task_link(&original.local_task_id)
            .ok_or_else(denied)?;
        if !self.conversation_visible(original, identity, &scope, store)
            || !self.conversation_visible(&current, identity, &scope, store)
        {
            return Err(denied());
        }
        Ok(())
    }

    pub(super) async fn read_stand_in_conversations(
        &self,
        identity: &StandInMcpIdentity,
        name: &str,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let scope = self.conversation_scope(identity, &store)?;
        if let Some(ReadTaskScope::PersonalReview(review)) = &scope.tasks {
            return self
                .read_personal_review(identity, review, &store, name, args)
                .await;
        }
        for key in [
            "cursor",
            "beforeCursor",
            "afterCursor",
            "messageContentCursor",
        ] {
            if args.get(key).is_some_and(|value| !value.is_string()) {
                return Err(AppIpcError::new(
                    "bad_request",
                    format!("{key} must be a string"),
                ));
            }
        }
        let mut since = time(args, "since")?;
        let mut until = time(args, "until")?;
        if let Some((start, end)) = scope.window {
            if since.is_some_and(|at| at < start || at >= end)
                || until.is_some_and(|at| at > end || at <= start)
            {
                return Err(denied());
            }
            since = Some(since.unwrap_or(start));
            until = Some(until.unwrap_or(end));
        }
        if since.zip(until).is_some_and(|(start, end)| start >= end) {
            return Err(AppIpcError::new("bad_request", "since must precede until"));
        }
        let limit = match args.get("limit") {
            None => 50,
            Some(value) => value
                .as_u64()
                .filter(|value| (1..=50).contains(value))
                .ok_or_else(|| AppIpcError::new("bad_request", "limit must be 1-50"))?
                as usize,
        };
        if name == "read_task" {
            let id = super::stand_in_tasks::required(args, "taskId")?;
            let link = self
                .local_task_link(id)
                .filter(|link| self.conversation_visible(link, identity, &scope, &store))
                .ok_or_else(denied)?;
            let mut page = self
                .read_bounded_history(identity, &link, args, limit, since, until)
                .await?;
            // Native history can await disk or provider I/O. Recheck the actor
            // and both the original and current source before releasing text.
            self.validate_history_delivery(identity, &link, &store)?;
            if let Some((start, end)) = scope.window {
                page["windowStart"] = json!(
                    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(start)
                );
                page["windowEnd"] =
                    json!(chrono::DateTime::<chrono::Utc>::from_timestamp_millis(end));
            }
            return Ok(page);
        }
        let cursor = args["cursor"].as_str().unwrap_or("");
        let page =
            self.visible_history_page(identity, &scope, &store, cursor, limit, (since, until));
        let has_more = page.len() > limit;
        let page = &page[..page.len().min(limit)];
        let next = has_more
            .then(|| page.last().map(|link| link.local_task_id.clone()))
            .flatten();
        Ok(
            json!({"items":page.iter().map(|link|json!({"taskId":link.local_task_id,"title":self.conversation_title(link,identity,&scope,&store),"status":link.status,
            "interactionStatus":link.interaction_status,"createdAt":link.created_at,"updatedAt":link.updated_at,"kind":if link.runtime_handle["origin"]["type"]=="stand_in_identity" {"identity"} else {"task"},
            "canContinue":scope.can_orchestrate && super::stand_in_tasks::owns_task(link,identity.user) && super::stand_in_tasks::allows_ordinary_followup(link) && super::stand_in_tasks::supports_ordinary_followup_runtime(link)})).collect::<Vec<_>>(),"hasMore":has_more,"nextCursor":next,"windowStart":scope.window.and_then(|(start,_)|chrono::DateTime::<chrono::Utc>::from_timestamp_millis(start)),"windowEnd":scope.window.and_then(|(_,end)|chrono::DateTime::<chrono::Utc>::from_timestamp_millis(end))}),
        )
    }

    fn visible_history_page(
        &self,
        identity: &StandInMcpIdentity,
        scope: &ReadScope,
        store: &LocalTaskStore,
        cursor: &str,
        limit: usize,
        (since, until): (Option<i64>, Option<i64>),
    ) -> Vec<RuntimeTaskLink> {
        use std::ops::Bound::{Excluded, Unbounded};

        let visible = |link: &RuntimeTaskLink| {
            since.is_none_or(|start| link.updated_at == 0 || link.updated_at >= start)
                && until.is_none_or(|end| link.created_at == 0 || link.created_at < end)
                && self.conversation_visible(link, identity, scope, store)
        };
        let read_ids = |ids: &BTreeSet<String>| {
            ids.range::<str, _>((Excluded(cursor), Unbounded))
                .filter_map(|id| self.store.read_task(id, RuntimeTaskLink::list_summary))
                .filter(&visible)
                .take(limit + 1)
                .collect()
        };
        if let Some(ReadTaskScope::Listed(ids)) = scope.tasks.as_ref() {
            return read_ids(ids);
        }

        // Visibility can consult runtime and local stores. Only project a finite
        // batch under the index lock, then authorize it after releasing that lock.
        const BATCH_SIZE: usize = 64;
        let mut page = Vec::with_capacity(limit + 1);
        let mut after = cursor.to_owned();
        let root = match scope.tasks.as_ref() {
            Some(ReadTaskScope::DelegationBranch { root }) => Some(root.as_str()),
            _ => None,
        };
        loop {
            let batch = if let Some(root) = root {
                self.store.role_history_task_batch(
                    identity.user,
                    &self.device_id,
                    root,
                    &identity.task_id,
                    &after,
                    BATCH_SIZE,
                )
            } else {
                self.store
                    .history_task_batch(identity.user, &after, BATCH_SIZE)
            };
            let Some(last) = batch.last() else {
                break;
            };
            after.clone_from(&last.local_task_id);
            let exhausted = batch.len() < BATCH_SIZE;
            page.extend(
                batch
                    .into_iter()
                    .filter(&visible)
                    .take(limit + 1 - page.len()),
            );
            if exhausted || page.len() > limit {
                break;
            }
        }
        page
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn append_hidden_old_message(database: &std::path::Path, work_id: &str) -> Value {
        let message = json!({
            "id":"hidden-old-message",
            "recordId":"hidden-old-record",
            "userId":7,
            "roleId":"default",
            "text":"hidden old-account content",
            "at":"2026-01-03T00:00:00Z",
            "workId":work_id,
            "source":{
                "providerId":crate::task_runtime::personal_stand_in::DINGTALK_PROVIDER,
                "profile":"current",
                "accountId":"account-old",
                "kind":"direct",
                "id":"old-peer",
                "delegated":true
            }
        });
        let connection = rusqlite::Connection::open(database).unwrap();
        connection
            .execute(
                "INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
                 VALUES (?1,'stand_in_message',?2,?3,?3)",
                rusqlite::params!["hidden-old-message", message.to_string(), "9999-12-31"],
            )
            .unwrap();
        message
    }

    fn fixture() -> (tempfile::TempDir, RuntimeWorkRpcHandler, StandInMcpIdentity) {
        let root = tempfile::tempdir().unwrap();
        let mut handler = {
            let _guard = crate::test_env::lock();
            let _home = super::super::tests::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            RuntimeWorkRpcHandler::new("mac", "unused")
        };
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([crate::test_env::stand_in_role("mac")]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let identity = StandInMcpIdentity {
            task_id: "identity".into(),
            user: 7,
            device: "mac".into(),
            role: Some("default".into()),
            work: None,
            ask_before_act: true,
            coordinator_batch: None,
            project: None,
            review: false,
            memory_review: false,
            readonly_worker: false,
        };
        handler.upsert_local_task(link(
            "identity",
            7,
            json!({"type":"stand_in_identity","userId":7,"deviceId":"mac","standInId":"default"}),
        ));
        (root, handler, identity)
    }

    fn link(id: &str, user: i64, origin: Value) -> RuntimeTaskLink {
        RuntimeTaskLink {
            local_task_id: id.into(),
            runtime: "codex".into(),
            title: id.into(),
            updated_at: 2000,
            created_at: 1000,
            runtime_handle: json!({"origin":origin,"executionRequest":{"user_id":user}}),
            ..Default::default()
        }
    }

    #[test]
    fn issue_delegation_history_accepts_only_its_owned_specialist_branch() {
        let (_root, handler, mut identity) = fixture();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"][0]["enabled"] = json!(true);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let origin = json!({"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
            "runtimeTaskId":"identity","userId":7,"deviceId":"mac","standInId":"default",
            "projectStore":"local","cloudProjectId":"project","loopItemId":"issue"});
        handler.upsert_local_task(link("identity", 7, origin));
        identity.project =
            Some(json!({"kind":"issue_work","id":"project","store":"local","itemId":"issue"}));
        let delegation =
            json!({"root":"issue-root","ancestors":["identity"],"roles":["default","specialist"]});
        let intent = json!({"sourceDevice":"mac","sourceTaskId":"identity","targetDevice":"mac","roleId":"specialist","roleDelegation":delegation});
        store
            .reserve_stand_in_role_request("branch", 7, "issue-root", &intent, 16)
            .unwrap();
        let child_origin = json!({"type":"stand_in_task","userId":7,"deviceId":"mac","standInId":"specialist","sourceTaskId":"identity","roleDelegation":delegation});
        let child = link("branch", 7, child_origin.clone());
        handler.upsert_local_task(child.clone());
        let unrelated = link("unrelated", 7, child_origin);
        handler.upsert_local_task(unrelated.clone());
        let scope = handler.conversation_scope(&identity, &store).unwrap();
        assert!(handler.conversation_visible(&child, &identity, &scope, &store));
        assert!(!handler.conversation_visible(&unrelated, &identity, &scope, &store));
        identity.project.as_mut().unwrap()["itemId"] = json!("another-issue");
        assert!(handler.conversation_scope(&identity, &store).is_err());
    }

    #[test]
    fn scheduled_history_accepts_only_distinct_visible_conversations() {
        let (_root, handler, mut identity) = fixture();
        identity.role = None;
        handler.upsert_local_task(link(
            "identity",
            7,
            json!({"type":"stand_in_identity","userId":7,"deviceId":"mac"}),
        ));
        handler.upsert_local_task(link("selected", 7, json!({})));
        handler.upsert_local_task(link("foreign", 8, json!({})));
        assert_eq!(
            handler
                .capture_scheduled_history(&identity, &json!(["selected"]))
                .unwrap(),
            ["selected"]
        );
        for items in [
            json!(["selected", "foreign"]),
            json!(["selected", "selected"]),
        ] {
            assert!(handler
                .capture_scheduled_history(&identity, &items)
                .is_err());
        }
    }

    #[tokio::test]
    async fn ordinary_paused_role_lists_owned_conversations_with_time_and_pagination() {
        let (_root, handler, identity) = fixture();
        for index in 0..61 {
            handler.upsert_local_task(link(&format!("task-{index:03}"), 7, json!({})));
        }
        handler.upsert_local_task(link("foreign", 8, json!({})));
        handler.upsert_local_task(link("private", 7, json!({"type":"stand_in_coordinator"})));
        let mut ephemeral = link("ephemeral", 7, json!({}));
        ephemeral.ephemeral = true;
        handler.upsert_local_task(ephemeral);
        let first = handler
            .read_stand_in_conversations(
                &identity,
                "list_tasks",
                &json!({"limit":50,"since":"1970-01-01T00:00:01Z","until":"1970-01-01T00:00:03Z"}),
            )
            .await
            .unwrap();
        assert_eq!(first["items"].as_array().unwrap().len(), 50);
        assert_eq!(first["hasMore"], true);
        assert_eq!(first["items"][0]["kind"], "identity");
        assert_eq!(first["items"][0]["canContinue"], false);
        let next = handler
            .read_stand_in_conversations(
                &identity,
                "list_tasks",
                &json!({"cursor":first["nextCursor"]}),
            )
            .await
            .unwrap();
        assert_eq!(next["items"].as_array().unwrap().len(), 12);
        assert_eq!(next["hasMore"], false);
        assert!(next["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["canContinue"] == false));
        let old = handler
            .read_stand_in_conversations(
                &identity,
                "list_tasks",
                &json!({"since":"1970-01-01T00:00:03Z"}),
            )
            .await
            .unwrap();
        assert!(old["items"].as_array().unwrap().is_empty());
        assert!(handler
            .read_stand_in_conversations(&identity, "list_tasks", &json!({"since":"invalid"}))
            .await
            .is_err());
        for key in ["cursor", "beforeCursor", "afterCursor"] {
            assert_eq!(
                handler
                    .read_stand_in_conversations(&identity, "list_tasks", &json!({key:123}))
                    .await
                    .unwrap_err()
                    .code,
                "bad_request"
            );
        }
        for user in [8, -1] {
            let mut foreign = identity.clone();
            foreign.user = user;
            assert!(handler
                .read_stand_in_conversations(&foreign, "list_tasks", &json!({}))
                .await
                .is_err());
        }
        let mut changed = handler.local_task_link("identity").unwrap();
        changed.runtime_handle["origin"]["standInId"] = json!("new-role");
        handler.upsert_local_task(changed);
        assert!(handler
            .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
            .await
            .is_err());
    }

    #[test]
    fn history_delivery_rechecks_actor_and_source_after_a_read() {
        let (_root, handler, identity) = fixture();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let original = link("read-target", 7, json!({}));
        handler.upsert_local_task(original.clone());
        handler
            .validate_history_delivery(&identity, &original, &store)
            .unwrap();

        let mut reassigned = original.clone();
        reassigned.runtime_handle["executionRequest"]["user_id"] = json!(8);
        handler.upsert_local_task(reassigned);
        assert_eq!(
            handler
                .validate_history_delivery(&identity, &original, &store)
                .unwrap_err()
                .code,
            "permission_denied"
        );

        handler.upsert_local_task(original.clone());
        let mut actor = handler.local_task_link(&identity.task_id).unwrap();
        actor.status = "archived".into();
        handler.upsert_local_task(actor);
        assert_eq!(
            handler
                .validate_history_delivery(&identity, &original, &store)
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }

    #[tokio::test]
    async fn primary_lists_specialist_branches_without_offering_ordinary_continuation() {
        let (_root, handler, mut identity) = fixture();
        identity.role = Some("@primary".into());
        handler.upsert_local_task(link(
            &identity.task_id,
            7,
            json!({
                "type":"stand_in_identity","userId":7,"deviceId":"mac","standInId":"@primary"
            }),
        ));
        handler.upsert_local_task(link("ordinary", 7, json!({})));
        handler.upsert_local_task(link(
            "specialist",
            7,
            json!({
                "type":"stand_in_task","userId":7,"deviceId":"mac",
                "standInId":"default","sourceTaskId":identity.task_id,
                "roleDelegation":{"root":"request","ancestors":[identity.task_id]}
            }),
        ));
        let page = handler
            .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
            .await
            .unwrap();
        let rows = page["items"].as_array().unwrap();
        for (id, expected) in [("ordinary", true), ("specialist", false)] {
            let row = rows.iter().find(|row| row["taskId"] == id).unwrap();
            assert_eq!(row["canContinue"], expected);
        }
    }

    #[tokio::test]
    async fn local_owner_worker_history_requires_an_exact_direct_primary_request() {
        let (_root, handler, mut identity) = fixture();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store.materialize_implicit_primary(0, "mac").unwrap();
        handler.upsert_local_task(link(
            "local-primary",
            0,
            json!({"type":"stand_in_identity","userId":0,"deviceId":"mac","standInId":"@primary"}),
        ));
        handler.upsert_local_task(link(
            "local-issue",
            0,
            json!({"type":"issue_dispatch","userId":0,"deviceId":"mac","standInId":"@primary"}),
        ));
        identity.user = 0;
        identity.role = Some("@primary".into());
        identity.readonly_worker = true;
        for (task, parent, saved, attempt, expected) in [
            ("local-owner-child", "local-primary", true, 0, true),
            ("unrecorded-child", "local-primary", false, 0, false),
            ("newer-child-attempt", "local-primary", true, 1, false),
            ("legacy-issue-child", "local-issue", true, 0, false),
        ] {
            let branch = json!({"root":task,"ancestors":[parent],"roles":["@owner","@primary"],"rootDevice":"mac"});
            let mut child = link(
                task,
                0,
                json!({"type":"stand_in_task","userId":0,"deviceId":"mac","standInId":"@primary",
                    "sourceTaskId":parent,"roleDelegation":branch}),
            );
            child.runtime_handle["executionRequest"]["standInDelegation"] = json!({
                "sourceTaskId":parent,"userId":0,"attempt":attempt,"roleDelegation":branch
            });
            if saved {
                store
                    .reserve_stand_in_role_request(
                        task,
                        0,
                        task,
                        &json!({
                            "sourceTaskId":parent,"roleId":"@primary","sourceDevice":"mac",
                            "targetDevice":"mac","roleDelegation":branch,"readSources":[]
                        }),
                        16,
                    )
                    .unwrap();
            }
            handler.upsert_local_task(child);
            identity.task_id = task.into();
            let page = handler
                .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
                .await
                .unwrap();
            let items = page["items"].as_array().unwrap();
            assert_eq!(
                items.iter().any(|row| row["taskId"] == "local-primary"),
                expected,
                "{task}"
            );
            assert!(items.iter().all(|row| row["canContinue"] == false));
        }

        // The unadmitted worker retains its own history and that of live,
        // owned direct children of its exact delegation branch.
        let valid = link(
            "direct-child",
            0,
            json!({"type":"stand_in_task","userId":0,"deviceId":"mac","standInId":"@primary",
                "sourceTaskId":identity.task_id,"roleDelegation":{"root":identity.task_id}}),
        );
        let mut archived = valid.clone();
        archived.local_task_id = "archived-child".into();
        archived.status = "archived".into();
        let mut wrong_branch = valid.clone();
        wrong_branch.local_task_id = "wrong-branch".into();
        wrong_branch.runtime_handle["origin"]["roleDelegation"]["root"] = json!("other");
        let mut remote = valid.clone();
        remote.local_task_id = "remote-child".into();
        remote.runtime_handle["origin"]["deviceId"] = json!("remote");
        for child in [&valid, &archived, &wrong_branch, &remote] {
            handler.upsert_local_task(child.clone());
        }
        let scope = handler.conversation_scope(&identity, &store).unwrap();
        let worker = handler.local_task_link(&identity.task_id).unwrap();
        assert!(handler.conversation_visible(&worker, &identity, &scope, &store));
        assert!(handler.conversation_visible(&valid, &identity, &scope, &store));
        for outside_scope in [&archived, &wrong_branch, &remote] {
            assert!(!handler.conversation_visible(outside_scope, &identity, &scope, &store));
        }
        let ContextSearchCandidate::Found(next) =
            handler.next_context_search_candidate(&identity, &scope, &store, None)
        else {
            panic!("delegation child was not found");
        };
        assert_eq!(next.local_task_id, valid.local_task_id);
        assert!(matches!(
            handler.next_context_search_candidate(
                &identity,
                &scope,
                &store,
                Some((next.updated_at, &next.local_task_id)),
            ),
            ContextSearchCandidate::Exhausted
        ));

        let mut malformed = worker;
        malformed.runtime_handle["origin"]["roleDelegation"]["root"] = Value::Null;
        malformed.runtime_handle["executionRequest"]["standInDelegation"]["roleDelegation"]
            ["root"] = Value::Null;
        handler.upsert_local_task(malformed);
        assert_eq!(
            handler
                .conversation_scope(&identity, &store)
                .err()
                .unwrap()
                .code,
            "permission_denied"
        );
    }

    #[tokio::test]
    async fn delegated_worker_inherits_only_live_primary_personal_read_scope() {
        let (_root, handler, mut identity) = fixture();
        handler.upsert_local_task(link(
            "primary",
            7,
            json!({"type":"stand_in_identity","userId":7,"deviceId":"mac","standInId":"@primary"}),
        ));
        handler.upsert_local_task(link("worker",7,json!({"type":"stand_in_task","userId":7,"deviceId":"mac","standInId":"@primary","sourceTaskId":"primary"})));
        identity.task_id = "worker".into();
        identity.role = Some("@primary".into());
        identity.readonly_worker = true;
        let page = handler
            .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
            .await
            .unwrap();
        assert_eq!(page["items"].as_array().unwrap().len(), 3);
        assert!(page["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["canContinue"] == false));

        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store.materialize_implicit_primary(7, "mac").unwrap();
        use super::super::stand_in_role_delegation::{ISSUE_GRANT, OWNER_GRANT};
        for (task, source, read_sources, project, expected) in [
            ("owner-worker", OWNER_GRANT, json!([]), Value::Null, true),
            ("issue-worker", ISSUE_GRANT, json!([]), Value::Null, false),
            (
                "source-worker",
                OWNER_GRANT,
                json!([{"id":"selected-source"}]),
                Value::Null,
                false,
            ),
            (
                "project-worker",
                OWNER_GRANT,
                json!([]),
                json!({"space_id":"project","store":"local"}),
                false,
            ),
        ] {
            let branch = json!({"root":task,"ancestors":["primary"],"roles":["@owner","@primary"],"rootDevice":"mac"});
            let mut worker = link(
                task,
                7,
                json!({"type":"stand_in_task","userId":7,
                "deviceId":"mac","standInId":"@primary","sourceTaskId":"primary","roleDelegation":branch}),
            );
            worker.runtime_handle["executionRequest"]["standInDelegation"] =
                json!({"sourceTaskId":"primary","userId":7,"roleDelegation":branch});
            let mut intent = json!({"sourceTaskId":"primary","roleId":"@primary",
                "sourceDevice":"mac","targetDevice":"mac","roleDelegation":branch,
                "readSources":read_sources,"execution":{"projectSpace":project}});
            intent[source] = json!({"root":task,"rootTaskId":"primary","userId":7});
            store
                .reserve_stand_in_role_request(task, 7, task, &intent, 16)
                .unwrap();
            handler.upsert_local_task(worker);
            identity.task_id = task.into();
            let page = handler
                .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
                .await
                .unwrap();
            assert_eq!(
                page["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|row| row["taskId"] == "primary"),
                expected,
                "{task}"
            );
            assert!(page["items"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["canContinue"] == false));
        }
        identity.task_id = "owner-worker".into();
        for field in ["userId", "deviceId", "type", "standInId"] {
            let mut parent = handler.local_task_link("primary").unwrap();
            let saved = parent.clone();
            parent.runtime_handle["origin"][field] = json!("foreign");
            handler.upsert_local_task(parent);
            assert!(
                handler
                    .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
                    .await
                    .is_err(),
                "{field}"
            );
            handler.upsert_local_task(saved);
        }
        let mut parent = handler.local_task_link("primary").unwrap();
        parent.status = "archived".into();
        handler.upsert_local_task(parent);
        assert!(handler
            .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
            .await
            .is_err());
    }

    #[test]
    fn source_work_source_reads_revalidate_actor_and_only_its_original_resource() {
        let (_root, handler, mut identity) = fixture();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let source = json!({"providerId":"test-provider","profile":"account","kind":"inbox","id":"selected","name":"Selected","policy":{"automatic":true,"askBeforeAct":true}});
        let mut other = source.clone();
        other["id"] = json!("other");
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"][0]["connections"] = json!([source, other]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let work = store
            .ingest_stand_in_message(
                7,
                "default",
                &source,
                &json!({"id":"event","at":"2026-01-01T00:00:00Z","text":"Question"}),
                None,
            )
            .unwrap();
        let id = work["id"].as_str().unwrap();
        let actor = link(
            id,
            7,
            json!({"type":"connection_work","userId":7,"deviceId":"mac","standInId":"default","workId":id}),
        );
        handler.upsert_local_task(actor.clone());
        identity.task_id = id.into();
        identity.work = Some(id.into());
        let bound = handler
            .authorize_work_source_read(&identity, &Value::Null)
            .unwrap();
        assert_eq!(bound["id"], "selected");
        assert!(handler
            .authorize_work_source_read(&identity, &source)
            .is_ok());
        for field in ["providerId", "profile", "kind", "id", "transport"] {
            let mut hint = source.clone();
            hint.as_object_mut().unwrap().remove(field);
            assert_eq!(
                handler
                    .authorize_work_source_read(&identity, &hint)
                    .unwrap(),
                bound
            );
            hint[field] = json!("foreign");
            assert!(handler
                .authorize_work_source_read(&identity, &hint)
                .is_err());
        }
        assert!(handler
            .authorize_work_source_read(&identity, &other)
            .is_err());
        for field in ["type", "userId", "deviceId", "standInId", "workId"] {
            let mut changed = actor.clone();
            changed.runtime_handle["origin"][field] = json!("foreign");
            handler.upsert_local_task(changed);
            assert!(
                handler
                    .authorize_work_source_read(&identity, &Value::Null)
                    .is_err(),
                "{field}"
            );
            handler.upsert_local_task(actor.clone());
        }
        for bindings in [Value::Null, json!([{"recordId":"missing"}])] {
            let mut changed = actor.clone();
            changed.runtime_handle["executionRequest"]["standInSourceBindings"] = bindings;
            handler.upsert_local_task(changed);
            assert!(handler
                .authorize_work_source_read(&identity, &Value::Null)
                .is_err());
        }
        handler.upsert_local_task(actor.clone());
        for denied_identity in [
            StandInMcpIdentity {
                review: true,
                ..identity.clone()
            },
            StandInMcpIdentity {
                memory_review: true,
                ..identity.clone()
            },
            StandInMcpIdentity {
                coordinator_batch: Some("foreign-batch".into()),
                ..identity.clone()
            },
            StandInMcpIdentity {
                project: Some(json!({"kind":"issue_work"})),
                ..identity.clone()
            },
            StandInMcpIdentity {
                readonly_worker: true,
                ..identity.clone()
            },
            StandInMcpIdentity {
                user: 8,
                ..identity.clone()
            },
            StandInMcpIdentity {
                device: "other-device".into(),
                ..identity.clone()
            },
        ] {
            assert!(handler
                .authorize_work_source_read(&denied_identity, &Value::Null)
                .is_err());
        }
        let mut changed = actor.clone();
        changed.runtime_handle["executionRequest"]["user_id"] = json!(8);
        handler.upsert_local_task(changed);
        assert!(handler
            .authorize_work_source_read(&identity, &Value::Null)
            .is_err());
        handler.upsert_local_task(actor.clone());
        let mut copied = actor.clone();
        copied.local_task_id = "copied-work-context".into();
        handler.upsert_local_task(copied);
        let mut copied_identity = identity.clone();
        copied_identity.task_id = "copied-work-context".into();
        assert!(handler
            .authorize_work_source_read(&copied_identity, &Value::Null)
            .is_err());
        let mut revoked = store.personal_stand_in(7, "mac").unwrap();
        revoked["roles"][0]["connections"] = json!([other]);
        store.save_personal_stand_in(7, "mac", revoked).unwrap();
        assert!(handler
            .authorize_work_source_read(&identity, &Value::Null)
            .is_err());
    }

    #[tokio::test]
    async fn connection_task_bindings_and_list_titles_follow_visible_work_messages() {
        let (_root, handler, mut identity) = fixture();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let settings = store.personal_stand_in(7, "mac").unwrap();
        let email = json!({
            "providerId":"connection/email",
            "profile":"mailbox",
            "kind":"mailbox",
            "id":"mailbox",
            "name":"Mailbox",
            "policy":{"automatic":true,"askBeforeAct":true,"immediate":false}
        });
        let mut saved = settings.clone();
        saved["roles"][0]["enabled"] = json!(true);
        saved["roles"][0]["connections"] = json!([email.clone()]);
        store.save_personal_stand_in(7, "mac", saved).unwrap();
        let work = store
            .ingest_stand_in_message(
                7,
                "default",
                &email,
                &json!({"id":"mail","text":"current mailbox content","at":"2026-01-02T00:00:00Z"}),
                None,
            )
            .unwrap();
        let work_id = work["id"].as_str().unwrap();
        let hidden = append_hidden_old_message(handler.task_store_path.as_ref(), work_id);
        let mut actor = link(
            work_id,
            7,
            json!({"type":"connection_work","userId":7,"deviceId":"mac","standInId":"default","workId":work_id}),
        );
        actor.title = "old private title".into();
        actor.runtime_handle["executionRequest"]["standInSourceBindings"] =
            json!([{"recordId":hidden["recordId"]}]);
        handler.upsert_local_task(actor.clone());
        identity.task_id = work_id.into();
        identity.work = Some(work_id.into());
        let scope = handler.conversation_scope(&identity, &store).unwrap();
        assert!(!handler.conversation_visible(&actor, &identity, &scope, &store));
        let denied = handler
            .read_stand_in_conversations(&identity, "read_task", &json!({"taskId":work_id}))
            .await
            .unwrap_err();
        assert_eq!(denied.code, "permission_denied");

        let email_message = store.stand_in_messages(7, work_id).unwrap()[0].clone();
        actor.runtime_handle["executionRequest"]["standInSourceBindings"] =
            json!([{"recordId":email_message["recordId"]}]);
        handler.upsert_local_task(actor.clone());
        assert!(handler.conversation_visible(&actor, &identity, &scope, &store));

        let page = handler
            .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
            .await
            .unwrap();
        let item = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["taskId"] == work_id)
            .unwrap();
        assert_eq!(item["title"], "Mailbox");
        assert!(!page.to_string().contains("old private title"));
        assert!(!page.to_string().contains("hidden old-account"));
    }

    #[test]
    fn primary_chat_reads_role_work_with_current_source_bindings() {
        let (_root, handler, _) = fixture();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let source = json!({
            "providerId":"connection/email",
            "profile":"mailbox",
            "kind":"mailbox",
            "id":"mailbox",
            "name":"Mailbox",
            "policy":{"automatic":true,"askBeforeAct":true,"immediate":false}
        });
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["primary"] = json!({
            "enabled":true,"prompt":"","preferences":"","connections":[]
        });
        settings["roles"][0]["enabled"] = json!(true);
        settings["roles"][0]["connections"] = json!([source.clone()]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let work = store
            .ingest_stand_in_message(
                7,
                "default",
                &source,
                &json!({"id":"mail","text":"current mailbox content","at":"2026-01-02T00:00:00Z"}),
                None,
            )
            .unwrap();
        let work_id = work["id"].as_str().unwrap();
        let hidden = append_hidden_old_message(handler.task_store_path.as_ref(), work_id);
        let message = store.stand_in_messages(7, work_id).unwrap().remove(0);
        let mut actor = link(
            work_id,
            7,
            json!({"type":"connection_work","userId":7,"deviceId":"mac","standInId":"default","workId":work_id}),
        );
        actor.updated_at += 1;
        actor.runtime_handle["executionRequest"]["standInSourceBindings"] = json!([{
            "recordId":message["recordId"],
            "source":message["source"]
        }]);
        handler.upsert_local_task(actor.clone());
        let primary = StandInMcpIdentity {
            task_id: "primary-chat".into(),
            user: 7,
            device: "mac".into(),
            role: Some("@primary".into()),
            work: None,
            ask_before_act: false,
            coordinator_batch: None,
            project: None,
            review: false,
            memory_review: false,
            readonly_worker: false,
        };
        handler.upsert_local_task(link(
            "primary-chat",
            7,
            json!({"type":"stand_in_identity","userId":7,"deviceId":"mac","standInId":"@primary"}),
        ));
        let scope = handler.conversation_scope(&primary, &store).unwrap();

        assert!(handler.conversation_visible(&actor, &primary, &scope, &store));
        assert_eq!(
            handler.conversation_title(&actor, &primary, &scope, &store),
            "Mailbox"
        );
        assert!(matches!(
            handler.next_context_search_candidate(&primary, &scope, &store, None),
            ContextSearchCandidate::Found(link) if link.local_task_id == work_id
        ));
        actor.runtime_handle["executionRequest"]["standInSourceBindings"] = json!([{
            "recordId":hidden["recordId"]
        }]);
        assert!(!handler.conversation_visible(&actor, &primary, &scope, &store));
        actor.runtime_handle["executionRequest"]["standInSourceBindings"] = json!([{
            "recordId":"moved-record",
            "source":message["source"]
        }]);
        assert!(handler.conversation_visible(&actor, &primary, &scope, &store));
        actor.runtime_handle["executionRequest"]["standInSourceBindings"] = json!([{
            "recordId":message["recordId"],
            "source":message["source"]
        }]);
        let mut restored = store.personal_stand_in(7, "mac").unwrap();
        restored["roles"] = json!([]);
        store.save_personal_stand_in(7, "mac", restored).unwrap();
        assert!(handler.conversation_visible(&actor, &primary, &scope, &store));
        assert_eq!(
            handler.conversation_title(&actor, &primary, &scope, &store),
            "Mailbox"
        );
        assert!(matches!(
            handler.next_context_search_candidate(&primary, &scope, &store, None),
            ContextSearchCandidate::Found(link) if link.local_task_id == work_id
        ));
        actor.runtime_handle["executionRequest"]["standInSourceBindings"] = json!([{
            "recordId":hidden["recordId"]
        }]);
        assert!(!handler.conversation_visible(&actor, &primary, &scope, &store));
    }

    #[tokio::test]
    async fn source_work_reads_only_current_role_and_exact_connected_scope() {
        let (_root, handler, mut identity) = fixture();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let source = json!({"providerId":"test-provider","profile":"account","kind":"inbox","id":"inbox","name":"Inbox","policy":{"automatic":true,"askBeforeAct":true}});
        let mut other = source.clone();
        other["id"] = json!("other");
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"][0]["connections"] = json!([source, other]);
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let work = store
            .ingest_stand_in_message(
                7,
                "default",
                &source,
                &json!({"id":"message","at":"2026-01-01T00:00:00Z","text":"hello"}),
                None,
            )
            .unwrap();
        let id = work["id"].as_str().unwrap();
        handler.upsert_local_task(link(id,7,json!({"type":"connection_work","userId":7,"deviceId":"mac","standInId":"default","workId":id})));
        let elsewhere = store
            .ingest_stand_in_message(
                7,
                "default",
                &other,
                &json!({"id":"other-message","at":"2026-01-01T00:00:00Z","text":"other"}),
                None,
            )
            .unwrap();
        let other_id = elsewhere["id"].as_str().unwrap();
        handler.upsert_local_task(link(other_id,7,json!({"type":"connection_work","userId":7,"deviceId":"mac","standInId":"default","workId":other_id})));
        identity.task_id = id.into();
        identity.work = Some(id.into());
        let page = handler
            .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
            .await
            .unwrap();
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert_eq!(page["items"][0]["taskId"], id);
        assert!(handler
            .read_stand_in_conversations(&identity, "read_task", &json!({"taskId":"identity"}))
            .await
            .is_err());
        assert!(handler
            .read_stand_in_conversations(&identity, "read_task", &json!({"taskId":other_id}))
            .await
            .is_err());
        let mut revoked = store.personal_stand_in(7, "mac").unwrap();
        revoked["roles"][0]["connections"] = json!([]);
        store.save_personal_stand_in(7, "mac", revoked).unwrap();
        assert!(handler
            .read_stand_in_conversations(&identity, "list_tasks", &json!({}))
            .await
            .is_err());
    }
}
