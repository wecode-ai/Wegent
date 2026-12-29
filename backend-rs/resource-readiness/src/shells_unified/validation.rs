// SPDX-License-Identifier: Apache-2.0

//! Submission and polling share the executor callback's five-minute Redis record.
use super::{ResourceReadinessState, SessionUser, pydantic_datetime};
use brz_http_server::StatusCode;
use brz_redis::{Redis, RedisBytes, RedisService};
use serde_json::{Value, json};
use std::time::Duration;
use wegent_devices::device_online_state::redis_primary_get;
use wegent_executor_manager::executor_manager::validation::SubmissionFailure;
use wegent_http_compat::{
    FastApiError,
    validation::{Rule::*, defaulted, optional, required, required_json, validate},
};
use wegent_identity::wework_auth_tokens::uuid4_hex;

const TTL: u64 = 300;
const CHECK: wegent_http_compat::validation::Rule = Model(&[
    required("name", Text),
    optional("version", Text),
    required("status", Text),
    optional("message", Text),
]);

fn now() -> String {
    pydantic_datetime(chrono::Utc::now().naive_utc())
}

fn initial(id: &str) -> Value {
    json!({
        "validation_id":id, "status":"submitted", "stage":"Validation task submitted",
        "progress":10, "valid":null, "checks":null, "errors":null, "error_message":null,
        "created_at":now()
    })
}

fn key(id: &str) -> String {
    format!("shell_validation:{id}")
}

async fn read(redis: Option<&RedisService>, id: &str) -> Result<Option<Value>, FastApiError> {
    let Some(redis) = redis else { return Ok(None) };
    let bytes = redis.get(key(id)).await.unwrap_or_else(|error| {
        tracing::warn!(%error, "failed to read shell validation status");
        None
    });
    decode(bytes)
}

fn decode(bytes: Option<RedisBytes>) -> Result<Option<Value>, FastApiError> {
    let Some(bytes) = bytes else { return Ok(None) };
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) if value.is_object() => Ok(Some(value)),
        Ok(Value::Null) => Ok(None),
        _ => Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Error getting validation status: invalid status data",
        )),
    }
}

// The legacy cache is best effort. A storage outage must not stop submission or cleanup.
async fn save(redis: Option<&RedisService>, id: &str, mut record: Value) {
    let Some(redis) = redis else { return };
    record["updated_at"] = json!(now());
    if let Err(error) = redis.set_ex(key(id), TTL, record.to_string()).await {
        tracing::warn!(%error, "failed to cache shell validation status");
    }
}

fn merge(record: &mut Value, mut patch: Value) {
    for field in [
        "status",
        "stage",
        "progress",
        "valid",
        "checks",
        "errors",
        "error_message",
    ] {
        if !patch[field].is_null() {
            record[field] = patch[field].take();
        }
    }
}

async fn update(redis: Option<&RedisService>, id: &str, patch: Value) -> Result<(), FastApiError> {
    let Some(redis) = redis else { return Ok(()) };
    // Merge against the writer. A failed read is not a cache miss: writing a
    // fresh record would discard fields from earlier callbacks.
    let bytes = match redis_primary_get(redis, &key(id)).await {
        Ok(bytes) => bytes,
        Err(error) => {
            tracing::warn!(%error, "failed to read validation status for update");
            return Ok(());
        }
    };
    let mut record = decode(bytes)
        .map_err(|_| {
            FastApiError::detail(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to update validation status",
            )
        })?
        .unwrap_or_else(|| initial(id));
    merge(&mut record, patch);
    save(Some(redis), id, record).await;
    Ok(())
}

#[brz_http_server::get("/api/shells/validation-status/:validation_id")]
async fn get_validation_status(
    #[inject(state)] state: &ResourceReadinessState,
    #[auth] _user: SessionUser,
    validation_id: String,
) -> Result<Value, FastApiError> {
    let mut record = read(state.redis.as_ref(), &validation_id)
        .await?
        .ok_or_else(|| {
            FastApiError::not_found(format!(
                "Validation status not found for ID: {validation_id}"
            ))
        })?;
    let fields = record.as_object_mut().expect("read checks for an object");
    Ok(json!({
        "validationId":validation_id,
        "status":fields.remove("status").unwrap_or_else(|| json!("unknown")),
        "stage":fields.remove("stage").unwrap_or_else(|| json!("Unknown")),
        "progress":fields.remove("progress").unwrap_or_else(|| json!(0)),
        "valid":fields.remove("valid"),"checks":fields.remove("checks"),
        "errors":fields.remove("errors"),"errorMessage":fields.remove("error_message")
    }))
}

