// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use crate::attachments::{device_runtime_attachment_task_dir_at, AttachmentRecord};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use url::Url;

// Leave room for the prompt text, file references and JSON escaping inside the
// 16 MiB ACP frame. Larger files stay addressable as resource links.
const MAX_INLINE_BYTES: usize = 8 * 1024 * 1024;

pub(super) async fn prompt_blocks(
    task: &str,
    text: String,
    prompt: &mut Value,
    attachments: Vec<AttachmentRecord>,
    capabilities: &Value,
    allow_drafts: bool,
) -> Result<Vec<Value>, String> {
    let mut blocks = vec![json!({"type":"text"})];
    blocks[0]["text"] = Value::String(text);
    if !prompt.is_array() && attachments.is_empty() {
        return Ok(blocks);
    }
    // Move potentially large prompt data into the worker without cloning it.
    let input = prompt.take();
    let capabilities = capabilities.clone();
    let task = task.to_owned();
    let (input, blocks) = tokio::task::spawn_blocking(move || {
        let mut remaining = MAX_INLINE_BYTES;
        for item in input.as_array().into_iter().flatten() {
            if let Some(block) = inline_input(item, &capabilities, &mut remaining)? {
                blocks.push(block);
            }
        }
        let roots = if attachments.is_empty() {
            Vec::new()
        } else {
            authorized_roots(&task, allow_drafts)
        };
        for attachment in attachments {
            let Some(path) = attachment.local_path.as_deref().map(Path::new) else {
                continue;
            };
            let Ok(uri) = Url::from_file_path(path) else {
                continue;
            };
            let mime = attachment
                .mime_type
                .as_deref()
                .unwrap_or("application/octet-stream");
            if let Some(kind) = media_type(mime, &capabilities) {
                if let Some(bytes) = read_managed_attachment(path, &roots, remaining)? {
                    remaining -= bytes.len();
                    blocks.push(embedded(kind, mime, uri.as_str(), bytes));
                    continue;
                }
            }
            blocks.push(json!({
                "type": "resource_link", "uri": uri.as_str(),
                "name": attachment.original_filename, "mimeType": mime,
            }));
        }
        budget_resource_text(&mut blocks, remaining);
        Ok::<_, String>((input, blocks))
    })
    .await
    .map_err(|_| "ACP attachment preparation failed".to_owned())??;
    *prompt = input;
    Ok(blocks)
}

// The caller has already charged the raw bytes. Charge JSON escape expansion
// against the same aggregate budget, or send the original bytes as a blob.
// Base64 expansion is covered by the headroom reserved above.
fn budget_resource_text(blocks: &mut [Value], mut remaining: usize) {
    for block in blocks {
        let Some(text) = block["resource"]["text"].as_str() else {
            continue;
        };
        let quoted = text.len() + 2;
        if let Some(size) = crate::json_size::encoded_len_within(text, quoted + remaining) {
            remaining -= size - quoted;
        } else {
            let blob = STANDARD.encode(text);
            if let Some(resource) = block["resource"].as_object_mut() {
                resource.remove("text");
                resource.insert("blob".into(), Value::String(blob));
            }
        }
    }
}

fn media_type(mime: &str, caps: &Value) -> Option<&'static str> {
    match mime.split_once('/').map(|(kind, _)| kind) {
        Some("image") if caps["image"] == true => Some("image"),
        Some("audio") if caps["audio"] == true => Some("audio"),
        _ if caps["embeddedContext"] == true => Some("resource"),
        _ => None,
    }
}

