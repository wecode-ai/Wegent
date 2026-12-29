// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Credential validation shared between subscription management and polling.
use serde_json::Value;

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("").trim()
}

pub fn polling_provider_token(key: &str, source: &str, config: &Value) -> Result<String, String> {
    let credential = &config["credential"];
    if !credential.is_object() {
        return Err(String::from(
            "Project provider credential is not configured",
        ));
    }
    let token = if credential["version"] == 1 && credential["algorithm"] == "aes-256-cbc" {
        let ciphertext = text(&credential["ciphertext"]);
        if ciphertext.is_empty() {
            return Err(String::from("provider credential ciphertext is required"));
        }
        let token =
            wegent_identity::sensitive_data::decrypt_sensitive_data(ciphertext).map_err(|_| {
                String::from(
                    "legacy provider credentials require GIT_TOKEN_AES_KEY and GIT_TOKEN_AES_IV",
                )
            })?;
        if token.is_empty() || token == ciphertext {
            return Err(String::from("provider credential decryption failed"));
        }
        token
    } else {
        let credential: crate::board_snapshot::external_provider::ProviderCredential =
            serde_json::from_value(credential.clone())
                .map_err(|_| String::from("unsupported provider credential format"))?;
        let domain = text(&config["domain"]);
        let domain = if domain.is_empty() {
            if source == "github" {
                "github.com"
            } else {
                "gitlab.com"
            }
        } else {
            domain
        };
        let expected = format!("{source}:{domain}:{}", text(&config["repository"]));
        if credential.context != expected {
            return Err(String::from(
                "provider credential context does not match project",
            ));
        }
        crate::board_snapshot::external_provider::decrypt_provider_token(key, &credential)?
    };
    if token.is_empty() {
        Err(String::from(
            "Project provider credential is not configured",
        ))
    } else {
        Ok(token)
    }
}
