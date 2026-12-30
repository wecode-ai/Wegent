// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Shared knowledge access checks for attachments and execution context.
#![forbid(unsafe_code)]

use wegent_access::permissions;
#[cfg(test)]
use wegent_backend_test_support as sql_test_support;
use wegent_http_compat as http_compat;
use wegent_python_compat::py_set_order;
use wegent_resource_store::crd;

mod attachment_access;
pub mod knowledge_artifacts;
pub mod knowledge_bases_all_grouped;
pub mod knowledge_documents_content;
pub use attachment_access::check_knowledge_base_access;
