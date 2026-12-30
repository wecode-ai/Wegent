// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Task CRD JSON transforms for `PUT /api/tasks/{task_id}`.
//!
//! `update_task` mutates the validated `Task` model and persists
//! `task_crd.model_dump(mode="json", exclude_none=True)`, which re-serializes
//! every model field in the schema's declaration order and drops null fields.
//! These helpers apply the same update rules to the stored JSON, re-render it
//! in that order, and serialize it with [`python_json_value`] so the persisted
//! document matches the source's `json.dumps` rendering.

use brz_json::FieldState as _;
use serde_json::Value;

use super::models::TaskUpdateBody;
use brz_json::{JsonNull, OpaqueJson};
use wegent_python_compat::json_compat::python_json_value;
use wegent_resource_store::crd::CrdDocument;

/// `TaskStatus` final states that reject a move to a non-final state.
const FINAL_STATES: [&str; 4] = ["COMPLETED", "FAILED", "CANCELLED", "DELETE"];
/// `TaskStatus` non-final states blocked after a final state.
const NON_FINAL_STATES: [&str; 3] = ["PENDING", "RUNNING", "CANCELLING"];

/// Apply `update_task`'s field rules to the stored CRD JSON.
pub(crate) fn apply_update(
    task_json: &mut Value,
    update: &TaskUpdateBody,
    now: &str,
    completed: Option<&str>,
) {
    if !task_json.is_object() {
        *task_json = empty_object();
    }

    if update.title.is_present() || update.prompt.is_present() {
        let spec = ensure_object(task_json, "spec");
        if let Some(title) = update.title.value() {
            set(spec, "title", Value::String(title.clone()));
        }
        if let Some(prompt) = update.prompt.value() {
            set(spec, "prompt", Value::String(prompt.clone()));
        }
    }

    // `_update_task_status`: status transitions are protected, progress,
    // result, and errorMessage are applied unconditionally. Only reached when
    // the stored CRD carries a status object.
    if task_json.get("status").is_some_and(Value::is_object) {
        let status = ensure_object(task_json, "status");
        if let Some(new_status) = update.status.value() {
            let current = status
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let allowed = if current == "CANCELLING" {
                matches!(new_status.as_str(), "CANCELLED" | "FAILED")
            } else if FINAL_STATES.contains(&current) {
                !NON_FINAL_STATES.contains(&new_status.as_str())
            } else {
                true
            };
            if allowed {
                set(status, "status", Value::String(new_status.clone()));
            }
        }
        if let Some(progress) = update.progress.value() {
            set(status, "progress", Value::from(*progress));
        }
        if let Some(result) = update.result.value() {
            set(status, "result", result.to_value());
        }
        if let Some(error_message) = update.error_message.value() {
            set(status, "errorMessage", Value::String(error_message.clone()));
        }

        // `task_crd.status.updatedAt = datetime.now()`, and the requested
        // terminal states also refresh `completedAt`.
        set(status, "updatedAt", Value::String(now.to_owned()));
        if let Some(timestamp) = completed {
            set(status, "completedAt", Value::String(timestamp.to_owned()));
        }
    }
}

/// `_update_workspace_if_needed`: apply the git overrides to the workspace
/// CRD's repository block.
pub(crate) fn apply_workspace_update(workspace_json: &mut Value, update: &TaskUpdateBody) {
    if !workspace_json.is_object() {
        return;
    }
    let spec = ensure_object(workspace_json, "spec");
    let repository = ensure_object(spec, "repository");
    if let Some(value) = update.git_url.value() {
        set(repository, "gitUrl", Value::String(value.clone()));
    }
    if let Some(value) = update.git_repo_id.value() {
        set(repository, "gitRepoId", Value::from(*value));
    }
}

/// `Task.model_dump(mode="json", exclude_none=True)` serialized the way the
/// source's `json.dumps` renders it.
pub(crate) fn dump(task_json: &Value) -> String {
    python_json_value(&render_task(task_json))
}

/// `null` as the source's JSON null (used for fields the model leaves unset).
pub(crate) fn json_null() -> OpaqueJson {
    OpaqueJson::from_serializable(JsonNull)
}

fn render_task(task_json: &Value) -> Value {
    let document = CrdDocument::project(task_json);
    let Some(source) = task_json.as_object() else {
        return empty_object();
    };
    let mut out = empty_object();
    set(
        &mut out,
        "apiVersion",
        string_or_default(source.get("apiVersion"), "agent.wecode.io/v1"),
    );
    set(
        &mut out,
        "kind",
        string_or_default(source.get("kind"), "Task"),
    );
    if let Some(metadata) = document.metadata.as_ref() {
        set(
            &mut out,
            "metadata",
            render_metadata(metadata, source.get("metadata")),
        );
    }
    if let Some(spec) = document.spec.as_ref() {
        set(&mut out, "spec", render_spec(spec, source.get("spec")));
    }
    if let Some(status) = document.status.as_ref() {
        set(
            &mut out,
            "status",
            render_status(status, source.get("status")),
        );
    }
    out
}

