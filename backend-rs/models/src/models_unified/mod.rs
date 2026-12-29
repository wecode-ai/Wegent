// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/models/unified`.

pub mod aggregation;
pub mod auth;
pub mod config;
pub mod generation_config;
pub mod models;
pub mod mysql;
mod shell_lookup;
pub mod state;

mod handler;
pub mod response_catalog;
mod single;

pub use state::build_state;
