//! Scheduled full refresh and on-demand invalidation of repository caches.

use brz_http::Client;
use serde::Serialize;

use super::cache::RepositoryCache;
use super::providers::{self, Provider, RefreshRequest};
use crate::repository_tokens::RepositoryCredential;

/// Invalidate only the full lists. Provider configuration and credentials are
/// irrelevant to deletion, and a failed DEL must not skip subsequent domains.
pub(super) async fn clear_user_cache(
    cache: &dyn RepositoryCache,
    user_id: i32,
    git_info: &brz_json::OpaqueJson,
) -> Vec<String> {
    let mut cleared = Vec::new();
    for mut item in super::projection::git_info_items(git_info) {
        let Some(serde_json::Value::String(domain)) = item.remove("git_domain") else {
            continue;
        };
        if domain.is_empty() {
            continue;
        }
        let key = super::cache::full_cache_key(user_id, &domain);
        match cache.delete(&key).await {
            Ok(count) if count > 0 => cleared.push(domain),
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, user_id, "repository cache delete failed"),
        }
    }
    cleared
}

#[derive(Default, Debug, Serialize, PartialEq, Eq)]
pub struct RepositoryRefreshReport {
    pub refreshed: usize,
    pub skipped: usize,
    pub failed: usize,
}

pub(super) async fn refresh_user(
    client: &Client,
    cache: &dyn RepositoryCache,
    user_id: i32,
    user_name: &str,
    git_info: Vec<RepositoryCredential>,
) -> RepositoryRefreshReport {
    let mut report = RepositoryRefreshReport::default();
    for item in git_info {
        let Some(provider) = supported_provider(&item) else {
            report.skipped += 1;
            continue;
        };
        let request = RefreshRequest {
            provider,
            user_id,
            user_name: user_name.to_owned(),
            git_domain: item.git_domain,
            git_token: item.git_token,
            gerrit_user: String::new(),
            auth_type: String::new(),
        };
        providers::refresh(client, cache, &request).await;
        report.refreshed += 1;
    }
    report
}

