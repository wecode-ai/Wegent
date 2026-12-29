// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! WeWork Space tools share the deployment's project and task dispatchers.
mod wework_space;

use wegent_mcp_transport::{protocol, tools, transport};
pub(crate) use wework_space::BoardResources;

#[cfg(test)]
mod transport_tests;
