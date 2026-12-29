//! Native-approved outbound questions are durable consumers, independent of one-shot waits.
use super::*;
mod ambiguity;
mod delivery;
mod intake;
mod project;
#[cfg(test)]
mod tests;
use crate::task_runtime::mcp::StandInMcpIdentity;
use crate::task_runtime::personal_stand_in::{
    stand_in_collection_connection, stand_in_identities, DINGTALK_PROVIDER,
};

const TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const MAX_ACTIVE_INQUIRIES: usize = 64;

fn denied(message: &str) -> AppIpcError {
    AppIpcError::new("permission_denied", message)
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, AppIpcError> {
    value[key]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| invalid(&format!("Missing {key}")))
}

pub(super) fn is_collecting(record: &Value) -> bool {
    matches!(
        record["status"].as_str(),
        Some("submitting" | "receipting" | "waiting" | "archived")
    )
}

pub(super) fn is_active(record: &Value) -> bool {
    record["retired_at"].is_null()
        && (is_collecting(record)
            || matches!(
                record["status"].as_str(),
                Some("deleted" | "unknown" | "failed" | "recovered" | "closed" | "cancelled")
            ))
}

fn owner_key(user: i64) -> String {
    format!("user:{user}")
}

fn inquiry_id(task: &str, request: &str) -> String {
    format!(
        "dingtalk-inquiry:{:x}",
        Sha256::digest(json!([task, request]).to_string())
    )
}

// Discovery returns a mutable human-facing name alongside exact resource and
// account IDs. The name belongs to the inquiry record, not its shared collector.
fn inquiry_collector_source(source: &Value) -> Value {
    let mut collector = source.clone();
    collector.as_object_mut().unwrap().remove("name");
    collector
}

fn observed_event_matches(record: &Value, event: &Value) -> bool {
    let cutoff = match record.get("send_started_at") {
        Some(Value::Null) => return false,
        Some(value) => value.as_i64().unwrap_or(i64::MAX),
        None => record["started_at"].as_i64().unwrap_or(i64::MAX),
    };
    event["eventType"] == "message.received"
        && event["senderId"] == record["recipient_id"]
        && event["isOwn"] != true
        && event["id"].is_string()
        && super::super::super::stand_in_ingress::message_time(&event["at"])
            .is_ok_and(|at| at >= cutoff)
        && (record["conversation_id"].is_null()
            || event["conversationId"] == record["conversation_id"])
}

fn classify(record: &Value, event: &Value, ambiguous: bool) -> &'static str {
    if !observed_event_matches(record, event) {
        return "ignore";
    }
    if let Some(quote) = event["quotedMessageId"].as_str() {
        if record["message_id"].is_null() {
            return "candidate";
        }
        return if record["message_id"] == quote {
            "quoted"
        } else {
            "ignore"
        };
    }
    if record["source"]["kind"] != "direct" {
        return "ignore";
    }
    if ambiguous {
        "ambiguous"
    } else if record["message_id"].is_null() {
        "candidate"
    } else {
        "unquoted"
    }
}

fn remember_feedback(record: &mut Value, event: &Value, kind: &str) -> bool {
    let Some(id) = event["id"].as_str() else {
        return false;
    };
    if kind == "ignore" || record["seen_feedback"].get(id).is_some() {
        return false;
    }
    record["seen_feedback"][id] = json!(kind);
    record["feedback"]
        .as_array_mut()
        .unwrap()
        .push(json!({"event":event,"kind":kind,"delivered":false}));
    true
}

