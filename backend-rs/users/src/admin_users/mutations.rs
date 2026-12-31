// SPDX-License-Identifier: Apache-2.0
use super::{AdminUserResponse, CountRow, FastApiError, USER_COLUMNS, UserRow, user_response};
use brz_http_server::{Response, StatusCode};
use brz_mysql::MysqlService;
use brz_mysql::{MysqlTransaction, MysqlTransactionService};
use serde_json::{Value, json};
use std::sync::Arc;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::auth::AdminUser;
use wegent_identity::user_reader::UserByIdReader;

fn bad(msg: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, msg)
}

fn string<'a>(
    body: &'a Value,
    key: &str,
    required: bool,
    min: usize,
    max: usize,
    choices: &[&str],
) -> Result<Option<&'a str>, FastApiError> {
    let fail = |kind: &str, msg: String, input: &Value, ctx: Value| {
        let mut error = json!({"type":kind,"loc":["body",key],"msg":msg,"input":input});
        if !ctx.is_null() {
            error["ctx"] = ctx;
        }
        FastApiError::request_validation([error])
    };
    let Some(input) = body.get(key) else {
        return if required {
            Err(fail("missing", "Field required".into(), body, Value::Null))
        } else {
            Ok(None)
        };
    };
    if !required && input.is_null() {
        return Ok(None);
    }
    let value = input.as_str().ok_or_else(|| {
        fail(
            "string_type",
            "Input should be a valid string".into(),
            input,
            Value::Null,
        )
    })?;
    let n = value.chars().count();
    if n < min {
        return Err(fail(
            "string_too_short",
            format!("String should have at least {min} characters"),
            input,
            json!({"min_length":min}),
        ));
    }
    if n > max {
        return Err(fail(
            "string_too_long",
            format!("String should have at most {max} characters"),
            input,
            json!({"max_length":max}),
        ));
    }
    if !choices.is_empty() && !choices.contains(&value) {
        let expected = format!("'{}' or '{}'", choices[0], choices[1]);
        return Err(fail(
            "literal_error",
            format!("Input should be {expected}"),
            input,
            json!({"expected":expected}),
        ));
    }
    Ok(Some(value))
}

fn normalize_email(raw: &str) -> Result<String, FastApiError> {
    let invalid = |reason: &str| {
        FastApiError::request_validation([json!({
            "type":"value_error","loc":["body","email"],
            "msg":format!("value is not a valid email address: {reason}"),
            "input":raw,"ctx":{"reason":reason}
        })])
    };
    crate::email::normalize(raw).map_err(invalid)
}

