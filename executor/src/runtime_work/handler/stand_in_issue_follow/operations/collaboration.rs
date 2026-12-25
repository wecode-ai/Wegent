//! Address a recipient and attach the return channel to the originating work.
//! This never accepts an owner, caller command, private assistant or callback URL.
use super::*;
use crate::runtime_work::handler::stand_in_issue_training::issue_path;
use reqwest::Method;
use serde::Deserialize;
use sha2::{Digest, Sha256};

mod group_assistants;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    intent_key: String,
    message: String,
    #[serde(default)]
    private_root: bool,
    user_id: Option<i32>,
    agent: Option<Agent>,
    title: Option<String>,
    parent_issue_id: Option<String>,
    due_at: Option<String>,
    issue_id: Option<String>,
    assignment_version: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Agent {
    #[serde(rename = "teamId")]
    team: i64,
    #[serde(rename = "instanceId")]
    instance: String,
    device_id: Option<String>,
    device_grant_id: Option<String>,
    model_grant_id: Option<String>,
    model: Option<Value>,
}

impl Request {
    fn parse(args: &Value) -> Result<Self, AppIpcError> {
        let request: Self = serde_json::from_value(args.clone())
            .map_err(|_| invalid("Specify an exact recipient, goal and business intent"))?;
        if args.get("privateRoot").is_some() {
            if !request.private_root
                || ["userId", "agent", "issueId", "parentIssueId"]
                    .iter()
                    .any(|field| args.get(*field).is_some())
            {
                return Err(invalid(
                    "A private root needs a new title and no recipient or parent",
                ));
            }
        } else if request.user_id.is_some() == request.agent.is_some() {
            return Err(invalid("Choose one recipient or set privateRoot to true"));
        }
        if args.get("assignmentVersion").is_some()
            && (request.issue_id.is_none()
                || request.user_id.is_none()
                || request
                    .assignment_version
                    .is_none_or(|version| version <= 0))
        {
            return Err(invalid(
                "An assignment reminder requires issueId, userId and the observed positive version",
            ));
        }
        if request.intent_key.trim().is_empty()
            || request.intent_key.chars().count() > 128
            || request.message.trim().is_empty()
            || request.message.len() > 32000
            || request.user_id.is_some_and(|id| id <= 0)
            || request.title.is_some() == request.issue_id.is_some()
            || (request.issue_id.is_some()
                && (request.parent_issue_id.is_some() || request.due_at.is_some()))
            || request
                .parent_issue_id
                .as_ref()
                .is_some_and(|id| id.trim().is_empty() || id.len() > 64)
            || request
                .due_at
                .as_ref()
                .is_some_and(|date| chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err())
            || request
                .title
                .as_ref()
                .is_some_and(|s| s.trim().is_empty() || s.chars().count() > 255)
            || request
                .issue_id
                .as_ref()
                .is_some_and(|s| s.trim().is_empty() || s.len() > 64)
        {
            return Err(invalid(
                "Use a valid intent, message and either a new title or an existing Issue",
            ));
        }
        if let Some(agent) = &request.agent {
            if agent.team <= 0
                || !receipts::valid_key(&agent.instance)
                || agent.device_id.is_some() == agent.device_grant_id.is_some()
                || agent.model.is_some() == agent.model_grant_id.is_some()
            {
                return Err(invalid(
                    "Confirm the enabled instance and one authorized resource per dimension",
                ));
            }
        }
        Ok(request)
    }

    fn receipt(&self, owner: i64) -> String {
        self.receipt_for(owner, self.issue_id.as_deref())
    }

    fn receipt_for(&self, owner: i64, issue: Option<&str>) -> String {
        // Only a private root can have neither a person nor an agent. Keep
        // the receipt tuple stable for every previously addressed request.
        let address = self.agent.as_ref().map(|a| (a.team, &a.instance));
        // A child belongs to one parent. Once created its own ID is the
        // canonical scope, including when the caller resumes without the parent.
        let parent = self.parent_issue_id.as_deref().filter(|_| issue.is_none());
        let key = json!([
            owner,
            issue,
            parent,
            self.intent_key.trim(),
            self.user_id,
            address
        ]);
        format!("{:x}", Sha256::digest(key.to_string().as_bytes()))[..32].to_owned()
    }

