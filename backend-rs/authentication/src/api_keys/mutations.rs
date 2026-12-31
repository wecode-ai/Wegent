// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::{
    API_KEY_SELECT, APIKeyItem, APIKeyRow, FastApiError, MysqlService, SessionUser,
    pydantic_datetime,
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlTransaction;
use serde_json::Value;
use wegent_identity::personal_key::{self, parse_create_request as parse_body};

#[derive(serde::Serialize)]
struct CreatedKey {
    #[serde(flatten)]
    item: APIKeyItem,
    key: String,
}

#[brz_http_server::post("/api/api-keys")]
async fn create_api_key(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: wegent_identity::auth::DirectAccountSession,
    body: Value,
) -> Result<Response, FastApiError> {
    let (name, description) = parse_body(&body)?;
    let key = personal_key::generate();
    let row = personal_key::insert(mysql, user.0.id, &key, name, description)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    let item = APIKeyItem {
        id: row.id,
        name: row.name,
        key_prefix: row.key_prefix,
        description: row.description,
        expires_at: pydantic_datetime(row.expires_at),
        last_used_at: pydantic_datetime(row.last_used_at),
        created_at: pydantic_datetime(row.created_at),
        is_active: row.is_active != 0,
    };
    let bytes =
        serde_json::to_vec(&CreatedKey { item, key }).map_err(|_| FastApiError::unhandled())?;
    Ok(Response::owned_bytes(StatusCode::CREATED, bytes).content_type("application/json"))
}

#[brz_http_server::delete("/api/api-keys/:key_id")]
async fn delete_api_key(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    key_id: i64,
) -> Result<Response, FastApiError> {
    let user_id = user.0.id;
    let deleted=mysql.with_transaction(async |tx|{
        let select=API_KEY_SELECT;
        let row:Option<APIKeyRow>=tx.fetch_optional(format!("{select} WHERE api_keys.id = {key_id} AND api_keys.user_id = {user_id} AND api_keys.key_type = 'personal' LIMIT 1"),()).await?;
        let Some(row)=row else{return Ok(false)};
        tx.execute(format!("DELETE FROM api_keys WHERE api_keys.id = {}",row.id),()).await?;
        Ok(true)
    }).await.map_err(|_|FastApiError::unhandled())?;
    if !deleted {
        return Err(FastApiError::not_found("API key not found"));
    }
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn personal_key_request_preserves_unicode_and_optional_description() {
        let name = "测".repeat(100);
        let body = json!({"name":name,"description":null});
        assert_eq!(parse_body(&body).unwrap(), (name.as_str(), ""));
        assert!(parse_body(&json!({"name":"","description":"x".repeat(501)})).is_err());
        assert!(parse_body(&json!({"name":"a".repeat(101)})).is_err());
    }
}
