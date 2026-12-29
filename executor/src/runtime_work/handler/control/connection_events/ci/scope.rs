//! Canonical targets and workspace grants for delegated CI waits.
use super::*;

// Explicit scope belongs to the admitted branch, never to URLs in the brief.
pub(in crate::runtime_work::handler) const TARGET: &str = "ciChangeRequest";

pub(in crate::runtime_work::handler) fn canonical_target(
    input: &Value,
) -> Result<String, AppIpcError> {
    let invalid = || invalid("ciChangeRequest requires one HTTPS GitHub PR or GitLab MR URL");
    let raw = input
        .as_str()
        .filter(|s| s.len() <= 2048)
        .ok_or_else(invalid)?;
    let url = change_request_url(raw)?;
    let github = url.host_str() == Some("github.com");
    let route = if github {
        "/pull/"
    } else {
        "/-/merge_requests/"
    };
    let (repo, number) = url
        .path()
        .trim_end_matches('/')
        .strip_prefix('/')
        .and_then(|path| path.rsplit_once(route))
        .ok_or_else(invalid)?;
    if (github && url.port().is_some())
        || !conditions::valid_repository(repo, github)
        || !number.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(invalid());
    }
    // The connector accepts only safe integer IDs and returns the server's repository spelling.
    let number = number.parse::<u64>().map_err(|_| invalid())?;
    if !(1..=9_007_199_254_740_991).contains(&number) {
        return Err(invalid());
    }
    let mut target = format!(
        "{}/{repo}{route}{number}",
        url.origin().ascii_serialization()
    );
    if github {
        // Keep retries idempotent even when a GitHub URL uses different casing.
        target.make_ascii_lowercase();
    }
    Ok(target)
}

// Capture only canonical repository fingerprints before the first model turn.
// A later workspace edit cannot grant another account or repository.
pub(in crate::runtime_work::handler) const REPOSITORIES: &str = "delegatedCiRepositories";

pub(super) fn repository_key(instance: &str, repo: &str) -> String {
    let mut identity = format!("{instance}\0{repo}");
    if instance == "https://github.com" {
        identity.make_ascii_lowercase();
    }
    format!("{:x}", Sha256::digest(identity))
}

fn remote_key(remote: &str) -> Option<String> {
    let url = if let Some(rest) = remote.strip_prefix("git@") {
        let (host, path) = rest.split_once(':')?;
        url::Url::parse(&format!("https://{host}/{path}")).ok()?
    } else {
        url::Url::parse(remote).ok()?
    };
    if !matches!(url.scheme(), "https" | "ssh") || url.query().is_some() || url.fragment().is_some()
    {
        return None;
    }
    let mut instance = format!("https://{}", url.host()?);
    // An SSH transport port does not identify the HTTPS API endpoint.
    if url.scheme() == "https" {
        if let Some(port) = url.port() {
            instance.push_str(&format!(":{port}"));
        }
    }
    let path = url.path().trim_matches('/');
    Some(repository_key(
        &instance,
        path.strip_suffix(".git").unwrap_or(path),
    ))
}

pub(in crate::runtime_work::handler) async fn workspace_repositories(
    request: &ExecutionRequest,
) -> Result<Option<Value>, AppIpcError> {
    let Some(origin) = request.extra.get("origin") else {
        return Ok(None);
    };
    if origin["initiatedBy"] != "stand_in"
        || !matches!(
            origin["type"].as_str(),
            Some("stand_in_task" | "issue_dispatch")
        )
    {
        return Ok(None);
    }
    if origin["roleDelegation"].get(TARGET).is_some() {
        return Ok(Some(json!({})));
    }
    let mut roots = request.runtime_workspace_roots.clone();
    if let Some(cwd) = request.cwd().filter(|path| !path.is_empty()) {
        roots.push(cwd.to_owned());
    }
    tokio::task::spawn_blocking(move || {
        roots.sort_unstable();
        roots.dedup();
        let mut keys = json!({});
        for root in roots {
            crate::runtime_work::response::visit_workspace_remotes(&root, |url| {
                if let Some(key) = remote_key(url) {
                    keys[key] = json!(true);
                }
            });
        }
        Some(keys)
    })
    .await
    .map_err(|_| denied())
}
