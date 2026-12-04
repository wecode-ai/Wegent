//! Authenticated cloud inbox operations use the selected Executor's account and device.
use super::*;
use crate::task_runtime::personal_stand_in::{source_provider, stand_in_collection_connection};

const GIT_SUBSCRIPTIONS: &str = "/v1/git-connections/subscriptions";

fn valid_receiver_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub(super) fn is_git_receiver_configuration(path: &str) -> bool {
    path.strip_prefix(GIT_SUBSCRIPTIONS)
        .and_then(|path| path.strip_prefix('/'))
        .and_then(|path| path.strip_suffix("/configuration"))
        .is_some_and(valid_receiver_id)
}

pub(super) enum GitBindingChange {
    Existing(Value),
    Takeover(Value),
    Create(Value),
}

pub(super) struct CheckedGitRepository {
    request: Value,
    repository: Value,
    account_id: Value,
}

#[derive(Default)]
pub(super) struct GitReceiverIndex(
    tokio::sync::OnceCell<Result<Mutex<HashMap<String, Value>>, AppIpcError>>,
);

impl GitReceiverIndex {
    pub(super) async fn load(&self, handler: &RuntimeWorkRpcHandler) -> Result<(), AppIpcError> {
        self.0
            .get_or_init(|| async {
                let result = handler
                    .git_connection_webhook(json!({"operation":"list"}))
                    .await?;
                Ok(Mutex::new(receiver_rows(result)?))
            })
            .await
            .as_ref()
            .map(|_| ())
            .map_err(Clone::clone)
    }

    fn row(&self, id: &Value) -> Option<Value> {
        self.0
            .get()?
            .as_ref()
            .ok()?
            .lock()
            .expect("Git receiver index poisoned")
            .get(id.as_str()?)
            .cloned()
    }

    pub(super) fn record_binding(&self, source: &Value, device: &str) {
        if let (Some(Ok(rows)), Some(id)) = (self.0.get(), source["subscriptionId"].as_str()) {
            if let Some(row) = rows
                .lock()
                .expect("Git receiver index poisoned")
                .get_mut(id)
            {
                row["generation"] = source["generation"].clone();
                row["deviceId"] = json!(device);
            }
        }
    }
}

fn receiver_rows(mut response: Value) -> Result<HashMap<String, Value>, AppIpcError> {
    let invalid = || {
        AppIpcError::new(
            "connection_response_invalid",
            "Invalid Git subscription list",
        )
    };
    let Some(Value::Array(items)) = response.get_mut("items").map(Value::take) else {
        return Err(invalid());
    };
    let mut rows = HashMap::with_capacity(items.len());
    for row in items {
        let id = row["id"]
            .as_str()
            .filter(|id| valid_receiver_id(id))
            .ok_or_else(invalid)?;
        if rows.insert(id.to_owned(), row).is_some() {
            return Err(invalid());
        }
    }
    Ok(rows)
}

