// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use same_file::Handle;
use serde::{Deserialize, Deserializer};
use wegent_execution_contracts::{ClaudeJournalInput, ClaudeJournalObservation};

use super::{valid_native_uuid, CommandSpec, ExecutionRequest};

// Bound verification work to the current turn. Larger journal segments leave no edit receipt.
const MAX_INPUT_JOURNAL_BYTES: u64 = 128 * 1024 * 1024;

pub(super) struct TurnJournal {
    projects: PathBuf,
    source: Option<String>,
    existing: Option<OpenJournal>,
    forked_history: bool,
}

struct OpenJournal {
    project: String,
    path: PathBuf,
    file: File,
    offset: u64,
}

impl TurnJournal {
    pub(super) async fn before_launch(
        spec: &CommandSpec,
        request: &ExecutionRequest,
    ) -> Option<Self> {
        let fresh = request.new_session || request.claude_edit.is_some();
        let forked_history = request.claude_edit.as_ref().is_some_and(|edit| {
            matches!(
                &edit.boundary,
                crate::protocol::ClaudeEditBoundary::After { .. }
            )
        });
        let source = (!fresh)
            .then(|| request.bound_claude_session_id.clone())
            .flatten();
        if source.is_none() && (!fresh || request.claude_input_id.is_none()) {
            return None;
        }
        let home = config_home(spec)?;
        let project = request.bound_claude_journal_project.clone();
        tokio::task::spawn_blocking(move || {
            let projects = home.canonicalize().ok()?.join("projects");
            let existing = source
                .as_deref()
                .zip(project)
                .and_then(|(session, project)| OpenJournal::existing(&projects, project, session));
            Some(Self {
                projects,
                source,
                existing,
                forked_history,
            })
        })
        .await
        .ok()
        .flatten()
    }

    pub(super) fn observe(
        self,
        session: String,
        auto_memory: Option<PathBuf>,
        user_id: Option<String>,
    ) -> Option<ClaudeJournalObservation> {
        if self
            .source
            .as_deref()
            .is_some_and(|source| source != session)
        {
            return None;
        }
        let (project, input) = if let Some(original) = self.existing {
            let project = original.project.clone();
            let input = user_id.and_then(|user| original.read_input(&session, &user, false));
            (project, input)
        } else {
            let project = advertised_project(&self.projects, auto_memory.as_deref()?)?;
            let mut discovered = OpenJournal::existing(&self.projects, project.clone(), &session)?;
            let input = if self.source.is_none() {
                discovered.offset = 0;
                user_id.and_then(|user| discovered.read_input(&session, &user, self.forked_history))
            } else {
                // A resumed journal discovered after launch has no trustworthy starting offset.
                None
            };
            (project, input)
        };
        Some(ClaudeJournalObservation {
            session_id: session,
            project,
            input,
        })
    }
}

impl OpenJournal {
    fn existing(projects: &Path, project: String, session: &str) -> Option<Self> {
        if !valid_native_uuid(session) || !project_key(&project) {
            return None;
        }
        let path = projects.join(&project).join(format!("{session}.jsonl"));
        let file = open_session(&path)?;
        let offset = file.metadata().ok()?.len();
        Some(Self {
            project,
            path,
            file,
            offset,
        })
    }

    fn read_input(
        mut self,
        session: &str,
        user_id: &str,
        forked_history: bool,
    ) -> Option<ClaudeJournalInput> {
        let length = self.file.metadata().ok()?.len();
        let (user_offset, parent_id) = if forked_history {
            read_input_from_end(&mut self.file, length, session, user_id)?
        } else {
            let appended = length.checked_sub(self.offset)?;
            if appended > MAX_INPUT_JOURNAL_BYTES {
                return None;
            }
            self.file.seek(SeekFrom::Start(self.offset)).ok()?;
            read_input(
                BufReader::new((&mut self.file).take(appended)),
                session,
                user_id,
                self.offset,
            )?
        };
        if !self.confirm_file(length)? {
            return None;
        }
        Some(ClaudeJournalInput {
            user_id: user_id.to_owned(),
            parent_id,
            user_offset,
            journal_end: length,
        })
    }
    fn confirm_file(self, length: u64) -> Option<bool> {
        let current = open_session(&self.path)?;
        Some(
            self.file.metadata().ok()?.len() == length
                && Handle::from_file(self.file).ok()? == Handle::from_file(current).ok()?,
        )
    }
}

fn config_home(spec: &CommandSpec) -> Option<PathBuf> {
    let home = PathBuf::from(spec.envs().get("CLAUDE_CONFIG_DIR")?);
    Some(match spec.current_dir().filter(|_| home.is_relative()) {
        Some(cwd) => cwd.join(home),
        None => home,
    })
}

