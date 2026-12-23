// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `_convert_to_subscription_in_db` and the subscription-JSON helpers for
//! `GET /api/subscriptions`.
use std::collections::{HashMap, HashSet};

use chrono::{DateTime, FixedOffset, NaiveDateTime};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::KindRow;
use super::workspaces::RepoFields;

/// `settings.SUBSCRIPTION_MIN_INTERVAL_MINUTES` (default 15; the deployment
/// keeps the default).
const MIN_INTERVAL_MINUTES: i64 = 15;

/// The `kinds.json` document of a Subscription row. The business fields the
/// response consumes are typed; `_internal` keeps only the keys the
/// conversion reads.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct SubscriptionJson {
    pub(crate) spec: Option<SubscriptionSpecJson>,
}

/// `spec` block of the subscription CRD.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct SubscriptionSpecJson {
    #[serde(rename = "displayName")]
    pub(crate) display_name: Option<String>,
    pub(crate) description: Option<String>,
    #[serde(rename = "taskType")]
    pub(crate) task_type: Option<String>,
    #[serde(rename = "visibility")]
    pub(crate) visibility: Option<String>,
    trigger: Option<Value>,
    #[serde(rename = "teamRef")]
    team_ref: Option<Value>,
    #[serde(rename = "modelRef")]
    model_ref: Option<NameNamespaceJson>,
    #[serde(rename = "forceOverrideBotModel")]
    force_override_bot_model: Option<bool>,
    #[serde(rename = "promptTemplate")]
    prompt_template: Option<String>,
    #[serde(rename = "retryCount")]
    retry_count: Option<i64>,
    #[serde(rename = "timeoutSeconds")]
    timeout_seconds: Option<i64>,
    #[serde(rename = "executionTarget")]
    execution_target: Option<Value>,
    #[serde(rename = "preserveHistory")]
    preserve_history: Option<bool>,
    #[serde(rename = "historyMessageCount")]
    history_message_count: Option<i64>,
    #[serde(rename = "notificationWebhooks")]
    notification_webhooks: Option<Value>,
    #[serde(rename = "knowledgeBaseRefs")]
    knowledge_base_refs: Option<Value>,
    #[serde(rename = "skillRefs")]
    skill_refs: Option<Value>,
    #[serde(rename = "codeWikiRef")]
    code_wiki_ref: Option<Value>,
}

/// A `{name, namespace}` reference (`spec.modelRef`).
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct NameNamespaceJson {
    name: Option<String>,
    namespace: Option<String>,
}

/// The response model: `SubscriptionListResponse`.
#[derive(Debug, Serialize)]
pub(crate) struct SubscriptionListResponse {
    pub(crate) total: usize,
    pub(crate) items: Vec<SubscriptionItem>,
    pub(crate) invalid_schedule_count: usize,
}

/// One `SubscriptionInDB` item in pydantic field declaration order.
#[derive(Debug, Serialize)]
pub(crate) struct SubscriptionItem {
    pub(crate) name: Option<String>,
    pub(crate) display_name: String,
    description: Option<String>,
    task_type: String,
    visibility: String,
    trigger_type: String,
    trigger_config: Value,
    team_id: i64,
    workspace_id: i64,
    git_repo: Option<String>,
    git_repo_id: Option<i64>,
    git_domain: Option<String>,
    branch_name: Option<String>,
    model_ref: Option<NameNamespace>,
    force_override_bot_model: bool,
    prompt_template: String,
    retry_count: i64,
    timeout_seconds: i64,
    enabled: bool,
    execution_target: Value,
    preserve_history: bool,
    history_message_count: i64,
    knowledge_base_refs: Option<Value>,
    notification_webhooks: Value,
    skill_refs: Option<Value>,
    market_whitelist_user_ids: Option<Vec<i64>>,
    pub(crate) id: i32,
    code_wiki_id: Option<i64>,
    user_id: i32,
    namespace: String,
    pub(crate) webhook_url: Option<String>,
    webhook_secret: Option<String>,
    pub(crate) last_execution_time: Option<String>,
    last_execution_status: Option<String>,
    last_execution_message: Option<String>,
    pub(crate) next_execution_time: Option<String>,
    execution_count: i64,
    success_count: i64,
    failure_count: i64,
    bound_task_id: i64,
    followers_count: i64,
    is_following: bool,
    owner_username: Option<String>,
    is_rental: bool,
    source_subscription_id: Option<i64>,
    source_subscription_name: Option<String>,
    source_subscription_display_name: Option<String>,
    source_owner_username: Option<String>,
    rental_count: i64,
    pub(crate) trigger_config_valid: bool,
    trigger_config_error: Option<String>,
    pub(crate) expires_at: Option<String>,
    pub(crate) is_expired: bool,
    created_at: String,
    updated_at: String,
}

