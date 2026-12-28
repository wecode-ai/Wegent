// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Attachment persistence shared by download handlers and context importers.
//! Callers enforce access before reading a payload.

pub mod context;
pub mod crypto;
mod storage;

pub use storage::{
    MinioStorageError, extract_attachment_id, get_attachment_binary_data,
    get_attachment_binary_data_with_diagnostics,
};