fn render_metadata(
    metadata: &wegent_resource_store::crd::CrdMetadata,
    source: Option<&Value>,
) -> Value {
    let source = source.and_then(Value::as_object);
    let mut out = empty_object();
    set(
        &mut out,
        "name",
        source
            .and_then(|source| source.get("name"))
            .cloned()
            .unwrap_or_else(|| Value::String(String::new())),
    );
    set(
        &mut out,
        "namespace",
        string_or_default(source.and_then(|source| source.get("namespace")), "default"),
    );
    if let Some(display_name) = metadata
        .display_name
        .as_ref()
        .filter(|value| !value.is_null())
    {
        set(&mut out, "displayName", display_name.to_value());
    }
    if let Some(labels) = source
        .and_then(|source| source.get("labels"))
        .filter(|value| !value.is_null())
    {
        set(&mut out, "labels", labels.clone());
    }
    out
}

fn render_spec(spec: &wegent_resource_store::crd::CrdSpec, source: Option<&Value>) -> Value {
    let source = source.and_then(Value::as_object);
    let mut out = empty_object();
    opaque(&mut out, "title", spec.title.as_ref());
    opaque(&mut out, "prompt", spec.prompt.as_ref());
    present(&mut out, "teamRef", source.and_then(|s| s.get("teamRef")));
    present(
        &mut out,
        "workspaceRef",
        source.and_then(|s| s.get("workspaceRef")),
    );
    set(
        &mut out,
        "is_group_chat",
        Value::Bool(spec.is_group_chat.unwrap_or(false)),
    );
    present(
        &mut out,
        "knowledgeBaseRefs",
        source.and_then(|s| s.get("knowledgeBaseRefs")),
    );
    present(
        &mut out,
        "knowledgeBaseScopes",
        source.and_then(|s| s.get("knowledgeBaseScopes")),
    );
    set(
        &mut out,
        "externalKnowledgeRefs",
        source
            .and_then(|s| s.get("externalKnowledgeRefs"))
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new())),
    );
    if let Some(device_id) = spec.device_id.as_ref().filter(|value| !value.is_null()) {
        set(&mut out, "device_id", device_id.to_value());
    }
    present(
        &mut out,
        "execution",
        source.and_then(|s| s.get("execution")),
    );
    present(&mut out, "fork", source.and_then(|s| s.get("fork")));
    present(
        &mut out,
        "currentStage",
        source.and_then(|s| s.get("currentStage")),
    );
    out
}

fn render_status(status: &wegent_resource_store::crd::CrdStatus, source: Option<&Value>) -> Value {
    let source = source.and_then(Value::as_object);
    let mut out = empty_object();
    set(
        &mut out,
        "state",
        string_or_default(source.and_then(|s| s.get("state")), "Available"),
    );
    present(&mut out, "message", source.and_then(|s| s.get("message")));
    set(
        &mut out,
        "status",
        string_or_default(source.and_then(|s| s.get("status")), "PENDING"),
    );
    set(
        &mut out,
        "progress",
        source
            .and_then(|s| s.get("progress"))
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| Value::from(0)),
    );
    opaque(&mut out, "result", status.result.as_ref());
    opaque(&mut out, "errorMessage", status.error_message.as_ref());
    for key in ["createdAt", "updatedAt", "completedAt"] {
        present(&mut out, key, source.and_then(|s| s.get(key)));
    }
    present(&mut out, "subTasks", source.and_then(|s| s.get("subTasks")));
    present(&mut out, "app", source.and_then(|s| s.get("app")));
    present(&mut out, "archive", source.and_then(|s| s.get("archive")));
    out
}

fn ensure_object<'a>(parent: &'a mut Value, key: &str) -> &'a mut Value {
    if !parent.get(key).is_some_and(Value::is_object) {
        set(parent, key, empty_object());
    }
    parent.get_mut(key).expect("object just written")
}

/// `out[key] = value` on a JSON object.
fn set(object: &mut Value, key: &str, value: Value) {
    if let Some(map) = object.as_object_mut() {
        map.insert(key.to_owned(), value);
    }
}

/// Insert an opaque field, dropping a present `null` (exclude_none semantics).
fn opaque(out: &mut Value, key: &str, value: Option<&OpaqueJson>) {
    if let Some(value) = value.filter(|value| !value.is_null()) {
        set(out, key, value.to_value());
    }
}