/// Save every new candidate in the same transaction as the collector checkpoint.
/// A subsequent reply must survive a running evaluation and observation compaction.
pub(super) fn capture_inquiries(state: &mut Value, source_id: &str, observation: &Value) -> bool {
    let Some(rows) = state["inquiries"].as_object_mut() else {
        return false;
    };
    let now = now_ms();
    let retained = observation["events"].as_array().unwrap();
    let candidates = ambiguity::capture_candidates(rows, source_id, retained, now);
    let mut wake = false;
    for record in rows
        .values_mut()
        .filter(|record| record["observation_id"] == source_id && is_collecting(record))
    {
        if record["expires_at"].as_i64().unwrap_or_default() <= now {
            continue;
        }
        let after = record["after_sequence"].as_u64().unwrap_or_default();
        if retained
            .first()
            .and_then(|event| event["sequence"].as_u64())
            .is_some_and(|first| after.saturating_add(1) < first)
        {
            record["error_code"] = json!("observation_history_gap");
            continue;
        }
        for entry in retained
            .iter()
            .filter(|entry| entry["sequence"].as_u64().unwrap_or_default() > after)
        {
            let event = &entry["event"];
            let cohort = event["id"].as_str().and_then(|id| candidates.get(id));
            let kind = classify(record, event, cohort.is_some());
            if event["quotedMessageId"].is_null()
                && matches!(kind, "unquoted" | "candidate")
                && event["id"].as_str().is_some_and(|id| {
                    record["ordinary_feedback"][id] == true
                        && record["seen_feedback"].get(id).is_none()
                })
            {
                record["seen_feedback"][event["id"].as_str().unwrap()] = json!("ordinary");
                continue;
            }
            if kind == "ignore" {
                continue;
            }
            if remember_feedback(record, event, kind) {
                if let Some(cohort) = cohort.filter(|_| kind == "ambiguous") {
                    record["feedback"]
                        .as_array_mut()
                        .unwrap()
                        .last_mut()
                        .unwrap()["ambiguity_candidates"] = json!(cohort);
                }
                wake |= matches!(kind, "quoted" | "unquoted");
            }
        }
        record["after_sequence"] = observation["sequence"].clone();
    }
    wake
}

pub(super) fn update_collection_health(state: &mut Value, source: &str, error: &Value) {
    let Some(rows) = state["inquiries"].as_object_mut() else {
        return;
    };
    for record in rows
        .values_mut()
        .filter(|row| row["observation_id"] == source && is_collecting(row))
    {
        record["collection_error"] = error.clone();
        if error == "dingtalk_account_changed" {
            record["status"] = json!("revoked");
            record["feedback"] = json!([]);
            record["seen_feedback"] = json!({});
            record["inflight"] = Value::Null;
        }
    }
}

fn apply_receipt(record: &mut Value, receipt: &Value) -> Result<(), AppIpcError> {
    let message = field(receipt, "openMessageId")?;
    let conversation = field(receipt, "openConversationId")?;
    if record["source"]["kind"] == "group" && record["source"]["id"] != conversation {
        return Err(invalid(
            "DingTalk receipt belongs to a different conversation",
        ));
    }
    record["message_id"] = json!(message);
    record["conversation_id"] = json!(conversation);
    record["status"] = json!("waiting");
    record["error_code"] = Value::Null;
    let snapshot = record.clone();
    let mut feedback = Vec::new();
    for mut item in snapshot["feedback"].as_array().unwrap().iter().cloned() {
        let kind = classify(&snapshot, &item["event"], item["kind"] == "ambiguous");
        let kind = if item["event"]["quotedMessageId"].is_null()
            && matches!(kind, "candidate" | "unquoted")
            && item["event"]["id"]
                .as_str()
                .is_some_and(|id| snapshot["ordinary_feedback"][id] == true)
        {
            "ordinary"
        } else {
            kind
        };
        if let Some(id) = item["event"]["id"].as_str() {
            record["seen_feedback"][id] = json!(kind);
        }
        if !matches!(kind, "ignore" | "ordinary") {
            item["kind"] = json!(kind);
            feedback.push(item);
        }
    }
    record["feedback"] = json!(feedback);
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::runtime_work::handler) enum InquiryIntake {
    Ordinary,
    AwaitingReceipt,
    Claimed,
}

fn same_channel(record: &Value, event: &Value) -> bool {
    let source = &event["source"];
    source["providerId"].as_str().unwrap_or(DINGTALK_PROVIDER) == DINGTALK_PROVIDER
        && record["source"]["kind"] == source["kind"]
        && record["source"]["id"] == source["id"]
        && record["source"]["profile"] == source["profile"]
        && (source["accountId"].is_null() || record["source"]["accountId"] == source["accountId"])
}

fn same_source(record: &Value, event: &Value) -> bool {
    same_channel(record, event)
        && event["roleIds"]
            .as_array()
            .is_some_and(|roles| roles.len() == 1 && roles[0] == record["role_id"])
}

fn feedback_ready(record: &Value) -> Vec<Value> {
    record["feedback"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| {
            item["delivered"] != true
                && matches!(
                    item["kind"].as_str(),
                    Some("quoted" | "unquoted" | "resolved")
                )
        })
        .cloned()
        .collect()
}

