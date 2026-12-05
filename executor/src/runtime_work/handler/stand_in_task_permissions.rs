use serde::Deserialize;

use crate::protocol::{StandInPermissionMode, StandInTaskPermissions};

use super::super::stand_in_task_permissions;
use super::tasks::{OwnerMessage, TaskStartInput};
use super::turns::StandInPermissionSource;
use super::*;

pub(super) use stand_in_task_permissions::{task_permissions, TASK_PERMISSIONS};

pub(super) struct IssueTaskPermissions {
    pub(super) grant: Option<StandInTaskPermissions>,
    baseline: StandInPermissionMode,
}

#[derive(Clone, Copy)]
pub(super) enum AssistantPermissionAuthority {
    SourcePolicy,
    LocalRoleGrant,
    Resolved(Option<StandInTaskPermissions>),
}

pub(super) enum StandInPermissionAdmission {
    NewTask {
        input: TaskStartInput,
        has_grant: bool,
    },
    Message {
        owner: Option<OwnerMessage>,
        control_target_user: Option<i64>,
        reply: bool,
        role_attempt: bool,
        role_result: bool,
    },
}

impl StandInPermissionAdmission {
    pub(super) fn permission_source(self, turn: &SpawnTurnRequest) -> StandInPermissionSource {
        use StandInPermissionSource::{OwnerTurn, SavedTask, SourcePolicy};
        let direct = !super::automatic_turns::is_automatic_input(&turn.request);
        match self {
            Self::NewTask { input, has_grant } => {
                let owner_identity = direct
                    && matches!(input, TaskStartInput::Owner)
                    && turn
                        .request
                        .extra
                        .get("origin")
                        .is_some_and(super::super::util::private_stand_in_chat);
                if !is_claude_runtime(&turn.runtime) && (owner_identity || has_grant) {
                    SavedTask
                } else {
                    SourcePolicy
                }
            }
            Self::Message {
                owner,
                control_target_user,
                reply,
                role_attempt,
                role_result,
            } => match owner.filter(|_| direct) {
                Some(OwnerMessage::Direct | OwnerMessage::Interrupt) if !reply => OwnerTurn,
                Some(OwnerMessage::Direct) => SavedTask,
                _ if role_attempt || role_result => SavedTask,
                _ if direct && !turn.request.extra.contains_key("resource_event_keys") => {
                    control_target_user
                        .map_or(SourcePolicy, StandInPermissionSource::ControlSavedTask)
                }
                _ => SourcePolicy,
            },
        }
    }
}

pub(super) fn control_target_saved_permissions(
    link: &RuntimeTaskLink,
    user: i64,
    device: &str,
) -> bool {
    link.status != "archived"
        && super::stand_in_role_delegation::owned_role_task(link, user, device)
        && task_permissions(link).is_some()
}

pub(super) struct IssueAccountGrant {
    identity: String,
    connection: ConnectionConfig,
    permissions: Option<StandInTaskPermissions>,
}

pub(super) struct IssueAccountRole {
    identity: String,
    user: i64,
    role_id: String,
    backend: Option<String>,
}

impl IssueTaskPermissions {
    fn displayed(&self) -> StandInTaskPermissions {
        self.grant.unwrap_or(StandInTaskPermissions {
            permission_mode: self.baseline,
            command_approval: None,
        })
    }
}

fn issue_conversation_identity(origin: &Value) -> String {
    super::stand_in::stand_in_issue_identity(
        &json!({
            "userId": origin["userId"],
            "id": origin["standInId"],
            "projectStore": origin["projectStore"],
            "projectId": origin["cloudProjectId"],
        }),
        &json!({"id": origin["loopItemId"]}),
    )
}

fn issue_source_backend(origin: &Value) -> Option<&str> {
    (origin["projectStore"] != "local")
        .then(|| origin["backendUrl"].as_str())
        .flatten()
        .filter(|backend| !backend.is_empty())
}

fn issue_task_permissions(
    grant: Option<StandInTaskPermissions>,
    ask_before_act: bool,
) -> IssueTaskPermissions {
    IssueTaskPermissions {
        grant,
        baseline: if ask_before_act {
            StandInPermissionMode::ReadOnly
        } else {
            StandInPermissionMode::WorkspaceWrite
        },
    }
}

