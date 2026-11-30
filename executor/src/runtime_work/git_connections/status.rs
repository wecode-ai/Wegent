//! Fixed repository-bound GraphQL reads reuse the provider's status projection.
use super::*;

pub(super) fn query(input: &Value) -> Result<Value, AppIpcError> {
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
    let fields: Value = serde_json::from_str(include_str!(
        "../../../../shared/protocol/git-change-request-status-query.json"
    ))
    .map_err(|_| invalid("Invalid bundled GitHub status query"))?;
    let feedback = if input["includeReviewFeedback"] == true {
        "reviewDecision comments { totalCount } reviews { totalCount } reviewThreads { totalCount }"
    } else {
        ""
    };
    Ok(
        json!({"query":format!("query($owner:String!,$repository:String!,$number:Int!) {{ viewer {{ databaseId }} repository(owner:$owner,name:$repository) {{ databaseId pullRequest(number:$number) {{ {} {} }} }} }}",fields["fields"].as_str().unwrap(), feedback),
        "variables":{"owner":owner,"repository":repository,"number":input["number"]}}),
    )
}

pub(super) async fn read_review_threads(
    instance: &str,
    input: &Value,
) -> Result<(ApiReply, String), AppIpcError> {
    let mut request = query(input)?;
    let cursor = input.get("cursor").filter(|cursor| !cursor.is_null());
    if cursor.is_some_and(|cursor| {
        cursor
            .as_str()
            .is_none_or(|value| value.is_empty() || value.len() > 2048)
    }) {
        return Err(invalid("Invalid review thread cursor"));
    }
    request["query"] = json!("query($owner:String!,$repository:String!,$number:Int!,$cursor:String) { viewer { databaseId } repository(owner:$owner,name:$repository) { databaseId pullRequest(number:$number) { number url reviewThreads(first:100,after:$cursor) { nodes { id isResolved isOutdated comments(first:1) { nodes { databaseId url } } } pageInfo { hasNextPage endCursor } } } } }");
    request["variables"]["cursor"] = cursor.cloned().unwrap_or(Value::Null);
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
    let (data, profile) = checked_pull_request(instance, input, &response.data, false)?;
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
    let query = query(input)?;
    let include_summary = input["includeReviewFeedback"] == true;
    let body = if include_summary {
        ApiBody::GitHubStatus(&query)
    } else {
        ApiBody::Json(&query)
    };
    let mut response = time_read_phase(
        "graphql",
        api_request(
            "github",
            instance,
            "POST",
            "graphql",
            Some(body),
            input["number"].as_u64(),
        ),
    )
    .await
    .map_err(|failure| failure.error)?;
    let (request, profile) =
        checked_pull_request(instance, input, &response.data, include_summary)?;
    response.data = request;
    Ok((response, profile))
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
            path.len() <= 512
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

pub(super) fn summary_only_errors(response: &Value) -> bool {
    response["errors"].as_array().is_some_and(|errors| {
        !errors.is_empty()
            && errors.iter().all(|error| {
                error["path"].as_array().is_some_and(|path| {
                    path.len() >= 3
                        && path[0] == "repository"
                        && path[1] == "pullRequest"
                        && path[2]
                            .as_str()
                            .is_some_and(|field| REVIEW_SUMMARY_FIELDS.contains(&field))
                })
            })
    })
}

fn checked_pull_request(
    instance: &str,
    input: &Value,
    response: &Value,
    include_summary: bool,
) -> Result<(Value, String), AppIpcError> {
    let account = response["data"]["viewer"]["databaseId"]
        .as_u64()
        .ok_or_else(|| invalid("Missing account ID"))?;
    let profile = json!([instance, account.to_string()]).to_string();
    verify_profile(input, &profile)?;
    let partial_summary = include_summary && summary_only_errors(response);
    let mut request = response
        .pointer("/data/repository/pullRequest")
        .filter(|value| value.is_object())
        .filter(|value| value["number"] == input["number"])
        .filter(|_| {
            partial_summary
                || response["errors"].is_null()
                || response["errors"]
                    .as_array()
                    .is_some_and(|errors| errors.is_empty())
        })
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
    if partial_summary {
        let fields = request.as_object_mut().unwrap();
        for field in REVIEW_SUMMARY_FIELDS {
            fields.remove(*field);
        }
        fields.insert("reviewFeedbackSummaryUnavailable".into(), json!(true));
    }
    Ok((request, profile))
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
            checked_pull_request(instance, &input, &response, false).unwrap();
        assert_eq!(status["state"], "OPEN");
        assert_eq!(observed_profile, profile);

        response["data"]["repository"]["databaseId"] = json!(43);
        assert!(checked_pull_request(instance, &input, &response, false).is_err());
        response["data"]["repository"]["databaseId"] = json!(42);
        response["data"]["viewer"]["databaseId"] = json!(8);
        assert_eq!(
            checked_pull_request(instance, &input, &response, false)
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
        assert!(summary_only_errors(&response));
        let (status, _) = checked_pull_request(instance, &input, &response, true).unwrap();
        assert_eq!(status["statusCheckRollup"]["state"], "SUCCESS");
        assert_eq!(status["reviewFeedbackSummaryUnavailable"], true);
        assert!(status.get("reviews").is_none());
        assert!(checked_pull_request(instance, &input, &response, false).is_err());

        response["data"]["repository"]["databaseId"] = json!(43);
        assert!(checked_pull_request(instance, &input, &response, true).is_err());
        response["data"]["repository"]["databaseId"] = json!(42);
        for path in [
            json!(["repository", "pullRequest", "statusCheckRollup"]),
            json!(["viewer", "databaseId"]),
            Value::Null,
        ] {
            response["errors"][0]["path"] = path;
            assert!(!summary_only_errors(&response));
            assert!(checked_pull_request(instance, &input, &response, true).is_err());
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
