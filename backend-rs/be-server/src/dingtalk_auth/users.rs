// SPDX-License-Identifier: Apache-2.0
use crate::{AppState, http_compat::FastApiError};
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
async fn refresh(state: &AppState, id: i32) -> Result<Account, FastApiError> {
    state
        .mysql
        .fetch_one(USER_ENTITY_BY_ID_QUERY, (id,))
        .await
        .map_err(db)
}
pub(super) async fn resolve(state: &AppState, email: &str) -> Result<Account, FastApiError> {
    let name = email.split('@').next().unwrap_or_default();
    let query = USER_ENTITY_BY_ID_QUERY.replace("WHERE users.id = ?", "WHERE users.user_name = ?");
    let existing: Option<Account> = state
        .mysql
        .fetch_optional(query, (name,))
        .await
        .map_err(db)?;
    if let Some(mut user) = existing {
        if user.auth_source == "unknown" {
            state
                .mysql
                .execute(
                    "UPDATE users SET auth_source='dingtalk', updated_at=now() WHERE users.id = ?",
                    (user.id,),
                )
                .await
                .map_err(db)?;
            user = refresh(state, user.id).await?;
        }
        if user.email.as_deref().is_none_or(str::is_empty) {
            state
                .mysql
                .execute(
                    "UPDATE users SET email=?, updated_at=now() WHERE users.id = ?",
                    (email, user.id),
                )
                .await
                .map_err(db)?;
            user = refresh(state, user.id).await?;
        }
        return Ok(user);
    }
    let password =
        tokio::task::spawn_blocking(|| bcrypt::hash(wegent_celery::uuid4(), bcrypt::DEFAULT_COST))
            .await
            .map_err(|_| FastApiError::internal())?
            .map_err(|_| FastApiError::internal())?;
    let result=state.mysql.execute("INSERT INTO users (user_name, password_hash, email, git_info, is_active, `role`, auth_source, preferences, created_at, updated_at) VALUES (?, ?, ?, '[]', 1, 'user', 'dingtalk', '{}', now(), now())",(name,password.as_str(),email)).await.map_err(db)?;
    let id = i32::try_from(result.last_insert_id).map_err(|_| FastApiError::internal())?;
    let user = refresh(state, id).await?;
    let onboarding = wegent_onboarding::state::AppState {
        mysql: state.mysql.clone(),
        redis: state.redis.clone(),
        entity_resolvers: state.entity_resolvers.clone(),
        task_store: state.task_store.clone(),
    };
    wegent_onboarding::new_user_resources::apply(
        &onboarding,
        state.seed_tasks.as_ref(),
        i64::from(id),
    )
    .await;
    Ok(user)
}
