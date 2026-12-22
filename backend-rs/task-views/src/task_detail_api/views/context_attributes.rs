// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Subtask list context properties from ORM attribute validation.

use super::{ContextBriefResponse, ContextRow, OpaqueJson, render_context};

/// The list response validates ORM attributes directly, without applying
/// the type-specific display fields used by task details.
pub(crate) fn context_from_attributes(context: &ContextRow) -> ContextBriefResponse {
    let properties = context
        .subtask_contexts_type_data
        .as_ref()
        .and_then(|value| value.0.project::<ContextProperties>())
        .unwrap_or_default();
    ContextBriefResponse {
        file_extension: properties.file_extension.to_raw_value(),
        file_size: properties.file_size.to_raw_value(),
        mime_type: properties.mime_type.to_raw_value(),
        knowledge_id: properties.knowledge_id.to_raw_value(),
        document_count: properties.document_count.to_raw_value(),
        ..render_context(context, None)
    }
}

/// Property getters in shared/models/db/subtask_context.py use dict.get
/// defaults for absent keys only. Explicit JSON nulls stay null.
#[derive(serde::Deserialize)]
#[serde(default)]
struct ContextProperties {
    file_extension: OpaqueJson,
    file_size: OpaqueJson,
    mime_type: OpaqueJson,
    knowledge_id: OpaqueJson,
    document_count: OpaqueJson,
}

impl Default for ContextProperties {
    fn default() -> Self {
        Self {
            file_extension: OpaqueJson::from_serializable(""),
            file_size: OpaqueJson::from_serializable(0),
            mime_type: OpaqueJson::from_serializable(""),
            knowledge_id: OpaqueJson::from_serializable(0),
            document_count: OpaqueJson::from_serializable(0),
        }
    }
}
