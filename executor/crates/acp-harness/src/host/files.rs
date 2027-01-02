// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs::File,
    io::{self, Read, Write},
    path::Path,
};

use cap_std::fs::{Dir, OpenOptions};
use serde_json::{json, Value};

use super::{Action, Decision, OnceLock, MAX_BYTES};

/// Open a managed attachment under an already authorized root. The handle
/// cannot follow a path component that escapes the approved directory.
pub fn open_regular_attachment(root: &Path, relative: &Path) -> io::Result<File> {
    let dir = Dir::open_ambient_dir(root, cap_std::ambient_authority())?;
    regular_file(&dir, relative, regular_options().read(true))
}

fn regular_options() -> OpenOptions {
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        let mut options = OpenOptions::new();
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
        options
    }
    #[cfg(not(unix))]
    OpenOptions::new()
}

pub(super) fn perform(
    root: &Dir,
    path: &Path,
    action: Action,
    gate: Option<&OnceLock<Decision>>,
) -> io::Result<Value> {
    let mut options = regular_options();
    match action {
        Action::Read { line, limit, .. } => {
            let file = regular_file(root, path, options.read(true))?;
            let mut content = String::new();
            file.take(MAX_BYTES as u64 + 1)
                .read_to_string(&mut content)?;
            if content.len() > MAX_BYTES {
                return Err(io::ErrorKind::FileTooLarge.into());
            }
            let slice: String = content
                .split_inclusive('\n')
                .skip((line.unwrap_or(1) - 1) as usize)
                .take(limit.unwrap_or(u32::MAX) as usize)
                .collect();
            Ok(json!({"content":slice}))
        }
        Action::Write { content, .. } => {
            // Directory creation is already a side effect. Resolve the race once
            // before it, and report the actual file result after this point.
            let gate = gate.expect("write has a commit guard");
            if *gate.get_or_init(|| Decision::Commit) == Decision::Cancel {
                return Err(io::ErrorKind::Interrupted.into());
            }
            if let Some(parent) = path.parent() {
                root.create_dir_all(parent)?;
            }
            let mut file = regular_file(root, path, options.create(true).write(true))?;
            // Validate the opened handle before truncating, never the pathname alone.
            file.set_len(0)?;
            file.write_all(content.as_bytes())?;
            Ok(json!({}))
        }
        _ => unreachable!(),
    }
}

fn regular_file(root: &Dir, path: &Path, options: &OpenOptions) -> io::Result<File> {
    let file = root.open_with(path, options)?.into_std();
    let metadata = file.metadata()?;
    if !metadata.is_file() || !single_link(&file, &metadata)? {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(file)
}

#[cfg(unix)]
fn single_link(_: &File, metadata: &std::fs::Metadata) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    Ok(metadata.nlink() == 1)
}

#[cfg(windows)]
fn single_link(file: &File, _: &std::fs::Metadata) -> io::Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the file outlives the call, and info is writable for its duration.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info.nNumberOfLinks == 1)
}
