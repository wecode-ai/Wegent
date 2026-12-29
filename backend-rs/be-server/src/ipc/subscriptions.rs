// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{Deserialize, Serialize};
use crate::background_jobs::subscription::{claim_wiki_slot, state};
use crate::http_compat::FastApiError;
use brz_mysql::MysqlService;
use brz_redis::RedisService;

#[derive(Deserialize)]
struct Slot {
    subscription_id: i64,
    expected: String,
    next: String,
}

#[derive(Serialize)]
struct Claim {
    execution_id: Option<i64>,
}

#[brz_http_server::post("/uds/subscriptions/claim", group = ipc, access = public)]
async fn claim(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(kind_cache_redis)] kind_cache_redis: &Option<RedisService>,
    slot: Slot,
) -> Result<Claim, FastApiError> {
    let execution_id = claim_wiki_slot(
        mysql,
        kind_cache_redis.as_ref(),
        slot.subscription_id,
        &slot.expected,
        &slot.next,
    )
    .await
    .map_err(|error| {
        tracing::error!(%error,"subscription claim failed");
        FastApiError::internal()
    })?;
    Ok(Claim { execution_id })
}

#[derive(Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
enum Outcome {
    CompletedSilent,
    Failed,
}

#[derive(Deserialize)]
struct Finish {
    execution_id: i64,
    status: Outcome,
    message: Option<String>,
}

#[derive(Serialize)]
struct Finished {
    changed: bool,
}

#[brz_http_server::post("/uds/subscriptions/finish", group = ipc, access = public)]
async fn finish(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    input: Finish,
) -> Result<Finished, FastApiError> {
    let message = input.message.as_deref();
    let (status, summary, error) = match input.status {
        Outcome::CompletedSilent => ("COMPLETED_SILENT", message, None),
        Outcome::Failed => ("FAILED", None, message),
    };
    // The Wiki worker suppresses notifications. Keep statistics and the
    // execution CAS in one transaction without publishing a second result.
    let changed = mysql
        .with_transaction(async |tx| {
            state::transition_cached_in(
                tx,
                redis.as_ref(),
                input.execution_id,
                status,
                summary,
                error,
            )
            .await
            .map(|row| row.is_some())
        })
        .await
        .map_err(|error| {
            tracing::error!(%error,"subscription completion failed");
            FastApiError::internal()
        })?;
    Ok(Finished { changed })
}