fn public_inquiry(id: &str, record: &Value, include_feedback: bool) -> Value {
    let pending = feedback_ready(record).len();
    let ambiguous: Vec<_> = record["feedback"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["kind"] == "ambiguous" && item["delivered"] != true)
        .map(|item| {
            if include_feedback {
                item["event"].clone()
            } else {
                json!({"id":item["event"]["id"],"at":item["event"]["at"]})
            }
        })
        .collect();
    json!({"inquiryId":id,"requestId":record["request_id"],"taskId":record["task_id"],"status":record["status"],"source":record["source"],"messageId":record["message_id"],"expiresAt":record["expires_at"],"pendingFeedback":pending,"ambiguousFeedback":ambiguous,"errorCode":record["error_code"],"collectionError":record["collection_error"]})
}

impl RuntimeWorkRpcHandler {
    async fn inquiry_actor(
        &self,
        identity: &StandInMcpIdentity,
    ) -> Result<(RuntimeTaskLink, Value), AppIpcError> {
        if identity.device != self.device_id
            || identity.readonly_worker
            || identity.coordinator_batch.is_some()
            || identity.review
            || identity.memory_review
        {
            return Err(denied("This execution cannot manage DingTalk inquiries"));
        }
        let link = self
            .local_task_link(&identity.task_id)
            .filter(|link| link.status != "archived" && !self.archived_link_is_deleted(link))
            .ok_or_else(|| denied("Inquiry conversation is unavailable"))?;
        let origin = &link.runtime_handle["origin"];
        if identity.is_project_inquiry() {
            if identity
                .project
                .as_ref()
                .and_then(|p| p["command"].as_str())
                != Some(field(
                    &link.runtime_handle["executionRequest"],
                    "runtime_command_id",
                )?)
                || identity.role.is_none()
            {
                return Err(denied("Project inquiry binding changed"));
            }
        } else if StandInMcpIdentity::inquiry_project_role(origin).is_some()
            || origin["userId"] != identity.user
            || origin["standInId"].as_str() != identity.role.as_deref()
            || !matches!(
                origin["type"].as_str(),
                Some("stand_in_identity" | "connection_work" | "dingtalk_work" | "issue_dispatch")
            )
        {
            return Err(denied("Inquiry conversation identity changed"));
        }
        let role = self
            .inquiry_role(
                identity.user,
                identity.role.as_deref().unwrap_or("@primary"),
                &link,
            )
            .await?;
        Ok((link, role))
    }

    async fn inquiry_role(
        &self,
        user: i64,
        role_id: &str,
        link: &RuntimeTaskLink,
    ) -> Result<Value, AppIpcError> {
        self.verify_local_stand_in_owner(user)?;
        if role_id.starts_with("project-inquiry:") {
            return self.project_inquiry_role(user, role_id, link).await;
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::super::super::stand_in::settings_error)?;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(super::super::super::stand_in::settings_error)?;
        let role = stand_in_identities(&settings)
            .into_iter()
            .find(|role| {
                role["id"] == role_id
                    && role["enabled"] == true
                    && self.stand_in_role_runs_here(role)
            })
            .ok_or_else(|| denied("Inquiry role is no longer available"))?;
        let origin = &link.runtime_handle["origin"];
        if origin["userId"] != user || origin["standInId"].as_str().unwrap_or("@primary") != role_id
        {
            return Err(denied(
                "Inquiry conversation is no longer owned by this role",
            ));
        }
        if origin["type"] != "stand_in_identity" {
            self.validate_followup_role_for_issue_lifecycle(&store, user, &role, link, true)
                .await?;
        }
        Ok(role)
    }

    fn close_invalid_issue_inquiry(&self, id: &str, error_code: &str) -> Result<(), AppIpcError> {
        let _guard = self
            .stand_in_lifecycle_gate
            .lock()
            .expect("stand-in lifecycle gate poisoned");
        self.update_inquiry(id, |record| {
            if is_collecting(record)
                || matches!(record["status"].as_str(), Some("recovered" | "closed"))
            {
                record["status"] = json!(if error_code == "issue_terminal" {
                    "cancelled"
                } else {
                    "revoked"
                });
                record["feedback"] = json!([]);
                record["inflight"] = Value::Null;
                record["accepted_commands"] = json!({});
                record["error_code"] = json!(error_code);
                // A candidate ordinary reply that was never admitted may
                // still belong to the contact's regular source subscription.
                // Preserve exact and already delivered reply ownership.
                if let Some(seen) = record["seen_feedback"].as_object_mut() {
                    seen.retain(|_, kind| {
                        matches!(kind.as_str(), Some("quoted" | "resolved" | "delivered"))
                    });
                }
            }
            Ok(())
        })
    }

