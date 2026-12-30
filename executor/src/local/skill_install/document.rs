// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Edit only the selected manifest. Do not return environment or provider metadata to the UI.
use super::*;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

// Leave room for JSON escaping in the local transport's 16 MiB message limit.
const MAX_DOCUMENT: u64 = 2 * 1024 * 1024;

fn read(path: &Path) -> Result<String, String> {
    let mut text = String::new();
    fs::File::open(path)
        .map_err(io_error)?
        .take(MAX_DOCUMENT + 1)
        .read_to_string(&mut text)
        .map_err(io_error)?;
    if text.len() as u64 > MAX_DOCUMENT {
        return Err("Skill document too large".into());
    }
    Ok(text)
}

fn split(text: &str) -> Result<(&str, &str), String> {
    let mut lines = text.split_inclusive('\n');
    if lines.next().map(str::trim) == Some("---") {
        let mut end = text.find('\n').ok_or("Missing skill header")? + 1;
        for line in lines {
            if line.trim() == "---" {
                return Ok((&text[..end], &text[end + line.len()..]));
            }
            end += line.len();
        }
    }
    Err("Invalid skill header".into())
}

fn rewrite(header: &str, name: &str, description: &str, body: &str) -> Result<String, String> {
    if !safe_name(name) {
        return Err("Invalid skill metadata".into());
    }
    let quoted = serde_json::to_string(description).map_err(|_| "Invalid description")?;
    let mut result = format!("---\nname: {name}\ndescription: {quoted}\n");
    let mut replacing = false;
    for line in header.lines().skip(1) {
        if !line.starts_with(char::is_whitespace) && !line.starts_with('#') && !line.is_empty() {
            replacing = line
                .split_once(':')
                .is_some_and(|(key, _)| matches!(key.trim(), "name" | "description"));
        }
        if !replacing || line.starts_with('#') {
            result.push_str(line);
            result.push('\n');
        }
    }
    result.push_str("---\n\n");
    result.push_str(body);
    result.push('\n');
    if result.len() as u64 > MAX_DOCUMENT {
        return Err("Skill document too large".into());
    }
    Ok(result)
}

fn copy_as(path: &Path, name: &str, content: &str, home: &Path) -> Result<Value, String> {
    let source = path.parent().ok_or("Invalid skill path")?;
    let root = destination_root(home, &None)?;
    fs::create_dir_all(&root).map_err(io_error)?;
    let target = root.join(name);
    if target.try_exists().map_err(io_error)? {
        return Err("Skill already exists".into());
    }
    let stage = tempfile::tempdir_in(&root).map_err(io_error)?;
    let folder = stage.path().join("copy");
    copy_tree(source, &folder, &mut (0, 0), 0)?;
    fs::write(folder.join("SKILL.md"), content).map_err(io_error)?;
    fs::rename(folder, &target).map_err(io_error)?;
    Ok(json!({"path": target.join("SKILL.md")}))
}

pub(super) fn manage(request: &Request, home: &Path) -> Result<Value, String> {
    let path = managed_manifest(request, home)?;
    let text = read(path)?;
    let (header, body) = split(&text)?;
    let digest = format!("{:x}", Sha256::digest(text.as_bytes()));
    let meta = parse_frontmatter_content(&text);
    let name = meta.get("name").ok_or("Missing skill name")?;
    if request.action == "read" {
        let dir = path.parent().ok_or("Invalid skill path")?;
        let extra = fs::read_dir(dir).map_err(io_error)?.nth(1).is_some();
        let description = meta.get("description").ok_or("Missing skill description")?;
        return Ok(
            json!({"name":name, "body":body.trim(), "description":description,
                         "digest":digest, "hasFiles":extra}),
        );
    }
    if required(&request.replace_digest)? != digest {
        return Err("Local skill changed".into());
    }
    let copy = request.action == "copy";
    let target_name = if copy { required(&request.name)? } else { name };
    let content = rewrite(
        header,
        target_name,
        required(&request.description)?,
        required(&request.source)?,
    )?;
    if copy {
        return copy_as(path, target_name, &content, home);
    }
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("Invalid skill path")?)
        .map_err(io_error)?;
    file.write_all(content.as_bytes()).map_err(io_error)?;
    file.as_file()
        .set_permissions(fs::metadata(path).map_err(io_error)?.permissions())
        .map_err(io_error)?;
    if read(path)? != text {
        return Err("Local skill changed".into());
    }
    file.persist(path).map_err(|e| io_error(e.error))?;
    Ok(json!({"path":path}))
}
