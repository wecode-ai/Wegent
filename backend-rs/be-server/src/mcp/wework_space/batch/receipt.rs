// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Store the operation and per-entry commit snapshots in LoopNode. An
//! existing key never causes a second edit, even if the first call crashed.
use super::*;
use crate::issue_write_schema::{LoopNodeSchema, json_literal};
use brz_mysql::{Json, MysqlError, MysqlResult, MysqlRow, MysqlTransaction};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use std::collections::BTreeMap;
use wegent_backend_persistence::sql_support::quote_sql_literal as q;
use wegent_project_coordination::loop_tasks::loop_columns::CLOUD_CONTEXT_COLUMNS;

pub(super) fn digest(mut value: Value) -> String {
    value.sort_all_objects();
    wegent_storage::s3_signing::hex_sha256(
        crate::json_compat::python_json_compact(&value).as_bytes(),
    )
}

pub(super) struct Receipt {
    status: String,
    pub(super) metadata: Value,
}

pub(super) enum Claim {
    New(std::sync::Arc<LoopNodeSchema>),
    Existing(Receipt),
    Conflict,
}

pub(super) struct Operation<'a> {
    caller: &'a Caller<'a>,
    owner: String,
    pub(super) key: String,
    payload: String,
}

fn sql(key: &str, locked: bool) -> String {
    let lock = if locked { " FOR UPDATE" } else { "" };
    format!(
        "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = {}{lock}",
        q(key)
    )
}

async fn expire(tx: &mut Tx, key: &str, metadata: &Value) -> MysqlResult<()> {
    let trimmed = json!({"owner":metadata["owner"],"payload":metadata["payload"],"expires_at":metadata["expires_at"]});
    tx.execute(format!("UPDATE loop_items SET status='expired', metadata={}, updated_at=now() WHERE loop_items.id = {}",json_literal(&trimmed),q(key)),()).await?;
    Ok(())
}

impl<'a> Operation<'a> {
    pub(super) fn new(
        caller: &'a Caller<'a>,
        operation_key: &str,
        name: &str,
        raw: &Value,
    ) -> Self {
        let scope = caller
            .context
            .board_scope
            .clone()
            .unwrap_or_else(|| json!({}));
        let owner = digest(json!([caller.actor.id, caller.context.task_id, scope]));
        let key = digest(json!([owner, operation_key]));
        Self {
            caller,
            owner,
            key,
            payload: match (&caller.context.automation_source, name) {
                (Some(source), COMMENT_NAME) => digest(json!([name, raw, source])),
                _ => digest(json!([name, raw])),
            },
        }
    }

    fn receipt(&self, row: MysqlRow) -> MysqlResult<Option<Receipt>> {
        Ok(self
            .owned_receipt(row)?
            .filter(|r| r.metadata["payload"] == self.payload))
    }

    fn owned_receipt(&self, row: MysqlRow) -> MysqlResult<Option<Receipt>> {
        let actor: Option<i32> = row.get("loop_items_created_by_user_id")?;
        let kind: Option<String> = row.get("loop_items_kind")?;
        if kind.as_deref() != Some("board_operation") || actor != Some(self.caller.actor.id) {
            return Ok(None);
        }
        let Json(metadata): Json<Value> = row.get_required("loop_items_metadata")?;
        if metadata["owner"] != self.owner {
            return Ok(None);
        }
        Ok(Some(Receipt {
            status: row.get_required("loop_items_status")?,
            metadata,
        }))
    }

    pub(super) async fn load(&self, tx: &mut Tx, locked: bool) -> Result<Receipt, FastApiError> {
        let row = tx
            .fetch_one(sql(&self.key, locked), ())
            .await
            .map_err(|_| FastApiError::internal())?;
        self.receipt(row)
            .map_err(|_| FastApiError::internal())?
            .ok_or_else(|| FastApiError::not_found("Operation not found"))
    }

