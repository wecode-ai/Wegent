// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `POST /api/model-runtime/responses` — the stateless model runtime.
//!
//! Mirrors `app/api/endpoints/adapter/model_runtime.py`,
//! `app/services/model_runtime/stateless_runtime_service.py`, and
//! `app/services/chat_shell_model_service.py`. A `model_ref` request resolves
//! the Model CRD through `resolve_llm_proxy_model_config`'s read half and
//! forwards the processed `model_config` to the deployment's chat-shell
//! `/v1/responses`; without a `model_ref` the caller's model and config pass
//! through unchanged.

pub(crate) mod chat_shell;
mod handler;
mod request;

#[cfg(test)]
mod tests;
