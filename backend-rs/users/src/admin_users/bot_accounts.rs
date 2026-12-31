// SPDX-License-Identifier: Apache-2.0

//! A bot is an ordinary non-admin user with a server-managed BotAccount
//! ownership record. This is distinct from a Bot agent definition.

use super::impersonation::{Target, database_error};
use super::mutations::{hash, invalidate};
use crate::{
    auth::{BOT_AUTH_SOURCE, DirectAccountSession, UserRow},
    http_compat::FastApiError,
};
use brz_http_server::{HttpResponse, StatusCode};
use brz_mysql::{MysqlExecutor, MysqlService, MysqlTransaction, MysqlTransactionService};
use serde::Deserialize;
use std::sync::Arc;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_identity::{user_reader::UserByIdReader, wework_auth_tokens::uuid4_hex};

#[derive(Deserialize)]
struct BotRequest {
    user_name: String,
    owner_id: Option<i32>,
}

#[brz_http_server::post("/api/users/bot-accounts")]
async fn create_bot_account(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_reader)] user_reader: &Arc<dyn UserByIdReader>,
    #[inject(onboarding)] onboarding: &Arc<wegent_onboarding::OnboardingResources>,
    #[auth] actor: DirectAccountSession,
    body: BotRequest,
) -> Result<HttpResponse<Target>, FastApiError> {
    let owner = body.owner_id.unwrap_or(actor.0.id);
    if owner != actor.0.id {
        super::require_admin(&actor.0.role)?;
    }
    let name = body.user_name.as_str();
    if !(2..=50).contains(&name.chars().count())
        || name.trim() != name
        || name.chars().any(char::is_control)
    {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "Invalid bot username",
        ));
    }
    // A discarded random password keeps legacy bcrypt-only logins unusable.
    let password_hash = hash(&uuid4_hex()?).await?;
    let id = transaction_outcome::run(
        mysql,
        async |tx| {
            let id = insert_bot(tx, name, &password_hash, owner).await?;
            invalidate(user_reader, i64::from(id), name).await?;
            Ok(Completion::Commit(id))
        },
        FastApiError::internal,
    )
    .await?;
    tracing::info!(
        actor_id = actor.0.id,
        owner_id = owner,
        bot_id = id,
        "bot account created"
    );
    let onboarding = onboarding.clone();
    tokio::spawn(async move {
        wegent_onboarding::new_user_resources::apply(&onboarding, i64::from(id)).await
    });
    Ok(HttpResponse::new(Target {
        id,
        user_name: body.user_name,
        owner_id: Some(owner),
        is_active: true,
        auth_source: BOT_AUTH_SOURCE.into(),
    })
    .status(StatusCode::CREATED))
}

pub(super) async fn lock_active_human(
    tx: &mut MysqlTransactionService,
    user_id: i32,
) -> Result<(), FastApiError> {
    // Serialize account grants and transfers with human account deletion.
    let human: Option<(i32,)> = tx
        .fetch_optional(
            "SELECT id FROM users WHERE id=? AND is_active=1 AND auth_source <> 'bot' FOR UPDATE",
            (user_id,),
        )
        .await
        .map_err(database_error)?;
    if human.is_none() {
        return Err(FastApiError::detail(
            StatusCode::BAD_REQUEST,
            "An active human account is required",
        ));
    }
    Ok(())
}

async fn insert_bot(
    tx: &mut MysqlTransactionService,
    name: &str,
    password_hash: &str,
    owner: i32,
) -> Result<i32, FastApiError> {
    lock_active_human(tx, owner).await?;
    let result = tx.execute(
        "INSERT INTO users (user_name,password_hash,git_info,is_active,`role`,auth_source,preferences,created_at,updated_at) \
         VALUES (?, ?, '[]', 1, 'user', 'bot', '{}', NOW(), NOW())",
        (name, password_hash),
    ).await.map_err(|error| match error.database_code() {
        Some(1062) => FastApiError::detail(StatusCode::CONFLICT, "Username already exists"),
        _ => database_error(error),
    })?;
    let id = i32::try_from(result.last_insert_id).map_err(|_| FastApiError::internal())?;
    tx.execute(
        "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
         VALUES (?, 'BotAccount', ?, 'default', '{}', 1, NOW(), NOW())",
        (owner, id.to_string()),
    ).await.map_err(database_error)?;
    Ok(id)
}

pub(super) async fn prepare_delete(
    tx: &mut MysqlTransactionService,
    user: &UserRow,
) -> Result<Option<GrantCleanup>, FastApiError> {
    // Serialize with transfers and membership changes even when no grants exist.
    tx.fetch_one::<_, _, (i32,)>("SELECT id FROM users WHERE id=? FOR UPDATE", (user.id,))
        .await
        .map_err(database_error)?;
    if user.auth_source == BOT_AUTH_SOURCE {
        tx.execute("DELETE FROM kinds WHERE kind='BotAccount' AND namespace='default' AND name=? AND is_active=1", (user.id.to_string(),))
            .await.map_err(database_error)?;
    } else {
        let bot: Option<(i32,)> = tx.fetch_optional(
            "SELECT id FROM kinds WHERE user_id=? AND kind='BotAccount' AND namespace='default' AND is_active=1 LIMIT 1 FOR UPDATE",
            (user.id,),
        ).await.map_err(database_error)?;
        if bot.is_some() {
            return Err(FastApiError::detail(
                StatusCode::CONFLICT,
                "This account still owns bot accounts",
            ));
        }
    }
    let cleanup = GrantCleanup {
        id: user.id,
        bot: user.auth_source == BOT_AUTH_SOURCE,
    };
    Ok(cleanup.remove_batch(tx).await?.then_some(cleanup))
}

// Both the user and the ownership record must exist to exercise a grant.
// Once the delete commits, any further batches remove inert rows only.
pub(super) struct GrantCleanup {
    id: i32,
    bot: bool,
}

impl GrantCleanup {
    async fn remove_batch(&self, mut db: impl MysqlExecutor) -> Result<bool, FastApiError> {
        const BATCH: u64 = 128;
        let deleted = if self.bot {
            db.execute(
                "DELETE FROM resource_members WHERE resource_type='BotAccount' AND resource_id=? LIMIT ?",
                (self.id, BATCH),
            ).await
        } else {
            db.execute(
                "DELETE FROM resource_members WHERE entity_type='user' AND entity_id=? AND status='approved' AND resource_type='BotAccount' LIMIT ?",
                (self.id.to_string(), BATCH),
            ).await
        }.map_err(database_error)?;
        Ok(deleted.rows_affected == BATCH)
    }

    pub(super) fn finish(self, mysql: MysqlService) {
        tokio::spawn(async move {
            while let Ok(true) = self.remove_batch(&mysql).await {
                tokio::task::yield_now().await;
            }
        });
    }
}