    fn comment_body(&self, key: &str) -> Value {
        let mut body = json!({"request_id":key,"assistant_generated":true,
            "body":self.message,"mentioned_user_ids":[self.user_id]});
        if let Some(version) = self.assignment_version {
            body["assignment_version"] = json!(version);
        }
        body
    }

    fn create_body(&self, key: &str) -> Value {
        let mut body = json!({"request_id":key,"title":self.title,"description":self.message});
        if let Some(parent) = &self.parent_issue_id {
            body["parent_id"] = json!(parent);
        }
        if let Some(date) = &self.due_at {
            body["due_at"] = json!(date);
        }
        if let Some(person) = self.user_id {
            body["participants"] = json!([person]);
            body["assignee_id"] = json!(person);
        }
        if let Some(agent) = &self.agent {
            body["resource_participants"] = json!([{"kind":"agent","id":agent.team}]);
        }
        body
    }
}

fn progress_request(args: &Value) -> Result<(String, Value), AppIpcError> {
    let valid_id = |id: &str| !id.trim().is_empty() && id.len() <= 64;
    let parent = args["parentIssueId"]
        .as_str()
        .filter(|id| valid_id(id))
        .ok_or_else(|| invalid("Specify the original parent Issue ID"))?;
    let ids = args["issueIds"]
        .as_array()
        .filter(|ids| (1..=50).contains(&ids.len()))
        .ok_or_else(|| invalid("Specify 1 to 50 original child Issue IDs"))?;
    let mut seen = BTreeSet::new();
    if args.as_object().is_none_or(|fields| fields.len() != 2)
        || !ids.iter().all(|id| {
            id.as_str()
                .is_some_and(|id| valid_id(id) && seen.insert(id))
        })
    {
        return Err(invalid(
            "Use only parentIssueId and distinct child Issue IDs",
        ));
    }
    let path = issue_path(&["v1", "personal-issues", parent, "progress"])?;
    Ok((path, json!({"issue_ids":ids})))
}

fn directory_request(args: &Value) -> Result<(String, Option<&str>), AppIpcError> {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    match (
        args["query"].as_str(),
        args["teamId"].as_i64(),
        args["agentName"].as_str(),
    ) {
        (Some(name), None, None) if !name.trim().is_empty() && name.len() <= 128 => {
            query
                .append_pair("q", name.trim())
                .append_pair("limit", "8")
                .append_pair("exact", "true");
            Ok((
                format!("/users/search?{}", query.finish()),
                Some(name.trim()),
            ))
        }
        (None, Some(team), None) if team > 0 => {
            Ok((format!("/v1/collaboration-agents/{team}/instance"), None))
        }
        (None, None, Some(name)) if !name.trim().is_empty() && name.chars().count() <= 100 => {
            query.append_pair("name", name.trim());
            if let Some(namespace) = args["namespace"].as_str() {
                query.append_pair("namespace", namespace);
            }
            if let Some(owner) = args["ownerId"].as_i64() {
                query.append_pair("owner_id", &owner.to_string());
            }
            Ok((
                format!("/v1/collaboration-agents/instances?{}", query.finish()),
                None,
            ))
        }
        _ => Err(invalid("Choose an account, an agent name or a Team ID")),
    }
}

impl RuntimeWorkRpcHandler {
    // Reuse the role loaded for this command at each authorization boundary.
    // A connection can stay active while independent Issue access is revoked.
    async fn collaboration_context(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let (role, _) = self.issue_follow_context(store, identity, command).await?;
        if identity.work.is_some()
            && (role["collaboration"]["enabled"] != true
                || role["collaboration"]["includeIndependentIssues"] != true)
        {
            return Err(denied(
                "Independent Issues are outside the configured scope",
            ));
        }
        Ok(role)
    }