/// A serialized `{name, namespace}` model reference.
#[derive(Debug, Serialize)]
struct NameNamespace {
    name: String,
    namespace: String,
}

/// `_convert_to_subscription_in_db`: build one item in pydantic field
/// declaration order.
pub(crate) fn convert_to_subscription_in_db(
    row: &KindRow,
    cache: &HashMap<i64, RepoFields>,
) -> SubscriptionItem {
    let json = &row.json.0;
    let document: SubscriptionJson = serde_json::from_value(json.clone()).unwrap_or_default();
    let internal = internal_object(json);
    let spec = document.spec.unwrap_or_default();

    // Trigger config validation (minimum interval rules).
    let (trigger_config, trigger_config_valid, trigger_config_error) =
        validated_trigger_config(&spec.trigger);

    // Detail lookups can resolve a legacy name-only reference separately.
    let workspace_id = internal_i64(&internal, "workspace_id").unwrap_or(0);
    let repo_fields = cache.get(&workspace_id).cloned().unwrap_or_default();

    // Source checks `if internal.get("webhook_token")`, so a stored empty token
    // (the update path resets it to `""` when leaving the event trigger) must
    // render `null` instead of a `/api/subscriptions/webhook/` URL.
    let webhook_url = internal_string(&internal, "webhook_token")
        .filter(|token| !token.is_empty())
        .map(|token| format!("/api/subscriptions/webhook/{token}"));

    let model_ref = spec.model_ref.as_ref().map(|r| NameNamespace {
        name: r.name.clone().unwrap_or_default(),
        namespace: r.namespace.clone().unwrap_or_default(),
    });

    let last_execution_time =
        internal_datetime(&internal, "last_execution_time").map(|dt| match dt {
            ParsedDatetime::Naive(value) => pydantic_datetime(value),
            ParsedDatetime::Aware(value) => pydantic_aware_datetime(&value),
        });
    let next_execution_time =
        internal_datetime(&internal, "next_execution_time").map(|dt| match dt {
            ParsedDatetime::Naive(value) => pydantic_datetime(value),
            ParsedDatetime::Aware(value) => pydantic_aware_datetime(&value),
        });
    let expires_at = internal_datetime(&internal, "expires_at");
    let is_expired = expires_at
        .as_ref()
        .map(|expires_at| match expires_at {
            ParsedDatetime::Naive(value) => chrono::Utc::now().naive_utc() >= *value,
            // `is_subscription_expired`: an aware expires_at is compared
            // against aware UTC now.
            ParsedDatetime::Aware(value) => {
                chrono::Utc::now() >= DateTime::<chrono::Utc>::from(*value)
            }
        })
        .unwrap_or(false);

    let execution_target = spec
        .execution_target
        .clone()
        .unwrap_or_else(|| json!({"type": "managed", "device_id": null}));

    let market_whitelist_user_ids = market_whitelist_list(&internal);

    let enabled = internal_flag(&internal, "enabled", true);

    SubscriptionItem {
        name: Some(row.name.clone()),
        display_name: spec.display_name.clone().unwrap_or_default(),
        description: spec.description.clone(),
        task_type: spec
            .task_type
            .clone()
            .unwrap_or_else(|| "collection".to_string()),
        visibility: spec
            .visibility
            .clone()
            .unwrap_or_else(|| "private".to_string()),
        trigger_type: internal
            .get("trigger_type")
            .and_then(Value::as_str)
            .unwrap_or("cron")
            .to_string(),
        trigger_config,
        team_id: internal_i64(&internal, "team_id").unwrap_or(0),
        workspace_id,
        git_repo: repo_fields.git_repo,
        git_repo_id: repo_fields.git_repo_id,
        git_domain: repo_fields.git_domain,
        branch_name: repo_fields.branch_name,
        model_ref,
        force_override_bot_model: spec.force_override_bot_model.unwrap_or(false),
        prompt_template: spec.prompt_template.clone().unwrap_or_default(),
        retry_count: spec.retry_count.unwrap_or(0),
        timeout_seconds: spec.timeout_seconds.unwrap_or(600),
        enabled,
        execution_target,
        preserve_history: spec.preserve_history.unwrap_or(false),
        history_message_count: spec.history_message_count.unwrap_or(10),
        knowledge_base_refs: spec.knowledge_base_refs.clone(),
        notification_webhooks: decrypt_webhook_secrets(
            spec.notification_webhooks.clone().unwrap_or(Value::Null),
        ),
        skill_refs: spec.skill_refs.clone(),
        market_whitelist_user_ids: Some(market_whitelist_user_ids),
        id: row.id,
        code_wiki_id: spec
            .code_wiki_ref
            .as_ref()
            .and_then(|value| value.get("id"))
            .and_then(Value::as_i64),
        user_id: row.user_id,
        namespace: row.namespace.clone(),
        webhook_url,
        webhook_secret: internal_string(&internal, "webhook_secret"),
        last_execution_time,
        last_execution_status: internal_string(&internal, "last_execution_status"),
        last_execution_message: internal_string(&internal, "last_execution_message"),
        next_execution_time,
        execution_count: internal_i64(&internal, "execution_count").unwrap_or(0),
        success_count: internal_i64(&internal, "success_count").unwrap_or(0),
        failure_count: internal_i64(&internal, "failure_count").unwrap_or(0),
        bound_task_id: internal_i64(&internal, "bound_task_id").unwrap_or(0),
        followers_count: 0,
        is_following: false,
        owner_username: None,
        is_rental: internal_flag(&internal, "is_rental", false),
        source_subscription_id: internal_i64(&internal, "source_subscription_id"),
        source_subscription_name: internal_string(&internal, "source_subscription_name"),
        source_subscription_display_name: internal_string(
            &internal,
            "source_subscription_display_name",
        ),
        source_owner_username: internal_string(&internal, "source_owner_username"),
        rental_count: internal_i64(&internal, "rental_count").unwrap_or(0),
        trigger_config_valid,
        trigger_config_error,
        expires_at: expires_at.map(|dt| match dt {
            ParsedDatetime::Naive(value) => pydantic_datetime(value),
            ParsedDatetime::Aware(value) => pydantic_aware_datetime(&value),
        }),
        is_expired,
        created_at: pydantic_datetime(row.created_at),
        updated_at: pydantic_datetime(row.updated_at),
    }
}

