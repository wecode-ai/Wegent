//! Publish committed Issue activity changes to their existing recipients.

use super::*;

use anyhow::Context;
use brz_redis::Redis as _;

const REOPENED_REPLY: &str = "human_reply_rejected";
// Internal notification rows use created_at as the next attempt time so due
// selection can use the existing parent/type/created_at/sort_order index.
const PENDING_REPLY_CHANGES: &str =
    "SELECT id, loop_item_id AS item_id, version, user_id AS actor_user_id
     FROM loop_items WHERE parent_id IS NULL AND resource_type='issue_reply_change'
     AND created_at <= CURRENT_TIMESTAMP(6) ORDER BY created_at, sort_order, id LIMIT 64";

#[derive(FromMysqlRow)]
struct ReopenedReply {
    id: String,
    item_id: String,
    version: i64,
    actor_user_id: i64,
}

/// Invalidation is committed with the Issue and is coalesced by Issue version.
pub(crate) async fn record_reopened_reply(
    tx: &mut impl MysqlTransaction,
    item_id: &str,
    version: i64,
    actor_user_id: i64,
) -> MysqlResult<()> {
    let id = crate::hex_sha256(format!("issue-reply-change:{item_id}").as_bytes());
    tx.execute(
        "INSERT INTO loop_items
         (id, resource_type, loop_item_id, version, user_id, description, created_at, updated_at)
         VALUES (?,'issue_reply_change',?,?,?,'',CURRENT_TIMESTAMP(6),CURRENT_TIMESTAMP(6))
         ON DUPLICATE KEY UPDATE user_id=?, version=?, created_at=CURRENT_TIMESTAMP(6), updated_at=CURRENT_TIMESTAMP(6)",
        (id, item_id, version, actor_user_id, actor_user_id, version),
    )
    .await?;
    Ok(())
}

pub(crate) async fn publish_reopened_replies(
    state: &crate::state::AppState,
    context: &brz_schedule::JobContext,
) -> anyhow::Result<Value> {
    let redis = state
        .redis
        .as_ref()
        .context("Issue reply delivery requires Redis")?;
    let published = drain_reopened_replies(
        &state.mysql,
        || context.cancellation.is_cancelled(),
        |recipients, item_id| async move {
            let payload = change_payload(&recipients, &item_id, REOPENED_REPLY);
            let data = crate::json_compat::python_json_value(&json!([payload]));
            for &user_id in &recipients.users {
                let room = wegent_socket_adapter::runtime_user_room(user_id);
                let namespace = wegent_socket_adapter::RUNTIME_NAMESPACE;
                let event = wegent_socket_adapter::LOOP_ITEM_CHANGED_EVENT;
                crate::socketio::runtime::deliver_local_emit(
                    namespace, event, &room, None, &payload,
                )
                .await;
                let envelope = crate::socketio_emit::emit_message(event, &data, namespace, &room);
                let listeners = redis
                    .publish(crate::socketio_emit::SOCKETIO_CHANNEL, envelope)
                    .await?;
                anyhow::ensure!(listeners > 0, "Socket.IO adapter has no subscribers");
            }
            Ok(())
        },
    )
    .await?;
    Ok(json!({"published": published}))
}