    pub(in crate::runtime_work::handler) async fn collaboration_operation(
        &self,
        identity: &StandInMcpIdentity,
        name: &str,
        args: &Value,
        command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        if command.is_none() || identity.project.is_some() || identity.readonly_worker {
            return Err(denied(
                "This conversation cannot initiate independent collaboration",
            ));
        }
        let connection = self.require_runtime_connection()?;
        if self.connected_runtime_user(&connection).await? != identity.user {
            return Err(denied("The connected account changed"));
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        if matches!(name, "find_group_assistants" | "request_assistant_evidence") {
            self.require_group_owner_chat(&store, identity, command, &connection)
                .await?;
            let result = group_assistants::read(&connection, name, args).await?;
            self.require_group_owner_chat(&store, identity, command, &connection)
                .await?;
            return Ok(result);
        }
        self.collaboration_context(&store, identity, command)
            .await?;
        if name == "get_collaboration_progress" {
            let (path, body) = progress_request(args)?;
            let progress =
                Self::runtime_http_on(&connection, Method::POST, &path, Some(&body)).await?;
            self.collaboration_context(&store, identity, command)
                .await?;
            if progress["parent_id"] != args["parentIssueId"] || !progress["items"].is_array() {
                return Err(invalid("Missing or mismatched collaboration progress"));
            }
            return Ok(progress);
        }
        if name == "find_collaborators" {
            let (path, person) = directory_request(args)?;
            let raw = Self::runtime_http_on(&connection, Method::GET, &path, None).await?;
            let result = if let Some(account) = person {
                let users = raw["users"]
                    .as_array()
                    .ok_or_else(|| invalid("User directory unavailable"))?;
                let people = users
                    .iter()
                    .take(8)
                    .filter(|u| u["user_name"].as_str().is_some_and(|n| n == account))
                    .map(|u| json!({"userId":u["id"],"name":u["user_name"]}))
                    .collect::<Vec<_>>();
                json!({"people":people})
            } else {
                raw
            };
            self.collaboration_context(&store, identity, command)
                .await?;
            return Ok(result);
        }
        if identity.ask_before_act {
            return Err(denied(
                "This action requires owner review. Use the reviewed Issue flow",
            ));
        }
        let request = Request::parse(args)?;
        let key = request.receipt(identity.user);
        if let Some(agent) = &request.agent {
            let active = Self::runtime_http_on(
                &connection,
                Method::GET,
                &format!("/v1/collaboration-agents/{}/instance", agent.team),
                None,
            )
            .await?;
            if active["instance_id"] != agent.instance {
                return Err(denied("The selected instance is no longer active"));
            }
        }
        let mut assignment = Value::Null;
        let id = if let Some(existing) = &request.issue_id {
            existing.clone()
        } else {
            if request.agent.is_some() {
                // The instance lookup above crossed another network boundary.
                self.collaboration_context(&store, identity, command)
                    .await?;
            }
            let issue = Self::runtime_http_on(
                &connection,
                Method::POST,
                "/v1/personal-issues",
                Some(&request.create_body(&key)),
            )
            .await?;
            let id = issue["id"]
                .as_str()
                .ok_or_else(|| invalid("Missing Issue receipt"))?;
            if request.private_root {
                self.collaboration_context(&store, identity, command)
                    .await?;
                return Ok(json!({"issueId":id,"privateRoot":true}));
            }
            if request
                .user_id
                .is_some_and(|user| issue["assignee_id"] != user)
            {
                return Err(denied(
                    "The original Issue was reassigned. Review its current owner.",
                ));
            }
            assignment = issue["metadata"]["assignment_id"].clone();
            id.to_owned()
        };
        let source = json!({"projectStore":"independent","issueId":id});
        let mut result = json!({"issueId":id,"userId":request.user_id});
        if let Some(agent) = &request.agent {
            // A retry after an uncertain POST already knows the canonical Issue.
            let key = request.receipt_for(identity.user, Some(&id));
            let path = issue_path(&[
                "v1",
                "personal-issues",
                &id,
                "agents",
                &agent.team.to_string(),
                "runs",
            ])?;
            let body = json!({"request_id":key,"instance_id":agent.instance,"message":request.message,
                "device_id":agent.device_id,"model":agent.model,"model_grant_id":agent.model_grant_id,
                "device_grant_id":agent.device_grant_id});
            let mut target = source_from_args(&source)?;
            target["run"] = json!({"issue_id":id,"team_id":agent.team,"request_id":key,"instance_id":agent.instance});
            target["instance"] = json!(agent.instance);
            let follow = self
                .follow_created_issue(&store, identity, command, target)
                .await?;
            result["followId"] = follow["follow"]["id"].clone();
            self.collaboration_context(&store, identity, command)
                .await?;
            match Self::runtime_http_on(&connection, Method::POST, &path, Some(&body)).await {
                Ok(receipt) => result["receipt"] = receipt,
                Err(error) => return Ok(unconfirmed(result, error)),
            }
            return Ok(result);
        }
        if request.issue_id.is_none() {
            result["assigned"] = json!(true);
            let mut target = source_from_args(&source)?;
            target["assignmentId"] = assignment;
            target["recipient"] = json!(request.user_id);
            let follow = self
                .follow_created_issue(&store, identity, command, target)
                .await;
            return Ok(with_tracking(result, follow));
        }
        // Subscribe before posting so even an immediate reply is observed.
        let follow = self
            .issue_follow_operation(identity, "follow_issue", &source, command)
            .await?;
        result["followId"] = follow["follow"]["id"].clone();
        let path = issue_path(&["v1", "personal-issues", &id, "comments"])?;
        let body = request.comment_body(&key);
        self.collaboration_context(&store, identity, command)
            .await?;
        let response =
            match Self::runtime_request_on(&connection, Method::POST, &path, Some(&body)).await {
                Ok(response) => response,
                Err(error) => return Ok(unconfirmed(result, error)),
            };
        if response.status() == reqwest::StatusCode::CONFLICT {
            result["error"] = json!("collaboration_conflict");
            result["next"] = json!("Check the original intent and current Issue progress. Do not resend a stale reminder or omit its version.");
            return Ok(result);
        }
        match Self::read_runtime_response(Method::POST, &path, response).await {
            Ok(receipt) => result["receipt"] = receipt,
            Err(error) => return Ok(unconfirmed(result, error)),
        }
        Ok(result)
    }

    async fn follow_created_issue(
        &self,
        store: &LocalTaskStore,
        identity: &StandInMcpIdentity,
        command: Option<&str>,
        source: Value,
    ) -> Result<Value, AppIpcError> {
        let role = self.collaboration_context(store, identity, command).await?;
        // A new Issue is empty before this command. Include replies committed
        // before the create response arrived, including after a lost receipt.
        let mut source = source;
        let assignment = source
            .as_object_mut()
            .and_then(|obj| obj.remove("assignmentId"));
        let recipient = source
            .as_object_mut()
            .and_then(|obj| obj.remove("recipient"));
        let spec = json!({"recipient":recipient,"assignmentId":assignment,"userId":identity.user,"deviceId":self.device_id,"roleId":role["id"],
            "taskId":identity.task_id,"scope":"explicit","source":source,
            "activation":chrono::Utc::now().to_rfc3339(),"cursor":0,"managed":true});
        let id = LocalTaskStore::issue_comment_subscription_id(&spec);
        if let Some(prior) = store
            .issue_comment_subscription(&id)
            .map_err(settings_error)?
        {
            if prior["status"] != "active" {
                return Err(denied("This follow already ended"));
            }
            return Ok(json!({"follow":prior}));
        }
        let follow = store
            .register_issue_comment_subscription(&spec)
            .map_err(settings_error)?;
        Ok(json!({"follow":follow}))
    }
}

fn unconfirmed(mut result: Value, error: AppIpcError) -> Value {
    result["error"] = json!(error.code);
    result["next"] =
        json!("Delivery unconfirmed. Reconcile the original Issue and intent before retrying.");
    result
}

fn with_tracking(mut result: Value, follow: Result<Value, AppIpcError>) -> Value {
    match follow {
        Ok(value) => result["followId"] = value["follow"]["id"].clone(),
        Err(error) => {
            result["tracking"] = json!(false);
            result["reason"] = json!(error.code);
            result["next"] =
                json!("Check the existing Issue before proceeding. Do not recreate it.");
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn handler() -> (tempfile::TempDir, RuntimeWorkRpcHandler) {
        let root = tempfile::tempdir().unwrap();
        let mut handler = {
            let _guard = crate::test_env::lock();
            let _home = crate::runtime_work::handler::tests::ScalarEnv::set(
                "WEGENT_EXECUTOR_HOME",
                root.path().to_str().unwrap(),
            );
            RuntimeWorkRpcHandler::new("mac", "unused")
        };
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        (root, handler)
    }

    #[tokio::test]
    async fn independent_scope_revoked_during_request_withholds_progress_and_root_receipt() {
        use axum::{routing::post, Json, Router};
        let (_root, handler) = handler();
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        handler.upsert_local_task(RuntimeTaskLink {
            local_task_id: "reports".into(),
            runtime_handle: json!({
                "origin":{"type":"stand_in_task","initiatedBy":"stand_in","userId":7},
                "executionRequest":{"user_id":7,"runtime_command_id":"turn"}
            }),
            ..Default::default()
        });
        let identity = StandInMcpIdentity {
            task_id: "reports".into(),
            user: 7,
            device: "mac".into(),
            role: None,
            work: Some("work".into()),
            ask_before_act: false,
            coordinator_batch: None,
            project: None,
            review: false,
            memory_review: false,
            readonly_worker: false,
        };
        let revoke = |field: &'static str, response: Value| {
            let path = handler.task_store_path.clone();
            post(move || async move {
                let store = LocalTaskStore::open(path.as_ref()).unwrap();
                let mut settings = store.personal_stand_in(7, "mac").unwrap();
                settings["primary"]["collaboration"][field] = json!(false);
                store.save_personal_stand_in(7, "mac", settings).unwrap();
                Json(response)
            })
        };
        let router = Router::new()
            .route("/api/v1/personal-issues/quarter/progress", revoke("includeIndependentIssues",
                json!({"parent_id":"quarter","requested":1,"completed":0,"unavailable":1,"items":[]})))
            .route("/api/v1/personal-issues", revoke("enabled",json!({"id":"quarter"})));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: format!("http://{}", listener.local_addr().unwrap()),
            auth_token: "test".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        for (name, args, revoked) in [
            (
                "get_collaboration_progress",
                json!({"parentIssueId":"quarter","issueIds":["a"]}),
                "includeIndependentIssues",
            ),
            (
                "collaborate",
                json!({"intentKey":"reports","message":"Collect","privateRoot":true,"title":"Reports"}),
                "enabled",
            ),
        ] {
            let mut settings = store.personal_stand_in(7, "mac").unwrap();
            settings["primary"] = json!({"enabled":true,"prompt":"","preferences":"",
                "collaboration":{"enabled":true,"includeIndependentIssues":true,"allProjects":false,
                "projects":[],"excludedProjects":[],"tags":[],"policy":{"automatic":true,"askBeforeAct":false}}});
            store.save_personal_stand_in(7, "mac", settings).unwrap();
            let error = handler
                .collaboration_operation(&identity, name, &args, Some("turn"))
                .await
                .unwrap_err();
            assert_eq!(error.code, "permission_denied", "{name}: {}", error.message);
            assert_eq!(
                store.personal_stand_in(7, "mac").unwrap()["primary"]["collaboration"][revoked],
                false
            );
        }
        server.abort();
    }

    #[test]
    fn private_root_never_addresses_a_recipient_or_an_existing_issue() {
        let args = json!({"intentKey":"reports","privateRoot":true,"title":"Quarterly review",
            "message":"Collect the reports","dueAt":"2027-01-05"});
        let root = Request::parse(&args).unwrap();
        let key = root.receipt(4);
        assert_eq!(Request::parse(&args).unwrap().receipt(4), key);
        assert_ne!(root.receipt(5), key);
        assert_eq!(
            root.create_body(&key),
            json!({"request_id":key,"title":"Quarterly review",
            "description":"Collect the reports","due_at":"2027-01-05"})
        );
        for (field, value) in [
            ("userId", json!(4)),
            (
                "agent",
                json!({"teamId":7,"instanceId":"s","model_grant_id":"m","device_grant_id":"d"}),
            ),
            ("issueId", json!("existing")),
            ("parentIssueId", json!("parent")),
        ] {
            let mut mixed = args.clone();
            mixed[field] = value;
            assert!(Request::parse(&mixed).is_err(), "{field}");
        }
        let mut recipient = args;
        recipient.as_object_mut().unwrap().remove("privateRoot");
        assert!(Request::parse(&recipient).is_err());
        recipient["userId"] = json!(4);
        assert_ne!(Request::parse(&recipient).unwrap().receipt(4), key);
    }

    #[test]
    fn progress_requires_one_bounded_batch_of_distinct_children() {
        let mut args = json!({"parentIssueId":"quarter","issueIds":["a","b"]});
        let (path, body) = progress_request(&args).unwrap();
        assert_eq!(path, "/v1/personal-issues/quarter/progress");
        assert_eq!(body, json!({"issue_ids":["a","b"]}));
        args["parentIssueId"] = json!("..");
        assert!(progress_request(&args).is_err());
        args["parentIssueId"] = json!("quarter");
        for ids in [json!([]), json!(["a", "a"]), json!([" "]), json!([9])] {
            args["issueIds"] = ids;
            assert!(progress_request(&args).is_err());
        }
        let mut ids = (0..50).map(|i| i.to_string()).collect::<Vec<_>>();
        args["issueIds"] = json!(ids);
        assert!(progress_request(&args).is_ok());
        ids.push("extra".to_string());
        args["issueIds"] = json!(ids);
        assert!(progress_request(&args).is_err());
    }

    #[test]
    fn a_retry_with_the_returned_issue_uses_the_same_instance_receipt() {
        let mut args = json!({"title":"Review","agent":{"teamId":7,"instanceId":"service",
            "model_grant_id":"m","device_grant_id":"d"},"intentKey":"f17","message":"reproduce"});
        let first = Request::parse(&args).unwrap();
        args.as_object_mut().unwrap().remove("title");
        args["issueId"] = json!("issue");
        let retry = Request::parse(&args).unwrap();
        assert_eq!(first.receipt_for(5, Some("issue")), retry.receipt(5));
        assert_ne!(first.receipt(5), retry.receipt(5));
    }

    #[test]
    fn assignment_reminders_bind_an_existing_person_and_preserve_the_intent_on_refresh() {
        let mut args =
            json!({"issueId":"work","userId":5,"intentKey":"check","message":"Any news?"});
        let discussion = Request::parse(&args).unwrap();
        let key = discussion.receipt(4);
        assert!(discussion
            .comment_body(&key)
            .get("assignment_version")
            .is_none());
        for version in [Value::Null, json!(0), json!(-1)] {
            args["assignmentVersion"] = version;
            assert!(Request::parse(&args).is_err());
        }
        for version in [1, 2] {
            args["assignmentVersion"] = json!(version);
            let reminder = Request::parse(&args).unwrap();
            assert_eq!(reminder.receipt(4), key);
            assert_eq!(reminder.comment_body(&key)["assignment_version"], version);
        }
        args.as_object_mut().unwrap().remove("issueId");
        args["title"] = json!("New work");
        assert!(Request::parse(&args).is_err());
    }

    #[test]
    fn retries_share_a_receipt_but_other_scopes_do_not() {
        let mut args =
            json!({"userId":5,"title":"Review","intentKey":"ticket-5","message":"Review report"});
        let request = Request::parse(&args).unwrap();
        let key = request.receipt(4);
        assert_eq!(request.create_body(&key)["participants"], json!([5]));
        assert_eq!(Request::parse(&args).unwrap().receipt(4), key);
        assert_ne!(request.receipt(3), key);
        let mut child = args.clone();
        child["parentIssueId"] = json!("quarter");
        child["dueAt"] = json!("2027-01-05");
        let scoped = Request::parse(&child).unwrap();
        assert_ne!(scoped.receipt(4), key);
        let body = scoped.create_body(&scoped.receipt(4));
        assert_eq!(body["parent_id"], "quarter");
        assert_eq!(body["participants"], json!([5]));
        assert_eq!(body["due_at"], "2027-01-05");
        child.as_object_mut().unwrap().remove("title");
        child["issueId"] = json!("another");
        assert!(Request::parse(&child).is_err());
        args["userId"] = json!(6);
        assert_ne!(Request::parse(&args).unwrap().receipt(4), key);
        args["issueId"] = json!("issue");
        assert!(Request::parse(&args).is_err());
        args.as_object_mut().unwrap().remove("title");
        assert_ne!(Request::parse(&args).unwrap().receipt(4), key);
        args["assistantId"] = json!("private");
        assert!(Request::parse(&args).is_err());
    }
}
