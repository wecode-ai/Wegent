// SPDX-License-Identifier: Apache-2.0

use std::{collections::BTreeMap, sync::Arc};

use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncWrite};

use crate::image_generation::{generate_images, ImageGenerationError, ImageRequest};

use super::{providers, Context, SERVER_NAME};

pub(super) async fn serve(
    context: Context,
    input: impl AsyncBufRead + Unpin,
    output: impl AsyncWrite + Unpin,
) -> Result<(), String> {
    let context = Arc::new(context);
    crate::mcp_stdio::serve(input, output, move |request| {
        let context = Arc::clone(&context);
        async move { handle(&context, request).await }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image_generation::ImageProvider;
    use axum::{routing::post, Json, Router};
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use image::{DynamicImage, ImageFormat};
    use std::{collections::BTreeSet, io::Cursor};

    #[tokio::test]
    async fn image_generation_tool_results_keep_route_metadata_without_credentials() {
        let mut bytes = Cursor::new(Vec::new());
        DynamicImage::new_rgba8(2, 3)
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        let image = STANDARD.encode(bytes.into_inner());
        let server = Router::new().route(
            "/v1/images/generations",
            post(move |Json(request): Json<Value>| async move {
                let mut data = vec![json!({"b64_json":image})];
                if request["n"] == 2 {
                    data.push(json!({"b64_json":"invalid-base64"}));
                }
                Json(json!({"created":7,"data":data}))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async { axum::serve(listener, server).await.unwrap() });
        let workspace = tempfile::tempdir().unwrap();
        let context = Context {
            home: workspace.path().to_path_buf(),
            workspace: workspace.path().to_path_buf(),
            default_provider: Some(ImageProvider {
                base_url,
                api_key: Some("private-image-key".to_owned()),
                default_model: Some("default-image".to_owned()),
            }),
            project_plugins: BTreeSet::new(),
        };
        for (arguments, model, failed) in [
            (
                json!({"prompt":"Draw","model":"chosen-image"}),
                "chosen-image",
                false,
            ),
            (json!({"prompt":"Draw","n":2}), "default-image", true),
        ] {
            let result = call(&context, "generate", arguments).await.unwrap();
            assert_eq!(result["structuredContent"]["provider"], "openai");
            assert_eq!(result["structuredContent"]["model"], model);
            assert_eq!(result["isError"], failed);
            assert_eq!(
                result["structuredContent"]["images"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
            assert!(!result.to_string().contains("private-image-key"));
        }
        server.abort();
    }
}

async fn handle(context: &Context, request: Value) -> Option<Value> {
    let id = request.get("id")?.clone();
    let response = match request["method"].as_str().unwrap_or_default() {
        "initialize" => json!({
            "protocolVersion":"2024-11-05", "capabilities":{"tools":{"listChanged":false}},
            "serverInfo":{"name":SERVER_NAME,"version":env!("CARGO_PKG_VERSION")},
            "instructions":"Use these tools for configured OpenAI-compatible image generation providers. Return the saved absolute image paths as Markdown images. Editing uses original files from this conversation; do not use thumbnails or base64 in prompts. Select provider explicitly when the user mentions a plugin. For subsequent edits, reuse the provider and model from the source image's tool result unless the user explicitly changes them. Never retry an uncertain generation automatically.",
        }),
        "ping" => json!({}),
        "tools/list" => json!({"tools":tools(context)}),
        "tools/call" => {
            let name = request
                .pointer("/params/name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let arguments = request
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call(context, name, arguments).await {
                Ok(result) => result,
                Err(message) => json!({"isError":true,"content":[{"type":"text","text":message}]}),
            }
        }
        _ => {
            return Some(crate::mcp_stdio::error_response(
                id,
                -32601,
                "Unknown image tool method",
            ))
        }
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":response}))
}

fn tools(context: &Context) -> Vec<Value> {
    let mut available = BTreeMap::new();
    if context.default_provider.is_some() {
        available.insert(
            "openai".to_owned(),
            "Configured OpenAI Images endpoint".to_owned(),
        );
    }
    match providers::discover(&context.home, &context.project_plugins) {
        Ok(plugins) => {
            available.extend(
                plugins
                    .providers
                    .into_iter()
                    .map(|(id, plugin)| (id, plugin.display_name)),
            );
            available.extend(
                plugins
                    .unavailable
                    .into_iter()
                    .map(|(id, error)| (format!("Unavailable {id}"), error)),
            );
        }
        Err(error) => {
            available.insert("configuration_error".into(), error);
        }
    }
    let description = format!("Available image providers: {}. Provider capabilities vary; unsupported explicit options return errors. Image model is independent of the conversation model. For edits, reuse the source image tool result's provider and model unless the user explicitly chooses another service or model. Do not automatically resubmit generation when its outcome is unknown or generation already completed.", serde_json::to_string(&available).unwrap_or_default());
    ["generate", "edit"].into_iter().map(|name| {
        let mut properties = json!({
            "provider":{"type":"string","description":"Provider identity. Defaults to openai. Use the named plugin identity when explicitly requested."},
            "model":{"type":"string","description":"Image model or plugin model alias; defaults to the provider model."},
            "prompt":{"type":"string","description":"Complete visual requirements, with input image order and what to preserve for edits."},
            "size":{"type":"string"}, "n":{"type":"integer","minimum":1},
            "quality":{"type":"string"}, "background":{"type":"string"},
            "output_format":{"type":"string"}, "output_compression":{"type":"integer"},
            "moderation":{"type":"string"}, "input_fidelity":{"type":"string"},
            "response_format":{"type":"string","enum":["url","b64_json"]},
            "user":{"type":"string"},
            "safety_identifier":{"type":"string"},
        });
        let required = if name == "edit" {
            properties["image"] = json!({"type":"array","minItems":1,"items":{"type":"string"},"description":"Ordered absolute paths of original images; first image is the edit target when applicable."});
            properties["mask"] = json!({"type":"string","description":"Optional original mask file path, when supported by the provider."});
            vec!["prompt", "image"]
        } else { vec!["prompt"] };
        json!({"name":name,"description":description,
            "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false},
            "annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":true},
        })
    }).collect()
}

async fn call(context: &Context, name: &str, mut arguments: Value) -> Result<Value, String> {
    if !matches!(name, "generate" | "edit") {
        return Err("Unknown image tool".into());
    }
    let object = arguments
        .as_object_mut()
        .ok_or("Image arguments must be an object")?;
    let provider_id = match object.remove("provider") {
        None => "openai".to_owned(),
        Some(Value::String(id)) => id,
        Some(_) => return Err("Image provider must be a string".into()),
    };
    let request: ImageRequest = serde_json::from_value(arguments)
        .map_err(|error| format!("Invalid image arguments: {error}"))?;
    if (name == "edit") != !request.image.is_empty() {
        return Err("edit requires original image paths; generate must not include images".into());
    }
    let process;
    let provider = if provider_id == "openai" {
        context.default_provider.as_ref().ok_or("Configure an OpenAI-compatible model with API credentials and enable image generation first")?
    } else {
        let mut plugins = providers::discover(&context.home, &context.project_plugins)?;
        if let Some(error) = plugins.unavailable.get(&provider_id) {
            return Err(error.clone());
        }
        let plugin = plugins
            .providers
            .remove(&provider_id)
            .ok_or("The selected image provider plugin is unavailable or disabled")?;
        process = providers::start(&plugin).await?;
        &process.provider
    };
    let model = request.model.as_ref().or(provider.default_model.as_ref());
    let (mut structured, failed) = match generate_images(provider, &request, &context.workspace)
        .await
    {
        Ok(result) => (
            serde_json::to_value(result).map_err(|error| error.to_string())?,
            false,
        ),
        Err(error @ ImageGenerationError::OutputProcessing { .. }) => {
            let message = error.to_string();
            let ImageGenerationError::OutputProcessing {
                created, images, ..
            } = error
            else {
                unreachable!()
            };
            (
                json!({"created":created,"images":images,"generation_completed":true,"error":message}),
                true,
            )
        }
        Err(error) => return Err(error.to_string()),
    };
    let metadata = structured
        .as_object_mut()
        .ok_or("Invalid image tool result")?;
    metadata.insert("provider".to_owned(), json!(provider_id));
    metadata.insert("model".to_owned(), json!(model));
    Ok(
        json!({"isError":failed,"content":[{"type":"text","text":serde_json::to_string(&structured).map_err(|error| error.to_string())?}],"structuredContent":structured}),
    )
}
