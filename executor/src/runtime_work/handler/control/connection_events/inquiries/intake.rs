//! Exact reply routing and runtime admission.
use super::*;

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) fn validate_dingtalk_feedback_admission(
        &self,
        link: &RuntimeTaskLink,
        marker: &Value,
        operation: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let id = field(marker, "inquiryId")?;
        let command = operation
            .filter(|command| marker["commandId"] == *command)
            .ok_or_else(|| denied("Inquiry feedback has no exact command receipt"))?;
        let record = self.read_inquiry(id)?;
        let (user, role) = project::principal(link)?;
        if record["task_id"] != link.local_task_id
            || record["user_id"] != user
            || record["role_id"] != role
            || record["device_id"] != self.device_id
        {
            return Err(denied("Inquiry feedback belongs to another conversation"));
        }
        if link.status == "archived"
            || !matches!(
                record["status"].as_str(),
                Some("waiting" | "closed" | "recovered")
            )
            || record["expires_at"].as_i64().unwrap_or_default() <= now_ms()
        {
            return Err(AppIpcError::new(
                "subscription_cancelled",
                "Inquiry feedback is no longer authorized",
            ));
        }
        if record["inflight"]["command"] != command && record["accepted_commands"][command] != true
        {
            return Err(denied("Inquiry feedback command was not accepted"));
        }
        Ok(record["source"].clone())
    }

    pub(in crate::runtime_work::handler) async fn validate_dingtalk_feedback_current(
        &self,
        link: &RuntimeTaskLink,
        marker: &Value,
        operation: Option<&str>,
    ) -> Result<(), AppIpcError> {
        let source = self.validate_dingtalk_feedback_admission(link, marker, operation)?;
        let record = self.read_inquiry(field(marker, "inquiryId")?)?;
        if record["owning_goal"].is_object() && is_collecting(&record) {
            self.reconcile_connection_goal_waits(&link.local_task_id)
                .await?;
            self.validate_dingtalk_feedback_admission(link, marker, operation)?;
        }
        let origin = &link.runtime_handle["origin"];
        let role = self
            .inquiry_role(
                record["user_id"]
                    .as_i64()
                    .ok_or_else(|| denied("Missing inquiry owner"))?,
                field(&record, "role_id")?,
                link,
            )
            .await;
        let role = match role {
            Err(error)
                if (origin["type"] == "issue_dispatch" || project::project_record(&record))
                    && Self::inquiry_role_ends_wait(&error) =>
            {
                self.close_invalid_issue_inquiry(field(marker, "inquiryId")?, &error.code)?;
                return Err(AppIpcError::new("subscription_cancelled", &error.message));
            }
            result => result?,
        };
        Self::require_group_inquiry_grant(&role, &source)?;
        self.connection_call("validate", Some(DINGTALK_PROVIDER), source)
            .await?;
        Ok(())
    }
    pub(in crate::runtime_work::handler) fn current_dingtalk_inquiries(
        &self,
        user: i64,
    ) -> Result<Vec<(String, Value)>, AppIpcError> {
        event_store::read(
            &self.event_subscription_path(),
            event_store::Scope::InquiryIntake(&owner_key(user)),
            |state| {
                Ok(state["inquiries"]
                    .as_object()
                    .unwrap()
                    .iter()
                    .map(|(id, record)| (id.clone(), record.clone()))
                    .collect())
            },
        )
    }

    /// Existing permanent source intake must not consume a correlated reply again.
    /// Unrelated direct messages retain their ordinary source route.
    pub(in crate::runtime_work::handler) async fn claim_dingtalk_inquiry_reply(
        &self,
        inquiries: &[(String, Value)],
        event: &Value,
    ) -> Result<InquiryIntake, AppIpcError> {
        let message = &event["message"];
        let Some(id) = message["id"].as_str() else {
            return Ok(InquiryIntake::Ordinary);
        };
        let Some(quote) = message["quotedMessageId"].as_str() else {
            let outcome = self.claim_nonquoted_reply(inquiries, event).await?;
            if outcome == InquiryIntake::Claimed {
                self.connection_observation_wakeup.notify_one();
            }
            return Ok(outcome);
        };
        let mut awaiting = false;
        for (key, snapshot) in inquiries.iter().filter(|(_, record)| {
            reply_route_matches(record, event) && observed_event_matches(record, message)
        }) {
            if snapshot["message_id"] != quote && !snapshot["message_id"].is_null() {
                continue;
            }
            let outcome = self.update_inquiry(key, |record| {
                if !reply_route_matches(record, event)
                    || !observed_event_matches(record, message)
                    || record["expires_at"].as_i64().unwrap_or_default() <= now_ms()
                {
                    return Ok(InquiryIntake::Ordinary);
                }
                if record["message_id"] == quote
                    && matches!(
                        record["seen_feedback"][id].as_str(),
                        Some("quoted" | "delivered")
                    )
                {
                    return Ok(InquiryIntake::Claimed);
                }
                if !is_collecting(record) {
                    return Ok(InquiryIntake::Ordinary);
                }
                let kind = classify(record, message, false);
                if kind == "quoted" {
                    remember_feedback(record, message, kind);
                    return Ok(InquiryIntake::Claimed);
                }
                if kind == "candidate" {
                    remember_feedback(record, message, kind);
                    return Ok(InquiryIntake::AwaitingReceipt);
                }
                Ok(InquiryIntake::Ordinary)
            })?;
            match outcome {
                InquiryIntake::Claimed => {
                    self.connection_observation_wakeup.notify_one();
                    return Ok(outcome);
                }
                InquiryIntake::AwaitingReceipt => awaiting = true,
                InquiryIntake::Ordinary => {}
            }
        }
        Ok(if awaiting {
            InquiryIntake::AwaitingReceipt
        } else {
            InquiryIntake::Ordinary
        })
    }

    async fn claim_nonquoted_reply(
        &self,
        inquiries: &[(String, Value)],
        event: &Value,
    ) -> Result<InquiryIntake, AppIpcError> {
        if event["source"]["kind"] != "direct" {
            return Ok(InquiryIntake::Ordinary);
        }
        let message = &event["message"];
        let message_id = field(message, "id")?;
        let Some((_, snapshot)) = inquiries.iter().find(|(_, record)| {
            same_channel(record, event) && observed_event_matches(record, message)
        }) else {
            return Ok(InquiryIntake::Ordinary);
        };
        // Ordinary intake can run before inquiry maintenance. Reuse the
        // current Issue authority read only for actual candidate messages.
        // Terminal Issue candidates must release the ordinary source route.
        for (id, record) in inquiries.iter().filter(|(_, record)| {
            same_channel(record, event)
                && observed_event_matches(record, message)
                && is_collecting(record)
                && record["expires_at"].as_i64().unwrap_or_default() > now_ms()
                && !matches!(
                    record["seen_feedback"][message_id].as_str(),
                    Some("delivered" | "resolved" | "ordinary")
                )
        }) {
            let Some(link) = self
                .local_task_link(field(record, "task_id")?)
                .filter(|link| {
                    link.runtime_handle["origin"]["type"] == "issue_dispatch"
                        || project::project_record(record)
                })
            else {
                continue;
            };
            if let Err(error) = self
                .inquiry_role(
                    record["user_id"].as_i64().unwrap_or_default(),
                    field(record, "role_id")?,
                    &link,
                )
                .await
            {
                if Self::inquiry_role_ends_wait(&error) {
                    self.close_invalid_issue_inquiry(id, &error.code)?;
                } else {
                    log_executor_event(
                        "DingTalk inquiry attribution deferred",
                        &[("code", error.code)],
                    );
                    return Ok(InquiryIntake::AwaitingReceipt);
                }
            }
        }
        event_store::update(
            &self.event_subscription_path(),
            event_store::Scope::InquiryIntake(field(snapshot, "owner_key")?),
            |state| claim_nonquoted(state, event),
        )
    }
}

