// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Model Context Protocol (MCP) streamable-HTTP endpoints.
//!
//! The Wegent backend mounts one FastMCP server per MCP feature under
//! `/api/mcp/<name>/sse` (`app/mcp_server/server.py`). Each mount serves the
//! MCP streamable-HTTP transport in stateless mode: `GET` for the
//! server-to-client SSE stream, `POST` for JSON-RPC messages, and `DELETE` for
//! explicit session termination (not used in stateless mode). This module owns
//! the shared transport framing and the per-server JSON-RPC behavior.

#![forbid(unsafe_code)]

mod cards;
mod discovery;
mod image;
mod interactive_form_question;
mod media_understanding;
mod media_understanding_tool;
mod prompt_optimization;
mod system;
mod video;

use std::sync::Arc;
use wegent_access::permissions;
use wegent_attachments as attachments;
use wegent_attachments::external_media::ExternalPlaybackResolver;
use wegent_attachments::upload::AttachmentUploadBackend;
use wegent_backend_config as config;
use wegent_backend_persistence::task_routing;
#[cfg(test)]
use wegent_backend_test_support as sql_test_support;
use wegent_execution_request::RequestServices;
use wegent_identity::{auth, task_token};
use wegent_mcp_transport::{protocol, tools, transport};
use wegent_python_compat::json_compat;
use wegent_socket_events::socketio_emit;
use wegent_task_store::task_store;
use wegent_video_jobs::{FinishExecution, VideoJobs};

pub use cards::CardTools;
pub use image::client as image_client;
pub use interactive_form_question::{InteractiveFormQuestionNormalizer, InteractiveFormRegistry};

brz_http_server::registry!(
    dependencies(
        mysql: brz_mysql::MysqlService,
        redis: Option<brz_redis::RedisService>,
        auth_config: config::AuthConfig,
        task_store: Arc<dyn task_store::TaskStore>,
        execution_requests: Arc<RequestServices>,
        image_http: brz_http::Client,
        attachment_upload: Arc<dyn AttachmentUploadBackend>,
        external_playback: Arc<dyn ExternalPlaybackResolver>,
        video_jobs: Arc<VideoJobs>,
        finish_execution: Arc<dyn FinishExecution>,
        card_tools: CardTools,
        interactive_form: InteractiveFormRegistry,
    ),
    auth = auth::AppAuthenticator
);

#[expect(clippy::too_many_arguments, reason = "Explicit dependencies")]
pub fn routes(
    execution_requests: Arc<RequestServices>,
    image_http: brz_http::Client,
    attachment_upload: Arc<dyn AttachmentUploadBackend>,
    external_playback: Arc<dyn ExternalPlaybackResolver>,
    video_jobs: Arc<VideoJobs>,
    finish_execution: Arc<dyn FinishExecution>,
    card_tools: CardTools,
    interactive_form: InteractiveFormRegistry,
) -> Result<brz_http_server::Router<auth::AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(
        mysql = execution_requests.mysql.clone(),
        redis = execution_requests.redis.clone(),
        auth_config = execution_requests.auth.clone(),
        task_store = execution_requests.task_store.clone(),
        execution_requests,
        image_http,
        attachment_upload,
        external_playback,
        video_jobs,
        finish_execution,
        card_tools,
        interactive_form
    )
}
/// Registered paths and HTTP method bits used to verify the active gateway route table.
pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_http_apis::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
