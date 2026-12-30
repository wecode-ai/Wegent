//! Fixed repository-bound GraphQL reads reuse the provider's status projection.
use super::*;

pub(super) const HEAD_IDENTITY_FIELDS: &str =
    "headRepository { databaseId } repository { databaseId nameWithOwner }";

pub(super) fn query(input: &Value) -> Result<Value, AppIpcError> {
    let mut fields = format!("{} headRepository {{ nameWithOwner }}", github_fields()?);
    let checks = input["includeCheckContexts"] == true;
    if checks {
        fields.push_str(" statusCheckRollup { id contexts(first:100,after:$cursor) { totalCount pageInfo { hasNextPage endCursor } nodes { ... on CheckRun { id conclusion } ... on StatusContext { id state } } } }");
    }
    if input["includeReviewFeedback"] == true {
        fields.push_str(" reviewDecision comments { totalCount } reviews { totalCount } reviewThreads { totalCount }");
    }
    query_with_fields(input, &fields, checks)
}

fn query_with_fields(input: &Value, fields: &str, checks: bool) -> Result<Value, AppIpcError> {
    let mut target = input.clone();
    target["operation"] = json!("object");
    target["entityKind"] = json!("change_request");
    endpoint("github", &target)?;
    let (owner, repository) = input["repository"]
        .as_str()
        .unwrap()
        .split_once('/')
        .filter(|(_, repository)| !repository.contains('/'))
        .ok_or_else(|| invalid("GitHub requires an exact owner/repository"))?;
    let mut variables = json!({"owner":owner,"repository":repository,"number":input["number"]});
    let cursor = if checks {
        variables["cursor"] = checked_cursor(input)?;
        ",$cursor:String"
    } else {
        ""
    };
    Ok(
        json!({"query":format!("query($owner:String!,$repository:String!,$number:Int!{cursor}) {{ viewer {{ databaseId }} repository(owner:$owner,name:$repository) {{ databaseId pullRequest(number:$number) {{ {fields} }} }} }}"),
        "variables":variables}),
    )
}

pub(super) fn github_fields() -> Result<String, AppIpcError> {
    let fields: Value = serde_json::from_str(include_str!(
        "../../../../shared/protocol/git-change-request-status-query.json"
    ))
    .map_err(|_| invalid("Invalid bundled GitHub status query"))?;
    fields["fields"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| invalid("Invalid bundled GitHub status fields"))
}

fn checked_cursor(input: &Value) -> Result<Value, AppIpcError> {
    let cursor = input.get("cursor").filter(|cursor| !cursor.is_null());
    if cursor.is_some_and(|cursor| {
        cursor
            .as_str()
            .is_none_or(|value| value.is_empty() || value.len() > 2048)
    }) {
        return Err(invalid("Invalid GitHub pagination cursor"));
    }
    Ok(cursor.cloned().unwrap_or(Value::Null))
}

pub(super) async fn read_review_threads(
    instance: &str,
    input: &Value,
) -> Result<(ApiReply, String), AppIpcError> {
    let mut request = query(input)?;
    request["query"] = json!("query($owner:String!,$repository:String!,$number:Int!,$cursor:String) { viewer { databaseId } repository(owner:$owner,name:$repository) { databaseId pullRequest(number:$number) { number url reviewThreads(first:100,after:$cursor) { nodes { id isResolved isOutdated comments(first:1) { nodes { databaseId url } } } pageInfo { hasNextPage endCursor } } } } }");
    request["variables"]["cursor"] = checked_cursor(input)?;
    let mut response = api_request(
        "github",
        instance,
        "POST",
        "graphql",
        Some(ApiBody::Json(&request)),
        input["number"].as_u64(),
    )
    .await
    .map_err(|failure| failure.error)?;
    let (data, profile) = checked_pull_request(instance, input, &response.data, false, false)?;
    response.data = data;
    Ok((response, profile))
}

pub(super) async fn read(
    platform: &str,
    instance: &str,
    input: &Value,
) -> Result<(ApiReply, String), AppIpcError> {
    if platform == "gitlab" {
        return read_merge_request(instance, input).await;
    }
    read_github(
        instance,
        input,
        query(input)?,
        input["includeReviewFeedback"] == true,
    )
    .await
}

pub(super) async fn read_branch_history(
    instance: &str,
    input: &Value,
) -> Result<(ApiReply, String), AppIpcError> {
    let fields = format!("{} {HEAD_IDENTITY_FIELDS}", github_fields()?);
    read_github(
        instance,
        input,
        query_with_fields(input, &fields, false)?,
        false,
    )
    .await
}

