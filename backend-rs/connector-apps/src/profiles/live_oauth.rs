// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Per-release registrations live in a backend-only mount. An imported app
//! pins the public client metadata, while client secrets may rotate in place.

use std::{
    fs,
    io::{ErrorKind, Read},
    path::Path,
};

use brz_http_server::StatusCode;
use serde::Deserialize;

use super::{ConnectorApp, FastApiError, OAuthClient, binding, managed, valid_digest};

const MAX_REGISTRATION_BYTES: u64 = 32 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    client: Box<OAuthClient>,
    client_secret: Option<String>,
}

impl Registration {
    fn parse(bytes: &[u8]) -> Result<Self, ()> {
        let entry: Self = serde_json::from_slice(bytes).map_err(|_| ())?;
        entry.client.validate_metadata()?;
        if entry.client.client_secret_env.is_some() {
            return Err(());
        }
        match (
            entry.client.token_auth_method.as_str(),
            &entry.client_secret,
        ) {
            ("none", None) => Ok(entry),
            ("client_secret_basic" | "client_secret_post", Some(secret))
                if !secret.trim().is_empty() =>
            {
                Ok(entry)
            }
            _ => Err(()),
        }
    }

    fn checked(self, expected: &OAuthClient) -> Result<Self, FastApiError> {
        if self.client.as_ref() != expected {
            return Err(changed());
        }
        Ok(self)
    }

    fn into_exchange_client(mut self) -> Box<OAuthClient> {
        self.client.client_secret = self.client_secret.unwrap_or_default();
        self.client
    }
}

fn unavailable() -> FastApiError {
    FastApiError::detail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Connector OAuth registration is unavailable",
    )
}

fn changed() -> FastApiError {
    FastApiError::detail(StatusCode::CONFLICT, "Connector profile changed")
}

fn read_registration(directory: &Path, digest: &str) -> Result<Option<Registration>, ()> {
    if !directory.is_absolute() || !valid_digest(digest) {
        return Err(());
    }
    let path = directory.join(format!("{digest}.json"));
    let entry = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound && directory.is_dir() => return Ok(None),
        Err(_) => return Err(()),
    };
    if !entry.is_file() || entry.len() > MAX_REGISTRATION_BYTES {
        return Err(());
    }
    let file = fs::File::open(path).map_err(|_| ())?;
    let opened = file.metadata().map_err(|_| ())?;
    if !opened.is_file() || opened.len() > MAX_REGISTRATION_BYTES {
        return Err(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (entry.dev(), entry.ino()) != (opened.dev(), opened.ino()) {
            return Err(());
        }
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    file.take(MAX_REGISTRATION_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.len() as u64 != opened.len() {
        return Err(());
    }
    Registration::parse(&bytes).map(Some)
}

async fn load(digest: &str) -> Result<Option<Registration>, FastApiError> {
    let Some(directory) = std::env::var_os("WEGENT_PIECE_OAUTH_DIR").filter(|v| !v.is_empty())
    else {
        return Ok(None);
    };
    let digest = digest.to_owned();
    // No directory scan, cache of private material or filesystem work on the
    // async executor. Neither an I/O error nor a parser error is user-facing.
    // Keep stalled mounts from exhausting Tokio's blocking thread pool.
    // The worker owns the permit until the actual read finishes.
    static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(16);
    let permit = READS.try_acquire().map_err(|_| unavailable())?;
    let task = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        read_registration(Path::new(&directory), &digest)
    });
    match tokio::time::timeout(std::time::Duration::from_secs(4), task).await {
        Ok(Ok(Ok(entry))) => Ok(entry),
        _ => Err(unavailable()),
    }
}

pub(super) async fn configured(digest: &str) -> Result<Option<OAuthClient>, FastApiError> {
    Ok(load(digest).await?.map(|entry| *entry.client))
}

async fn current(app: &ConnectorApp) -> Result<Option<Registration>, FastApiError> {
    if app.imported.is_none() && !managed(app) {
        return Ok(None);
    }
    let profile = binding(app).ok_or_else(changed)?;
    let expected = profile.oauth.as_ref().ok_or_else(changed)?;
    if let Some(release) = &profile.release {
        let entry = load(&release.digest).await?.ok_or_else(changed)?;
        return entry.checked(expected).map(Some);
    }
    // Existing static profiles already resolved their secrets at deployment.
    let mut client = Box::new(expected.clone());
    let client_secret = Some(std::mem::take(&mut client.client_secret));
    Ok(Some(Registration {
        client,
        client_secret,
    }))
}

impl OAuthClient {
    pub(crate) async fn for_authorization(
        app: &ConnectorApp,
    ) -> Result<Option<Box<Self>>, FastApiError> {
        Ok(current(app).await?.map(|entry| entry.client))
    }
}

pub(crate) async fn oauth(app: &ConnectorApp) -> Result<Option<Box<OAuthClient>>, FastApiError> {
    Ok(current(app).await?.map(Registration::into_exchange_client))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn registration() -> Value {
        json!({
            "client": {
                "client_id":"records",
                "authorization_endpoint":"https://id.example/authorize",
                "token_endpoint":"https://id.example/token",
                "scope":"read",
                "pkce":true,
                "token_auth_method":"client_secret_basic"
            },
            "client_secret":"old-fixture"
        })
    }

    fn parse(value: &Value) -> Result<Registration, ()> {
        Registration::parse(&serde_json::to_vec(value).unwrap())
    }

    #[test]
    fn changing_a_secret_preserves_the_binding_but_a_new_endpoint_does_not() {
        let mut document = registration();
        let snapshot = parse(&document).unwrap().client;
        assert!(snapshot.client_secret.is_empty());
        document["client_secret"] = json!("rotated-fixture");
        let client = parse(&document)
            .unwrap()
            .checked(&snapshot)
            .unwrap()
            .into_exchange_client();
        assert_eq!(client.client_secret, "rotated-fixture");
        assert_eq!(
            serde_json::to_value(&client).unwrap(),
            serde_json::to_value(&snapshot).unwrap()
        );
        document["client"]["token_endpoint"] = json!("https://other.example/token");
        assert!(parse(&document).unwrap().checked(&snapshot).is_err());
    }

    #[test]
    fn release_clients_never_resolve_environment_secrets_or_skip_required_authentication() {
        let mut document = registration();
        document["client"]["client_secret_env"] = json!("PIECE_OAUTH_UNRELATED");
        assert!(parse(&document).is_err());
        let mut document = registration();
        document.as_object_mut().unwrap().remove("client_secret");
        assert!(parse(&document).is_err());
        document["client"]["token_auth_method"] = json!("none");
        assert!(parse(&document).is_ok());
        document["client"]["pkce"] = json!(false);
        assert!(parse(&document).is_err());
    }
}
