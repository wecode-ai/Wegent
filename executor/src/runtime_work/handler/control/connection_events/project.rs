//! One grant is scoped to the original project, owner, device and exact discovered resource.
use super::*;
use crate::task_runtime::personal_stand_in::{DINGTALK_PROVIDER, EMAIL_PROVIDER};

pub(super) fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "This resource is not authorized for the current project task",
    )
}

pub(super) fn installed(provider: &str) -> bool {
    provider != timer::ID && !is_temporary_provider(provider)
}

fn exact_source(grant: &Value, requested: &Value, send: bool) -> Result<Value, AppIpcError> {
    let mut canonical = grant["source"].clone();
    if !canonical.is_object()
        || grant["id"].as_str().is_none_or(str::is_empty)
        || (send && grant["allowSend"] != true)
    {
        return Err(denied());
    }
    canonical["projectConnectionId"] = grant["id"].clone();
    canonical["allowSend"] = grant["allowSend"].clone();
    if &canonical != requested {
        return Err(denied());
    }
    Ok(grant["source"].clone())
}

impl RuntimeWorkRpcHandler {
    async fn issue_context(
        &self,
        context: &ControlContext,
        query: Option<&Value>,
    ) -> Result<Value, AppIpcError> {
        let origin = &context.request.extra["origin"];
        let device = self.cloud_device_id()?;
        let path = {
            let mut params = url::form_urlencoded::Serializer::new(runtime_task_query(
                &device,
                &context.task_id,
            ));
            params.append_pair("connection_execution", &origin["executionId"].to_string());
            if let Some(query) = query {
                for (name, key) in [
                    ("connection_id", "projectConnectionId"),
                    ("connection_only", "only"),
                    ("connection_provider", "provider_id"),
                    ("connection_after", "cursor"),
                ] {
                    if let Some(v) = query[key].as_str() {
                        params.append_pair(name, v);
                    }
                }
            } else {
                params.append_pair("connection_only", "task");
            }
            format!("/v1/runtime-tasks/project-connections?{}", params.finish())
        };
        let response = self
            .runtime_request(reqwest::Method::GET, &path, None)
            .await?;
        if matches!(
            response.status(),
            reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::NOT_FOUND
        ) {
            return Err(denied());
        }
        let mut value = Self::read_runtime_response(reqwest::Method::GET, &path, response).await?;
        if (value["device_id"] != self.device_id && value["device_id"] != device)
            || value["task_id"] != context.task_id
            || value["loop_item_id"] != origin["loopItemId"]
            || value["cloud_project_id"] != origin["cloudProjectId"]
        {
            return Err(denied());
        }
        if query.is_none() {
            authorize_cloud_context_response(&value)?;
        }
        if query.is_some() {
            let owner = Self::local_connection_user(&self.require_runtime_connection()?)?;
            if value["task_user_id"] != owner || !value["project_connections"].is_object() {
                return Err(denied());
            }
        }
        self.validate_issue_event(context)?;
        Ok(value["project_connections"].take())
    }

    pub(super) async fn authorize_issue_subscription(
        &self,
        context: &ControlContext,
        source: &Value,
        send: bool,
    ) -> Result<Value, AppIpcError> {
        if source["providerId"].as_str().is_some_and(installed) {
            if source["projectConnectionId"]
                .as_str()
                .is_none_or(str::is_empty)
            {
                return Err(denied());
            }
            let grant = self.issue_context(context, Some(source)).await?;
            return exact_source(&grant, source, send);
        }
        if send {
            return Err(denied());
        }
        self.issue_context(context, None).await?;
        Ok(source.clone())
    }

    pub(super) async fn project_resources(
        &self,
        context: &ControlContext,
        args: &Value,
    ) -> Result<Value, AppIpcError> {
        let mut page = self.issue_context(context, Some(args)).await?;
        let query = args["query"].as_str().unwrap_or_default().to_lowercase();
        let items = page["items"].as_array_mut().ok_or_else(denied)?;
        items.retain(|item| {
            item["providerId"] == args["provider_id"]
                && item["kind"] == args["kind"]
                && (query.is_empty()
                    || ["name", "id"].iter().any(|k| {
                        item[k]
                            .as_str()
                            .is_some_and(|v| v.to_lowercase().contains(&query))
                    }))
        });
        Ok(page)
    }

