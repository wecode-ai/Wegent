//! Local SQLite persistence for reply-prediction style learning.
//! Reuses the existing `loop_items` table with zero DDL changes so old releases
//! ignore these rows safely on rollback and migrations default to disabled.
use super::*;

const SETTINGS_TYPE: &str = "reply_prediction_learning_settings";
const SETTINGS_ID: &str = "reply-prediction-learning-settings";
const PROFILE_TYPE: &str = "reply_prediction_style_profile";
const PROFILE_ID: &str = "reply-prediction-style-profile";
const SAMPLE_TYPE: &str = "reply_prediction_sample";
const ROUND_TYPE: &str = "reply_prediction_learning_round";

pub const REPLY_PREDICTION_SAMPLE_CAPACITY: i64 = 300;
const ROUND_CAPACITY: i64 = 50;
const REPORT_HISTORY_LIMIT: i64 = 5;
pub const REPLY_PREDICTION_PROFILE_MAX_CHARS: usize = 700;
pub const REPLY_PREDICTION_CUSTOM_INSTRUCTIONS_MAX_CHARS: usize = 500;
pub const MIN_LEARNING_INTERVAL_HOURS: i64 = 1;
pub const MAX_LEARNING_INTERVAL_HOURS: i64 = 720;
pub const DEFAULT_LEARNING_INTERVAL_HOURS: i64 = 6;
const MAX_LAST_ERROR_MESSAGE_CHARS: usize = 240;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReplyPredictionLearningStateToken {
    pub settings_version: i64,
    pub sample_epoch: i64,
    pub profile_version: i64,
}

impl ReplyPredictionLearningStateToken {
    pub fn from_snapshot(settings: &Value, profile: &Value) -> Self {
        Self {
            settings_version: settings["version"].as_i64().unwrap_or(0),
            sample_epoch: settings["sampleEpoch"].as_i64().unwrap_or(0),
            profile_version: profile["version"].as_i64().unwrap_or(0),
        }
    }
}

fn is_valid_interval_hours(hours: i64) -> bool {
    (MIN_LEARNING_INTERVAL_HOURS..=MAX_LEARNING_INTERVAL_HOURS).contains(&hours)
}

fn invalid(message: impl Into<String>) -> TaskRuntimeError {
    TaskRuntimeError::Invalid(message.into())
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.trim().chars().take(max_chars).collect()
}

fn default_settings_value() -> Value {
    json!({
        "enabled": false,
        "model": Value::Null,
        "intervalHours": DEFAULT_LEARNING_INTERVAL_HOURS,
        "updatedAt": Value::Null,
        "version": 0,
        "sampleEpoch": 0,
    })
}

fn default_profile_value() -> Value {
    json!({
        "content": "",
        "customInstructions": "",
        "version": 0,
        "updatedAt": Value::Null,
        "previous": Value::Null,
        "lastEvaluatedAt": Value::Null,
        "lastEvaluatedSampleAt": Value::Null,
        "lastError": Value::Null,
    })
}

fn normalize_model_selection(value: &Value) -> Result<Value, TaskRuntimeError> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    let Some(object) = value.as_object() else {
        return Err(invalid("Learning model must be an object or null"));
    };
    let model_name = object
        .get("modelName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| invalid("Learning model requires a non-empty modelName"))?;
    let mut normalized = serde_json::Map::new();
    normalized.insert("modelName".into(), json!(model_name));
    if let Some(model_type) = object.get("modelType").and_then(Value::as_str) {
        if !matches!(model_type, "public" | "user" | "runtime" | "group") {
            return Err(invalid("Unsupported learning modelType"));
        }
        normalized.insert("modelType".into(), json!(model_type));
    }
    if let Some(execution_id) = object
        .get("executionModelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        normalized.insert("executionModelId".into(), json!(execution_id));
    }
    if let Some(execution_type) = object.get("executionModelType").and_then(Value::as_str) {
        if !matches!(execution_type, "public" | "user" | "runtime" | "group") {
            return Err(invalid("Unsupported learning executionModelType"));
        }
        normalized.insert("executionModelType".into(), json!(execution_type));
    }
    if let Some(options) = object.get("options").and_then(Value::as_object) {
        let safe_options: serde_json::Map<String, Value> = options
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), json!(s))))
            .collect();
        if !safe_options.is_empty() {
            normalized.insert("options".into(), Value::Object(safe_options));
        }
    }
    Ok(Value::Object(normalized))
}

