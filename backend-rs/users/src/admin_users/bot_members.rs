// SPDX-License-Identifier: Apache-2.0

//! A bot has one owner. Approved user grants allow impersonation only.

use super::bot_accounts::lock_active_human;
use super::impersonation::{PAGE_SIZE, database_error, invalid_cursor};
use crate::{auth::DirectAccountSession, http_compat::FastApiError, state::BotAccessNotifier};
use brz_http_server::{Query, Response, StatusCode};
use brz_mysql::{FromMysqlRow, MysqlService, MysqlTransaction, MysqlTransactionService};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use wegent_backend_persistence::transaction_outcome::{self, Completion};

#[derive(Deserialize)]
struct MemberQuery {
    cursor: Option<String>,
}

#[derive(Serialize)]
struct Account {
    id: i32,
    user_name: String,
}

#[derive(Serialize)]
struct Members {
    owner: Account,
    items: Vec<Account>,
    next_cursor: Option<String>,
}

#[derive(FromMysqlRow)]
struct MemberRow {
    owner_id: i32,
    owner_name: String,
    entity_id: Option<String>,
    user_id: Option<i32>,
    user_name: Option<String>,
}

fn forbidden() -> FastApiError {
    FastApiError::forbidden("Only the bot owner or an administrator can manage this bot")
}

#[brz_http_server::get("/api/users/bot-accounts/:bot_id/maintainers")]
async fn list_maintainers(
    #[inject(mysql)] mysql: &MysqlService,
    #[auth] actor: DirectAccountSession,
    bot_id: i32,
    query: Query<MemberQuery>,
) -> Result<Members, FastApiError> {
    let after = query.cursor.as_deref().unwrap_or("");
    if !after.is_empty() && after.parse::<i32>().is_err() {
        return Err(invalid_cursor());
    }
    // Check ownership in the same snapshot that returns the members. Preserve
    // the owner row even for a new bot with no maintainers.
    let rows: Vec<MemberRow> = mysql.fetch_all(
        format!("SELECT o.id AS owner_id, o.user_name AS owner_name, \
                 m.entity_id, u.id AS user_id, u.user_name AS user_name FROM kinds k \
                 JOIN users o ON o.id=k.user_id \
                 LEFT JOIN (SELECT entity_id, user_id FROM resource_members \
                   WHERE resource_type='BotAccount' AND resource_id=? AND status='approved' \
                     AND entity_type='user' AND role='Maintainer' AND entity_id > ? \
                   ORDER BY entity_id LIMIT {}) m ON TRUE \
                 LEFT JOIN users u ON u.id=m.user_id \
                 WHERE k.name=? AND k.kind='BotAccount' AND k.namespace='default' AND k.is_active=1 \
                   AND (k.user_id=? OR ?) ORDER BY m.entity_id", PAGE_SIZE+1),
        (bot_id, after, bot_id.to_string(), actor.0.id, actor.0.role=="admin"),
    ).await.map_err(database_error)?;
    let first = rows.first().ok_or_else(forbidden)?;
    let owner = Account {
        id: first.owner_id,
        user_name: first.owner_name.clone(),
    };
    // A deleted user's grants can still be draining in the background. Seek
    // with the same grant key used by ORDER BY, even when that user is gone.
    let next_cursor = if rows.len() > PAGE_SIZE {
        rows[PAGE_SIZE - 1].entity_id.clone()
    } else {
        None
    };
    let items = rows
        .into_iter()
        .take(PAGE_SIZE)
        .filter_map(|row| {
            Some(Account {
                id: row.user_id?,
                user_name: row.user_name?,
            })
        })
        .collect();
    Ok(Members {
        owner,
        items,
        next_cursor,
    })
}

#[derive(Deserialize)]
struct Transfer {
    owner_id: i32,
    expected_owner_id: i32,
}

#[brz_http_server::post("/api/users/bot-accounts/:bot_id/transfer")]
async fn transfer_bot(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(bot_access)] notifier: &Arc<dyn BotAccessNotifier>,
    #[auth] actor: DirectAccountSession,
    bot_id: i32,
    body: Transfer,
) -> Result<Response, FastApiError> {
    change(
        mysql,
        notifier,
        actor,
        bot_id,
        body.owner_id,
        Change::Transfer(body.expected_owner_id),
    )
    .await
}

#[brz_http_server::put("/api/users/bot-accounts/:bot_id/maintainers/:user_id")]
async fn add_maintainer(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(bot_access)] notifier: &Arc<dyn BotAccessNotifier>,
    #[auth] actor: DirectAccountSession,
    bot_id: i32,
    user_id: i32,
) -> Result<Response, FastApiError> {
    change(mysql, notifier, actor, bot_id, user_id, Change::Add).await
}