fn callback(mut body: Value) -> Result<(Value, Option<String>), FastApiError> {
    validate(
        &mut body,
        &[
            required("status", Text),
            optional("stage", Text),
            optional("progress", Integer),
            optional("valid", Boolean),
            optional("checks", List(&CHECK)),
            optional("errors", List(&Text)),
            optional("errorMessage", Text),
            optional("executor_name", Text),
        ],
    )?;
    let cleanup = body["executor_name"]
        .as_str()
        .filter(|name| !name.is_empty() && body["valid"] == true)
        .map(str::to_owned);
    if let Some(checks) = body["checks"].as_array_mut() {
        for check in checks.iter_mut() {
            *check = json!({"name":check["name"],"version":check["version"],
                "status":check["status"],"message":check["message"]});
        }
        if checks.is_empty() {
            body["checks"] = Value::Null;
        }
    }
    // Never accept the cache-only snake_case field from a callback.
    body["error_message"] = body["errorMessage"].take();
    Ok((body, cleanup))
}

fn cleanup_delay() -> Duration {
    let seconds = std::env::var("VALIDATION_SUCCESS_CLEANUP_DELAY_SECONDS")
        .or_else(|_| std::env::var("VALIDATION_CONTAINER_CLEANUP_DELAY_SECONDS"))
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(0);
    Duration::from_secs(seconds)
}

// Executor Manager callbacks do not carry a user session. This route belongs
// behind the same internal ingress boundary as the existing callback.
#[brz_http_server::post("/api/shells/validation-status/:validation_id", access = public)]
async fn update_validation_status(
    #[inject(state)] state: &ResourceReadinessState,
    validation_id: String,
    body: &[u8],
) -> Result<Value, FastApiError> {
    let (patch, cleanup) = callback(required_json(body)?)?;
    update(state.redis.as_ref(), &validation_id, patch).await?;
    if let Some(name) = cleanup {
        let manager = state.executor_manager.clone();
        tokio::spawn(async move {
            let delay = cleanup_delay();
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            // Limit active requests without blocking the callback or occupying a slot during the delay.
            static CLEANUPS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(64);
            let Ok(_permit) = CLEANUPS.acquire().await else {
                tracing::warn!("validation container cleanup admission closed");
                return;
            };
            if manager.cleanup_validation(&name).await.is_err() {
                tracing::warn!("failed to clean up validation container");
            }
        });
    }
    Ok(json!({"status":"success","message":"Validation status updated"}))
}

fn failed(id: &str, failure: SubmissionFailure) -> (Value, Value) {
    let (message, error) = match failure {
        SubmissionFailure::Timeout => {
            return (
                json!({"status":"submitted","message":"Validation submission timed out, but task may still be running. Please continue polling.",
                "validationId":id,"validationTaskId":null,"valid":null,"checks":null,
                "errors":["Validation submission timed out; continue polling"]}),
                json!({"status":"submitted","stage":"Submission timed out, validation may still be running",
                "progress":15,"error_message":"Submission request timed out. Validation may still be in progress; continue polling status."}),
            );
        }
        SubmissionFailure::Rejected(text) => (
            format!("Failed to submit validation task: {text}"),
            format!("Executor manager error: {text}"),
        ),
        SubmissionFailure::Connection(text) => (
            format!("Failed to connect to executor manager: {text}"),
            format!("Connection error: {text}"),
        ),
        SubmissionFailure::Invalid(text) => (format!("Validation error: {text}"), text),
    };
    (
        json!({"status":"error","message":message,"validationId":id,"validationTaskId":null,
        "valid":false,"checks":null,"errors":[error]}),
        json!({"status":"completed","stage":"Error","progress":100,"valid":false,"error_message":message}),
    )
}

fn submission_timeout() -> Duration {
    std::env::var("VALIDATION_SUBMIT_TIMEOUT_SECONDS")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .and_then(|seconds| Duration::try_from_secs_f64(seconds).ok())
        .unwrap_or(Duration::from_secs(90))
}

