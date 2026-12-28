// SPDX-License-Identifier: Apache-2.0

use super::{
    DateTime, FastApiError, References, RuntimeAccount, StatusCode, Targets, Utc, Value, invalid,
    json,
};
use brz_mysql::MysqlService;
use brz_mysql::MysqlTransaction;
use chrono::{SecondsFormat, TimeDelta};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};
use wegent_identity::repository_credentials::{decrypt_git_token, is_token_encrypted};

// GitHub never receives the employee's identity. Limit the source window
// before attribution and request only the fields needed to prove a reference.
const QUERY: &str = r#"query($owner:String!, $repo:String!, $q:String!) {
  repository(owner:$owner, name:$repo) { nameWithOwner }
  search(type:ISSUE, first:100, query:$q) {
    pageInfo { hasNextPage }
    nodes { ... on PullRequest {
      repository { nameWithOwner }
      number createdAt author { ... on User { databaseId } }
    } }
  }
}"#;

fn repository_parts(repository: &str) -> Result<(&str, &str), FastApiError> {
    let (owner, repo) = repository.split_once('/').ok_or_else(invalid)?;
    if !super::valid_id(owner)
        || matches!(repo, "" | "." | "..")
        || repo.len() > 100
        || !repo
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(invalid());
    }
    Ok((owner, repo))
}

fn actor_token(accounts: &Value) -> Option<String> {
    let accounts = accounts
        .as_array()
        .map_or(std::slice::from_ref(accounts), Vec::as_slice);
    let account = accounts.iter().find(|a| a["git_domain"] == "github.com")?;
    if account["type"] != "github" {
        return None;
    }
    let raw = account["git_token"].as_str()?;
    let token = decrypt_git_token(raw).ok()?;
    (!token.is_empty() && token != "***" && !(raw == token && is_token_encrypted(raw)))
        .then_some(token)
}

fn unavailable() -> FastApiError {
    FastApiError::detail(StatusCode::BAD_GATEWAY, "GitHub pull requests unavailable")
}

async fn search(
    decision_http: &brz_http::Client,
    actor: &RuntimeAccount,
    repository: &str,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
) -> Result<Value, FastApiError> {
    let (owner, repo) = repository_parts(repository)?;
    let token = actor
        .git_info
        .0
        .project::<Value>()
        .and_then(|accounts| actor_token(&accounts))
        .ok_or_else(|| FastApiError::forbidden("GitHub account required"))?;
    // GitHub's range endpoints are inclusive at second resolution.
    let since = start.to_rfc3339_opts(SecondsFormat::Secs, true);
    let until = (end - TimeDelta::nanoseconds(1)).to_rfc3339_opts(SecondsFormat::Secs, true);
    let q = format!("repo:{repository} is:pr created:{since}..{until} sort:created-desc");
    // The shared single-attempt client disables redirects and retries.
    let mut response = decision_http
        .post("https://api.github.com/graphql")
        .map_err(|_| unavailable())?
        .bearer_auth(token)
        .header("user-agent", "Wegent")
        .timeout(Duration::from_secs(10))
        .json(&json!({"query":QUERY,"variables":{"owner":owner,"repo":repo,"q":q}}))
        .send()
        .await
        .map_err(|_| unavailable())?;
    if !response.status().is_success() {
        return Err(unavailable());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
        if bytes.len() + chunk.len() > 128 * 1024 {
            return Err(unavailable());
        }
        bytes.extend_from_slice(&chunk);
    }
    let mut body: Value = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
    if !body["errors"].is_null() || !matches_repository(&body["data"], repository) {
        return Err(unavailable());
    }
    Ok(body["data"]["search"].take())
}

fn matches_repository(node: &Value, repository: &str) -> bool {
    node["repository"]["nameWithOwner"]
        .as_str()
        .is_some_and(|name| name.eq_ignore_ascii_case(repository))
}

fn project(
    nodes: &[Value],
    ids: &BTreeMap<u64, i32>,
    repository: &str,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
) -> References {
    nodes
        .iter()
        .filter_map(|node| {
            let id = node["author"]["databaseId"].as_u64()?;
            let number = node["number"].as_u64()?;
            let created = node["createdAt"].as_str()?.parse::<DateTime<Utc>>().ok()?;
            let user = *ids.get(&id)?;
            if number == 0
                || !matches_repository(node, repository)
                || !(start..end).contains(&created)
            {
                return None;
            }
            Some((
                user,
                json!({
                    "kind":"pullRequest", "repository":repository, "number":number,
                    "url":format!("https://github.com/{repository}/pull/{number}"),
                    "createdAt":created,
                }),
            ))
        })
        .fold(References::new(), |mut items, (user, reference)| {
            items.entry(user).or_default().push(reference);
            items
        })
}