    fn inquiry_role_ends_wait(error: &AppIpcError) -> bool {
        matches!(
            error.code.as_str(),
            "issue_terminal" | "permission_denied" | "source_removed" | "invalid_assignment"
        )
    }

    async fn inquiry_targets(&self, args: &Value) -> Result<Value, AppIpcError> {
        let kind = field(args, "kind")?;
        if !matches!(kind, "direct" | "group") {
            return Err(invalid("Choose an exact contact or group"));
        }
        let query = field(args, "query")?;
        let mut input = json!({"kind":kind,"query":query});
        if let Some(profile) = args["profile"].as_str() {
            input["profile"] = json!(profile);
        }
        self.connection_call("listResources", Some(DINGTALK_PROVIDER), input)
            .await
    }

    async fn verified_inquiry_target(
        &self,
        source: &Value,
        kind: &str,
    ) -> Result<Value, AppIpcError> {
        if source["providerId"] != DINGTALK_PROVIDER
            || source["kind"] != kind
            || source["id"] == "*"
            || source["scope"].is_string()
        {
            return Err(invalid("Choose an exact discovered DingTalk resource"));
        }
        let result = self.inquiry_targets(&json!({"kind":kind,"query":field(source,"name")?,"profile":field(source,"profile")?})).await?;
        let target = result["items"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|item| {
                item["id"] == source["id"]
                    && item["profile"] == source["profile"]
                    && item["accountId"] == source["accountId"]
                    && item["accountId"].is_string()
            })
            .cloned()
            .ok_or_else(|| denied("DingTalk target or account has changed; discover it again"))?;
        Ok(target)
    }

    fn require_group_inquiry_grant(role: &Value, source: &Value) -> Result<(), AppIpcError> {
        if source["kind"] == "group" && stand_in_collection_connection(role, source).is_none() {
            return Err(denied(
                "The inquiry group requires an existing all-message connection grant",
            ));
        }
        Ok(())
    }

    fn update_inquiry<T>(
        &self,
        id: &str,
        update: impl FnOnce(&mut Value) -> Result<T, AppIpcError>,
    ) -> Result<T, AppIpcError> {
        event_store::update(
            &self.event_subscription_path(),
            event_store::Scope::Row("inquiries", id),
            |state| {
                let record = state["inquiries"]
                    .get_mut(id)
                    .ok_or_else(|| invalid("Inquiry was not found"))?;
                update(record)
            },
        )
    }