/// _decrypt_webhook_secrets: stored webhook signing keys keep the source's
/// ENC: marker; the API returns them decrypted for display.
fn decrypt_webhook_secrets(webhooks: Value) -> Value {
    let Value::Array(entries) = webhooks else {
        return webhooks;
    };
    let entries = entries
        .into_iter()
        .map(|entry| {
            let Value::Object(mut object) = entry else {
                return entry;
            };
            let raw = object
                .get("secret")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if let Some(raw) = raw
                && let Some(encrypted) = raw.strip_prefix("ENC:")
                && let Ok(decrypted) =
                    wegent_identity::sensitive_data::decrypt_sensitive_data(encrypted)
                && decrypted != encrypted
            {
                object.insert("secret".to_string(), json!(decrypted));
            }
            Value::Object(object)
        })
        .collect();
    Value::Array(entries)
}

/// The follow service builds SubscriptionInDB from a smaller field set than
/// the owner's listing. Preserve the schema defaults for omitted fields.
pub(crate) fn followed_subscription(
    row: &KindRow,
    repo: RepoFields,
    followers_count: i64,
    is_following: bool,
    owner_username: Option<String>,
) -> SubscriptionItem {
    SubscriptionItem {
        git_repo: repo.git_repo,
        git_repo_id: repo.git_repo_id,
        git_domain: repo.git_domain,
        branch_name: repo.branch_name,
        followers_count,
        is_following,
        owner_username,
        notification_webhooks: Value::Null,
        skill_refs: None,
        market_whitelist_user_ids: None,
        code_wiki_id: None,
        last_execution_message: None,
        is_rental: false,
        source_subscription_id: None,
        source_subscription_name: None,
        source_subscription_display_name: None,
        source_owner_username: None,
        rental_count: 0,
        trigger_config_valid: true,
        trigger_config_error: None,
        expires_at: None,
        is_expired: false,
        ..convert_to_subscription_in_db(row, &HashMap::new())
    }
}

