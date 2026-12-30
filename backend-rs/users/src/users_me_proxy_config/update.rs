// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Save a per-user proxy, preserving other fields in the existing Kind.
use super::*;
use crate::json_compat::python_json_value;
use brz_http_server::StatusCode;
use brz_mysql::MysqlService;
use brz_mysql::{MysqlError, MysqlTransaction};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wegent_backend_persistence::sql_support::quote_sql_literal as quote;

#[derive(Deserialize)]
struct ProxyRequest {
    #[serde(default)]
    proxy_url: String,
}

#[derive(FromMysqlRow)]
struct Existing {
    kinds_id: i32,
    kinds_json: Json<Value>,
}

fn validate(url: &str) -> Result<&str, &'static str> {
    let url = url.trim();
    if url.is_empty() {
        return Ok(url);
    }
    if url.len() > 2048 {
        return Err("proxy_url is too large");
    }
    if url.chars().any(char::is_whitespace) {
        return Err("proxy_url must not contain whitespace");
    }
    if !matches!(
        split_scheme(url).0.to_ascii_lowercase().as_str(),
        "http" | "https" | "socks5"
    ) {
        return Err("proxy_url scheme must be http, https, or socks5");
    }
    let missing = "proxy_url must include host and port";
    let parsed = parse_proxy_url(url).ok_or(missing)?;
    let authority = host_after_userinfo(parsed.netloc);
    let (host, port) = split_host_port(authority);
    if host.contains(':') && !authority.starts_with('[') {
        return Err("proxy_url port is invalid");
    }
    let port = port.ok_or(missing)?;
    if !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err("proxy_url port is invalid");
    }
    if port
        .parse::<u16>()
        .map_err(|_| "proxy_url port is invalid")?
        == 0
        || host.is_empty()
    {
        return Err(missing);
    }
    Ok(url)
}

fn failure() -> MysqlError {
    MysqlError::InvalidQuery {
        reason: "proxy-config persistence failed".into(),
    }
}

fn credential(url: &str, key: &[u8], iv: &[u8], now: &str) -> MysqlResult<Value> {
    let encrypted = wegent_crypto::encrypt_cbc(key, iv, url.as_bytes()).map_err(|_| failure())?;
    Ok(json!({
        "encryptedUrl": STANDARD.encode(encrypted),
        "sha256": format!("{:x}", Sha256::digest(url.as_bytes())),
        "updatedAt": now,
    }))
}

fn iso(t: chrono::DateTime<chrono::Utc>) -> String {
    let precision = if t.timestamp_subsec_micros() == 0 {
        chrono::SecondsFormat::Secs
    } else {
        chrono::SecondsFormat::Micros
    };
    t.to_rfc3339_opts(precision, false)
}

async fn save(
    tx: &mut impl MysqlTransaction,
    user_id: i32,
    url: &str,
) -> MysqlResult<UserProxyConfigResponse> {
    let row: Option<Existing> = tx.fetch_optional(proxy_query(user_id), ()).await?;
    let (id, mut data) = if let Some(row) = row {
        (row.kinds_id, row.kinds_json.0)
    } else {
        let created = chrono::Utc::now();
        let data = json!({
            "apiVersion": "agent.wecode.io/v1",
            "kind": USER_PROXY_CONFIG_KIND,
            "metadata": {
                "name": USER_PROXY_CONFIG_NAME,
                "namespace": USER_RUNTIME_CONFIG_NAMESPACE,
            },
            "spec": {"updatedAt": iso(created)},
        });
        let insert = tx
            .execute(
                format!("INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES ({user_id}, {}, {}, {}, {}, 1, now(), now())",
                    quote(USER_PROXY_CONFIG_KIND),
                    quote(USER_PROXY_CONFIG_NAME),
                    quote(USER_RUNTIME_CONFIG_NAMESPACE),
                    quote(&python_json_value(&data)),
                ),
                (),
            )
            .await?;
        (
            i32::try_from(insert.last_insert_id).map_err(|_| failure())?,
            data,
        )
    };
    let now = iso(chrono::Utc::now());
    let spec = data
        .as_object_mut()
        .ok_or_else(failure)?
        .entry("spec")
        .or_insert_with(|| json!({}));
    if spec.is_null() {
        *spec = json!({})
    }
    let spec = spec.as_object_mut().ok_or_else(failure)?;
    if url.is_empty() {
        spec.remove("proxy");
    } else {
        let (key, iv) = crypto_material().map_err(|_| failure())?;
        spec.insert(
            "proxy".into(),
            credential(url, key.as_bytes(), iv.as_bytes(), &now)?,
        );
    }
    spec.insert("updatedAt".into(), Value::String(now.clone()));
    let result = tx
        .execute(
            format!(
                "UPDATE kinds SET json={}, updated_at=now() WHERE kinds.id = {id}",
                quote(&python_json_value(&data))
            ),
            (),
        )
        .await?;
    if result.rows_affected != 1 {
        return Err(failure());
    }
    Ok(masked_response(
        url,
        (!url.is_empty()).then(|| now.clone()),
        Some(now),
    ))
}