fn submitted(id: &str, mut result: Value) -> Result<Value, SubmissionFailure> {
    validate(
        &mut result,
        &[
            defaulted("status", Text),
            defaulted("message", Text),
            optional("validation_task_id", Integer),
            optional("valid", Boolean),
            optional("errors", List(&Text)),
        ],
    )
    .map_err(|_| SubmissionFailure::Invalid("Invalid submission response".into()))?;
    let fields = result
        .as_object_mut()
        .ok_or_else(|| SubmissionFailure::Invalid("Invalid submission response".into()))?;
    Ok(json!({
        "status":fields.remove("status").unwrap_or_else(||json!("error")),
        "message":fields.remove("message").unwrap_or_else(||json!("")),
        "validationId":id,"validationTaskId":fields.remove("validation_task_id"),
        "valid":fields.remove("valid"),"checks":null,"errors":fields.remove("errors")
    }))
}

#[brz_http_server::post("/api/shells/validate-image")]
async fn validate_image(
    #[inject(state)] state: &ResourceReadinessState,
    #[auth] user: SessionUser,
    body: &[u8],
) -> Result<Value, FastApiError> {
    let mut body = required_json(body)?;
    validate(
        &mut body,
        &[
            required("image", Text),
            required("shellType", Text),
            optional("shellName", Text),
        ],
    )?;
    if body["shellType"] == "Dify" {
        return Ok(
            json!({"status":"skipped","message":"Dify is an external_api type and doesn't require image validation",
            "validationId":null,"validationTaskId":null,"valid":true,"checks":[],"errors":[]}),
        );
    }
    let id = uuid4_hex()?;
    let mut record = initial(&id);
    record["image"] = body["image"].clone();
    record["shell_type"] = body["shellType"].clone();
    save(state.redis.as_ref(), &id, record).await;
    let payload = json!({"image":body["image"],"shell_type":body["shellType"],"user_name":user.user_name,
        "shell_name":body["shellName"].as_str().unwrap_or_default(),"validation_id":id});
    match state
        .executor_manager
        .validate_image(&payload, submission_timeout())
        .await
        .and_then(|result| submitted(&id, result))
    {
        Ok(response) => Ok(response),
        Err(failure) => {
            let (response, patch) = failed(&id, failure);
            let _ = update(state.redis.as_ref(), &id, patch).await;
            Ok(response)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::redis_lease::RedisLease;

    #[tokio::test]
    async fn callbacks_merge_partial_fields_and_only_clean_up_successful_executors() {
        let writer = RedisLease::start().await;
        let stale_reader = RedisLease::start().await;
        let redis = RedisService::noshard(&writer.address, [&stale_reader.address])
            .await
            .unwrap();
        let (patch, name) = callback(json!({"status":"running_checks","progress":"80",
            "checks":[{"name":"node","status":"pass","extra":"ignored"}],
            "errors":["old"],"executor_name":"agent","valid":false}))
        .unwrap();
        assert!(name.is_none());
        update(Some(&redis), "v", patch).await.unwrap();
        assert!(redis.get::<_, String>(key("v")).await.unwrap().is_none());
        let (patch, name) = callback(json!({"status":"completed","valid":"true",
            "checks":[],"errors":[],"executor_name":"agent","errorMessage":"ok"}))
        .unwrap();
        assert_eq!(name.as_deref(), Some("agent"));
        update(Some(&redis), "v", patch).await.unwrap();
        let primary = RedisService::single(&writer.address).await.unwrap();
        let record = read(Some(&primary), "v").await.unwrap().unwrap();
        assert_eq!(record["progress"], 80);
        assert_eq!(record["valid"], true);
        assert_eq!(
            record["checks"],
            json!([{"name":"node","status":"pass","version":null,"message":null}])
        );
        assert_eq!(record["errors"], json!([]));
        assert_eq!(record["error_message"], "ok");
        assert!(record.get("executor_name").is_none());
    }

    #[test]
    fn failed_submission_distinguishes_timeout_from_rejection() {
        let (response, patch) = failed("v", SubmissionFailure::Timeout);
        assert_eq!(response["status"], "submitted");
        assert!(response["valid"].is_null());
        assert_eq!(patch["progress"], 15);
        let (response, patch) = failed("v", SubmissionFailure::Rejected("bad image".to_owned()));
        assert_eq!(
            response["errors"],
            json!(["Executor manager error: bad image"])
        );
        assert_eq!(patch["status"], "completed");
        assert_eq!(patch["valid"], false);
        assert_eq!(patch["progress"], 100);
    }
}
