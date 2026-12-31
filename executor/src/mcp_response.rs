// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Cache only context-independent MCP catalogs. The caller still selects
//! the authorized catalog and supplies the request ID on every response.

use serde::Serialize;
use serde_json::{
    json,
    value::{to_raw_value, RawValue},
    Value,
};

pub(crate) struct ToolList(Box<RawValue>);

impl ToolList {
    pub(crate) fn new<T: Serialize>(tools: &[T]) -> Self {
        #[derive(Serialize)]
        struct Body<'a, T> {
            tools: &'a [T],
        }
        Self(to_raw_value(&Body { tools }).expect("static MCP tools are JSON"))
    }

    pub(crate) fn response(&'static self, id: Value) -> McpResponse {
        McpResponse::ToolList {
            jsonrpc: "2.0",
            id,
            result: &self.0,
        }
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum McpResponse {
    Json(Value),
    ToolList {
        jsonrpc: &'static str,
        id: Value,
        result: &'static RawValue,
    },
}

#[cfg(test)]
impl McpResponse {
    pub(crate) fn into_value(self) -> Value {
        serde_json::to_value(self).unwrap()
    }
}

pub(crate) fn result_response(id: Value, result: Value) -> McpResponse {
    let mut response = json!({"jsonrpc": "2.0", "id": id});
    response["result"] = result;
    McpResponse::Json(response)
}

pub(crate) fn error_response(id: Value, code: i64, message: &str) -> McpResponse {
    McpResponse::Json(
        json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}),
    )
}
