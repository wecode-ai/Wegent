// SPDX-License-Identifier: Apache-2.0

//! Bind artifact creation and publication to verified workspace directories.

use std::{
    ffi::OsStr,
    fs::{self, File},
    io,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

pub(super) use platform::StagedFile;

pub(super) struct ArtifactDirectory {
    workspace: PathBuf,
    path: PathBuf,
    root: File,
    directory: File,
    _parents: Vec<File>,
}

impl ArtifactDirectory {
    pub(super) fn prepare(workspace: &Path) -> Result<Arc<Self>, String> {
        let mut directory = Self::open(workspace, workspace)?;
        for name in ["outputs", "generated-images"] {
            let candidate = directory.path.join(name);
            let resolved = match candidate.canonicalize() {
                Ok(path) => path,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    platform::create_child(&directory, name).map_err(|error| {
                        format!("Failed to create generated image directory: {error}")
                    })?;
                    candidate
                }
                Err(error) => {
                    return Err(format!(
                        "Failed to resolve generated image directory: {error}"
                    ))
                }
            };
            if !resolved.starts_with(workspace) {
                return Err("Generated image directory escapes the task workspace".into());
            }
            let (opened, parents) = platform::open_directory(workspace, &resolved, &directory.root)
                .map_err(|error| format!("Failed to bind generated image directory: {error}"))?;
            directory.path = resolved;
            directory.directory = opened;
            directory._parents = parents;
        }
        Ok(Arc::new(directory))
    }

    fn open(workspace: &Path, path: &Path) -> Result<Self, String> {
        let root = platform::open_root(workspace)
            .map_err(|error| format!("Failed to bind image workspace: {error}"))?;
        let (directory, parents) = platform::open_directory(workspace, path, &root)
            .map_err(|error| format!("Failed to bind image directory: {error}"))?;
        Ok(Self {
            workspace: workspace.to_path_buf(),
            path: path.to_path_buf(),
            root,
            directory,
            _parents: parents,
        })
    }

    pub(super) fn stage(self: &Arc<Self>) -> io::Result<StagedFile> {
        platform::stage(Arc::clone(self))
    }

    pub(super) fn open_file(&self, name: &OsStr) -> io::Result<File> {
        platform::open_file(self, name)
    }

    pub(super) fn current_path(&self) -> Result<PathBuf, String> {
        let current = self
            .path
            .canonicalize()
            .map_err(|_| "Generated image directory changed during publication")?;
        if !current.starts_with(&self.workspace)
            || !platform::same_directory(&self.directory, &current).unwrap_or(false)
        {
            return Err("Generated image directory changed during publication".into());
        }
        Ok(current)
    }
}

/// Authorize and open the same workspace file without copying or publishing it.
pub(super) fn open_workspace_file(
    workspace: &Path,
    path: &Path,
) -> Result<(File, PathBuf), String> {
    let path = path
        .canonicalize()
        .map_err(|_| "Image artifact is unavailable")?;
    if !path.starts_with(workspace) {
        return Err("Image artifact escapes the task workspace".into());
    }
    let parent = path
        .parent()
        .ok_or("Image artifact has no parent directory")?;
    let directory = ArtifactDirectory::open(workspace, parent)?;
    let name = path.file_name().ok_or("Image artifact has no filename")?;
    let file = directory
        .open_file(name)
        .map_err(|_| "Cannot open image artifact")?;
    Ok((file, path))
}