/// Insert a source field, dropping a present `null`.
fn present(out: &mut Value, key: &str, value: Option<&Value>) {
    if let Some(value) = value.filter(|value| !value.is_null()) {
        set(out, key, value.clone());
    }
}

fn empty_object() -> Value {
    Value::Object(Default::default())
}

fn string_or_default(value: Option<&Value>, default: &str) -> Value {
    match value {
        Some(Value::String(text)) => Value::String(text.clone()),
        Some(other) if !other.is_null() => other.clone(),
        _ => Value::String(default.to_owned()),
    }
}

/// `Task.model_dump(mode="json")` (without `exclude_none`) for
/// `update_task_on_cancel` (`app/services/chat/operations/cancel.py`): the
/// cancel path validates the stored CRD and dumps every model field in
/// declaration order, keeping optional fields as explicit `null`, then writes
/// the terminal status. The persisted document must therefore carry the
/// cancel status fields and the pydantic order, including the nulls the
/// `PUT /api/tasks` writer drops.
pub(crate) fn dump_on_cancel(task_json: &Value, updated_at: &str, completed_at: &str) -> String {
    let metadata = task_json.get("metadata");
    let spec = task_json.get("spec");
    let mut out = empty_object();
    set(
        &mut out,
        "apiVersion",
        string_or_default(task_json.get("apiVersion"), "agent.wecode.io/v1"),
    );
    set(
        &mut out,
        "kind",
        string_or_default(task_json.get("kind"), "Task"),
    );
    set(&mut out, "metadata", render_metadata_with_nulls(metadata));
    set(&mut out, "spec", render_spec_with_nulls(spec));
    set(
        &mut out,
        "status",
        render_cancel_status(task_json.get("status"), updated_at, completed_at),
    );
    python_json_value(&out)
}

/// `ObjectMeta` in declaration order with explicit nulls.
fn render_metadata_with_nulls(source: Option<&Value>) -> Value {
    let mut out = empty_object();
    set(&mut out, "name", field_or_null(source, "name"));
    set(
        &mut out,
        "namespace",
        source
            .and_then(|value| value.get("namespace"))
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| Value::String("default".to_owned())),
    );
    set(
        &mut out,
        "displayName",
        field_or_null(source, "displayName"),
    );
    set(&mut out, "labels", field_or_null(source, "labels"));
    out
}

/// `TaskSpec` in declaration order with explicit nulls.
fn render_spec_with_nulls(source: Option<&Value>) -> Value {
    let mut out = empty_object();
    set(&mut out, "title", field_or_null(source, "title"));
    set(&mut out, "prompt", field_or_null(source, "prompt"));
    set(&mut out, "teamRef", render_team_ref_with_nulls(source));
    set(
        &mut out,
        "workspaceRef",
        render_workspace_ref_with_nulls(source),
    );
    set(
        &mut out,
        "is_group_chat",
        source
            .and_then(|value| value.get("is_group_chat"))
            .and_then(Value::as_bool)
            .map(Value::Bool)
            .unwrap_or(Value::Bool(false)),
    );
    set(
        &mut out,
        "knowledgeBaseRefs",
        field_or_null(source, "knowledgeBaseRefs"),
    );
    set(
        &mut out,
        "knowledgeBaseScopes",
        field_or_null(source, "knowledgeBaseScopes"),
    );
    set(
        &mut out,
        "externalKnowledgeRefs",
        source
            .and_then(|value| value.get("externalKnowledgeRefs"))
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new())),
    );
    set(&mut out, "device_id", field_or_null(source, "device_id"));
    set(&mut out, "execution", field_or_null(source, "execution"));
    set(&mut out, "fork", field_or_null(source, "fork"));
    set(
        &mut out,
        "currentStage",
        field_or_null(source, "currentStage"),
    );
    out
}

/// `TeamTaskRef` in declaration order with explicit nulls.
fn render_team_ref_with_nulls(spec: Option<&Value>) -> Value {
    let Some(team_ref) = spec.and_then(|value| value.get("teamRef")) else {
        return Value::Null;
    };
    let mut out = empty_object();
    set(&mut out, "name", field_or_null(Some(team_ref), "name"));
    set(
        &mut out,
        "namespace",
        team_ref
            .get("namespace")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| Value::String("default".to_owned())),
    );
    set(
        &mut out,
        "user_id",
        field_or_null(Some(team_ref), "user_id"),
    );
    out
}

