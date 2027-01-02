// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Session-scoped host grants. Only operations on an already-approved terminal
//! handle can run without asking for a new one-shot decision.

mod files;
pub use files::open_regular_attachment;
mod terminal;
#[cfg(test)]
mod tests;

use std::{
    collections::BTreeMap,
    future::Future,
    io,
    path::{Component, Path, PathBuf},
    sync::{Arc, OnceLock},
};

use crate::{Event, PermissionOption};
use cap_std::fs::Dir;
use serde::Deserialize;
use serde_json::{json, Value};
use terminal::Terminal;
use tokio::sync::Semaphore;

// A detached spawn_blocking worker must keep its slot until it actually exits,
// even when its async parent was aborted or its session has already closed.
static BLOCKING_SLOTS: Semaphore = Semaphore::const_new(super::requests::MAX_PENDING_REQUESTS);

#[derive(PartialEq, Eq)]
enum Decision {
    Commit,
    Cancel,
}

pub(super) struct CommitGuard(Option<Arc<OnceLock<Decision>>>);

impl CommitGuard {
    pub(super) fn try_cancel(&self) -> bool {
        self.0
            .as_ref()
            .is_none_or(|gate| *gate.get_or_init(|| Decision::Cancel) == Decision::Cancel)
    }
}

impl Drop for CommitGuard {
    fn drop(&mut self) {
        self.try_cancel();
    }
}

async fn blocking<T: Send + 'static>(
    slots: &'static Semaphore,
    operation: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> io::Result<T> {
    let slot = slots
        .try_acquire()
        .map_err(|_| io::ErrorKind::ResourceBusy)?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        operation()
    })
    .await?
}

const MAX_BYTES: usize = 2 * 1024 * 1024;
// Bound retained write bodies across sessions, from approval through blocking I/O.
static WRITE_BYTES: Semaphore = Semaphore::const_new(8 * MAX_BYTES);
const MAX_TERMINALS: usize = 16;
// Keep untrusted input to a single approval within the tool argument budget.
const MAX_APPROVAL_BYTES: usize = 32 * 1024;
// Only the host may choose where approved tools load their user configuration.
const HOME_SETTINGS: &[&str] = &[
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
];
pub(super) const ALLOW: &str = "allow_once";

pub(super) struct Host {
    pub(super) cwd: PathBuf,
    roots: BTreeMap<PathBuf, Option<Arc<Dir>>>,
    terminals: BTreeMap<String, Arc<OnceLock<Terminal>>>,
}

#[derive(Deserialize, serde::Serialize)]
pub(super) struct Environment {
    name: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(tag = "method", rename_all_fields = "camelCase")]
pub(super) enum Action {
    #[serde(rename = "fs/read_text_file")]
    Read {
        path: PathBuf,
        line: Option<u32>,
        limit: Option<u32>,
    },
    #[serde(rename = "fs/write_text_file")]
    Write {
        path: PathBuf,
        content: String,
        #[serde(skip)]
        reservation: Option<tokio::sync::SemaphorePermit<'static>>,
    },
    #[serde(rename = "terminal/create")]
    Create {
        command: String,
        args: Option<Vec<String>>,
        env: Option<Vec<Environment>>,
        cwd: Option<PathBuf>,
        output_byte_limit: Option<usize>,
    },
    #[serde(rename = "terminal/output")]
    Output { terminal_id: String },
    #[serde(rename = "terminal/wait_for_exit")]
    Wait { terminal_id: String },
    #[serde(rename = "terminal/kill")]
    Kill { terminal_id: String },
    #[serde(rename = "terminal/release")]
    Release { terminal_id: String },
    #[serde(other)]
    Unsupported,
}

pub(super) fn valid_environment<'a>(mut env: impl Iterator<Item = (&'a str, &'a str)>) -> bool {
    let mut keys = std::collections::BTreeSet::new();
    env.all(|(name, value)| {
        let key = name.to_ascii_uppercase();
        !key.is_empty()
            && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            && !value.contains('\0')
            && !HOME_SETTINGS.contains(&key.as_str())
            && !matches!(
                key.as_str(),
                "PATH"
                    | "PATHEXT"
                    | "SYSTEMROOT"
                    | "COMSPEC"
                    | "TMP"
                    | "TEMP"
                    | "TMPDIR"
                    | "BASH_ENV"
                    | "ENV"
                    | "SHELLOPTS"
                    | "BASHOPTS"
                    | "ZDOTDIR"
                    | "IFS"
                    | "CDPATH"
                    | "GCONV_PATH"
                    | "RUBYOPT"
                    | "PERL5OPT"
                    | "JAVA_TOOL_OPTIONS"
                    | "_JAVA_OPTIONS"
                    | "JDK_JAVA_OPTIONS"
            )
            && ![
                "LD_",
                "DYLD_",
                "NODE_",
                "PYTHON",
                "GIT_",
                "ELECTRON_",
                "WEGENT_",
                "WEWORK_",
                "EXECUTOR_",
            ]
            .iter()
            .any(|prefix| key.starts_with(prefix))
            && ![
                "TOKEN",
                "SECRET",
                "PASSWORD",
                "API_KEY",
                "PRIVATE_KEY",
                "CREDENTIAL",
            ]
            .iter()
            .any(|part| key.contains(part))
            && keys.insert(key)
    })
}