/// The `_internal` object of a subscription document (empty when absent).
pub(crate) fn internal_object(json: &Value) -> Value {
    json.get("_internal").cloned().unwrap_or_else(|| json!({}))
}

/// `validate_subscription_for_read` + `extract_trigger_config` +
/// `_fix_invalid_trigger_config_for_read`: validate the stored trigger
/// config against the minimum-interval rules and extract the response's
/// `trigger_config` object.
///
/// Returns `(trigger_config, valid, error)`. An invalid interval/cron
/// frequency marks the item invalid with the fixed config still displayed.
pub(crate) fn validated_trigger_config(trigger: &Option<Value>) -> (Value, bool, Option<String>) {
    let Some(trigger) = trigger else {
        return (json!({}), true, None);
    };
    let trigger_type = trigger.get("type").and_then(Value::as_str).unwrap_or("");
    match trigger_type {
        "cron" => {
            let cron = trigger.get("cron").cloned().unwrap_or_else(|| json!({}));
            let expression = cron.get("expression").and_then(Value::as_str).unwrap_or("");
            let timezone = cron
                .get("timezone")
                .and_then(Value::as_str)
                .unwrap_or("UTC")
                .to_string();
            let workday_only = cron
                .get("workday_only")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            // `Cron interval must be at least N minutes` for `*/N` minute
            // steps below the minimum; fixed to `*/N_min` for display.
            let mut valid = true;
            let mut fixed_expression = expression.to_string();
            let parts: Vec<&str> = expression.split_whitespace().collect();
            if parts.len() == 5
                && let Some(step) = parts[0].strip_prefix("*/")
                && let Ok(interval) = step.parse::<i64>()
                && interval < MIN_INTERVAL_MINUTES
            {
                valid = false;
                fixed_expression = std::iter::once(format!("*/{MIN_INTERVAL_MINUTES}"))
                    .chain(parts[1..].iter().map(|part| (*part).to_string()))
                    .collect::<Vec<String>>()
                    .join(" ");
            }
            (
                json!({
                    "expression": fixed_expression,
                    "timezone": timezone,
                    "workday_only": workday_only,
                }),
                valid,
                if valid {
                    None
                } else {
                    Some("执行间隔太短，不满足最小间隔要求".to_string())
                },
            )
        }
        "interval" => {
            let interval = trigger
                .get("interval")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let value = interval.get("value").and_then(Value::as_i64).unwrap_or(0);
            let unit = interval
                .get("unit")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let valid = !(unit == "minutes" && value < MIN_INTERVAL_MINUTES);
            let value = if unit == "minutes" && value < MIN_INTERVAL_MINUTES {
                MIN_INTERVAL_MINUTES
            } else {
                value
            };
            (
                json!({"value": value, "unit": unit}),
                valid,
                if valid {
                    None
                } else {
                    Some("执行间隔太短，不满足最小间隔要求".to_string())
                },
            )
        }
        "one_time" => {
            let execute_at = trigger
                .get("one_time")
                .and_then(|one_time| one_time.get("execute_at"))
                .cloned()
                .unwrap_or(Value::Null);
            (json!({"execute_at": execute_at}), true, None)
        }
        "event" => {
            let event = trigger.get("event").cloned().unwrap_or_else(|| json!({}));
            let mut result = json!({
                "event_type": event.get("event_type").cloned().unwrap_or(Value::Null),
            });
            if let Some(git_push) = event.get("git_push") {
                result["git_push"] = json!({
                    "repository": git_push.get("repository").cloned().unwrap_or(Value::Null),
                    "branch": git_push.get("branch").cloned().unwrap_or(Value::Null),
                });
            }
            (result, true, None)
        }
        _ => (json!({}), true, None),
    }
}