pub(super) async fn first_source_matches(
    spec: &CommandSpec,
    request: &ExecutionRequest,
    user_offset: u64,
    journal_end: u64,
) -> bool {
    let (Some(home), Some(source), Some(project), Some(edit)) = (
        config_home(spec),
        request.bound_claude_session_id.clone(),
        request.bound_claude_journal_project.clone(),
        request.claude_edit.as_ref(),
    ) else {
        return false;
    };
    let user = edit.replaced_user_id.clone();
    tokio::task::spawn_blocking(move || {
        let projects = home.canonicalize().ok()?.join("projects");
        let mut journal = OpenJournal::existing(&projects, project, &source)?;
        let available = journal_end.checked_sub(user_offset)?;
        if journal.offset != journal_end {
            return None;
        }
        journal.file.seek(SeekFrom::Start(user_offset)).ok()?;
        let mut line = Vec::new();
        BufReader::new((&mut journal.file).take(available.min(MAX_INPUT_JOURNAL_BYTES)))
            .read_until(b'\n', &mut line)
            .ok()?;
        Some(
            line.ends_with(b"\n")
                && matches!(
                    match_input(&line, &source, &user),
                    Some(InputRecord::Match(None))
                )
                && journal.confirm_file(journal_end)?,
        )
    })
    .await
    .ok()
    .flatten()
        == Some(true)
}

fn project_key(key: &str) -> bool {
    Path::new(key).file_name().is_some_and(|name| name == key)
}

fn advertised_project(projects: &Path, auto_memory: &Path) -> Option<String> {
    if !auto_memory.is_absolute() || auto_memory.file_name()? != "memory" {
        return None;
    }
    let project = auto_memory.parent()?;
    if fs::symlink_metadata(project).ok()?.file_type().is_symlink() {
        return None;
    }
    let canonical = project.canonicalize().ok()?;
    if canonical.parent()? != projects {
        return None;
    }
    canonical.file_name()?.to_str().map(str::to_owned)
}

fn open_session(path: &Path) -> Option<File> {
    if path.canonicalize().ok()? != path || !fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path).ok()?;
    file.metadata().ok()?.is_file().then_some(file)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JournalRecord<'a> {
    #[serde(rename = "type")]
    kind: Option<&'a str>,
    uuid: Option<&'a str>,
    session_id: Option<&'a str>,
    is_sidechain: Option<bool>,
    #[serde(default, borrow, deserialize_with = "present_parent")]
    parent_uuid: Option<Option<&'a str>>,
}

// A missing parent is an incomplete receipt. Null is the first input's actual parent.
fn present_parent<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<&'de str>>, D::Error> {
    Option::<&'de str>::deserialize(deserializer).map(Some)
}

fn read_input(
    mut reader: impl BufRead,
    session: &str,
    user_id: &str,
    mut offset: u64,
) -> Option<(u64, Option<String>)> {
    let mut line = Vec::new();
    loop {
        let bytes = reader.read_until(b'\n', &mut line).ok()?;
        if bytes == 0 || !line.ends_with(b"\n") {
            return None;
        }
        if let InputRecord::Match(parent) = match_input(&line, session, user_id)? {
            return Some((offset, parent.map(str::to_owned)));
        }
        offset = offset.checked_add(bytes as u64)?;
        line.clear();
    }
}

enum InputRecord<'a> {
    Unrelated,
    Match(Option<&'a str>),
}

fn match_input<'a>(line: &'a [u8], session: &str, user_id: &str) -> Option<InputRecord<'a>> {
    let record: JournalRecord<'_> = serde_json::from_slice(line).ok()?;
    if record.kind != Some("user")
        || record.uuid != Some(user_id)
        || record.session_id != Some(session)
        || record.is_sidechain != Some(false)
    {
        return Some(InputRecord::Unrelated);
    }
    let parent = record.parent_uuid?;
    if parent.is_some_and(|id| !valid_native_uuid(id)) {
        return None;
    }
    Some(InputRecord::Match(parent))
}

