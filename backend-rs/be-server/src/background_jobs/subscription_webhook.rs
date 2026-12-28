// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Public webhook trigger sharing the durable creation and dispatch path.
use super::{
    model::{self, Execution, Subscription},
    schedule,
};
use crate::background_jobs::BackgroundJobsClient;
use crate::{
    http_compat::FastApiError,
    transaction_outcome::{self, Completion},
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlService;
use brz_mysql::MysqlTransaction;
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;

fn verify(secret: &str, header: Option<&str>, body: &[u8]) -> Result<(), FastApiError> {
    if secret.is_empty() {
        return Ok(());
    }
    let signature = header.filter(|s| !s.is_empty()).ok_or_else(|| {
        FastApiError::detail(
            StatusCode::UNAUTHORIZED,
            "Missing X-Webhook-Signature header",
        )
    })?;
    let digest = signature.strip_prefix("sha256=").ok_or_else(|| {
        FastApiError::detail(
            StatusCode::UNAUTHORIZED,
            "Invalid signature format. Expected: sha256=<hex_digest>",
        )
    })?;
    let invalid = || FastApiError::detail(StatusCode::UNAUTHORIZED, "Invalid signature");
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(invalid());
    }
    let mut bytes = [0; 32];
    for (i, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&digest[i * 2..i * 2 + 2], 16).map_err(|_| invalid())?;
    }
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| FastApiError::unhandled())?;
    mac.update(body);
    mac.verify_slice(&bytes).map_err(|_| invalid())
}

pub(super) fn substitute(prompt: String, payload: &Value) -> String {
    if !prompt.contains("{{webhook_data}}") {
        return prompt;
    }
    let text = match payload {
        Value::Null => "None".to_owned(),
        Value::Bool(true) => "True".to_owned(),
        Value::Bool(false) => "False".to_owned(),
        Value::String(s) => s.to_owned(),
        _ => wegent_python_compat::py_json::python_dumps_utf8(payload),
    };
    prompt.replace("{{webhook_data}}", &text)
}

fn internal<E: std::fmt::Display>(e: E) -> FastApiError {
    tracing::error!(%e,"subscription dispatch failed");
    FastApiError::unhandled()
}

async fn lookup(tx: &mut impl MysqlTransaction, token: &str) -> Result<Subscription, FastApiError> {
    let rows: Vec<Subscription> = tx
        .fetch_all(
            format!(
                "SELECT {} FROM kinds WHERE kinds.kind = 'Subscription' AND kinds.is_active = true",
                model::kind_projection()
            ),
            (),
        )
        .await
        .map_err(internal)?;
    rows.into_iter()
        .find(|sub| {
            let data = &sub.json.0["_internal"];
            data["webhook_token"].as_str() == Some(token)
                && data.get("enabled").is_none_or(|v| v == true)
                && model::code_wiki_id(sub).is_none()
        })
        .ok_or_else(|| FastApiError::not_found("Subscription not found or disabled"))
}

#[brz_http_server::post("/api/subscriptions/webhook/*webhook_token", access = public)]
async fn trigger(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(background_jobs)] background_jobs: &BackgroundJobsClient,
    webhook_token: String,
    #[header("x-webhook-signature")] signature: Option<&str>,
    #[header("origin")] origin: Option<&str>,
    body: &[u8],
) -> Result<Response, FastApiError> {
    // A tail has lower registry priority than /:subscription_id/trigger.
    // Keep the public webhook limited to a single token segment.
    if webhook_token.is_empty() || webhook_token.contains('/') {
        return Err(FastApiError::not_found("Not Found"));
    }
    let (id, sub_id) = transaction_outcome::run(
        mysql,
        async |tx| {
            let first = lookup(tx, &webhook_token).await?;
            let secret = first.json.0["_internal"]["webhook_secret"]
                .as_str()
                .unwrap_or_default();
            verify(secret, signature, body)?;
            let payload = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
            let sub = lookup(tx, &webhook_token).await?;
            if first.id != sub.id
                || first.json.0["_internal"]["webhook_secret"]
                    != sub.json.0["_internal"]["webhook_secret"]
            {
                return Err(FastApiError::detail(
                    StatusCode::UNAUTHORIZED,
                    "Invalid signature",
                ));
            }
            let id = schedule::create_execution(tx, &sub, schedule::Trigger::Webhook(&payload))
                .await
                .map_err(internal)?;
            Ok(Completion::Commit((id, sub.id)))
        },
        FastApiError::unhandled,
    )
    .await?;
    dispatch_created(mysql, background_jobs, id, sub_id, "webhook", origin).await
}

