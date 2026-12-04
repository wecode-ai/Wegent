//! Personal settings are owned by the selected Executor, independent of project membership.
use super::stand_in::settings_error;
use super::*;
use crate::task_runtime::personal_stand_in::{
    collaboration_scope_tags, ordered_boundary_position, project_role, role_project_matches,
    role_receives_participating_issues, source_provider, source_uses_ordered_boundary,
    stand_in_identities, IssueIntakeTrigger, VerifiedPersonalSettings,
};

fn inactive_settings_keep_grants(payload: &Value, previous: &Value) -> bool {
    let settings = &payload["settings"];
    if previous["lifecycle"]["status"].is_null()
        || settings["version"] != previous["version"]
        || settings["executionDeviceId"] != previous["executionDeviceId"]
        || payload.get("deleteRoleId").is_some()
        || payload.get("transferRoleId").is_some()
        || payload.get("ownedTeam").is_some()
        || payload.get("copyTeamRoleId").is_some()
    {
        return false;
    }
    let same_grants = |before: &Value, after: &Value| {
        before["executionDeviceId"] == after["executionDeviceId"]
            && before["connections"] == after["connections"]
    };
    let Some((before, after)) = previous["roles"]
        .as_array()
        .zip(settings["roles"].as_array())
    else {
        return false;
    };
    if before.len() != after.len() || !same_grants(&previous["primary"], &settings["primary"]) {
        return false;
    }
    let mut roles: std::collections::HashMap<_, _> = before
        .iter()
        .filter_map(|role| Some((role["id"].as_str()?, role)))
        .collect();
    after.iter().all(|role| {
        role["id"]
            .as_str()
            .and_then(|id| roles.remove(id))
            .is_some_and(|before| same_grants(before, role))
    })
}

pub(super) fn issue_role_config(
    role: &Value,
    user: i64,
    project: &str,
    kind: &str,
    participant: bool,
    trigger: Option<IssueIntakeTrigger>,
) -> Option<Value> {
    let allows = |scope| trigger.is_none_or(|trigger| trigger.matches(role, scope));
    let project_matches = role_project_matches(role, project, kind) && allows("projectTrigger");
    let participation = participant
        && role_receives_participating_issues(role)
        && allows("participatingTrigger")
        && role["participatingIssuesEnabledAfter"].is_string();
    if !project_matches && !participation {
        return None;
    }
    let mut config = project_role(role, user, project, kind);
    let boundary = |scope: &str, base: &'_ Value| {
        let added =
            trigger.and_then(|event| role["issueTriggerBoundaries"][scope][event.key()].as_str());
        base.as_str()
            .into_iter()
            .chain(added)
            .max()
            .map(str::to_owned)
    };
    let project_since = project_matches
        .then(|| boundary("projectTrigger", &config["enabledAfter"]))
        .flatten();
    let participation_since = participation
        .then(|| {
            boundary(
                "participatingTrigger",
                &role["participatingIssuesEnabledAfter"],
            )
        })
        .flatten();
    if role["collaboration"]["tagFilters"].is_object()
        || role["collaboration"]["projectTagFilters"].is_array()
    {
        let scopes = [
            (project_matches, &config["tags"], &project_since),
            (
                participation,
                collaboration_scope_tags(role, "participating"),
                &participation_since,
            ),
        ]
        .into_iter()
        .filter(|(matched, _, _)| *matched)
        .map(|(_, tags, enabled_after)| json!({"tags": tags, "enabledAfter": enabled_after}))
        .collect::<Vec<_>>();
        config["issueScopeTags"] = json!(scopes);
    }
    if let Some(since) = project_since.into_iter().chain(participation_since).min() {
        config["enabledAfter"] = json!(since);
    }
    Some(config)
}

pub(super) fn role_has_automatic_collaboration(role: &Value) -> bool {
    role["collaboration"]["policy"]["automatic"] != false
        || role["collaboration"]["projectPolicies"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["policy"]["automatic"] != false))
}

