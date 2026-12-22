// SPDX-License-Identifier: Apache-2.0
//! Repack one repository subtree without extracting untrusted paths on disk.
use super::super::{Package, Prepared};
use super::{FastApiError, bad};
use chrono::{Datelike, Timelike};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Cursor, Read};
use std::sync::{Arc, Mutex};
use tokio::sync::OwnedSemaphorePermit;
use zip::{DateTime, ZipArchive, ZipWriter, write::SimpleFileOptions};

const MAX_PACKAGE: usize = 10 * 1024 * 1024;
const MAX_EXPANDED: u64 = 256 * 1024 * 1024;

fn corrupt() -> FastApiError {
    bad("Invalid ZIP file")
}

pub(super) fn directory(path: &str) -> Result<String, FastApiError> {
    if path.starts_with('/') {
        return Err(bad("Skill path must be relative to the repository"));
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts
                    .pop()
                    .ok_or_else(|| bad("Skill path must be inside the repository"))?;
            }
            value if value.contains(['\\', '\0']) => {
                return Err(bad("Skill path must be inside the repository"));
            }
            value => parts.push(value),
        }
    }
    if parts.is_empty() {
        return Err(bad("Skill path must be inside the repository"));
    }
    Ok(parts.join("/"))
}

#[cfg(test)]
fn decode_layout(layout: &str, count: usize) -> Result<Vec<(usize, DateTime)>, FastApiError> {
    if layout.len() != count * 16 || !layout.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(corrupt());
    }
    let mut seen = vec![false; count];
    let mut result = Vec::with_capacity(count);
    for offset in (0..layout.len()).step_by(16) {
        let word = |i| u16::from_str_radix(&layout[i..i + 4], 16).map_err(|_| corrupt());
        let index =
            u32::from_str_radix(&layout[offset..offset + 8], 16).map_err(|_| corrupt())? as usize;
        if index >= count || std::mem::replace(&mut seen[index], true) {
            return Err(corrupt());
        }
        let stamp = DateTime::try_from_msdos(word(offset + 8)?, word(offset + 12)?)
            .map_err(|_| corrupt())?;
        result.push((index, stamp));
    }
    Ok(result)
}

fn layout(count: usize) -> Result<Vec<(usize, DateTime)>, FastApiError> {
    let now = chrono::Local::now();
    let stamp = DateTime::from_date_and_time(
        now.year() as u16,
        now.month() as u8,
        now.day() as u8,
        now.hour() as u8,
        now.minute() as u8,
        now.second() as u8,
    )
    .map_err(|_| corrupt())?;
    Ok((0..count).map(|index| (index, stamp)).collect())
}

type Archive = ZipArchive<Cursor<Vec<u8>>>;
type Entries = BTreeMap<String, Option<usize>>;

fn in_requested_directory(relative: &str, directories: &BTreeSet<String>) -> bool {
    if directories.len() == 1 {
        return relative
            .strip_prefix(directories.first().unwrap().as_str())
            .is_some_and(|suffix| suffix.starts_with('/'));
    }
    relative
        .match_indices('/')
        .any(|(boundary, _)| directories.contains(&relative[..boundary]))
}

fn index(zip: &mut Archive, directories: &BTreeSet<String>) -> Result<Entries, FastApiError> {
    let root = zip
        .file_names()
        .find_map(|s| s.split_once('/').map(|(root, _)| root.to_owned()))
        .ok_or_else(|| bad("Invalid repository structure: no root directory found"))?;
    let prefix = format!("{root}/");
    let mut files = BTreeMap::new();
    for index in 0..zip.len() {
        let f = zip.by_index_raw(index).map_err(|_| corrupt())?;
        if f.name().starts_with('/')
            || f.name().contains("..")
            || f.name().contains('\\')
            || f.enclosed_name().is_none()
        {
            return Err(bad(format!(
                "Unsafe file path detected in ZIP: {}",
                f.name()
            )));
        }
        if let Some(relative) = f.name().strip_prefix(&prefix)
            && in_requested_directory(relative, directories)
        {
            files.insert(relative.to_owned(), (!f.is_dir()).then_some(index));
        }
    }
    Ok(files)
}

fn selected(index: &Entries, dir: &str, path: &str) -> Result<Vec<(String, usize)>, FastApiError> {
    let prefix = format!("{dir}/");
    if index
        .get(&format!("{prefix}SKILL.md"))
        .copied()
        .flatten()
        .is_none()
    {
        if index
            .range(prefix.clone()..)
            .next()
            .is_some_and(|(name, _)| name.starts_with(&prefix))
        {
            return Err(bad("SKILL.md not found in skill directory"));
        }
        return Err(FastApiError::not_found(format!(
            "Skill directory not found in repository: {path}"
        )));
    }
    Ok(index
        .range(prefix.clone()..)
        .map_while(|(name, id)| Some((name.strip_prefix(&prefix)?, id)))
        .filter_map(|(name, &id)| Some((name.to_owned(), id?)))
        .collect())
}

