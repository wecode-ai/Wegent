// SPDX-License-Identifier: Apache-2.0

use super::{item_type, string_field};
use crate::{image_generation::materialize_generated_image, logging::log_executor_event};
use serde_json::{json, Map, Value};

pub(super) struct ImageGenerationRenderContext<'a> {
    pub(super) device_id: &'a str,
    pub(super) workspace_path: &'a str,
}

pub(super) fn insert_image_generation_render_payload(
    object: &mut Map<String, Value>,
    item: &Value,
    context: ImageGenerationRenderContext<'_>,
) {
    if is_images_mcp_tool(item) {
        insert_mcp_images(object, item, context);
        return;
    }
    if item_type(item) != "imagegeneration" {
        return;
    }

    let mut payload = Map::from_iter([(
        "kind".to_owned(),
        Value::String("image_generation".to_owned()),
    )]);
    if let Some(prompt) =
        string_field(item, "revisedPrompt").or_else(|| string_field(item, "revised_prompt"))
    {
        payload.insert("revisedPrompt".to_owned(), Value::String(prompt));
    }

    let saved_path = string_field(item, "savedPath").or_else(|| string_field(item, "saved_path"));
    if let Some(saved_path) = saved_path.as_deref() {
        match materialize_generated_image(saved_path, context.workspace_path) {
            Ok(artifact) => {
                payload.insert("mimeType".to_owned(), Value::String(artifact.mime_type));
                payload.insert("size".to_owned(), json!(artifact.size));
                payload.insert("width".to_owned(), json!(artifact.width));
                payload.insert("height".to_owned(), json!(artifact.height));
                payload.insert(
                    "source".to_owned(),
                    json!({
                        "type": "workspace_file",
                        "deviceId": context.device_id,
                        "workspacePath": artifact.workspace_path,
                        "path": artifact.relative_path,
                    }),
                );
            }
            Err(error) => {
                log_executor_event(
                    "image generation artifact materialization failed",
                    &[
                        ("saved_path", saved_path.to_owned()),
                        ("workspace_path", context.workspace_path.to_owned()),
                        ("error", error),
                    ],
                );
            }
        }
    }

    object.insert("render_payload".to_owned(), Value::Object(payload));
}

pub(super) fn is_images_mcp_tool(item: &Value) -> bool {
    matches!(
        item_type(item).as_str(),
        "mcptoolcall" | "mcpcall" | "mcptoolcallbegin" | "mcptoolcallend"
    ) && item
        .get("server")
        .or_else(|| item.pointer("/invocation/server"))
        .and_then(Value::as_str)
        == Some(crate::image_generation_host::SERVER_NAME)
        && matches!(
            item.get("tool")
                .or_else(|| item.pointer("/invocation/tool"))
                .and_then(Value::as_str),
            Some("generate" | "edit")
        )
}

fn insert_mcp_images(
    object: &mut Map<String, Value>,
    item: &Value,
    context: ImageGenerationRenderContext<'_>,
) {
    let result = &item["result"];
    let result = result
        .get("Ok")
        .or_else(|| result.get("ok"))
        .unwrap_or(result);
    let data = result
        .get("structuredContent")
        .or_else(|| result.get("structured_content"));
    let Some(reported) = data.and_then(|data| data["images"].as_array()) else {
        object.insert("render_payload".into(), json!({"kind":"image_generation"}));
        return;
    };
    let mut images = Vec::new();
    for image in reported {
        let Some(path) = image["absolute_path"].as_str() else {
            continue;
        };
        let authorized = std::path::Path::new(path)
            .canonicalize()
            .ok()
            .zip(
                std::path::Path::new(context.workspace_path)
                    .canonicalize()
                    .ok(),
            )
            .is_some_and(|(file, workspace)| file.starts_with(workspace));
        if !authorized {
            continue;
        }
        match materialize_generated_image(path, context.workspace_path) {
            Ok(artifact) => images.push(json!({
                "kind":"image_generation", "mimeType":artifact.mime_type, "size":artifact.size,
                "width":artifact.width, "height":artifact.height, "revisedPrompt":image["revised_prompt"],
                "source":{"type":"workspace_file","deviceId":context.device_id,
                    "workspacePath":artifact.workspace_path,"path":artifact.relative_path},
            })),
            Err(error) => log_executor_event("image tool artifact is unavailable", &[("error",error)]),
        }
    }
    let mut payload = json!({"kind":"image_generation","images":images});
    if data.is_some_and(|data| data["generation_completed"] == true) {
        payload["generation_completed"] = Value::Bool(true);
    }
    object.insert("render_payload".into(), payload);
}