fn supported_provider(item: &RepositoryCredential) -> Option<Provider> {
    if item.git_domain.is_empty() || item.git_token.is_empty() {
        return None;
    }
    match item.provider.as_str() {
        "github" => Some(Provider::Github),
        "gitlab" => Some(Provider::Gitlab),
        "gitee" => Some(Provider::Gitee),
        "gitea" => Some(Provider::Gitea),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use serde_json::{Value, json};
    use std::sync::Mutex;

    #[tokio::test]
    async fn invalidation_reports_only_deleted_domains_and_continues_after_errors() {
        let cache = Cache::default();
        for empty in [json!(null), json!([]), json!([{}, {"git_domain":""}])] {
            assert!(clear_user_cache(&cache, 7, &empty.into()).await.is_empty());
        }
        let info = json!([
            {"git_domain":"hit.example"},
            {"git_domain":"miss.example"},
            {"git_domain":"down.example"},
            {"git_domain":"second.example"},
        ]);
        assert_eq!(
            clear_user_cache(&cache, 7, &info.into()).await,
            ["hit.example", "second.example"]
        );
        assert_eq!(
            *cache.deletes.lock().unwrap(),
            [
                "git_repos:7:hit.example",
                "git_repos:7:miss.example",
                "git_repos:7:down.example",
                "git_repos:7:second.example",
            ]
        );
    }

    #[test]
    fn periodic_refresh_requires_domain_and_token_and_excludes_gerrit() {
        for item in [
            json!({"type":"github", "git_domain":"", "git_token":"token"}),
            json!({"type":"gitlab", "git_domain":"git.example", "git_token":""}),
            json!({"type":"gerrit", "git_domain":"git.example", "git_token":"token"}),
        ] {
            assert!(supported_provider(&serde_json::from_value(item).unwrap()).is_none());
        }
        assert_eq!(
            supported_provider(
                &serde_json::from_value(json!({
                    "type":"github", "git_domain":"github.com", "git_token":"token"
                }))
                .unwrap()
            ),
            Some(Provider::Github)
        );
    }

    #[derive(Default)]
    struct Cache {
        deletes: Mutex<Vec<String>>,
        building: Mutex<Vec<bool>>,
        writes: Mutex<Vec<(String, Vec<u8>)>>,
    }

    #[async_trait]
    impl RepositoryCache for Cache {
        async fn delete(&self, key: &str) -> brz_redis::RedisResult<i64> {
            self.deletes.lock().unwrap().push(key.to_owned());
            match key {
                "git_repos:7:down.example" => Err(brz_redis::RedisError::new(
                    brz_redis::ErrorKind::ClientError,
                    "stub delete failure",
                )),
                "git_repos:7:hit.example" | "git_repos:7:second.example" => Ok(1),
                _ => Ok(0),
            }
        }
        async fn get(&self, _: &str) -> Option<Vec<u8>> {
            None
        }
        async fn set(&self, key: &str, value: Vec<u8>) {
            self.writes.lock().unwrap().push((key.to_owned(), value));
        }
        async fn is_building(&self, _: i32, _: &str) -> bool {
            false
        }
        async fn set_building(&self, _: i32, _: &str, active: bool) {
            self.building.lock().unwrap().push(active);
        }
    }

    #[tokio::test]
    async fn full_refresh_calls_the_provider_and_replaces_the_domain_cache() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 4096];
            let size = socket.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..size]);
            assert!(request.starts_with("GET /api/v3/user/repos?"));
            assert!(request.contains("page=1"));
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("authorization: token stored-token")
            );
            let body = r#"[{"id":17,"name":"repo","full_name":"owner/repo","clone_url":"https://git.example/owner/repo.git","private":true}]"#;
            socket.write_all(format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        });
        let cache = Cache::default();
        let domain = format!("http://{address}");
        let report = refresh_user(
            &providers::build_client().unwrap(),
            &cache,
            7,
            "alice",
            serde_json::from_value(json!([{
                "type":"github", "git_domain":domain, "git_token":"stored-token"
            }]))
            .unwrap(),
        )
        .await;
        server.await.unwrap();
        assert_eq!(
            report,
            RepositoryRefreshReport {
                refreshed: 1,
                skipped: 0,
                failed: 0
            }
        );
        let writes = cache.writes.lock().unwrap();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].0, format!("git_repos:7:{domain}"));
        let repos: Value = serde_json::from_slice(&writes[0].1).unwrap();
        assert_eq!(repos[0]["full_name"], "owner/repo");
        assert_eq!(repos[0]["private"], true);
    }

    async fn refresh_gitlab(pages: Vec<(u16, String)>) -> (Vec<String>, Cache) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let domain = format!("http://{}", listener.local_addr().unwrap());
        let server = async move {
            let mut requests = Vec::new();
            for (status, body) in pages {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buffer = [0; 4096];
                let n = socket.read(&mut buffer).await.unwrap();
                requests.push(String::from_utf8_lossy(&buffer[..n]).to_ascii_lowercase());
                socket.write_all(format!("HTTP/1.1 {status} mock\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            }
            requests
        };
        let cache = Cache::default();
        let client = providers::build_client().unwrap();
        let refresh = refresh_user(
            &client,
            &cache,
            7,
            "alice",
            vec![RepositoryCredential {
                provider: "gitlab".into(),
                git_domain: domain,
                git_token: "fixture".into(),
            }],
        );
        let (requests, _) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(server, refresh)
        })
        .await
        .unwrap();
        assert_eq!(*cache.building.lock().unwrap(), [true, false]);
        (requests, cache)
    }

    #[tokio::test]
    async fn gitlab_retries_only_unauthorized_and_caches_a_successful_empty_list() {
        let (requests, cache) = refresh_gitlab(vec![(401, "{}".into()), (200, "[]".into())]).await;
        assert_eq!(requests[0].lines().next(), requests[1].lines().next());
        assert!(requests[0].contains("authorization: bearer fixture"));
        assert!(!requests[0].contains("private-token:"));
        assert!(requests[1].contains("private-token: fixture"));
        assert!(!requests[1].contains("authorization:"));
        assert_eq!(cache.writes.lock().unwrap()[0].1, b"[]");
    }

    #[tokio::test]
    async fn failed_second_page_discards_partial_list_and_releases_building_flag() {
        let repo = json!({"id":1,"name":"example","path_with_namespace":"org/example",
            "http_url_to_repo":"https://git.example/org/example.git","visibility":"private"});
        let first = serde_json::to_string(&vec![repo; 100]).unwrap();
        let (requests, cache) = refresh_gitlab(vec![(200, first), (403, "{}".into())]).await;
        assert!(requests[0].contains("&page=1&"));
        assert!(requests[1].contains("&page=2&"));
        assert!(cache.writes.lock().unwrap().is_empty());
    }
}
