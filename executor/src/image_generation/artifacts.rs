// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    ffi::OsStr,
    fs::{self, File},
    io::{BufReader, Cursor, Read, Write},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use image::{ImageFormat, ImageReader};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::agents::runtime_capabilities::workspace_root;
use crate::path_compat::strip_windows_verbatim_prefix;

#[path = "artifact_directory.rs"]
mod artifact_directory;
use artifact_directory::{ArtifactDirectory, StagedFile};

pub(super) const MAX_GENERATED_IMAGE_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct GeneratedImageArtifact {
    pub workspace_path: String,
    pub relative_path: String,
    pub absolute_path: String,
    pub mime_type: String,
    pub size: u64,
    pub width: u32,
    pub height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revised_prompt: Option<String>,
}

/// Materialize a native Codex result using the same artifact path as Images API results.
pub fn materialize_generated_image(
    saved_path: &str,
    workspace_path: &str,
) -> Result<GeneratedImageArtifact, String> {
    let workspace = canonical_workspace(workspace_path)?;
    let requested = expand_home_path(saved_path)?;
    let source = if requested.is_absolute() {
        requested
    } else {
        workspace.join(requested)
    };
    let source = source
        .canonicalize()
        .map_err(|error| format!("Failed to resolve generated image: {error}"))?;
    let metadata = source
        .metadata()
        .map_err(|error| format!("Failed to inspect generated image: {error}"))?;
    if !metadata.is_file() || metadata.len() > MAX_GENERATED_IMAGE_BYTES {
        return Err("Generated image must be a file no larger than 50 MiB".to_owned());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let source_file = options
        .open(source)
        .map_err(|error| format!("Failed to open generated image: {error}"))?;
    materialize_opened_image(source_file, &workspace)
}

fn materialize_opened_image(
    file: File,
    workspace: &Path,
) -> Result<GeneratedImageArtifact, String> {
    let metadata = file
        .metadata()
        .map_err(|_| "Cannot inspect opened generated image")?;
    validate_image_file(&metadata)?;
    let mut bytes = Vec::new();
    file.take(MAX_GENERATED_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Failed to snapshot generated image: {error}"))?;
    // Validate and publish exactly this bounded snapshot, never reopening the source path.
    save_generated_image(&bytes, workspace)
}

/// Read an existing workspace artifact without hashing, copying or creating output files.
pub(crate) fn existing_image_artifact(
    saved_path: &str,
    workspace_path: &str,
) -> Result<GeneratedImageArtifact, String> {
    let workspace = canonical_workspace(workspace_path)?;
    let requested = expand_home_path(saved_path)?;
    let source = if requested.is_absolute() {
        requested
    } else {
        workspace.join(requested)
    };
    let (file, path) = artifact_directory::open_workspace_file(&workspace, &source)?;
    let metadata = file
        .metadata()
        .map_err(|_| "Cannot inspect image artifact")?;
    validate_image_file(&metadata)?;
    let reader = ImageReader::new(BufReader::new(file))
        .with_guessed_format()
        .map_err(|error| format!("Failed to detect generated image format: {error}"))?;
    let format = reader.format().ok_or("Generated image format is unknown")?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|error| format!("Failed to read generated image dimensions: {error}"))?;
    artifact_metadata(&workspace, &path, format, metadata.len(), width, height)
}

fn validate_image_file(metadata: &fs::Metadata) -> Result<(), String> {
    if !metadata.is_file() || metadata.len() > MAX_GENERATED_IMAGE_BYTES {
        return Err("Generated image must be a file no larger than 50 MiB".into());
    }
    Ok(())
}

pub(super) fn save_generated_image(
    bytes: &[u8],
    workspace: &Path,
) -> Result<GeneratedImageArtifact, String> {
    match prepare_generated_image(bytes, workspace)?.publish()? {
        PublishedArtifact::Created(artifact) => Ok(artifact),
        PublishedArtifact::Existing(output) => output.verify_existing(),
    }
}

/// Owned preparation may finish after cancellation, but it never publishes a file.
pub(super) struct PreparedArtifact {
    staged: StagedFile,
    output: ArtifactOutput,
}

pub(super) enum PublishedArtifact {
    Created(GeneratedImageArtifact),
    Existing(ArtifactOutput),
}

pub(super) struct ArtifactOutput {
    directory: Arc<ArtifactDirectory>,
    workspace: PathBuf,
    filename: String,
    digest: String,
    size: u64,
    format: ImageFormat,
    width: u32,
    height: u32,
}

impl PreparedArtifact {
    /// The caller authorizes this short commit separately from blocking preparation.
    pub(super) fn publish(mut self) -> Result<PublishedArtifact, String> {
        self.output.directory.current_path()?;
        match self.staged.publish_noclobber(&self.output.filename) {
            Ok(()) => Ok(PublishedArtifact::Created(self.output.artifact()?)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                Ok(PublishedArtifact::Existing(self.output))
            }
            Err(error) => Err(format!("Failed to publish generated image: {error}")),
        }
    }
}

impl ArtifactOutput {
    pub(super) fn verify_existing(self) -> Result<GeneratedImageArtifact, String> {
        verify_existing_artifact(&self.directory, &self.filename, &self.digest, self.size)?;
        self.artifact()
    }

    fn artifact(&self) -> Result<GeneratedImageArtifact, String> {
        let destination = self.directory.current_path()?.join(&self.filename);
        artifact_metadata(
            &self.workspace,
            &destination,
            self.format,
            self.size,
            self.width,
            self.height,
        )
    }
}

pub(super) fn prepare_generated_image(
    bytes: &[u8],
    workspace: &Path,
) -> Result<PreparedArtifact, String> {
    if bytes.len() as u64 > MAX_GENERATED_IMAGE_BYTES {
        return Err("Generated image exceeds the 50 MiB limit".to_owned());
    }
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| format!("Failed to detect generated image format: {error}"))?;
    let format = reader.format().ok_or("Generated image format is unknown")?;
    let decoded = reader
        .decode()
        .map_err(|error| format!("Failed to decode generated image: {error}"))?;
    let dimensions = (decoded.width(), decoded.height());
    drop(decoded);
    let (width, height) = dimensions;
    if width == 0 || height == 0 {
        return Err("Generated image dimensions are invalid".to_owned());
    }
    let (extension, _) = image_type(format)?;
    let directory = ArtifactDirectory::prepare(workspace)?;
    let mut staged = directory
        .stage()
        .map_err(|error| format!("Failed to create generated image artifact: {error}"))?;
    let (digest, size) = copy_and_digest(Cursor::new(bytes), staged.file_mut())?;
    let filename = format!("{digest}.{extension}");
    Ok(PreparedArtifact {
        staged,
        output: ArtifactOutput {
            directory,
            workspace: workspace.to_path_buf(),
            filename,
            digest,
            size,
            format,
            width,
            height,
        },
    })
}