fn read_input_from_end(
    file: &mut File,
    length: u64,
    session: &str,
    user_id: &str,
) -> Option<(u64, Option<String>)> {
    let lower = length.saturating_sub(MAX_INPUT_JOURNAL_BYTES);
    let mut end = length.checked_sub(1)?;
    file.seek(SeekFrom::Start(end)).ok()?;
    let mut newline = [0];
    file.read_exact(&mut newline).ok()?;
    if newline != [b'\n'] {
        return None;
    }
    let mut chunk = [0; 16 * 1024];
    let mut line = Vec::new();
    while end > lower {
        let start = end.saturating_sub(chunk.len() as u64).max(lower);
        let bytes = &mut chunk[..(end - start) as usize];
        file.seek(SeekFrom::Start(start)).ok()?;
        file.read_exact(bytes).ok()?;
        for (index, byte) in bytes.iter().copied().enumerate().rev() {
            if byte == b'\n' {
                line.reverse();
                if let InputRecord::Match(parent) = match_input(&line, session, user_id)? {
                    return Some((start + index as u64 + 1, parent.map(str::to_owned)));
                }
                line.clear();
            } else {
                line.push(byte);
            }
        }
        end = start;
    }
    if lower != 0 {
        return None;
    }
    line.reverse();
    match match_input(&line, session, user_id)? {
        InputRecord::Match(parent) => Some((0, parent.map(str::to_owned))),
        InputRecord::Unrelated => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::io::Write;

    const SESSION: &str = "5b545134-b7ac-48f8-aa54-ae9de2ac9d8b";
    const USER: &str = "b999422d-876e-44d4-89d5-3fae5bdc49de";
    const PARENT: &str = "6210be46-70bc-4d9c-973b-cde63076d625";

    fn input() -> Value {
        serde_json::json!({
            "type":"user", "uuid":USER, "sessionId":SESSION,
            "parentUuid":PARENT, "isSidechain":false,
        })
    }

    #[test]
    fn journal_edit_reads_only_new_records_of_the_owned_session() {
        let root = tempfile::tempdir().unwrap();
        let path = root
            .path()
            .canonicalize()
            .unwrap()
            .join(format!("{SESSION}.jsonl"));
        std::fs::write(&path, format!("{}\n", input())).unwrap();
        let capture = || {
            let file = open_session(&path).unwrap();
            OpenJournal {
                project: "project".into(),
                path: path.clone(),
                offset: file.metadata().unwrap().len(),
                file,
            }
        };
        assert!(capture().read_input(SESSION, USER, false).is_none());

        let opened = capture();
        let mut append = File::options().append(true).open(&path).unwrap();
        let mut sidechain = input();
        sidechain["isSidechain"] = true.into();
        writeln!(append, "{sidechain}").unwrap();
        writeln!(append, "{}", input()).unwrap();
        assert_eq!(
            opened
                .read_input(SESSION, USER, false)
                .unwrap()
                .parent_id
                .as_deref(),
            Some(PARENT),
        );
    }

    #[test]
    fn journal_edit_rejects_a_receipt_from_the_replaced_file() {
        let root = tempfile::tempdir().unwrap();
        let path = root
            .path()
            .canonicalize()
            .unwrap()
            .join(format!("{SESSION}.jsonl"));
        std::fs::write(&path, b"").unwrap();
        let original = OpenJournal {
            project: "project".into(),
            path: path.clone(),
            offset: 0,
            file: open_session(&path).unwrap(),
        };
        let old = path.with_extension("old");
        std::fs::rename(&path, &old).unwrap();
        std::fs::write(&path, b"").unwrap();
        std::fs::write(&old, format!("{}\n", input())).unwrap();
        assert!(original.read_input(SESSION, USER, false).is_none());
    }

    #[test]
    fn located_journal_uses_the_open_file_when_memory_points_elsewhere() {
        let root = tempfile::tempdir().unwrap();
        let projects = root.path().canonicalize().unwrap().join("projects");
        let native = projects.join("native");
        let custom = projects.join("custom");
        fs::create_dir_all(&native).unwrap();
        fs::create_dir_all(&custom).unwrap();
        let path = native.join(format!("{SESSION}.jsonl"));
        fs::write(&path, "").unwrap();
        let original = OpenJournal::existing(&projects, "native".into(), SESSION).unwrap();
        fs::write(path, format!("{}\n", input())).unwrap();

        let journal = TurnJournal {
            projects,
            source: Some(SESSION.into()),
            existing: Some(original),
            forked_history: false,
        };
        let observation = journal
            .observe(
                SESSION.into(),
                Some(custom.join("memory")),
                Some(USER.into()),
            )
            .unwrap();
        assert_eq!(observation.project, "native");
        assert_eq!(
            observation.input.unwrap().parent_id.as_deref(),
            Some(PARENT)
        );
    }

    #[test]
    fn journal_location_is_scoped_to_the_selected_configuration() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let projects = root.join("claude/projects");
        let other_projects = root.join("other-claude/projects");
        let key = "reported-project-a2f031";
        for directory in [&projects, &other_projects] {
            fs::create_dir_all(directory.join(key)).unwrap();
        }
        let reported = projects.join(key).join("memory");
        assert_eq!(
            advertised_project(&projects, &reported).as_deref(),
            Some(key)
        );
        assert!(advertised_project(&other_projects, &reported).is_none());
        assert!(advertised_project(&projects, &projects.join(key).join("custom")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn journal_location_rejects_symlinked_projects() {
        let root = tempfile::tempdir().unwrap();
        let projects = root.path().canonicalize().unwrap().join("projects");
        let native = projects.join("actual");
        fs::create_dir_all(&native).unwrap();
        let alias = projects.join("alias");
        std::os::unix::fs::symlink(native, &alias).unwrap();
        assert!(advertised_project(&projects, &alias.join("memory")).is_none());
    }

    #[test]
    fn fork_readback_stops_at_the_new_input_before_the_copied_prefix() {
        let mut file = tempfile::tempfile().unwrap();
        let prefix = "unrelated copied history\n";
        let mut user = input();
        user["message"] = serde_json::json!({"content":"a".repeat(20_000)});
        write!(file, "{prefix}{user}\n{{\"type\":\"assistant\"}}\n").unwrap();
        let length = file.metadata().unwrap().len();

        assert_eq!(
            read_input_from_end(&mut file, length, SESSION, USER),
            Some((prefix.len() as u64, Some(PARENT.to_owned()))),
        );
    }

    #[test]
    fn journal_edit_rejects_an_incomplete_input_record() {
        let record = input().to_string();
        assert!(read_input(record.as_bytes(), SESSION, USER, 0).is_none());
    }
}