fn account_role_permissions(
    account: Option<&Value>,
    role_id: &str,
) -> Result<Option<StandInTaskPermissions>, AppIpcError> {
    let Some(account) = account else {
        return Ok(None);
    };
    let definitions = account["definitions"].as_array().ok_or_else(|| {
        AppIpcError::new(
            "cloud_response_invalid",
            "Assistant definitions must be an array",
        )
    })?;
    let grant = definitions
        .iter()
        .find(|definition| definition["roleId"] == role_id)
        .and_then(|definition| definition.get(TASK_PERMISSIONS));
    decode_account_role_permissions(grant)
}

fn decode_account_role_permissions(
    grant: Option<&Value>,
) -> Result<Option<StandInTaskPermissions>, AppIpcError> {
    grant
        .map(|grant| {
            StandInTaskPermissions::deserialize(grant).map_err(|_| {
                AppIpcError::new(
                    "cloud_response_invalid",
                    "Invalid account assistant permissions",
                )
            })
        })
        .transpose()
}

fn account_role_permissions_response(
    response: &Value,
    role_id: &str,
) -> Result<Option<StandInTaskPermissions>, AppIpcError> {
    if response.get("roleId").is_some() {
        if response["roleId"] != role_id || response.get(TASK_PERMISSIONS).is_none() {
            return Err(AppIpcError::new(
                "cloud_response_invalid",
                "Assistant permissions response does not match the requested role",
            ));
        }
        return decode_account_role_permissions(
            response
                .get(TASK_PERMISSIONS)
                .filter(|grant| !grant.is_null()),
        );
    }
    match response.get("assistant") {
        Some(Value::Null) => Ok(None),
        Some(assistant) if assistant.is_object() => {
            account_role_permissions(Some(assistant), role_id)
        }
        _ => Err(AppIpcError::new(
            "cloud_response_invalid",
            "Personal assistant account is missing from the response",
        )),
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) fn apply_stand_in_turn_permissions(
        &self,
        turn: &mut SpawnTurnRequest,
        issue_grant: Option<&IssueAccountGrant>,
    ) {
        let permission_source = StandInPermissionSource::from_queued_request(&turn.request);
        let resource_event_turn = turn.request.extra.contains_key("resource_event_keys");
        let use_saved_stand_in_permissions =
            permission_source != StandInPermissionSource::SourcePolicy && !resource_event_turn;
        let (saved_permissions, private_chat) = {
            let (saved, private, issue, issue_origin) = self
                .store
                .read_task(&turn.local_task_id, |link| {
                    let origin = &link.runtime_handle["origin"];
                    let use_saved_stand_in_permissions = use_saved_stand_in_permissions
                        && match permission_source {
                            StandInPermissionSource::ControlSavedTask(user) => {
                                control_target_saved_permissions(link, user, &self.device_id)
                            }
                            _ => true,
                        };
                    let issue = !resource_event_turn
                        && super::super::conversation_sessions::is_stand_in_issue_origin(origin);
                    let saved = (issue || use_saved_stand_in_permissions)
                        .then(|| task_permissions(link))
                        .flatten();
                    let issue_origin = issue
                        .then(|| self.owned_issue_origin(link).cloned())
                        .flatten();
                    (
                        saved,
                        use_saved_stand_in_permissions
                            && !matches!(
                                permission_source,
                                StandInPermissionSource::ControlSavedTask(_)
                            )
                            && super::super::util::runtime_origin(&link.runtime_handle)
                                .is_some_and(super::super::util::private_stand_in_chat),
                        issue,
                        issue_origin,
                    )
                })
                .unwrap_or_default();
            let permissions = if issue {
                match issue_origin.and_then(|origin| {
                    self.resolve_issue_permissions_with_account(
                        &turn.local_task_id,
                        &origin,
                        saved,
                        issue_grant,
                    )
                }) {
                    Some(resolved) => resolved.grant,
                    None => saved.filter(|permissions| {
                        matches!(
                            permissions.permission_mode,
                            StandInPermissionMode::ReadOnly | StandInPermissionMode::WorkspaceWrite
                        )
                    }),
                }
            } else {
                saved
            };
            (permissions, private)
        };
        turn.request.stand_in_task_permissions = saved_permissions;
        turn.request.owner_stand_in_chat = private_chat
            && is_codex_runtime(&turn.runtime)
            && !super::automatic_turns::is_automatic_input(&turn.request)
            && !turn.request.extra.contains_key("standInSchedule")
            && turn
                .request
                .extra
                .get("source")
                .is_none_or(|source| source["source"] != "im")
            && turn
                .request
                .extra
                .get("origin")
                .is_some_and(super::super::util::private_stand_in_chat);
        turn.request.stand_in_private_conversation = self
            .local_task_link(&turn.local_task_id)
            .is_some_and(|link| {
                let origin = &link.runtime_handle["origin"];
                let submitted = turn.request.extra.get("origin");
                origin["type"] == "stand_in_identity"
                    && origin["conversationScope"].is_null()
                    && origin["deviceId"] == self.device_id
                    && submitted == Some(origin)
                    && origin["userId"].as_i64().is_some_and(|user| {
                        link.runtime_handle["executionRequest"]["user_id"] == user
                            && self.matches_identity_conversation(
                                user,
                                origin["standInId"].as_str(),
                                &Value::Null,
                                &turn.local_task_id,
                            )
                    })
            });
    }

    pub(super) async fn assistant_creation_permissions(
        &self,
        user: Option<i64>,
        role: &Value,
        authority: AssistantPermissionAuthority,
    ) -> Result<Option<StandInTaskPermissions>, AppIpcError> {
        match authority {
            AssistantPermissionAuthority::SourcePolicy => return Ok(None),
            AssistantPermissionAuthority::LocalRoleGrant => {}
            AssistantPermissionAuthority::Resolved(grant) => return Ok(grant),
        }
        let denied = super::stand_in_role_delegation::denied;
        let user = user.ok_or_else(denied)?;
        if user == 0 {
            return Ok(Some(StandInTaskPermissions::from_role(role)));
        }
        self.current_account_role_permissions(user, role["id"].as_str().unwrap_or("@primary"))
            .await
            .map(|grant| Some(grant.unwrap_or_default()))
    }

    async fn current_account_role_permissions(
        &self,
        user: i64,
        role_id: &str,
    ) -> Result<Option<StandInTaskPermissions>, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        self.account_role_permissions_for_user(&connection, user, role_id)
            .await
    }

    pub(super) async fn account_role_permissions_for_user(
        &self,
        connection: &ConnectionConfig,
        user: i64,
        role_id: &str,
    ) -> Result<Option<StandInTaskPermissions>, AppIpcError> {
        let connected_user = match connection.authenticated_user_id {
            Some(user) => user,
            None => Self::connected_runtime_user(connection).await?,
        };
        if connected_user != user {
            return Err(super::stand_in_role_delegation::denied());
        }
        self.verified_account_role_permissions_on(connection, role_id)
            .await
    }

    /// Use the account connection already authenticated by Runtime admission.
    pub(super) async fn verified_account_role_permissions_on(
        &self,
        connection: &ConnectionConfig,
        role_id: &str,
    ) -> Result<Option<StandInTaskPermissions>, AppIpcError> {
        let denied = super::stand_in_role_delegation::denied;
        if self.backend_connection_snapshot()?.as_ref() != Some(connection) {
            return Err(denied());
        }
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("roleId", role_id)
            .finish();
        let path = format!("/v1/personal-assistant?{query}");
        let response = Self::request_cloud_assistant_account(connection, &path, false)
            .await?
            .ok_or_else(denied)?;
        if self.backend_connection_snapshot()?.as_ref() != Some(connection) {
            return Err(denied());
        }
        account_role_permissions_response(&response, role_id)
    }

    pub(super) fn owned_issue_origin<'a>(&self, link: &'a RuntimeTaskLink) -> Option<&'a Value> {
        let origin = &link.runtime_handle["origin"];
        let user = origin["userId"].as_i64()?;
        if !super::super::conversation_sessions::is_stand_in_issue_origin(origin)
            || !is_codex_runtime(&link.runtime)
            || link.parent.is_some()
            || origin["publicConversation"] != true
            || !super::stand_in_role_delegation::owned_role_task(link, user, &self.device_id)
        {
            return None;
        }
        Some(origin)
    }

    pub(super) fn owner_issue_permissions(
        &self,
        link: &RuntimeTaskLink,
    ) -> Option<StandInTaskPermissions> {
        self.resolve_issue_permissions(
            &link.local_task_id,
            self.owned_issue_origin(link)?,
            task_permissions(link),
        )
        .map(|permissions| permissions.displayed())
    }

    pub(super) fn bound_issue_account_role(&self, task_id: &str) -> Option<IssueAccountRole> {
        let role = self.store.read_task(task_id, |link| {
            if task_permissions(link).is_some() {
                return None;
            }
            let origin = self.owned_issue_origin(link)?;
            let user = origin["userId"].as_i64().filter(|user| *user > 0)?;
            let backend = issue_source_backend(origin);
            // Old Issue bindings keep their saved task override and source defaults.
            // A cloud binding without a recorded backend cannot identify an account grant.
            if origin["projectStore"] != "local" && backend.is_none() {
                return None;
            }
            Some(IssueAccountRole {
                identity: issue_conversation_identity(origin),
                user,
                role_id: origin["standInId"].as_str()?.to_owned(),
                backend: backend.map(str::to_owned),
            })
        })??;
        (self.store.issue_conversation(&role.identity).as_deref() == Some(task_id)).then_some(role)
    }

    pub(super) async fn read_issue_account_grant(
        &self,
        role: IssueAccountRole,
    ) -> Result<IssueAccountGrant, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        if role
            .backend
            .as_ref()
            .is_some_and(|backend| backend != &connection.backend_url)
        {
            return Err(super::stand_in_role_delegation::denied());
        }
        let permissions = self
            .account_role_permissions_for_user(&connection, role.user, &role.role_id)
            .await?;
        Ok(IssueAccountGrant {
            identity: role.identity,
            connection,
            permissions,
        })
    }

    pub(super) fn project_issue_account_permissions(
        &self,
        link: &RuntimeTaskLink,
        grant: &IssueAccountGrant,
    ) -> Option<StandInTaskPermissions> {
        self.resolve_issue_permissions_with_account(
            &link.local_task_id,
            self.owned_issue_origin(link)?,
            task_permissions(link),
            Some(grant),
        )
        .map(|permissions| permissions.displayed())
    }

    /// Populate displayed permissions on owned bound Issue task projections in memory.
    pub(super) fn apply_owner_issue_permissions_to_links(&self, links: &mut [RuntimeTaskLink]) {
        let candidates: Vec<(usize, String, i64, Option<String>, bool)> = links
            .iter()
            .enumerate()
            .filter_map(|(index, link)| {
                if task_permissions(link).is_some() {
                    return None;
                }
                let origin = self.owned_issue_origin(link)?;
                let user = origin["userId"].as_i64()?;
                let identity = issue_conversation_identity(origin);
                let role_id = origin["standInId"].as_str().map(str::to_owned);
                Some((
                    index,
                    identity,
                    user,
                    role_id,
                    origin["askBeforeAct"] == true,
                ))
            })
            .collect();
        if candidates.is_empty() {
            return;
        }
        let Some(bound) = self.store.read_issue_conversations(|bindings| {
            candidates
                .into_iter()
                .filter(|(index, identity, _, _, _)| {
                    bindings.get(identity).map(String::as_str)
                        == Some(links[*index].local_task_id.as_str())
                })
                .collect::<Vec<_>>()
        }) else {
            return;
        };
        let mut role_permissions: HashMap<(i64, String), Option<StandInTaskPermissions>> =
            HashMap::new();
        for (index, _, user, role_id, ask_before_act) in bound {
            let grant = role_id.and_then(|role_id| {
                *role_permissions
                    .entry((user, role_id.clone()))
                    .or_insert_with(|| self.stored_assistant_issue_permissions(user, &role_id))
            });
            let permissions = issue_task_permissions(grant, ask_before_act).displayed();
            if let Some(handle) = links[index].runtime_handle.as_object_mut() {
                handle.insert(TASK_PERMISSIONS.to_owned(), json!(permissions));
            }
        }
    }

    pub(super) fn local_task_json_with_permissions(&self, mut link: RuntimeTaskLink) -> Value {
        if task_permissions(&link).is_none() {
            if let Some(permissions) = self.owner_issue_permissions(&link) {
                if let Some(handle) = link.runtime_handle.as_object_mut() {
                    handle.insert(TASK_PERMISSIONS.to_owned(), json!(permissions));
                }
            }
        }
        crate::runtime_work::response::local_task_json(link)
    }

    fn stored_assistant_issue_permissions(
        &self,
        user: i64,
        role_id: &str,
    ) -> Option<StandInTaskPermissions> {
        if user != 0 {
            return None;
        }
        let store = self.issue_store_pool.open(&self.task_store_path).ok()?;
        let (permissions, device) = store
            .stored_assistant_task_permissions(user, role_id)
            .ok()??;
        device
            .as_deref()
            .is_none_or(|device| self.stand_in_device_runs_here(device))
            .then_some(permissions)
    }

    pub(super) fn resolve_issue_permissions(
        &self,
        task: &str,
        origin: &Value,
        saved: Option<StandInTaskPermissions>,
    ) -> Option<IssueTaskPermissions> {
        self.resolve_issue_permissions_with_account(task, origin, saved, None)
    }

    pub(super) fn resolve_issue_permissions_with_account(
        &self,
        task: &str,
        origin: &Value,
        saved: Option<StandInTaskPermissions>,
        account: Option<&IssueAccountGrant>,
    ) -> Option<IssueTaskPermissions> {
        let user = origin["userId"].as_i64()?;
        let identity = issue_conversation_identity(origin);
        if self.store.issue_conversation(&identity).as_deref() != Some(task) {
            return None;
        }

        let grant = saved.or_else(|| match user {
            0 => self.stored_assistant_issue_permissions(user, origin["standInId"].as_str()?),
            _ => account.and_then(|account| {
                let current = account.identity == identity
                    && (origin["projectStore"] == "local"
                        || issue_source_backend(origin)
                            == Some(account.connection.backend_url.as_str()))
                    && self.backend_connection_snapshot().ok().flatten().as_ref()
                        == Some(&account.connection);
                if current {
                    account.permissions
                } else {
                    // A fetched grant that lost its authority must not fall
                    // back to a potentially broader source policy.
                    Some(StandInTaskPermissions::default())
                }
            }),
        });
        Some(issue_task_permissions(
            grant,
            origin["askBeforeAct"] == true,
        ))
    }

    pub(super) async fn set_stand_in_task_permissions(
        &self,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        self.verify_local_stand_in_owner(user)?;
        let task = super::stand_in_tasks::required(&payload, "taskId")?;
        let permissions = StandInTaskPermissions::deserialize(&payload[TASK_PERMISSIONS])
            .map_err(|_| AppIpcError::new("bad_request", "Invalid Stand-in task permissions"))?;
        let gate = self.task_send_gate(task);
        let _guard = gate.lock().await;
        let (origin, issue_origin, stored, revision) = self
            .store
            .read_task(task, |link| {
                if link.status == "archived"
                    || !super::stand_in_role_delegation::owned_role_task(
                        link,
                        user,
                        &self.device_id,
                    )
                {
                    return None;
                }
                Some((
                    link.runtime_handle["origin"].clone(),
                    self.owned_issue_origin(link).cloned(),
                    task_permissions(link),
                    link.snapshot_revision.clone(),
                ))
            })
            .flatten()
            .ok_or_else(super::stand_in_role_delegation::denied)?;
        let authorized = if super::super::conversation_sessions::is_stand_in_issue_origin(&origin) {
            issue_origin.as_ref().is_some_and(|origin| {
                let matches_backend = issue_source_backend(origin).is_none_or(|backend| {
                    self.backend_connection_snapshot().is_ok_and(|connection| {
                        connection.is_none_or(|connection| backend == connection.backend_url)
                    })
                });
                matches_backend
                    && self
                        .resolve_issue_permissions(task, origin, stored)
                        .is_some()
            })
        } else {
            stored.is_some()
        };
        if !authorized {
            return Err(super::stand_in_role_delegation::denied());
        }
        if stored == Some(permissions) {
            return Ok(json!({"taskPermissions":permissions,"snapshotRevision":revision}));
        }

        let mut saved = false;
        let updated = self
            .store
            .try_update_task(task, |link| {
                if link.status != "archived"
                    && link.runtime_handle["origin"] == origin
                    && super::stand_in_role_delegation::owned_role_task(link, user, &self.device_id)
                {
                    link.runtime_handle[TASK_PERMISSIONS] = json!(permissions);
                    saved = true;
                }
            })
            .map_err(|error| {
                log_executor_event(
                    "stand-in task permission persistence failed",
                    &[("task_id", task.to_owned()), ("error", error.to_string())],
                );
                AppIpcError::new(
                    "task_permissions_save_failed",
                    "Could not save task permissions",
                )
            })?
            .filter(|_| saved)
            .ok_or_else(super::stand_in_role_delegation::denied)?;
        emit_runtime_work_changed(&self.event_tx, &self.device_id, task);
        Ok(json!({"taskPermissions":permissions,"snapshotRevision":updated.snapshot_revision}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authenticated_control_preserves_only_the_targets_saved_permissions() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let mut link =
            RuntimeTaskLink::new_pending("task".into(), "/tmp/task".into(), "Task".into());
        let origin = json!({
            "type":"stand_in_task","initiatedBy":"stand_in",
            "deviceId":"mac","userId":7,"sourceTaskId":"parent"
        });
        link.runtime_handle = json!({
            "origin": origin,
            "executionRequest": {
                "user_id": 7,
                "standInDelegation": {"userId": 7, "sourceTaskId": "parent"}
            }
        });
        assert!(!control_target_saved_permissions(&link, 7, "mac"));
        link.runtime_handle[TASK_PERMISSIONS] =
            json!({"permissionMode":"workspace-write","commandApproval":"ai"});
        assert!(control_target_saved_permissions(&link, 7, "mac"));
        assert!(!control_target_saved_permissions(&link, 8, "mac"));
        assert!(!control_target_saved_permissions(&link, 7, "other-device"));
        handler.store.upsert_task(link);

        let mut request = ExecutionRequest::default();
        request.extra.insert("origin".into(), origin);
        let mut turn = SpawnTurnRequest::new("task".into(), "codex".into(), request);
        let expected =
            stand_in_task_permissions::task_permissions(&handler.local_task_link("task").unwrap())
                .unwrap();
        assert_eq!(
            expected.permission_mode,
            StandInPermissionMode::WorkspaceWrite
        );
        assert_eq!(
            expected.command_approval,
            Some(crate::protocol::StandInCommandApproval::Ai)
        );
        for (user, expected_permission) in [(7, Some(expected)), (8, None)] {
            turn.request.extra.insert(
                "useSavedStandInTaskPermissions".into(),
                json!({"controlUserId": user}),
            );
            handler.apply_stand_in_turn_permissions(&mut turn, None);
            assert_eq!(turn.request.stand_in_task_permissions, expected_permission);
            assert!(!turn.request.owner_stand_in_chat);
        }
    }

    #[test]
    fn account_assistant_permissions_resolve_by_role_and_preserve_explicit_read_only() {
        let account = json!({"definitions":[
            {"roleId":"@primary","taskPermissions":{"permissionMode":"read-only","commandApproval":"ai"}},
            {"roleId":"review","taskPermissions":{"permissionMode":"full-access","commandApproval":"ai"}},
            {"roleId":"legacy"},
            {"roleId":"invalid","taskPermissions":{"permissionMode":"unsupported"}}
        ]});
        let primary = account_role_permissions(Some(&account), "@primary")
            .unwrap()
            .unwrap();
        assert_eq!(primary.permission_mode, StandInPermissionMode::ReadOnly);
        assert!(primary.command_approval.is_some());
        let review = account_role_permissions(Some(&account), "review")
            .unwrap()
            .unwrap();
        assert_eq!(review.permission_mode, StandInPermissionMode::FullAccess);
        assert_eq!(
            account_role_permissions(Some(&account), "legacy").unwrap(),
            None
        );
        assert_eq!(
            account_role_permissions(Some(&account), "invalid")
                .unwrap_err()
                .code,
            "cloud_response_invalid"
        );
        assert_eq!(
            account_role_permissions_response(
                &json!({"roleId":"review","taskPermissions":null}),
                "review",
            )
            .unwrap(),
            None
        );
        assert_eq!(
            account_role_permissions_response(
                &json!({"roleId":"other","taskPermissions":null}),
                "review",
            )
            .unwrap_err()
            .code,
            "cloud_response_invalid"
        );
    }

    #[tokio::test]
    async fn issue_permission_override_requires_the_owned_durable_binding() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let connection = ConnectionConfig {
            backend_url: "http://issue-backend.invalid".to_owned(),
            auth_token: "test".to_owned(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        handler.backend_connection = Arc::new(Mutex::new(Some(connection.clone())));
        let identity = super::super::stand_in::stand_in_issue_identity(
            &json!({"userId":7,"id":"review","projectStore":"cloud","projectId":"p"}),
            &json!({"id":"issue"}),
        );
        let mut task = RuntimeTaskLink::new_pending("issue-chat".into(), "".into(), "Issue".into());
        task.runtime_handle = json!({
            "origin":{"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
                "deviceId":"mac","userId":7,"standInId":"review","projectStore":"cloud",
                "cloudProjectId":"p","loopItemId":"issue","backendUrl":connection.backend_url},
            "executionRequest":{"user_id":7}
        });
        handler.store.upsert_task(task.clone());
        let update = |user| {
            json!({
                "taskId":"issue-chat","userId":user,"taskPermissions":{"permissionMode":"read-only"}
            })
        };

        let listed_permissions = |listed: &Value| {
            listed["workspaces"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|workspace| workspace["tasks"].as_array().into_iter().flatten())
                .find(|entry| entry["taskId"] == "issue-chat")
                .map(|entry| entry["runtimeHandle"][TASK_PERMISSIONS].clone())
                .unwrap_or(Value::Null)
        };
        let empty_index = CodexGlobalProjectIndex::default();
        assert_eq!(
            listed_permissions(
                &handler
                    .list_tasks_with_project_index(
                        &json!({"preferCached": true}),
                        &empty_index,
                        Instant::now(),
                    )
                    .await
                    .unwrap()
            ),
            Value::Null
        );
        assert_eq!(
            handler.local_task_json_with_permissions(task.clone())["runtimeHandle"]
                [TASK_PERMISSIONS],
            Value::Null
        );
        assert_eq!(
            handler
                .set_stand_in_task_permissions(update(7))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        handler
            .store
            .bind_issue_conversation(&identity, "issue-chat")
            .unwrap();
        let cloud_grant = IssueAccountGrant {
            identity: identity.clone(),
            connection: connection.clone(),
            permissions: Some(StandInTaskPermissions::from_role(&json!({
                "taskPermissions":{"permissionMode":"full-access","commandApproval":"ai"}
            }))),
        };
        assert_eq!(
            handler
                .project_issue_account_permissions(&task, &cloud_grant)
                .unwrap()
                .permission_mode,
            StandInPermissionMode::FullAccess
        );
        let revoked = IssueAccountGrant {
            identity: identity.clone(),
            connection: connection.clone(),
            permissions: None,
        };
        assert_eq!(
            handler
                .project_issue_account_permissions(&task, &revoked)
                .unwrap()
                .permission_mode,
            StandInPermissionMode::WorkspaceWrite
        );
        let role = handler.bound_issue_account_role("issue-chat").unwrap();
        let other_backend = ConnectionConfig {
            backend_url: "http://other-backend.invalid".to_owned(),
            ..connection.clone()
        };
        *handler.backend_connection.lock().unwrap() = Some(other_backend);
        assert_eq!(
            handler
                .read_issue_account_grant(role)
                .await
                .err()
                .unwrap()
                .code,
            "permission_denied"
        );
        assert_eq!(
            handler
                .project_issue_account_permissions(&task, &cloud_grant)
                .unwrap()
                .permission_mode,
            StandInPermissionMode::ReadOnly
        );
        assert_eq!(
            handler
                .set_stand_in_task_permissions(update(7))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        *handler.backend_connection.lock().unwrap() = Some(connection);
        let mut legacy_task = task.clone();
        legacy_task.runtime_handle["origin"]
            .as_object_mut()
            .unwrap()
            .remove("backendUrl");
        assert_eq!(
            handler
                .project_issue_account_permissions(&legacy_task, &cloud_grant)
                .unwrap()
                .permission_mode,
            StandInPermissionMode::ReadOnly
        );
        assert_eq!(
            json!(handler.owner_issue_permissions(&task)),
            json!({"permissionMode":"workspace-write"})
        );
        assert_eq!(
            listed_permissions(
                &handler
                    .list_tasks_with_project_index(
                        &json!({"preferCached": true}),
                        &empty_index,
                        Instant::now(),
                    )
                    .await
                    .unwrap()
            ),
            json!({"permissionMode":"workspace-write"})
        );
        assert_eq!(
            handler.local_task_json_with_permissions(task.clone())["runtimeHandle"]
                [TASK_PERMISSIONS],
            json!({"permissionMode":"workspace-write"})
        );
        assert_eq!(
            handler
                .set_stand_in_task_permissions(update(8))
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        let mut workspace_override = update(7);
        workspace_override[TASK_PERMISSIONS] = json!({"permissionMode":"workspace-write"});
        handler
            .set_stand_in_task_permissions(workspace_override)
            .await
            .unwrap();
        let updated_task = handler.local_task_link("issue-chat").unwrap();
        assert_eq!(
            handler
                .project_issue_account_permissions(&updated_task, &cloud_grant)
                .unwrap()
                .permission_mode,
            StandInPermissionMode::WorkspaceWrite
        );

        let updated = handler
            .set_stand_in_task_permissions(update(7))
            .await
            .unwrap();
        assert_eq!(
            updated[TASK_PERMISSIONS],
            json!({"permissionMode":"read-only"})
        );
        let updated_task = handler.local_task_link("issue-chat").unwrap();
        assert_eq!(
            handler
                .project_issue_account_permissions(&updated_task, &cloud_grant)
                .unwrap()
                .permission_mode,
            StandInPermissionMode::ReadOnly
        );
        assert_eq!(
            listed_permissions(
                &handler
                    .list_tasks_with_project_index(
                        &json!({"preferCached": true}),
                        &empty_index,
                        Instant::now(),
                    )
                    .await
                    .unwrap()
            ),
            json!({"permissionMode":"read-only"})
        );
    }

    #[tokio::test]
    async fn owner_updates_existing_specialist_permissions_and_keeps_source_work_scoped() {
        let root = tempfile::tempdir().unwrap();
        let index = root.path().join("runtime.json");
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(index.clone());
        let make_task = |task: &str, source_message: Value| {
            let mut link = RuntimeTaskLink::new_pending(task.into(), "".into(), task.into());
            let branch = json!({"root":"branch"});
            link.runtime_handle = json!({
                "origin":{"type":"stand_in_task","initiatedBy":"stand_in","deviceId":"mac", "userId":7,"sourceTaskId":"parent","roleDelegation":branch},
                "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":"parent","roleDelegation":branch,"sourceMessageId":source_message}},
            });
            handler.store.upsert_task(link);
        };
        make_task("specialist", Value::Null);
        make_task("source-worker", json!("external-event"));
        make_task("forked", Value::Null);
        handler.store.update_task("forked", |task| {
            task.parent = Some(json!({"taskId":"specialist"}));
            task.runtime_handle[TASK_PERMISSIONS] = json!({"permissionMode":"full-access"});
        });
        let read_task =
            || handler.get_task(&json!({"taskId":"specialist"})).unwrap()["task"].clone();
        let initial = read_task();
        assert_eq!(
            initial["runtimeHandle"][TASK_PERMISSIONS],
            json!({"permissionMode":"read-only"})
        );
        let revision = |snapshot: &Value| {
            snapshot["snapshotRevision"]
                .as_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
        };
        let update = |task: &str, user, mode: &str| {
            json!({"method":"runtime.tasks.permissions.set", "payload":{
                "taskId":task,"userId":user,"taskPermissions":{"permissionMode":mode}
            }})
        };
        for (task, user) in [("specialist", 8), ("source-worker", 7), ("forked", 7)] {
            assert_eq!(
                handler
                    .handle_runtime_rpc(update(task, user, "workspace-write"))
                    .await
                    .unwrap_err()
                    .code,
                "permission_denied"
            );
        }
        let saved = handler
            .handle_runtime_rpc(update("specialist", 7, "workspace-write"))
            .await
            .unwrap();
        assert_eq!(
            saved[TASK_PERMISSIONS],
            json!({"permissionMode":"workspace-write"})
        );
        assert!(revision(&saved) > revision(&initial));
        assert_eq!(revision(&read_task()), revision(&saved));

        let read_only = update("specialist", 7, "read-only");
        let restored = handler.handle_runtime_rpc(read_only.clone()).await.unwrap();
        assert!(revision(&restored) > revision(&saved));
        assert_eq!(
            handler.handle_runtime_rpc(read_only).await.unwrap(),
            restored
        );
        let reloaded = RuntimeWorkStore::new(index).get_task("specialist").unwrap();
        assert_eq!(
            json!(task_permissions(&reloaded).unwrap()),
            restored[TASK_PERMISSIONS]
        );
        assert_eq!(
            reloaded.snapshot_revision.as_deref(),
            restored["snapshotRevision"].as_str()
        );
    }
}