fn read_singleton(
    db: &Connection,
    id: &str,
    resource_type: &str,
) -> Result<Option<(Value, i64, String)>, TaskRuntimeError> {
    let mut stmt = db.prepare_cached(
        "SELECT metadata, version, updated_at FROM loop_items WHERE id = ?1 AND resource_type = ?2",
    )?;
    let row: Option<(String, i64, String)> = stmt
        .query_row(params![id, resource_type], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .optional()?;
    let Some((raw, version, updated_at)) = row else {
        return Ok(None);
    };
    let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    Ok(Some((parsed, version, updated_at)))
}

fn upsert_singleton(
    db: &Connection,
    id: &str,
    resource_type: &str,
    metadata: &Value,
    version: i64,
    now: &str,
) -> Result<(), TaskRuntimeError> {
    let serialized = serde_json::to_string(metadata).map_err(|e| invalid(e.to_string()))?;
    let mut stmt = db.prepare_cached(
        "INSERT INTO loop_items (id, resource_type, metadata, version, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT(id) DO UPDATE SET
           metadata = excluded.metadata,
           version = excluded.version,
           updated_at = excluded.updated_at",
    )?;
    stmt.execute(params![id, resource_type, serialized, version, now])?;
    Ok(())
}

fn read_settings_from(db: &Connection) -> Result<Value, TaskRuntimeError> {
    let Some((stored, version, updated_at)) = read_singleton(db, SETTINGS_ID, SETTINGS_TYPE)?
    else {
        return Ok(default_settings_value());
    };
    let enabled = stored["enabled"].as_bool().unwrap_or(false);
    let interval_hours = stored["intervalHours"]
        .as_i64()
        .filter(|&h| is_valid_interval_hours(h))
        .unwrap_or(DEFAULT_LEARNING_INTERVAL_HOURS);
    let model = if stored["model"].is_object() {
        stored["model"].clone()
    } else {
        Value::Null
    };
    let sample_epoch = stored["sampleEpoch"].as_i64().unwrap_or(0);
    Ok(json!({
        "enabled": enabled,
        "model": model,
        "intervalHours": interval_hours,
        "updatedAt": updated_at,
        "version": version,
        "sampleEpoch": sample_epoch,
    }))
}

fn read_profile_from(db: &Connection) -> Result<Value, TaskRuntimeError> {
    let Some((stored, version, updated_at)) = read_singleton(db, PROFILE_ID, PROFILE_TYPE)? else {
        return Ok(default_profile_value());
    };
    let content = stored["content"].as_str().unwrap_or_default();
    let custom_instructions = stored["customInstructions"].as_str().unwrap_or_default();
    Ok(json!({
        "content": content,
        "customInstructions": custom_instructions,
        "version": version,
        "updatedAt": updated_at,
        "previous": stored.get("previous").cloned().unwrap_or(Value::Null),
        "lastEvaluatedAt": stored.get("lastEvaluatedAt").cloned().unwrap_or(Value::Null),
        "lastEvaluatedSampleAt": stored.get("lastEvaluatedSampleAt").cloned().unwrap_or(Value::Null),
        "lastError": stored.get("lastError").cloned().unwrap_or(Value::Null),
    }))
}

fn trim_resource_type(
    db: &Connection,
    resource_type: &str,
    capacity: i64,
) -> Result<(), TaskRuntimeError> {
    // Cover the subquery with ix_loop_items_resource_type(resource_type) and delete by rowid directly.
    let mut stmt = db.prepare_cached(
        "DELETE FROM loop_items WHERE rowid IN (
            SELECT rowid FROM loop_items
            WHERE resource_type = ?1
            ORDER BY rowid DESC
            LIMIT -1 OFFSET ?2
        )",
    )?;
    stmt.execute(params![resource_type, capacity])?;
    Ok(())
}

