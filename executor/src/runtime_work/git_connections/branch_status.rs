//! Exact source-branch reads include PRs targeting other repositories in the fork network.
use super::*;

#[derive(Clone)]
struct Repository {
    id: u64,
    name: String,
}

impl Repository {
    fn parse(value: &Value) -> Result<Self, AppIpcError> {
        let id = positive_id(value["databaseId"].as_u64())
            .ok_or_else(|| invalid("Missing repository ID"))?;
        let name = value["nameWithOwner"]
            .as_str()
            .filter(|name| repository_parts(name).is_some())
            .ok_or_else(|| invalid("Invalid GitHub repository identity"))?;
        Ok(Self {
            id,
            name: name.to_owned(),
        })
    }
}

pub(in crate::runtime_work) fn repository_parts(name: &str) -> Option<(&str, &str)> {
    name.split_once('/').filter(|(owner, repo)| {
        !owner.is_empty()
            && !repo.is_empty()
            && !repo.contains('/')
            && [*owner, *repo].iter().all(|part| {
                !matches!(*part, "." | "..")
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            })
    })
}

fn query(input: &Value) -> Result<Value, AppIpcError> {
    let (owner, repository) = input["repository"]
        .as_str()
        .and_then(repository_parts)
        .ok_or_else(|| invalid("GitHub requires an exact owner/repository"))?;
    let branch = input["branch"]
        .as_str()
        .filter(|branch| {
            !branch.trim().is_empty()
                && branch.encode_utf16().count() <= 512
                && !branch.chars().any(char::is_control)
        })
        .ok_or_else(|| invalid("Select an exact source branch"))?;
    let fields = format!(
        "{} {}",
        status::github_fields()?,
        status::HEAD_IDENTITY_FIELDS
    );
    Ok(json!({
        "query": format!("query($owner:String!,$repository:String!,$ref:String!) {{ viewer {{ databaseId }} repository(owner:$owner,name:$repository) {{ databaseId nameWithOwner parent {{ databaseId nameWithOwner }} ref(qualifiedName:$ref) {{ name prefix open:associatedPullRequests(first:1,states:[OPEN],orderBy:{{field:CREATED_AT,direction:DESC}}) {{ nodes {{ ...Status }} }} closed:associatedPullRequests(first:1,states:[MERGED,CLOSED],orderBy:{{field:CREATED_AT,direction:DESC}}) {{ nodes {{ ...Status }} }} }} }} }} fragment Status on PullRequest {{ {fields} }}"),
        "variables": {"owner":owner,"repository":repository,"ref":format!("refs/heads/{branch}")}
    }))
}

fn bound_repository(
    instance: &str,
    input: &Value,
    response: &Value,
) -> Result<(Repository, String), AppIpcError> {
    if !input["profile"].is_string() {
        return Err(invalid("Missing bound GitHub account"));
    }
    let data = &response["data"];
    let profile = status::github_profile(instance, input, data)?;
    let errors = &response["errors"];
    // The fork parent is only needed for a deleted or unpushed ref. A complete
    // associated-PR response remains valid when that unused field is inaccessible.
    if !errors.is_null()
        && errors.as_array().is_none_or(|errors| {
            errors.iter().any(|error| {
                !data["repository"]["ref"].is_object()
                    || error["path"][0] != "repository"
                    || error["path"][1] != "parent"
            })
        })
    {
        return Err(AppIpcError::new(
            "git_status_unavailable",
            "Cannot read the complete branch status",
        ));
    }
    let repository = Repository::parse(&data["repository"])?;
    verify_repository_id(&json!(repository.id), &input["repositoryId"])?;
    if input["repository"] != repository.name {
        return Err(invalid("Repository identity changed"));
    }
    Ok((repository, profile))
}

fn validate_status(
    instance: &str,
    source: &Repository,
    branch: &str,
    request: &Value,
) -> Result<(), AppIpcError> {
    let base = Repository::parse(&request["repository"])?;
    let number = positive_id(request["number"].as_u64())
        .ok_or_else(|| invalid("Invalid pull request number"))?;
    if request["headRepository"]["databaseId"] != source.id
        || request["headRefName"] != branch
        || request["url"] != format!("{instance}/{}/pull/{number}", base.name)
        || !matches!(
            request["state"].as_str(),
            Some("OPEN" | "CLOSED" | "MERGED")
        )
    {
        return Err(invalid("Observed pull request identity or branch changed"));
    }
    Ok(())
}