async fn read_github(
    instance: &str,
    input: &Value,
    request: Value,
    include_summary: bool,
) -> Result<(ApiReply, String), AppIpcError> {
    let mut response = github_reply(instance, input, &request).await?;
    let summary_bubbled = include_summary && needs_core_status(&response.data);
    if summary_bubbled {
        // GraphQL non-null propagation can erase the PR on an optional field error.
        // Validate the available identity, then independently fetch required CI fields.
        github_profile(instance, input, &response.data["data"])?;
        if let Some(expected) = input.get("repositoryId") {
            let observed = &response.data["data"]["repository"]["databaseId"];
            if !response.data["data"]["repository"].is_null() {
                verify_repository_id(observed, expected)?;
            }
        }
        let mut core = input.clone();
        core["includeReviewFeedback"] = json!(false);
        response = github_reply(instance, input, &query(&core)?).await?;
    }
    let (mut request, profile) = checked_pull_request(
        instance,
        input,
        &response.data,
        include_summary && !summary_bubbled,
        true,
    )?;
    if summary_bubbled {
        request["reviewFeedbackSummaryUnavailable"] = json!(true);
    }
    response.data = request;
    Ok((response, profile))
}

async fn github_reply(
    instance: &str,
    input: &Value,
    query: &Value,
) -> Result<ApiReply, AppIpcError> {
    time_read_phase(
        "graphql",
        api_request(
            "github",
            instance,
            "POST",
            "graphql",
            Some(ApiBody::GitHubGraphql(query)),
            input["number"].as_u64(),
        ),
    )
    .await
    .map_err(|failure| failure.error)
}

const GITLAB_STATUS_QUERY: &str = "query($path: ID!, $iid: String!) {
      currentUser { id }
      project(fullPath: $path) {
        id
        mergeRequest(iid: $iid) {
          iid webUrl title state draft mergedAt updatedAt sourceBranch diffHeadSha
          detailedMergeStatus conflicts headPipeline { id sha status ref }
        }
      }
    }";

async fn read_merge_request(
    instance: &str,
    input: &Value,
) -> Result<(ApiReply, String), AppIpcError> {
    let iid =
        positive_id(input["number"].as_u64()).ok_or_else(|| invalid("Missing object number"))?;
    let path = input["repository"]
        .as_str()
        .filter(|path| {
            path.len() <= MAX_REPOSITORY_BYTES
                && path.contains('/')
                && path.split('/').all(|part| {
                    !matches!(part, "" | "." | "..")
                        && part
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
                })
        })
        .ok_or_else(|| invalid("Invalid repository"))?;
    let mut response = time_read_phase(
        "graphql",
        api_request(
            "gitlab",
            instance,
            "POST",
            "graphql",
            Some(ApiBody::GitLabGraphql {
                query: GITLAB_STATUS_QUERY,
                path,
                iid,
            }),
            None,
        ),
    )
    .await
    .map_err(|failure| failure.error)?;
    let (request, profile) = checked_merge_request(instance, input, iid, &response.data)?;
    response.data = request;
    Ok((response, profile))
}

fn gitlab_id(value: &Value, prefix: &str) -> Option<u64> {
    positive_id(value.as_str()?.strip_prefix(prefix)?.parse().ok())
}

fn checked_merge_request(
    instance: &str,
    input: &Value,
    iid: u64,
    response: &Value,
) -> Result<(Value, String), AppIpcError> {
    if !response["errors"].is_null() && !response["errors"].as_array().is_some_and(Vec::is_empty) {
        return Err(AppIpcError::new(
            "git_status_unavailable",
            "Cannot read the complete merge request status",
        ));
    }
    let data = &response["data"];
    let account = gitlab_id(&data["currentUser"]["id"], "gid://gitlab/User/").ok_or_else(|| {
        AppIpcError::new(
            "connector_auth_required",
            "Cannot verify the GitLab account",
        )
    })?;
    let profile = json!([instance, account.to_string()]).to_string();
    verify_profile(input, &profile)?;
    let project = &data["project"];
    let request = &project["mergeRequest"];
    if request.is_null() {
        return Err(AppIpcError::new(
            "git_not_found",
            "Cannot read the bound merge request",
        ));
    }
    let project_id = gitlab_id(&project["id"], "gid://gitlab/Project/");
    verify_repository_id(&json!(project_id), &input["repositoryId"])?;
    if request["iid"].as_str() != Some(iid.to_string().as_str()) {
        return Err(invalid("Merge request identity changed"));
    }
    let pipeline = &request["headPipeline"];
    let pipeline = if pipeline.is_null() {
        Value::Null
    } else {
        let id = gitlab_id(&pipeline["id"], "gid://gitlab/Ci::Pipeline/")
            .ok_or_else(|| invalid("Invalid pipeline ID"))?;
        json!({"id":id,"sha":pipeline["sha"],"status":lowercase(&pipeline["status"]),"ref":pipeline["ref"]})
    };
    Ok((
        json!({
            "iid":iid,"web_url":request["webUrl"],"title":request["title"],"state":lowercase(&request["state"]),
            "draft":request["draft"],"merged_at":request["mergedAt"],"updated_at":request["updatedAt"],
            "source_branch":request["sourceBranch"],"sha":request["diffHeadSha"],"head_pipeline":pipeline,
            "detailed_merge_status":lowercase(&request["detailedMergeStatus"]),"has_conflicts":request["conflicts"]
        }),
        profile,
    ))
}