fn sample_stats(db: &Connection, last_sample_at: &str) -> Result<Value, TaskRuntimeError> {
    let mut stats_stmt = db.prepare_cached(
        "SELECT
            COUNT(*),
            COALESCE(SUM(CASE WHEN status = 'accepted_exact' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN status = 'accepted_edited' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN status = 'ignored' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN ?2 = '' OR created_at > ?2 THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN (?2 = '' OR created_at > ?2) AND status IN ('accepted_edited', 'ignored') THEN 1 ELSE 0 END), 0)
         FROM loop_items
         WHERE resource_type = ?1",
    )?;
    let (total_samples, accepted_exact, accepted_edited, ignored, new_samples, new_feedback): (
        i64,
        i64,
        i64,
        i64,
        i64,
        i64,
    ) = stats_stmt.query_row(params![SAMPLE_TYPE, last_sample_at], |row| {
        Ok((
            row.get(0)?,
            row.get(1)?,
            row.get(2)?,
            row.get(3)?,
            row.get(4)?,
            row.get(5)?,
        ))
    })?;

    Ok(json!({
        "totalSamples": total_samples,
        "newSamplesSinceLastRun": new_samples,
        "newFeedbackSamplesSinceLastRun": new_feedback,
        "acceptedExact": accepted_exact,
        "acceptedEdited": accepted_edited,
        "ignored": ignored,
    }))
}