fn reply_route_matches(record: &Value, event: &Value) -> bool {
    if event["source"]["kind"] == "direct" {
        return same_channel(record, event);
    }
    same_source(record, event)
}

// Ordinary and inquiry intake must agree on the current candidate set within
// the same transaction as a receipt/failure reconciliation.
pub(super) fn claim_nonquoted(
    state: &mut Value,
    event: &Value,
) -> Result<InquiryIntake, AppIpcError> {
    let message = &event["message"];
    let id = field(message, "id")?;
    let rows = state["inquiries"].as_object_mut().unwrap();
    let now = now_ms();
    let matches = |record: &Value| {
        same_channel(record, event)
            && observed_event_matches(record, message)
            && record["expires_at"].as_i64().unwrap_or_default() > now
    };
    if rows.values().any(|record| {
        matches(record)
            && (matches!(
                record["seen_feedback"][id].as_str(),
                Some("delivered" | "resolved")
            ) || (record["status"] != "revoked"
                && (record["seen_feedback"][id] == "unquoted"
                    || (record["seen_feedback"][id] == "ambiguous"
                        && record["message_id"].is_string()))))
    }) {
        return Ok(InquiryIntake::Claimed);
    }
    // Preserve ordinary ownership already recorded by earlier versions.
    if rows.values().any(|record| {
        matches(record)
            && (record["seen_feedback"][id] == "ordinary"
                || record["ordinary_feedback"][id] == true)
    }) {
        return Ok(InquiryIntake::Ordinary);
    }
    let candidates = rows
        .iter()
        .filter(|(_, record)| matches(record) && is_collecting(record))
        .map(|(key, _)| key.clone())
        .collect::<Vec<_>>();
    if candidates.is_empty() {
        return Ok(InquiryIntake::Ordinary);
    }
    let ambiguous = candidates.len() > 1;
    for key in &candidates {
        let record = rows.get_mut(key).unwrap();
        let kind = classify(record, message, ambiguous);
        if remember_feedback(record, message, kind) && ambiguous {
            record["feedback"]
                .as_array_mut()
                .unwrap()
                .last_mut()
                .unwrap()["ambiguity_candidates"] = json!(candidates);
        }
    }
    if candidates
        .iter()
        .any(|key| rows[key]["message_id"].is_string())
    {
        return Ok(InquiryIntake::Claimed);
    }
    // Until at least one send succeeds, retain ordinary intake. If every
    // candidate proves unsent, the message keeps its normal source route.
    Ok(InquiryIntake::AwaitingReceipt)
}