    fn read_inquiry(&self, id: &str) -> Result<Value, AppIpcError> {
        event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Row("inquiries", id),
            |state| {
                state["inquiries"]
                    .get(id)
                    .cloned()
                    .ok_or_else(|| invalid("Inquiry was not found"))
            },
        )
    }

    pub(in crate::runtime_work::handler) async fn dingtalk_inquiry_operation(
        &self,
        identity: &StandInMcpIdentity,
        name: &str,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let (link, role) = self.inquiry_actor(identity).await?;
        if name == "find_dingtalk_inquiry_targets" {
            return self.inquiry_targets(args).await;
        }
        if name == "ask_dingtalk" {
            return self.ask_dingtalk(identity, &role, args).await;
        }
        let direct_owner = link.runtime_handle["origin"]["type"] == "stand_in_identity"
            && self.has_current_stand_in_owner_request(&link);
        let owner = direct_owner && role["id"] == "@primary";
        if name == "list_dingtalk_inquiries" {
            let key = owner_key(identity.user);
            let scope = if args["includeOtherConversations"] == true {
                if !owner {
                    return Err(denied(
                        "Only the owner conversation can inspect other inquiry waits",
                    ));
                }
                event_store::Scope::InquiryUser(&key)
            } else {
                event_store::Scope::InquiryTask(&identity.task_id)
            };
            return event_store::read(&self.event_subscription_path(), scope, |state| {
                Ok(
                    json!({"items":state["inquiries"].as_object().unwrap().iter()
                        .filter(|(_,record)| !identity.is_project_inquiry() || (record["role_id"] == role["id"] && record["user_id"] == identity.user))
                        .map(|(id,record)| public_inquiry(id,record,owner)).collect::<Vec<_>>()}),
                )
            });
        }
        let id = field(args, "inquiryId")?;
        let gate = self.task_send_gate(&format!("ding-inquiry:{id}"));
        let _guard = gate.lock().await;
        let record = self.read_inquiry(id)?;
        if record["user_id"] != identity.user
            || (record["task_id"] != identity.task_id && !owner)
            || (identity.is_project_inquiry() && record["role_id"] != role["id"])
        {
            return Err(denied("Inquiry does not belong to this conversation"));
        }
        match name {
            "close_dingtalk_inquiry" => self.update_inquiry(id, |record| {
                if !matches!(
                    record["status"].as_str(),
                    Some("closed" | "cancelled" | "expired")
                ) {
                    let unresolved = record["feedback"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|item| item["delivered"] != true);
                    if args["cancel"] == true && unresolved && !direct_owner {
                        return Err(denied(
                            "Discarding pending feedback requires an owner request",
                        ));
                    }
                    if args["cancel"] == true || !unresolved {
                        record["status"] = json!(if args["cancel"] == true {
                            "cancelled"
                        } else {
                            "closed"
                        });
                        record["feedback"] = json!([]);
                        record["inflight"] = Value::Null;
                    }
                }
                Ok(public_inquiry(id, record, owner))
            }),
            "resolve_dingtalk_inquiry_reply" => {
                if !owner && record["task_id"] != identity.task_id {
                    return Err(denied(
                        "Only the original conversation can resolve feedback",
                    ));
                }
                self.resolve_inquiry_reply(id, &record, field(args, "messageId")?)?;
                self.connection_observation_wakeup.notify_one();
                Ok(public_inquiry(id, &self.read_inquiry(id)?, owner))
            }
            "resume_dingtalk_inquiry" => {
                if !owner
                    || record["status"] != "deleted"
                    || record["expires_at"].as_i64().unwrap_or_default() <= now_ms()
                {
                    return Err(denied(
                        "Only an owner may recover an unexpired deleted conversation's inquiry",
                    ));
                }
                Self::require_group_inquiry_grant(&role, &record["source"])?;
                // The old native thread is gone. Continue already collected input only.
                self.update_inquiry(id, |record| {
                    record["task_id"] = json!(identity.task_id);
                    record["role_id"] = role["id"].clone();
                    record["status"] = json!("recovered");
                    record["inflight"] = Value::Null;
                    record["owning_goal"] = Value::Null;
                    Ok(public_inquiry(id, record, true))
                })
            }
            _ => Err(invalid("Unknown DingTalk inquiry operation")),
        }
    }

    async fn ask_dingtalk(
        &self,
        identity: &StandInMcpIdentity,
        role: &Value,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let request = field(args, "requestId")?;
        let text = field(args, "text")?;
        if request.len() > 256 || text.len() > 20000 {
            return Err(invalid(
                "Inquiry key or question exceeds its maximum length",
            ));
        }
        let id = inquiry_id(&identity.task_id, request);
        let gate = self.task_send_gate(&format!("ding-inquiry:{id}"));
        let _guard = gate.lock().await;
        let original = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::Row("inquiries", &id),
            |state| Ok(state["inquiries"].get(&id).cloned()),
        )?;
        let intent = format!(
            "{:x}",
            Sha256::digest(
                json!({"source":args["source"],"recipient":args["recipient"],"text":text})
                    .to_string()
            )
        );
        if let Some(original) = original {
            if identity.is_project_inquiry()
                && (original["role_id"] != role["id"] || original["user_id"] != identity.user)
            {
                return Err(denied("Inquiry belongs to another assignment"));
            }
            if original["intent"] != intent {
                return Err(invalid("requestId belongs to another inquiry"));
            }
            return Ok(public_inquiry(&id, &original, false));
        }
        let kind = field(&args["source"], "kind")?;
        let mut source = self.verified_inquiry_target(&args["source"], kind).await?;
        let recipient = if kind == "group" {
            let person = self
                .verified_inquiry_target(&args["recipient"], "direct")
                .await?;
            if person["profile"] != source["profile"] || person["accountId"] != source["accountId"]
            {
                return Err(denied("Group and participant accounts differ"));
            }
            source["collectionKey"] = json!("all-messages");
            Self::require_group_inquiry_grant(role, &source)?;
            let recipient = field(&person, "id")?.to_owned();
            if !text.contains(&format!("<@{recipient}>")) {
                return Err(invalid(
                    "Include the verified group participant's mention in the inquiry",
                ));
            }
            recipient
        } else {
            field(&source, "id")?.to_owned()
        };
        let key = owner_key(identity.user);
        // Account-level admission serializes the limit and source activation, not sends.
        let admission = self.task_send_gate(&format!("ding-inquiry-admission:{key}"));
        let admission_guard = admission.lock().await;
        let count = event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::InquiryUser(&key),
            |state| {
                Ok(state["inquiries"]
                    .as_object()
                    .unwrap()
                    .values()
                    .filter(|row| {
                        is_collecting(row)
                            && row["expires_at"].as_i64().unwrap_or_default() > now_ms()
                    })
                    .count())
            },
        )?;
        if count >= MAX_ACTIVE_INQUIRIES {
            return Err(invalid(
                "Too many pending DingTalk inquiries; finish or cancel an existing wait",
            ));
        }
        let task = &identity.task_id;
        let goal_gate = self.task_send_gate(&format!("goal-status:{task}"));
        let goal_guard = goal_gate.lock().await;
        let goal = if self
            .local_task_link(task)
            .is_some_and(|link| matches!(link.goal_status.as_deref(), Some("active" | "blocked")))
        {
            self.read_event_goal(task).await?
        } else {
            Value::Null
        };
        let owning_goal = matches!(goal["status"].as_str(), Some("active" | "blocked"))
            .then(|| goal_identity(&goal));
        // DWS may report second-resolution timestamps. Include the activation second.
        let started = now_ms().div_euclid(1000) * 1000;
        source["inquiryScope"] = json!(true);
        source["inquiryOwner"] = json!(identity.user);
        if kind == "group" {
            source["inquiryRecipientId"] = json!(recipient);
        }
        source["enabledAfter"] = json!(chrono::DateTime::from_timestamp_millis(started)
            .unwrap()
            .to_rfc3339());
        source["policy"] = json!({"automatic":false,"askBeforeAct":true});
        self.connection_call("validate", Some(DINGTALK_PROVIDER), source.clone())
            .await?;
        let activation = self.connection_observation_activations.read().await;
        let mut collector_source = inquiry_collector_source(&source);
        let (observation_id, _, _) = self
            .attach_event_observation(&mut collector_source, None)
            .await?;
        collector_source["name"] = source["name"].clone();
        source = collector_source;
        let mut record = json!({"owner_key":key,"user_id":identity.user,"role_id":role["id"],"task_id":identity.task_id,"device_id":self.device_id,"request_id":request,"intent":intent,"source":source,"recipient_id":recipient,"conversation_id":null,"message_id":null,"observation_id":observation_id,"started_at":started,"send_started_at":null,"expires_at":started+TTL_MS,"status":"submitting","feedback":[],"inflight":null,"owning_goal":owning_goal});
        event_store::update(
            &self.event_subscription_path(),
            event_store::Scope::Source(&observation_id),
            |state| {
                let observation = state["observations"][&observation_id].clone();
                // The question has not been sent yet. Even events from the
                // activation second that are already observed belong to the
                // preceding exchange. Persist the current head atomically
                // so feedback collected during the send still reaches us.
                let sequence = observation["sequence"].as_u64().ok_or_else(|| {
                    AppIpcError::new(
                        "control_storage_failed",
                        "Invalid inquiry observation cursor",
                    )
                })?;
                record["after_sequence"] = json!(sequence);
                state["inquiries"][&id] = record;
                capture_inquiries(state, &observation_id, &observation);
                Ok(())
            },
        )?;
        drop(activation);
        drop(goal_guard);
        drop(admission_guard);
        // Persist before the external action. A crash or uncertain response never resends it.
        if let Err(error) = self
            .inquiry_actor(identity)
            .await
            .and_then(|(_, role)| Self::require_group_inquiry_grant(&role, &source))
        {
            self.mark_inquiry_unsent(&observation_id, &id, None, "revoked", &error.code)?;
            return Err(error);
        }
        if let Err(error) = self
            .connection_call("validate", Some(DINGTALK_PROVIDER), source.clone())
            .await
        {
            self.mark_inquiry_unsent(&observation_id, &id, None, "failed", &error.code)?;
            return Err(error);
        }
        let current = event_store::update(
            &self.event_subscription_path(),
            event_store::Scope::Source(&observation_id),
            |state| {
                let sequence = state["observations"][&observation_id]["sequence"].clone();
                let record = state["inquiries"]
                    .as_object_mut()
                    .and_then(|rows| rows.get_mut(&id))
                    .ok_or_else(|| invalid("Inquiry is no longer collecting"))?;
                if record["status"] == "submitting" {
                    let send_started = now_ms().div_euclid(1000) * 1000;
                    record["send_started_at"] = json!(send_started);
                    if sequence.is_u64() {
                        record["after_sequence"] = sequence;
                    }
                }
                Ok(record.clone())
            },
        )?;
        if current["status"] != "submitting" {
            return Ok(public_inquiry(&id, &current, false));
        }
        let uuid = id.strip_prefix("dingtalk-inquiry:").unwrap_or(&id);
        let result =
            crate::runtime_work::dingtalk::send_inquiry(&source, &recipient, text, uuid).await;
        if result.as_ref().is_ok_and(|result| {
            result["success"] == true
                && matches!(
                    result["result"]["sendStatus"].as_str(),
                    Some("FAIL" | "FAILED")
                )
                && result["result"]["openTaskId"].is_null()
        }) {
            self.mark_inquiry_unsent(&observation_id, &id, None, "failed", "dingtalk_send_failed")?;
            return Ok(public_inquiry(&id, &self.read_inquiry(&id)?, false));
        }
        self.update_inquiry(&id, |record| {
            if record["status"] != "submitting" {
                return Ok(public_inquiry(&id, record, false));
            }
            match &result {
                Ok(result)
                    if result["success"] == true && result["result"]["openTaskId"].is_string() =>
                {
                    record["send_task_id"] = result["result"]["openTaskId"].clone();
                    record["status"] = json!("receipting");
                }
                Ok(result)
                    if result["success"] == true && result["result"]["sendStatus"] == "SUCCESS" =>
                {
                    if apply_receipt(record, &result["result"]).is_err() {
                        record["status"] = json!("unknown");
                        record["error_code"] = json!("dingtalk_receipt_invalid");
                    }
                }
                _ => {
                    record["status"] = json!("unknown");
                    record["error_code"] = json!(result
                        .as_ref()
                        .err()
                        .map(|error| error.code.as_str())
                        .unwrap_or("dingtalk_send_outcome_unknown"));
                }
            }
            if !is_collecting(record) {
                record["feedback"] = json!([]);
                record["seen_feedback"] = json!({});
            }
            Ok(public_inquiry(&id, record, false))
        })
    }

    fn resolve_inquiry_reply(
        &self,
        id: &str,
        record: &Value,
        message: &str,
    ) -> Result<(), AppIpcError> {
        let source = field(record, "observation_id")?;
        event_store::update(
            &self.event_subscription_path(),
            event_store::Scope::InquirySource(source),
            |state| {
                let rows = state["inquiries"].as_object_mut().unwrap();
                let target = rows
                    .get_mut(id)
                    .ok_or_else(|| invalid("Inquiry is no longer collecting"))?;
                if !matches!(
                    target["status"].as_str(),
                    Some("waiting" | "archived" | "deleted" | "recovered")
                ) || target["expires_at"].as_i64().unwrap_or_default() <= now_ms()
                {
                    return Err(invalid("Inquiry is no longer accepting feedback"));
                }
                if target["message_id"].is_null() {
                    return Err(invalid(
                        "Await verified send receipt before resolving feedback",
                    ));
                }
                let item = target["feedback"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|item| {
                        item["kind"] == "ambiguous"
                            && item["event"]["id"] == message
                            && item["delivered"] != true
                    })
                    .ok_or_else(|| invalid("Ambiguous feedback is no longer available"))?;
                item["kind"] = json!("resolved");
                target["seen_feedback"][message] = json!("resolved");
                for (other, row) in rows {
                    if other != id {
                        row["feedback"].as_array_mut().unwrap().retain(|item| {
                            item["kind"] != "ambiguous" || item["event"]["id"] != message
                        });
                    }
                }
                Ok(())
            },
        )
    }
}
