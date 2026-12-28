// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authentication principals and user lookup independent of application assembly.

#![forbid(unsafe_code)]

pub mod auth;
pub mod flexible_auth;
mod flexible_auth_error;
pub mod headers;
pub mod internal_auth;
pub mod jwt_compat;
pub mod marketplace_upload;
pub mod model_delegation;
pub mod personal_key;
pub mod runtime_model_auth;
pub mod sensitive_data;
pub mod share_token;
pub mod user_reader;
pub mod user_summary;
pub use wegent_backend_config as config;
pub use wegent_backend_persistence::{request_sql, sql_support};
pub use wegent_http_compat as http_compat;

use std::sync::Arc;

/// The complete credential-verification dependency set, captured after deployment injection.
pub struct AuthServices {
    pub auth: config::AuthConfig,
    pub mysql: brz_mysql::MysqlService,
    /// Anonymous login may skip the bootstrap read once startup found no pending setup.
    pub admin_password_setup_required_at_startup: Option<bool>,
    pub jwt_secret_keys: Vec<Arc<str>>,
    pub jwt_algorithm: String,
    pub internal_chat: config::InternalChatConfig,
    pub user_reader: Arc<dyn user_reader::UserByIdReader>,
    pub runtime_model_keys: Arc<dyn runtime_model_auth::PersonalModelKeyReader>,
}

#[cfg(test)]
pub use wegent_backend_test_support as sql_test_support;

pub mod repository_credentials;

pub mod wework_auth_tokens;

pub mod task_token;

pub mod access_token;

/// Generate a URL-safe token from the requested number of random bytes.
pub fn random_token_urlsafe(byte_count: usize) -> String {
    use base64::Engine;
    let mut bytes = vec![0u8; byte_count];
    if getrandom::getrandom(&mut bytes).is_err() {
        return String::new();
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}
