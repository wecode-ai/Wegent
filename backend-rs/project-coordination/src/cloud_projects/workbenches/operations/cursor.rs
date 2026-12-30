// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Authenticated pagination boundaries can contain private records.

use super::{FastApiError, invalid, unavailable};
use aes_gcm::{
    Aes256Gcm,
    aead::{Aead, KeyInit},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};

pub(in super::super) fn cipher(
    namespace: &[u8],
    secret: &str,
    project: i64,
    user: i32,
) -> Result<Aes256Gcm, FastApiError> {
    if secret.is_empty() {
        return Err(unavailable());
    }
    let mut key = Sha256::new();
    key.update(namespace);
    key.update(project.to_be_bytes());
    key.update(user.to_be_bytes());
    key.update(secret);
    Ok(Aes256Gcm::new(&key.finalize()))
}

pub(in super::super) fn seal(key: &Aes256Gcm, id: &str) -> Result<String, FastApiError> {
    let mut nonce = [0u8; 12];
    getrandom::getrandom(&mut nonce).map_err(|_| FastApiError::internal())?;
    let encrypted = key
        .encrypt((&nonce).into(), id.as_bytes())
        .map_err(|_| invalid())?;
    Ok(URL_SAFE_NO_PAD.encode([nonce.as_slice(), &encrypted].concat()))
}

pub(in super::super) fn open(key: &Aes256Gcm, token: &str) -> Result<String, FastApiError> {
    if token.is_empty() {
        return Ok(String::new());
    }
    let bytes = URL_SAFE_NO_PAD.decode(token).map_err(|_| invalid())?;
    let (nonce, ciphertext) = bytes.split_at_checked(12).ok_or_else(invalid)?;
    let nonce: &[u8; 12] = nonce.try_into().map_err(|_| invalid())?;
    let id = key
        .decrypt(nonce.into(), ciphertext)
        .map_err(|_| invalid())?;
    String::from_utf8(id).map_err(|_| invalid())
}
