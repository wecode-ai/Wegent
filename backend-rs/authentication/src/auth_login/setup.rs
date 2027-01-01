//! First-run administrator password setup.
use super::{
    AuthConfig, FastApiError, MysqlService, Token, password_token, required_string,
    validation_error,
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, Mysql, MysqlTransaction};
use serde_json::{Value, json};

#[derive(FromMysqlRow)]
struct Marker {
    config_value: Json<Value>,
}

#[derive(FromMysqlRow)]
struct Admin {
    id: i32,
    user_name: String,
}

const MARKER: &str =
    "SELECT config_value FROM system_configs WHERE config_key='admin_password_initialized'";

fn pending(marker: Option<Marker>) -> bool {
    marker.is_some_and(|row| row.config_value.0.get("completed") == Some(&Value::Bool(false)))
}

fn password(body: &Value) -> Result<String, FastApiError> {
    let object = body.as_object().ok_or_else(|| {
        validation_error(vec![json!({
            "type":"model_attributes_type","loc":["body"],
            "msg":"Input should be a valid dictionary or object to extract fields from","input":body
        })])
    })?;
    let mut errors = Vec::new();
    let value =
        required_string(object, "password", &mut errors).ok_or_else(|| validation_error(errors))?;
    if value.chars().nth(5).is_none() {
        return Err(validation_error(vec![json!({
            "type":"string_too_short","loc":["body","password"],
            "msg":"String should have at least 6 characters","input":value,"ctx":{"min_length":6}
        })]));
    }
    Ok(value)
}

fn initialized() -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, "Admin password already initialized")
}

#[brz_http_server::post("/api/auth/admin-password/setup", access = public)]
async fn setup_admin_password(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(auth_config)] auth: &AuthConfig,
    body: Value,
) -> Result<Token, FastApiError> {
    let value = password(&body)?;
    // Serialize local contenders before hashing. The row lock protects other instances.
    static SETUP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SETUP.lock().await;
    // Avoid bcrypt on closed installations and never hold row locks during hashing.
    if !pending(
        mysql
            .fetch_optional(MARKER, ())
            .await
            .map_err(|_| FastApiError::internal())?,
    ) {
        return Err(initialized());
    }
    let hash = tokio::task::spawn_blocking(move || bcrypt::hash(value, bcrypt::DEFAULT_COST))
        .await
        .map_err(|_| FastApiError::internal())?
        .map_err(|_| FastApiError::internal())?;
    let admin = finish(mysql, &hash).await?;
    Ok(Token {
        access_token: password_token(auth, &admin.user_name, admin.id, chrono::Utc::now())?,
        token_type: "bearer",
    })
}

async fn finish(mysql: &impl Mysql, hash: &str) -> Result<Admin, FastApiError> {
    mysql.with_transaction(async |tx| {
        if !pending(tx.fetch_optional(format!("{MARKER} FOR UPDATE"), ()).await?) {
            return Ok(Err(initialized()));
        }
        let admin: Option<Admin> = tx.fetch_optional(
            "SELECT id,user_name FROM users WHERE user_name='admin' AND auth_source<>? FOR UPDATE",
            (crate::auth::BOT_AUTH_SOURCE,),
        ).await?;
        let Some(admin) = admin else {
            return Ok(Err(FastApiError::detail(StatusCode::CONFLICT, "Initial admin user is not available")));
        };
        tx.execute(
            "UPDATE users SET password_hash=?, auth_source='password', updated_at=NOW() WHERE id=?",
            (hash, admin.id),
        ).await?;
        tx.execute(
            "UPDATE system_configs SET config_value=?, updated_by=?, version=version+1, updated_at=NOW() \
             WHERE config_key='admin_password_initialized'",
            (r#"{"completed":true}"#, admin.id),
        ).await?;
        Ok(Ok(admin))
    }).await.map_err(|_| FastApiError::internal())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authentication_router_registers_setup_for_post() {
        const POST: u16 = 1 << 5;
        assert!(
            crate::registered_routes()
                .into_iter()
                .any(|(path, methods)| path == "/api/auth/admin-password/setup" && methods == POST)
        );
    }

    #[test]
    fn only_explicit_pending_marker_allows_setup() {
        assert!(!pending(None));
        for value in [json!({}), json!({"completed":true}), json!({"completed":0})] {
            assert!(!pending(Some(Marker {
                config_value: Json(value)
            })));
        }
        assert!(pending(Some(Marker {
            config_value: Json(json!({"completed":false}))
        })));
    }

    #[test]
    fn validates_character_count_before_database_access() {
        for body in [
            json!({}),
            json!({"password":42}),
            json!({"password":"密码abc"}),
        ] {
            assert!(password(&body).is_err());
        }
        assert!(password(&json!({"password":"密码abcd"})).is_ok());
    }
}