fn artifact_metadata(
    workspace: &Path,
    path: &Path,
    format: ImageFormat,
    size: u64,
    width: u32,
    height: u32,
) -> Result<GeneratedImageArtifact, String> {
    if width == 0 || height == 0 {
        return Err("Generated image dimensions are invalid".into());
    }
    let (_, mime_type) = image_type(format)?;
    let relative = path
        .strip_prefix(workspace)
        .map_err(|_| "Image artifact escapes the task workspace")?;
    Ok(GeneratedImageArtifact {
        workspace_path: strip_windows_verbatim_prefix(workspace)
            .display()
            .to_string(),
        relative_path: relative
            .components()
            .map(|component| component.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"),
        absolute_path: strip_windows_verbatim_prefix(path).display().to_string(),
        mime_type: mime_type.to_owned(),
        size,
        width,
        height,
        revised_prompt: None,
    })
}

fn verify_existing_artifact(
    directory: &ArtifactDirectory,
    filename: &str,
    expected_digest: &str,
    expected_size: u64,
) -> Result<(), String> {
    let file = directory
        .open_file(OsStr::new(filename))
        .map_err(|error| format!("Failed to open existing generated image: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("Failed to inspect generated image artifact: {error}"))?;
    if !metadata.file_type().is_file() {
        return Err("Generated image artifact is not a regular file".to_owned());
    }
    let conflict = "Existing generated image was modified; the existing file was preserved";
    if metadata.len() != expected_size {
        return Err(conflict.to_owned());
    }
    let (digest, size) = copy_and_digest(file, &mut std::io::sink())?;
    if digest != expected_digest || size != expected_size {
        return Err(conflict.to_owned());
    }
    Ok(())
}

fn image_type(format: ImageFormat) -> Result<(&'static str, &'static str), String> {
    match format {
        ImageFormat::Png => Ok(("png", "image/png")),
        ImageFormat::Jpeg => Ok(("jpg", "image/jpeg")),
        ImageFormat::WebP => Ok(("webp", "image/webp")),
        ImageFormat::Gif => Ok(("gif", "image/gif")),
        ImageFormat::Bmp => Ok(("bmp", "image/bmp")),
        _ => Err("Generated image uses an unsupported file type".to_owned()),
    }
}

pub(super) fn canonical_workspace(workspace_path: impl AsRef<Path>) -> Result<PathBuf, String> {
    let requested = expand_home_path(workspace_path)?;
    if requested.is_absolute() {
        return requested
            .canonicalize()
            .map_err(|error| format!("Failed to resolve task workspace: {error}"));
    }
    if !requested
        .components()
        .all(|component| matches!(component, Component::Normal(_)))
    {
        return Err("Relative task workspace path contains unsupported components".to_owned());
    }
    let root = workspace_root()
        .canonicalize()
        .map_err(|error| format!("Failed to resolve executor workspace root: {error}"))?;
    let workspace = root
        .join(requested)
        .canonicalize()
        .map_err(|error| format!("Failed to resolve task workspace: {error}"))?;
    if !workspace.starts_with(root) {
        return Err("Task workspace escapes the executor workspace root".to_owned());
    }
    Ok(workspace)
}

fn expand_home_path(path: impl AsRef<Path>) -> Result<PathBuf, String> {
    let path = path.as_ref();
    if path.as_os_str().is_empty() {
        return Err("Task workspace path is unavailable".to_owned());
    }
    if path == Path::new("~") {
        return dirs::home_dir().ok_or_else(|| "Home directory is unavailable".to_owned());
    }
    if let Some(relative) = path
        .to_str()
        .and_then(|text| text.strip_prefix("~/").or_else(|| text.strip_prefix("~\\")))
    {
        return dirs::home_dir()
            .map(|home| home.join(relative))
            .ok_or_else(|| "Home directory is unavailable".to_owned());
    }
    Ok(path.to_path_buf())
}

fn copy_and_digest(
    mut source: impl Read,
    destination: &mut impl Write,
) -> Result<(String, u64), String> {
    let mut digest = Sha256::new();
    let mut size = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let bytes_read = source
            .read(&mut buffer)
            .map_err(|error| format!("Failed to read generated image: {error}"))?;
        if bytes_read == 0 {
            break;
        }
        size = size.saturating_add(bytes_read as u64);
        if size > MAX_GENERATED_IMAGE_BYTES {
            return Err("Generated image exceeds the 50 MiB limit".to_owned());
        }
        digest.update(&buffer[..bytes_read]);
        destination
            .write_all(&buffer[..bytes_read])
            .map_err(|error| format!("Failed to write generated image artifact: {error}"))?;
    }
    Ok((format!("{:x}", digest.finalize()), size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_generation_native_snapshot_keeps_one_source_for_metadata_and_published_bytes() {
        let root_guard = tempfile::tempdir().unwrap();
        let root = root_guard.path().canonicalize().unwrap();
        for name in ["workspace", " leading-and-trailing "] {
            let requested = root.join(name);
            let neighbor = root.join(name.trim_end());
            fs::create_dir_all(&requested).unwrap();
            fs::create_dir_all(&neighbor).unwrap();
            let workspace = canonical_workspace(&requested).unwrap();
            assert_eq!(workspace, requested.canonicalize().unwrap());
            let source = workspace.join(" source.png ");
            image::RgbaImage::new(2, 3)
                .save_with_format(&source, ImageFormat::Png)
                .unwrap();
            let expected = fs::read(&source).unwrap();
            let opened = File::open(&source).unwrap();
            fs::rename(&source, workspace.join("previous.png")).unwrap();
            image::RgbaImage::new(5, 7)
                .save_with_format(&source, ImageFormat::Png)
                .unwrap();
            let artifact = materialize_opened_image(opened, &workspace).unwrap();
            assert_eq!((artifact.width, artifact.height), (2, 3));
            assert_eq!(
                fs::read(workspace.join(&artifact.relative_path)).unwrap(),
                expected
            );
            let current =
                materialize_generated_image(source.to_str().unwrap(), workspace.to_str().unwrap())
                    .unwrap();
            assert_eq!((current.width, current.height), (5, 7));
            assert_eq!(
                fs::read(workspace.join(current.relative_path)).unwrap(),
                fs::read(&source).unwrap()
            );
            if requested != neighbor {
                assert!(!neighbor.join("outputs").exists());
            }
        }
    }
}
