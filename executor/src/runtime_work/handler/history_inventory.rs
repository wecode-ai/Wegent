// SPDX-License-Identifier: Apache-2.0

use super::*;
use rusqlite::{params, Connection, OpenFlags};

pub(super) struct Guardian {
    pub id: String,
    pub parent: Option<String>,
    pub updated_at: i64,
    pub completed_at: Option<i64>,
}

pub(super) struct HistoryBatch {
    pub cursor: String,
    pub independent: Vec<Guardian>,
}

// Page by the primary key. A busy installation only reads a bounded number of
// headers per pass, regardless of the size or number of its transcripts.
pub(super) fn history_batch(
    home: &Path,
    database: &Path,
    legacy_home: Option<&Path>,
    cursor: &str,
) -> Result<HistoryBatch, Box<dyn std::error::Error + Send + Sync>> {
    let mut batch = HistoryBatch {
        cursor: String::new(),
        independent: Vec::new(),
    };
    if !database.try_exists()? {
        return Ok(batch);
    }
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let mut query = db.prepare(
        "SELECT id, rollout_path, thread_source, updated_at FROM threads
        WHERE id > ?1 ORDER BY id LIMIT 128",
    )?;
    let rows = query
        .query_map([cursor], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (id, path, source, updated_at) in rows {
        batch.cursor.clone_from(&id);
        let recorded = Path::new(&path);
        let legacy_suffix = legacy_home.and_then(|root| recorded.strip_prefix(root).ok());
        if legacy_suffix.is_some() {
            match crate::agents::existing_rollout_path(recorded) {
                Ok(None) => {}
                Ok(Some(_)) => continue,
                Err(error) => {
                    log_executor_event(
                        "legacy history path unavailable",
                        &[("thread_id", id), ("error", error.to_string())],
                    );
                    continue;
                }
            }
        }
        if legacy_suffix.is_none() && source.as_deref() != Some("guardian_review") {
            continue;
        }
        let proposed = legacy_suffix
            .map(|suffix| home.join(suffix))
            .unwrap_or_else(|| recorded.to_owned());
        let (file, meta) = match owned_metadata(home, &proposed, &id) {
            Ok(Some(header)) => header,
            Ok(None) => continue,
            Err(error) => {
                log_executor_event(
                    "history metadata unavailable",
                    &[("thread_id", id), ("error", error.to_string())],
                );
                continue;
            }
        };
        if legacy_suffix.is_some() {
            db.execute(
                "UPDATE threads SET rollout_path=?1 WHERE id=?2 AND rollout_path=?3",
                params![file.to_string_lossy(), id, path],
            )?;
        }
        if source.as_deref() != Some("guardian_review")
            || meta["thread_source"] != "guardian_review"
            || meta["source"]["subagent"]["other"] != "guardian"
        {
            continue;
        }
        let parent = match &meta["parent_thread_id"] {
            Value::Null => None,
            Value::String(id) if uuid::Uuid::parse_str(id).is_ok() => Some(id.clone()),
            _ => continue,
        };
        let has_family: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1)
             OR EXISTS(SELECT 1 FROM thread_spawn_edges WHERE parent_thread_id=?2)",
            params![parent, id],
            |row| row.get(0),
        )?;
        if !has_family {
            let completed_at = terminal_timestamp(&file).unwrap_or_else(|error| {
                log_executor_event(
                    "Guardian tail unavailable",
                    &[("error", error.to_string()), ("thread_id", id.clone())],
                );
                None
            });
            batch.independent.push(Guardian {
                id,
                parent,
                updated_at,
                completed_at,
            });
        }
    }
    Ok(batch)
}