/// `WorkspaceTaskRef` in declaration order with explicit nulls.
fn render_workspace_ref_with_nulls(spec: Option<&Value>) -> Value {
    let Some(workspace_ref) = spec.and_then(|value| value.get("workspaceRef")) else {
        return Value::Null;
    };
    let mut out = empty_object();
    set(&mut out, "name", field_or_null(Some(workspace_ref), "name"));
    set(
        &mut out,
        "namespace",
        workspace_ref
            .get("namespace")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| Value::String("default".to_owned())),
    );
    out
}

/// `update_task_on_cancel`: `status.status=CANCELLED`, `errorMessage=""`,
/// `updatedAt`/`completedAt` at the two source clocks, with every other
/// `TaskStatus` field rendered in declaration order.
fn render_cancel_status(source: Option<&Value>, updated_at: &str, completed_at: &str) -> Value {
    let Some(status) = source.filter(|value| value.is_object()) else {
        return Value::Null;
    };
    let mut out = empty_object();
    set(
        &mut out,
        "state",
        status
            .get("state")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| Value::String("Available".to_owned())),
    );
    set(&mut out, "message", field_or_null(Some(status), "message"));
    set(&mut out, "status", Value::String("CANCELLED".to_owned()));
    set(
        &mut out,
        "progress",
        status
            .get("progress")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| Value::from(0)),
    );
    set(&mut out, "result", field_or_null(Some(status), "result"));
    set(&mut out, "errorMessage", Value::String(String::new()));
    set(
        &mut out,
        "createdAt",
        field_or_null(Some(status), "createdAt"),
    );
    set(&mut out, "updatedAt", Value::String(updated_at.to_owned()));
    set(
        &mut out,
        "completedAt",
        Value::String(completed_at.to_owned()),
    );
    set(
        &mut out,
        "subTasks",
        field_or_null(Some(status), "subTasks"),
    );
    set(&mut out, "app", field_or_null(Some(status), "app"));
    set(&mut out, "archive", field_or_null(Some(status), "archive"));
    out
}

/// A nested field value when present, else JSON `null` (pydantic's plain
/// `model_dump` keeps every optional field as an explicit null).
fn field_or_null(parent: Option<&Value>, key: &str) -> Value {
    parent
        .and_then(|value| value.get(key))
        .cloned()
        .unwrap_or(Value::Null)
}

#[cfg(test)]
mod cancel_dump_tests {
    use super::*;
    use serde_json::json;

    /// `update_task_on_cancel` persists the plain `model_dump(mode="json")`:
    /// pydantic order, explicit nulls, and the two cancel timestamps.
    #[test]
    fn on_cancel_dump_orders_the_model_and_keeps_explicit_nulls() {
        let stored = json!({
            "kind": "Task",
            "status": {
                "app": null,
                "state": "Available",
                "progress": 0,
                "result": {"usage": null, "value": "partial"},
                "message": null,
                "subTasks": null,
                "archive": null,
                "createdAt": "2026-12-18T16:22:48.528157",
                "errorMessage": "old",
                "status": "PENDING"
            },
            "metadata": {
                "name": "task-1",
                "labels": {"source": "chat_shell"},
                "namespace": "default",
                "displayName": null
            },
            "apiVersion": "agent.wecode.io/v1",
            "spec": {
                "fork": null,
                "prompt": "p",
                "title": "t",
                "teamRef": {"name": "team", "namespace": "default", "user_id": 0},
                "device_id": null,
                "execution": null,
                "currentStage": null,
                "workspaceRef": {"name": "ws", "namespace": "default"},
                "is_group_chat": false,
                "knowledgeBaseRefs": null,
                "knowledgeBaseScopes": null,
                "externalKnowledgeRefs": []
            }
        });
        let rendered = dump_on_cancel(
            &stored,
            "2026-12-18T18:33:39.380051",
            "2026-12-18T18:33:39.380054",
        );
        assert!(rendered.starts_with(
            r#"{"apiVersion": "agent.wecode.io/v1", "kind": "Task", "metadata": {"name": "task-1", "namespace": "default", "displayName": null, "labels": {"source": "chat_shell"}}, "spec": {"title": "t", "prompt": "p", "teamRef": {"name": "team", "namespace": "default", "user_id": 0}, "workspaceRef": {"name": "ws", "namespace": "default"}, "is_group_chat": false, "knowledgeBaseRefs": null, "knowledgeBaseScopes": null, "externalKnowledgeRefs": [], "device_id": null, "execution": null, "fork": null, "currentStage": null}, "status": {"state": "Available", "message": null, "status": "CANCELLED", "progress": 0, "result": {"usage": null, "value": "partial"}, "errorMessage": "", "createdAt": "2026-12-18T16:22:48.528157", "updatedAt": "2026-12-18T18:33:39.380051", "completedAt": "2026-12-18T18:33:39.380054", "subTasks": null, "app": null, "archive": null}}"#
        ));
    }
}
