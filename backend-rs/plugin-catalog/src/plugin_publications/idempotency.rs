// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Durable bindings shared with Legacy during the publication migration.
use crate::{
    http_compat::FastApiError,
    plugin_release_publish::artifact::write_canonical,
    transaction_outcome::{self, Completion},
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlError, MysqlTransaction};
use serde_json::{Value, json};

pub(super) fn key(header: Option<&str>) -> Result<&str, FastApiError> {
    let location = ["header", "Idempotency-Key"];
    let Some(raw) = header else {
        return Err(FastApiError::request_validation([json!({
            "type":"missing","loc":location,"msg":"Field required","input":null
        })]));
    };
    let length = raw.chars().count();
    if !(8..=200).contains(&length) {
        let (kind, message, context) = if length < 8 {
            (
                "string_too_short",
                "String should have at least 8 characters",
                json!({"min_length":8}),
            )
        } else {
            (
                "string_too_long",
                "String should have at most 200 characters",
                json!({"max_length":200}),
            )
        };
        return Err(FastApiError::request_validation([json!({
            "type":kind,"loc":location,"msg":message,"input":raw,"ctx":context
        })]));
    }
    let normalized = raw.trim();
    if normalized.len() < 8
        || !normalized
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid Idempotency-Key",
        ));
    }
    Ok(normalized)
}

#[derive(FromMysqlRow)]
struct Binding {
    id: i64,
    resource_key: String,
    request_sha256: String,
    status: String,
    response_json: Json<Value>,
}

enum Claim {
    Run(i64),
    Replay(Value),
}

fn database_error(error: MysqlError) -> FastApiError {
    tracing::error!(%error,"Publication idempotency operation failed");
    FastApiError::internal()
}

impl Binding {
    fn reuse(self, resource: &str, digest: &str) -> Result<Claim, FastApiError> {
        if self.resource_key != resource || self.request_sha256 != digest {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "Idempotency-Key is already bound to another request",
            ));
        }
        match self.status.as_str() {
            "completed" => Ok(Claim::Replay(self.response_json.0)),
            "processing" => Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "A request with this Idempotency-Key is still processing",
            )),
            _ => Ok(Claim::Run(self.id)),
        }
    }
}

async fn claim<M: Mysql>(
    mysql: &M,
    user: i32,
    operation: &str,
    key: &str,
    resource: &str,
    digest: &str,
) -> Result<Claim, FastApiError> {
    // The unique constraint arbitrates concurrent first use without a gap lock.
    const INSERT: &str = "INSERT INTO plugin_publication_idempotency \
        (principal_type, principal_id, operation, idempotency_key, resource_key, \
         request_sha256, status, response_json, created_at, updated_at) \
        VALUES ('user', ?, ?, ?, ?, ?, 'processing', '{}', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))";
    match mysql
        .execute(INSERT, (user, operation, key, resource, digest))
        .await
    {
        Ok(result) => return Ok(Claim::Run(result.last_insert_id as i64)),
        Err(e) if e.is_duplicate_key() => {}
        Err(e) => return Err(database_error(e)),
    }
    const LOCK: &str = "SELECT id, resource_key, request_sha256, status, response_json \
        FROM plugin_publication_idempotency WHERE principal_type='user' AND principal_id=? \
        AND operation=? AND idempotency_key=? FOR UPDATE";
    const RECLAIM: &str = "UPDATE plugin_publication_idempotency SET status='processing', \
        response_json='{}', updated_at=UTC_TIMESTAMP(6) WHERE id=?";
    transaction_outcome::run(
        mysql,
        async |tx| {
            let row: Binding = tx
                .fetch_one(LOCK, (user, operation, key))
                .await
                .map_err(database_error)?;
            let claim = row.reuse(resource, digest)?;
            if let Claim::Run(id) = claim {
                tx.execute(RECLAIM, (id,)).await.map_err(database_error)?;
            }
            Ok(Completion::Commit(claim))
        },
        FastApiError::internal,
    )
    .await
}

/// Legacy sorts the envelope and all nested keys. Borrow the normalized payload
/// directly so that the risk declaration is not copied into a second JSON tree.
fn request_digest(resource: &str, payload: &Value) -> String {
    let mut canonical = String::from("{\"payload\":");
    write_canonical(payload, &mut canonical);
    canonical.push_str(",\"resourceKey\":");
    canonical.push_str(&serde_json::to_string(resource).expect("strings always serialize"));
    canonical.push('}');
    wegent_storage::s3_signing::hex_sha256(canonical.as_bytes())
}

pub(super) async fn execute<M: Mysql, F: Future<Output = Result<Value, FastApiError>>>(
    mysql: &M,
    user: i32,
    operation: &str,
    key: &str,
    resource: &str,
    payload: &Value,
    action: impl FnOnce() -> F,
) -> Result<Value, FastApiError> {
    let digest = request_digest(resource, payload);
    let id = match claim(mysql, user, operation, key, resource, &digest).await? {
        Claim::Run(id) => id,
        Claim::Replay(value) => return Ok(value),
    };
    let result = action().await;
    let (status, response) = match &result {
        Ok(value) => ("completed", value),
        Err(_) => ("failed", &json!({})),
    };
    let update = mysql
        .execute(
            "UPDATE plugin_publication_idempotency SET status=?, response_json=?, \
         updated_at=UTC_TIMESTAMP(6) WHERE id=?",
            (status, Json(response), id),
        )
        .await
        .map_err(database_error);
    let value = result?;
    if update?.rows_affected == 0 {
        return Err(FastApiError::detail(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Publication idempotency binding was lost",
        ));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuses_legacy_complete_binding() {
        let resource = "request:1:revision:2";
        let binding = Binding {
            id: 1,
            resource_key: resource.into(),
            request_sha256: "68a50558c76ede2ef62e392977b99928a24f8763f889d32c43ee8dd8b435b9f7"
                .into(),
            status: "completed".into(),
            response_json: Json(json!({"id":1})),
        };
        let result = binding.reuse(resource, &request_digest(resource, &json!({})));
        assert!(matches!(result, Ok(Claim::Replay(value)) if value["id"] == 1));
    }

    #[test]
    fn accepts_only_normalized_legacy_keys() {
        assert_eq!(key(Some("  A_b.c-:1  ")).unwrap(), "A_b.c-:1");
        for invalid in [
            None,
            Some("1234567 "),
            Some("1234567/"),
            Some(&"a".repeat(201)),
        ] {
            assert_eq!(
                key(invalid).unwrap_err().status(),
                StatusCode::UNPROCESSABLE_ENTITY
            );
        }
    }
}
