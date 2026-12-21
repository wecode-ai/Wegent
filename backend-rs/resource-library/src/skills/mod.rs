// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/v1/kinds/{kind}/skills/{skill_id}/download`.

pub mod auth;
pub mod entity_resolution;
pub mod internal_binary;
pub mod skill_bindings;
pub mod skill_download;

mod skill_options;
mod skills_api;

pub use wegent_capabilities::skills_unified;

mod input;
mod update;
pub(crate) use update::invalidate_kind;