fn associated_request(
    instance: &str,
    source: &Repository,
    branch: &str,
    reference: &Value,
) -> Result<Value, AppIpcError> {
    if reference["name"] != branch || reference["prefix"] != "refs/heads/" {
        return Err(invalid("Observed ref is not the selected branch"));
    }
    for kind in ["open", "closed"] {
        let nodes = reference[kind]["nodes"]
            .as_array()
            .filter(|nodes| nodes.len() <= 1)
            .ok_or_else(|| invalid("Invalid branch pull request response"))?;
        if let Some(request) = nodes.first() {
            validate_status(instance, source, branch, request)?;
            if (request["state"] == "OPEN") != (kind == "open") {
                return Err(invalid("Unexpected pull request state"));
            }
            return Ok(request.clone());
        }
    }
    Ok(Value::Null)
}

pub(super) async fn read(instance: &str, input: &Value) -> Result<(ApiReply, String), AppIpcError> {
    let query = query(input)?;
    let mut response = time_read_phase(
        "branch_graphql",
        api_request(
            "github",
            instance,
            "POST",
            "graphql",
            Some(ApiBody::GitHubGraphql(&query)),
            None,
        ),
    )
    .await
    .map_err(|failure| failure.error)?;
    let (source, profile) = bound_repository(instance, input, &response.data)?;
    let branch = input["branch"].as_str().unwrap();
    let repository = &response.data["data"]["repository"];
    let reference = repository
        .get("ref")
        .ok_or_else(|| invalid("Missing branch reference"))?;
    if !reference.is_null() {
        response.data = associated_request(instance, &source, branch, reference)?;
        return Ok((response, profile));
    }
    // Local branches can outlive their remote refs. Retrieve historical PRs by
    // the exact head owner and branch, including the upstream repository.
    let parent = repository
        .get("parent")
        .filter(|value| !value.is_null())
        .map(Repository::parse)
        .transpose()?;
    let Some(candidate) = historical_request(instance, &source, parent.as_ref(), branch).await?
    else {
        response.data = Value::Null;
        return Ok((response, profile));
    };
    let (response, profile) = status::read_branch_history(instance, &json!({
        "profile": profile, "repository": candidate.base.name, "repositoryId": candidate.base.id.to_string(), "number": candidate.number
    })).await?;
    validate_status(instance, &source, branch, &response.data)?;
    if response.data["repository"]["databaseId"] != candidate.base.id {
        return Err(invalid("Pull request repository identity changed"));
    }
    Ok((response, profile))
}

struct HistoricalRequest {
    base: Repository,
    number: u64,
    open: bool,
    created_at: String,
}

async fn historical_request(
    instance: &str,
    source: &Repository,
    parent: Option<&Repository>,
    branch: &str,
) -> Result<Option<HistoricalRequest>, AppIpcError> {
    let (own, upstream) = tokio::try_join!(
        repository_history(instance, source, source, branch),
        async {
            match parent {
                Some(parent) => repository_history(instance, source, parent, branch).await,
                None => Ok(None),
            }
        }
    )?;
    Ok(own.into_iter().chain(upstream).max_by(|left, right| {
        (left.open, &left.created_at, left.number).cmp(&(
            right.open,
            &right.created_at,
            right.number,
        ))
    }))
}

async fn repository_history(
    instance: &str,
    source: &Repository,
    base: &Repository,
    branch: &str,
) -> Result<Option<HistoricalRequest>, AppIpcError> {
    const PAGE_SIZE: usize = 30;
    let (owner, _) = repository_parts(&source.name).unwrap();
    let head = segment(&format!("{owner}:{branch}"));
    let path = endpoint(
        "github",
        &json!({"operation":"repository","repository":base.name}),
    )?;
    let response = read_api("github", instance, "branch_history", &format!("{path}/pulls?state=all&head={head}&sort=created&direction=desc&per_page={PAGE_SIZE}&page=1")).await?;
    let rows = response
        .data
        .as_array()
        .filter(|rows| rows.len() <= PAGE_SIZE)
        .ok_or_else(|| invalid("Invalid branch history"))?;
    let mut newest = None;
    for row in rows {
        let Some(candidate) = history_candidate(source, base, branch, row)? else {
            continue;
        };
        if candidate.open {
            return Ok(Some(candidate));
        }
        if newest.is_none() {
            newest = Some(candidate);
        }
    }
    if rows.len() < PAGE_SIZE {
        return Ok(newest);
    }
    // A full first page may conceal an older open PR. Ask GitHub for the
    // newest open PR directly instead of scanning the closed history.
    let response = read_api(
        "github",
        instance,
        "branch_history_open",
        &format!(
            "{path}/pulls?state=open&head={head}&sort=created&direction=desc&per_page=1&page=1"
        ),
    )
    .await?;
    let open = response
        .data
        .as_array()
        .filter(|rows| rows.len() <= 1)
        .ok_or_else(|| invalid("Invalid open branch history"))?;
    if let Some(row) = open.first() {
        let candidate = history_candidate(source, base, branch, row)?
            .filter(|candidate| candidate.open)
            .ok_or_else(|| invalid("Open pull request identity changed"))?;
        return Ok(Some(candidate));
    }
    if newest.is_none() {
        return Err(AppIpcError::new(
            "git_status_unavailable",
            "Cannot determine the historical branch status",
        ));
    }
    Ok(newest)
}

