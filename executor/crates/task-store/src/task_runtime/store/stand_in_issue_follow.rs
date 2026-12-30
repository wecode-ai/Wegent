//! Persistent comment consumers and conversation-level delivery receipts.
use super::*;
use sha2::{Digest, Sha256};

const SUBSCRIPTION: &str = "stand_in_issue_comment_subscription";
const FEEDBACK: &str = "stand_in_issue_feedback";
const BATCH: &str = "stand_in_issue_feedback_batch";

fn record_id(prefix: &str, identity: Value) -> String {
    format!("{prefix}:{:x}", Sha256::digest(identity.to_string()))
}

fn invalid(message: &str) -> TaskRuntimeError {
    TaskRuntimeError::Invalid(message.into())
}

fn passive_reactivation(spec: &Value, previous: &Value) -> Value {
    // Permission revocation and scope changes are always fresh grants. Only
    // a confirmed terminal following subscription may resume at the actual
    // reopening of that same Issue.
    if spec["scope"] == "passive_following" && previous["status"] == "terminal" {
        let timestamp = |value: &Value| {
            value
                .as_str()
                .and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok())
        };
        if let Some((reopened, closed)) =
            timestamp(&spec["reopenedAt"]).zip(timestamp(&previous["terminalAt"]))
        {
            if reopened >= closed
                && timestamp(&previous["activation"]).is_some_and(|prior| reopened > prior)
                && reopened.with_timezone(&Utc) <= Utc::now()
            {
                return json!(timestamp(&spec["activation"])
                    .map_or(reopened, |activation| activation.max(reopened))
                    .to_rfc3339());
            }
        }
    }
    json!(now())
}

fn settle_feedback_record(record: &mut Value, status: &str) {
    record["status"] = json!(status);
    record["settledAt"] = json!(now());
    if let Some(event) = record["event"].as_object_mut() {
        event.remove("body");
    }
}

fn read(connection: &Connection, id: &str, kind: &str) -> Result<Option<Value>, TaskRuntimeError> {
    let record: Option<String> = connection
        .query_row(
            "SELECT metadata FROM loop_items WHERE id=?1 AND resource_type=?2",
            params![id, kind],
            |row| row.get(0),
        )
        .optional()?;
    record
        .map(|record| serde_json::from_str(&record).map_err(|error| invalid(&error.to_string())))
        .transpose()
}

fn write(connection: &Connection, kind: &str, record: &Value) -> Result<(), TaskRuntimeError> {
    connection.execute(
        "INSERT INTO loop_items(id,resource_type,user_id,device_id,task_id,status,metadata,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status,metadata=excluded.metadata,updated_at=excluded.updated_at",
        params![record["id"].as_str(), kind, record["userId"].as_i64(), record["deviceId"].as_str(),
            record["taskId"].as_str(), record["status"].as_str(), record.to_string(), now()],
    )?;
    Ok(())
}

fn list(
    connection: &Connection,
    kind: &str,
    user: i64,
    device: &str,
    status: Option<&str>,
) -> Result<Vec<Value>, TaskRuntimeError> {
    let predicate = if status.is_some() {
        "status=?4"
    } else {
        "?4 IS NULL"
    };
    let mut statement = connection.prepare(&format!(
        "SELECT metadata FROM loop_items WHERE resource_type=?1 AND user_id=?2
         AND device_id=?3 AND {predicate} ORDER BY created_at,id",
    ))?;
    let rows = statement.query_map(params![kind, user, device, status], |row| {
        row.get::<_, String>(0)
    })?;
    rows.map(|row| serde_json::from_str(&row?).map_err(|error| invalid(&error.to_string())))
        .collect()
}