    pub(super) async fn claim(&self, raw: &Value) -> ToolResult<Claim> {
        let cutoff = Utc::now() - Duration::days(30);
        let mysql = &self.caller.scan.queue.mysql;
        let actor = self.caller.actor.id;
        let sweep = format!(
            "SELECT {CLOUD_CONTEXT_COLUMNS} \nFROM loop_items \nWHERE loop_items.kind = 'board_operation' AND loop_items.created_by_user_id = {actor} AND loop_items.status != 'expired' AND loop_items.created_at < '{}'",
            cutoff.format("%Y-%m-%d %H:%M:%S%.6f")
        );
        let result = run(
            mysql,
            async |tx| self.claim_on(tx, &sweep, actor, raw).await,
            || MysqlError::RowNotFound,
        )
        .await;
        match result {
            Ok(claim) => Ok(claim),
            Err(error) if error.is_duplicate_key() => {
                // Another transaction claimed this key after our initial read.
                let row = mysql
                    .fetch_one(sql(&self.key, false), ())
                    .await
                    .map_err(unavailable)?;
                Ok(self
                    .receipt(row)
                    .map_err(unavailable)?
                    .map_or(Claim::Conflict, Claim::Existing))
            }
            Err(_) => Err("Board data unavailable"),
        }
    }

    async fn claim_on(
        &self,
        tx: &mut Tx,
        sweep: &str,
        actor: i32,
        raw: &Value,
    ) -> MysqlResult<Completion<Claim>> {
        let old: Vec<MysqlRow> = tx.fetch_all(sweep, ()).await?;
        for row in old {
            let key: String = row.get_required("loop_items_id")?;
            let metadata: Json<Value> = row.get_required("loop_items_metadata")?;
            expire(tx, &key, &metadata.0).await?;
        }
        if let Some(row) = tx.fetch_optional(sql(&self.key, false), ()).await? {
            return Ok(Completion::Rollback(
                self.receipt(row)?.map_or(Claim::Conflict, Claim::Existing),
            ));
        }
        let expires = Utc::now() + Duration::days(30);
        let results=raw["items"].as_array().expect("validated items").iter().map(|item|json!({"request_id":item["request_id"],"target":item["target"],"state":"not_executed","committed":false})).collect::<Vec<_>>();
        let metadata = json!({"owner":self.owner,"payload":self.payload,"receipt_version":2,"request":raw,"results":results,"expires_at":expires.to_rfc3339_opts(if expires.timestamp_subsec_micros()==0{SecondsFormat::Secs}else{SecondsFormat::Micros},false)});
        let schema = LoopNodeSchema::load(tx).await?;
        schema
            .insert(
                tx,
                BTreeMap::from([
                    ("id", q(&self.key)),
                    ("resource_type", q("node")),
                    ("kind", q("board_operation")),
                    ("status", q("running")),
                    ("created_by_user_id", actor.to_string()),
                    ("metadata", json_literal(&metadata)),
                ]),
            )
            .await?;
        Ok(Completion::Commit(Claim::New(std::sync::Arc::new(schema))))
    }

    pub(super) async fn save(
        &self,
        tx: &mut Tx,
        mut row: Receipt,
        index: usize,
        outcome: Value,
    ) -> Result<(), FastApiError> {
        let slot = row
            .metadata
            .get_mut("results")
            .and_then(|v| v.get_mut(index))
            .ok_or_else(FastApiError::internal)?;
        if row.status != "running" || slot["state"] != "not_executed" {
            return Err(FastApiError::internal());
        }
        *slot = outcome;
        tx.execute(
            format!(
                "UPDATE loop_items SET metadata={}, updated_at=now() WHERE loop_items.id = {}",
                json_literal(&row.metadata),
                q(&self.key)
            ),
            (),
        )
        .await
        .map_err(|_| FastApiError::internal())?;
        Ok(())
    }

    pub(super) async fn finish(&self) -> ToolResult<()> {
        run(&self.caller.scan.queue.mysql,async |tx|{
            if self.load(tx,false).await?.status!="running"{return Err(FastApiError::internal());}
            // Source reflects LoopNode on the first write of this separate transaction.

            let sql = format!(
                "UPDATE loop_items SET status='completed', updated_at=now() WHERE loop_items.id = {}",
                q(&self.key),
            );
            tx.execute(sql,()).await.map_err(|_|FastApiError::internal())?;
            Ok(Completion::Commit(()))
        },FastApiError::internal).await.map_err(unavailable)
    }