    pub(super) async fn project_catalog(
        &self,
        context: &ControlContext,
        provider: Option<&str>,
        scope: &str,
    ) -> Result<Value, AppIpcError> {
        let mut catalog = if provider.is_some_and(installed) {
            json!({"items":[]})
        } else {
            call_scoped(
                "catalog",
                None,
                json!({"providerId":provider,"catalogSource":"temporary"}),
                Some(scope),
            )
            .await?
        };
        let items = catalog["items"].as_array_mut().ok_or_else(denied)?;
        items.retain(|item| item["id"].as_str().is_some_and(is_temporary_provider));
        if provider.is_none_or(installed) {
            let grants = self
                .issue_context(context, Some(&json!({"only":provider})))
                .await?;
            let allowed = grants["providers"]
                .as_array()
                .ok_or_else(denied)?
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| installed(id))
                .collect::<std::collections::HashSet<_>>();
            if provider.is_some_and(|id| !allowed.contains(id)) {
                return Err(denied());
            }
            if !allowed.is_empty() {
                let mut directory = self
                    .connection_call(
                        "catalog",
                        None,
                        json!({"providerId":provider,"checkAccounts":false}),
                    )
                    .await?;
                for item in directory["items"].as_array_mut().ok_or_else(denied)? {
                    if item["id"].as_str().is_some_and(|id| allowed.contains(id)) {
                        items.push(json!({"id":item["id"],"displayName":item["displayName"],"resourceKinds":item["resourceKinds"],"eventTypes":item["eventTypes"],"availability":{"status":item["availability"]["status"]}}));
                    }
                }
            }
        }
        Ok(catalog)
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn send_project_message(
        &self,
        context: &ControlContext,
        args: &Value,
        link: &RuntimeTaskLink,
    ) -> Result<Value, AppIpcError> {
        if !context.issue_event_call("send_project_message") || !is_codex_runtime(&link.runtime) {
            return Err(denied());
        }
        let mut source = self
            .authorize_issue_subscription(context, &args["source"], true)
            .await?;
        let owner = Self::local_connection_user(&self.require_runtime_connection()?)?;
        let text = args["text"].as_str().ok_or_else(denied)?;
        let key = args["message_key"]
            .as_str()
            .filter(|s| s.len() <= 256)
            .ok_or_else(denied)?;
        let work = json!([
            owner,
            self.device_id,
            context.task_id,
            args["source"]["projectConnectionId"]
        ])
        .to_string();
        source["enabledAfter"] = json!(chrono::Utc::now().to_rfc3339());
        source["policy"] = json!({"automatic":false,"askBeforeAct":true});
        match source["providerId"].as_str() {
            Some(EMAIL_PROVIDER) if source["kind"] == "inbox" => {
                let input = json!({"action":"send_email","messageId":key,"workId":work,
                    "from":source["name"],"to":args["to"],"subject":args["subject"],"text":text,
                    "reply":false,"authorization":"one_time","source":source});
                self.connection_call("executeAction", Some(EMAIL_PROVIDER), input)
                    .await
            }
            Some(DINGTALK_PROVIDER) if args.get("subject").is_none() => {
                let recipient = match source["kind"].as_str() {
                    Some("direct") if args["to"] == source["id"] => source["id"].as_str(),
                    Some("group") => args["to"].as_str(),
                    _ => None,
                }
                .ok_or_else(denied)?
                .to_owned();
                source["inquiryScope"] = json!(true);
                source["inquiryOwner"] = json!(owner);
                self.connection_call("validate", Some(DINGTALK_PROVIDER), source.clone())
                    .await?;
                self.verify_local_stand_in_owner(owner)?;
                let uuid = format!(
                    "{:x}",
                    Sha256::digest(json!([work, key, recipient, text]).to_string())
                );
                let result = crate::runtime_work::dingtalk::send_inquiry(
                    &source,
                    &recipient,
                    text,
                    &uuid[..32],
                )
                .await?;
                if result["success"] != true
                    || !result["result"]["openTaskId"].is_string()
                    || matches!(
                        result["result"]["sendStatus"].as_str(),
                        Some("FAIL" | "FAILED")
                    )
                {
                    return Err(invalid(
                        "DingTalk did not confirm acceptance. Verify before resending.",
                    ));
                }
                Ok(json!({"status":"submitted","taskId":result["result"]["openTaskId"]}))
            }
            _ => Err(denied()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_grant_cannot_be_redirected_or_upgraded() {
        let mut grant = json!({"id":"one","source":{"providerId":"example/chat","kind":"room","id":"a","profile":"work","name":"Work"},"allowSend":false});
        let mut request = grant["source"].clone();
        request["projectConnectionId"] = json!("one");
        request["allowSend"] = json!(false);
        assert_eq!(
            exact_source(&grant, &request, false).unwrap(),
            grant["source"]
        );
        assert!(exact_source(&grant, &request, true).is_err());
        for key in [
            "id",
            "profile",
            "providerId",
            "kind",
            "scope",
            "policy",
            "projectConnectionId",
            "allowSend",
            "boundary",
        ] {
            let mut changed = request.clone();
            changed[key] = json!("other");
            assert!(exact_source(&grant, &changed, false).is_err());
        }
        grant["id"] = json!("replacement");
        assert!(exact_source(&grant, &request, false).is_err());
    }
}
