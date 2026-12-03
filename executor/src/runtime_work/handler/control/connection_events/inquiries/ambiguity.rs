//! Preserve the original attribution candidates until a proven non-send removes one.
use super::*;

pub(super) fn capture_candidates(
    rows: &serde_json::Map<String, Value>,
    source: &str,
    entries: &[Value],
    now: i64,
) -> HashMap<String, Vec<String>> {
    let direct: Vec<_> = rows
        .iter()
        .filter(|(_, record)| {
            record["observation_id"] == source
                && record["source"]["kind"] == "direct"
                && record["send_outcome"] != "not_sent"
                && (is_collecting(record)
                    || matches!(
                        record["status"].as_str(),
                        Some("expired" | "closed" | "deleted" | "recovered" | "unknown")
                    ))
        })
        .collect();
    entries
        .iter()
        .filter_map(|entry| {
            let event = &entry["event"];
            if !event["quotedMessageId"].is_null() {
                return None;
            }
            let id = event["id"].as_str()?;
            let event_at =
                super::super::super::stand_in_ingress::message_time(&event["at"]).unwrap_or(now);
            let candidates: Vec<_> = direct
                .iter()
                .filter(|(_, record)| {
                    record["expires_at"].as_i64().unwrap_or_default() > event_at
                        && observed_event_matches(record, event)
                })
                .map(|(id, _)| id.to_string())
                .collect();
            (candidates.len() > 1).then(|| (id.to_owned(), candidates))
        })
        .collect()
}

/// Only an explicit non-send outcome may remove a historical attribution candidate.
/// Closing, expiring, revoking or losing a receipt does not prove a message never arrived.
pub(super) fn mark_unsent(
    state: &mut Value,
    id: &str,
    send_task_id: Option<&str>,
    terminal: &str,
    error_code: &str,
) -> bool {
    let rows = state["inquiries"].as_object_mut().unwrap();
    let Some(record) = rows.get_mut(id) else {
        return false;
    };
    let expected = if send_task_id.is_some() {
        "receipting"
    } else {
        "submitting"
    };
    let same_send = match send_task_id {
        Some(send_task_id) => record["send_task_id"] == send_task_id,
        None => record["send_task_id"].is_null(),
    };
    // The inquiry gate serializes one immutable send request. Goal completion
    // may close it while that request or its exact receipt lookup is in flight.
    let goal_closed = record["status"] == "closed" && record["owning_goal"].is_object();
    if (record["status"] != expected && !goal_closed)
        || !same_send
        || !record["message_id"].is_null()
        || record["send_outcome"] == "not_sent"
    {
        return false;
    }
    if !goal_closed {
        record["status"] = json!(terminal);
    }
    record["error_code"] = json!(error_code);
    record["send_outcome"] = json!("not_sent");
    record["feedback"] = json!([]);
    record["seen_feedback"] = json!({});
    record["ordinary_feedback"] = json!({});
    let mut wake = false;
    let now = now_ms();
    for (other_id, record) in rows.iter_mut().filter(|(other, record)| {
        other.as_str() != id
            && (is_collecting(record)
                || matches!(record["status"].as_str(), Some("deleted" | "recovered")))
            && record["expires_at"].as_i64().unwrap_or_default() > now
    }) {
        let snapshot = record.clone();
        let mut changes = Vec::new();
        for item in record["feedback"].as_array_mut().unwrap().iter_mut() {
            if item["kind"] != "ambiguous" || item["delivered"] == true {
                continue;
            }
            let Some(candidates) = item["ambiguity_candidates"].as_array_mut() else {
                // Old durable entries lack candidate evidence and remain ambiguous.
                continue;
            };
            if !candidates
                .iter()
                .any(|candidate| candidate.as_str() == Some(id))
            {
                continue;
            }
            candidates.retain(|candidate| candidate.as_str() != Some(id));
            if candidates.len() != 1 || candidates[0] != other_id.as_str() {
                continue;
            }
            let Some(message_id) = item["event"]["id"].as_str() else {
                continue;
            };
            let kind = if snapshot["ordinary_feedback"][message_id] == true {
                "ordinary"
            } else {
                classify(&snapshot, &item["event"], false)
            };
            if kind == "ignore" {
                continue;
            }
            changes.push((message_id.to_owned(), kind));
            item["kind"] = json!(kind);
            item.as_object_mut().unwrap().remove("ambiguity_candidates");
            wake |= kind == "unquoted";
        }
        for (message_id, kind) in changes {
            record["seen_feedback"][message_id] = json!(kind);
        }
        record["feedback"]
            .as_array_mut()
            .unwrap()
            .retain(|item| item["kind"] != "ordinary");
    }
    wake
}

pub(super) fn pending_attention(state: &Value, user: i64, device: &str, now: i64) -> Value {
    let rows = state["inquiries"].as_object().unwrap();
    let current = |record: &Value| {
        record["user_id"] == user
            && record["device_id"] == device
            && record["expires_at"].as_i64().unwrap_or_default() > now
    };
    let mut ambiguous = HashSet::new();
    let mut deleted = 0;
    for record in rows.values().filter(|record| current(record)) {
        if !matches!(
            record["status"].as_str(),
            Some("waiting" | "archived" | "recovered" | "deleted")
        ) || !record["message_id"].is_string()
        {
            continue;
        }
        let pending = record["feedback"].as_array().unwrap();
        if record["status"] == "deleted"
            && pending.iter().any(|item| {
                item["delivered"] != true
                    && matches!(
                        item["kind"].as_str(),
                        Some("quoted" | "unquoted" | "resolved" | "ambiguous")
                    )
            })
        {
            deleted += 1;
        }
        for item in pending
            .iter()
            .filter(|item| item["kind"] == "ambiguous" && item["delivered"] != true)
        {
            // A still-pending send may disambiguate without requiring owner action.
            let awaiting = item["ambiguity_candidates"].as_array().is_some_and(|ids| {
                ids.iter().any(|id| {
                    id.as_str()
                        .and_then(|id| rows.get(id))
                        .is_some_and(|candidate| {
                            current(candidate)
                                && matches!(
                                    candidate["status"].as_str(),
                                    Some("submitting" | "receipting")
                                )
                        })
                })
            });
            if !awaiting {
                let source = &record["source"];
                ambiguous.insert(
                    json!([
                        source["profile"],
                        source["accountId"],
                        source["id"],
                        item["event"]["id"]
                    ])
                    .to_string(),
                );
            }
        }
    }
    json!({"ambiguousCount":ambiguous.len(),"deletedCount":deleted})
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn dingtalk_pending_feedback_attention(
        &self,
        user: i64,
    ) -> Result<Value, AppIpcError> {
        self.verify_local_stand_in_owner(user)?;
        event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::InquiryIntake(&owner_key(user)),
            |state| Ok(pending_attention(state, user, &self.device_id, now_ms())),
        )
    }

    pub(super) fn mark_inquiry_unsent(
        &self,
        source: &str,
        id: &str,
        send_task_id: Option<&str>,
        terminal: &str,
        error_code: &str,
    ) -> Result<(), AppIpcError> {
        let wake = event_store::update(
            &self.event_subscription_path(),
            event_store::Scope::InquirySource(source),
            |state| Ok(mark_unsent(state, id, send_task_id, terminal, error_code)),
        )?;
        if wake {
            self.connection_observation_wakeup.notify_one();
        }
        Ok(())
    }
}
