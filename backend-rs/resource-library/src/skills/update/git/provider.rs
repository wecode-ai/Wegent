// SPDX-License-Identifier: Apache-2.0
use super::{FastApiError, ResourceLibraryState, bad};
use brz_http_server::StatusCode;
use std::time::Duration;
use url::Url;
use wegent_git_repositories::git_repositories::domains_match;
use wegent_identity::repository_credentials::decrypt_git_token;

#[derive(Clone, Copy, PartialEq)]
enum Provider {
    Gitlab,
    Github,
    Gitee,
    Gitea,
}
struct Repo {
    origin: String,
    path: String,
    kind: Provider,
    username: String,
    token: String,
}

fn quote(path: &str) -> String {
    let mut result = String::new();
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            result.push(byte as char)
        } else {
            result.push_str(&format!("%{byte:02X}"))
        }
    }
    result
}

fn invalid() -> FastApiError {
    bad("Invalid repository URL format. Expected: https://host/owner/repo")
}
fn failed() -> FastApiError {
    FastApiError::detail(StatusCode::BAD_GATEWAY, "Repository download failed")
}

impl Repo {
    fn parse(raw: &str) -> Result<Self, FastApiError> {
        let url = if raw.contains("://") {
            Url::parse(raw)
        } else {
            Url::parse(&format!("https://{raw}"))
        }
        .map_err(|_| invalid())?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(invalid());
        }
        let domain = url.host_str().ok_or_else(invalid)?;
        let path = url.path().trim_matches('/');
        let path = path.strip_suffix(".git").unwrap_or(path);
        if !path.contains('/') || path.split('/').any(str::is_empty) {
            return Err(invalid());
        }
        let kind = match domain {
            s if s == "github.com" || s.ends_with(".github.com") => Provider::Github,
            s if s == "gitee.com" || s.ends_with(".gitee.com") => Provider::Gitee,
            s if s.split('.').any(|label| label == "gitlab") => Provider::Gitlab,
            _ => Provider::Gitea,
        };
        let (username, token) = match url.password() {
            Some(secret) => (url.username(), secret),
            None => ("git", url.username()),
        };
        Ok(Self {
            origin: url.origin().ascii_serialization(),
            path: path.into(),
            kind,
            username: username.into(),
            token: token.into(),
        })
    }

    async fn credentials(
        &mut self,
        state: &ResourceLibraryState,
        owner: i64,
    ) -> Result<String, FastApiError> {
        if !self.token.is_empty() {
            return Ok(String::new());
        }
        let Some(user) = state
            .user_reader
            .get_by_id(owner)
            .await
            .map_err(|_| FastApiError::internal())?
        else {
            return Ok(String::new());
        };
        for entry in user.git_info.as_array().into_iter().flatten() {
            let Some(domain) = entry["git_domain"]
                .as_str()
                .filter(|s| domains_match(s, &self.origin))
            else {
                continue;
            };
            let Some(token) = entry["git_token"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            self.kind = match entry["type"].as_str() {
                Some("github") => Provider::Github,
                Some("gitlab") => Provider::Gitlab,
                Some("gitee") => Provider::Gitee,
                Some("gitea") => Provider::Gitea,
                _ => self.kind,
            };
            let token = decrypt_git_token(token).map_err(|_| FastApiError::internal())?;
            self.token = if self.kind == Provider::Gitlab && token == "***" {
                let login = entry["git_login"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&user.user_name);
                state
                    .repository_tokens
                    .resolve_gitlab_token(login, domain, &token)
                    .await
            } else {
                token
            };
            break;
        }
        Ok(user.user_name)
    }

    fn api(&self) -> String {
        match self.kind {
            Provider::Gitlab => format!("{}/api/v4/projects/{}", self.origin, quote(&self.path)),
            Provider::Github => format!("https://api.github.com/repos/{}", self.path),
            Provider::Gitee => format!("{}/api/v5/repos/{}", self.origin, self.path),
            Provider::Gitea => format!("{}/api/v1/repos/{}", self.origin, self.path),
        }
    }
    fn archive(&self, branch: &str) -> String {
        let branch = quote(branch);
        match self.kind {
            Provider::Gitlab => format!("{}/repository/archive.zip?sha={branch}", self.api()),
            Provider::Github => format!("{}/zipball/{branch}", self.api()),
            Provider::Gitee => format!(
                "{}/{}/repository/archive/{branch}.zip",
                self.origin, self.path
            ),
            Provider::Gitea => format!("{}/{}/archive/{branch}.zip", self.origin, self.path),
        }
    }

    async fn fetch(
        &self,
        http: &brz_http::Client,
        url: &str,
        archive: bool,
    ) -> Result<Vec<u8>, FastApiError> {
        let mut url = Url::parse(url).map_err(|_| invalid())?;
        let origin = url.origin();
        for _ in 0..=20 {
            let mut request = http
                .get(url.clone())
                .map_err(|_| failed())?
                .header("user-agent", "python-httpx/0.28.1")
                .header("connection", "keep-alive")
                .header(
                    "accept",
                    if !archive && self.kind == Provider::Github {
                        "application/vnd.github.v3+json"
                    } else {
                        "*/*"
                    },
                )
                .header("accept-encoding", "gzip, deflate, br, zstd")
                .timeout(Duration::from_secs(if archive { 120 } else { 30 }));
            if !self.token.is_empty() && origin == url.origin() {
                request = match (self.kind, archive) {
                    (Provider::Gitlab, _) => request
                        .bearer_auth(&self.token)
                        .header("private-token", &self.token),
                    (Provider::Github, true) | (Provider::Gitea, false) => {
                        request.header("authorization", format!("token {}", self.token))
                    }
                    (_, true) => request.basic_auth(&self.username, Some(&self.token)),
                    _ => request.bearer_auth(&self.token),
                }
            }
            let mut response = request.send().await.map_err(|error| {
                tracing::warn!(
                    archive,
                    connect = error.is_connect(),
                    timeout = error.is_timeout(),
                    "Git skill repository request failed"
                );
                FastApiError::detail(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Failed to connect to repository",
                )
            })?;
            if archive && response.status().is_redirection() {
                let location = response
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(failed)?;
                let next = url.join(location).map_err(|_| failed())?;
                if !matches!(next.scheme(), "http" | "https")
                    || url.scheme() == "https" && next.scheme() != "https"
                    || !next.username().is_empty()
                    || next.password().is_some()
                {
                    return Err(failed());
                }
                url = next;
                continue;
            }
            match response.status().as_u16() {
                404 => {
                    return Err(FastApiError::not_found(
                        "Repository not found or not accessible",
                    ));
                }
                401 | 403 => {
                    return Err(FastApiError::detail(
                        StatusCode::FORBIDDEN,
                        if !archive {
                            "Authentication failed. Please check your access token.".to_owned()
                        } else if self.token.is_empty() {
                            let domain = url.host_str().unwrap_or_default();
                            format!(
                                "This repository may be private. Please configure a Git token for {domain} in Settings > Platform Integration, or provide credentials in the URL (e.g., https://token@{domain}/owner/repo)"
                            )
                        } else {
                            "Authentication failed. Please check your Git token or credentials."
                                .to_owned()
                        },
                    ));
                }
                200 => {}
                _ => return Err(failed()),
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| failed())? {
                if bytes.len() + chunk.len() > 256 * 1024 * 1024 {
                    return Err(FastApiError::detail(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "Repository too large",
                    ));
                }
                bytes.extend_from_slice(&chunk);
            }
            if archive
                && ![b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08"]
                    .iter()
                    .any(|sig| bytes.starts_with(*sig))
            {
                let mime = response
                    .headers()
                    .get("content-type")
                    .and_then(|s| s.to_str().ok())
                    .unwrap_or("unknown");
                return Err(FastApiError::detail(
                    StatusCode::BAD_GATEWAY,
                    format!(
                        "Downloaded content is not a valid ZIP archive. Received content_type={mime}."
                    ),
                ));
            }
            return Ok(bytes);
        }
        Err(failed())
    }
}

pub(super) async fn download(
    state: &ResourceLibraryState,
    owner: i64,
    raw: &str,
) -> Result<(Vec<u8>, String), FastApiError> {
    let mut repo = Repo::parse(raw)?;
    let user = repo.credentials(state, owner).await?;
    let data = repo.fetch(&state.git_http, &repo.api(), false).await?;
    let meta: serde_json::Value = serde_json::from_slice(&data).map_err(|_| failed())?;
    let branch = meta["default_branch"]
        .as_str()
        .unwrap_or(if repo.kind == Provider::Gitee {
            "master"
        } else {
            "main"
        });
    Ok((
        repo.fetch(&state.git_http, &repo.archive(branch), true)
            .await?,
        user,
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn nested_gitlab_and_branch() {
        let repo = Repo::parse("https://user:secret@gitlab.example:8443/a/b/c.git").unwrap();
        assert_eq!(
            repo.archive("release/v1"),
            "https://gitlab.example:8443/api/v4/projects/a%2Fb%2Fc/repository/archive.zip?sha=release%2Fv1"
        );
        assert!(Repo::parse("file:///tmp/user/repo").is_err());
        assert!(domains_match("gitlab.example", "https://gitlab.example"));
    }
}
