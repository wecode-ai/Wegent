// SPDX-License-Identifier: Apache-2.0
use crate::http_compat::FastApiError;
use brz_mysql::MysqlService;
use serde::Serialize;
use wegent_identity::user_reader::USER_ENTITY_BY_ID_QUERY;

#[derive(brz_mysql::FromMysqlRow, Serialize)]
pub(super) struct Account {
    id: i32,
    pub user_name: String,
    email: Option<String>,
    role: String,
    auth_source: String,
}
fn db(e: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%e,"DingTalk account resolution failed");
    FastApiError::unhandled()
}
async fn refresh(mysql: &MysqlService, id: i32) -> Result<Account, FastApiError> {
    mysql
        .fetch_one(USER_ENTITY_BY_ID_QUERY, (id,))
        .await
        .map_err(db)
}
pub(super) async fn resolve(
    onboarding: &wegent_onboarding::OnboardingResources,
    email: &str,
) -> Result<Account, FastApiError> {
    let mysql = &onboarding.mysql;
    let name = email.split('@').next().unwrap_or_default();
    let query = USER_ENTITY_BY_ID_QUERY.replace("WHERE users.id = ?", "WHERE users.user_name = ?");
    let existing: Option<Account> = mysql.fetch_optional(query, (name,)).await.map_err(db)?;
    if let Some(mut user) = existing {
        if user.auth_source == wegent_identity::auth::BOT_AUTH_SOURCE {
            return Err(super::denied("Bot accounts cannot sign in with DingTalk"));
        }
        if user.auth_source == "unknown" {
            mysql
                .execute(
                    "UPDATE users SET auth_source='dingtalk', updated_at=now() WHERE users.id = ?",
                    (user.id,),
                )
                .await
                .map_err(db)?;
            user = refresh(mysql, user.id).await?;
        }
        if user.email.as_deref().is_none_or(str::is_empty) {
            mysql
                .execute(
                    "UPDATE users SET email=?, updated_at=now() WHERE users.id = ?",
                    (email, user.id),
                )
                .await
                .map_err(db)?;
            user = refresh(mysql, user.id).await?;
        }
        return Ok(user);
    }
    let password =
        tokio::task::spawn_blocking(|| bcrypt::hash(wegent_celery::uuid4(), bcrypt::DEFAULT_COST))
            .await
            .map_err(|_| FastApiError::internal())?
            .map_err(|_| FastApiError::internal())?;
    let result=mysql.execute("INSERT INTO users (user_name, password_hash, email, git_info, is_active, `role`, auth_source, preferences, created_at, updated_at) VALUES (?, ?, ?, '[]', 1, 'user', 'dingtalk', '{}', now(), now())",(name,password.as_str(),email)).await.map_err(db)?;
    let id = i32::try_from(result.last_insert_id).map_err(|_| FastApiError::internal())?;
    let user = refresh(mysql, id).await?;
    wegent_onboarding::new_user_resources::apply(onboarding, i64::from(id)).await;
    Ok(user)
}

#[cfg(test)]
#[tokio::test]
async fn dingtalk_cannot_attach_an_employee_email_to_a_bot() {
    use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};

    let db = MysqlRows::start(|_| {
        vec![
            ("id", Cell::I32(42)),
            ("user_name", Cell::Text("build-bot".into())),
            ("email", Cell::Null),
            ("role", Cell::Text("user".into())),
            ("auth_source", Cell::Text("bot".into())),
        ]
    })
    .await;
    let state = crate::app_test_support::app(db.mysql.clone());
    let result = resolve(&state.onboarding_resources(), "build-bot@example.org").await;
    assert_eq!(
        result.err().unwrap().status(),
        brz_http_server::StatusCode::UNAUTHORIZED
    );
    assert!(
        db.queries()
            .iter()
            .all(|query| !query.starts_with("UPDATE"))
    );
}
