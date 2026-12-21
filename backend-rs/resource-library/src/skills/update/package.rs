// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{FastApiError, bad};
use serde_json::{Value, json};
use std::io::{Cursor, Read, Write};
use yaml_rust2::{Yaml, YamlEmitter, YamlLoader};
use zip::{ZipArchive, ZipWriter, write::SimpleFileOptions};

fn value(node: &Yaml) -> Value {
    match node {
        Yaml::String(s) => json!(s),
        Yaml::Integer(n) => json!(n),
        Yaml::Boolean(b) => json!(b),
        Yaml::Real(n) => n.parse::<f64>().map_or(Value::Null, |x| json!(x)),
        Yaml::Array(items) => Value::Array(items.iter().map(value).collect()),
        Yaml::Hash(map) => Value::Object(
            map.iter()
                .filter_map(|(k, v)| Some((k.as_str()?.to_owned(), value(v))))
                .collect(),
        ),
        _ => Value::Null,
    }
}

const LIMIT: usize = 10 * 1024 * 1024;
pub(super) fn parse(name: &str, bytes: &[u8]) -> Result<(Value, Vec<u8>), FastApiError> {
    if bytes.len() > LIMIT {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "File size {} bytes exceeds maximum allowed size of {LIMIT} bytes",
                bytes.len()
            ),
        ));
    }
    let invalid = || bad("Invalid ZIP file");
    let mut archive =
        ZipArchive::new(Cursor::new(bytes)).map_err(|_| bad("Invalid ZIP file format"))?;
    let mut entry = None;
    for file in archive.file_names() {
        if file.starts_with('/') || file.contains("..") || file.contains('\\') {
            return Err(bad(format!("Unsafe file path detected in ZIP: {file}")));
        }
        if let Some((folder, "SKILL.md")) = file.split_once('/') {
            if entry.is_some() {
                return Err(bad("Duplicate SKILL.md"));
            }
            if folder != name.trim_end_matches(".zip") {
                return Err(bad(format!(
                    "Skill folder name '{folder}' must match ZIP file name '{}'",
                    name.trim_end_matches(".zip")
                )));
            }
            entry = Some(file.to_owned());
        }
    }
    let path = entry.ok_or_else(|| {
        bad("SKILL.md not found in skill folder. Expected structure: skill-folder/SKILL.md")
    })?;
    let mut text = String::new();
    archive
        .by_name(&path)
        .map_err(|_| invalid())?
        .take(LIMIT as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| invalid())?;
    if text.len() > LIMIT {
        return Err(invalid());
    }
    let text = text.replace("\r\n", "\n");
    let (header, body) = text
        .strip_prefix("---\n")
        .and_then(|s| s.split_once("\n---\n"))
        .ok_or_else(|| bad("SKILL.md must contain YAML frontmatter between --- markers"))?;
    let mut doc = YamlLoader::load_from_str(header)
        .map_err(|_| bad("Invalid YAML frontmatter in SKILL.md"))?
        .pop()
        .ok_or_else(invalid)?;
    let data = value(&doc);
    if data.get("description").is_none() {
        return Err(bad("SKILL.md frontmatter must include 'description' field"));
    }
    let mut spec = json!({
        "description":data["description"],
        "displayName":data["displayName"],
        "prompt":body.trim(),
    });
    for key in [
        "version",
        "author",
        "tags",
        "bindShells",
        "config",
        "tools",
        "provider",
        "runtime",
        "mcpServers",
    ] {
        spec[key] = data[key].clone();
    }
    if spec["bindShells"].is_null() {
        spec["bindShells"] = json!(["ClaudeCode"])
    }
    spec["preload"] = json!(data["preload"].as_bool().unwrap_or(false));
    if data.get("mcpServers").is_none() {
        return Ok((spec, bytes.to_vec()));
    }
    let Yaml::Hash(ref mut fields) = doc else {
        return Err(invalid());
    };
    fields.remove(&Yaml::String("mcpServers".into()));
    let mut clean = String::new();
    YamlEmitter::new(&mut clean)
        .dump(&doc)
        .map_err(|_| invalid())?;
    let mut out = ZipWriter::new(Cursor::new(Vec::new()));
    for i in 0..archive.len() {
        let file = archive.by_index(i).map_err(|_| invalid())?;
        if file.is_dir() {
            continue;
        }
        if file.name() == path {
            out.start_file(
                &path,
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated),
            )
            .map_err(|_| invalid())?;
            writeln!(out, "{clean}\n---\n\n{}", body.trim()).map_err(|_| invalid())?;
        } else {
            out.raw_copy_file(file).map_err(|_| invalid())?
        }
    }
    Ok((spec, out.finish().map_err(|_| invalid())?.into_inner()))
}

#[test]
fn removes_embedded_servers_only_from_binary() {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("demo/SKILL.md", SimpleFileOptions::default())
        .unwrap();
    zip.write_all(b"---\ndescription: demo\nmcpServers: {example: {}}\n---\nprompt")
        .unwrap();
    let bytes = zip.finish().unwrap().into_inner();
    assert!(parse("other.zip", &bytes).is_err());
    let (spec, clean) = parse("demo.zip", &bytes).unwrap();
    assert!(spec["mcpServers"].is_object());
    let (stored, unchanged) = parse("demo.zip", &clean).unwrap();
    assert_eq!(stored["prompt"], "prompt");
    assert!(stored["mcpServers"].is_null());
    assert_eq!(unchanged, clean);
}