fn write(
    zip: &mut Archive,
    skill: &str,
    files: &[(String, usize)],
    order: &[(usize, DateTime)],
) -> Result<Vec<u8>, FastApiError> {
    let mut output = ZipWriter::new(Cursor::new(Vec::new()));
    let mut available = MAX_EXPANDED;
    for &(index, stamp) in order {
        let (relative, id) = &files[index];
        let mut file = zip.by_index(*id).map_err(|_| corrupt())?;
        if file.size() > available {
            return Err(corrupt());
        }
        let options = SimpleFileOptions::default()
            .unix_permissions(0o644)
            .last_modified_time(stamp)
            .compression_method(zip::CompressionMethod::Deflated)
            .compression_level(Some(6));
        output
            .start_file(format!("{skill}/{relative}"), options)
            .map_err(|_| corrupt())?;
        let count = std::io::copy(&mut file.by_ref().take(available + 1), &mut output)
            .map_err(|_| corrupt())?;
        available = available.checked_sub(count).ok_or_else(corrupt)?;
    }
    let content = output.finish().map_err(|_| corrupt())?.into_inner();
    if content.len() > MAX_PACKAGE {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "Skill '{skill}' package size ({} bytes) exceeds maximum allowed size ({MAX_PACKAGE} bytes / 10MB)",
                content.len()
            ),
        ));
    }
    Ok(content)
}

pub(super) struct Repository {
    archive: Mutex<Archive>,
    index: Entries,
    _permit: OwnedSemaphorePermit,
}

pub(super) async fn open<'a>(
    content: Vec<u8>,
    permit: OwnedSemaphorePermit,
    paths: impl IntoIterator<Item = &'a str>,
) -> Result<Arc<Repository>, FastApiError> {
    // Invalid paths are reported for their individual skill by pack.
    let directories = paths
        .into_iter()
        .filter_map(|path| directory(path).ok())
        .collect();
    tokio::task::spawn_blocking(move || {
        let mut zip = ZipArchive::new(Cursor::new(content)).map_err(|_| corrupt())?;
        let index = index(&mut zip, &directories)?;
        Ok(Arc::new(Repository {
            archive: Mutex::new(zip),
            index,
            _permit: permit,
        }))
    })
    .await
    .map_err(|_| FastApiError::internal())?
}

impl Repository {
    pub(super) async fn pack(
        self: &Arc<Self>,
        path: &str,
    ) -> Result<(String, Package<'static>), FastApiError> {
        let repository = Arc::clone(self);
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let dir = directory(&path)?;
            let files = selected(&repository.index, &dir, &path)?;
            let order = layout(files.len())?;
            let skill = dir.rsplit('/').next().ok_or_else(corrupt)?;
            let bytes = {
                let mut zip = repository
                    .archive
                    .lock()
                    .map_err(|_| FastApiError::internal())?;
                write(&mut zip, skill, &files, &order)?
            };
            let name = format!("{skill}.zip");
            let package = Prepared::parse(&name, &bytes)?;
            Ok((name, Package::Git(package)))
        })
        .await
        .map_err(|_| FastApiError::internal())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::io::Write;
    #[test]
    fn layout_is_a_permutation_and_paths_stay_below_root() {
        assert!(directory("../secret").is_err());
        assert!(directory("/absolute").is_err());
        assert!(decode_layout("000000005ac11000000000005ac11000", 2).is_err());
        assert!(decode_layout("000000025ac11000", 1).is_err());
    }
    #[test]
    fn package_matches_zipfile_write() {
        let mut builder = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in [
            ("repo/skills/demo/SKILL.md", "demo"),
            ("repo/skills/demo/a.txt", "second"),
            ("repo/other/a.txt", "ignore"),
        ] {
            builder
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            builder.write_all(data.as_bytes()).unwrap();
        }
        let data = builder.finish().unwrap().into_inner();
        let mut source = ZipArchive::new(Cursor::new(data)).unwrap();
        let index = index(&mut source, &BTreeSet::from(["skills/demo".to_owned()])).unwrap();
        assert_eq!(index.len(), 2);
        let entries = selected(&index, "skills/demo", "skills/demo").unwrap();
        let order = decode_layout("000000015ac11000000000005ac11000", 2).unwrap();
        let bytes = write(&mut source, "demo", &entries, &order).unwrap();
        assert_eq!(
            format!("{:x}", Sha256::digest(bytes)),
            "24176a145b624a626a1a3bfe0f26d8616a37393689030c972b221c78b87ea306"
        );
    }

    #[test]
    fn index_keeps_only_requested_subtrees_and_explicit_empty_directories() {
        let mut builder = ZipWriter::new(Cursor::new(Vec::new()));
        builder
            .add_directory("repo/skills/empty/", SimpleFileOptions::default())
            .unwrap();
        for path in [
            "repo/skills/demo/SKILL.md",
            "repo/skills/demo/nested/SKILL.md",
            "repo/skills/other/SKILL.md",
            "repo/skills/demo-extra/SKILL.md",
        ] {
            builder
                .start_file(path, SimpleFileOptions::default())
                .unwrap();
        }
        let mut zip = ZipArchive::new(builder.finish().unwrap()).unwrap();
        let directories = [
            "skills/demo",
            "skills/demo/nested",
            "skills/other",
            "skills/empty",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        let entries = index(&mut zip, &directories).unwrap();
        assert_eq!(
            entries.keys().map(String::as_str).collect::<Vec<_>>(),
            [
                "skills/demo/SKILL.md",
                "skills/demo/nested/SKILL.md",
                "skills/empty/",
                "skills/other/SKILL.md",
            ]
        );
        let error = selected(&entries, "skills/empty", "skills/empty").unwrap_err();
        assert_eq!(
            error.detail_message(),
            Some("SKILL.md not found in skill directory")
        );
    }
}
