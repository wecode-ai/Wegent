// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Temporary delivery payloads in the same transaction as the Task receipt.
//!
//! Inactive internal Kind rows keep the snapshot out of Task and Subtask JSON.
//! One bounded packet per chunk lets a reply-only transaction commit even when
//! the combined result and its original device envelope would exceed MySQL's
//! packet limit. Acknowledgement removes the chunks and receipt together.

use brz_mysql::{Json, MysqlError, MysqlResult, MysqlTransaction};
use serde_json::Value;

const KIND: &str = "TerminalDeliverySnapshot";
const GUIDANCE: &str = "terminal-guidance";
const SOURCE: &str = "terminal-source";
const CHUNK_BYTES: usize = 256 * 1024;
const INSERT_BUDGET: usize = 768 * 1024;

pub(super) struct Guidance {
    pub(super) blocks: Vec<Value>,
    encoded: String,
}

impl Guidance {
    /// The cap keeps guidance untouched or removes all non-text blocks.
    /// Retain the removed blocks in order for the existing publish-once keys.
    pub(super) fn removed(original: Option<&Value>, stored: Option<&Value>) -> Option<Self> {
        let is_guidance = |block: &Value| block["type"].as_str() == Some("guidance");
        let original = original?.get("blocks")?.as_array()?;
        if stored
            .and_then(|result| result.get("blocks"))
            .and_then(Value::as_array)
            .is_some_and(|blocks| blocks.iter().any(is_guidance))
        {
            return None;
        }
        let blocks: Vec<_> = original
            .iter()
            .filter(|block| is_guidance(block))
            .cloned()
            .collect();
        if blocks.is_empty() {
            return None;
        }
        let encoded = serde_json::to_string(&blocks).expect("guidance blocks are JSON values");
        Some(Self { blocks, encoded })
    }
}

async fn write_chunks<T: MysqlTransaction>(
    tx: &mut T,
    name: &str,
    namespace: &str,
    mut payload: &str,
) -> MysqlResult<()> {
    while !payload.is_empty() {
        let mut chunks = Vec::new();
        let mut budget = INSERT_BUDGET;
        while !payload.is_empty() {
            let end = payload.floor_char_boundary(CHUNK_BYTES.min(payload.len()));
            let (chunk, remaining) = payload.split_at(end);
            let encoded = serde_json::to_string(chunk).expect("snapshot chunk is a JSON string");
            // Reserve space for the row SQL, text arguments and packet framing.
            let bytes = encoded.len() + KIND.len() + name.len() + namespace.len() + 128;
            if bytes > budget && !chunks.is_empty() {
                break;
            }
            budget = budget.saturating_sub(bytes);
            chunks.push(encoded);
            payload = remaining;
        }
        let mut sql = "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) VALUES ".to_owned();
        let mut arguments = Vec::with_capacity(4 * chunks.len());
        for (index, chunk) in chunks.iter().enumerate() {
            if index != 0 {
                sql.push(',');
            }
            sql.push_str("(0, ?, ?, ?, ?, false, NOW(), NOW())");
            arguments.extend([KIND, name, namespace, chunk.as_str()]);
        }
        tx.execute(sql, arguments).await?;
    }
    Ok(())
}

pub(super) async fn write<T: MysqlTransaction>(
    tx: &mut T,
    name: &str,
    guidance: Option<&Guidance>,
    source: Option<&Value>,
) -> MysqlResult<()> {
    if let Some(guidance) = guidance {
        write_chunks(tx, name, GUIDANCE, &guidance.encoded).await?;
    }
    if let Some(source) = source {
        let source = source.clone();
        let encoded = tokio::task::spawn_blocking(move || source.to_string())
            .await
            .expect("device replay serialization worker failed");
        write_chunks(tx, name, SOURCE, &encoded).await?;
    }
    Ok(())
}

pub(super) type Rows = Vec<(i64, String, Json<String>)>;

fn belongs_to(name: &str, task_id: i64, subtask_id: i64) -> bool {
    name.starts_with(&format!("{task_id}:{subtask_id}:"))
}

pub(super) async fn read<T: MysqlTransaction>(
    tx: &mut T,
    name: &str,
    task_id: i64,
    subtask_id: i64,
) -> MysqlResult<Rows> {
    if !belongs_to(name, task_id, subtask_id) {
        return Err(MysqlError::RowNotFound);
    }
    tx.fetch_all(
        "SELECT id, namespace, json FROM kinds WHERE name=? AND kind=? AND user_id=0 \
         AND is_active=false AND namespace IN (?, ?)",
        (name, KIND, GUIDANCE, SOURCE),
    )
    .await
}

pub(super) async fn decode(mut rows: Rows) -> MysqlResult<(Option<Vec<Value>>, Option<Value>)> {
    tokio::task::spawn_blocking(move || {
        if rows.is_empty() {
            return Err(MysqlError::RowNotFound);
        }
        // Order by insertion ID here so MySQL does not filesort the large JSON chunks.
        rows.sort_unstable_by_key(|(id, _, _)| *id);
        let mut blocks = String::new();
        let mut source = String::new();
        for (_, namespace, Json(chunk)) in rows {
            match namespace.as_str() {
                GUIDANCE => blocks.push_str(&chunk),
                SOURCE => source.push_str(&chunk),
                _ => unreachable!("snapshot query only reads known namespaces"),
            }
        }
        fn parse<T>(
            encoded: &str,
            decode: impl FnOnce(&str) -> serde_json::Result<T>,
        ) -> MysqlResult<Option<T>> {
            if encoded.is_empty() {
                return Ok(None);
            }
            decode(encoded)
                .map(Some)
                .map_err(|error| MysqlError::InvalidQuery {
                    reason: format!("Invalid terminal delivery snapshot: {error}"),
                })
        }
        Ok((
            parse(&blocks, |value| serde_json::from_str(value))?,
            parse(&source, |value| serde_json::from_str(value))?,
        ))
    })
    .await
    .expect("terminal replay decoding worker failed")
}

pub(super) async fn remove<T: MysqlTransaction>(
    tx: &mut T,
    name: &str,
    task_id: i64,
    subtask_id: i64,
) -> MysqlResult<()> {
    if !belongs_to(name, task_id, subtask_id) {
        return Ok(());
    }
    tx.execute(
        "DELETE FROM kinds WHERE name=? AND kind=? AND is_active=false AND namespace IN (?, ?)",
        (name, KIND, GUIDANCE, SOURCE),
    )
    .await?;
    Ok(())
}