fn allow_manual(document: &Value) -> Result<(), FastApiError> {
    if document["spec"]["codeWikiRef"]["id"]
        .as_u64()
        .is_some_and(|id| id > 0)
    {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Code Wiki scheduled updates must be managed from the Code Wiki",
        ));
    }
    Ok(())
}

#[brz_http_server::post("/api/subscriptions/:subscription_id/trigger")]
async fn manual_trigger(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(background_jobs)] background_jobs: &BackgroundJobsClient,
    #[auth] user: crate::auth::SessionUser,
    subscription_id: i64,
    #[header("origin")] origin: Option<&str>,
) -> Result<Response, FastApiError> {
    let sql = format!(
        "SELECT {} FROM kinds WHERE kinds.id = {subscription_id} AND kinds.user_id = {} AND kinds.kind = 'Subscription' AND kinds.is_active = true LIMIT 1",
        model::kind_projection(),
        user.0.id
    );
    let id = transaction_outcome::run(
        mysql,
        async |tx| {
            let sub: Subscription = tx
                .fetch_optional(sql.as_str(), ())
                .await
                .map_err(internal)?
                .ok_or_else(|| FastApiError::not_found("Subscription not found"))?;
            allow_manual(&sub.json.0)?;
            let id = schedule::create_execution(tx, &sub, schedule::Trigger::Manual)
                .await
                .map_err(internal)?;
            Ok(Completion::Commit(id))
        },
        FastApiError::unhandled,
    )
    .await?;
    dispatch_created(
        mysql,
        background_jobs,
        id,
        subscription_id,
        "manual",
        origin,
    )
    .await
}

#[test]
fn manual_trigger_excludes_wiki_schedules() {
    assert!(allow_manual(&json!({"spec":{"codeWikiRef":{"id":42}}})).is_err());
    assert!(allow_manual(&json!({"spec":{}})).is_ok());
    assert!(allow_manual(&json!({"spec":{"codeWikiRef":{"id":0}}})).is_ok());
}

async fn dispatch_created(
    mysql: &MysqlService,
    background_jobs: &BackgroundJobsClient,
    id: i64,
    sub_id: i64,
    trigger_type: &str,
    origin: Option<&str>,
) -> Result<Response, FastApiError> {
    // Refresh on the writer so a lagging read replica cannot lose a new trigger.
    let (exec, sub) = mysql
        .with_transaction(async |tx| {
            let exec: Execution = tx
                .fetch_one(model::execution_refresh().replace('?', &id.to_string()), ())
                .await?;
            let sub: Subscription = tx
                .fetch_one(
                    model::kind_by_id_statement().replace('?', &sub_id.to_string()),
                    (),
                )
                .await?;
            Ok((exec, sub))
        })
        .await
        .map_err(internal)?;
    schedule::dispatch(background_jobs, &sub, id)
        .await
        .map_err(internal)?;
    let spec = &sub.json.0["spec"];
    let data = json!({
        "subscription_id":sub_id,"trigger_type":trigger_type,"trigger_reason":exec.trigger_reason,
        "prompt":exec.prompt,"id":id,"user_id":exec.user_id,"task_id":exec.task_id,
        "status":exec.status,"result_summary":exec.result_summary,"error_message":exec.error_message,
        "retry_attempt":0,"started_at":model::iso(exec.started_at),"completed_at":model::iso(exec.completed_at),
        "created_at":model::iso(exec.created_at),"updated_at":model::iso(exec.updated_at),
        "subscription_name":sub.name,"subscription_display_name":spec["displayName"],"team_name":null,
        "task_type":spec["taskType"].as_str().unwrap_or("collection"),"can_delete":false,
        "prompt_truncated":false,"result_summary_truncated":false
    });
    Ok(wegent_http_compat::source_cors(
        Response::owned_bytes(StatusCode::OK, serde_json::to_vec(&data).map_err(internal)?)
            .content_type("application/json"),
        origin,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn authenticates_raw_bytes_before_decoding() {
        let header =
            Some("sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
        assert!(
            verify(
                "key",
                header,
                b"The quick brown fox jumps over the lazy dog"
            )
            .is_ok()
        );
        assert!(
            verify(
                "key",
                header,
                b"The quick brown fox jumps over the lazy dog "
            )
            .is_err()
        );
        assert!(verify("key", None, b"").is_err());
        assert!(verify("", None, b"").is_ok());
    }
    #[test]
    fn prompt_uses_python_json_spacing() {
        assert_eq!(
            substitute(
                "body: {{webhook_data}}".into(),
                &json!({"title":"你好","ok":false})
            ),
            r#"body: {"title": "你好", "ok": false}"#
        );
    }
}