fn inline_input(
    item: &Value,
    caps: &Value,
    remaining: &mut usize,
) -> Result<Option<Value>, String> {
    let kind = item["type"].as_str().unwrap_or_default();
    if kind == "resource" {
        let resource = &item["resource"];
        let uri = resource["uri"].as_str().ok_or("Missing ACP resource URI")?;
        if caps["embeddedContext"] != true {
            return Ok(Some(json!({"type":"resource_link","name":uri,"uri":uri})));
        }
        let size = if let Some(text) = resource["text"].as_str() {
            text.len()
        } else {
            encoded_size(
                resource["blob"].as_str().ok_or("Missing resource data")?,
                *remaining,
            )?
        };
        *remaining = remaining
            .checked_sub(size)
            .ok_or("ACP media exceeds the prompt limit")?;
        return Ok(Some(item.clone()));
    }
    if kind == "resource_link" {
        return Ok(Some(item.clone()));
    }
    if !matches!(
        kind,
        "image" | "input_image" | "image_url" | "audio" | "input_audio"
    ) {
        return Ok(None);
    }
    let src = item["image_url"]
        .as_str()
        .or_else(|| item["image_url"]["url"].as_str())
        .or_else(|| item["url"].as_str());
    let (mime, data) = if let Some(src) = src {
        if let Some(pair) = src
            .strip_prefix("data:")
            .and_then(|url| url.split_once(";base64,"))
        {
            pair
        } else if Url::parse(src).is_ok_and(|url| matches!(url.scheme(), "http" | "https")) {
            return Ok(Some(
                json!({"type":"resource_link","uri":src,"name":"image"}),
            ));
        } else {
            return Err("Invalid ACP image reference".into());
        }
    } else {
        let mime = item["mimeType"]
            .as_str()
            .or_else(|| item["source"]["media_type"].as_str())
            .or_else(|| match item["input_audio"]["format"].as_str()? {
                "wav" => Some("audio/wav"),
                "mp3" => Some("audio/mpeg"),
                _ => None,
            });
        let data = item["data"]
            .as_str()
            .or_else(|| item["source"]["data"].as_str())
            .or_else(|| item["input_audio"]["data"].as_str());
        (
            mime.ok_or("Missing media type")?,
            data.ok_or("Missing media data")?,
        )
    };
    let block = media_type(mime, caps).ok_or("Agent does not support this media type")?;
    *remaining -= encoded_size(data, *remaining)?;
    if block != "resource" {
        return Ok(Some(json!({"type":block,"mimeType":mime,"data":data})));
    }
    let mut resource = json!({"uri":"urn:wegent:inline","mimeType":mime});
    if mime.starts_with("text/") {
        let bytes = STANDARD
            .decode(data)
            .map_err(|_| "Invalid ACP resource encoding")?;
        resource["text"] =
            Value::String(String::from_utf8(bytes).map_err(|_| "Invalid ACP resource text")?);
    } else {
        resource["blob"] = json!(data);
    }
    let mut result = json!({"type":"resource"});
    result["resource"] = resource;
    Ok(Some(result))
}

// Validate canonical RFC 4648 padding and unused bits without allocating a
// decoded copy of image/audio bytes that ACP consumes in base64 form.
fn encoded_size(data: &str, remaining: usize) -> Result<usize, &'static str> {
    const INVALID: &str = "Invalid ACP media encoding";
    const LIMIT: &str = "ACP media exceeds the prompt limit";
    if data.len() > remaining.div_ceil(3) * 4 {
        return Err(LIMIT);
    }
    if data.is_empty() || !data.len().is_multiple_of(4) {
        return Err(INVALID);
    }
    let body = data.trim_end_matches('=');
    let padding = data.len() - body.len();
    let last = *body.as_bytes().last().ok_or(INVALID)?;
    let canonical = match padding {
        0 => true,
        1 => b"AEIMQUYcgkosw048".contains(&last),
        2 => b"AQgw".contains(&last),
        _ => false,
    };
    if !canonical
        || !body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
    {
        return Err(INVALID);
    }
    let size = data.len() / 4 * 3 - padding;
    (size <= remaining).then_some(size).ok_or(LIMIT)
}

fn embedded(kind: &str, mime: &str, uri: &str, bytes: Vec<u8>) -> Value {
    if kind != "resource" {
        return json!({"type":kind,"mimeType":mime,"data":STANDARD.encode(bytes)});
    }
    let mut resource = json!({"uri":uri,"mimeType":mime});
    if let Some(text) = std::str::from_utf8(&bytes)
        .ok()
        .filter(|text| !text.contains('\0'))
    {
        resource["text"] = json!(text);
    } else {
        resource["blob"] = json!(STANDARD.encode(bytes));
    }
    json!({"type":"resource","resource":resource})
}

fn authorized_roots(task: &str, allow_drafts: bool) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(root) = fs::canonicalize(crate::workspace_paths::workspace_root()) {
        roots.push(device_runtime_attachment_task_dir_at(root, task));
    }
    if allow_drafts {
        if let Ok(home) = fs::canonicalize(crate::config::paths::executor_home()) {
            roots.push(home.join("workspace/attachments/draft"));
        }
    }
    roots
}

fn read_managed_attachment(
    path: &Path,
    roots: &[PathBuf],
    limit: usize,
) -> Result<Option<Vec<u8>>, String> {
    // A submitted native path can point outside Executor storage. It is a
    // reference, never authority for the Executor to read an arbitrary file.
    let Ok(canonical) = fs::canonicalize(path) else {
        return Ok(None);
    };
    let Some(root) = roots.iter().find(|root| canonical.starts_with(root)) else {
        return Ok(None);
    };
    let error = |_| "Could not read ACP attachment".to_owned();
    let relative = canonical
        .strip_prefix(root)
        .map_err(|_| "Invalid attachment path")?;
    let file = wegent_acp_harness::open_regular_attachment(root, relative).map_err(error)?;
    let metadata = file.metadata().map_err(error)?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(error)?;
    if bytes.len() as u64 != metadata.len() {
        return Err("Attachment changed while reading".into());
    }
    Ok(Some(bytes))
}