fn enqueue_feedback(
    connection: &Connection,
    subscription: &Value,
    delivery: &Value,
) -> Result<(), TaskRuntimeError> {
    let task = delivery["taskId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid("Missing feedback conversation"))?;
    let comment = delivery["event"]["commentId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid("Missing feedback comment"))?;
    let id = record_id(
        FEEDBACK,
        json!([
            subscription["userId"],
            subscription["deviceId"],
            task,
            comment
        ]),
    );
    let mut feedback = read(connection, &id, FEEDBACK)?.unwrap_or_else(|| {
        let mut value = delivery.clone();
        value["id"] = json!(id);
        value["userId"] = subscription["userId"].clone();
        value["deviceId"] = subscription["deviceId"].clone();
        value["status"] = json!("pending");
        value["subscriptions"] = json!([]);
        value["createdAt"] = json!(now());
        value
    });
    if feedback["status"] != "pending" {
        return Ok(());
    }
    let witness = json!({"id":subscription["id"],"activation":subscription["activation"],"reason":delivery["reason"]});
    if let Some(matches) = feedback["subscriptions"].as_array_mut() {
        if !matches.contains(&witness) {
            matches.push(witness);
        }
    }
    if delivery["priority"].as_i64().unwrap_or(0) > feedback["priority"].as_i64().unwrap_or(0) {
        feedback["priority"] = delivery["priority"].clone();
        feedback["reason"] = delivery["reason"].clone();
    }
    let next = delivery["notBefore"].as_i64().unwrap_or_default();
    let previous = feedback["notBefore"].as_i64().unwrap_or_default();
    feedback["notBefore"] = json!(next.min(previous));
    feedback["aggregate"] = json!(feedback["aggregate"] == true && delivery["aggregate"] == true);
    write(connection, FEEDBACK, &feedback)
}

impl LocalTaskStore {
    pub fn issue_comment_subscription_id(spec: &Value) -> String {
        record_id(
            SUBSCRIPTION,
            json!([
                spec["userId"],
                spec["deviceId"],
                spec["roleId"],
                spec["taskId"],
                spec["scope"],
                spec["source"]
            ]),
        )
    }

    /// Activating an existing consumer is idempotent. A new activation starts at
    /// a fresh source boundary rather than replaying comments from an old grant.
    pub fn register_issue_comment_subscription(
        &self,
        spec: &Value,
    ) -> Result<Value, TaskRuntimeError> {
        let id = Self::issue_comment_subscription_id(spec);
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut record = spec.clone();
        if spec["scope"] != "explicit" {
            record["configurationActivation"] = spec["activation"].clone();
        }
        if let Some(previous) = read(&tx, &id, SUBSCRIPTION)? {
            let same_configuration = previous
                .get("configurationActivation")
                .unwrap_or(&previous["activation"])
                == &spec["activation"];
            if previous["status"] == "active" && (spec["scope"] == "explicit" || same_configuration)
            {
                return Ok(previous);
            }
            if spec["scope"] != "explicit" && same_configuration {
                // Discovery observed a loss and restoration of access under the
                // same role configuration. Old grants must not resume intake.
                record["activation"] = passive_reactivation(spec, &previous);
                record["cursor"] = Value::Null;
            }
        }
        record["id"] = json!(id);
        record["status"] = json!("active");
        record["createdAt"] = json!(now());
        if let Some(fields) = record.as_object_mut() {
            fields.remove("reopenedAt");
        }
        write(&tx, SUBSCRIPTION, &record)?;
        tx.commit()?;
        Ok(record)
    }

    pub fn active_issue_comment_subscriptions(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        list(
            &*self.connection()?,
            SUBSCRIPTION,
            user,
            device,
            Some("active"),
        )
    }

    pub fn issue_comment_subscriptions(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        list(&*self.connection()?, SUBSCRIPTION, user, device, None)
    }

    pub fn issue_comment_subscription(&self, id: &str) -> Result<Option<Value>, TaskRuntimeError> {
        read(&*self.connection()?, id, SUBSCRIPTION)
    }

    /// Deleted conversations retain a bounded window of unread feedback for an
    /// explicit recovery action. Archived conversations remain restorable.
    pub fn observe_deleted_issue_follow(
        &self,
        spec: &Value,
        now_ms: i64,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        const RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
        let id = spec["id"]
            .as_str()
            .ok_or_else(|| invalid("Missing follow identity"))?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(mut record) = read(&tx, id, SUBSCRIPTION)?.filter(|record| {
            record["status"] == "active"
                && record["scope"] == "explicit"
                && record["activation"] == spec["activation"]
        }) else {
            return Ok(None);
        };
        let existing = record["orphanedAt"].as_i64();
        let orphaned = existing.unwrap_or(now_ms);
        if existing.is_some() && now_ms.saturating_sub(orphaned) < RETENTION_MS {
            return Ok(Some(record));
        }
        record["orphanedAt"] = json!(orphaned);
        if now_ms.saturating_sub(orphaned) >= RETENTION_MS {
            record["status"] = json!("expired");
        }
        write(&tx, SUBSCRIPTION, &record)?;
        tx.commit()?;
        Ok((record["status"] == "active").then_some(record))
    }

    pub fn settle_issue_comment_subscription(
        &self,
        spec: &Value,
        status: &str,
    ) -> Result<bool, TaskRuntimeError> {
        self.settle_issue_comment_subscription_at(spec, status, &Value::Null)
    }

    pub fn settle_terminal_issue_comment_subscription(
        &self,
        spec: &Value,
        terminal_at: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        self.settle_issue_comment_subscription_at(spec, "terminal", terminal_at)
    }

    fn settle_issue_comment_subscription_at(
        &self,
        spec: &Value,
        status: &str,
        terminal_at: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        let id = spec["id"]
            .as_str()
            .ok_or_else(|| invalid("Missing subscription identity"))?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(mut record) = read(&tx, id, SUBSCRIPTION)? else {
            return Ok(false);
        };
        if record["userId"] != spec["userId"]
            || record["deviceId"] != spec["deviceId"]
            || record["activation"] != spec["activation"]
            || record["createdAt"] != spec["createdAt"]
            || record["status"] != "active"
        {
            return Ok(false);
        }
        record["status"] = json!(status);
        if status == "revoked" {
            record["revokedAt"] = json!(now());
        }
        if status == "terminal" {
            // A delayed feed response can arrive after the next reopen.
            // Only the source's confirmed transition establishes this boundary.
            record["terminalAt"] = terminal_at.clone();
        }
        write(&tx, SUBSCRIPTION, &record)?;
        tx.commit()?;
        Ok(true)
    }

    pub fn note_issue_comment_source_error(
        &self,
        spec: &Value,
        code: &str,
    ) -> Result<(), TaskRuntimeError> {
        let Some(id) = spec["id"].as_str() else {
            return Ok(());
        };
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(mut record) = read(&tx, id, SUBSCRIPTION)?.filter(|record| {
            record["status"] == "active"
                && record["activation"] == spec["activation"]
                && record["cursor"] == spec["cursor"]
                && record["errorCode"] != code
        }) {
            record["errorCode"] = json!(code);
            write(&tx, SUBSCRIPTION, &record)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Store deliveries and advance the consumer's cursor in the same transaction.
    /// Independent source cursors may overlap; delivery is keyed by logical task
    /// and immutable comment ID across all of them.
    pub fn commit_issue_comment_page(
        &self,
        spec: &Value,
        cursor: i64,
        deliveries: &[Value],
        retention_gap: Option<&Value>,
    ) -> Result<bool, TaskRuntimeError> {
        let id = spec["id"]
            .as_str()
            .ok_or_else(|| invalid("Missing subscription identity"))?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(mut current) = read(&tx, id, SUBSCRIPTION)? else {
            return Ok(false);
        };
        if current["status"] != "active"
            || current["activation"] != spec["activation"]
            || current["cursor"] != spec["cursor"]
            || cursor < current["cursor"].as_i64().unwrap_or(0)
        {
            return Ok(false);
        }
        // Keep the gap visible after catching up. A later successful page
        // cannot recover expired events. Persist it with the comment cursor.
        let new_gap = retention_gap.filter(|gap| {
            gap["throughCursor"].as_i64().is_some_and(|through| {
                through
                    > current["retentionGap"]["throughCursor"]
                        .as_i64()
                        .unwrap_or(0)
            })
        });
        if current["cursor"].as_i64() == Some(cursor)
            && deliveries.is_empty()
            && current["errorCode"].is_null()
            && new_gap.is_none()
        {
            return Ok(true);
        }
        for delivery in deliveries {
            enqueue_feedback(&tx, &current, delivery)?;
        }
        current["cursor"] = json!(cursor);
        if let Some(gap) = new_gap {
            current["retentionGap"] = gap.clone();
        }
        if let Some(fields) = current.as_object_mut() {
            fields.remove("errorCode");
        }
        write(&tx, SUBSCRIPTION, &current)?;
        tx.commit()?;
        Ok(true)
    }

    /// An exact already-authorized notification may reach intake before the
    /// shared feed. Persist the same delivery without moving its feed cursor.
    pub fn queue_issue_feedback(
        &self,
        spec: &Value,
        delivery: &Value,
    ) -> Result<bool, TaskRuntimeError> {
        let id = spec["id"]
            .as_str()
            .ok_or_else(|| invalid("Missing subscription identity"))?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(current) = read(&tx, id, SUBSCRIPTION)?.filter(|record| {
            record["status"] == "active" && record["activation"] == spec["activation"]
        }) else {
            return Ok(false);
        };
        if current["queuedReceipt"] == true {
            return Ok(false);
        }
        enqueue_feedback(&tx, &current, delivery)?;
        if current["managed"] == true && delivery["reason"] == "agent_result" {
            let mut saved = current;
            saved["queuedReceipt"] = json!(true);
            write(&tx, SUBSCRIPTION, &saved)?;
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn pending_issue_feedback(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        list(
            &*self.connection()?,
            FEEDBACK,
            user,
            device,
            Some("pending"),
        )
    }

    pub fn issue_feedback(&self, id: &str) -> Result<Option<Value>, TaskRuntimeError> {
        read(&*self.connection()?, id, FEEDBACK)
    }

    /// Freeze the message membership before submitting its durable Runtime command.
    pub fn claim_issue_feedback_batch(
        &self,
        records: &[Value],
        canonical: bool,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let Some(first) = records.first() else {
            return Ok(None);
        };
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut members = Vec::new();
        let id = format!("{BATCH}:{}", Uuid::new_v4());
        for record in records {
            let Some(mut current) = read(&tx, record["id"].as_str().unwrap_or_default(), FEEDBACK)?
                .filter(|current| {
                    current["status"] == "pending"
                        && current["batchId"].is_null()
                        && current["aggregate"] == true
                        && current["priority"]
                            .as_i64()
                            .is_some_and(|priority| priority <= 2)
                        && ["userId", "deviceId", "roleId", "taskId"]
                            .iter()
                            .all(|key| current[*key] == first[*key])
                        && ["projectStore", "projectId", "issueId"]
                            .iter()
                            .all(|key| current["event"][*key] == first["event"][*key])
                })
            else {
                return Ok(None);
            };
            current["batchId"] = json!(id);
            members.push(current["id"].clone());
            write(&tx, FEEDBACK, &current)?;
        }
        let batch = json!({"id":id,"userId":first["userId"],"deviceId":first["deviceId"],
            "roleId":first["roleId"],"taskId":first["taskId"],"status":"pending",
            "source":{"kind":"issue","id":first["event"]["issueId"],"store":first["event"]["projectStore"],"projectId":first["event"]["projectId"]},
            "canonical":canonical,"members":members});
        write(&tx, BATCH, &batch)?;
        tx.commit()?;
        Ok(Some(batch))
    }

    pub fn pending_issue_feedback_batches(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        list(&*self.connection()?, BATCH, user, device, Some("pending"))
    }

    pub fn issue_feedback_batch(&self, id: &str) -> Result<Option<Value>, TaskRuntimeError> {
        read(&*self.connection()?, id, BATCH)
    }

    /// Resolve a cloud reservation before the command is submitted, and never
    /// redirect a claimed command to a different conversation on recovery.
    pub fn bind_issue_feedback_batch_command(
        &self,
        id: &str,
        task: &str,
    ) -> Result<bool, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(mut batch) = read(&tx, id, BATCH)? else {
            return Ok(true); // Existing singleton feedback.
        };
        if batch["status"] != "pending" || batch["rejected"] == true {
            return Ok(false);
        }
        if !batch["commandTask"].is_null() {
            return Ok(batch["commandTask"] == task);
        }
        batch["commandTask"] = json!(task);
        write(&tx, BATCH, &batch)?;
        tx.commit()?;
        Ok(true)
    }

    pub fn issue_feedback_records(&self, id: &str) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        if let Some(batch) = read(&connection, id, BATCH)? {
            if batch["status"] != "pending" || batch["rejected"] == true {
                return Ok(Vec::new());
            }
            let mut records = Vec::new();
            for member in batch["members"].as_array().into_iter().flatten() {
                let Some(record) =
                    read(&connection, member.as_str().unwrap_or_default(), FEEDBACK)?
                        .filter(|record| record["batchId"] == id && record["status"] == "pending")
                else {
                    return Ok(Vec::new());
                };
                records.push(record);
            }
            return Ok(records);
        }
        Ok(read(&connection, id, FEEDBACK)?.into_iter().collect())
    }

    /// Only the pre-native admission gate can authorize rebuilding a rejected
    /// manifest. A missing or ambiguous Runtime receipt never implies rejection.
    pub fn reject_issue_feedback_batch(&self, id: &str) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(mut batch) = read(&tx, id, BATCH)?.filter(|batch| batch["status"] == "pending")
        {
            batch["rejected"] = json!(true);
            write(&tx, BATCH, &batch)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn finish_issue_feedback_batch(
        &self,
        id: &str,
        status: &str,
        unavailable: &[String],
    ) -> Result<(), TaskRuntimeError> {
        if !matches!(
            status,
            "released" | "delivered" | "failed" | "cancelled" | "abandoned"
        ) {
            return Err(invalid("Invalid Issue feedback batch settlement"));
        }
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(mut batch) = read(&tx, id, BATCH)?.filter(|batch| batch["status"] == "pending")
        {
            // Admission can record a rejection while the scheduler reads the
            // command receipt. Resolve that race against the persisted batch.
            let status = if matches!(status, "failed" | "cancelled") && batch["rejected"] == true {
                "released"
            } else {
                status
            };
            for member in batch["members"].as_array().into_iter().flatten() {
                let member = member.as_str().unwrap_or_default();
                if let Some(mut record) = read(&tx, member, FEEDBACK)?
                    .filter(|record| record["batchId"] == id && record["status"] == "pending")
                {
                    record.as_object_mut().unwrap().remove("batchId");
                    if status != "released" {
                        settle_feedback_record(&mut record, status);
                    } else if unavailable.iter().any(|id| id == member) {
                        settle_feedback_record(&mut record, "unavailable");
                    }
                    write(&tx, FEEDBACK, &record)?;
                }
            }
            batch["status"] = json!(status);
            batch["settledAt"] = json!(now());
            write(&tx, BATCH, &batch)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Move a deleted conversation's explicit continuation to an owner-selected
    /// conversation, keeping its unread feedback and source checkpoint.
    pub fn rebind_issue_comment_subscription(
        &self,
        spec: &Value,
        task: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let old_id = spec["id"]
            .as_str()
            .ok_or_else(|| invalid("Missing follow"))?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut old = read(&tx, old_id, SUBSCRIPTION)?
            .filter(|old| {
                old["activation"] == spec["activation"]
                    && old["userId"] == spec["userId"]
                    && old["deviceId"] == spec["deviceId"]
                    && old["scope"] == "explicit"
                    && old["status"] == "active"
            })
            .ok_or_else(|| invalid("The follow changed or ended"))?;
        let user = old["userId"]
            .as_i64()
            .ok_or_else(|| invalid("Missing follow owner"))?;
        let device = old["deviceId"]
            .as_str()
            .ok_or_else(|| invalid("Missing follow device"))?;
        let mut matching_feedback = Vec::new();
        for feedback in list(&tx, FEEDBACK, user, device, Some("pending"))? {
            if !feedback["subscriptions"]
                .as_array()
                .is_some_and(|witnesses| {
                    witnesses.iter().any(|witness| {
                        witness["id"] == old_id && witness["activation"] == old["activation"]
                    })
                })
            {
                continue;
            }
            if let Some(batch_id) = feedback["batchId"].as_str() {
                if read(&tx, batch_id, BATCH)?.is_some_and(|batch| batch["status"] == "pending") {
                    return Err(invalid(
                        "Pending feedback delivery is still in progress; retry after it settles",
                    ));
                }
            }
            matching_feedback.push(feedback);
        }
        let mut next = old.clone();
        next["taskId"] = json!(task);
        if let Some(fields) = next.as_object_mut() {
            fields.remove("orphanedAt");
        }
        let next_id = Self::issue_comment_subscription_id(&next);
        next["id"] = json!(next_id);
        if let Some(active) =
            read(&tx, &next_id, SUBSCRIPTION)?.filter(|record| record["status"] == "active")
        {
            let cursor = match (active["cursor"].as_i64(), next["cursor"].as_i64()) {
                (Some(a), Some(b)) => json!(a.min(b)),
                (Some(a), None) => json!(a),
                (None, _) => Value::Null,
            };
            next = active;
            next["cursor"] = cursor;
        }
        write(&tx, SUBSCRIPTION, &next)?;
        for mut feedback in matching_feedback {
            let id = record_id(
                FEEDBACK,
                json!([user, device, task, feedback["event"]["commentId"]]),
            );
            let mut moved = read(&tx, &id, FEEDBACK)?.unwrap_or_else(|| {
                let mut moved = feedback.clone();
                moved["id"] = json!(id);
                moved["taskId"] = json!(task);
                moved["subscriptions"] = json!([]);
                moved.as_object_mut().unwrap().remove("batchId");
                moved
            });
            if moved["status"] == "pending" {
                let witness =
                    json!({"id":next_id,"activation":next["activation"],"reason":"following"});
                if let Some(witnesses) = moved["subscriptions"].as_array_mut() {
                    if !witnesses.contains(&witness) {
                        witnesses.push(witness);
                    }
                }
                write(&tx, FEEDBACK, &moved)?;
            }
            feedback["status"] = json!("transferred");
            if let Some(event) = feedback["event"].as_object_mut() {
                event.remove("body");
            }
            write(&tx, FEEDBACK, &feedback)?;
        }
        old["status"] = json!("transferred");
        write(&tx, SUBSCRIPTION, &old)?;
        tx.commit()?;
        Ok(next)
    }

    pub fn settle_issue_feedback(&self, id: &str, status: &str) -> Result<(), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(mut record) = read(&tx, id, FEEDBACK)? {
            if record["status"] == "pending" {
                if record["reason"] == "agent_result"
                    || (status == "delivered" && record["reason"] == "outcome")
                {
                    for witness in record["subscriptions"].as_array().into_iter().flatten() {
                        let Some(id) = witness["id"].as_str() else {
                            continue;
                        };
                        if let Some(mut subscription) = read(&tx, id, SUBSCRIPTION)?.filter(|s| {
                            s["managed"] == true
                                && s["status"] == "active"
                                && s["activation"] == witness["activation"]
                                && s["taskId"] == record["taskId"]
                        }) {
                            subscription["status"] = json!("closed");
                            write(&tx, SUBSCRIPTION, &subscription)?;
                        }
                    }
                }
                settle_feedback_record(&mut record, status);
                write(&tx, FEEDBACK, &record)?;
            }
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claimed_batch_retains_its_manifest_across_restart_and_releases_only_unread_members() {
        let root = tempfile::tempdir().unwrap();
        let database = root.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&database).unwrap();
        let follow = store
            .register_issue_comment_subscription(
                &json!({"userId":7,"deviceId":"mac","roleId":"role","taskId":"origin",
            "scope":"explicit","source":{"kind":"issue","id":"b","store":"cloud","projectId":"p"},
            "activation":"now","cursor":1}),
            )
            .unwrap();
        let delivery = |comment: &str| {
            json!({"taskId":"origin","roleId":"role",
            "event":{"commentId":comment,"body":comment,"issueId":"b","projectStore":"cloud","projectId":"p"},
            "reason":"following","priority":2,"aggregate":true,"notBefore":100})
        };
        for comment in ["first", "second"] {
            assert!(store
                .queue_issue_feedback(&follow, &delivery(comment))
                .unwrap());
        }
        let pending = store.pending_issue_feedback(7, "mac").unwrap();
        let batch = store
            .claim_issue_feedback_batch(&pending, true)
            .unwrap()
            .unwrap();
        let id = batch["id"].as_str().unwrap();
        assert!(store
            .bind_issue_feedback_batch_command(id, "native")
            .unwrap());
        assert!(!store
            .bind_issue_feedback_batch_command(id, "different")
            .unwrap());
        assert!(store
            .claim_issue_feedback_batch(&pending, true)
            .unwrap()
            .is_none());
        drop(store);

        let store = LocalTaskStore::open(&database).unwrap();
        let batches = store.pending_issue_feedback_batches(7, "mac").unwrap();
        assert_eq!(batches[0]["members"], batch["members"]);
        assert_eq!(batches[0]["commandTask"], "native");
        assert_eq!(store.issue_feedback_records(id).unwrap().len(), 2);
        assert!(store
            .queue_issue_feedback(&follow, &delivery("third"))
            .unwrap());
        assert_eq!(store.issue_feedback_records(id).unwrap().len(), 2);
        store.reject_issue_feedback_batch(id).unwrap();
        assert!(store.issue_feedback_records(id).unwrap().is_empty());
        let unavailable = pending[0]["id"].as_str().unwrap().to_owned();
        store
            .finish_issue_feedback_batch(id, "failed", std::slice::from_ref(&unavailable))
            .unwrap();
        let remaining = store.pending_issue_feedback(7, "mac").unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining
            .iter()
            .all(|record| record["batchId"].is_null() && record["event"]["body"].is_string()));
        assert!(store.issue_feedback(&unavailable).unwrap().unwrap()["event"]["body"].is_null());
        let next = store
            .claim_issue_feedback_batch(&remaining, true)
            .unwrap()
            .unwrap();
        assert_ne!(next["id"], batch["id"]);
        store
            .finish_issue_feedback_batch(next["id"].as_str().unwrap(), "delivered", &[])
            .unwrap();
        assert!(store.pending_issue_feedback(7, "mac").unwrap().is_empty());
    }

    #[test]
    fn commits_only_current_subscription_pages_and_deduplicates_overlapping_sources() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let spec = json!({"userId":7,"deviceId":"mac","roleId":"role","taskId":"origin",
            "scope":"explicit","source":{"kind":"issue","id":"b","store":"cloud"},
            "activation":"now","cursor":1});
        let first = store.register_issue_comment_subscription(&spec).unwrap();
        let mut other = spec.clone();
        other["scope"] = json!("project");
        let second = store.register_issue_comment_subscription(&other).unwrap();
        let delivery = json!({"taskId":"origin","event":{"commentId":"c"},"reason":"following","priority":2,"notBefore":0});
        let gap = json!({"throughCursor":2,"throughCreatedAt":"2026-01-01T00:00:00Z"});
        assert!(store
            .commit_issue_comment_page(&first, 2, std::slice::from_ref(&delivery), Some(&gap))
            .unwrap());
        assert!(store
            .commit_issue_comment_page(&second, 2, std::slice::from_ref(&delivery), None)
            .unwrap());
        let pending = store.pending_issue_feedback(7, "mac").unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0]["subscriptions"].as_array().unwrap().len(), 2);
        assert!(!store
            .commit_issue_comment_page(&first, 3, std::slice::from_ref(&delivery), None)
            .unwrap());
        store
            .settle_issue_feedback(pending[0]["id"].as_str().unwrap(), "delivered")
            .unwrap();
        let active = store
            .issue_comment_subscription(first["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(active["retentionGap"], gap);
        assert!(store
            .commit_issue_comment_page(&active, 3, &[delivery], None)
            .unwrap());
        assert_eq!(
            store
                .issue_comment_subscription(first["id"].as_str().unwrap())
                .unwrap()
                .unwrap()["retentionGap"],
            gap
        );
        assert!(store
            .issue_comment_subscription(second["id"].as_str().unwrap())
            .unwrap()
            .unwrap()["retentionGap"]
            .is_null());
        assert!(store.pending_issue_feedback(7, "mac").unwrap().is_empty());
    }

    #[test]
    fn rediscovered_scope_rejects_pages_from_revoked_grant() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let spec = json!({"userId":7,"deviceId":"mac","roleId":"role","scope":"project_all",
            "source":{"kind":"project","id":"project","store":"cloud"},
            "activation":"2026-01-01T00:00:00Z","cursor":null});
        let first = store.register_issue_comment_subscription(&spec).unwrap();
        assert!(store
            .settle_issue_comment_subscription(&first, "revoked")
            .unwrap());
        let restored = store.register_issue_comment_subscription(&spec).unwrap();
        assert_ne!(restored["activation"], first["activation"]);
        assert!(restored["cursor"].is_null());
        assert_eq!(
            store.register_issue_comment_subscription(&spec).unwrap(),
            restored
        );
        assert!(!store
            .commit_issue_comment_page(&first, 5, &[], None)
            .unwrap());
        assert!(store
            .commit_issue_comment_page(&restored, 5, &[], None)
            .unwrap());
    }

    #[test]
    fn retains_deleted_follow_pending_feedback_for_explicit_recovery() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let follow = store.register_issue_comment_subscription(&json!({"userId":7,"deviceId":"mac","roleId":"role","taskId":"old",
            "scope":"explicit","source":{"kind":"issue","id":"issue","store":"cloud"},"activation":"now","cursor":3})).unwrap();
        let delivery = json!({"taskId":"old","roleId":"role","event":{"commentId":"c","body":"feedback"},"reason":"following","priority":2,"notBefore":0});
        assert!(store.queue_issue_feedback(&follow, &delivery).unwrap());
        let original = store
            .observe_deleted_issue_follow(&follow, 1000)
            .unwrap()
            .unwrap();
        assert_eq!(
            original["cursor"], 3,
            "Exact notifications must not consume the shared feed cursor"
        );
        let moved = store
            .rebind_issue_comment_subscription(&original, "new")
            .unwrap();
        assert_eq!(moved["cursor"], 3);
        let pending = store.pending_issue_feedback(7, "mac").unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0]["taskId"], "new");
        assert_eq!(pending[0]["event"]["body"], "feedback");
        assert!(!store.queue_issue_feedback(&original, &delivery).unwrap());
        let deleted = store
            .observe_deleted_issue_follow(&moved, 2000)
            .unwrap()
            .unwrap();
        assert!(store
            .observe_deleted_issue_follow(&deleted, 2000 + 30 * 24 * 60 * 60 * 1000)
            .unwrap()
            .is_none());
        assert!(!store.queue_issue_feedback(&moved, &delivery).unwrap());
    }
}
