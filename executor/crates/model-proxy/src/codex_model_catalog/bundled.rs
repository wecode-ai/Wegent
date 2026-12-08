// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::future::Future;

pub(super) async fn load_bundled_catalog(binary: &str, home: &Path) -> Result<Arc<Value>, String> {
    load(binary, home, None).await
}

pub(super) async fn load_default_bundled_catalog(
    binary: &str,
    home: &Path,
) -> Result<Arc<Value>, String> {
    load(binary, home, Some(home)).await
}

async fn load(
    binary: &str,
    home: &Path,
    default_home: Option<&Path>,
) -> Result<Arc<Value>, String> {
    static CACHE: BundledCatalogCache = Mutex::const_new(None);
    cached_catalog(
        &CACHE,
        Path::new(binary),
        default_home,
        |binary| async move { export_bundled_catalog(&binary, home).await },
    )
    .await
}

type BundledCatalogCache = Mutex<Option<(CatalogSource, Arc<Value>)>>;

async fn cached_catalog<F: Future<Output = Result<Value, String>> + Send>(
    cache: &BundledCatalogCache,
    binary: &Path,
    default_home: Option<&Path>,
    export: impl Fn(PathBuf) -> F + Send + Sync,
) -> Result<Arc<Value>, String> {
    if default_home.is_none() && CatalogSource::read(binary, None).is_none() {
        return export(binary.to_path_buf()).await.map(Arc::new);
    }
    let mut cache = cache.lock().await;
    // Recheck after waiting and after exporting in case an update switched the binary.
    let mut source = CatalogSource::read(binary, default_home);
    for _ in 0..2 {
        let Some(current) = source else {
            drop(cache);
            return export(binary.to_path_buf()).await.map(Arc::new);
        };
        if let Some((_, catalog)) = cache.as_ref().filter(|(cached, _)| *cached == current) {
            return Ok(Arc::clone(catalog));
        }

        let catalog = Arc::new(export(current.program().to_path_buf()).await?);
        source = CatalogSource::read(binary, default_home);
        if source.as_ref() == Some(&current) {
            *cache = Some((current, Arc::clone(&catalog)));
            return Ok(catalog);
        }
    }
    Err("Codex executable changed repeatedly while exporting its model catalog".to_owned())
}

#[derive(PartialEq, Eq)]
enum CatalogSource {
    #[cfg(unix)]
    Native(NativeExecutable),
    Default {
        program: PathBuf,
        home: PathBuf,
    },
}

impl CatalogSource {
    fn read(binary: &Path, default_home: Option<&Path>) -> Option<Self> {
        #[cfg(unix)]
        if let Some(executable) = NativeExecutable::read(binary) {
            return Some(Self::Native(executable));
        }
        // Keep caching default catalogs for other launchers and platforms, but
        // do not share their exports with process-specific Codex homes.
        default_home.map(|home| Self::Default {
            program: binary.to_owned(),
            home: home.to_owned(),
        })
    }

    fn program(&self) -> &Path {
        match self {
            #[cfg(unix)]
            Self::Native(executable) => &executable.path,
            Self::Default { program, .. } => program,
        }
    }
}