struct Fields<'a> {
    name: Option<&'a str>,
    role: Option<&'a str>,
    email: Option<String>,
    active: Option<bool>,
}
fn fields(body: &Value, create: bool) -> Result<Fields<'_>, FastApiError> {
    let name = string(body, "user_name", create, 2, 50, &[])?;
    let role = string(
        body,
        "role",
        create && body.get("role").is_some(),
        0,
        usize::MAX,
        &["admin", "user"],
    )?;
    let email = string(body, "email", false, 0, usize::MAX, &[])?
        .filter(|v| !v.is_empty())
        .map(normalize_email)
        .transpose()?;
    let active = if create || body["is_active"].is_null() {
        None
    } else {
        let raw = &body["is_active"];
        Some(
            match raw
                .as_str()
                .map(str::to_lowercase)
                .unwrap_or_else(|| raw.to_string())
                .as_str()
            {
                "true" | "1" | "on" | "yes" | "y" | "t" => true,
                "false" | "0" | "off" | "no" | "n" | "f" => false,
                _ => {
                    return Err(FastApiError::request_validation([
                        json!({"type":"bool_parsing","loc":["body","is_active"],"msg":"Input should be a valid boolean, unable to interpret input","input":raw}),
                    ]));
                }
            },
        )
    };
    Ok(Fields {
        name,
        role,
        email,
        active,
    })
}
pub(super) async fn invalidate(
    user_reader: &Arc<dyn UserByIdReader>,
    id: i64,
    name: &str,
) -> Result<(), FastApiError> {
    user_reader
        .invalidate_user_cache(id, name)
        .await
        .map_err(|_| FastApiError::internal())
}
pub(super) async fn hash(password: &str) -> Result<String, FastApiError> {
    let owned = password.to_owned();
    tokio::task::spawn_blocking(move || bcrypt::hash(owned, bcrypt::DEFAULT_COST))
        .await
        .map_err(|_| FastApiError::internal())?
        .map_err(|_| FastApiError::internal())
}
async fn check_name(tx: &mut MysqlTransactionService, name: &str) -> Result<(), FastApiError> {
    let row: Option<UserRow> = tx
        .fetch_optional(
            format!("SELECT {USER_COLUMNS} FROM users WHERE users.user_name = ? LIMIT 1"),
            (name,),
        )
        .await
        .map_err(|_| FastApiError::internal())?;
    if row.is_some() {
        return Err(bad(format!("User with username '{name}' already exists")));
    }
    Ok(())
}
async fn load(tx: &mut MysqlTransactionService, id: i64) -> Result<UserRow, FastApiError> {
    tx.fetch_optional(
        format!("SELECT {USER_COLUMNS} FROM users WHERE users.id = {id} LIMIT 1"),
        (),
    )
    .await
    .map_err(|_| FastApiError::internal())?
    .ok_or_else(|| FastApiError::not_found(format!("User with id {id} not found")))
}
async fn refresh(mysql: &MysqlService, id: i64) -> Result<AdminUserResponse, FastApiError> {
    let id = i32::try_from(id).map_err(|_| FastApiError::internal())?;
    let row = crate::users_me_update::refresh_user_row(mysql, id)
        .await
        .map_err(|_| FastApiError::internal())?;
    Ok(user_response(&row))
}
#[brz_http_server::post("/api/admin/users")]
async fn create_user(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(onboarding)] onboarding: &Arc<wegent_onboarding::OnboardingResources>,
    #[auth] _admin: AdminUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let input = fields(&body, true)?;
    let name = input.name.unwrap();
    let password = string(&body, "password", false, 6, usize::MAX, &[])?;
    let source = string(
        &body,
        "auth_source",
        body.get("auth_source").is_some(),
        0,
        usize::MAX,
        &["password", "oidc"],
    )?
    .unwrap_or("password");
    let id = transaction_outcome::run(
        mysql,
        async |tx| {
            check_name(tx, name).await?;
            if password.is_none() && source == "password" {
                return Err(bad("Password is required for password authentication"));
            }
            let password = hash(password.unwrap_or("oidc_placeholder")).await?;
            let result = tx
                .execute(
                    "INSERT INTO users (user_name, password_hash, email, git_info, is_active, \
                 `role`, auth_source, preferences, created_at, updated_at) \
                 VALUES (?, ?, ?, '[]', 1, ?, ?, '{}', now(), now())",
                    (
                        name,
                        password,
                        input.email,
                        input.role.unwrap_or("user"),
                        source,
                    ),
                )
                .await
                .map_err(|_| FastApiError::internal())?;
            let id = result.last_insert_id as i64;
            invalidate(user_reader, id, name).await?;
            Ok(Completion::Commit(id))
        },
        FastApiError::internal,
    )
    .await?;
    let user = refresh(mysql, id).await?;
    let onboarding = onboarding.clone();
    tokio::spawn(
        async move { wegent_onboarding::new_user_resources::apply(&onboarding, id).await },
    );
    Ok(Response::owned_bytes(
        StatusCode::CREATED,
        serde_json::to_vec(&user).map_err(|_| FastApiError::internal())?,
    )
    .content_type("application/json"))
}
#[brz_http_server::put("/api/admin/users/:user_id")]
async fn update_user(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[auth] admin: AdminUser,
    user_id: i64,
    body: Value,
) -> Result<AdminUserResponse, FastApiError> {
    let input = fields(&body, false)?;
    transaction_outcome::run(
        mysql,
        async |tx| {
            let row = load(tx, user_id).await?;
            if row.auth_source == crate::auth::BOT_AUTH_SOURCE
                && (input.role == Some("admin") || input.name.is_some_and(|name| name != row.user_name)) {
                return Err(bad("Bot accounts cannot be renamed or granted administrator access"));
            }
            if row.id == admin.0.id {
                if input.active == Some(false) {
                    return Err(bad("Cannot deactivate your own account"));
                }
                if input.role == Some("user") {
                    let count: CountRow = tx
                        .fetch_one(format!("SELECT count(*) AS count_1 FROM (SELECT {USER_COLUMNS} FROM users WHERE \
                 users.`role` = 'admin' AND users.is_active = true) AS anon_1"), ())
                        .await
                        .map_err(|_| FastApiError::internal())?;
                    if count.count_1 <= 1 {
                        return Err(bad("Cannot demote yourself when you are the only admin"));
                    }
                }
            }
            let mut changes = vec![];
            let mut args = vec![];
            if let Some(name) = input.name.filter(|x| *x != row.user_name) {
                check_name(tx, name).await?;
                changes.push("user_name=?");
                args.push(name.to_owned());
            }
            if let Some(email) = input.email.filter(|x| Some(x) != row.email.as_ref()) {
                changes.push("email=?");
                args.push(email);
            }
            if let Some(active) = input.active.filter(|x| *x != (row.is_active != 0)) {
                changes.push(if active { "is_active=1" } else { "is_active=0" });
            }
            if let Some(role) = input.role.filter(|x| *x != row.role) {
                changes.push("`role`=?");
                args.push(role.to_owned());
            }
            if !changes.is_empty() {
                tx.execute(
                    format!(
                        "UPDATE users SET {}, updated_at=now() WHERE users.id = {user_id}",
                        changes.join(", ")
                    ),
                    args,
                )
                .await
                .map_err(|_| FastApiError::internal())?;
                invalidate(user_reader,user_id,input.name.unwrap_or(&row.user_name)).await?;
            }
            Ok(Completion::Commit(()))
        },
        FastApiError::internal,
    )
    .await?;
    refresh(mysql, user_id).await
}
#[brz_http_server::delete("/api/admin/users/:user_id")]
async fn delete_user(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[auth] admin: AdminUser,
    user_id: i64,
) -> Result<Response, FastApiError> {
    let cleanup = transaction_outcome::run(
        mysql,
        async |tx| {
            let row = load(tx, user_id).await?;
            if row.id == admin.0.id {
                return Err(bad("Cannot delete your own account"));
            }
            let cleanup = super::bot_accounts::prepare_delete(tx, &row).await?;
            tx.execute(format!("DELETE FROM users WHERE users.id = {user_id}"), ())
                .await
                .map_err(|_| FastApiError::internal())?;
            invalidate(user_reader, user_id, &row.user_name).await?;
            Ok(Completion::Commit(cleanup))
        },
        FastApiError::internal,
    )
    .await?;
    if let Some(cleanup) = cleanup {
        cleanup.finish(mysql.clone());
    }
    Ok(Response::empty(StatusCode::NO_CONTENT).content_type("application/json"))
}
fn reset_source(source: &str) -> Result<&str, FastApiError> {
    match source {
        "unknown" | "password" => Ok("password"),
        crate::auth::BOT_AUTH_SOURCE => Err(bad("Bot accounts have no password")),
        s if s.starts_with("api:") => Ok(s),
        _ => Err(bad("Cannot reset password for OIDC-authenticated users")),
    }
}
#[brz_http_server::post("/api/admin/users/:user_id/reset-password")]
async fn reset_user_password(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[auth] _admin: AdminUser,
    user_id: i64,
    body: Value,
) -> Result<AdminUserResponse, FastApiError> {
    let password = string(&body, "new_password", true, 6, usize::MAX, &[])?.unwrap();
    transaction_outcome::run(
        mysql,
        async |tx| {
            let row = load(tx, user_id).await?;
            let source = reset_source(&row.auth_source)?;
            let extra = if source != row.auth_source {
                ", auth_source='password'"
            } else {
                ""
            };
            let password = hash(password).await?;
            tx.execute(
                format!(
                    "UPDATE users SET password_hash=?{extra}, updated_at=now() WHERE users.id = \
                 {user_id}"
                ),
                (password,),
            )
            .await
            .map_err(|_| FastApiError::internal())?;
            invalidate(user_reader, user_id, &row.user_name).await?;
            Ok(Completion::Commit(()))
        },
        FastApiError::internal,
    )
    .await?;
    refresh(mysql, user_id).await
}
#[brz_http_server::post("/api/admin/users/:user_id/toggle-status")]
async fn toggle_user_status(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[auth] admin: AdminUser,
    user_id: i64,
) -> Result<AdminUserResponse, FastApiError> {
    transaction_outcome::run(
        mysql,
        async |tx| {
            let row = load(tx, user_id).await?;
            if row.id == admin.0.id {
                return Err(bad("Cannot toggle your own account status"));
            }
            let active = i8::from(row.is_active == 0);
            tx.execute(
                format!(
                    "UPDATE users SET is_active={active}, updated_at=now() WHERE users.id = \
                 {user_id}"
                ),
                (),
            )
            .await
            .map_err(|_| FastApiError::internal())?;
            invalidate(user_reader, user_id, &row.user_name).await?;
            Ok(Completion::Commit(()))
        },
        FastApiError::internal,
    )
    .await?;
    refresh(mysql, user_id).await
}
#[test]
fn validates_admin_changes_and_legacy_password_policy() {
    assert!(fields(&json!({"user_name":"x"}), true).is_err());
    assert!(fields(&json!({"role":"owner"}), false).is_err());
    assert_eq!(
        fields(&json!({"is_active":"false","email":""}), false)
            .unwrap()
            .active,
        Some(false)
    );
    assert_eq!(reset_source("unknown").unwrap(), "password");
    assert_eq!(reset_source("api:key").unwrap(), "api:key");
    assert!(reset_source("oidc").is_err());
}

#[test]
fn normalizes_email_domains_and_rejects_malformed_addresses() {
    assert_eq!(
        normalize_email("Alice <Alice@EXAMPLE.COM>").unwrap(),
        "Alice@example.com"
    );
    for invalid in ["a@b", "alice", "x..y@example.com", "a@@example.com"] {
        assert!(normalize_email(invalid).is_err());
    }
}
