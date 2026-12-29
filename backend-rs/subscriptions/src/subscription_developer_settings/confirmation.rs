// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use brz_mysql::{Json, MysqlError, MysqlTransaction};
use chrono::Utc;
use serde_json::{Map, Value, json};

use super::{
    ChannelBindingConfig, FIND_FOLLOW_QUERY, FollowConfig, KindRow, SubscriptionFollowRow,
    binding_revision, find_subscription_sql, iso_binding_time, parse_follow_config,
    python_json_dumps, subscription_binding_configs, updated_at_bind, updated_bindings,
};

pub struct BindingConfirmation<'a> {
    pub subscription_id: i64,
    pub user_id: i64,
    pub channel_id: i64,
    pub session_id: &'a str,
    pub group: Option<(&'a str, &'a str)>,
    pub completed: bool,
}

pub struct ConfirmedBinding {
    pub snapshot: BindingSettingsSnapshot,
    pub cache_identity: Option<(String, String)>,
    pub group_name: Option<String>,
}

pub struct BindingSettingsSnapshot {
    notification_level: String,
    notification_channel_ids: Vec<i64>,
    channel_binding_configs: Vec<ChannelBindingConfig>,
    channel_binding_revision: i64,
}

impl BindingSettingsSnapshot {
    pub fn into_payload(self) -> Map<String, Value> {
        Map::from_iter([
            ("notification_level".into(), json!(self.notification_level)),
            (
                "notification_channel_ids".into(),
                json!(self.notification_channel_ids),
            ),
            (
                "channel_binding_configs".into(),
                json!(self.channel_binding_configs),
            ),
            (
                "channel_binding_revision".into(),
                json!(self.channel_binding_revision),
            ),
        ])
    }
}

/// Complete the matching binding under the caller's user lock. The caller
/// publishes the returned snapshot only after the transaction commits.
pub async fn confirm_developer_binding<T: MysqlTransaction>(
    tx: &mut T,
    confirmation: BindingConfirmation<'_>,
) -> Result<Option<ConfirmedBinding>, MysqlError> {
    let row: Option<KindRow> = tx
        .fetch_optional(
            format!("{} FOR UPDATE", find_subscription_sql()),
            (confirmation.subscription_id,),
        )
        .await?;
    let channel_key = confirmation.channel_id.to_string();
    let Some(row) = row.filter(|row| i64::from(row.user_id) == confirmation.user_id) else {
        return Ok(None);
    };
    let mut document = row.json.0;
    let binding = &document["_internal"]["notification_channel_bindings"][&channel_key];
    let active_session = binding["binding_session_id"].as_str();
    let retry = active_session.is_none()
        && confirmation.completed
        && binding["completed_binding_session_id"].as_str() == Some(confirmation.session_id)
        && group_matches(binding, confirmation.group);
    if active_session != Some(confirmation.session_id) && !retry {
        return Ok(None);
    }
    if confirmation.completed && !retry {
        let now = Utc::now();
        let binding = &mut document["_internal"]["notification_channel_bindings"][&channel_key];
        if let Some((conversation_id, name)) = confirmation.group {
            binding["bind_group"] = json!(true);
            binding["group_conversation_id"] = json!(conversation_id);
            binding["group_name"] = json!(name);
        }
        binding["updated_at"] = json!(iso_binding_time(now));
        if let Some(binding) = binding.as_object_mut() {
            binding.remove("binding_session_id");
            binding.insert(
                "completed_binding_session_id".into(),
                json!(confirmation.session_id),
            );
        }
        document = updated_bindings(document, None);
        let updated = tx
            .execute(
                "UPDATE kinds SET json=?, updated_at=? WHERE id=?",
                (
                    python_json_dumps(&document),
                    updated_at_bind(now.naive_utc()),
                    confirmation.subscription_id,
                ),
            )
            .await?;
        document = read_confirmed_binding_fields(
            tx,
            &confirmation,
            &channel_key,
            binding_revision(&document),
            updated.rows_affected,
        )
        .await?;
    }
    let group_name = confirmation.group.and_then(|_| {
        document["_internal"]["notification_channel_bindings"][&channel_key]["group_name"]
            .as_str()
            .map(str::to_owned)
    });
    let snapshot = binding_snapshot(
        tx,
        confirmation.user_id,
        confirmation.subscription_id,
        &document,
    )
    .await?;
    Ok(Some(ConfirmedBinding {
        snapshot,
        cache_identity: confirmation.completed.then_some((row.namespace, row.name)),
        group_name,
    }))
}