#[cfg(unix)]
#[derive(PartialEq, Eq)]
struct NativeExecutable {
    path: PathBuf,
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

#[cfg(unix)]
impl NativeExecutable {
    fn read(binary: &Path) -> Option<Self> {
        use std::{io::Read, os::unix::fs::MetadataExt};

        // Only the packaged native Codex entrypoint has a home-independent
        // bundled export. Other commands may be launchers or external wrappers.
        if binary.file_name()? != "codex" || binary.parent()?.as_os_str().is_empty() {
            return None;
        }
        let path = binary.canonicalize().ok()?;
        let bin = path.parent()?;
        if path.file_name()? != "codex"
            || bin.file_name()? != "bin"
            || !bin.parent()?.join("codex-package.json").is_file()
        {
            return None;
        }
        if !path.is_file() {
            return None;
        }
        let mut file = fs::File::open(&path).ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() {
            return None;
        }
        let mut magic = [0; 4];
        file.read_exact(&mut magic).ok()?;
        if !matches!(
            magic,
            [0x7f, b'E', b'L', b'F'] | [0xcf, 0xfa, 0xed, 0xfe] | [0xca, 0xfe, 0xba, 0xbe]
        ) {
            return None;
        }
        Some(Self {
            path,
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.size(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn native_entrypoint(root: &Path) -> PathBuf {
        let binary = root.join("bin/codex");
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(root.join("codex-package.json"), "{}").unwrap();
        fs::write(&binary, b"\x7fELF fixture").unwrap();
        binary
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn changed_binary_during_export_is_read_again() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let old = native_entrypoint(&root.path().join("old"));
        let new = native_entrypoint(&root.path().join("new"));
        let alias = root.path().join("codex");
        symlink(&old, &alias).unwrap();
        let cache = Mutex::new(None);

        let loaded = cached_catalog(&cache, &alias, None, async |program| {
            if program == old.canonicalize().unwrap() {
                fs::remove_file(&alias).unwrap();
                symlink(&new, &alias).unwrap();
                return Ok(json!({"models":[{"slug":"old"}]}));
            }
            assert_eq!(program, new.canonicalize().unwrap());
            Ok(json!({"models":[{"slug":"new"}]}))
        })
        .await
        .unwrap();
        assert_eq!(loaded["models"][0]["slug"], "new");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn native_exports_reuse_only_the_same_executable_and_retry_failures() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let original = native_entrypoint(&root.path().join("original"));
        let alternate = native_entrypoint(&root.path().join("alternate"));
        let alias = root.path().join("codex");
        symlink(&original, &alias).unwrap();
        let cache = Mutex::new(None);

        assert_eq!(
            cached_catalog(&cache, &alias, None, async |_| Err(
                "export failed".to_owned()
            ))
            .await,
            Err("export failed".to_owned()),
        );
        let expected = json!({"models":[{"slug":"original"}]});
        let (first, second) = tokio::join!(
            cached_catalog(&cache, &alias, None, async |binary| {
                assert_eq!(binary, original.canonicalize().unwrap());
                tokio::task::yield_now().await;
                Ok(expected.clone())
            }),
            cached_catalog(&cache, &original, Some(root.path()), async |_| panic!(
                "same native export reused"
            )),
        );
        assert_eq!(first.as_deref().unwrap(), &expected);
        assert!(Arc::ptr_eq(&first.unwrap(), &second.unwrap()));

        let replacement = original.with_file_name("new-codex");
        fs::copy(&original, &replacement).unwrap();
        fs::rename(replacement, &original).unwrap();
        let expected = json!({"models":[{"slug":"replacement"}]});
        let loaded = cached_catalog(&cache, &alias, None, async |_| Ok(expected.clone()))
            .await
            .unwrap();
        assert_eq!(*loaded, expected);

        fs::remove_file(&alias).unwrap();
        symlink(alternate, &alias).unwrap();
        let expected = json!({"models":[{"slug":"alternate"}]});
        let loaded = cached_catalog(&cache, &alias, None, async |_| Ok(expected.clone()))
            .await
            .unwrap();
        assert_eq!(*loaded, expected);
    }

    #[tokio::test]
    async fn default_exports_from_other_launchers_stay_scoped_to_the_default_home() {
        let cache = Mutex::new(None);
        let wrapper = Path::new("codex-launcher");
        let home = Path::new("default-home");
        let expected = json!({"models":[{"slug":"default"}]});
        let first = cached_catalog(&cache, wrapper, Some(home), async |_| Ok(expected.clone()))
            .await
            .unwrap();
        let second = cached_catalog(&cache, wrapper, Some(home), async |_| {
            panic!("same default export reused")
        })
        .await
        .unwrap();
        assert!(Arc::ptr_eq(&first, &second));

        let expected = json!({"models":[{"slug":"process"}]});
        let process = cached_catalog(&cache, wrapper, None, async |_| Ok(expected.clone()))
            .await
            .unwrap();
        assert_eq!(*process, expected);
    }
}