pub(super) fn retain_established_receiver_bindings(
    settings: &mut Value,
    previous: &Value,
    transferred_role: Option<&str>,
) {
    let retain = |draft: &mut Value, saved: &Value| {
        for source in draft
            .get_mut("connections")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            if !source_provider(source).starts_with(super::super::git_connections::PACKAGE)
                || !super::super::git_connections::uses_webhook(source)
            {
                continue;
            }
            let Some(existing) = stand_in_collection_connection(saved, source).filter(|existing| {
                existing["id"] == source["id"]
                    && existing["subscriptionId"].is_string()
                    && (existing["subscriptionId"] == source["subscriptionId"]
                        || (source["subscriptionId"].is_null()
                            && source["pendingTakeover"] != true))
            }) else {
                continue;
            };
            for key in [
                "subscriptionId",
                "generation",
                "pendingTakeover",
                "resumePending",
            ] {
                super::personal_stand_in::copy_ordered_source_field(source, existing, key);
            }
        }
    };
    if let Some(primary) = settings
        .get_mut("primary")
        .filter(|_| transferred_role != Some("@primary"))
    {
        retain(primary, &previous["primary"]);
    }
    let previous_roles: std::collections::HashMap<_, _> = previous["roles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|role| Some((role["id"].as_str()?, role)))
        .collect();
    for role in settings["roles"].as_array_mut().into_iter().flatten() {
        if let Some(saved) = role["id"]
            .as_str()
            .filter(|id| Some(*id) != transferred_role)
            .and_then(|id| previous_roles.get(id))
        {
            retain(role, saved);
        }
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn read_connected_git(&self, input: Value) -> Result<Value, AppIpcError> {
        let platform = match input["providerId"].as_str() {
            Some("@wegent/dsh-connection-git/github") => "github",
            Some("@wegent/dsh-connection-git/gitlab") => "gitlab",
            _ => "",
        };
        if input["reviewFeedbackComment"] != true || platform.is_empty() {
            return super::super::git_connections::read(input).await;
        }
        let mut result = super::super::git_connections::read(input.clone()).await?;
        let Some(owner) = self
            .backend_connection_snapshot()?
            .and_then(|connection| connection.authenticated_user_id)
        else {
            return Ok(result);
        };
        let Some(comments) = result["data"].as_array() else {
            return Ok(result);
        };
        let profile = result["profile"].as_str().unwrap_or_default().to_owned();
        let notes: Box<dyn Iterator<Item = &Value>> = if platform == "gitlab" {
            Box::new(
                comments
                    .iter()
                    .flat_map(|discussion| discussion["notes"].as_array().into_iter().flatten()),
            )
        } else {
            Box::new(comments.iter())
        };
        let instance = super::super::git_connections::instance(&input, platform)?;
        let ids: Vec<_> = notes
            .filter_map(|comment| {
                super::super::git_connections::comment_event_id(
                    platform,
                    &instance,
                    input["repository"].as_str().unwrap_or_default(),
                    comment,
                    false,
                )
            })
            .collect();
        if ids.is_empty() {
            return Ok(result);
        }
        let path = self.task_store_path.clone();
        let echoes = tokio::task::spawn_blocking(move || {
            LocalTaskStore::open(path.as_ref())?.git_sent_events(owner, &profile, &ids)
        })
        .await
        .map_err(|_| {
            AppIpcError::new(
                "git_echo_lookup_failed",
                "Git comment receipt lookup failed",
            )
        })?
        .map_err(super::stand_in::settings_error)?;
        result["echoEventIds"] = json!(echoes);
        Ok(result)
    }

    pub(super) async fn bound_git_work_args(
        &self,
        identity: &crate::task_runtime::mcp::StandInMcpIdentity,
        args: Value,
    ) -> Result<Value, AppIpcError> {
        if identity.device != self.device_id || identity.work.is_none() {
            return Err(AppIpcError::new(
                "permission_denied",
                "Source work required",
            ));
        }
        let actor = self
            .local_task_link(&identity.task_id)
            .ok_or_else(|| AppIpcError::new("permission_denied", "Work session unavailable"))?;
        if actor.runtime_handle["origin"]["userId"] != identity.user
            || actor.runtime_handle["executionRequest"]["user_id"].as_i64() != Some(identity.user)
        {
            return Err(AppIpcError::new("permission_denied", "Work owner changed"));
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let bound = crate::task_runtime::mcp::git_connections::bind(&store, identity, args)
            .map_err(|message| AppIpcError::new("permission_denied", message))?;
        if bound["subscriptionId"].is_string() {
            self.git_connection_webhook(json!({"operation":"boundary","subscriptionId":bound["subscriptionId"],"generation":bound["generation"]})).await?;
        }
        Ok(bound)
    }

    pub(super) async fn preflight_git_connections(
        &self,
        settings: &Value,
        previous: &Value,
    ) -> Result<(), AppIpcError> {
        let old = crate::task_runtime::personal_stand_in::stand_in_identities(previous);
        let mut subscriptions: Option<Value> = None;
        for identity in crate::task_runtime::personal_stand_in::stand_in_identities(settings) {
            let before = old.iter().find(|r| r["id"] == identity["id"]);
            for source in identity["connections"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|s| {
                    s["providerId"]
                        .as_str()
                        .is_some_and(|p| p.starts_with(super::super::git_connections::PACKAGE))
                })
            {
                if source["transport"] == "cli"
                    && (source["subscriptionId"].is_string()
                        || source["generation"].is_string()
                        || source["pendingTakeover"] == true)
                {
                    return Err(AppIpcError::new(
                        "git_connection_invalid",
                        "CLI sources cannot include webhook bindings",
                    ));
                }
                let unchanged = before
                    .and_then(|r| {
                        crate::task_runtime::personal_stand_in::stand_in_connection(r, source)
                    })
                    .is_some_and(|old| {
                        old["subscriptionId"] == source["subscriptionId"]
                            && old["generation"] == source["generation"]
                            && old["pendingTakeover"] == source["pendingTakeover"]
                            && old["name"] == source["name"]
                            && old["transport"] == source["transport"]
                    });
                if unchanged {
                    continue;
                }
                let profile: Value =
                    serde_json::from_str(source["profile"].as_str().unwrap_or_default())
                        .map_err(|_| AppIpcError::new("git_account_changed", "Invalid account"))?;
                if source["pendingTakeover"] == true {
                    if subscriptions.is_none() {
                        subscriptions = Some(
                            self.git_connection_webhook(json!({"operation":"list"}))
                                .await?,
                        );
                    }
                    let row = subscriptions.as_ref().unwrap()["items"]
                        .as_array()
                        .and_then(|rows| rows.iter().find(|r| r["id"] == source["subscriptionId"]))
                        .ok_or_else(|| {
                            AppIpcError::new("git_binding_changed", "Subscription unavailable")
                        })?;
                    let platform = super::super::git_connections::provider(source)?;
                    if row["active"] != true
                        || row["source"]["provider"] != platform
                        || row["source"]["repositoryId"] != source["id"]
                        || row["source"]["accountId"] != profile[1]
                        || row["source"]["instance"] != profile[0]
                        || (row["generation"] != source["generation"]
                            && row["deviceId"] != self.device_id)
                    {
                        return Err(AppIpcError::new(
                            "git_binding_changed",
                            "Subscription source or generation changed",
                        ));
                    }
                }
                let repo = source["kind"] == "repository";
                let response=super::super::git_connections::read(json!({"providerId":source["providerId"],"profile":source["profile"],"instance":profile[0],"repository":source["name"],"operation":if repo{"repository"}else{"identity"}})).await?;
                if repo
                    && response["data"]["id"].to_string().trim_matches('"')
                        != source["id"].as_str().unwrap_or_default()
                {
                    return Err(AppIpcError::new(
                        "git_repository_changed",
                        "Repository identity changed",
                    ));
                }
            }
        }
        Ok(())
    }

    pub(super) async fn prepare_git_connection(
        &self,
        source: &mut Value,
    ) -> Result<(), AppIpcError> {
        if source["subscriptionId"].is_string() && source["pendingTakeover"] != true {
            return Ok(());
        }
        let repository = self.read_git_binding_repository(source).await?;
        let receivers = GitReceiverIndex::default();
        if source["pendingTakeover"] == true {
            receivers.load(self).await?;
        }
        let change = self.git_binding_change(source, &repository, &receivers)?;
        self.apply_git_binding_change(source, change).await
    }

    pub(super) async fn read_git_binding_repository(
        &self,
        source: &Value,
    ) -> Result<CheckedGitRepository, AppIpcError> {
        let profile: Value = serde_json::from_str(source["profile"].as_str().unwrap_or(""))
            .map_err(|_| AppIpcError::new("git_connection_invalid", "Invalid Git account"))?;
        let args = json!({"providerId":source["providerId"],"profile":source["profile"],"instance":profile[0],"repository":source["name"],"operation":"repository"});
        let repository = super::super::git_connections::read(args.clone()).await?;
        verify_binding_repository(&repository["data"]["id"], &source["id"])?;
        Ok(CheckedGitRepository {
            request: args,
            repository,
            account_id: profile[1].clone(),
        })
    }

    pub(super) fn git_binding_change(
        &self,
        source: &Value,
        repository: &CheckedGitRepository,
        receivers: &GitReceiverIndex,
    ) -> Result<GitBindingChange, AppIpcError> {
        if source["pendingTakeover"] == true {
            let row = receivers.row(&source["subscriptionId"]).ok_or_else(|| {
                AppIpcError::new("git_binding_changed", "Subscription unavailable")
            })?;
            let repository_id_field = &row["source"]["repositoryId"];
            if !repository_id_field.is_string()
                || repository_id(repository_id_field).is_none()
                || ["accountId", "instance"]
                    .iter()
                    .any(|key| row["source"][*key].as_str().is_none_or(str::is_empty))
            {
                return Err(AppIpcError::new(
                    "connection_response_invalid",
                    "Git subscription identity is missing",
                ));
            }
            if row["source"]["repositoryId"] != source["id"]
                || row["source"]["accountId"] != repository.account_id
                || row["source"]["instance"] != repository.request["instance"]
            {
                return Err(AppIpcError::new(
                    "git_binding_changed",
                    "Subscription source changed",
                ));
            }
            if row["deviceId"] == self.device_id && row["active"] == true {
                Ok(GitBindingChange::Existing(row))
            } else {
                Ok(GitBindingChange::Takeover(
                    json!({"operation":"takeover","subscriptionId":source["subscriptionId"],"generation":source["generation"]}),
                ))
            }
        } else {
            Ok(GitBindingChange::Create(git_receiver_source(
                &repository.request,
                &repository.repository,
            )?))
        }
    }

    pub(super) async fn apply_git_binding_change(
        &self,
        source: &mut Value,
        change: GitBindingChange,
    ) -> Result<(), AppIpcError> {
        let result = match change {
            GitBindingChange::Existing(row) => row,
            GitBindingChange::Takeover(request) => self.git_connection_webhook(request).await?,
            GitBindingChange::Create(source) => self.create_git_receiver(source).await?,
        };
        source["subscriptionId"] = result["id"].clone();
        source["generation"] = result["generation"].clone();
        let fields = source.as_object_mut().unwrap();
        fields.remove("pendingTakeover");
        fields.remove("boundary");
        Ok(())
    }

    pub(super) async fn validate_git_source(&self, source: &Value) -> Result<(), AppIpcError> {
        let provider = source["providerId"].as_str().unwrap_or_default();
        if !provider.starts_with(super::super::git_connections::PACKAGE) {
            return Ok(());
        }
        let profile: Value = serde_json::from_str(source["profile"].as_str().unwrap_or(""))
            .map_err(|_| AppIpcError::new("git_account_changed", "Invalid Git account binding"))?;
        let operation = if source["kind"] == "repository" {
            "repository"
        } else {
            "identity"
        };
        let result=super::super::git_connections::read(json!({"providerId":provider,"profile":source["profile"],"instance":profile[0],"operation":operation,"repository":source["name"]})).await?;
        if source["kind"] == "repository" {
            if result["data"]["id"].to_string().trim_matches('"')
                != source["id"].as_str().unwrap_or_default()
            {
                return Err(AppIpcError::new(
                    "git_repository_changed",
                    "Repository identity changed",
                ));
            }
            if super::super::git_connections::uses_webhook(source) {
                self.git_connection_webhook(json!({"operation":"boundary","subscriptionId":source["subscriptionId"],"generation":source["generation"]})).await?;
            }
        }
        Ok(())
    }
    pub(super) async fn reconcile_git_disconnects(
        &self,
        store: &LocalTaskStore,
        user: i64,
    ) -> Result<(), AppIpcError> {
        let pending = store
            .pending_git_disconnects(user)
            .map_err(super::stand_in::settings_error)?;
        if pending.is_empty() {
            return Ok(());
        }
        let gate = self.task_send_gate(&format!("stand-in-git-settings:{user}"));
        let _guard = gate.lock().await;
        let settings = store
            .personal_stand_in(user, &self.device_id)
            .map_err(super::stand_in::settings_error)?;
        let active: HashSet<String> =
            crate::task_runtime::personal_stand_in::stand_in_identities(&settings)
                .iter()
                .flat_map(|r| r["connections"].as_array().into_iter().flatten())
                .filter_map(|r| r["subscriptionId"].as_str().map(str::to_owned))
                .collect();
        let remote = match self
            .git_connection_webhook(json!({"operation":"list"}))
            .await
        {
            Ok(remote) => remote,
            Err(error) => {
                log_executor_event("Git receiver cleanup deferred", &[("code", error.code)]);
                return Ok(());
            }
        };
        let subscriptions = remote["items"].as_array().ok_or_else(|| {
            AppIpcError::new("git_connection_invalid", "Invalid subscription list")
        })?;
        for row in pending {
            let id = row["subscriptionId"].as_str().unwrap_or_default();
            let still_bound = subscriptions.iter().any(|s| {
                s["id"] == id
                    && s["deviceId"] == self.device_id
                    && s["generation"] == row["generation"]
                    && s["active"] == true
            });
            if active.contains(id) || !still_bound
                || self
                    .git_connection_webhook(json!({"operation":"remove","subscriptionId":id,"generation":row["generation"]}))
                    .await
                    .is_ok()
            {
                store
                    .finish_git_disconnect(row["id"].as_str().unwrap_or_default())
                    .map_err(super::stand_in::settings_error)?;
            }
        }
        Ok(())
    }
    pub(super) async fn git_connection_webhook(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let operation = payload["operation"].as_str().unwrap_or("");
        let base = GIT_SUBSCRIPTIONS;
        if operation == "list" {
            return self.runtime_http(reqwest::Method::GET, base, None).await;
        }
        if operation == "create" {
            let mut read = payload.clone();
            read["operation"] = json!("repository");
            let result = super::super::git_connections::read(read).await?;
            let mut response = self
                .create_git_receiver(git_receiver_source(&payload, &result)?)
                .await?;
            let connection = self.backend_connection_snapshot()?.ok_or_else(|| {
                AppIpcError::new("cloud_unavailable", "Cloud connection unavailable")
            })?;
            response["callbackUrl"] = json!(format!(
                "{}{}",
                connection.backend_url.trim_end_matches('/'),
                response["callbackPath"].as_str().unwrap_or("")
            ));
            return Ok(response);
        }
        let id = payload["subscriptionId"]
            .as_str()
            .filter(|id| valid_receiver_id(id))
            .ok_or_else(|| AppIpcError::new("bad_request", "Invalid subscription ID"))?;
        if matches!(operation, "setup" | "boundary") {
            let mut result = self
                .runtime_http(
                    reqwest::Method::POST,
                    &format!("{base}/{id}/configuration"),
                    Some(&json!({
                        "deviceId":self.device_id,"generation":payload["generation"],
                        "reveal":operation == "setup"
                    })),
                )
                .await?;
            if operation == "boundary" {
                let cursor = if payload["resumePending"] == true {
                    "confirmedSequence"
                } else {
                    "latestSequence"
                };
                return Ok(json!({"partition":result["id"],"sequence":result[cursor]}));
            }
            let connection = self
                .backend_connection_snapshot()?
                .ok_or_else(|| AppIpcError::new("cloud_unavailable", "Cloud unavailable"))?;
            result["callbackUrl"] = json!(format!(
                "{}{}",
                connection.backend_url.trim_end_matches('/'),
                result["callbackPath"].as_str().unwrap_or_default()
            ));
            return Ok(result);
        }
        let mut body = payload.clone();
        body["deviceId"] = json!(self.device_id);
        let (method, path) = match operation {
            "events" => (reqwest::Method::POST, format!("{base}/{id}/events")),
            "ack" => (reqwest::Method::POST, format!("{base}/{id}/ack")),
            "takeover" | "pause" => (reqwest::Method::PUT, format!("{base}/{id}")),
            "remove" => (reqwest::Method::DELETE, format!("{base}/{id}")),
            _ => {
                return Err(AppIpcError::new(
                    "bad_request",
                    "Unsupported subscription operation",
                ))
            }
        };
        self.runtime_http(method, &path, Some(&body)).await
    }

    async fn create_git_receiver(&self, source: Value) -> Result<Value, AppIpcError> {
        self.runtime_http(
            reqwest::Method::POST,
            GIT_SUBSCRIPTIONS,
            Some(&json!({"deviceId":self.device_id,"source":source})),
        )
        .await
    }
}

fn repository_id(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.parse::<u64>().ok())
        .filter(|id| *id > 0)
}

fn verify_binding_repository(actual: &Value, expected: &Value) -> Result<(), AppIpcError> {
    let id = repository_id(actual).ok_or_else(|| {
        AppIpcError::new(
            "connection_response_invalid",
            "Git repository identity is missing",
        )
    })?;
    if expected.as_str() != Some(id.to_string().as_str()) {
        return Err(AppIpcError::new(
            "git_repository_changed",
            "Repository identity changed",
        ));
    }
    Ok(())
}

fn git_receiver_source(payload: &Value, result: &Value) -> Result<Value, AppIpcError> {
    let provider = super::super::git_connections::provider(payload)?;
    let instance = super::super::git_connections::instance(payload, provider)?;
    let profile: Value = serde_json::from_str(result["profile"].as_str().unwrap_or(""))
        .map_err(|_| AppIpcError::new("git_connection_invalid", "Invalid profile"))?;
    let repository = &result["data"];
    let id = repository["id"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| repository["id"].to_string());
    let path = repository["full_name"]
        .as_str()
        .or(repository["path_with_namespace"].as_str())
        .ok_or_else(|| AppIpcError::new("git_connection_invalid", "Missing repository path"))?;
    Ok(
        json!({"provider":provider,"instance":instance,"accountId":profile[1],
        "profile":result["profile"],"repositoryId":id,"repositoryPath":path}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absent_git_identity_is_distinct_from_a_confirmed_repository_change() {
        let expected = json!("42");
        for actual in [Value::Null, json!({}), json!("null"), json!(0)] {
            assert_eq!(
                verify_binding_repository(&actual, &expected)
                    .unwrap_err()
                    .code,
                "connection_response_invalid"
            );
        }
        assert_eq!(
            verify_binding_repository(&json!(43), &expected)
                .unwrap_err()
                .code,
            "git_repository_changed"
        );
        verify_binding_repository(&json!(42), &expected).unwrap();
        verify_binding_repository(&json!("42"), &expected).unwrap();
    }

    #[test]
    fn malformed_receiver_catalog_is_distinct_from_a_confirmed_empty_list() {
        for catalog in [
            json!(false),
            json!({}),
            json!({"items":[{"name":"missing ID"}]}),
            json!({"items":[{"id":"unknown"}]}),
        ] {
            assert_eq!(
                receiver_rows(catalog).unwrap_err().code,
                "connection_response_invalid"
            );
        }
        assert!(receiver_rows(json!({"items":[]})).unwrap().is_empty());
    }
}
