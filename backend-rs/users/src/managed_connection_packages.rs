//! Backend-delivered managed connection packages.
//!
//! Serves immutable ZIP packages and their `catalog.json` index from
//! `WEGENT_MANAGED_CONNECTION_PACKAGES_DIR` without database queries.
use std::{
    collections::HashMap,
    fs,
    io::{self, Read as _},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::SystemTime,
};

use brz_http_server::{Binary, HttpResponse, Query};
use serde::{Deserialize, Serialize};

use crate::{auth::ReadOnlyRuntimeAccount, http_compat::FastApiError};

const ENV_VAR: &str = "WEGENT_MANAGED_CONNECTION_PACKAGES_DIR";
const CATALOG_SCHEMA_VERSION: u32 = 1;
const MAX_CATALOG_BYTES: u64 = 4 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;

static DIRECTORY: LazyLock<Option<PathBuf>> = LazyLock::new(|| {
    std::env::var_os(ENV_VAR)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
});

static CATALOG_CACHE: LazyLock<CatalogCache> = LazyLock::new(CatalogCache::default);

#[derive(Deserialize)]
struct ListQuery {
    revision: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct ManagedConnectionPackageItem {
    name: String,
    version: String,
    sha256: String,
    bytes: u64,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
struct ManagedConnectionPackagesResponse {
    user_id: i32,
    revision: Option<String>,
    items: Option<Vec<ManagedConnectionPackageItem>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiskCatalog {
    schema_version: u32,
    revision: String,
    items: Vec<ManagedConnectionPackageItem>,
}

struct CatalogSnapshot {
    dir: PathBuf,
    modified: SystemTime,
    size: u64,
    revision: String,
    items: Vec<ManagedConnectionPackageItem>,
    by_sha256: HashMap<String, ManagedConnectionPackageItem>,
}

#[derive(Default)]
struct CatalogCache {
    snapshot: Mutex<Option<Arc<CatalogSnapshot>>>,
}

fn unavailable(error: impl std::fmt::Display) -> FastApiError {
    tracing::error!(
        "Managed connection package operation failed: {}",
        std::any::type_name_of_val(&error)
    );
    FastApiError::internal()
}

fn is_lower_hex_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn header_error(error: brz_http_server::HeaderBlockError) -> FastApiError {
    FastApiError::internal_server_error(error.to_string())
}

fn parse_catalog(
    dir: PathBuf,
    modified: SystemTime,
    size: u64,
    bytes: &[u8],
) -> Result<CatalogSnapshot, FastApiError> {
    let parsed: DiskCatalog = serde_json::from_slice(bytes).map_err(unavailable)?;
    if parsed.schema_version != CATALOG_SCHEMA_VERSION || !is_lower_hex_sha256(&parsed.revision) {
        return Err(FastApiError::internal());
    }
    let mut by_sha256 = HashMap::with_capacity(parsed.items.len());
    for item in &parsed.items {
        if item.name.trim().is_empty()
            || item.version.trim().is_empty()
            || !is_lower_hex_sha256(&item.sha256)
            || by_sha256.contains_key(&item.sha256)
        {
            return Err(FastApiError::internal());
        }
        by_sha256.insert(item.sha256.clone(), item.clone());
    }
    Ok(CatalogSnapshot {
        dir,
        modified,
        size,
        revision: parsed.revision,
        items: parsed.items,
        by_sha256,
    })
}

fn load_catalog_sync(
    dir: &Path,
    cache: &CatalogCache,
) -> Result<Option<Arc<CatalogSnapshot>>, FastApiError> {
    let catalog_path = dir.join("catalog.json");
    let symlink_meta = match fs::symlink_metadata(&catalog_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if let Ok(mut guard) = cache.snapshot.lock() {
                *guard = None;
            }
            return Ok(None);
        }
        Err(error) => return Err(unavailable(error)),
    };
    if !symlink_meta.file_type().is_file() || symlink_meta.len() > MAX_CATALOG_BYTES {
        return Err(FastApiError::internal());
    }
    let modified = symlink_meta.modified().map_err(unavailable)?;
    let size = symlink_meta.len();
    {
        let guard = cache.snapshot.lock().map_err(unavailable)?;
        if let Some(snapshot) = guard.as_ref()
            && snapshot.dir == dir
            && snapshot.modified == modified
            && snapshot.size == size
        {
            return Ok(Some(snapshot.clone()));
        }
    }
    let canonical_dir = fs::canonicalize(dir).map_err(unavailable)?;
    let canonical_catalog = fs::canonicalize(&catalog_path).map_err(unavailable)?;
    if !canonical_catalog.starts_with(&canonical_dir) {
        return Err(FastApiError::internal());
    }
    let file = fs::File::open(&canonical_catalog).map_err(unavailable)?;
    let metadata = file.metadata().map_err(unavailable)?;
    if !metadata.is_file() || metadata.len() > MAX_CATALOG_BYTES {
        return Err(FastApiError::internal());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_CATALOG_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(unavailable)?;
    if bytes.len() as u64 > MAX_CATALOG_BYTES {
        return Err(FastApiError::internal());
    }
    let snapshot = Arc::new(parse_catalog(
        dir.to_path_buf(),
        metadata.modified().map_err(unavailable)?,
        bytes.len() as u64,
        &bytes,
    )?);
    let mut guard = cache.snapshot.lock().map_err(unavailable)?;
    *guard = Some(snapshot.clone());
    Ok(Some(snapshot))
}

async fn load_catalog(
    dir: Option<&'static Path>,
    cache: &'static CatalogCache,
) -> Result<Option<Arc<CatalogSnapshot>>, FastApiError> {
    let Some(dir) = dir else {
        return Ok(None);
    };
    tokio::task::spawn_blocking(move || load_catalog_sync(dir, cache))
        .await
        .map_err(unavailable)?
}

fn build_list_response(
    user_id: i32,
    known_revision: Option<&str>,
    snapshot: Option<&CatalogSnapshot>,
) -> ManagedConnectionPackagesResponse {
    let Some(snapshot) = snapshot else {
        return ManagedConnectionPackagesResponse {
            user_id,
            revision: None,
            items: Some(Vec::new()),
        };
    };
    let items = if known_revision == Some(snapshot.revision.as_str()) {
        None
    } else {
        Some(snapshot.items.clone())
    };
    ManagedConnectionPackagesResponse {
        user_id,
        revision: Some(snapshot.revision.clone()),
        items,
    }
}

fn read_archive_sync(
    dir: &Path,
    cache: &CatalogCache,
    sha256: &str,
) -> Result<Vec<u8>, FastApiError> {
    if !is_lower_hex_sha256(sha256) {
        return Err(FastApiError::not_found(
            "Managed connection package not found",
        ));
    }
    let Some(snapshot) = load_catalog_sync(dir, cache)? else {
        return Err(FastApiError::not_found(
            "Managed connection package not found",
        ));
    };
    let Some(entry) = snapshot.by_sha256.get(sha256) else {
        return Err(FastApiError::not_found(
            "Managed connection package not found",
        ));
    };
    let archive_path = dir.join(format!("{sha256}.zip"));
    let symlink_meta = fs::symlink_metadata(&archive_path).map_err(unavailable)?;
    if !symlink_meta.file_type().is_file()
        || entry.bytes > MAX_ARCHIVE_BYTES
        || symlink_meta.len() != entry.bytes
    {
        return Err(FastApiError::internal());
    }
    let canonical_dir = fs::canonicalize(dir).map_err(unavailable)?;
    let canonical_archive = fs::canonicalize(&archive_path).map_err(unavailable)?;
    if !canonical_archive.starts_with(&canonical_dir) {
        return Err(FastApiError::internal());
    }
    let bytes = fs::read(&canonical_archive).map_err(unavailable)?;
    if bytes.len() as u64 != entry.bytes {
        return Err(FastApiError::internal());
    }
    Ok(bytes)
}

fn zip_response(bytes: Vec<u8>) -> Result<HttpResponse<Binary>, FastApiError> {
    HttpResponse::new(Binary::new(bytes))
        .header("content-type", "application/zip")
        .map_err(header_error)?
        .header("cache-control", "private, no-store")
        .map_err(header_error)
}

/// GET /api/users/me/managed-connection-packages
#[brz_http_server::get("/api/users/me/managed-connection-packages")]
async fn list_managed_connection_packages(
    #[auth] user: ReadOnlyRuntimeAccount,
    query: Query<ListQuery>,
) -> Result<ManagedConnectionPackagesResponse, FastApiError> {
    let dir = DIRECTORY.as_deref();
    let snapshot = load_catalog(dir, &CATALOG_CACHE).await?;
    Ok(build_list_response(
        user.id,
        query.revision.as_deref(),
        snapshot.as_deref(),
    ))
}

/// GET /api/users/me/managed-connection-packages/:sha256
#[brz_http_server::get("/api/users/me/managed-connection-packages/:sha256")]
async fn download_managed_connection_package(
    #[auth] _user: ReadOnlyRuntimeAccount,
    sha256: String,
) -> Result<HttpResponse<Binary>, FastApiError> {
    if !is_lower_hex_sha256(&sha256) {
        return Err(FastApiError::not_found(
            "Managed connection package not found",
        ));
    }
    let Some(dir) = DIRECTORY.as_deref() else {
        return Err(FastApiError::not_found(
            "Managed connection package not found",
        ));
    };
    let bytes =
        tokio::task::spawn_blocking(move || read_archive_sync(dir, &CATALOG_CACHE, &sha256))
            .await
            .map_err(unavailable)??;
    zip_response(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_http_server::StatusCode;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpStream;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "wegent-managed-conn-pkg-{label}-{}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn hex64(ch: char) -> String {
        std::iter::repeat_n(ch, 64).collect()
    }

    fn write_fixture_catalog(dir: &Path, revision: &str, sha256: &str, zip_bytes: &[u8]) {
        fs::write(dir.join(format!("{sha256}.zip")), zip_bytes).expect("write zip");
        let catalog = serde_json::json!({
            "schemaVersion": 1,
            "revision": revision,
            "items": [
                {
                    "name": "@wegent/dsh-connection-example",
                    "version": "0.1.0",
                    "sha256": sha256,
                    "bytes": zip_bytes.len()
                }
            ]
        });
        fs::write(
            dir.join("catalog.json"),
            serde_json::to_vec(&catalog).expect("encode catalog"),
        )
        .expect("write catalog");
    }

    #[test]
    fn routes_are_registered_in_users_crate() {
        const GET_METHOD_BIT: u16 = 1 << 1;
        let routes = crate::registered_routes();
        assert!(routes.iter().any(|(path, methods)| {
            *path == "/api/users/me/managed-connection-packages" && methods & GET_METHOD_BIT != 0
        }));
        assert!(routes.iter().any(|(path, methods)| {
            *path == "/api/users/me/managed-connection-packages/:sha256"
                && methods & GET_METHOD_BIT != 0
        }));
    }

    #[test]
    fn catalog_caching_reuses_snapshot_until_file_changes() {
        let temp = TempDir::new("cache");
        let cache = CatalogCache::default();
        let rev1 = hex64('a');
        let sha1 = hex64('1');
        write_fixture_catalog(&temp.path, &rev1, &sha1, b"PK\x05\x06zip1");

        let first = load_catalog_sync(&temp.path, &cache)
            .expect("first load")
            .expect("snapshot present");
        let second = load_catalog_sync(&temp.path, &cache)
            .expect("second load")
            .expect("snapshot cached");
        assert!(Arc::ptr_eq(&first, &second));

        let rev2 = hex64('b');
        let sha2 = hex64('2');
        write_fixture_catalog(&temp.path, &rev2, &sha2, b"PK\x05\x06zip2-longer");
        let third = load_catalog_sync(&temp.path, &cache)
            .expect("third load")
            .expect("snapshot refreshed");
        assert!(!Arc::ptr_eq(&first, &third));
        assert_eq!(third.revision, rev2);
        assert!(third.by_sha256.contains_key(&sha2));
    }

    #[test]
    fn list_response_handles_missing_dir_matching_revision_and_full_catalog() {
        let missing = build_list_response(42, None, None);
        assert_eq!(
            serde_json::to_value(&missing).expect("serialize missing"),
            serde_json::json!({
                "user_id": 42,
                "revision": null,
                "items": []
            })
        );

        let temp = TempDir::new("list");
        let cache = CatalogCache::default();
        let rev = hex64('c');
        let sha = hex64('3');
        write_fixture_catalog(&temp.path, &rev, &sha, b"PK\x05\x06payload");
        let snapshot = load_catalog_sync(&temp.path, &cache)
            .expect("load catalog")
            .expect("snapshot");

        let matched = build_list_response(42, Some(&rev), Some(&snapshot));
        assert_eq!(
            serde_json::to_value(&matched).expect("serialize matched"),
            serde_json::json!({
                "user_id": 42,
                "revision": rev,
                "items": null
            })
        );

        let full = build_list_response(42, Some("older-revision"), Some(&snapshot));
        assert_eq!(
            serde_json::to_value(&full).expect("serialize full"),
            serde_json::json!({
                "user_id": 42,
                "revision": rev,
                "items": [
                    {
                        "name": "@wegent/dsh-connection-example",
                        "version": "0.1.0",
                        "sha256": sha,
                        "bytes": 11
                    }
                ]
            })
        );
    }

    #[test]
    fn download_rejects_invalid_and_unknown_sha256_and_serves_valid_zip() {
        let temp = TempDir::new("download");
        let cache = CatalogCache::default();
        let rev = hex64('d');
        let sha = hex64('4');
        let payload = b"PK\x03\x04deterministic-zip-bytes";
        write_fixture_catalog(&temp.path, &rev, &sha, payload);

        let valid = read_archive_sync(&temp.path, &cache, &sha).expect("valid archive");
        assert_eq!(valid, payload);

        for invalid in ["", "../catalog.json", "not-a-sha", &hex64('A'), &hex64('f')] {
            let error =
                read_archive_sync(&temp.path, &cache, invalid).expect_err("expected 404 error");
            assert_eq!(
                error.status(),
                StatusCode::NOT_FOUND,
                "for input {invalid:?}"
            );
        }

        // Size mismatch on disk must fail closed rather than serve corrupt bytes.
        fs::write(temp.path.join(format!("{sha}.zip")), b"truncated").expect("truncate zip");
        let error =
            read_archive_sync(&temp.path, &cache, &sha).expect_err("size mismatch must fail");
        assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    mod probe {
        brz_http_server::registry!(group = managed_connection_packages_probe, dependencies());
    }

    #[brz_http_server::get(
        "/probe/zip",
        group = probe::managed_connection_packages_probe,
        access = public
    )]
    async fn probe_zip() -> Result<HttpResponse<Binary>, FastApiError> {
        zip_response(b"PK\x05\x06ok".to_vec())
    }

    #[tokio::test]
    async fn zip_response_sets_content_type_and_cache_control() {
        let handler =
            brz_http_server::handlers!(; group = probe::managed_connection_packages_probe)
                .expect("probe router");
        let server = brz_http_server::Server::bind("127.0.0.1:0".parse().unwrap(), handler)
            .await
            .expect("bind test server");
        let address = server.local_addr().expect("local address");
        let serve = tokio::spawn(async move {
            let _ = server.serve_until(std::future::pending::<()>()).await;
        });
        let mut client = TcpStream::connect(address).await.expect("connect");
        client
            .write_all(b"GET /probe/zip HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .expect("send request");
        let mut raw = Vec::new();
        client.read_to_end(&mut raw).await.expect("read response");
        serve.abort();

        let split = raw
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("http header separator");
        let headers = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
        let body = &raw[split + 4..];
        assert!(headers.starts_with("http/1.1 200"), "{headers}");
        assert!(
            headers.contains("content-type: application/zip"),
            "{headers}"
        );
        assert!(
            headers.contains("cache-control: private, no-store"),
            "{headers}"
        );
        assert_eq!(body, b"PK\x05\x06ok");
    }
}