#[brz_http_server::delete("/api/users/bot-accounts/:bot_id/maintainers/:user_id")]
async fn remove_maintainer(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(bot_access)] notifier: &Arc<dyn BotAccessNotifier>,
    #[auth] actor: DirectAccountSession,
    bot_id: i32,
    user_id: i32,
) -> Result<Response, FastApiError> {
    change(mysql, notifier, actor, bot_id, user_id, Change::Remove).await
}

#[derive(Clone, Copy, Debug)]
enum Change {
    Add,
    Remove,
    Transfer(i32),
}

async fn change(
    mysql: &MysqlService,
    notifier: &Arc<dyn BotAccessNotifier>,
    actor: DirectAccountSession,
    bot_id: i32,
    user_id: i32,
    action: Change,
) -> Result<Response, FastApiError> {
    let departing = match action {
        Change::Add => None,
        Change::Remove => Some(user_id),
        Change::Transfer(expected) => Some(expected),
    };
    let (owner_id, retains_admin_access) = transaction_outcome::run(
        mysql,
        async |tx| {
            // Lock the same bot and owner link for every change. An old owner
            // waiting for a concurrent transfer must recheck their authority.
            let owner: Option<(i32, bool)> = tx.fetch_optional(
                "SELECT k.user_id, EXISTS (SELECT 1 FROM users a WHERE a.id=? AND a.role='admin' AND a.is_active=1) \
                 FROM users b JOIN kinds k ON k.name=? AND k.kind='BotAccount' \
                 AND k.namespace='default' AND k.is_active=1 \
                 WHERE b.id=? AND b.auth_source='bot' FOR UPDATE",
                (departing, bot_id.to_string(), bot_id),
            ).await.map_err(database_error)?;
            let (owner_id, retains_admin_access) = owner.ok_or_else(forbidden)?;
            if owner_id != actor.0.id && actor.0.role != "admin" {
                return Err(forbidden());
            }
            if let Change::Transfer(expected) = action
                && expected != owner_id
            {
                return Err(FastApiError::detail(
                    StatusCode::CONFLICT,
                    "Bot ownership has changed",
                ));
            }
            if owner_id == user_id {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "Already the bot owner",
                ));
            }
            if !matches!(action, Change::Remove) {
                lock_active_human(tx, user_id).await?;
            }
            apply_change(tx, actor.0.id, bot_id, owner_id, user_id, action).await?;
            Ok(Completion::Commit((owner_id, retains_admin_access)))
        },
        FastApiError::internal,
    )
    .await?;
    if let Some(actor_id) = departing.filter(|_| !retains_admin_access) {
        notifier.revoked(actor_id, bot_id).await;
    }
    tracing::info!(
        actor_id = actor.0.id,
        bot_id,
        owner_id,
        user_id,
        ?action,
        "bot access changed"
    );
    Ok(Response::empty(StatusCode::NO_CONTENT))
}

async fn apply_change(
    tx: &mut MysqlTransactionService,
    actor: i32,
    bot_id: i32,
    owner: i32,
    user_id: i32,
    action: Change,
) -> Result<(), FastApiError> {
    if matches!(action, Change::Add) {
        tx.execute(
            "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,user_id,\
               `role`,status,invited_by_user_id,requested_at,created_at,updated_at) \
             VALUES ('BotAccount',?,'user',?,?,'Maintainer','approved',?,NOW(),NOW(),NOW()) \
             ON DUPLICATE KEY UPDATE `role`='Maintainer',status='approved'",
            (bot_id, user_id.to_string(), user_id, actor),
        )
        .await
        .map_err(database_error)?;
        return Ok(());
    }
    // Promotion consumes the recipient's grant. The departing owner has no
    // implicit maintainer grant, and all other grants stay in place.
    tx.execute(
        "DELETE FROM resource_members WHERE resource_type='BotAccount' AND resource_id=? \
         AND entity_type='user' AND entity_id=?",
        (bot_id, user_id.to_string()),
    )
    .await
    .map_err(database_error)?;
    if matches!(action, Change::Transfer(_)) {
        tx.execute(
            "UPDATE kinds SET user_id=?,updated_at=NOW() WHERE user_id=? AND kind='BotAccount' \
             AND namespace='default' AND name=? AND is_active=1",
            (user_id, owner, bot_id.to_string()),
        )
        .await
        .map_err(database_error)?;
    }
    Ok(())
}
