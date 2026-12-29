// SPDX-License-Identifier: Apache-2.0
//! Stage fresh assignments under the project intent lock. Existing Issue
//! updates continue to use the versioned assignment journal.
use super::super::issue_creation::first_assignment_rows;
use crate::background_jobs::project::store;
use crate::issue_write_schema::{LoopNodeSchema, json_literal};
use crate::stand_in_issue_events::{assignment_payload, event_id};
use brz_mysql::{MysqlError, MysqlResult, MysqlTransaction};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use wegent_backend_persistence::sql_support::quote_sql_literal as literal;

type Fields = BTreeMap<&'static str, String>;

#[derive(Default)]
pub(super) struct Batch {
    pub(super) tasks: Vec<Fields>,
    journal: Vec<Fields>,
    events: BTreeMap<i32, Vec<Value>>,
    pub(super) assignments: HashMap<String, String>,
}

impl Batch {
    pub(super) fn assign(
        &mut self,
        project: &str,
        issue: &str,
        actor: i32,
        recipient: i32,
        name: &str,
    ) {
        let assignment = store::id();
        self.journal.extend(first_assignment_rows(
            project,
            issue,
            actor,
            recipient,
            name,
            &assignment,
            true,
            "manual",
        ));
        self.events
            .entry(recipient)
            .or_default()
            .push(assignment_payload(project, issue, &assignment));
        self.assignments.insert(issue.into(), assignment);
    }

    /// Membership resolution has already locked all recipient accounts in
    /// deterministic order. Both manager and contributor can be the same user.
    async fn stage_inboxes(
        &mut self,
        tx: &mut impl MysqlTransaction,
        schema: &LoopNodeSchema,
    ) -> MysqlResult<()> {
        if self.events.is_empty() {
            return Ok(());
        }
        let mut inboxes = Vec::new();
        let mut ids = Vec::new();
        for user in self.events.keys() {
            let id = literal(&format!("stand-in-inbox:{user}"));
            ids.push(id.clone());
            inboxes.push(BTreeMap::from([
                ("id", id),
                ("resource_type", "'stand_in_issue_inbox'".into()),
                ("user_id", user.to_string()),
            ]));
        }
        schema.insert_missing(tx, inboxes).await?;
        let ids = ids.join(",");
        let cursors:Vec<(String,i32,i64)>=tx.fetch_all(format!(
            "SELECT id,user_id,next_item_number FROM loop_items WHERE id IN ({ids}) AND resource_type='stand_in_issue_inbox' FOR UPDATE"
        ),()).await?;
        if cursors.len() != self.events.len() {
            return Err(MysqlError::RowNotFound);
        }
        let mut advances = Vec::new();
        for (id, user, mut next) in cursors {
            if id != format!("stand-in-inbox:{user}") {
                return Err(MysqlError::RowNotFound);
            }
            let inbox = literal(&id);
            let events = self.events.remove(&user).ok_or(MysqlError::RowNotFound)?;
            for payload in events {
                self.journal.push(BTreeMap::from([
                    ("id", literal(&event_id(i64::from(user), &payload))),
                    ("resource_type", "'stand_in_issue_event'".into()),
                    ("parent_id", inbox.clone()),
                    ("user_id", user.to_string()),
                    ("sort_order", next.to_string()),
                    ("metadata", json_literal(&payload)),
                ]));
                next += 1;
            }
            advances.push(format!("WHEN {inbox} THEN {next}"));
        }
        tx.execute(format!(
          "UPDATE loop_items SET next_item_number=CASE id {} END,updated_at=UTC_TIMESTAMP(6) WHERE id IN ({ids}) AND resource_type='stand_in_issue_inbox'",advances.join(" ")
        ),()).await?;
        Ok(())
    }

    pub(super) async fn flush(
        &mut self,
        tx: &mut impl MysqlTransaction,
        schema: &LoopNodeSchema,
    ) -> MysqlResult<Vec<store::Node>> {
        let ids = self
            .tasks
            .iter()
            .map(|row| row["id"].as_str())
            .collect::<Vec<_>>()
            .join(",");
        let count = self.tasks.len();
        schema
            .insert_many(tx, std::mem::take(&mut self.tasks))
            .await?;
        self.stage_inboxes(tx, schema).await?;
        schema
            .insert_many(tx, std::mem::take(&mut self.journal))
            .await?;
        let issues:Vec<store::Node>=tx.fetch_all(format!("SELECT {} FROM loop_items WHERE id IN ({ids}) AND resource_type='task' ORDER BY sequence_number",store::COLUMNS),()).await?;
        if issues.len() != count {
            return Err(MysqlError::RowNotFound);
        }
        Ok(issues)
    }
}