fn cloud_account_primary_device(account: &Value) -> Option<&str> {
    account["definitions"]
        .as_array()?
        .iter()
        .find(|definition| definition["roleId"] == "@primary")
        .and_then(|definition| {
            definition["bot"]["spec"]["execution_policy"]["environment_id"].as_str()
        })
        .map(str::trim)
        .filter(|device| !device.is_empty())
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn cloud_assistant_account(&self) -> Result<Option<Value>, AppIpcError> {
        let response = self
            .runtime_request(reqwest::Method::GET, "/v1/personal-assistant", None)
            .await?;
        if matches!(response.status().as_u16(), 404 | 405) {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(AppIpcError::new(
                "cloud_request_failed",
                format!(
                    "Personal assistant account lookup returned {}",
                    response.status()
                ),
            ));
        }
        let body: Value = response
            .json()
            .await
            .map_err(|error| AppIpcError::new("cloud_response_invalid", error.to_string()))?;
        Ok(body["assistant"]
            .is_object()
            .then(|| body["assistant"].clone()))
    }

    pub(super) fn cloud_account_has_stop_intent_here(&self, account: &Value) -> bool {
        account["stopIntents"].as_array().is_some_and(|intents| {
            intents.iter().any(|intent| {
                intent["deviceId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|device| !device.is_empty())
                    .is_some_and(|device| self.stand_in_device_runs_here(device))
            })
        })
    }

    pub(super) fn cloud_account_authorizes_role(&self, account: &Value, role: &Value) -> bool {
        if self.cloud_account_has_stop_intent_here(account) {
            return false;
        }
        let role_id = role["id"].as_str().unwrap_or_default();
        if role_id != "@primary"
            && account["retiredRoleIds"]
                .as_array()
                .is_some_and(|retired| retired.iter().any(|id| id == role_id))
        {
            return false;
        }
        let primary_device = cloud_account_primary_device(account);
        if role_id == "@primary" {
            return primary_device.is_none_or(|device| self.stand_in_device_runs_here(device));
        }
        let Some(definition) = account["definitions"]
            .as_array()
            .and_then(|definitions| definitions.iter().find(|entry| entry["roleId"] == role_id))
        else {
            // Non-retired secondary roles absent from cloud definitions are device-owned;
            // their local executionDeviceId governs placement.
            return true;
        };
        let configured_device = definition["bot"]["spec"]["execution_policy"]["environment_id"]
            .as_str()
            .map(str::trim)
            .filter(|device| !device.is_empty())
            .or(primary_device);
        configured_device.is_none_or(|device| self.stand_in_device_runs_here(device))
    }

    pub(super) fn has_local_cloud_stand_in_issue_task(
        &self,
        user: Option<i64>,
        role_id: &str,
        issue: Option<(&str, &str)>,
    ) -> bool {
        !role_id.is_empty()
            && self.store.any_unarchived_task(|task| {
                let origin = &task.runtime_handle["origin"];
                origin["initiatedBy"] == "stand_in"
                    && origin["type"] == "issue_dispatch"
                    && origin["projectStore"] == "cloud"
                    && origin["standInId"] == role_id
                    && user.is_none_or(|id| origin["userId"] == id)
                    && issue.is_none_or(|(project, item)| {
                        origin["cloudProjectId"] == project && origin["loopItemId"] == item
                    })
            })
    }

    pub(super) fn cloud_account_allows_existing_issue_continuation(
        &self,
        account: &Value,
        user: i64,
        role: &Value,
        issue: Option<(&str, &str)>,
    ) -> bool {
        if self.cloud_account_has_stop_intent_here(account) {
            return false;
        }
        let role_id = role["id"].as_str().unwrap_or_default();
        if role_id.is_empty() || role_id == "@primary" {
            return false;
        }
        let retired = account["retiredRoleIds"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == role_id));
        !retired && self.has_local_cloud_stand_in_issue_task(Some(user), role_id, issue)
    }

    pub(super) fn cloud_account_has_any_role_here(&self, account: &Value) -> bool {
        if self.cloud_account_has_stop_intent_here(account) {
            return false;
        }
        let primary_device = cloud_account_primary_device(account);
        let retired = account["retiredRoleIds"].as_array();
        account["definitions"]
            .as_array()
            .is_some_and(|definitions| {
                definitions.iter().any(|definition| {
                    let role_id = definition["roleId"].as_str().unwrap_or_default();
                    if role_id != "@primary"
                        && retired.is_some_and(|rows| rows.iter().any(|id| id == role_id))
                    {
                        return false;
                    }
                    let device = definition["bot"]["spec"]["execution_policy"]["environment_id"]
                        .as_str()
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .or(primary_device);
                    device.is_none_or(|id| self.stand_in_device_runs_here(id))
                })
            })
    }

    pub(super) async fn issue_intake_roles(
        &self,
        roles: &[Value],
        user: i64,
        project: &str,
        kind: &str,
        issue_id: &str,
        trigger: Option<IssueIntakeTrigger>,
    ) -> Result<Vec<Value>, AppIpcError> {
        let participant = if roles.iter().any(|role| {
            role_receives_participating_issues(role)
                && trigger.is_none_or(|event| event.matches(role, "participatingTrigger"))
        }) {
            if kind == "local" {
                let store =
                    LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
                store
                    .participating_issue_ids(project, &[0, user])
                    .map_err(settings_error)?
                    .contains(issue_id)
            } else {
                self.verify_runtime_user(&json!({"userId":user})).await?;
                let members = self
                    .runtime_http(
                        reqwest::Method::GET,
                        &format!("/v1/loop-items/{issue_id}/collaborators"),
                        None,
                    )
                    .await?;
                members
                    .as_array()
                    .ok_or_else(|| {
                        AppIpcError::new(
                            "cloud_response_invalid",
                            "Issue participants are not a list",
                        )
                    })?
                    .iter()
                    .any(|row| row["user_id"] == user)
            }
        } else {
            false
        };
        Ok(roles
            .iter()
            .filter_map(|role| issue_role_config(role, user, project, kind, participant, trigger))
            .collect())
    }

    pub(super) async fn cloud_issue_intake_configs(
        &self,
        settings: &[Value],
        user: i64,
        project: &str,
        issue_id: &str,
        trigger: IssueIntakeTrigger,
    ) -> Result<Vec<Value>, AppIpcError> {
        let account = self.cloud_assistant_account().await?;
        self.cloud_issue_intake_configs_with_account(
            settings,
            user,
            project,
            issue_id,
            trigger,
            account.as_ref(),
        )
        .await
    }

    pub(super) async fn cloud_issue_intake_configs_with_account(
        &self,
        settings: &[Value],
        user: i64,
        project: &str,
        issue_id: &str,
        trigger: IssueIntakeTrigger,
        account: Option<&Value>,
    ) -> Result<Vec<Value>, AppIpcError> {
        let roles = settings
            .iter()
            .filter(|settings| {
                settings["userId"] == user
                    && settings["executionDeviceId"] == self.device_id
                    && settings["lifecycle"]["status"].is_null()
            })
            .flat_map(stand_in_identities)
            .filter(|role| {
                account.is_none_or(|account| {
                    self.cloud_account_authorizes_role(account, role)
                        || self.cloud_account_allows_existing_issue_continuation(
                            account,
                            user,
                            role,
                            Some((project, issue_id)),
                        )
                })
            })
            .collect::<Vec<_>>();
        self.issue_intake_roles(&roles, user, project, "cloud", issue_id, Some(trigger))
            .await
    }

    pub(super) async fn personal_stand_in_projects(
        &self,
        user_id: i64,
        include_disabled: bool,
    ) -> Result<Vec<Value>, AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let personal: Vec<Value> = store
            .all_personal_stand_ins(&self.device_id)
            .map_err(settings_error)?
            .into_iter()
            .filter(|settings| {
                settings["userId"] == user_id
                    && settings["executionDeviceId"] == self.device_id
                    && settings["lifecycle"]["status"].is_null()
            })
            .collect();
        if personal.is_empty() {
            return Ok(Vec::new());
        }
        let cloud_connected = self.backend_connection_snapshot()?.is_some();
        let cloud_account = if user_id > 0 && cloud_connected {
            self.cloud_assistant_account().await?
        } else {
            None
        };
        let role_visible = |role: &Value| {
            self.stand_in_role_runs_here(role)
                && cloud_account
                    .as_ref()
                    .is_none_or(|account| self.cloud_account_authorizes_role(account, role))
                && (include_disabled
                    || (role["enabled"] == true && role_has_automatic_collaboration(role)))
        };
        let local = store.list_projects().map_err(settings_error)?;
        let cloud = if cloud_connected
            && personal.iter().any(|settings| {
                stand_in_identities(settings).iter().any(|role| {
                    role_visible(role)
                        && role["collaboration"]["enabled"] == true
                        && (role["collaboration"]["allProjects"] == true
                            || role["collaboration"]["projects"].as_array().is_some_and(
                                |projects| {
                                    projects.iter().any(|project| project["store"] == "cloud")
                                },
                            ))
                })
            }) {
            match self
                .runtime_http(reqwest::Method::GET, "/v1/cloud-projects", None)
                .await
            {
                Ok(value) => value["items"].as_array().cloned().unwrap_or_default(),
                Err(error) => {
                    log_executor_event(
                        "stand-in cloud project discovery failed",
                        &[("error", error.message)],
                    );
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };
        let mut projects = std::collections::BTreeSet::new();
        projects.extend(
            local
                .into_iter()
                .map(|project| (project.id, "local".to_owned())),
        );
        projects.extend(cloud.iter().filter_map(|project| {
            project["id"]
                .as_str()
                .map(|id| (id.to_owned(), "cloud".to_owned()))
        }));
        for settings in &personal {
            for role in stand_in_identities(settings)
                .iter()
                .filter(|role| role_visible(role))
            {
                for project in role["collaboration"]["projects"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    if let (Some(id), Some(kind)) =
                        (project["id"].as_str(), project["store"].as_str())
                    {
                        projects.insert((id.to_owned(), kind.to_owned()));
                    }
                }
            }
        }
        Ok(projects
            .into_iter()
            .flat_map(|(id, kind)| self.stand_in_project_configs(&personal, &id, &kind))
            .filter(|row| {
                self.stand_in_role_runs_here(row)
                    && cloud_account
                        .as_ref()
                        .is_none_or(|account| self.cloud_account_authorizes_role(account, row))
                    && (include_disabled
                        || (row["enabled"] == true && row["handlingPolicy"]["automatic"] != false))
            })
            .collect())
    }

    pub(super) fn local_stand_in_projects(&self) -> Result<Vec<Value>, AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let personal = store
            .all_personal_stand_ins(&self.device_id)
            .map_err(settings_error)?;
        Ok(store
            .list_projects()
            .map_err(settings_error)?
            .into_iter()
            .flat_map(|project| {
                personal
                    .iter()
                    .filter(|settings| {
                        settings["executionDeviceId"] == self.device_id
                            && settings["lifecycle"]["status"].is_null()
                    })
                    .flat_map(stand_in_identities)
                    .filter(|role| {
                        role_project_matches(role, &project.id, "local")
                            || role_receives_participating_issues(role)
                    })
                    .map(|role| {
                        project_role(
                            &role,
                            role["userId"].as_i64().unwrap_or_default(),
                            &project.id,
                            "local",
                        )
                    })
                    .collect::<Vec<_>>()
            })
            .collect())
    }

    pub(super) fn stand_in_project_configs(
        &self,
        personal: &[Value],
        project: &str,
        kind: &str,
    ) -> Vec<Value> {
        let mut configs = Vec::new();
        for settings in personal {
            if settings["executionDeviceId"] != self.device_id {
                continue;
            }
            for role in stand_in_identities(settings).iter() {
                if !role_project_matches(role, project, kind) {
                    continue;
                }
                let config = project_role(
                    role,
                    settings["userId"].as_i64().unwrap_or_default(),
                    project,
                    kind,
                );
                configs.push(config);
            }
        }
        configs
    }

    pub(super) async fn prepare_coordination_text_request(
        &self,
        selected_model: Option<&Value>,
        prompt: String,
        schema: Value,
        task: String,
    ) -> Result<ExecutionRequest, AppIpcError> {
        let catalog = self.runner_catalog().await?;
        let model = selected_model
            .filter(|model| model["runtime"] == "codex")
            .cloned()
            .or_else(|| {
                catalog["models"]
                    .as_array()
                    .and_then(|models| {
                        models.iter().find(|model| {
                            model["runtime"] == "codex" && model["is_default"] == true
                        })
                    })
                    .cloned()
            })
            .ok_or_else(|| {
                AppIpcError::new(
                    "stand_in_grouping_failed",
                    "Choose an available Codex model for message grouping",
                )
            })?;
        let mut payload = json!({"taskId":task,"message":prompt,"runnerPolicy":{"runtime":"codex","execution_policy":{"mode":"fixed","environment_id":self.device_id},"model_policy":{"mode":"user_select"}},"runnerSelection":{"model":model}});
        crate::task_runtime::runner_routing::resolve_pending(
            &mut payload,
            Some(&catalog),
            &self.device_id,
        )
        .map_err(settings_error)?;
        self.materialize_runner_cloud_models(&mut payload).await?;
        let mut request = execution_request(&payload).ok_or_else(|| {
            AppIpcError::new(
                "stand_in_grouping_failed",
                "Cannot prepare message grouping",
            )
        })?;
        request.ephemeral = true;
        request.extra.insert("enable_tools".into(), json!(false));
        request
            .extra
            .insert("runtime_permission_profile".into(), json!(":read-only"));
        request.extra.insert("output_schema".into(), schema);
        self.apply_backend_connection(&mut request);
        Ok(request)
    }
    pub(super) async fn stand_in_share_definition(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        self.verify_runtime_user(&payload).await?;
        let kind = super::stand_in_tasks::required(&payload, "kind")?;
        let id = super::stand_in_tasks::required(&payload, "id")?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let definition =
            crate::task_runtime::personal_stand_in::assistant_share_definition(&settings, kind, id)
                .ok_or_else(|| {
                    AppIpcError::new(
                        "not_found",
                        "Assistant or team is unavailable on this device",
                    )
                })?;
        Ok(json!(definition))
    }

    pub(super) async fn copy_stand_in_share(&self, payload: Value) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        let connection = self.require_runtime_connection()?;
        if Self::connected_runtime_user(&connection).await? != user {
            return Err(AppIpcError::new(
                "permission_denied",
                "Share recipient must match the connected account",
            ));
        }
        let owner = payload["ownerUserId"]
            .as_i64()
            .filter(|id| *id > 0)
            .ok_or_else(|| AppIpcError::new("bad_request", "Share owner is required"))?;
        let (kind, source) = assistant_share_ref(&payload)?;
        let share = Self::runtime_http_on(
            &connection,
            reqwest::Method::GET,
            &format!("/v1/assistant-shares/{owner}/{kind}/{source}/snapshot/copy"),
            None,
        )
        .await?;
        let snapshot = serde_json::from_value::<
            wegent_protocol::assistant_share::AssistantShareSnapshot,
        >(share)
        .map_err(|_| AppIpcError::new("server_error", "Invalid assistant share snapshot"))?;
        if i64::from(snapshot.owner_user_id) != owner
            || snapshot.root.definition.key() != (kind, source)
        {
            return Err(AppIpcError::new(
                "server_error",
                "Assistant share identity mismatch",
            ));
        }
        if payload["expectedRevision"]
            .as_u64()
            .is_some_and(|version| version != snapshot.root.revision)
        {
            return Err(AppIpcError::new(
                "version_conflict",
                "Review the latest shared version before copying",
            ));
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        store
            .copy_assistant_share(
                user,
                &self.device_id,
                &connection.backend_url,
                &snapshot,
                payload["update"] == true,
            )
            .map_err(settings_error)
    }

    pub(super) async fn share_stand_in_cloud(
        &self,
        method: &str,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        let connection = self.require_runtime_connection()?;
        if Self::connected_runtime_user(&connection).await? != user {
            return Err(AppIpcError::new(
                "permission_denied",
                "Share account must match the connected account",
            ));
        }
        use reqwest::Method;
        match method {
            "runtime.stand_in.share.list" => {
                let mut response =
                    Self::runtime_http_on(&connection, Method::GET, "/v1/assistant-shares", None)
                        .await?;
                let store =
                    LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
                let settings = store
                    .read_personal_stand_in(user, &self.device_id)
                    .map_err(settings_error)?;
                for entry in response["received"].as_array_mut().into_iter().flatten() {
                    let revision = entry["owner_user_id"]
                        .as_i64()
                        .and_then(|owner| i32::try_from(owner).ok())
                        .and_then(|owner| {
                            crate::task_runtime::personal_stand_in::assistant_share_copy_revision(
                                &settings,
                                &connection.backend_url,
                                owner,
                                entry["resource_kind"].as_str()?,
                                entry["source_id"].as_str()?,
                            )
                        });
                    entry["local_revision"] = json!(revision);
                }
                Ok(response)
            }
            "runtime.stand_in.share.search_users" => {
                let query = super::stand_in_tasks::required(&payload, "query")?;
                let query = url::form_urlencoded::Serializer::new(String::new())
                    .append_pair("q", query)
                    .append_pair("limit", "20")
                    .finish();
                Self::runtime_http_on(
                    &connection,
                    Method::GET,
                    &format!("/users/search?{query}"),
                    None,
                )
                .await
            }
            "runtime.stand_in.share.publish" => {
                Self::runtime_http_on(
                    &connection,
                    Method::POST,
                    "/v1/assistant-shares",
                    Some(&payload["share"]),
                )
                .await
            }
            "runtime.stand_in.share.direct" => {
                let (kind, source) = assistant_share_ref(&payload)?;
                let owner = payload["ownerUserId"]
                    .as_i64()
                    .filter(|id| *id > 0)
                    .ok_or_else(|| AppIpcError::new("bad_request", "Share owner is required"))?;
                Self::runtime_http_on(
                    &connection,
                    Method::PATCH,
                    &format!("/v1/assistant-shares/{owner}/{kind}/{source}"),
                    Some(&json!({"enabled":true})),
                )
                .await
            }
            "runtime.stand_in.share.revoke" => {
                let (kind, source) = assistant_share_ref(&payload)?;
                let recipient = payload["recipientUserId"]
                    .as_i64()
                    .filter(|id| *id > 0)
                    .ok_or_else(|| {
                        AppIpcError::new("bad_request", "Share recipient is required")
                    })?;
                Self::runtime_http_on(
                    &connection,
                    Method::DELETE,
                    &format!("/v1/assistant-shares/{kind}/{source}/recipients/{recipient}"),
                    None,
                )
                .await
            }
            _ => Err(AppIpcError::new(
                "bad_request",
                "Unknown assistant share operation",
            )),
        }
    }

    pub(super) async fn personal_stand_in_settings(
        &self,
        payload: Value,
        save: bool,
    ) -> Result<Value, AppIpcError> {
        let user = payload["userId"]
            .as_i64()
            .ok_or_else(|| AppIpcError::new("bad_request", "userId is required"))?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).map_err(settings_error)?;
        let workspace_owner = self
            .backend_connection_snapshot()?
            .as_ref()
            .and_then(|c| c.authenticated_user_id)
            == Some(user);
        if save {
            if let Some(route) = payload.get("delegationRoute") {
                if payload.get("transferRoleId").is_some() {
                    return Err(AppIpcError::new(
                        "bad_request",
                        "A role transfer cannot save a delegation route",
                    ));
                }
                return store
                    .save_stand_in_delegation_route(user, &self.device_id, route)
                    .map_err(settings_error);
            }
            let git_settings = self.task_send_gate(&format!("stand-in-git-settings:{user}"));
            let mut git_guard = git_settings.try_lock().ok();
            let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
            let mut processing = gate.lock().await;
            let mut previous = store
                .personal_stand_in(user, &self.device_id)
                .map_err(settings_error)?;
            if git_guard.is_none() && !inactive_settings_keep_grants(&payload, &previous) {
                // Only local edits of an inactive profile can overlap receiver operations.
                // Never wait for the Git gate while holding the processing gate.
                drop(processing);
                git_guard = Some(git_settings.lock().await);
                processing = gate.lock().await;
                previous = store
                    .personal_stand_in(user, &self.device_id)
                    .map_err(settings_error)?;
            }
            let (_git_guard, _processing) = (git_guard, processing);
            if let Some(role_id) = payload.get("deleteRoleId") {
                let role_id = role_id
                    .as_str()
                    .filter(|id| !id.is_empty() && *id != "@primary")
                    .ok_or_else(|| AppIpcError::new("bad_request", "Invalid role to delete"))?;
                let version = payload["settings"]["version"].as_i64().ok_or_else(|| {
                    AppIpcError::new("bad_request", "Settings version is required")
                })?;
                let connection = self.backend_connection_snapshot()?;
                return store
                    .delete_personal_stand_in_role(
                        user,
                        &self.device_id,
                        connection.as_ref().map(|entry| entry.backend_url.as_str()),
                        role_id,
                        version,
                    )
                    .map_err(settings_error);
            }
            let mut settings = payload["settings"].clone();
            if let Some(fields) = settings.as_object_mut() {
                fields.remove("transferredTeamDefinition");
                fields.remove("portableTeam");
            }
            let transfer_role_id = payload
                .get("transferRoleId")
                .map(|transfer| {
                    let invalid =
                        || AppIpcError::new("bad_request", "Invalid transferred stand-in role");
                    transfer
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or_else(invalid)
                })
                .transpose()?;
            if let Some(id) = transfer_role_id {
                let invalid =
                    || AppIpcError::new("bad_request", "Invalid transferred stand-in role");
                let role = settings["roles"]
                    .as_array_mut()
                    .and_then(|roles| roles.iter_mut().find(|role| role["id"] == id))
                    .filter(|role| {
                        role["migrationSource"]
                            .as_str()
                            .is_some_and(|source| !source.is_empty())
                            && self.stand_in_role_runs_here(role)
                    })
                    .and_then(Value::as_object_mut)
                    .ok_or_else(invalid)?;
                role.remove("taskPermissions");
                if let Some(definition) = payload.get("portableTeam") {
                    self.verify_local_stand_in_owner(user)?;
                    role.remove("teamRef");
                    settings["transferredTeamDefinition"] =
                        json!({"roleId":id,"definition":definition});
                }
            }
            let copy_team_role_id = payload
                .get("copyTeamRoleId")
                .map(|role| {
                    role.as_str().filter(|id| !id.is_empty()).ok_or_else(|| {
                        AppIpcError::new("bad_request", "Invalid assistant Team copy")
                    })
                })
                .transpose()?;
            if copy_team_role_id.is_some() {
                self.verify_local_stand_in_owner(user)?;
            }
            let owned_team = payload.get("ownedTeam");
            if owned_team.is_some() {
                self.verify_local_stand_in_owner(user)?;
                if user != 0 && !workspace_owner {
                    return Err(AppIpcError::new(
                        "permission_denied",
                        "Connect the Team owner account to configure local grants",
                    ));
                }
                if payload.get("transferRoleId").is_some() {
                    return Err(AppIpcError::new(
                        "bad_request",
                        "Configure local grants after the Team transfer",
                    ));
                }
            }
            store
                .validate_personal_settings_for_device_owner(
                    user,
                    &self.device_id,
                    settings.clone(),
                    workspace_owner,
                    transfer_role_id,
                )
                .map_err(settings_error)?;
            super::git_connections::retain_established_receiver_bindings(
                &mut settings,
                &previous,
                transfer_role_id,
            );
            self.preflight_git_connections(&settings, &previous).await?;
            self.prepare_connection_boundaries(&mut settings, &previous)
                .await?;
            let connection = self.backend_connection_snapshot()?;
            let saved = store
                .save_verified_personal_settings(
                    user,
                    &self.device_id,
                    connection.as_ref().map(|entry| entry.backend_url.as_str()),
                    settings,
                    VerifiedPersonalSettings {
                        workspace_owner,
                        transfer_role_id,
                        owned_team,
                        copy_team_role_id,
                        copy_team_prompt: payload["copyTeamPrompt"].as_bool(),
                    },
                )
                .map_err(settings_error)?;
            Ok(saved)
        } else {
            let route = self.cloud_device_id().ok();
            if payload["readinessOnly"] == true {
                let readiness_revision = store
                    .stand_in_readiness_revision(user, &self.device_id, route.as_deref())
                    .map_err(settings_error)?;
                return Ok(json!({"readinessRevision":readiness_revision}));
            }
            let mut settings = store
                .read_personal_stand_in_with_readiness(
                    user,
                    &self.device_id,
                    route.as_deref(),
                    payload["includeReadinessRevision"] == true,
                )
                .map_err(settings_error)?;
            if payload["checkTeamCopy"] == true {
                settings["teamCopyVersion"] = json!(1);
            }
            settings["teamImportVersion"] = json!(1);
            if let Some(role_id) = payload["exportTeamRoleId"].as_str() {
                // A stopped installation-local identity can migrate to its connected account.
                let stopped_local_source =
                    user == 0 && settings["lifecycle"]["status"] == "stopped" && {
                        let binding = self.stand_in_binding(json!({"operation": "get"}))?;
                        binding["status"] == "stopped"
                            && binding["target"]["userId"] == 0
                            && binding["target"]["deviceId"].as_str()
                                == Some(self.device_id.as_str())
                    };
                if !stopped_local_source {
                    self.verify_local_stand_in_owner(user)?;
                }
                settings["portableTeam"] = store
                    .portable_personal_team(user, &self.device_id, role_id)
                    .map_err(settings_error)?;
            }
            if let Some(role_id) = payload["promptTeamRoleId"].as_str() {
                self.verify_local_stand_in_owner(user)?;
                let role = if role_id == "@primary" {
                    settings.get("primary")
                } else {
                    settings["roles"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|role| role["id"] == role_id)
                };
                let reference = role
                    .and_then(|role| role["teamRef"].as_str())
                    .filter(|id| id.starts_with("LA-"))
                    .ok_or_else(|| {
                        AppIpcError::new("bad_request", "Role no longer references a local Team")
                    })?;
                let team = store
                    .personal_execution_team(user, reference)
                    .map_err(settings_error)?;
                settings["referencedTeamPrompt"] =
                    json!(team["system_prompt"].as_str().unwrap_or_default());
            }
            if payload["includeTeams"] == true {
                self.verify_local_stand_in_owner(user)?;
                settings["bindableTeams"] = json!(store
                    .bindable_personal_teams(user, workspace_owner)
                    .map_err(settings_error)?);
            }
            Ok(settings)
        }
    }

    pub(super) async fn reconcile_temporary_connection_cleanups(
        &self,
        store: &LocalTaskStore,
        user: i64,
    ) -> Result<(), AppIpcError> {
        use crate::runtime_work::connection_host::{assistant_scope, call_scoped};
        use crate::task_runtime::personal_stand_in::temporary_assistant_packages;
        use tokio::time::{timeout_at, Instant};

        let backend = self.temporary_cleanup_backend(user)?;
        let pending = store
            .pending_temporary_connection_cleanups(user, backend.as_deref())
            .map_err(settings_error)?;
        if pending.is_empty() {
            return Ok(());
        }
        let saved = store
            .personal_stand_in(user, &self.device_id)
            .map_err(settings_error)?;
        let retained = temporary_assistant_packages(&saved);
        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        for row in pending {
            if Instant::now() >= deadline || self.temporary_cleanup_backend(user)? != backend {
                break;
            }
            let (Some(id), Some(role), Some(package), Some(provider)) = (
                row["id"].as_str(),
                row["roleId"].as_str(),
                row["package"].as_str(),
                row["providerId"].as_str(),
            ) else {
                continue;
            };
            let still_bound = retained
                .get(&(role.to_owned(), package.to_owned()))
                .is_some_and(|(_, device)| {
                    device
                        .as_str()
                        .filter(|device| !device.is_empty())
                        .is_none_or(|device| self.stand_in_device_runs_here(device))
                });
            let completed = if still_bound || !self.stand_in_role_runs_here(&row) {
                true
            } else {
                let scope = assistant_scope(user, role);
                let result = timeout_at(
                    deadline,
                    call_scoped("stopTemporary", Some(provider), Value::Null, Some(&scope)),
                )
                .await;
                if self.temporary_cleanup_backend(user)? != backend {
                    break;
                }
                match result {
                    Ok(Ok(receipt)) => receipt["stopped"] == true,
                    Ok(Err(error)) => {
                        log_executor_event(
                            "Temporary assistant connection cleanup deferred",
                            &[("code", error.code)],
                        );
                        false
                    }
                    Err(_) => {
                        log_executor_event(
                            "Temporary assistant connection cleanup deferred",
                            &[("code", "request_timeout".to_owned())],
                        );
                        false
                    }
                }
            };
            store
                .record_temporary_connection_cleanup(id, completed)
                .map_err(settings_error)?;
        }
        Ok(())
    }

    fn temporary_cleanup_backend(&self, user: i64) -> Result<Option<String>, AppIpcError> {
        let connected = self.backend_connection_snapshot()?;
        if connected
            .as_ref()
            .and_then(|entry| entry.authenticated_user_id)
            .unwrap_or(0)
            == user
        {
            return Ok(connected.map(|entry| entry.backend_url));
        }
        Err(AppIpcError::new(
            "permission_denied",
            "Temporary connection cleanup account has changed",
        ))
    }

    pub(super) async fn prepare_connection_boundaries(
        &self,
        settings: &mut Value,
        previous: &Value,
    ) -> Result<(), AppIpcError> {
        self.prepare_connection_boundaries_inner(settings, previous)
            .await
            .map_err(|error| {
                let has_git = stand_in_identities(settings).iter().any(|role| {
                    role["connections"].as_array().into_iter().flatten().any(|source| {
                        source["providerId"].as_str().is_some_and(|provider| {
                            provider.starts_with(super::super::git_connections::PACKAGE)
                        })
                    })
                });
                if previous["lifecycle"]["status"].is_null() && has_git {
                    AppIpcError::new("git_connection_save_incomplete", format!("Cloud connection changes may be partially applied; retry this draft or recover existing receivers ({})", error.code))
                } else {
                    error
                }
            })
    }

    async fn prepare_connection_boundaries_inner(
        &self,
        settings: &mut Value,
        previous: &Value,
    ) -> Result<(), AppIpcError> {
        let stopped = !previous["lifecycle"]["status"].is_null();
        let previous_identities =
            crate::task_runtime::personal_stand_in::stand_in_identities(previous);
        let mut identities = settings["roles"]
            .as_array()
            .cloned()
            .ok_or_else(|| AppIpcError::new("bad_request", "Personal roles must be an array"))?;
        let has_primary = settings["primary"].is_object();
        if has_primary {
            identities.push(settings["primary"].clone());
        }
        let count = identities.len();
        for (index, identity) in identities.iter_mut().enumerate() {
            if !self.stand_in_role_runs_here(identity) {
                continue;
            }
            let id = if has_primary && index + 1 == count {
                json!("@primary")
            } else {
                identity["id"].clone()
            };
            let before = previous_identities.iter().find(|row| row["id"] == id);
            let enabled = identity["enabled"] == true;
            let preserve = before.is_some_and(|row| row["enabled"] == identity["enabled"]);
            for source in identity
                .get_mut("connections")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                let provider = source_provider(source);
                if crate::runtime_work::connection_host::is_temporary_provider(provider) {
                    let already_bound = before.is_some_and(|role| {
                        crate::task_runtime::personal_stand_in::stand_in_collection_connection(
                            role, source,
                        )
                        .is_some()
                    });
                    if !already_bound || !stopped && !preserve && enabled {
                        let user = previous["userId"].as_i64().ok_or_else(|| {
                            AppIpcError::new(
                                "connection_scope_invalid",
                                "Assistant owner is missing",
                            )
                        })?;
                        let role = id.as_str().ok_or_else(|| {
                            AppIpcError::new(
                                "connection_scope_invalid",
                                "Assistant identity is missing",
                            )
                        })?;
                        let scope =
                            crate::runtime_work::connection_host::assistant_scope(user, role);
                        crate::runtime_work::connection_host::call_scoped(
                            "validate",
                            Some(provider),
                            source.clone(),
                            Some(&scope),
                        )
                        .await?;
                    }
                    continue;
                }
                if stopped || !source_uses_ordered_boundary(source) {
                    continue;
                }
                let existing = before.and_then(|row| {
                    crate::task_runtime::personal_stand_in::stand_in_collection_connection(
                        row, source,
                    )
                });
                let fields = source.as_object_mut().unwrap();
                fields.remove("boundary");
                if let Some(existing) = existing.filter(|row| {
                    preserve
                        && row["id"] == source["id"]
                        && row["generation"] == source["generation"]
                        && row["subscriptionId"] == source["subscriptionId"]
                        && row["pendingTakeover"] == source["pendingTakeover"]
                }) {
                    // Pending connections remain the responsibility of the background worker.
                    if ordered_boundary_position(&existing["boundary"]).is_some() {
                        copy_ordered_source_field(source, existing, "boundary");
                    }
                    copy_ordered_source_field(source, existing, "resumePending");
                } else {
                    self.prepare_ordered_connection_transport(source).await?;
                    if !enabled {
                        continue;
                    }
                    source["boundary"] = self.initialize_ordered_connection(source).await?;
                    source.as_object_mut().unwrap().remove("resumePending");
                }
            }
        }
        if has_primary {
            settings["primary"] = identities.pop().unwrap();
        }
        settings["roles"] = json!(identities);
        Ok(())
    }

    pub(super) async fn prepare_ordered_connection_transport(
        &self,
        source: &mut Value,
    ) -> Result<(), AppIpcError> {
        if source_provider(source).starts_with(super::super::git_connections::PACKAGE) {
            self.prepare_git_connection(source).await?;
        }
        Ok(())
    }

    pub(super) async fn initialize_ordered_connection(
        &self,
        source: &Value,
    ) -> Result<Value, AppIpcError> {
        let boundary = self
            .connection_call("initialize", Some(source_provider(source)), source.clone())
            .await?;
        ordered_boundary_position(&boundary).ok_or_else(|| {
            AppIpcError::new(
                "connection_response_invalid",
                "Missing ordered connection boundary",
            )
        })?;
        Ok(boundary)
    }
}

