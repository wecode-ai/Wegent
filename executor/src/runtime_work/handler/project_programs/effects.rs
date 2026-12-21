//! Resolve a finite set of collaboration effects. The program cannot choose an
//! authenticated destination, HTTP headers, or a model tool configuration.
use super::*;
use reqwest::Method;

type ResultCode<T> = Result<T, &'static str>;
type Request = (Method, String, Option<Value>);

fn segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn data_request(project: &str, params: &Value) -> ResultCode<Request> {
    let path = params["path"].as_str().ok_or("permission")?;
    let base = format!("/api/v1/cloud-projects/{project}/workbenches");
    let body = &params["body"];
    if let Some(id) = path.strip_prefix(&format!("{base}?summary=1&installationId=")) {
        if segment(id) && body.is_null() {
            return Ok((Method::GET, path.to_owned(), None));
        }
    }
    if path
        .strip_prefix(&format!("{base}/"))
        .and_then(|s| s.strip_suffix("/sessions"))
        .is_some_and(segment)
        && body["dataOnly"] == true
        && body.get("issueId").is_none()
    {
        return Ok((
            Method::POST,
            path.to_owned(),
            Some(json!({"dataOnly":true})),
        ));
    }
    let valid = path
        .strip_prefix("/api/v1/workbench-sessions/")
        .and_then(|s| s.strip_suffix("/operations"))
        .is_some_and(segment);
    if valid
        && (body["method"] == "session.close"
            || (matches!(body["method"].as_str(), Some("data.get" | "data.put"))
                && body["params"]["scope"] == "project"))
    {
        return Ok((Method::POST, path.to_owned(), Some(body.clone())));
    }
    Err("permission")
}

fn route(project: &str, method: &str, params: &Value) -> ResultCode<Request> {
    let issue = || -> ResultCode<String> {
        let id = params["id"]
            .as_str()
            .filter(|v| segment(v))
            .ok_or("permission")?;
        Ok(format!("/api/v1/loop-items/{id}"))
    };
    let fields = || json!({"title":params["title"],"description":params["description"],"status":params["status"]});
    match method {
        "project" => Ok((
            Method::GET,
            format!("/api/v1/cloud-projects/{project}"),
            None,
        )),
        "workbench" => data_request(project, params),
        "issue.get" => Ok((Method::GET, issue()?, None)),
        "issue.create" => {
            let mut row = fields();
            row["request_id"] = params["requestId"].clone();
            row["notify_assignee"] = json!(false);
            Ok((
                Method::POST,
                "/api/v1/loop-items".into(),
                Some(json!({"project_id":project, "issue":row})),
            ))
        }
        "issue.update" => {
            let mut row = fields();
            row["version"] = params["version"].clone();
            Ok((Method::PATCH, issue()?, Some(row)))
        }
        _ => Err("permission"),
    }
}

async fn request(link: &ConnectionConfig, (method, path, body): Request) -> ResultCode<Value> {
    static CLIENT: OnceLock<Result<reqwest::Client, reqwest::Error>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
        })
        .as_ref()
        .map_err(|_| "offline")?;
    let url = crate::agents::runtime_capabilities::api_url(&link.backend_url, &path)
        .map_err(|_| "offline")?;
    let mut operation = client
        .request(method, url)
        .bearer_auth(&link.auth_token)
        .timeout(Duration::from_secs(30));
    if let Some(payload) = body {
        operation = operation.json(&payload)
    }
    let mut response = operation.send().await.map_err(|_| "offline")?;
    match response.status().as_u16() {
        200..=299 => {}
        401 => return Err("auth"),
        403 | 404 => return Err("permission"),
        409 | 412 => return Err("conflict"),
        408 | 429 | 500..=599 => return Err("offline"),
        _ => return Err("commit"),
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "offline")? {
        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("limit");
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "invalidOutput")
}

async fn execute(
    runtime: &RuntimeWorkRpcHandler,
    identity: &Identity,
    operation: Value,
) -> ResultCode<Value> {
    let project = operation["projectId"]
        .as_str()
        .filter(|id| valid_project(id))
        .ok_or("permission")?;
    let method = operation["method"].as_str().ok_or("permission")?;
    let params = &operation["params"];
    let link = runtime.require_runtime_connection().map_err(|_| "auth")?;
    if link.authenticated_user_id != Some(identity.user)
        || Identity::resolve(runtime, identity.user)
            .map_err(|_| "auth")?
            .account
            != identity.account
    {
        return Err("auth");
    }
    if matches!(method, "connector.tools" | "connector.call") {
        let slug = params["slug"].as_str().ok_or("permission")?;
        let call = if method == "connector.call" {
            let name = params["name"].as_str().ok_or("permission")?;
            let revision = params["revision"].as_str().ok_or("permission")?;
            if !params["args"].is_object() {
                return Err("arguments");
            }
            Some((revision, json!({"name":name,"arguments":params["args"]})))
        } else {
            None
        };
        return runtime
            .connectors
            .project_request(&link.backend_url, slug, call)
            .await;
    }
    if method == "model" {
        return runtime
            .complete_cloud_text(
                params["model"].clone(),
                params["instruction"].as_str().ok_or("model")?,
                &params["input"],
                "wework-project-program",
                Duration::from_secs(65),
            )
            .await
            .map(Value::String)
            .map_err(|_| "model");
    }
    let value = request(&link, route(project, method, params)?).await?;
    if method.starts_with("issue.")
        && (value["cloud_project_id"] != project || value["can_view_detail"] == false)
    {
        return Err("permission");
    }
    Ok(value)
}

pub(super) async fn run(
    runtime: &RuntimeWorkRpcHandler,
    identity: &Identity,
    operation: Value,
) -> Value {
    match execute(runtime, identity, operation).await {
        Ok(result) => json!({"result":result}),
        Err(error) => json!({"error":error}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn collector_routes_are_project_scoped_and_cannot_forward_arbitrary_actions() {
        let read =
            json!({"path":"/api/v1/cloud-projects/23/workbenches?summary=1&installationId=abc"});
        assert!(data_request("23", &read).is_ok());
        assert!(data_request("24", &read).is_err());
        let mut op = json!({"path":"/api/v1/workbench-sessions/a1/operations",
            "body":{"method":"data.put","params":{"scope":"project"}}});
        assert!(data_request("23", &op).is_ok());
        op["body"]["method"] = json!("connectors.invoke");
        assert!(data_request("23", &op).is_err());
        assert!(route("23", "issue.get", &json!({"id":"../users/me"})).is_err());
        let (_, _, Some(body)) = route(
            "23",
            "issue.create",
            &json!({"notifyAssignee":true, "assignee_user_id":4, "project_id":24}),
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(body["project_id"], "23");
        assert_eq!(body["issue"]["notify_assignee"], false);
        assert!(body["issue"].get("assignee_user_id").is_none());
    }
}