#[brz_http_server::put("/api/users/me/proxy-config")]
async fn update_user_proxy_config(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] user: SessionUser,
    body: ProxyRequest,
) -> Result<UserProxyConfigResponse, FastApiError> {
    let url =
        validate(&body.proxy_url).map_err(|m| FastApiError::detail(StatusCode::BAD_REQUEST, m))?;
    mysql
        .with_transaction(async |tx| save(tx, user.0.id, url).await)
        .await
        .map_err(|error| {
            let cause = match &error {
                MysqlError::Decode { column, .. } => column.as_str(),
                MysqlError::InvalidQuery { .. } => "configuration or document",
                _ => "database",
            };
            tracing::error!(user_id = user.0.id, cause, "user proxy-config save failed");
            FastApiError::unhandled()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn clears_existing_proxy_with_signed_kind_id() {
        use wegent_backend_test_support::mysql_rows::{MysqlRows, Value as Cell};
        let db = MysqlRows::start_results_with_text_updates(|sql| {
            if sql.starts_with("UPDATE ") {
                return (vec![], vec![]);
            }
            let row = vec![
                ("kinds_id", Cell::I32(42)),
                (
                    "kinds_json",
                    Cell::Text(r#"{"spec":{"proxy":{"encryptedUrl":"stored"}}}"#.into()),
                ),
            ];
            (row.clone(), vec![row])
        })
        .await;
        let response = db
            .mysql
            .with_transaction(async |tx| save(tx, 1, "").await)
            .await
            .unwrap();
        assert!(!response.configured);
        assert!(response.proxy_updated_at.is_none());
        assert!(response.updated_at.is_some());
    }

    #[test]
    fn validates_explicit_ports_including_scheme_defaults() {
        assert_eq!(validate("  "), Ok(""));
        assert_eq!(validate(" https://host:443 "), Ok("https://host:443"));
        assert!(validate("socks5://[::1]:1080").is_ok());
        for bad in [
            "https://host",
            "http://:90",
            "http://host:0",
            "http://host:65536",
            "ftp://host:9",
            "http://a b:3",
        ] {
            assert!(validate(bad).is_err());
        }
    }

    #[test]
    fn credential_keeps_only_ciphertext_and_metadata() {
        let url = "http://demo:example@host:8080";
        let key = [1; 32];
        let iv = [2; 16];
        let value = credential(url, &key, &iv, "now").unwrap();
        assert!(!value.to_string().contains("example"));
        assert_eq!(value["sha256"].as_str().unwrap().len(), 64);
        assert_eq!(value["updatedAt"], "now");
        let plain = decrypt_sensitive_data(&key, &iv, value["encryptedUrl"].as_str().unwrap());
        assert_eq!(plain, url);
        assert_eq!(mask_proxy_url(&plain), "http://***:***@host:8080");
    }
}