pub(super) fn copy_ordered_source_field(source: &mut Value, saved: &Value, key: &str) {
    if let Some(value) = saved.get(key) {
        source[key] = value.clone();
    } else {
        source.as_object_mut().unwrap().remove(key);
    }
}

pub(super) fn matching_personal_roles<'a>(configs: &'a [Value], issue: &Value) -> Vec<&'a Value> {
    configs
        .iter()
        .filter(|role| match role["issueScopeTags"].as_array() {
            Some(scopes) => scopes.iter().any(|scope| issue_tags_match(scope, issue)),
            None => issue_tags_match(role, issue),
        })
        .collect()
}

pub(super) fn issue_tags_match(config: &Value, issue: &Value) -> bool {
    config["tags"].as_array().is_none_or(|wanted| {
        wanted.is_empty()
            || issue["tags"]
                .as_array()
                .is_some_and(|actual| wanted.iter().any(|tag| actual.contains(tag)))
    })
}

pub(super) fn automatic_assignment_roles<'a>(
    configs: &'a [Value],
    issue: &Value,
) -> Vec<&'a Value> {
    matching_personal_roles(configs, issue)
        .into_iter()
        .filter(|role| dispatch_authorizes_role(role, issue))
        // One automatic assignment selects one role; explicit role dispatch is separate.
        .min_by_key(|role| {
            let tagged = |scope: &Value| {
                scope["tags"]
                    .as_array()
                    .is_some_and(|tags| !tags.is_empty())
                    && issue_tags_match(scope, issue)
            };
            if role["issueScopeTags"]
                .as_array()
                .map_or_else(|| tagged(role), |scopes| scopes.iter().any(tagged))
            {
                0
            } else {
                1
            }
        })
        .into_iter()
        .collect()
}

