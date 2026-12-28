// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Transactional Issue notifications shared by assignments and mentions.
pub(crate) mod api;
mod project;

use crate::issue_write_schema::json_literal;
use brz_mysql::MysqlService;
use brz_mysql::{MysqlResult, MysqlRow, MysqlTransaction};
use brz_redis::RedisService;
use chrono::{NaiveDateTime, Utc};
use wegent_backend_persistence::{
    sql_support::quote_sql_literal as mysql_literal,
    transaction_outcome::{self, Completion},
};
use wegent_project_notifications::Pending;

pub(crate) struct Notification {
    pending: Pending,
    actor: i32,
    created: NaiveDateTime,
}

impl Notification {
    pub(crate) fn new(pending: Pending, actor: i32) -> Self {
        Self::at(pending, actor, Utc::now().naive_utc())
    }

    pub(crate) fn at(pending: Pending, actor: i32, created: NaiveDateTime) -> Self {
        Self {
            pending,
            actor,
            created,
        }
    }

    pub(crate) async fn flush(&self, tx: &mut impl MysqlTransaction) -> MysqlResult<()> {
        if !self.pending.stored() {
            return Ok(());
        }
        tx.execute(self.insert_statement(), ()).await?;
        Ok(())
    }

    const INSERT: &'static str = "INSERT INTO wework_notifications (id, user_id, actor_user_id, kind, title, body, url, payload, created_at, is_read, read_status_changed_at) VALUES ";

    fn insert_statement(&self) -> String {
        format!("{}{}", Self::INSERT, self.insert_values())
    }

    pub(crate) async fn flush_many(
        tx: &mut impl MysqlTransaction,
        notices: &[Self],
    ) -> MysqlResult<()> {
        let rows: Vec<_> = notices
            .iter()
            .filter(|n| n.pending.stored())
            .map(Self::insert_values)
            .collect();
        if !rows.is_empty() {
            tx.execute(format!("{}{}", Self::INSERT, rows.join(",")), ())
                .await?;
        }
        Ok(())
    }

    pub(crate) fn into_pending(self) -> Pending {
        self.pending
    }

    fn insert_values(&self) -> String {
        let fields = self.pending.fields();
        let value = |field: &str| mysql_literal(fields[field].as_str().unwrap_or_default());
        let created = self.created.format("%Y-%m-%d %H:%M:%S%.6f");
        format!(
            "({}, {}, {}, {}, {}, {}, {}, {}, '{created}', 0, '{created}')",
            value("id"),
            fields["user_id"],
            self.actor,
            value("kind"),
            value("title"),
            value("body"),
            value("url"),
            json_literal(&fields["payload"])
        )
    }
}

pub(crate) fn deliver(
    pool: &MysqlService,
    optional_redis: Option<&RedisService>,
    socketio_redis: Option<&RedisService>,
    notices: Vec<Notification>,
) {
    for notice in notices {
        let mysql = pool.clone();
        let redis = optional_redis.cloned();
        let socketio = socketio_redis.cloned();
        tokio::spawn(async move {
            let result = transaction_outcome::run(
                &mysql,
                async |tx| {
                    if notice.pending.stored() {
                        let sql = format!(
                            "SELECT {} \nFROM wework_notifications \nWHERE wework_notifications.id = {}",
                            wegent_notification_inbox::NOTIFICATION_COLUMNS,
                            mysql_literal(notice.pending.id()),
                        );
                        let row: Option<MysqlRow> = tx.fetch_optional(sql, ()).await?;
                        if row.is_none() {
                            return Ok(Completion::Rollback(()));
                        }
                    }
                    wegent_project_notifications::deliver_private_on(
                        tx,
                        socketio.as_ref().or(redis.as_ref()),
                        redis.as_ref(),
                        &crate::background_jobs::project::notifications::GatewayEmit,
                        &notice.pending,
                    ).await?;
                    Ok(Completion::Rollback(()))
                },
                || anyhow::anyhow!("issue notification read failed"),
            ).await;
            if let Err(error) = result {
                tracing::warn!(%error,"failed to deliver issue notification");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_issue_notices_keep_kind_actor_and_creation_time() {
        for kind in ["mention", "issue_dispatch_assignment"] {
            let pending = wegent_project_notifications::prepare_with_id(
                "fixed-notification".into(),
                10,
                kind,
                "A's task",
                "details",
                serde_json::json!({"itemId":"ABC-1"}),
                None,
            );
            let created = "2026-03-21T12:34:56.123456".parse().unwrap();
            let notice = Notification::at(pending, 3, created);
            let sql = notice.insert_statement();
            assert!(sql.contains(&format!(", 10, 3, '{kind}', 'A\\'s task'")));
            assert!(sql.contains("VALUES ('fixed-notification', 10, 3,"));
            let created = "2026-03-21 12:34:56.123456";
            assert!(sql.ends_with(&format!("'{created}', 0, '{created}')")));
        }
    }
}