impl Action {
    pub(super) fn parse(mut frame: Value, request_id: u64) -> Result<(Self, Option<Event>), i64> {
        let mut params = frame["params"].take();
        params
            .as_object_mut()
            .ok_or(-32602i64)?
            .insert("method".into(), frame["method"].take());
        let mut action: Self = serde_json::from_value(params).map_err(|_| -32602i64)?;
        let path = match &action {
            Self::Read { path, .. } | Self::Write { path, .. } => Some(path),
            Self::Create { cwd, .. } => cwd.as_ref(),
            _ => None,
        };
        if path.is_some_and(|p| !p.is_absolute() || p.as_os_str().len() > MAX_APPROVAL_BYTES) {
            return Err(-32602);
        }
        let (kind, title, input) = match &action {
            Self::Unsupported => return Err(-32601),
            Self::Read { path, line, limit } => (
                "read",
                format!("fs/read_text_file {path:?}"),
                json!({"path":path,"line":line,"limit":limit}),
            ),
            Self::Write { path, content, .. } => {
                if content.len() > MAX_BYTES {
                    return Err(-32602);
                }
                let preview = &content[..content.floor_char_boundary(MAX_APPROVAL_BYTES)];
                let bytes = content.len();
                let truncated = preview.len() < bytes;
                let title = if truncated {
                    format!("fs/write_text_file ({bytes} bytes, truncated preview) {path:?}")
                } else {
                    format!("fs/write_text_file {path:?}")
                };
                (
                    "edit",
                    title,
                    json!({"path":path,"bytes":bytes,"truncated":truncated,"content":preview}),
                )
            }
            Self::Create {
                command,
                args,
                cwd,
                env,
                ..
            } => {
                let args = args.as_deref().unwrap_or_default();
                let env = env.as_deref().unwrap_or_default();
                let bytes = command.len()
                    + args.iter().map(|arg| arg.len() + 1).sum::<usize>()
                    + env
                        .iter()
                        .map(|var| var.name.len() + var.value.len() + 2)
                        .sum::<usize>();
                if command.is_empty()
                    || bytes > MAX_APPROVAL_BYTES
                    || !valid_environment(
                        env.iter()
                            .map(|item| (item.name.as_str(), item.value.as_str())),
                    )
                {
                    return Err(-32602);
                }
                (
                    "execute",
                    format!("terminal/create {command:?} {args:?}"),
                    json!({"command":command,"args":args,"cwd":cwd,"env":env}),
                )
            }
            _ => return Ok((action, None)),
        };
        if let Self::Write {
            content,
            reservation,
            ..
        } = &mut action
        {
            *reservation = Some(
                WRITE_BYTES
                    .try_acquire_many(content.len() as u32)
                    .map_err(|_| -32000i64)?,
            );
        }
        let event = Event::Permission {
            host_request: true,
            request_id,
            approval_metadata: None,
            tool_call: json!({"toolCallId":format!("host-{request_id}"),"title":title,"kind":kind,"rawInput":input}),
            options: [ALLOW, "reject_once"]
                .into_iter()
                .map(|kind| PermissionOption {
                    option_id: kind.into(),
                    kind: kind.into(),
                    name: kind.into(),
                })
                .collect(),
        };
        Ok((action, Some(event)))
    }
}

fn relative(cwd: &Path, path: &Path) -> io::Result<PathBuf> {
    let path = path
        .strip_prefix(cwd)
        .map_err(|_| io::ErrorKind::PermissionDenied)?;
    if path
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(path.to_owned())
}

