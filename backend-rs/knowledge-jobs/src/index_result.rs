// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Apply an idempotent Runtime index result using the existing document row.

use serde::Deserialize;
use serde_json::{Map, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Summary {
    pub user_id: i64,
    pub user_name: String,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResultBody {
    Success {
        indexed_count: u64,
        chunks_data: Option<Map<String, Value>>,
    },
    Failed {
        error_code: Option<String>,
        error_model: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub knowledge_base_id: i64,
    pub document_id: i64,
    pub generation: i64,
    pub result: ResultBody,
    pub summary: Option<Summary>,
}

pub async fn apply(
    mysql: &brz_mysql::MysqlService,
    knowledge_base_id: i64,
    document_id: i64,
    generation: i64,
    result: ResultBody,
) -> brz_mysql::MysqlResult<&'static str> {
    let transition = super::store::complete_runtime_attempt(
        mysql,
        knowledge_base_id,
        document_id,
        generation,
        result,
        super::index::enabled("CHUNK_STORAGE_ENABLED", false),
    )
    .await?;
    Ok(transition.reason)
}
