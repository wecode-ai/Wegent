// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared request validation and storage for personal, device and service API keys.
use crate::auth::AdminUser;
use crate::{flexible_auth::hex_sha256, sql_support::quote_sql_literal};
use brz_mysql::{FromMysqlRow, Mysql, MysqlError, MysqlResult, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use wegent_http_compat::FastApiError;

pub fn parse_create_request(body: &Value) -> Result<(&str, &str), FastApiError> {
    let Some(obj) = body.as_object() else {
        return Err(FastApiError::request_validation(
            json!([{"type":"model_attributes_type","loc":["body"],"msg":"Input should be a valid dictionary or object to extract fields from","input":body}]),
        ));
    };
    let mut errors = Vec::new();
    for (field, max) in [("name", 100), ("description", 500)] {
        let value = obj.get(field);
        let loc = ["body", field];
        match value {
            None|Some(Value::Null) if field=="description"=>{},
            None=>errors.push(json!({"type":"missing","loc":loc,"msg":"Field required","input":body})),
            Some(Value::String(s)) if field=="name" && s.is_empty()=>errors.push(json!({"type":"string_too_short","loc":loc,"msg":"String should have at least 1 character","input":s,"ctx":{"min_length":1}})),
            Some(Value::String(s)) if s.chars().count()>max=>errors.push(json!({"type":"string_too_long","loc":loc,"msg":format!("String should have at most {max} characters"),"input":s,"ctx":{"max_length":max}})),
            Some(Value::String(_))=>{},
            Some(v)=>errors.push(json!({"type":"string_type","loc":loc,"msg":"Input should be a valid string","input":v})),
        }
    }
    if !errors.is_empty() {
        return Err(FastApiError::request_validation(errors));
    }
    Ok((
        body["name"].as_str().unwrap_or_default(),
        body["description"].as_str().unwrap_or_default(),
    ))
}

#[derive(FromMysqlRow)]
pub struct PersonalKey {
    pub id: i32,
    pub name: String,
    pub key_prefix: String,
    pub description: Option<String>,
    pub expires_at: NaiveDateTime,
    pub last_used_at: NaiveDateTime,
    pub created_at: NaiveDateTime,
    pub is_active: i8,
}

pub fn generate() -> String {
    format!("wg-{}", crate::random_token_urlsafe(32))
}

#[derive(Clone, Copy)]
enum KeyOwner<'a> {
    Personal(i32),
    Service(&'a AdminUser),
}

fn insert_statement(
    owner: KeyOwner<'_>,
    key: &str,
    name: &str,
    description: &str,
) -> MysqlResult<String> {
    let (user_id, kind) = match owner {
        KeyOwner::Personal(id) => (id, "personal"),
        KeyOwner::Service(admin) => (admin.0.id, "service"),
    };
    let random = key
        .strip_prefix("wg-")
        .filter(|r| {
            r.len() == 43
                && r.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .ok_or_else(|| MysqlError::InvalidQuery {
            reason: "Invalid generated API key".into(),
        })?;
    let hash = hex_sha256(key.as_bytes());
    let prefix = &random[..8];
    let name = quote_sql_literal(name);
    let description = quote_sql_literal(description);
    Ok(format!(
        "INSERT INTO api_keys (user_id, key_hash, key_prefix, name, key_type, description, expires_at, last_used_at, is_active, created_at, updated_at) VALUES ({user_id}, '{hash}', 'wg-{prefix}...', {name}, '{kind}', {description}, '9999-12-31 23:59:59', now(), 1, now(), now())"
    ))
}

/// Commit before refreshing the DB-generated timestamps. The raw secret never enters SQL.
pub async fn insert(
    mysql: &impl Mysql,
    user_id: i32,
    key: &str,
    name: &str,
    description: &str,
) -> MysqlResult<PersonalKey> {
    insert_for(mysql, KeyOwner::Personal(user_id), key, name, description).await
}

/// Generate an administrator-created service key only after the request is validated.
/// The creator comes from the authenticated principal, never from the request body.
pub async fn create_service(
    mysql: &impl Mysql,
    admin: &AdminUser,
    name: &str,
    description: &str,
) -> Result<(PersonalKey, String), FastApiError> {
    let key = generate();
    let row = insert_for(mysql, KeyOwner::Service(admin), &key, name, description)
        .await
        .map_err(|_| FastApiError::unhandled())?;
    Ok((row, key))
}

async fn insert_for(
    mysql: &impl Mysql,
    owner: KeyOwner<'_>,
    key: &str,
    name: &str,
    description: &str,
) -> MysqlResult<PersonalKey> {
    let sql = insert_statement(owner, key, name, description)?;
    let id = mysql
        .with_transaction(async |tx| Ok(tx.execute(sql.as_str(), ()).await?.last_insert_id))
        .await?;
    mysql
        .fetch_optional(format!("{REFRESH_SELECT} WHERE api_keys.id = {id}"), ())
        .await?
        .ok_or_else(|| MysqlError::InvalidQuery {
            reason: "Created API key not found".into(),
        })
}

/// SQLAlchemy refreshes an already authorized key by primary key without labels.
pub const REFRESH_SELECT: &str = "SELECT api_keys.id, api_keys.user_id, api_keys.key_hash, api_keys.key_prefix, api_keys.name, api_keys.key_type, api_keys.description, api_keys.expires_at, api_keys.last_used_at, api_keys.is_active, api_keys.created_at, api_keys.updated_at FROM api_keys";

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn personal_key_storage_keeps_only_hash_and_masked_prefix() {
        let raw = generate();
        let sql = insert_statement(KeyOwner::Personal(5), &raw, "test", "").unwrap();
        assert!(!sql.contains(&raw));
        assert!(sql.contains(&hex_sha256(raw.as_bytes())));
        assert!(sql.contains(&format!("{}...", &raw[..11])));
        assert!(insert_statement(KeyOwner::Personal(5), "wg-", "test", "").is_err());
    }
}