fn dispatch_authorizes_role(role: &Value, issue: &Value) -> bool {
    let metadata = &issue["metadata"];
    let policy = metadata.get("assistant_autonomy_policy");
    if policy
        .and_then(|value| value.get("automatic"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return false;
    }
    if policy
        .and_then(|value| value.get("ask_before_act"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return false;
    }
    let Some(endpoint) = metadata
        .get("assistant_endpoint_ref")
        .and_then(Value::as_str)
    else {
        return true;
    };
    endpoint
        .rsplit_once(':')
        .map(|(_, role_id)| role["id"].as_str() == Some(role_id))
        .unwrap_or(true)
}

fn assistant_share_ref(payload: &Value) -> Result<(&str, &str), AppIpcError> {
    let kind = super::stand_in_tasks::required(payload, "kind")?;
    let source = super::stand_in_tasks::required(payload, "id")?;
    if !matches!(kind, "assistant" | "team")
        || source.len() > 64
        || !source
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"@-_".contains(&byte))
    {
        return Err(AppIpcError::new(
            "bad_request",
            "Invalid assistant share reference",
        ));
    }
    Ok((kind, source))
}

#[cfg(test)]
mod automatic_role_selection_tests {
    use super::*;

    #[test]
    fn one_assignment_selects_one_role_with_specific_tags_before_general_roles() {
        let roles = vec![
            json!({"id":"general"}),
            json!({"id":"review","tags":["review"]}),
            json!({"id":"second","tags":["review"]}),
        ];
        assert_eq!(
            automatic_assignment_roles(&roles, &json!({"tags":["review"]}))[0]["id"],
            "review"
        );
        assert_eq!(automatic_assignment_roles(&roles, &json!({})).len(), 1);
        assert_eq!(
            automatic_assignment_roles(&roles, &json!({}))[0]["id"],
            "general"
        );
        assert!(automatic_assignment_roles(&roles[1..], &json!({"tags":["other"]})).is_empty());
    }

    #[test]
    fn dispatch_limits_automatic_intake_to_the_authorized_roster_endpoint_and_policy() {
        let roles = vec![json!({"id":"review"}), json!({"id":"general"})];
        let issue = json!({
            "metadata": {
                "assistant_endpoint_ref": "local_wework:7:review",
                    "assistant_autonomy_policy": {"automatic": true, "ask_before_act": false}
            }
        });
        assert_eq!(
            automatic_assignment_roles(&roles, &issue)[0]["id"],
            "review"
        );
        assert!(automatic_assignment_roles(
            &roles,
            &json!({
                "metadata": {
                    "assistant_endpoint_ref": "local_wework:7:review",
                    "assistant_autonomy_policy": {"automatic": false, "ask_before_act": false}
                }
            })
        )
        .is_empty());
        assert!(automatic_assignment_roles(
            &roles,
            &json!({
                "metadata": {
                    "assistant_endpoint_ref": "local_wework:7:review",
                    "assistant_autonomy_policy": {"automatic": true, "ask_before_act": true}
                }
            })
        )
        .is_empty());
    }
}
