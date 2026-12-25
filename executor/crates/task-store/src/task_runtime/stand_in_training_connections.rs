//! Resolve previously observed concrete subscriptions and successful attributed replies.
use super::stand_in_inbox::stand_in_record_key;
use super::*;

pub struct DeliveryRole<'a> {
    pub user: i64,
    pub device: &'a str,
    pub role_device: &'a str,
    pub role: &'a str,
}

pub struct AcceptedReply<'a> {
    pub request: &'a str,
    pub text: &'a str,
    pub native_id: Option<&'a str>,
    pub provider_task_id: Option<&'a str>,
    pub versions: Option<(&'a str, &'a str)>,
}

pub struct ObservedReply<'a> {
    pub native_id: &'a str,
    pub at: i64,
    pub quoted: &'a str,
    pub text: &'a str,
    pub thread: Option<&'a str>,
}

pub struct IdentityReplyItem<'a> {
    pub task: &'a str,
    pub turn: &'a str,
    pub item: &'a str,
}

impl LocalTaskStore {
    /// Project only role/resource metadata; undispatched events and manually handled messages count alike.
    pub fn observed_training_resources(&self, user: i64) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut query = connection.prepare_cached(
            "WITH observations(role,source,at,epoch) AS (
               SELECT value,json_extract(metadata,'$.source'),json_extract(metadata,'$.message.at'),
                      coalesce(json_extract(metadata,'$.roleEnabledAfter'),json_extract(metadata,'$.source.enabledAfter'))
               FROM loop_items,json_each(metadata,'$.roleIds') WHERE resource_type='stand_in_event'
               AND json_extract(metadata,'$.kind')='connection' AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.roleScoped')=1 AND json_array_length(metadata,'$.roleIds')=1
               UNION ALL
               SELECT json_extract(metadata,'$.roleId'),json_extract(metadata,'$.source'),json_extract(metadata,'$.at'),
                      json_extract(metadata,'$.source.enabledAfter')
               FROM loop_items WHERE resource_type='stand_in_message' AND json_extract(metadata,'$.userId')=?1)
             SELECT role,COALESCE(json_extract(source,'$.providerId'),?2),json_extract(source,'$.profile'),
                    json_extract(source,'$.kind'),json_extract(source,'$.id'),json_extract(source,'$.collectionKey'),
                    json_extract(source,'$.transport'),epoch,MAX(at)
             FROM observations WHERE at IS NOT NULL AND json_type(source,'$.id')='text'
               AND json_type(source,'$.profile')='text' AND json_type(source,'$.kind')='text'
             GROUP BY 1,2,3,4,5,6,7,8",
        )?;
        let rows = query.query_map(
            params![user, super::personal_stand_in::DINGTALK_PROVIDER],
            |row| {
                Ok(
                    json!({"roleId":row.get::<_,String>(0)?, "providerId":row.get::<_,String>(1)?,
                "profile":row.get::<_,String>(2)?, "kind":row.get::<_,String>(3)?, "id":row.get::<_,String>(4)?,
                "collectionKey":row.get::<_,Option<String>>(5)?, "transport":row.get::<_,Option<String>>(6)?,
                "enabledAfter":row.get::<_,Option<String>>(7)?, "at":row.get::<_,String>(8)?}),
                )
            },
        )?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Source grants and role ownership are checked in the same transaction as the accepted receipt.
    pub fn record_training_reply(
        &self,
        actor: DeliveryRole<'_>,
        source: &Value,
        reply: AcceptedReply<'_>,
    ) -> Result<(), TaskRuntimeError> {
        if identity_task(source).is_some() || !source["enabledAfter"].is_string() {
            return Ok(());
        }
        let is_email = super::personal_stand_in::is_email_source(source);
        self.record_delivery(
            actor,
            &delivery_source(source),
            is_email,
            reply,
            chrono::Utc::now().timestamp_millis(),
        )
    }

    /// Called by the owner- and identity-bound transcript handler after actual assistant output.
    pub fn record_identity_training_reply(
        &self,
        actor: DeliveryRole<'_>,
        IdentityReplyItem { task, turn, item }: IdentityReplyItem<'_>,
        at: i64,
        versions: Option<(&str, &str)>,
    ) -> Result<(), TaskRuntimeError> {
        if [task, turn, item].contains(&"") || at <= 0 {
            return Ok(());
        }
        self.record_delivery(
            actor,
            &identity_source(task),
            false,
            AcceptedReply {
                request: turn,
                text: "",
                native_id: Some(item),
                provider_task_id: None,
                versions,
            },
            at,
        )
    }

    fn record_delivery(
        &self,
        DeliveryRole {
            user,
            device,
            role_device,
            role,
        }: DeliveryRole<'_>,
        source: &Value,
        is_email: bool,
        AcceptedReply {
            request,
            text,
            native_id,
            provider_task_id,
            versions,
        }: AcceptedReply<'_>,
        at: i64,
    ) -> Result<(), TaskRuntimeError> {
        use super::personal_stand_in::{
            read_personal, stand_in_identities, training_source_granted,
        };
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let settings = read_personal(&tx, user, device)?;
        let roles = stand_in_identities(&settings);
        let Some(active) = roles.iter().find(|id| {
            id["id"] == role
                && id["executionDeviceId"] == role_device
                && id["enabled"] == true
                && id["selfLearningEnabled"] == true
        }) else {
            return Ok(());
        };
        if !settings["lifecycle"]["status"].is_null()
            || (identity_task(source).is_none() && !training_source_granted(active, source))
        {
            return Ok(());
        }
        if source["providerId"] == super::personal_stand_in::ISSUE_COMMENTS_PROVIDER
            && source["profile"] == "local"
            && !super::stand_in_memories::local_issue_visible(&tx, active, source)?
        {
            return Ok(());
        }
        let native_id = native_id.filter(|id| !id.trim().is_empty());
        let provider_task_id = provider_task_id.filter(|id| !id.trim().is_empty());
        let key = match (identity_task(source), native_id, provider_task_id) {
            (Some(task), Some(item), _) => identity_item_key(user, task, request, item),
            (_, Some(item), _) => delivery_key(user, source, item),
            (_, None, Some(task)) => {
                stand_in_record_key("stand-in-dingtalk-send-task", &json!([user, source, task]))
            }
            (_, None, None) => unidentified_delivery_key(user, source, request, text),
        };
        let (ghost, memory) = versions.unzip();
        let mut metadata = json!({"userId":user,"deviceId":device,"roleId":role,"source":source,"requestId":request,
            "nativeMessageId":native_id,"sentAt":at,"ghostVersion":ghost,"memoryVersion":memory});
        if let Some(task) = provider_task_id {
            metadata["providerTaskId"] = json!(task);
        }
        if is_email || super::personal_stand_in::is_email_source(source) {
            metadata["bodyDigest"] = json!(email_body_digest(text));
        }
        // An idempotent retry preserves the first receipt's versions, timestamp and evidence.
        tx.execute("INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?4)
             ON CONFLICT(id) DO UPDATE SET metadata=json_set(metadata,'$.ambiguous',json('true')),updated_at=excluded.updated_at
             WHERE json_extract(metadata,'$.roleId') IS NOT json_extract(excluded.metadata,'$.roleId')
                OR json_extract(metadata,'$.deviceId') IS NOT json_extract(excluded.metadata,'$.deviceId')
                OR json_extract(metadata,'$.source') IS NOT json_extract(excluded.metadata,'$.source')
                OR json_extract(metadata,'$.requestId') IS NOT json_extract(excluded.metadata,'$.requestId')
                OR json_extract(metadata,'$.bodyDigest') IS NOT json_extract(excluded.metadata,'$.bodyDigest')
                OR json_extract(metadata,'$.providerTaskId') IS NOT json_extract(excluded.metadata,'$.providerTaskId')",
            params![key,DELIVERY,metadata.to_string(),now()])?;
        tx.commit()?;
        Ok(())
    }

    pub fn training_reply_request_id(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        native_id: &str,
    ) -> Result<Option<String>, TaskRuntimeError> {
        let source = delivery_source(source);
        Ok(
            native_receipt(&*self.connection()?, user, &source, native_id)?
                .map(|(_, row)| row)
                .filter(|row| {
                    row["userId"] == user
                        && row["roleId"] == role
                        && row["source"] == source
                        && row["ambiguous"] != true
                        && row["nativeMessageId"] == native_id
                })
                .and_then(|row| {
                    row["requestId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .map(str::to_owned)
                }),
        )
    }

    pub fn training_reply_matches(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        ObservedReply {
            native_id,
            at,
            quoted,
            text,
            thread,
        }: ObservedReply<'_>,
    ) -> Result<bool, TaskRuntimeError> {
        let is_email = super::personal_stand_in::is_email_source(source);
        let source = delivery_source(source);
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some((key, row)) = native_receipt(&tx, user, &source, native_id)? {
            let valid_content = !(is_email || row["bodyDigest"].is_string())
                || (!quoted.is_empty() && row["bodyDigest"] == email_body_digest(text));
            let matches = row["roleId"] == role
                && row["userId"] == user
                && row["ambiguous"] != true
                && (quoted.is_empty() || row["requestId"] == quoted)
                && row["source"] == source
                && valid_content;
            let thread = thread.filter(|id| !id.is_empty());
            if matches
                && row["threadId"]
                    .as_str()
                    .zip(thread)
                    .is_some_and(|(old, new)| old != new)
            {
                tx.execute("UPDATE loop_items SET metadata=json_set(metadata,'$.ambiguous',json('true')) WHERE id=?1",[key])?;
                tx.commit()?;
                return Ok(false);
            }
            if matches
                && (row["historySeenAt"].is_null()
                    || (row["threadId"].is_null() && thread.is_some()))
            {
                tx.execute("UPDATE loop_items SET metadata=json_set(metadata,'$.historySeenAt',coalesce(json_extract(metadata,'$.historySeenAt'),?2),'$.threadId',coalesce(json_extract(metadata,'$.threadId'),?3)) WHERE id=?1",params![key,at,thread])?;
                tx.commit()?;
            }
            return Ok(matches);
        }
        // Historical DingTalk acceptances may have only a provider-specific request/body fingerprint.
        if source["providerId"] != super::personal_stand_in::DINGTALK_PROVIDER {
            return Ok(false);
        }
        if let Some(row) = receipt(&tx, &unidentified_delivery_key(user, &source, quoted, text))? {
            return Ok(row["roleId"] == role
                && row["ambiguous"] != true
                && row["nativeMessageId"].is_null());
        }
        Ok(get_item_from(
            &tx,
            &legacy_reply_key(user, &source, quoted, text),
            "stand_in_dingtalk_reply_receipt",
        )?
        .is_some_and(|record| {
            record.metadata["roleId"] == role
                && record.metadata["userId"] == user
                && source["enabledAfter"]
                    .as_str()
                    .and_then(|since| chrono::DateTime::parse_from_rfc3339(since).ok())
                    .zip(chrono::DateTime::parse_from_rfc3339(&record.created_at).ok())
                    .is_some_and(|(since, recorded)| recorded >= since)
        }))
    }

    pub fn pending_dingtalk_reply_tasks(
        &self,
        user: i64,
        role: &str,
        source: &Value,
        request: &str,
    ) -> Result<Vec<(String, String)>, TaskRuntimeError> {
        if request.is_empty() || source["providerId"] != super::personal_stand_in::DINGTALK_PROVIDER
        {
            return Ok(Vec::new());
        }
        let connection = self.connection()?;
        let mut query = connection.prepare_cached(
            "SELECT id,json_extract(metadata,'$.providerTaskId') FROM loop_items
             WHERE resource_type='stand_in_delivery' AND json_extract(metadata,'$.userId')=?1
               AND json_extract(metadata,'$.requestId')=?2 AND json_extract(metadata,'$.roleId')=?3
               AND json_extract(metadata,'$.source')=?4 AND json_extract(metadata,'$.ambiguous') IS NOT 1
               AND json_type(metadata,'$.providerTaskId')='text' AND json_extract(metadata,'$.nativeMessageId') IS NULL",
        )?;
        let rows = query.query_map(
            params![user, request, role, delivery_source(source).to_string()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn bind_dingtalk_training_reply(
        &self,
        key: &str,
        task_id: &str,
        native_id: &str,
    ) -> Result<(), TaskRuntimeError> {
        self.connection()?.execute(
            "UPDATE loop_items SET metadata=json_set(metadata,'$.nativeMessageId',?3)
             WHERE id=?1 AND resource_type='stand_in_delivery'
               AND json_extract(metadata,'$.providerTaskId')=?2
               AND json_extract(metadata,'$.nativeMessageId') IS NULL
               AND json_extract(metadata,'$.ambiguous') IS NOT 1",
            params![key, task_id, native_id],
        )?;
        Ok(())
    }

    pub fn identity_training_reply_seen(
        &self,
        user: i64,
        role: &str,
        IdentityReplyItem {
            task,
            turn: request,
            item,
        }: IdentityReplyItem<'_>,
        projected: &str,
    ) -> Result<bool, TaskRuntimeError> {
        Ok(receipt(
            &*self.connection()?,
            &identity_item_key(user, task, request, item),
        )?
        .is_some_and(|r| {
            r["roleId"] == role
                && r["ambiguous"] != true
                && r["evidenceMessageId"] == projected
                && r["historySeenAt"].as_i64().is_some_and(|at| at > 0)
        }))
    }

    pub fn observe_identity_training_reply(
        &self,
        user: i64,
        role: &str,
        IdentityReplyItem {
            task,
            turn: request,
            item,
        }: IdentityReplyItem<'_>,
        projected_id: &str,
        observed_at: i64,
    ) -> Result<(), TaskRuntimeError> {
        if [task, request, item, projected_id].contains(&"") || observed_at <= 0 {
            return Ok(());
        }
        let key = identity_item_key(user, task, request, item);
        self.connection()?.execute("UPDATE loop_items SET metadata=json_set(metadata,'$.historySeenAt',?2,'$.evidenceMessageId',?3)
            WHERE id=?1 AND resource_type=?4 AND json_extract(metadata,'$.roleId')=?5 AND json_extract(metadata,'$.requestId')=?6
            AND json_extract(metadata,'$.historySeenAt') IS NULL AND json_extract(metadata,'$.ambiguous') IS NOT 1",
            params![key,observed_at,projected_id,DELIVERY,role,request])?;
        Ok(())
    }
}

pub(super) const DELIVERY: &str = "stand_in_delivery";
pub(super) const LEGACY_DELIVERY: &str = "stand_in_dingtalk_delivery";

fn native_receipt(
    connection: &Connection,
    user: i64,
    source: &Value,
    native_id: &str,
) -> Result<Option<(String, Value)>, TaskRuntimeError> {
    let key = delivery_key(user, source, native_id);
    let direct = receipt(connection, &key)?.map(|row| (key, row));
    if source["providerId"] != super::personal_stand_in::DINGTALK_PROVIDER {
        return Ok(direct);
    }
    let mut query = connection.prepare_cached(
        "SELECT id,metadata FROM loop_items WHERE resource_type='stand_in_delivery'
         AND json_extract(metadata,'$.userId')=?1 AND json_extract(metadata,'$.nativeMessageId')=?2
         AND json_extract(metadata,'$.source')=?3 LIMIT 2",
    )?;
    let mut rows = query.query(params![user, native_id, source.to_string()])?;
    let Some(first) = rows.next()? else {
        return Ok(direct);
    };
    let key: String = first.get(0)?;
    let raw: String = first.get(1)?;
    if rows.next()?.is_some() || direct.as_ref().is_some_and(|(id, _)| *id != key) {
        return Ok(None);
    }
    let row = serde_json::from_str(&raw).map_err(|e| TaskRuntimeError::Invalid(e.to_string()))?;
    Ok(Some((key, row)))
}

fn receipt(tx: &Connection, key: &str) -> Result<Option<Value>, TaskRuntimeError> {
    let raw: Option<String> = tx
        .query_row(
            "SELECT metadata FROM loop_items WHERE id=?1 AND resource_type IN (?2,?3)",
            params![key, DELIVERY, LEGACY_DELIVERY],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|v| serde_json::from_str(&v).map_err(|e| TaskRuntimeError::Invalid(e.to_string())))
        .transpose()
}

fn identity_item_key(user: i64, task: &str, request: &str, item: &str) -> String {
    stand_in_record_key(
        "stand-in-identity-delivery",
        &json!([user, task, request, item]),
    )
}

pub(super) fn identity_source(task: &str) -> Value {
    json!({"providerId":"wework.identity","kind":"identity","id":task})
}

pub(super) fn identity_task(source: &Value) -> Option<&str> {
    (source["providerId"] == "wework.identity" && source["kind"] == "identity")
        .then(|| source["id"].as_str())
        .flatten()
}

fn email_body_digest(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n");
    stand_in_record_key(
        "email-body",
        &json!(normalized.strip_suffix('\n').unwrap_or(&normalized)),
    )
}

/// Persist the source identity and subscription epoch, not display data or credentials.
fn delivery_source(source: &Value) -> Value {
    let mut projected = json!({"providerId":super::personal_stand_in::source_provider(source)});
    for field in [
        "profile",
        "kind",
        "id",
        "projectId",
        "transport",
        "enabledAfter",
        "collectionKey",
    ] {
        if let Some(value) = source.get(field) {
            projected[field] = value.clone();
        }
    }
    projected
}

fn delivery_key(user: i64, source: &Value, native_id: &str) -> String {
    if source["providerId"] == super::personal_stand_in::DINGTALK_PROVIDER {
        // Preserve stable keys for accepted messages from before provider-neutral receipts.
        return stand_in_record_key(
            "stand-in-dingtalk-delivery",
            &json!([
                user,
                source["profile"],
                source["kind"],
                source["id"],
                native_id
            ]),
        );
    }
    stand_in_record_key("stand-in-delivery", &json!([user, source, native_id]))
}

fn unidentified_delivery_key(user: i64, source: &Value, request: &str, text: &str) -> String {
    if source["providerId"] == super::personal_stand_in::DINGTALK_PROVIDER {
        return stand_in_record_key(
            "stand-in-unidentified-delivery",
            &json!([
                source["enabledAfter"],
                source["collectionKey"],
                legacy_reply_key(user, source, request, text)
            ]),
        );
    }
    stand_in_record_key(
        "stand-in-unidentified-delivery",
        &json!([user, source, request, text]),
    )
}

fn legacy_reply_key(user: i64, source: &Value, quoted: &str, text: &str) -> String {
    stand_in_record_key(
        "stand-in-dingtalk-reply",
        &json!([
            user,
            source["profile"],
            source["kind"],
            source["id"],
            quoted,
            text
        ]),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const PRIMARY: DeliveryRole<'static> = DeliveryRole {
        user: 7,
        device: "mac",
        role_device: "mac",
        role: "@primary",
    };

    #[test]
    fn disabled_learning_never_records_replies_and_enabled_receipts_bind_role_source_target_and_text(
    ) {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let source = json!({"providerId":super::super::personal_stand_in::DINGTALK_PROVIDER, "profile":"account",
            "kind":"direct","id":"peer","name":"Peer","policy":{"automatic":false,"askBeforeAct":true}});
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["primary"] =
            json!({"enabled":true,"prompt":"","preferences":"","connections":[source]});
        let mut saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
        let source = &saved["primary"]["connections"][0].clone();
        let record = |native_id, provider_task_id, versions| {
            store
                .record_training_reply(
                    PRIMARY,
                    source,
                    AcceptedReply {
                        request: "original",
                        text: "reply",
                        native_id,
                        provider_task_id,
                        versions,
                    },
                )
                .unwrap()
        };
        let match_native = |native_id, role, quoted, text| {
            store
                .training_reply_matches(
                    7,
                    role,
                    source,
                    ObservedReply {
                        native_id,
                        at: 1000,
                        quoted,
                        text,
                        thread: None,
                    },
                )
                .unwrap()
        };
        let matched = |role, quoted, text| match_native("opaque", role, quoted, text);
        record(None, None, None);
        assert!(!matched("@primary", "original", "reply"));
        saved["primary"]["selfLearningEnabled"] = json!(true);
        store.save_personal_stand_in(7, "mac", saved).unwrap();
        record(None, None, None);
        assert!(matched("@primary", "original", "reply"));
        assert!(!matched("other", "original", "reply"));
        assert!(!matched("@primary", "another", "reply"));
        assert!(!matched("@primary", "original", "rewritten"));
        record(None, Some("task"), None);
        let tasks = store
            .pending_dingtalk_reply_tasks(7, "@primary", source, "original")
            .unwrap();
        assert_eq!(tasks.len(), 1);
        let (key, task) = &tasks[0];
        assert_eq!(task, "task");
        store
            .bind_dingtalk_training_reply(key, "unrelated-task", "resolved")
            .unwrap();
        assert!(!match_native(
            "resolved",
            "@primary",
            "original",
            "rewritten"
        ));
        store
            .bind_dingtalk_training_reply(key, task, "resolved")
            .unwrap();
        assert!(match_native(
            "resolved",
            "@primary",
            "original",
            "rewritten"
        ));
        assert!(!match_native("resolved", "other", "original", "rewritten"));
        assert!(!match_native(
            "resolved",
            "@primary",
            "different-request",
            "rewritten"
        ));
        for versions in [
            ("ghost-before", "memory-before"),
            ("ghost-after", "memory-after"),
        ] {
            record(Some("sent-id"), None, Some(versions));
        }
        let read = || {
            receipt(
                &store.connection().unwrap(),
                &delivery_key(7, source, "sent-id"),
            )
            .unwrap()
            .unwrap()
        };
        assert_eq!(read()["ghostVersion"], "ghost-before");
        assert_eq!(read()["memoryVersion"], "memory-before");
        // A pre-upgrade delivery has the same key, retains its version, and remains attributable.
        store
            .connection()
            .unwrap()
            .execute(
                "UPDATE loop_items SET resource_type=?2 WHERE id=?1",
                params![delivery_key(7, source, "sent-id"), LEGACY_DELIVERY],
            )
            .unwrap();
        let observe = |role, at, quoted, text| {
            store
                .training_reply_matches(
                    7,
                    role,
                    source,
                    ObservedReply {
                        native_id: "sent-id",
                        at,
                        quoted,
                        text,
                        thread: None,
                    },
                )
                .unwrap()
        };
        assert!(read()["historySeenAt"].is_null());
        assert!(!observe("other", 999, "original", "reply"));
        assert!(read()["historySeenAt"].is_null());
        assert!(observe("@primary", 1000, "", "rendered mention text"));
        assert_eq!(read()["historySeenAt"], 1000);
        assert!(observe("@primary", 1001, "original", "reply"));
        assert_eq!(read()["historySeenAt"], 1000);
        let key = legacy_reply_key(7, source, "legacy-request", "legacy-reply");
        store.connection().unwrap().execute(
            "INSERT INTO loop_items(id,resource_type,metadata,created_at,updated_at) VALUES(?1,'stand_in_dingtalk_reply_receipt',?2,?3,?3)",
            params![key, json!({"userId":7,"roleId":"@primary"}).to_string(), now()]
        ).unwrap();
        assert!(matched("@primary", "legacy-request", "legacy-reply"));
        store
            .connection()
            .unwrap()
            .execute(
                "UPDATE loop_items SET created_at='1970-01-01T00:00:00Z' WHERE id=?1",
                [&key],
            )
            .unwrap();
        assert!(!matched("@primary", "legacy-request", "legacy-reply"));
    }
    #[test]
    fn provider_ids_epochs_and_verified_mail_headers_bound_each_accepted_reply() {
        use super::super::personal_stand_in::EMAIL_PROVIDER;
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("db")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        let source = json!({"providerId":EMAIL_PROVIDER,"profile":"account","kind":"inbox","id":"INBOX",
            "name":"Inbox","policy":{"automatic":false,"askBeforeAct":true}});
        let mut second = source.clone();
        second["providerId"] = json!("example/messages");
        settings["primary"] = json!({"enabled":true,"selfLearningEnabled":true,"prompt":"","preferences":"",
            "connections":[source,second]});
        let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
        let sources = saved["primary"]["connections"].as_array().unwrap();
        for (i, source) in sources.iter().enumerate() {
            store
                .record_training_reply(
                    PRIMARY,
                    source,
                    AcceptedReply {
                        request: "question",
                        text: "answer",
                        native_id: Some("same-id"),
                        provider_task_id: None,
                        versions: Some(("ghost", &i.to_string())),
                    },
                )
                .unwrap();
        }
        let email = sources
            .iter()
            .find(|s| s["providerId"] == EMAIL_PROVIDER)
            .unwrap();
        let other = sources
            .iter()
            .find(|s| s["providerId"] != EMAIL_PROVIDER)
            .unwrap();
        let seen = |source, quoted, text| {
            store
                .training_reply_matches(
                    7,
                    "@primary",
                    source,
                    ObservedReply {
                        native_id: "same-id",
                        at: 1000,
                        quoted,
                        text,
                        thread: Some("thread"),
                    },
                )
                .unwrap()
        };
        assert!(!seen(email, "question", "copied header only"));
        assert!(!seen(email, "", "answer"));
        assert!(seen(email, "question", "answer\r\n"));
        assert!(seen(other, "question", "provider rendering"));
        let read = |source: &Value| {
            receipt(
                &store.connection().unwrap(),
                &delivery_key(7, &delivery_source(source), "same-id"),
            )
            .unwrap()
            .unwrap()
        };
        assert_ne!(read(email)["memoryVersion"], read(other)["memoryVersion"]);
        assert_eq!(read(email)["threadId"], "thread");
        let mut rebound = email.clone();
        rebound["enabledAfter"] = json!("2099-01-01T00:00:00Z");
        assert!(!store
            .training_reply_matches(
                7,
                "@primary",
                &rebound,
                ObservedReply {
                    native_id: "same-id",
                    at: 1000,
                    quoted: "question",
                    text: "answer",
                    thread: None
                }
            )
            .unwrap());
    }
}