fn lowercase(value: &Value) -> Option<String> {
    value.as_str().map(str::to_ascii_lowercase)
}

pub(super) fn log_cli_failure(
    number: u64,
    http_status: Option<u16>,
    exit_code: Option<i32>,
    stderr: &[u8],
) {
    crate::logging::log_executor_event(
        "GitHub PR status CLI failed",
        &[
            ("pr_number", number.to_string()),
            (
                "http_status",
                http_status.map_or("none".into(), |code| code.to_string()),
            ),
            (
                "exit_code",
                exit_code.map_or("none".into(), |code| code.to_string()),
            ),
            ("gh_stderr", sanitized_stderr(stderr)),
        ],
    );
}

fn sanitized_stderr(stderr: &[u8]) -> String {
    static SENSITIVE: OnceLock<regex::Regex> = OnceLock::new();
    let sensitive = SENSITIVE.get_or_init(|| {
        regex::Regex::new(
            r#"(?i)https?://[^\s"'<>]+|\b(?:gh[pousr]_|github_pat_)[a-z0-9_]+|\b(?:authorization|proxy-authorization|cookie|set-cookie|gh_(?:enterprise_)?token|github_(?:enterprise_)?token)["']?[ \t]*[:=][^\r\n]*"#,
        )
        .expect("gh diagnostic redaction pattern is valid")
    });
    let raw = String::from_utf8_lossy(stderr);
    let redacted = sensitive.replace_all(&raw, "[redacted]");
    let redacted = crate::agents::redact_diagnostic_text(&redacted);
    redacted
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|character| !character.is_control())
        .take(512)
        .collect()
}

const REVIEW_SUMMARY_FIELDS: &[&str] = &["reviewDecision", "comments", "reviews", "reviewThreads"];

fn pull_request_error_field(error: &Value) -> Option<&str> {
    let path = error["path"].as_array()?;
    if path.len() < 3 || path[0] != "repository" || path[1] != "pullRequest" {
        return None;
    }
    path[2].as_str()
}

fn allowed_pr_errors(response: &Value, include_summary: bool, allow_head_repository: bool) -> bool {
    response["errors"].is_null()
        || response["errors"].as_array().is_some_and(|errors| {
            errors.iter().all(|error| {
                pull_request_error_field(error).is_some_and(|field| {
                    (allow_head_repository && field == "headRepository")
                        || (include_summary && REVIEW_SUMMARY_FIELDS.contains(&field))
                })
            })
        })
}

fn has_summary_error(response: &Value) -> bool {
    response["errors"].as_array().is_some_and(|errors| {
        errors.iter().any(|error| {
            pull_request_error_field(error)
                .is_some_and(|field| REVIEW_SUMMARY_FIELDS.contains(&field))
        })
    })
}

fn needs_core_status(response: &Value) -> bool {
    response["data"]["repository"]["pullRequest"].is_null()
        && has_summary_error(response)
        && allowed_pr_errors(response, true, true)
}

fn checked_pull_request(
    instance: &str,
    input: &Value,
    response: &Value,
    include_summary: bool,
    allow_head_repository: bool,
) -> Result<(Value, String), AppIpcError> {
    let profile = github_profile(instance, input, &response["data"])?;
    let mut request = response
        .pointer("/data/repository/pullRequest")
        .filter(|value| value.is_object())
        .filter(|value| value["number"] == input["number"])
        .filter(|_| allowed_pr_errors(response, include_summary, allow_head_repository))
        .cloned()
        .ok_or_else(|| {
            AppIpcError::new(
                "git_status_unavailable",
                "Cannot read the complete pull request status",
            )
        })?;
    if let Some(expected) = input.get("repositoryId") {
        verify_repository_id(&response["data"]["repository"]["databaseId"], expected)?;
    }
    if include_summary && has_summary_error(response) {
        let fields = request.as_object_mut().unwrap();
        for field in REVIEW_SUMMARY_FIELDS {
            fields.remove(*field);
        }
        fields.insert("reviewFeedbackSummaryUnavailable".into(), json!(true));
    }
    Ok((request, profile))
}