impl Host {
    pub(super) async fn new(cwd: &Path, additional: &[PathBuf]) -> io::Result<Self> {
        let mut paths = additional.to_vec();
        let required = cwd.to_owned();
        paths.push(required.clone());
        let roots = tokio::task::spawn_blocking(move || {
            let mut roots = BTreeMap::new();
            for path in paths {
                if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir)
                {
                    return Err(io::Error::from(io::ErrorKind::InvalidInput));
                }
                // Keep an unavailable nested grant in the index so lookup cannot
                // silently fall through to a broader ancestor directory.
                let dir = match Dir::open_ambient_dir(&path, cap_std::ambient_authority()) {
                    Ok(dir) => Some(Arc::new(dir)),
                    Err(error) if path == required => return Err(error),
                    Err(_) => None,
                };
                roots.insert(path, dir);
            }
            Ok(roots)
        })
        .await??;
        Ok(Self {
            cwd: cwd.into(),
            roots,
            terminals: BTreeMap::new(),
        })
    }

    fn resolve(&self, path: &Path) -> io::Result<(Arc<Dir>, PathBuf)> {
        for ancestor in path.ancestors() {
            if let Some(dir) = self.roots.get(ancestor) {
                let handle = dir.as_ref().ok_or(io::ErrorKind::NotFound)?;
                return Ok((handle.clone(), relative(ancestor, path)?));
            }
        }
        Err(io::ErrorKind::PermissionDenied.into())
    }

    pub(super) fn cancel(&mut self) {
        self.terminals.clear();
    }

    // Request IDs are monotonically allocated per session, so cancelling another
    // operation (including wait_for_exit) never removes a live terminal.
    pub(super) fn abandon(&mut self, request_id: u64) {
        self.terminals.remove(&request_id.to_string());
    }

    pub(super) fn contains(&self, action: &Action) -> bool {
        let path = match action {
            Action::Read { path, .. } | Action::Write { path, .. } => path,
            Action::Create {
                cwd: Some(path), ..
            } => path,
            _ => return true,
        };
        self.resolve(path).is_ok()
    }

    pub(super) fn start(
        &mut self,
        id: u64,
        action: Action,
    ) -> io::Result<(
        CommitGuard,
        impl Future<Output = io::Result<Value>> + Send + 'static,
    )> {
        let gate = matches!(&action, Action::Write { .. }).then(|| Arc::new(OnceLock::new()));
        let guard = CommitGuard(gate.clone());
        let mut waiter = None;
        let mut file = None;
        let mut startup = None;
        let value = match action {
            Action::Unsupported => return Err(io::ErrorKind::Unsupported.into()),
            Action::Read { line: Some(0), .. } => return Err(io::ErrorKind::InvalidInput.into()),
            Action::Read { ref path, .. } | Action::Write { ref path, .. } => {
                let (root, path) = self.resolve(path)?;
                file = Some((root, path, action));
                Value::Null
            }
            Action::Create {
                command,
                args,
                env,
                cwd,
                output_byte_limit,
            } => {
                if self.terminals.len() >= MAX_TERMINALS {
                    return Err(io::ErrorKind::ResourceBusy.into());
                }
                let cwd = cwd.unwrap_or_else(|| self.cwd.clone());
                let (root, path) = self.resolve(&cwd)?;
                let key = id.to_string();
                let slot = Arc::new(OnceLock::new());
                let reservation = Arc::downgrade(&slot);
                self.terminals.insert(key.clone(), slot);
                startup = Some(move || -> io::Result<()> {
                    if reservation.strong_count() == 0 {
                        return Err(io::ErrorKind::Interrupted.into());
                    }
                    let dir = if path.as_os_str().is_empty() {
                        root.try_clone()?
                    } else {
                        root.open_dir(path)?
                    };
                    if reservation.strong_count() == 0 {
                        return Err(io::ErrorKind::Interrupted.into());
                    }
                    let terminal = Terminal::start(
                        dir,
                        &cwd,
                        command,
                        args.unwrap_or_default(),
                        env.unwrap_or_default(),
                        output_byte_limit,
                    )?;
                    // Never hold the reservation across a blocking operation. If release
                    // or cancellation won the race, dropping Terminal stops its group.
                    reservation
                        .upgrade()
                        .ok_or(io::ErrorKind::Interrupted)?
                        .set(terminal)
                        .map_err(|_| io::ErrorKind::AlreadyExists.into())
                });
                json!({"terminalId":key})
            }
            Action::Output { terminal_id } => self.terminal(&terminal_id)?.snapshot(),
            Action::Wait { terminal_id } => {
                waiter = Some(self.terminal(&terminal_id)?.wait());
                Value::Null
            }
            Action::Kill { terminal_id } => {
                self.terminal(&terminal_id)?.kill();
                json!({})
            }
            Action::Release { terminal_id } => {
                self.terminals
                    .remove(&terminal_id)
                    .ok_or(io::ErrorKind::NotFound)?;
                json!({})
            }
        };
        Ok((guard, async move {
            if let Some(startup) = startup {
                blocking(&BLOCKING_SLOTS, startup).await?;
            }
            if let Some(wait) = waiter {
                return wait.await;
            }
            if let Some((root, path, action)) = file {
                return blocking(&BLOCKING_SLOTS, move || {
                    files::perform(&root, &path, action, gate.as_deref())
                })
                .await;
            }
            Ok(value)
        }))
    }

    fn terminal(&mut self, key: &str) -> io::Result<&mut Terminal> {
        self.terminals
            .get_mut(key)
            .and_then(Arc::get_mut)
            .and_then(OnceLock::get_mut)
            .ok_or_else(|| io::ErrorKind::NotFound.into())
    }
}