fn group_matches(binding: &Value, group: Option<(&str, &str)>) -> bool {
    group.is_none_or(|(id, _)| {
        binding["bind_group"] == true && binding["group_conversation_id"].as_str() == Some(id)
    })
}

async fn read_confirmed_binding_fields(
    tx: &mut impl MysqlTransaction,
    confirmation: &BindingConfirmation<'_>,
    channel_key: &str,
    expected_revision: i64,
    rows_affected: u64,
) -> Result<Value, MysqlError> {
    // Use the writer transaction so the read sees the uncommitted UPDATE.
    let persisted: Option<Json<Value>> = tx
        .fetch_optional(
            "SELECT JSON_OBJECT('_internal', JSON_OBJECT(\
                'notification_channel_bindings', JSON_EXTRACT(json, '$._internal.notification_channel_bindings'), \
                'notification_channel_binding_revision', JSON_EXTRACT(json, '$._internal.notification_channel_binding_revision')\
            )) FROM kinds WHERE id=? AND user_id=? AND kind='Subscription' AND is_active=true FOR UPDATE",
            (confirmation.subscription_id, confirmation.user_id),
        )
        .await?;
    let verified = persisted.filter(|Json(document)| {
        let binding = &document["_internal"]["notification_channel_bindings"][channel_key];
        binding_revision(document) == expected_revision
            && binding.get("binding_session_id").is_none()
            && binding["completed_binding_session_id"].as_str() == Some(confirmation.session_id)
            && group_matches(binding, confirmation.group)
    });
    let Some(Json(document)) = verified else {
        tracing::warn!(
            subscription_id = confirmation.subscription_id,
            channel_id = confirmation.channel_id,
            binding_attempt = super::binding_log_id(confirmation.session_id),
            rows_affected,
            "Subscription binding MySQL readback did not confirm the update"
        );
        return Err(MysqlError::InvalidQuery {
            reason: "Subscription binding update did not persist".into(),
        });
    };
    tracing::info!(
        subscription_id = confirmation.subscription_id,
        channel_id = confirmation.channel_id,
        binding_attempt = super::binding_log_id(confirmation.session_id),
        revision = expected_revision,
        rows_affected,
        "Subscription binding MySQL readback verified"
    );
    Ok(document)
}

pub(super) async fn binding_snapshot(
    tx: &mut impl MysqlTransaction,
    user: i64,
    subscription: i64,
    document: &Value,
) -> Result<BindingSettingsSnapshot, brz_mysql::MysqlError> {
    let follow: Option<SubscriptionFollowRow> = tx
        .fetch_optional(FIND_FOLLOW_QUERY, (subscription, user))
        .await?;
    let config = follow.as_ref().map_or_else(
        || FollowConfig {
            level: "notify".into(),
            channel_ids: None,
        },
        |row| parse_follow_config(row.config.as_deref()),
    );
    let bindings = subscription_binding_configs(document).map_err(|_| {
        brz_mysql::MysqlError::InvalidQuery {
            reason: "Invalid subscription binding configuration".into(),
        }
    })?;
    Ok(BindingSettingsSnapshot {
        notification_level: config.level,
        notification_channel_ids: config.channel_ids.unwrap_or_default(),
        channel_binding_configs: bindings,
        channel_binding_revision: binding_revision(document),
    })
}