fn relative_components<'a>(workspace: &Path, path: &'a Path) -> io::Result<Vec<&'a OsStr>> {
    path.strip_prefix(workspace)
        .map_err(|_| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Image directory escapes workspace",
            )
        })?
        .components()
        .map(|component| match component {
            Component::Normal(name) => Ok(name),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid image path component",
            )),
        })
        .collect()
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::{
        ffi::CString,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{
                ffi::OsStrExt,
                fs::{MetadataExt, OpenOptionsExt},
            },
        },
    };

    fn name(value: &OsStr) -> io::Result<CString> {
        CString::new(value.as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid image filename"))
    }

    pub(super) fn open_root(path: &Path) -> io::Result<File> {
        let expected = path.metadata()?;
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)?;
        if !same_identity(&file.metadata()?, &expected) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Image workspace changed",
            ));
        }
        Ok(file)
    }

    pub(super) fn open_directory(
        workspace: &Path,
        path: &Path,
        root: &File,
    ) -> io::Result<(File, Vec<File>)> {
        let mut directory = root.try_clone()?;
        for component in relative_components(workspace, path)? {
            directory = open_at(&directory, component, libc::O_DIRECTORY)?;
        }
        Ok((directory, Vec::new()))
    }

    fn open_at(directory: &File, component: &OsStr, flags: i32) -> io::Result<File> {
        let name = name(component)?;
        // SAFETY: the held directory and NUL-terminated component remain valid for the call.
        let fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC | flags,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new owned descriptor.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    pub(super) fn create_child(directory: &ArtifactDirectory, child: &str) -> io::Result<()> {
        let name = name(OsStr::new(child))?;
        // SAFETY: mkdirat uses the held parent and a valid single filename.
        let result =
            unsafe { libc::mkdirat(directory.directory.as_raw_fd(), name.as_ptr(), 0o777) };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::AlreadyExists {
            Ok(())
        } else {
            Err(error)
        }
    }

    pub(super) fn open_file(directory: &ArtifactDirectory, filename: &OsStr) -> io::Result<File> {
        open_at(&directory.directory, filename, 0)
    }

    fn same_identity(left: &fs::Metadata, right: &fs::Metadata) -> bool {
        left.dev() == right.dev() && left.ino() == right.ino()
    }

    pub(super) fn same_directory(file: &File, path: &Path) -> io::Result<bool> {
        Ok(same_identity(&file.metadata()?, &path.metadata()?))
    }

    pub(in super::super) struct StagedFile {
        file: File,
        name: CString,
        directory: Arc<ArtifactDirectory>,
    }

    pub(super) fn stage(directory: Arc<ArtifactDirectory>) -> io::Result<StagedFile> {
        let filename = format!(".{}.tmp", uuid::Uuid::new_v4());
        let name = name(OsStr::new(&filename))?;
        // SAFETY: create exclusively beneath the held directory; returned fd is owned below.
        let fd = unsafe {
            libc::openat(
                directory.directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW,
                0o600,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new owned descriptor.
        Ok(StagedFile {
            directory,
            name,
            file: unsafe { File::from_raw_fd(fd) },
        })
    }

    impl StagedFile {
        pub(in super::super) fn file_mut(&mut self) -> &mut File {
            &mut self.file
        }

        pub(in super::super) fn publish_noclobber(&mut self, filename: &str) -> io::Result<()> {
            let destination = name(OsStr::new(filename))?;
            let fd = self.directory.directory.as_raw_fd();
            // SAFETY: both names are relative to the same held directory. linkat never replaces a destination.
            let result =
                unsafe { libc::linkat(fd, self.name.as_ptr(), fd, destination.as_ptr(), 0) };
            if result == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        }
    }

    impl Drop for StagedFile {
        fn drop(&mut self) {
            // SAFETY: remove only the private staging name in the held directory.
            unsafe {
                libc::unlinkat(self.directory.directory.as_raw_fd(), self.name.as_ptr(), 0);
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    fn opened_path(file: &File) -> io::Result<PathBuf> {
        use std::os::windows::ffi::OsStringExt;
        let mut buffer = vec![0_u16; 32768];
        // SAFETY: the file handle and writable UTF-16 buffer remain valid for the call.
        let size = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                0,
            )
        } as usize;
        if size == 0 || size >= buffer.len() {
            return Err(io::Error::last_os_error());
        }
        Ok(PathBuf::from(std::ffi::OsString::from_wide(
            &buffer[..size],
        )))
    }

    fn open_directory_handle(path: &Path) -> io::Result<File> {
        // Denying delete sharing keeps each real ancestor fixed until publication finishes.
        let file = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_dir()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || opened_path(&file)? != path
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Image directory changed",
            ));
        }
        Ok(file)
    }

    pub(super) fn open_root(path: &Path) -> io::Result<File> {
        open_directory_handle(path)
    }

    pub(super) fn open_directory(
        workspace: &Path,
        path: &Path,
        root: &File,
    ) -> io::Result<(File, Vec<File>)> {
        let mut parents = vec![root.try_clone()?];
        let mut current = workspace.to_path_buf();
        for component in relative_components(workspace, path)? {
            current.push(component);
            parents.push(open_directory_handle(&current)?);
        }
        Ok((
            parents.last().expect("workspace handle").try_clone()?,
            parents,
        ))
    }

    pub(super) fn create_child(directory: &ArtifactDirectory, child: &str) -> io::Result<()> {
        match fs::create_dir(directory.path.join(child)) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            result => result,
        }
    }

    pub(super) fn open_file(directory: &ArtifactDirectory, filename: &OsStr) -> io::Result<File> {
        let path = directory.path.join(filename);
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)?;
        if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || opened_path(&file)? != path
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Image artifact changed",
            ));
        }
        Ok(file)
    }

    pub(super) fn same_directory(file: &File, path: &Path) -> io::Result<bool> {
        Ok(opened_path(file)? == path)
    }

    pub(in super::super) struct StagedFile {
        // Keep the directory guards alive until NamedTempFile has cleaned up.
        file: Option<tempfile::NamedTempFile>,
        directory: Arc<ArtifactDirectory>,
    }

    pub(super) fn stage(directory: Arc<ArtifactDirectory>) -> io::Result<StagedFile> {
        Ok(StagedFile {
            file: Some(tempfile::NamedTempFile::new_in(&directory.path)?),
            directory,
        })
    }

    impl StagedFile {
        pub(in super::super) fn file_mut(&mut self) -> &mut File {
            self.file
                .as_mut()
                .expect("active staging file")
                .as_file_mut()
        }

        pub(in super::super) fn publish_noclobber(&mut self, filename: &str) -> io::Result<()> {
            self.file
                .take()
                .expect("active staging file")
                .persist_noclobber(self.directory.path.join(filename))
                .map(|_| ())
                .map_err(|error| error.error)
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn image_generation_output_links_never_create_or_redirect_files_outside_workspace() {
        use std::os::unix::fs::symlink;
        let workspace_guard = tempfile::tempdir().unwrap();
        let workspace = workspace_guard.path().canonicalize().unwrap();
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), workspace.join("outputs")).unwrap();
        assert!(ArtifactDirectory::prepare(&workspace).is_err());
        assert!(!outside.path().join("generated-images").exists());
        fs::remove_file(workspace.join("outputs")).unwrap();
        let actual = workspace.join("real-outputs");
        fs::create_dir(&actual).unwrap();
        symlink(&actual, workspace.join("outputs")).unwrap();
        let directory = ArtifactDirectory::prepare(&workspace).unwrap();
        assert!(directory.current_path().unwrap().starts_with(&actual));
        let retained = actual.join("retained-images");
        fs::rename(actual.join("generated-images"), &retained).unwrap();
        symlink(outside.path(), actual.join("generated-images")).unwrap();
        let mut staged = directory.stage().unwrap();
        staged.file_mut().write_all(b"original image").unwrap();
        staged.publish_noclobber("image.png").unwrap();
        assert_eq!(
            fs::read(retained.join("image.png")).unwrap(),
            b"original image"
        );
        assert!(!outside.path().join("image.png").exists());
        assert!(directory.current_path().is_err());
    }
}