pub(super) fn github_profile(
    instance: &str,
    input: &Value,
    data: &Value,
) -> Result<String, AppIpcError> {
    let account = positive_id(data["viewer"]["databaseId"].as_u64())
        .ok_or_else(|| invalid("Missing account ID"))?;
    let profile = json!([instance, account.to_string()]).to_string();
    verify_profile(input, &profile)?;
    Ok(profile)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_diagnostic_preserves_error_and_redacts_credentials() {
        let stderr = b"gh: Post \"https://user:proxy-secret@api.github.com/graphql?key=url-secret\": unexpected EOF\nAuthorization: Basic header-secret\nCookie: session=cookie-secret\ntrace ghp_token123 and github_pat_token456 password='field secret'";
        let diagnostic = sanitized_stderr(stderr);
        assert_eq!(
            diagnostic,
            "gh: Post \"[redacted]\": unexpected EOF [redacted] [redacted] trace [redacted] and [redacted] password=[redacted]"
        );
        assert_eq!(
            sanitized_stderr("错".repeat(600).as_bytes())
                .chars()
                .count(),
            512
        );
    }

    #[test]
    fn status_query_is_fixed_read_only_and_binds_the_exact_resource() {
        let request = query(&json!({"repository":"org/repo","number":7})).unwrap();
        assert_eq!(
            request["variables"],
            json!({"owner":"org","repository":"repo","number":7})
        );
        assert!(request["query"].as_str().unwrap().starts_with("query("));
        assert!(request["query"]
            .as_str()
            .unwrap()
            .contains("viewer { databaseId }"));
        assert!(request["query"]
            .as_str()
            .unwrap()
            .contains("mergeQueueEntry"));
        let review_query =
            query(&json!({"repository":"org/repo","number":7,"includeReviewFeedback":true}))
                .unwrap();
        let fields = review_query["query"].as_str().unwrap();
        assert!(fields.contains("headRepository { nameWithOwner }"));
        assert!(fields.contains("reviewThreads { totalCount }"));
        let mut checks =
            json!({"repository":"org/repo","number":7,"includeCheckContexts":true,"cursor":"next"});
        let page = query(&checks).unwrap();
        assert!(page["query"]
            .as_str()
            .unwrap()
            .contains("contexts(first:100,after:$cursor)"));
        assert_eq!(page["variables"]["cursor"], "next");
        checks["cursor"] = json!(42);
        assert!(query(&checks).is_err());
        assert!(!request["query"]
            .as_str()
            .unwrap()
            .contains("reviewThreads { totalCount }"));
        for input in [
            json!({"repository":"org/repo/extra","number":7}),
            json!({"repository":"org/repo","number":0}),
            json!({"repository":"org/repo","number":"7) { mutation"}),
        ] {
            assert!(query(&input).is_err());
        }
    }

    #[test]
    fn pull_request_status_requires_the_bound_account_and_repository() {
        let instance = "https://github.com";
        let profile = json!([instance, "7"]).to_string();
        let input = json!({"number":1,"profile":profile,"repositoryId":"42"});
        let mut response = json!({"data":{
            "viewer":{"databaseId":7},
            "repository":{"databaseId":42,"pullRequest":{"number":1,"state":"OPEN"}}
        }});
        let (status, observed_profile) =
            checked_pull_request(instance, &input, &response, false, true).unwrap();
        assert_eq!(status["state"], "OPEN");
        assert_eq!(observed_profile, profile);

        response["errors"] =
            json!([{"path":["repository","pullRequest","headRepository"],"type":"FORBIDDEN"}]);
        assert!(checked_pull_request(instance, &input, &response, false, true).is_ok());
        assert!(checked_pull_request(instance, &input, &response, false, false).is_err());
        response["errors"][0]["path"] = json!(["repository", "pullRequest", "state"]);
        assert!(checked_pull_request(instance, &input, &response, false, true).is_err());
        response["errors"] = Value::Null;

        response["data"]["repository"]["databaseId"] = json!(43);
        assert!(checked_pull_request(instance, &input, &response, false, true).is_err());
        response["data"]["repository"]["databaseId"] = json!(42);
        response["data"]["viewer"]["databaseId"] = json!(8);
        assert_eq!(
            checked_pull_request(instance, &input, &response, false, true)
                .unwrap_err()
                .code,
            "git_account_changed"
        );
    }

    #[test]
    fn optional_review_summary_errors_keep_only_verified_ci_status() {
        let instance = "https://github.com";
        let profile = json!([instance, "7"]).to_string();
        let input = json!({"number":1,"profile":profile,"repositoryId":"42"});
        let mut response = json!({"data":{
            "viewer":{"databaseId":7},
            "repository":{"databaseId":42,"pullRequest":{"number":1,"state":"OPEN",
                "statusCheckRollup":{"state":"SUCCESS"},"comments":null,"reviews":{"totalCount":2}}}
        },"errors":[{"path":["repository","pullRequest","comments","totalCount"]}]});
        let (status, _) = checked_pull_request(instance, &input, &response, true, true).unwrap();
        assert_eq!(status["statusCheckRollup"]["state"], "SUCCESS");
        assert_eq!(status["reviewFeedbackSummaryUnavailable"], true);
        assert!(status.get("reviews").is_none());
        response["errors"]
            .as_array_mut()
            .unwrap()
            .push(json!({"path":["repository","pullRequest","headRepository"]}));
        let (mixed, _) = checked_pull_request(instance, &input, &response, true, true).unwrap();
        assert_eq!(mixed["statusCheckRollup"]["state"], "SUCCESS");
        assert_eq!(mixed["reviewFeedbackSummaryUnavailable"], true);
        let mut bubbled = response.clone();
        bubbled["data"]["repository"]["pullRequest"] = Value::Null;
        assert!(needs_core_status(&bubbled));
        bubbled["errors"]
            .as_array_mut()
            .unwrap()
            .push(json!({"path":["repository","pullRequest","statusCheckRollup"]}));
        assert!(!needs_core_status(&bubbled));
        assert!(checked_pull_request(instance, &input, &response, false, true).is_err());

        response["data"]["repository"]["databaseId"] = json!(43);
        assert!(checked_pull_request(instance, &input, &response, true, true).is_err());
        response["data"]["repository"]["databaseId"] = json!(42);
        for path in [
            json!(["repository", "pullRequest", "statusCheckRollup"]),
            json!(["viewer", "databaseId"]),
            Value::Null,
        ] {
            response["errors"][0]["path"] = path;
            assert!(checked_pull_request(instance, &input, &response, true, true).is_err());
        }
    }

    #[test]
    fn merge_request_status_preserves_subscription_fields_and_exact_binding() {
        let instance = "https://gitlab.example.com";
        let profile = json!([instance, "7"]).to_string();
        let input = json!({"number":17,"profile":profile,"repositoryId":"42"});
        let mut response = json!({"data":{
            "currentUser":{"id":"gid://gitlab/User/7"},
            "project":{"id":"gid://gitlab/Project/42","mergeRequest":{
                "iid":"17","state":"OPENED","detailedMergeStatus":"CONFLICT","conflicts":true,
                "diffHeadSha":"revision","headPipeline":{"id":"gid://gitlab/Ci::Pipeline/8","sha":"revision","status":"FAILED","ref":"topic"}
            }}
        }});
        let (state, observed_profile) =
            checked_merge_request(instance, &input, 17, &response).unwrap();
        assert_eq!(observed_profile, profile);
        assert_eq!(state["state"], "opened");
        assert_eq!(state["detailed_merge_status"], "conflict");
        assert_eq!(state["has_conflicts"], true);
        assert_eq!(state["sha"], "revision");
        assert_eq!(
            state["head_pipeline"],
            json!({"id":8,"status":"failed","sha":"revision","ref":"topic"})
        );

        let mut wrong = input.clone();
        wrong["repositoryId"] = json!("43");
        assert!(checked_merge_request(instance, &wrong, 17, &response).is_err());
        assert!(checked_merge_request(instance, &input, 18, &response).is_err());
        response["data"]["currentUser"]["id"] = json!("gid://gitlab/User/8");
        assert_eq!(
            checked_merge_request(instance, &input, 17, &response)
                .unwrap_err()
                .code,
            "git_account_changed"
        );
        response["errors"] = json!([{"message":"Partial response"}]);
        assert_eq!(
            checked_merge_request(instance, &input, 17, &response)
                .unwrap_err()
                .code,
            "git_status_unavailable"
        );
    }
}