/// A turn only observes the size of its own local native rollout.
pub(super) fn thread_rollout_bytes(
    home: &Path,
    database: &Path,
    id: &str,
) -> Result<Option<u64>, Box<dyn std::error::Error + Send + Sync>> {
    use rusqlite::OptionalExtension;

    if !database.try_exists()? {
        return Ok(None);
    }
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let recorded = db
        .query_row(
            "SELECT rollout_path FROM threads WHERE id=?1",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(recorded) = recorded else {
        return Ok(None);
    };
    owned_metadata(home, Path::new(&recorded), id)?
        .map(|(file, _)| fs::metadata(file).map(|metadata| metadata.len()))
        .transpose()
        .map_err(Into::into)
}

fn owned_metadata(
    home: &Path,
    path: &Path,
    id: &str,
) -> Result<Option<(PathBuf, Value)>, std::io::Error> {
    let Ok(relative) = path.strip_prefix(home) else {
        return Ok(None);
    };
    if !["sessions", "archived_sessions"]
        .iter()
        .any(|root| relative.starts_with(root))
        || !relative
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return Ok(None);
    }
    let Some(file) = crate::agents::existing_rollout_path(path)? else {
        return Ok(None);
    };
    if file.canonicalize()? != home.canonicalize()?.join(file.strip_prefix(home).unwrap()) {
        return Ok(None);
    }
    let mut header = crate::agents::read_rollout_header(&file).map_err(std::io::Error::other)?;
    if header["type"] != "session_meta" || header["payload"]["id"] != id {
        return Ok(None);
    }
    Ok(Some((file, header["payload"].take())))
}

// A paginated Guardian may have a terminal rollout but no projected turns yet.
// Only a complete terminal record at EOF proves the last turn has ended.
fn terminal_timestamp(path: &Path) -> std::io::Result<Option<i64>> {
    use std::io::{Read, Seek, SeekFrom};
    if path.extension().is_none_or(|ext| ext != "jsonl") {
        return Ok(None);
    }
    let mut file = fs::File::open(path)?;
    let length = file.metadata()?.len();
    file.seek(SeekFrom::Start(length.saturating_sub(64 * 1024)))?;
    let mut tail = Vec::new();
    file.take(64 * 1024 + 1).read_to_end(&mut tail)?;
    let Some(line) = tail
        .strip_suffix(b"\n")
        .and_then(|bytes| bytes.rsplit(|b| *b == b'\n').next())
    else {
        return Ok(None);
    };
    let Ok(item) = serde_json::from_slice::<Value>(line) else {
        return Ok(None);
    };
    if item["type"] != "event_msg"
        || !matches!(
            item["payload"]["type"].as_str(),
            Some("task_complete" | "turn_aborted")
        )
    {
        return Ok(None);
    }
    Ok(item["timestamp"]
        .as_str()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .map(|time| time.timestamp()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repair_only_missing_legacy_paths_with_matching_local_session_metadata() {
        let root = tempfile::tempdir().unwrap();
        let legacy = root.path().join("legacy");
        let home = root.path().join("codex");
        let database = root.path().join("state.sqlite");
        let db = Connection::open(&database).unwrap();
        db.execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, thread_source TEXT, updated_at INTEGER)").unwrap();
        fs::create_dir_all(home.join("archived_sessions")).unwrap();
        for (id, header_id) in [
            ("match", "match"),
            ("materialized", "materialized"),
            ("mismatch", "someone-else"),
            ("missing", ""),
        ] {
            let suffix = format!("archived_sessions/rollout-{id}.jsonl");
            let recorded = if id == "materialized" {
                format!("{suffix}.zst")
            } else {
                suffix.clone()
            };
            db.execute(
                "INSERT INTO threads VALUES (?1,?2,NULL,0)",
                params![id, legacy.join(&recorded).to_str()],
            )
            .unwrap();
            if !header_id.is_empty() {
                let header = json!({"type":"session_meta","payload":{"id":header_id}});
                fs::write(home.join(suffix), format!("{header}\n")).unwrap();
            }
        }
        history_batch(&home, &database, Some(&legacy), "").unwrap();
        for (id, expected) in [
            ("match", &home),
            ("materialized", &home),
            ("mismatch", &legacy),
            ("missing", &legacy),
        ] {
            let path: String = db
                .query_row("SELECT rollout_path FROM threads WHERE id=?1", [id], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(
                Path::new(&path),
                expected.join(format!("archived_sessions/rollout-{id}.jsonl"))
            );
        }
        assert_eq!(
            thread_rollout_bytes(&home, &database, "match").unwrap(),
            Some(
                fs::metadata(home.join("archived_sessions/rollout-match.jsonl"))
                    .unwrap()
                    .len()
            )
        );
        assert_eq!(
            thread_rollout_bytes(&home, &database, "missing").unwrap(),
            None
        );
        db.execute(
            "UPDATE threads SET rollout_path=?1 WHERE id='mismatch'",
            [home
                .join("archived_sessions/rollout-mismatch.jsonl")
                .to_str()],
        )
        .unwrap();
        assert_eq!(
            thread_rollout_bytes(&home, &database, "mismatch").unwrap(),
            None
        );
    }
}