fn history_candidate(
    source: &Repository,
    base: &Repository,
    branch: &str,
    row: &Value,
) -> Result<Option<HistoricalRequest>, AppIpcError> {
    if row["head"]["ref"] != branch || row["head"]["repo"]["id"] != source.id {
        return Ok(None);
    }
    if row["base"]["repo"]["id"] != base.id {
        return Err(invalid("Pull request repository identity changed"));
    }
    let open = match row["state"].as_str() {
        Some("open") => true,
        Some("closed") => false,
        _ => return Err(invalid("Invalid historical pull request state")),
    };
    Ok(Some(HistoricalRequest {
        base: base.clone(),
        number: positive_id(row["number"].as_u64())
            .ok_or_else(|| invalid("Invalid pull request number"))?,
        open,
        created_at: row["created_at"]
            .as_str()
            .ok_or_else(|| invalid("Missing pull request creation time"))?
            .to_owned(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_query_binds_source_and_accepts_the_upstream_pr() {
        let instance = "https://github.com";
        let input = json!({"repository":"fork/repo","branch":"fix/topic","repositoryId":"42","profile":"[\"https://github.com\",\"7\"]"});
        assert_eq!(
            query(&input).unwrap()["variables"],
            json!({"owner":"fork","repository":"repo","ref":"refs/heads/fix/topic"})
        );
        let unicode_branch = format!("{}fix", format!("{}/", "界".repeat(60)).repeat(3));
        let mut unicode_input = input.clone();
        unicode_input["branch"] = json!(unicode_branch);
        assert_eq!(
            query(&unicode_input).unwrap()["variables"]["ref"],
            format!("refs/heads/{unicode_branch}")
        );
        let data = json!({"data":{"viewer":{"databaseId":7},"repository":{"databaseId":42,"nameWithOwner":"fork/repo"}}});
        let (source, _) = bound_repository(instance, &input, &data).unwrap();
        let request = json!({"number":17,"url":"https://github.com/upstream/repo/pull/17","headRefName":"fix/topic","state":"OPEN","headRepository":{"databaseId":42},"repository":{"databaseId":84,"nameWithOwner":"upstream/repo"}});
        let mut reference = json!({"name":"fix/topic","prefix":"refs/heads/","open":{"nodes":[request]},"closed":{"nodes":[]}});
        assert_eq!(
            associated_request(instance, &source, "fix/topic", &reference).unwrap(),
            request
        );
        reference["open"]["nodes"][0]["headRepository"]["databaseId"] = json!(43);
        assert!(associated_request(instance, &source, "fix/topic", &reference).is_err());
        reference["open"]["nodes"] = json!([]);
        assert_eq!(
            associated_request(instance, &source, "fix/topic", &reference).unwrap(),
            Value::Null
        );
        reference["closed"]["nodes"] = json!([request]);
        reference["closed"]["nodes"][0]["state"] = json!("MERGED");
        assert_eq!(
            associated_request(instance, &source, "fix/topic", &reference).unwrap()["state"],
            "MERGED"
        );
        let mut other = data.clone();
        other["data"]["viewer"]["databaseId"] = json!(8);
        other["data"]["repository"] = Value::Null;
        other["errors"] = json!([{"type":"NOT_FOUND","path":["repository"]}]);
        assert_eq!(
            bound_repository(instance, &input, &other)
                .err()
                .unwrap()
                .code,
            "git_account_changed"
        );
        other = data.clone();
        other["data"]["repository"]["databaseId"] = json!(43);
        assert!(bound_repository(instance, &input, &other).is_err());
        other = data;
        other["errors"] = json!([{"type":"FORBIDDEN","path":["repository","parent"]}]);
        other["data"]["repository"]["ref"] = reference;
        assert!(bound_repository(instance, &input, &other).is_ok());
        other["data"]["repository"]["ref"] = Value::Null;
        assert_eq!(
            bound_repository(instance, &input, &other)
                .err()
                .unwrap()
                .code,
            "git_status_unavailable"
        );
    }
}
