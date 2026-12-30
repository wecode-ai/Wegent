// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use serde_json::Value;

use crate::http_compat::{
    FastApiError,
    validation::{Rule, defaulted, optional, required, validate},
};

pub(super) struct StartRequest {
    pub(super) channel: i64,
    pub(super) bind_private: bool,
    pub(super) bind_group: bool,
}

impl StartRequest {
    pub(super) fn parse(mut body: Value) -> Result<Self, FastApiError> {
        validate(
            &mut body,
            &[
                required("channel_id", Rule::Integer),
                defaulted("bind_private", Rule::Boolean),
                defaulted("bind_group", Rule::Boolean),
            ],
        )?;
        Ok(Self {
            channel: body["channel_id"]
                .as_i64()
                .ok_or_else(FastApiError::unhandled)?,
            bind_private: body["bind_private"].as_bool().unwrap_or(true),
            bind_group: body["bind_group"].as_bool().unwrap_or(false),
        })
    }
}

pub(super) struct CancelRequest {
    pub(super) channel: i64,
    pub(super) session: Option<String>,
    pub(super) clear_group: bool,
}

impl CancelRequest {
    pub(super) fn parse(mut body: Value) -> Result<Self, FastApiError> {
        validate(
            &mut body,
            &[
                required("channel_id", Rule::Integer),
                optional("session_id", Rule::Text),
                defaulted("clear_group_binding", Rule::Boolean),
            ],
        )?;
        Ok(Self {
            channel: body["channel_id"]
                .as_i64()
                .ok_or_else(FastApiError::unhandled)?,
            session: body["session_id"].as_str().map(str::to_owned),
            clear_group: body["clear_group_binding"].as_bool().unwrap_or(false),
        })
    }
}
