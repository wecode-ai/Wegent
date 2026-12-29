// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::ApiResult;
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Source {
    pub source_type: &'static str,
    pub collection_modes: &'static [&'static str],
    pub resource_types: [&'static str; 1],
    event_types: &'static [&'static str],
    execution_targets: &'static [&'static str],
    name_key: &'static str,
    description_key: &'static str,
}

const REPOSITORY_MODES: &[&str] = &["webhook", "poll", "hybrid"];
const REPOSITORY_TARGETS: &[&str] = &["continue_binding", "create_issue"];
pub(super) const SOURCES: &[Source] = &[
    Source {
        source_type: "github",
        collection_modes: REPOSITORY_MODES,
        resource_types: ["repository"],
        event_types: &[
            "change_request.checks_failed",
            "change_request.checks_completed",
            "change_request.merge_conflict",
            "change_request.review_submitted",
            "change_request.comment_created",
            "change_request.merged",
        ],
        execution_targets: REPOSITORY_TARGETS,
        name_key: "event_sources.github.name",
        description_key: "event_sources.github.description",
    },
    Source {
        source_type: "gitlab",
        collection_modes: REPOSITORY_MODES,
        resource_types: ["project"],
        event_types: &[
            "change_request.checks_failed",
            "change_request.merge_conflict",
            "change_request.comment_created",
            "change_request.merged",
        ],
        execution_targets: REPOSITORY_TARGETS,
        name_key: "event_sources.gitlab.name",
        description_key: "event_sources.gitlab.description",
    },
    Source {
        source_type: "wework",
        collection_modes: &["internal"],
        resource_types: ["project_space"],
        event_types: &["task.created", "task.tag_added", "task.status_changed"],
        execution_targets: &["existing_issue"],
        name_key: "event_sources.wework.name",
        description_key: "event_sources.wework.description",
    },
    Source {
        source_type: "generic",
        collection_modes: &["webhook"],
        resource_types: ["endpoint"],
        event_types: &["document.changed"],
        execution_targets: &["create_issue"],
        name_key: "event_sources.generic.name",
        description_key: "event_sources.generic.description",
    },
];

#[brz_http_server::get("/api/v1/cloud-projects/event-sources/catalog", access = public, group = project_coordination)]
async fn catalog() -> ApiResult<&'static [Source]> {
    Ok(SOURCES)
}
