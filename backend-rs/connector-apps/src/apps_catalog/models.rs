// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Response models for `GET /api/connector-apps`.
//!
//! Mirrors `ConnectorAppResponse` in `app/schemas/connector.py`. Field order is
//! the pydantic declaration order, which is the serialized wire order. The
//! nested connection view reuses the shared `ConnectorConnectionResponse`
//! projection.
use serde::Serialize;

use crate::apps_installed::models::ConnectionResponse;

/// `ConnectorAppResponse`.
#[derive(Debug, Serialize)]
pub struct ConnectorAppResponse {
    pub id: i64,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub icon_url: Option<String>,
    pub auth_type: String,
    pub tool_loading_mode: String,
    pub keywords: Vec<String>,
    pub connection: ConnectionResponse,
    /// A stored OAuth grant with a refresh token can be renewed without
    /// opening the consent flow (`user_response`).
    pub can_refresh: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_fields: Option<Vec<crate::profiles::CredentialField>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_revision: Option<String>,
    /// Match a public MCP address without returning provider configuration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth_resource_sha256: Option<String>,
}