// A background round may commit between any two reads on separate pool connections.
// Keep settings, profile, sample counts and history on the same SQLite snapshot.
fn finish_report(
    tx: rusqlite::Transaction<'_>,
    settings: Value,
    profile: Value,
) -> Result<Value, TaskRuntimeError> {
    let stats = sample_stats(
        &tx,
        profile["lastEvaluatedSampleAt"]
            .as_str()
            .unwrap_or_default(),
    )?;
    let iterations: i64 = tx
        .prepare_cached("SELECT COUNT(*) FROM loop_items WHERE resource_type = ?1")?
        .query_row([ROUND_TYPE], |row| row.get(0))?;
    let rows = tx
        .prepare_cached(
            "SELECT metadata FROM loop_items
             WHERE resource_type = ?1
             ORDER BY rowid DESC
             LIMIT ?2",
        )?
        .query_map(params![ROUND_TYPE, REPORT_HISTORY_LIMIT], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    tx.commit()?;

    let history: Vec<Value> = rows
        .into_iter()
        .filter_map(|raw| serde_json::from_str(&raw).ok())
        .collect();
    let latest = history.first().cloned().unwrap_or(Value::Null);
    let revision = profile
        .get("previous")
        .filter(|v| v.is_object())
        .map(|prev| {
            json!({
                "id": prev["roundId"],
                "iteration": prev["iteration"],
                "before": prev["content"],
                "after": profile["content"],
                "updatedAt": profile["updatedAt"],
            })
        })
        .unwrap_or(Value::Null);

    let last_error = profile.get("lastError").cloned().unwrap_or(Value::Null);
    Ok(json!({
        "settings": settings,
        "profile": profile,
        "stats": stats,
        "iterations": iterations,
        "latest": latest,
        "history": history,
        "revision": revision,
        "lastError": last_error,
    }))
}

impl LocalTaskStore {
    pub fn reply_prediction_learning_settings(&self) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        read_settings_from(&connection)
    }

    pub fn reply_prediction_learning_cache_snapshot(
        &self,
    ) -> Result<(Value, Value), TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction()?;
        let snapshot = (read_settings_from(&tx)?, read_profile_from(&tx)?);
        tx.commit()?;
        Ok(snapshot)
    }

    /// Lightweight incremental count check for the background scheduler (no round deserialization).
    pub fn reply_prediction_learning_due_counts(
        &self,
        last_evaluated_sample_at: Option<&str>,
    ) -> Result<(i64, i64), TaskRuntimeError> {
        let connection = self.connection()?;
        let watermark = last_evaluated_sample_at.unwrap_or_default();
        let mut stmt = connection.prepare_cached(
            "SELECT
                COALESCE(SUM(CASE WHEN ?2 = '' OR created_at > ?2 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN (?2 = '' OR created_at > ?2) AND status IN ('accepted_edited', 'ignored') THEN 1 ELSE 0 END), 0)
             FROM loop_items
             WHERE resource_type = ?1",
        )?;
        Ok(stmt.query_row(params![SAMPLE_TYPE, watermark], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?)
    }

    pub fn save_reply_prediction_learning_settings(
        &self,
        patch: &Value,
    ) -> Result<Value, TaskRuntimeError> {
        let report = self.save_reply_prediction_learning_and_report(patch)?;
        Ok(report["settings"].clone())
    }

    pub fn save_reply_prediction_learning_and_report(
        &self,
        patch: &Value,
    ) -> Result<Value, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_settings_from(&tx)?;
        let mut enabled = current["enabled"].as_bool().unwrap_or(false);
        let mut interval_hours = current["intervalHours"]
            .as_i64()
            .unwrap_or(DEFAULT_LEARNING_INTERVAL_HOURS);
        let mut model = current["model"].clone();
        if let Some(value) = patch.get("enabled") {
            enabled = value
                .as_bool()
                .ok_or_else(|| invalid("enabled must be a boolean"))?;
        }
        if let Some(value) = patch.get("intervalHours") {
            let hours = value
                .as_i64()
                .filter(|&h| is_valid_interval_hours(h))
                .ok_or_else(|| invalid("intervalHours must be an integer between 1 and 720"))?;
            interval_hours = hours;
        }
        if let Some(value) = patch.get("model") {
            model = normalize_model_selection(value)?;
        }
        let sample_epoch = current["sampleEpoch"].as_i64().unwrap_or(0);
        let next_version = current["version"].as_i64().unwrap_or(0) + 1;
        let now = Utc::now().to_rfc3339();
        let next = json!({
            "enabled": enabled,
            "model": model,
            "intervalHours": interval_hours,
            "sampleEpoch": sample_epoch,
        });
        upsert_singleton(&tx, SETTINGS_ID, SETTINGS_TYPE, &next, next_version, &now)?;
        let next_settings = json!({
            "enabled": enabled,
            "model": next["model"],
            "intervalHours": interval_hours,
            "updatedAt": now,
            "version": next_version,
            "sampleEpoch": sample_epoch,
        });

        let disabling = patch.get("enabled").and_then(Value::as_bool) == Some(false);
        let current_profile = read_profile_from(&tx)?;
        let clearing_error = disabling && !current_profile["lastError"].is_null();
        let next_profile = if patch.get("customInstructions").is_some()
            || patch.get("content").is_some()
            || clearing_error
        {
            let next_content = match patch.get("content") {
                Some(v) => {
                    let s = v
                        .as_str()
                        .ok_or_else(|| invalid("content must be a string"))?;
                    truncate_chars(s, REPLY_PREDICTION_PROFILE_MAX_CHARS)
                }
                None => current_profile["content"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            };
            let next_custom = match patch.get("customInstructions") {
                Some(v) => {
                    let s = v
                        .as_str()
                        .ok_or_else(|| invalid("customInstructions must be a string"))?;
                    truncate_chars(s, REPLY_PREDICTION_CUSTOM_INSTRUCTIONS_MAX_CHARS)
                }
                None => current_profile["customInstructions"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            };
            let next_last_error = if disabling {
                Value::Null
            } else {
                current_profile["lastError"].clone()
            };
            let profile_version = current_profile["version"].as_i64().unwrap_or(0) + 1;
            let profile_payload = json!({
                "content": next_content,
                "customInstructions": next_custom,
                "previous": current_profile["previous"],
                "lastEvaluatedAt": current_profile["lastEvaluatedAt"],
                "lastEvaluatedSampleAt": current_profile["lastEvaluatedSampleAt"],
                "lastError": next_last_error,
            });
            upsert_singleton(
                &tx,
                PROFILE_ID,
                PROFILE_TYPE,
                &profile_payload,
                profile_version,
                &now,
            )?;
            json!({
                "content": next_content,
                "customInstructions": next_custom,
                "version": profile_version,
                "updatedAt": now,
                "previous": current_profile["previous"],
                "lastEvaluatedAt": current_profile["lastEvaluatedAt"],
                "lastEvaluatedSampleAt": current_profile["lastEvaluatedSampleAt"],
                "lastError": next_last_error,
            })
        } else {
            current_profile
        };
        finish_report(tx, next_settings, next_profile)
    }

    pub fn reply_prediction_style_profile(&self) -> Result<Value, TaskRuntimeError> {
        let connection = self.connection()?;
        read_profile_from(&connection)
    }

    pub fn record_reply_prediction_sample(
        &self,
        sample: &Value,
    ) -> Result<String, TaskRuntimeError> {
        self.insert_reply_prediction_sample_guarded(sample, None)?
            .ok_or_else(|| invalid("Sample write unexpectedly fenced"))
    }

    /// Atomically checks that learning is still enabled and the sample epoch has not advanced
    /// (e.g. via Clear data) before persisting a queued sample.
    pub fn record_reply_prediction_sample_if_current(
        &self,
        sample: &Value,
        expected_sample_epoch: i64,
    ) -> Result<Option<String>, TaskRuntimeError> {
        self.insert_reply_prediction_sample_guarded(sample, Some(expected_sample_epoch))
    }

    fn insert_reply_prediction_sample_guarded(
        &self,
        sample: &Value,
        expected_sample_epoch: Option<i64>,
    ) -> Result<Option<String>, TaskRuntimeError> {
        let outcome = sample["outcome"]
            .as_str()
            .filter(|o| matches!(*o, "accepted_exact" | "accepted_edited" | "ignored"))
            .ok_or_else(|| invalid("Invalid reply prediction sample outcome"))?;
        let task_id = sample["taskId"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| invalid("Sample requires taskId"))?;
        let id = format!("reply-prediction-sample:{}", Uuid::new_v4());
        let now = Utc::now().to_rfc3339();
        let mut stored = sample.clone();
        if let Some(obj) = stored.as_object_mut() {
            obj.insert("id".into(), json!(id));
            obj.insert("outcome".into(), json!(outcome));
            obj.insert("createdAt".into(), json!(now));
        }
        let serialized = serde_json::to_string(&stored).map_err(|e| invalid(e.to_string()))?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(expected_epoch) = expected_sample_epoch {
            let settings = read_settings_from(&tx)?;
            if settings["enabled"].as_bool() != Some(true)
                || settings["sampleEpoch"].as_i64().unwrap_or(0) != expected_epoch
            {
                return Ok(None);
            }
        }
        {
            let mut insert_stmt = tx.prepare_cached(
                "INSERT INTO loop_items (id, resource_type, task_id, status, metadata, version, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)",
            )?;
            insert_stmt.execute(params![id, SAMPLE_TYPE, task_id, outcome, serialized, now])?;
        }
        trim_resource_type(&tx, SAMPLE_TYPE, REPLY_PREDICTION_SAMPLE_CAPACITY)?;
        tx.commit()?;
        Ok(Some(id))
    }

    pub fn list_reply_prediction_samples(
        &self,
        limit: usize,
    ) -> Result<Vec<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        let mut stmt = connection.prepare_cached(
            "SELECT metadata FROM loop_items
             WHERE resource_type = ?1
             ORDER BY rowid DESC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![SAMPLE_TYPE, limit as i64], |row| {
                row.get::<_, String>(0)
            })?
            .filter_map(Result::ok)
            .filter_map(|raw| serde_json::from_str::<Value>(&raw).ok())
            .collect();
        Ok(rows)
    }

    pub fn record_reply_prediction_learning_round(
        &self,
        round: &Value,
        apply_profile_content: Option<&str>,
        newest_sample_at: Option<&str>,
    ) -> Result<Value, TaskRuntimeError> {
        self.record_reply_prediction_learning_round_guarded(
            round,
            apply_profile_content,
            newest_sample_at,
            None,
        )?
        .ok_or_else(|| invalid("Learning round unexpectedly fenced"))
    }

    /// Commits a distillation round only if settings/profile/sample epoch match the snapshot
    /// loaded at distillation start and learning is still enabled.
    pub fn record_reply_prediction_learning_round_if_current(
        &self,
        round: &Value,
        apply_profile_content: Option<&str>,
        newest_sample_at: Option<&str>,
        expected: ReplyPredictionLearningStateToken,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        self.record_reply_prediction_learning_round_guarded(
            round,
            apply_profile_content,
            newest_sample_at,
            Some(expected),
        )
    }

    fn record_reply_prediction_learning_round_guarded(
        &self,
        round: &Value,
        apply_profile_content: Option<&str>,
        newest_sample_at: Option<&str>,
        expected: Option<ReplyPredictionLearningStateToken>,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current_settings = read_settings_from(&tx)?;
        let current_profile = read_profile_from(&tx)?;
        if let Some(expected_token) = expected {
            let live = ReplyPredictionLearningStateToken::from_snapshot(
                &current_settings,
                &current_profile,
            );
            if current_settings["enabled"].as_bool() != Some(true) || live != expected_token {
                return Ok(None);
            }
        }
        let iteration: i64 = {
            let mut stmt = tx.prepare_cached(
                "SELECT COALESCE(MAX(sequence_number), 0) + 1 FROM loop_items WHERE resource_type = ?1",
            )?;
            stmt.query_row([ROUND_TYPE], |row| row.get(0))?
        };
        let id = format!("reply-prediction-learning-round:{}", Uuid::new_v4());
        let now = Utc::now().to_rfc3339();
        let before_content = current_profile["content"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let status = round["status"].as_str().unwrap_or("unchanged");
        let applied_content = apply_profile_content
            .map(|text| truncate_chars(text, REPLY_PREDICTION_PROFILE_MAX_CHARS));
        let mut stored_round = round.clone();
        if let Some(obj) = stored_round.as_object_mut() {
            obj.insert("id".into(), json!(id));
            obj.insert("iteration".into(), json!(iteration));
            obj.insert("evaluatedAt".into(), json!(now));
            obj.insert("beforeProfile".into(), json!(before_content));
            if let Some(after) = &applied_content {
                obj.insert("afterProfile".into(), json!(after));
            }
            obj.insert("undone".into(), json!(false));
        }
        let serialized =
            serde_json::to_string(&stored_round).map_err(|e| invalid(e.to_string()))?;
        {
            let mut insert_stmt = tx.prepare_cached(
                "INSERT INTO loop_items (id, resource_type, sequence_number, status, metadata, version, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)",
            )?;
            insert_stmt.execute(params![id, ROUND_TYPE, iteration, status, serialized, now])?;
        }
        trim_resource_type(&tx, ROUND_TYPE, ROUND_CAPACITY)?;

        let current_version = current_profile["version"].as_i64().unwrap_or(0);
        let next_profile_version = current_version + 1;
        let next_content = applied_content.unwrap_or_else(|| before_content.clone());
        let next_previous = if apply_profile_content.is_some() {
            json!({
                "content": before_content,
                "version": current_version,
                "updatedAt": current_profile["updatedAt"],
                "roundId": id,
                "iteration": iteration,
            })
        } else {
            current_profile["previous"].clone()
        };
        let next_sample_at = newest_sample_at
            .map(|s| json!(s))
            .unwrap_or_else(|| current_profile["lastEvaluatedSampleAt"].clone());
        let profile_payload = json!({
            "content": next_content,
            "customInstructions": current_profile["customInstructions"],
            "previous": next_previous,
            "lastEvaluatedAt": now,
            "lastEvaluatedSampleAt": next_sample_at,
            "lastError": Value::Null,
        });
        upsert_singleton(
            &tx,
            PROFILE_ID,
            PROFILE_TYPE,
            &profile_payload,
            next_profile_version,
            &now,
        )?;
        tx.commit()?;
        Ok(Some(stored_round))
    }

    /// Persists an asynchronous distillation failure for UI visibility without advancing
    /// the sample watermark or modifying the style profile content.
    pub fn record_reply_prediction_learning_failure_if_current(
        &self,
        code: &str,
        message: &str,
        expected: ReplyPredictionLearningStateToken,
    ) -> Result<bool, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current_settings = read_settings_from(&tx)?;
        let current_profile = read_profile_from(&tx)?;
        let live =
            ReplyPredictionLearningStateToken::from_snapshot(&current_settings, &current_profile);
        if current_settings["enabled"].as_bool() != Some(true) || live != expected {
            return Ok(false);
        }
        let now = Utc::now().to_rfc3339();
        let next_version = current_profile["version"].as_i64().unwrap_or(0) + 1;
        let last_error = json!({
            "code": truncate_chars(code, 64),
            "message": truncate_chars(message, MAX_LAST_ERROR_MESSAGE_CHARS),
            "failedAt": now,
        });
        let profile_payload = json!({
            "content": current_profile["content"],
            "customInstructions": current_profile["customInstructions"],
            "previous": current_profile["previous"],
            "lastEvaluatedAt": current_profile["lastEvaluatedAt"],
            "lastEvaluatedSampleAt": current_profile["lastEvaluatedSampleAt"],
            "lastError": last_error,
        });
        upsert_singleton(
            &tx,
            PROFILE_ID,
            PROFILE_TYPE,
            &profile_payload,
            next_version,
            &now,
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn undo_reply_prediction_style_revision(&self) -> Result<Value, TaskRuntimeError> {
        let report = self.undo_reply_prediction_style_and_report()?;
        Ok(report["profile"].clone())
    }

    pub fn undo_reply_prediction_style_and_report(&self) -> Result<Value, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current_settings = read_settings_from(&tx)?;
        let current_profile = read_profile_from(&tx)?;
        let previous = current_profile
            .get("previous")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or_else(|| invalid("No previous style revision to restore"))?;
        let restored_content = previous["content"].as_str().unwrap_or_default().to_owned();
        let round_id = previous["roundId"].as_str().map(str::to_owned);
        let now = Utc::now().to_rfc3339();
        let next_version = current_profile["version"].as_i64().unwrap_or(0) + 1;
        let profile_payload = json!({
            "content": restored_content,
            "customInstructions": current_profile["customInstructions"],
            "previous": Value::Null,
            "lastEvaluatedAt": current_profile["lastEvaluatedAt"],
            "lastEvaluatedSampleAt": current_profile["lastEvaluatedSampleAt"],
            "lastError": current_profile["lastError"],
        });
        upsert_singleton(
            &tx,
            PROFILE_ID,
            PROFILE_TYPE,
            &profile_payload,
            next_version,
            &now,
        )?;
        if let Some(round_id) = round_id {
            let existing: Option<String> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT metadata FROM loop_items WHERE id = ?1 AND resource_type = ?2",
                )?;
                stmt.query_row(params![round_id, ROUND_TYPE], |row| row.get(0))
                    .optional()?
            };
            if let Some(raw) = existing {
                if let Ok(mut round) = serde_json::from_str::<Value>(&raw) {
                    if let Some(obj) = round.as_object_mut() {
                        obj.insert("status".into(), json!("reverted"));
                        obj.insert("undone".into(), json!(true));
                    }
                    if let Ok(serialized) = serde_json::to_string(&round) {
                        let mut update_stmt = tx.prepare_cached(
                            "UPDATE loop_items SET status = 'reverted', metadata = ?1, updated_at = ?2 WHERE id = ?3",
                        )?;
                        update_stmt.execute(params![serialized, now, round_id])?;
                    }
                }
            }
        }
        let next_profile = json!({
            "content": restored_content,
            "customInstructions": current_profile["customInstructions"],
            "version": next_version,
            "updatedAt": now,
            "previous": Value::Null,
            "lastEvaluatedAt": current_profile["lastEvaluatedAt"],
            "lastEvaluatedSampleAt": current_profile["lastEvaluatedSampleAt"],
            "lastError": current_profile["lastError"],
        });
        finish_report(tx, current_settings, next_profile)
    }

    pub fn clear_reply_prediction_learning_data(
        &self,
        clear_samples: bool,
        clear_profile: bool,
    ) -> Result<(), TaskRuntimeError> {
        let _ = self.clear_reply_prediction_learning_and_report(clear_samples, clear_profile)?;
        Ok(())
    }

    pub fn clear_reply_prediction_learning_and_report(
        &self,
        clear_samples: bool,
        clear_profile: bool,
    ) -> Result<Value, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current_settings = read_settings_from(&tx)?;
        let now = Utc::now().to_rfc3339();
        let next_settings_version = current_settings["version"].as_i64().unwrap_or(0) + 1;
        let current_epoch = current_settings["sampleEpoch"].as_i64().unwrap_or(0);
        let next_sample_epoch = if clear_samples {
            current_epoch + 1
        } else {
            current_epoch
        };
        let settings_payload = json!({
            "enabled": current_settings["enabled"],
            "model": current_settings["model"],
            "intervalHours": current_settings["intervalHours"],
            "sampleEpoch": next_sample_epoch,
        });
        upsert_singleton(
            &tx,
            SETTINGS_ID,
            SETTINGS_TYPE,
            &settings_payload,
            next_settings_version,
            &now,
        )?;
        let next_settings = json!({
            "enabled": current_settings["enabled"],
            "model": current_settings["model"],
            "intervalHours": current_settings["intervalHours"],
            "updatedAt": now,
            "version": next_settings_version,
            "sampleEpoch": next_sample_epoch,
        });
        if clear_samples {
            tx.execute(
                "DELETE FROM loop_items WHERE resource_type = ?1",
                [SAMPLE_TYPE],
            )?;
        }
        let next_profile = if clear_profile {
            let current = read_profile_from(&tx)?;
            let next_version = current["version"].as_i64().unwrap_or(0) + 1;
            let payload = json!({
                "content": "",
                "customInstructions": current["customInstructions"],
                "previous": Value::Null,
                "lastEvaluatedAt": Value::Null,
                "lastEvaluatedSampleAt": Value::Null,
                "lastError": Value::Null,
            });
            upsert_singleton(&tx, PROFILE_ID, PROFILE_TYPE, &payload, next_version, &now)?;
            tx.execute(
                "DELETE FROM loop_items WHERE resource_type = ?1",
                [ROUND_TYPE],
            )?;
            json!({
                "content": "",
                "customInstructions": current["customInstructions"],
                "version": next_version,
                "updatedAt": now,
                "previous": Value::Null,
                "lastEvaluatedAt": Value::Null,
                "lastEvaluatedSampleAt": Value::Null,
                "lastError": Value::Null,
            })
        } else {
            let current = read_profile_from(&tx)?;
            if !current["lastError"].is_null() {
                let next_version = current["version"].as_i64().unwrap_or(0) + 1;
                let payload = json!({
                    "content": current["content"],
                    "customInstructions": current["customInstructions"],
                    "previous": current["previous"],
                    "lastEvaluatedAt": current["lastEvaluatedAt"],
                    "lastEvaluatedSampleAt": current["lastEvaluatedSampleAt"],
                    "lastError": Value::Null,
                });
                upsert_singleton(&tx, PROFILE_ID, PROFILE_TYPE, &payload, next_version, &now)?;
                json!({
                    "content": current["content"],
                    "customInstructions": current["customInstructions"],
                    "version": next_version,
                    "updatedAt": now,
                    "previous": current["previous"],
                    "lastEvaluatedAt": current["lastEvaluatedAt"],
                    "lastEvaluatedSampleAt": current["lastEvaluatedSampleAt"],
                    "lastError": Value::Null,
                })
            } else {
                current
            }
        };
        finish_report(tx, next_settings, next_profile)
    }

    pub fn reply_prediction_learning_report(&self) -> Result<Value, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let tx = connection.transaction()?;
        let settings = read_settings_from(&tx)?;
        let profile = read_profile_from(&tx)?;
        finish_report(tx, settings, profile)
    }
}

#[cfg(test)]
#[path = "reply_prediction_learning_tests.rs"]
mod tests;