pub(crate) fn content_markdown(content: &Value) -> Option<Cow<'_, str>> {
    match content["type"].as_str() {
        Some("resource_link") => resource_link(content).map(Cow::Owned),
        Some("resource") => {
            let resource = &content["resource"];
            if let Some(text) = resource["text"].as_str() {
                return Some(Cow::Owned(
                    text.lines()
                        .map(|line| format!("    {line}\n"))
                        .collect::<String>(),
                ));
            }
            inline_media(resource, &resource["blob"])
                .or_else(|| resource_link(resource))
                .map(Cow::Owned)
        }
        Some("image" | "audio") => inline_media(content, &content["data"]).map(Cow::Owned),
        _ => content["text"].as_str().map(Cow::Borrowed),
    }
}

fn resource_link(content: &Value) -> Option<String> {
    let uri = content["uri"].as_str()?;
    let name = content["name"].as_str().unwrap_or(uri);
    let label = name
        .replace('\\', "\\\\")
        .replace('[', "\\[")
        .replace(']', "\\]")
        .replace(['\r', '\n'], " ");
    let Ok(url) = Url::parse(uri) else {
        return Some(label);
    };
    if !matches!(url.scheme(), "https" | "http" | "file") {
        return Some(label);
    }
    Some(format!("[{label}](<{url}>)"))
}

fn inline_media(content: &Value, data: &Value) -> Option<String> {
    let mime = content["mimeType"].as_str()?;
    if !matches!(
        mime,
        "image/png"
            | "image/jpeg"
            | "image/webp"
            | "image/gif"
            | "image/avif"
            | "audio/mpeg"
            | "audio/mp3"
            | "audio/mp4"
            | "audio/aac"
            | "audio/wav"
            | "audio/ogg"
            | "audio/webm"
            | "audio/flac"
    ) {
        return None;
    }
    let data = data.as_str()?;
    encoded_size(data, MAX_INLINE_BYTES).ok()?;
    Some(format!(
        "\n\n![{mime}](wegent://media/{mime};base64,{data})\n\n"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn media_requires_negotiation_and_a_shared_byte_budget() {
        for invalid in ["YQ=", "Y!Q=", "YQ=A", "AB==", "AAB=", "===="] {
            assert!(encoded_size(invalid, 3).is_err());
        }
        for bytes in [vec![255], vec![255, 255], vec![255, 255, 255]] {
            assert_eq!(
                encoded_size(&STANDARD.encode(&bytes), bytes.len()),
                Ok(bytes.len())
            );
        }
        let image = json!({"type":"input_image","image_url":"data:image/png;base64,YQ=="});
        let mut limit = 1;
        assert!(inline_input(&image, &Value::Null, &mut limit).is_err());
        let caps = json!({"image":true});
        assert_eq!(
            inline_input(&image, &caps, &mut limit).unwrap().unwrap(),
            json!({"type":"image","data":"YQ==","mimeType":"image/png"})
        );
        assert!(inline_input(&image, &caps, &mut limit).is_err());
    }

    #[test]
    fn resource_text_shares_the_wire_budget_across_attachments() {
        let text = || embedded("resource", "text/plain", "file:///a", vec![1]);
        let mut blocks = [text(), text()];
        budget_resource_text(&mut blocks, 5);
        assert_eq!(blocks[0]["resource"]["text"], "\u{1}");
        assert!(blocks[1]["resource"].get("text").is_none());
        assert_eq!(blocks[1]["resource"]["blob"], "AQ==");
    }

    #[test]
    fn media_cannot_inject_markdown_and_untrusted_paths_are_not_read() {
        assert!(content_markdown(
            &json!({"type":"audio","mimeType":"audio/wav","data":"YQ==) [x](file:///etc)"})
        )
        .is_none());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("attachment");
        fs::write(&path, b"hello").unwrap();
        assert!(read_managed_attachment(&path, &[], 5).unwrap().is_none());
        let roots = [fs::canonicalize(dir.path()).unwrap()];
        assert!(read_managed_attachment(&path, &roots, 4).unwrap().is_none());
        assert_eq!(
            read_managed_attachment(&path, &roots, 5).unwrap().unwrap(),
            b"hello"
        );
    }
}