async fn drain_reopened_replies<F>(
    mysql: &brz_mysql::MysqlService,
    cancelled: impl Fn() -> bool + Send,
    mut publish: impl FnMut(ChangeRecipients, String) -> F + Send,
) -> anyhow::Result<usize>
where
    F: std::future::Future<Output = anyhow::Result<()>> + Send,
{
    anyhow::ensure!(!cancelled(), "Issue reply delivery cancelled");
    let pending: Vec<ReopenedReply> = mysql.fetch_all(PENDING_REPLY_CHANGES, ()).await?;
    let mut published = 0;
    let mut first_failure = None;
    for change in pending {
        anyhow::ensure!(!cancelled(), "Issue reply delivery cancelled");
        let result = async {
            let recipients = mysql
                .with_transaction(async |tx| {
                    changed_item_recipients(tx, &change.item_id, change.actor_user_id).await
                })
                .await?;
            if let Some(recipients) = recipients {
                publish(recipients, change.item_id.clone()).await?;
            }
            retire_reopened_reply(mysql, &change).await?;
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let Err(error) = result {
            defer_reopened_reply(mysql, &change).await?;
            tracing::warn!(%error, item_id = %change.item_id, "Issue reply notification deferred");
            first_failure.get_or_insert(error);
        } else {
            published += 1;
        }
    }
    first_failure.map_or(Ok(published), Err)
}

// Leave a newer version due immediately even if its predecessor failed to publish.
async fn defer_reopened_reply(
    mysql: &impl brz_mysql::Mysql,
    change: &ReopenedReply,
) -> MysqlResult<()> {
    mysql
        .execute(
            "UPDATE loop_items SET created_at=DATE_ADD(CURRENT_TIMESTAMP(6), INTERVAL 30 SECOND)
         WHERE id=? AND resource_type='issue_reply_change' AND version=?",
            (change.id.as_str(), change.version),
        )
        .await?;
    Ok(())
}

// A concurrent reopen may replace the row while its previous version is publishing.
async fn retire_reopened_reply(
    mysql: &impl brz_mysql::Mysql,
    change: &ReopenedReply,
) -> MysqlResult<()> {
    mysql.execute(
        "DELETE FROM loop_items WHERE id=? AND resource_type='issue_reply_change' AND version=?",
        (change.id.as_str(), change.version),
    ).await?;
    Ok(())
}

fn change_payload(recipients: &ChangeRecipients, item_id: &str, reason: &str) -> Value {
    json!({
        "projectId": recipients.project_id,
        "itemId": item_id,
        "version": recipients.version,
        "reason": reason,
    })
}

pub(in crate::socketio) async fn publish_item_change(
    state: &crate::state::AppState,
    runtime: &std::sync::Arc<crate::socketio::runtime::SocketRuntime>,
    item_id: &str,
    actor_user_id: i64,
) {
    publish_item_change_with_reason(state, runtime, item_id, actor_user_id, "project_chat").await;
}

pub(in crate::socketio) async fn publish_item_change_with_reason(
    state: &crate::state::AppState,
    runtime: &crate::socketio::runtime::SocketRuntime,
    item_id: &str,
    actor_user_id: i64,
    reason: &str,
) {
    let recipients = state
        .mysql
        .with_transaction(async |transaction| {
            changed_item_recipients(transaction, item_id, actor_user_id).await
        })
        .await;
    let Ok(Some(recipients)) = recipients else {
        return;
    };
    let payload = change_payload(&recipients, item_id, reason);
    for user_id in recipients.users {
        let room = format!("wework-runtime:user:{user_id}");
        if let Err(error) = runtime
            .emitters()
            .loop_item_changed(user_id, &payload)
            .await
        {
            tracing::warn!(%error, room, "loop item changed local delivery failed");
        }
        crate::socketio::device_lifecycle::publish_room_event(
            state,
            crate::socketio::device_runtime_event::LOOP_ITEM_CHANGED_EVENT,
            &payload,
            crate::socketio::device_runtime_event::RUNTIME_NAMESPACE,
            &room,
        )
        .await;
    }
}

#[cfg(test)]
pub(crate) async fn verify_reopened_reply_backlog(
    mysql: &brz_mysql::MysqlService,
) -> anyhow::Result<()> {
    let first_issue_count = 257;
    for issue_number in 0..first_issue_count {
        let issue_id = format!("reply-backlog-{issue_number}");
        mysql
            .with_transaction(async |tx| {
                tx.execute(
                "INSERT INTO loop_items(id,resource_type,description,metadata,created_at,updated_at)
                 VALUES (?,'task','',?,CURRENT_TIMESTAMP(6),CURRENT_TIMESTAMP(6))",
                (issue_id.as_str(), Json(json!({"human_requests":[{
                    "id":"question","status":"answering","answer_message_id":"answer","version":2
                }]}))),
            ).await?;
                let issue =
                    wegent_project_coordination::project_store::locked(tx, "task", &issue_id)
                        .await?
                        .expect("fixture issue");
                assert!(
                    wegent_project_coordination::project_chat_message::reject_human_reply(
                        tx, issue, "question", "answer",
                    )
                    .await?
                );
                record_reopened_reply(tx, &issue_id, 2, 7).await?;
                Ok(())
            })
            .await?;
    }

    let blocked = drain_reopened_replies(
        mysql,
        || false,
        |_, _| async {
            anyhow::bail!("notification publisher unavailable");
        },
    )
    .await;
    assert!(blocked.is_err());
    let (remaining,): (i64,) = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type='issue_reply_change'",
            (),
        )
        .await?;
    assert_eq!(remaining, first_issue_count);
    mysql.execute(
        "UPDATE loop_items SET created_at=CURRENT_TIMESTAMP(6) WHERE resource_type='issue_reply_change'",
        (),
    ).await?;

    let first: Vec<ReopenedReply> = mysql.fetch_all(PENDING_REPLY_CHANGES, ()).await?;
    assert_eq!(first.len(), 64);
    let change = &first[0];
    mysql
        .with_transaction(async |tx| {
            record_reopened_reply(tx, &change.item_id, change.version + 1, 7).await
        })
        .await?;
    defer_reopened_reply(mysql, change).await?;
    retire_reopened_reply(mysql, change).await?;
    let still_pending: Option<(i64, bool)> = mysql
        .fetch_optional(
            "SELECT version, created_at <= CURRENT_TIMESTAMP(6) FROM loop_items WHERE id=?",
            (change.id.as_str(),),
        )
        .await?;
    assert_eq!(still_pending, Some((change.version + 1, true)));

    let due: Vec<ReopenedReply> = mysql.fetch_all(PENDING_REPLY_CHANGES, ()).await?;
    let change = &due[0];

    let isolated_failure = drain_reopened_replies(
        mysql,
        || false,
        |_, item_id| {
            let should_fail = item_id == change.item_id;
            async move {
                anyhow::ensure!(!should_fail, "one Issue cannot publish");
                Ok(())
            }
        },
    )
    .await;
    assert!(isolated_failure.is_err());
    let (remaining,): (i64,) = mysql
        .fetch_one(
            "SELECT COUNT(*) FROM loop_items WHERE resource_type='issue_reply_change'",
            (),
        )
        .await?;
    assert_eq!(remaining, first_issue_count - 63);
    let (deferred,): (bool,) = mysql
        .fetch_one(
            "SELECT created_at > CURRENT_TIMESTAMP(6) FROM loop_items WHERE id=?",
            (change.id.as_str(),),
        )
        .await?;
    assert!(deferred);
    mysql
        .execute(
            "UPDATE loop_items SET created_at=CURRENT_TIMESTAMP(6) WHERE id=?",
            (change.id.as_str(),),
        )
        .await?;

    let mut seen: i64 = 0;
    loop {
        let count = drain_reopened_replies(
            mysql,
            || false,
            |recipients, item_id| async move {
                assert!(recipients.users.contains(&7));
                let issue =
                    wegent_project_coordination::project_store::get(mysql, "task", &item_id)
                        .await?
                        .expect("committed issue even without notifications");
                let question = &issue.metadata.0["human_requests"][0];
                assert_eq!(question["status"], "pending");
                assert!(question["answer_message_id"].is_null());
                Ok(())
            },
        )
        .await?;
        if count == 0 {
            break;
        }
        assert!(count <= 64);
        seen += count as i64;
    }
    assert_eq!(seen, first_issue_count - 63);
    mysql
        .execute(
            "DELETE FROM loop_items WHERE resource_type='task' AND id LIKE 'reply-backlog-%'",
            (),
        )
        .await?;
    Ok(())
}