    pub(super) async fn view(&self, existing: Option<Receipt>) -> ToolResult<Value> {
        run(
            &self.caller.scan.queue.mysql,
            async |tx| self.view_on(tx, existing).await,
            || "Board data unavailable",
        )
        .await
    }

    async fn view_on(
        &self,
        tx: &mut Tx,
        existing: Option<Receipt>,
    ) -> ToolResult<Completion<Value>> {
        let mut row = match existing {
            Some(row) => row,
            None => self.load(tx, false).await.map_err(unavailable)?,
        };
        let expiration = row.metadata["expires_at"]
            .as_str()
            .ok_or("Missing receipt expiry")?;
        let now = Utc::now();
        if row.status == "expired"
            || DateTime::parse_from_rfc3339(expiration).map_err(unavailable)? <= now
        {
            expire(tx, &self.key, &row.metadata)
                .await
                .map_err(unavailable)?;
            return Ok(Completion::Commit(member_error(
                "operation_expired",
                "Operation receipt expired",
            )));
        }
        let mut results = row.metadata["results"].take();
        let entries = results.as_array_mut().ok_or("Invalid operation receipt")?;
        for result in entries.iter_mut().filter(|v| v["state"] == "succeeded") {
            let target: Target =
                serde_json::from_value(result["target"].clone()).map_err(unavailable)?;
            let Ok(board) = self.caller.board(&target) else {
                return Ok(Completion::Rollback(member_error(
                    "not_found",
                    "Target is unavailable",
                )));
            };
            if let Err(error) = board.project(tx, false).await {
                if !matches!(
                    error.status(),
                    StatusCode::NOT_FOUND | StatusCode::FORBIDDEN
                ) {
                    return Err("Board data unavailable");
                }
                return Ok(Completion::Rollback(member_error(
                    "not_found",
                    "Target is unavailable",
                )));
            }
            if let Err(error) = board
                .read(tx, self.caller.user_reader, &target.item_id)
                .await
            {
                if !matches!(
                    error.status(),
                    StatusCode::NOT_FOUND | StatusCode::FORBIDDEN
                ) {
                    return Err("Board data unavailable");
                }
                *result = json!({"request_id":result["request_id"],"state":result["state"],"committed":result["committed"],"error":{"code":"result_unavailable","message":"Committed result is unavailable under current access","retryable":false}});
            }
        }
        let mut counts = json!({"total":entries.len()});
        for state in ["succeeded", "failed", "not_executed", "unknown"] {
            counts[state] = json!(
                entries
                    .iter()
                    .filter(|entry| entry["state"] == state)
                    .count()
            );
        }
        Ok(Completion::Rollback(
            json!({"operation_id":self.key,"state":row.status,"counts":counts,"results":results,"expires_at":row.metadata["expires_at"]}),
        ))
    }
}

pub(super) async fn read(caller: &Caller<'_>, raw: &Value) -> ToolResult<Value> {
    let invalid = || {
        member_error(
            "invalid_request",
            "Provide exactly one operation_id or operation_key",
        )
    };
    if raw.as_object().map(|o| o.len()) != Some(1) {
        return Ok(invalid());
    }
    let operation = match (raw["operation_key"].as_str(), raw["operation_id"].as_str()) {
        (Some(key), None) if (1..=200).contains(&key.chars().count()) => {
            Operation::new(caller, key, READ, raw)
        }
        (None, Some(id)) if !id.is_empty() => {
            let mut op = Operation::new(caller, "", READ, raw);
            op.key = id.to_owned();
            op
        }
        _ => return Ok(invalid()),
    };
    run(
        &caller.scan.queue.mysql,
        async |tx| {
            let query = format!(
                "{} AND loop_items.kind = 'board_operation'",
                sql(&operation.key, false)
            );
            let row: Option<MysqlRow> = tx.fetch_optional(query, ()).await.map_err(unavailable)?;
            let Some(receipt) = row
                .map(|r| operation.owned_receipt(r))
                .transpose()
                .map_err(unavailable)?
                .flatten()
            else {
                return Ok(Completion::Rollback(member_error(
                    "not_found",
                    "Target is unavailable",
                )));
            };
            operation.view_on(tx, Some(receipt)).await
        },
        || "Board data unavailable",
    )
    .await
}
