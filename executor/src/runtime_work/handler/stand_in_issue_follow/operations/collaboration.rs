//! Address a recipient and attach the return channel to the originating work.
//! This never accepts an owner, caller command, private assistant or callback URL.
use super::*;
use crate::runtime_work::handler::stand_in_issue_training::issue_path;
use reqwest::Method;
use serde::Deserialize;
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    intent_key: String,
    message: String,
    user_id: Option<i32>,
    agent: Option<Agent>,
    title: Option<String>,
    issue_id: Option<String>,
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
        if request.intent_key.trim().is_empty()
            || request.intent_key.chars().count() > 128
            || request.message.trim().is_empty()
            || request.message.len() > 32000
            || request.user_id.is_some() == request.agent.is_some()
            || request.user_id.is_some_and(|id| id <= 0)
            || request.title.is_some() == request.issue_id.is_some()
            || request
                .title
                .as_ref()
                .is_some_and(|s| s.trim().is_empty() || s.chars().count() > 255)
            || request
                .issue_id
                .as_ref()
                .is_some_and(|s| s.trim().is_empty() || s.len() > 128)
        {
            return Err(invalid(
                "Choose one recipient and either a new title or the existing Issue",
            ));
        }
        if let Some(agent) = &request.agent {
            if agent.team <= 0
                || agent.instance.trim().is_empty()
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
        let address = self.agent.as_ref().map(|a| (a.team, &a.instance));
        let key = json!([
            owner,
            self.issue_id,
            self.intent_key.trim(),
            self.user_id,
            address
        ]);
        format!("{:x}", Sha256::digest(key.to_string().as_bytes()))[..32].to_owned()
    }

    fn create_body(&self, key: &str) -> Value {
        let mut body = json!({"request_id":key,"title":self.title,"description":self.message});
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
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let (role, _) = self.issue_follow_context(&store, identity, command).await?;
        if identity.work.is_some()
            && (role["collaboration"]["enabled"] != true
                || role["collaboration"]["includeIndependentIssues"] != true)
        {
            return Err(denied(
                "Independent Issues are outside the configured scope",
            ));
        }
        let connection = self.require_runtime_connection()?;
        if self.connected_runtime_user(&connection).await? != identity.user {
            return Err(denied("The connected account changed"));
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
            self.issue_follow_context(&store, identity, command).await?;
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
        let id = if let Some(existing) = &request.issue_id {
            existing.clone()
        } else {
            self.issue_follow_context(&store, identity, command).await?;
            let issue = Self::runtime_http_on(
                &connection,
                Method::POST,
                "/v1/personal-issues",
                Some(&request.create_body(&key)),
            )
            .await?;
            issue["id"]
                .as_str()
                .ok_or_else(|| invalid("Missing Issue receipt"))?
                .to_owned()
        };
        let source = json!({"projectStore":"independent","issueId":id});
        let mut result = json!({"issueId":id,"userId":request.user_id});
        if let Some(agent) = request.agent {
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
            self.issue_follow_context(&store, identity, command).await?;
            let receipt =
                match Self::runtime_http_on(&connection, Method::POST, &path, Some(&body)).await {
                    Ok(value) => value,
                    Err(error) => return Ok(unconfirmed(result, error)),
                };
            let run = receipt["run_id"]
                .as_str()
                .ok_or_else(|| invalid("Missing run receipt"))?;
            let mut target = source_from_args(&source)?;
            target["run"] = json!({"issue_id":id,"team_id":agent.team,"run_id":run});
            target["instance"] = json!(agent.instance);
            result["receipt"] = receipt;
            let follow = self
                .follow_created_issue(&store, identity, command, target)
                .await;
            return Ok(with_tracking(result, follow));
        }
        if request.issue_id.is_none() {
            result["assigned"] = json!(true);
            let follow = self
                .follow_created_issue(&store, identity, command, source_from_args(&source)?)
                .await;
            return Ok(with_tracking(result, follow));
        }
        // Subscribe before posting so even an immediate reply is observed.
        let follow = self
            .issue_follow_operation(identity, "follow_issue", &source, command)
            .await?;
        result["followId"] = follow["follow"]["id"].clone();
        let path = issue_path(&["v1", "personal-issues", &id, "comments"])?;
        let body = json!({"request_id":key,"assistant_generated":true,"body":request.message,"mentioned_user_ids":[request.user_id]});
        self.issue_follow_context(&store, identity, command).await?;
        match Self::runtime_http_on(&connection, Method::POST, &path, Some(&body)).await {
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
        let (role, _) = self.issue_follow_context(store, identity, command).await?;
        // A new Issue is empty before this command. Include replies committed
        // before the create response arrived, including after a lost receipt.
        let spec = json!({"userId":identity.user,"deviceId":self.device_id,"roleId":role["id"],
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

    #[test]
    fn retries_share_a_receipt_but_other_scopes_do_not() {
        let mut args =
            json!({"userId":5,"title":"Review","intentKey":"ticket-5","message":"Review report"});
        let request = Request::parse(&args).unwrap();
        let key = request.receipt(4);
        assert_eq!(request.create_body(&key)["participants"], json!([5]));
        assert_eq!(Request::parse(&args).unwrap().receipt(4), key);
        assert_ne!(request.receipt(3), key);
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