/// `get_market_whitelist_user_ids_from_internal`: the response field is always a
/// list (`List[int]`, default `[]`), never `null`, even when the key is absent.
pub(crate) fn market_whitelist_list(internal: &Value) -> Vec<i64> {
    match normalize_market_whitelist_user_ids(internal.get("market_whitelist_user_ids")) {
        Some(Value::Array(entries)) => entries.iter().filter_map(Value::as_i64).collect(),
        _ => Vec::new(),
    }
}

/// `normalize_market_whitelist_user_ids`: keep positive integers, drop
/// duplicates, preserve order; `None` stays `None`, other values normalize
/// to a list.
pub(crate) fn normalize_market_whitelist_user_ids(value: Option<&Value>) -> Option<Value> {
    match value {
        None => None,
        Some(Value::Array(entries)) => {
            let mut seen: HashSet<i64> = HashSet::new();
            let mut normalized: Vec<i64> = Vec::new();
            for entry in entries {
                if let Some(user_id) = entry.as_i64()
                    && user_id > 0
                    && seen.insert(user_id)
                {
                    normalized.push(user_id);
                }
            }
            Some(json!(normalized))
        }
        Some(_) => Some(json!([])),
    }
}

/// Read a boolean from `_internal` with its source default.
pub(crate) fn internal_flag(internal: &Value, key: &str, default: bool) -> bool {
    match internal.get(key) {
        Some(Value::Bool(value)) => *value,
        _ => default,
    }
}

/// Set a boolean in `_internal` (auto-disable path).
pub(crate) fn set_internal_flag(json: &mut Value, key: &str, value: bool) {
    if let Some(internal) = json.get_mut("_internal") {
        if !internal.is_object() {
            *internal = json!({});
        }
        if let Some(object) = internal.as_object_mut() {
            object.insert(key.to_string(), Value::Bool(value));
        }
    }
}

/// Read a string from `_internal`.
pub(crate) fn internal_string(internal: &Value, key: &str) -> Option<String> {
    internal
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Read an integer from `_internal`.
pub(crate) fn internal_i64(internal: &Value, key: &str) -> Option<i64> {
    internal.get(key).and_then(Value::as_i64)
}

/// A `_internal` datetime after `datetime.fromisoformat`: aware when the
/// stored string carried a UTC offset, naive otherwise.
#[derive(Debug, Clone, Copy)]
pub(crate) enum ParsedDatetime {
    Naive(NaiveDateTime),
    Aware(DateTime<FixedOffset>),
}

/// Parse an ISO-8601 datetime from `_internal` (`datetime.fromisoformat`
/// accepts `YYYY-MM-DDTHH:MM:SS` and optional microseconds/fractional
/// offsets; a UTC offset in the stored value yields an aware datetime).
pub(crate) fn internal_datetime(internal: &Value, key: &str) -> Option<ParsedDatetime> {
    let raw = internal.get(key)?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(ParsedDatetime::Aware)
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S")
                .ok()
                .map(ParsedDatetime::Naive)
        })
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M:%S%.f")
                .ok()
                .map(ParsedDatetime::Naive)
        })
        .or_else(|| {
            chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S")
                .ok()
                .map(ParsedDatetime::Naive)
        })
}

/// pydantic aware-datetime serialization: like `pydantic_datetime` plus the
/// stored offset, with a UTC offset rendered as `Z`.
pub(crate) fn pydantic_aware_datetime(value: &DateTime<FixedOffset>) -> String {
    let naive = pydantic_datetime(value.naive_local());
    if value.offset().local_minus_utc() == 0 {
        format!("{naive}Z")
    } else {
        format!("{naive}{}", value.offset())
    }
}

/// pydantic naive-datetime serialization: `YYYY-MM-DDTHH:MM:SS` plus
/// fractional seconds when nonzero.
pub(crate) fn pydantic_datetime(value: NaiveDateTime) -> String {
    let base = value.format("%Y-%m-%dT%H:%M:%S").to_string();
    if value.and_utc().timestamp_subsec_nanos() == 0 {
        base
    } else {
        format!("{base}.{:06}", value.and_utc().timestamp_subsec_micros())
    }
}
