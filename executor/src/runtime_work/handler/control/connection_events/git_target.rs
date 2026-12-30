//! Parse one Git wait target before testing it against the saved authorization.
use super::*;
use workbench_control::event_arguments::{
    field_name,
    Step::{self, Discover, Subscribe},
};

pub(super) const GITHUB: &str = "@wegent/dsh-connection-git/github";
pub(super) const GITLAB: &str = "@wegent/dsh-connection-git/gitlab";

pub(super) struct GitTarget {
    pub topic: String,
    pub number: u64,
    pub github: bool,
    pub run: bool,
    pub instance: String,
    pub repo: String,
}

impl GitTarget {
    pub fn discovery(args: &Value) -> Result<Self, AppIpcError> {
        if args["kind"] != "repository" {
            return Err(Discover.error("kind", "expected repository"));
        }
        if args.get("cursor").is_some() {
            return Err(Discover.error("cursor", "omit cursor for exact Git discovery"));
        }
        let query: Value = args["query"]
            .as_str()
            .and_then(|s| serde_json::from_str(s).ok())
            .filter(Value::is_object)
            .ok_or_else(|| {
                Discover.error(
                    "query",
                    "expected a serialized JSON object with instance, repository and monitoredObjects",
                )
            })?;
        if let Some(key) = extra(&query, &["instance", "repository", "monitoredObjects"]) {
            return Err(Discover.error(&format!("query.{key}"),
                "remove this field, keep only instance, repository and monitoredObjects. Pass git_wait to subscribe_connection_events"));
        }
        Self::parse(
            Discover,
            &args["provider_id"],
            &query["instance"],
            &query["repository"],
            &query["monitoredObjects"],
            true,
        )
    }

    pub fn source(source: &Value, delegated: bool) -> Result<Self, AppIpcError> {
        if source["kind"] != "repository" {
            return Err(Subscribe.error("source.kind", "expected repository"));
        }
        let profile: Value = source["profile"]
            .as_str()
            .and_then(|s| serde_json::from_str(s).ok())
            .ok_or_else(|| {
                Subscribe.error(
                    "source.profile",
                    "expected the profile string returned by discovery",
                )
            })?;
        Self::parse(
            Subscribe,
            &source["providerId"],
            &profile[0],
            &source["name"],
            &source["monitoredObjects"],
            delegated,
        )
    }

    fn parse(
        step: Step,
        provider: &Value,
        raw: &Value,
        repo: &Value,
        objects: &Value,
        delegated: bool,
    ) -> Result<Self, AppIpcError> {
        let (provider_path, instance_path, repo_path, prefix) = match step {
            Discover => ("provider_id", "query.instance", "query.repository", "query"),
            Subscribe => (
                "source.providerId",
                "source.profile[0]",
                "source.name",
                "source",
            ),
        };
        let github = match provider.as_str() {
            Some(GITHUB) => true,
            Some(GITLAB) => false,
            _ => return Err(step.error(provider_path, "expected the GitHub or GitLab provider ID")),
        };
        let instance = origin(raw, github, delegated).ok_or_else(|| {
            let expected = if github {
                "expected https://github.com without a path or trailing slash"
            } else {
                "expected the GitLab HTTPS origin https://host without credentials, path or trailing slash"
            };
            step.error(instance_path, expected)
        })?;
        let repo = repo
            .as_str()
            .filter(|s| conditions::valid_repository(s, github))
            .ok_or_else(|| {
                step.error(
                    repo_path,
                    if github {
                        "expected owner/repo"
                    } else {
                        "expected group[/subgroup]/repo"
                    },
                )
            })?;
        let (run, number) = monitored_object(step, prefix, objects, github)?;
        let route = match (github, run) {
            (true, true) => "actions/runs",
            (true, false) => "pull",
            (false, true) => "-/pipelines",
            (false, false) => "-/merge_requests",
        };
        Ok(Self {
            topic: format!("{instance}/{repo}/{route}/{number}"),
            number,
            github,
            run,
            instance,
            repo: repo.into(),
        })
    }
}

fn origin(raw: &Value, github: bool, delegated: bool) -> Option<String> {
    let input = raw.as_str()?;
    let url = reqwest::Url::parse(input).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    if delegated
        && (url.scheme() != "https" || input != origin || github != (input == "https://github.com"))
    {
        return None;
    }
    Some(origin)
}

fn extra<'a>(value: &'a Value, allowed: &[&str]) -> Option<&'a str> {
    value
        .as_object()?
        .keys()
        .find(|k| !allowed.contains(&k.as_str()))
        .map(|k| field_name(k))
}

fn monitored_object(
    step: Step,
    prefix: &str,
    objects: &Value,
    github: bool,
) -> Result<(bool, u64), AppIpcError> {
    let path = format!("{prefix}.monitoredObjects");
    let object = objects
        .as_array()
        .filter(|items| items.len() == 1)
        .and_then(|items| items.first())
        .filter(|o| o.is_object())
        .ok_or_else(|| {
            step.error(
                &path,
                "expected an array with one object containing entityKind and number",
            )
        })?;
    if let Some(key) = extra(object, &["entityKind", "number"]) {
        return Err(step.error(
            &format!("{path}[0].{key}"),
            "remove this field and use only entityKind and number",
        ));
    }
    let run_kind = if github { "workflow_run" } else { "pipeline" };
    let run = match object["entityKind"].as_str() {
        Some("change_request") => false,
        Some(kind) if kind == run_kind => true,
        _ => {
            return Err(step.error(
                &format!("{path}[0].entityKind"),
                &format!("expected change_request or {run_kind}"),
            ))
        }
    };
    let number = object["number"]
        .as_u64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        .ok_or_else(|| {
            step.error(
                &format!("{path}[0].number"),
                "expected a positive integer up to 9007199254740991",
            )
        })?;
    Ok((run, number))
}