pub(super) async fn references(
    mysql: &MysqlService,
    decision_http: &brz_http::Client,
    actor: &RuntimeAccount,
    targets: &Targets<'_>,
    repository: &str,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
) -> Result<(References, bool), FastApiError> {
    let page = search(decision_http, actor, repository, start, end).await?;
    let truncated = page["pageInfo"]["hasNextPage"]
        .as_bool()
        .ok_or_else(unavailable)?;
    let nodes = page["nodes"]
        .as_array()
        .filter(|nodes| nodes.len() <= 100)
        .ok_or_else(unavailable)?;
    let authors: BTreeSet<_> = nodes
        .iter()
        .filter_map(|node| node["author"]["databaseId"].as_u64().filter(|id| *id > 0))
        .collect();
    if authors.is_empty() {
        return Ok((References::new(), truncated));
    }
    // users_me_update validates this exact provider/domain through GitHub's
    // /user endpoint. Return only IDs from the caller's visible page, using
    // the writer so account removals during the provider request take effect.
    const IDS: &str = "SELECT c.git_id, MIN(u.id) FROM JSON_TABLE(?, '$[*]' COLUMNS(user_id INT PATH '$')) requested
        JOIN users u ON u.id=requested.user_id
        JOIN JSON_TABLE(u.git_info,'$[*]' COLUMNS(
            provider JSON PATH '$.type', domain_name JSON PATH '$.git_domain',
            git_id JSON PATH '$.git_id'
        )) a ON CAST(JSON_UNQUOTE(a.provider) AS BINARY)='github'
            AND CAST(JSON_UNQUOTE(a.domain_name) AS BINARY)='github.com'
        JOIN JSON_TABLE(?, '$[*]' COLUMNS(git_id BIGINT UNSIGNED PATH '$')) c
            ON CAST(c.git_id AS BINARY)=CAST(JSON_UNQUOTE(a.git_id) AS BINARY)
        WHERE u.is_active=TRUE AND JSON_TYPE(a.git_id) IN ('INTEGER','STRING') GROUP BY c.git_id HAVING COUNT(DISTINCT u.id)=1";
    let rows: Vec<(u64, i32)> = mysql
        .with_transaction(async |tx| {
            tx.fetch_all(
                IDS,
                (
                    brz_mysql::Json(targets.keys().collect::<Vec<_>>()),
                    brz_mysql::Json(&authors),
                ),
            )
            .await
        })
        .await
        .map_err(|_| FastApiError::internal())?;
    let ids = rows.into_iter().collect();
    Ok((project(nodes, &ids, repository, start, end), truncated))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_same_repository_and_verified_author_in_half_open_window() {
        let node = |id, repo, time| {
            json!({
                "repository":{"nameWithOwner":repo},
                "author":{"databaseId":id,"login":"same"},"number":5,"createdAt":time,
                "title":"private","url":"https://example.invalid",
            })
        };
        let start = "2026-12-01T00:00:00Z";
        let end = "2026-12-02T00:00:00Z";
        let nodes = [
            node(42, "Org/Repo", start),
            node(43, "org/repo", start),
            node(42, "org/other", start),
            node(42, "org/repo", end),
            node(42, "org/repo", "2026-11-30T23:59:59Z"),
        ];
        let items = project(
            &nodes,
            &BTreeMap::from([(42, 8)]),
            "org/repo",
            start.parse().unwrap(),
            end.parse().unwrap(),
        );
        assert_eq!(
            items[&8],
            vec![json!({
                "kind":"pullRequest","repository":"org/repo","number":5,
                "url":"https://github.com/org/repo/pull/5","createdAt":start,
            })]
        );
    }

    #[test]
    fn only_explicit_github_repo_and_actor_account() {
        for invalid in [
            "org/repo is:issue",
            "https://github.com/org/repo",
            "org/../repo",
            "org/..",
        ] {
            assert!(repository_parts(invalid).is_err());
        }
        let accounts = json!([
            {"type":"github","git_domain":"other.example","git_token":"other"},
            {"type":"github","git_domain":"github.com","git_token":"actor"}
        ]);
        assert_eq!(actor_token(&accounts).as_deref(), Some("actor"));
        assert!(actor_token(&accounts[0]).is_none());
    }
}
