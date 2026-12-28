use serde::Deserialize;

use crate::protocol::{StandInPermissionMode, StandInTaskPermissions};

use super::super::stand_in_task_permissions;
use super::tasks::{OwnerMessage, TaskStartInput};
use super::turns::{
    ControlAccountScope, ControlConnectionReadiness, StandInPermissionSource,
    CONTROL_ACCOUNT_PENDING, SAVED_TASK_GRANT_ACCOUNT,
};
use super::*;

pub(super) use stand_in_task_permissions::{task_permissions, TASK_PERMISSIONS};

pub(super) enum ConnectionGrant {
    Local,
    Account {
        user: i64,
        role: String,
        connection: Box<ConnectionConfig>,
        permissions: StandInTaskPermissions,
    },
}

impl RuntimeWorkRpcHandler {
    // Authorization is optional. Bound the wait outside the processing gate
    // and never substitute a stale device copy for a signed-in account.
    pub(super) async fn connection_grant(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Result<Option<ConnectionGrant>, AppIpcError> {
        let Some((user, role)) = self.custom_connection_role(turn) else {
            return Ok(None);
        };
        if user == 0 {
            return Ok(Some(ConnectionGrant::Local));
        }
        let Ok(connection) = self.require_runtime_connection() else {
            return Ok(None);
        };
        let lookup = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            // Owner verification can populate account metadata in the connection.
            let verified = self.verify_role_grant_connection(&connection, user).await?;
            let permissions = self
                .verified_account_role_permissions_on(&verified, &role)
                .await?;
            Ok::<_, AppIpcError>(permissions.map(|permissions| ConnectionGrant::Account {
                user,
                role,
                connection: Box::new(verified),
                permissions,
            }))
        })
        .await;
        match lookup {
            Ok(Ok(grant)) => Ok(grant),
            // A denied credential cannot start a task, even with read-only access.
            Ok(Err(error)) if error.code == "permission_denied" => Err(error),
            Ok(Err(_)) | Err(_) => Ok(None),
        }
    }

    pub(super) fn apply_connection_grant(
        &self,
        turn: &mut SpawnTurnRequest,
        grant: Option<&ConnectionGrant>,
    ) {
        let Some(origin) =
            turn.request.extra.get("origin").filter(|origin| {
                super::stand_in_work::custom_codex_connection(&turn.runtime, origin)
            })
        else {
            return;
        };
        turn.request.stand_in_task_permissions = match grant {
            Some(ConnectionGrant::Local)
                if origin["userId"] == 0
                    && turn.request.extra.get("user_id") == Some(&json!(0)) =>
            {
                origin["standInId"]
                    .as_str()
                    .and_then(|role| self.stored_assistant_permissions(0, role))
            }
            Some(ConnectionGrant::Account {
                user,
                role,
                connection,
                permissions,
            }) if origin["userId"] == *user
                && origin["standInId"].as_str() == Some(role.as_str())
                && turn.request.extra.get("user_id").and_then(Value::as_i64) == Some(*user)
                && connection.authenticated_user_id == Some(*user)
                && self.backend_connection_snapshot().ok().flatten().as_ref()
                    == Some(connection.as_ref()) =>
            {
                Some(*permissions)
            }
            _ => None,
        };
    }
}

fn saved_permission_account(link: &RuntimeTaskLink) -> StandInPermissionSource {
    StandInPermissionSource::from_queued_value(
        link.runtime_handle.get("standInTaskPermissionsAccount"),
    )
}

/// Persisted markers from earlier releases may still carry `controlBackendUrl`.
/// Compare the parsed account scope, plus the Issue identity when it is present.
pub(super) fn same_saved_permission_account(
    observed: Option<&Value>,
    current: Option<&Value>,
) -> bool {
    let identity = |value: Option<&Value>| value.map(|account| account["issueIdentity"].clone());
    StandInPermissionSource::from_queued_value(observed)
        == StandInPermissionSource::from_queued_value(current)
        && identity(observed) == identity(current)
}

pub(super) fn inherited_task_permission_inputs_match(
    observed: &RuntimeTaskLink,
    current: &RuntimeTaskLink,
) -> bool {
    task_permissions(observed) == task_permissions(current)
        && saved_permission_account(observed) == saved_permission_account(current)
}

pub(super) struct IssueTaskPermissions {
    pub(super) grant: Option<StandInTaskPermissions>,
    baseline: StandInPermissionMode,
}

pub(super) struct InitialStandInPermissions {
    pub(super) permissions: StandInTaskPermissions,
    pub(super) account: Option<ControlAccountScope>,
    pub(super) source: Option<Box<RuntimeTaskLink>>,
}

impl InitialStandInPermissions {
    pub(super) fn from_account(permissions: StandInTaskPermissions, user: i64) -> Self {
        Self {
            permissions,
            account: ControlAccountScope::new(user),
            source: None,
        }
    }
}

pub(super) enum AssistantPermissionAuthority {
    SourcePolicy,
    LocalRoleGrant,
    Resolved(Option<InitialStandInPermissions>),
}

pub(super) enum StandInPermissionAdmission {
    NewTask {
        input: TaskStartInput,
        has_grant: bool,
    },
    Message {
        owner: Option<OwnerMessage>,
        control_target_scope: Option<ControlAccountScope>,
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
                let protected_schedule = has_grant
                    && turn.request.extra.contains_key("standInSchedule")
                    && turn
                        .request
                        .extra
                        .get("origin")
                        .is_some_and(super::stand_in_schedules::protected_schedule_origin);
                let protected_role = has_grant
                    && cfg!(target_os = "macos")
                    && is_claude_runtime(&turn.runtime)
                    && turn.request.extra.get("origin").is_some_and(|origin| {
                        origin["type"] == "stand_in_task" && origin["roleDelegation"].is_object()
                    });
                if protected_schedule
                    || protected_role
                    || (!is_claude_runtime(&turn.runtime) && (owner_identity || has_grant))
                {
                    SavedTask
                } else {
                    SourcePolicy
                }
            }
            Self::Message {
                owner,
                control_target_scope,
                reply,
                role_attempt,
                role_result,
            } => match owner.filter(|_| direct) {
                Some(
                    OwnerMessage::Direct { .. }
                    | OwnerMessage::IssueWakeup
                    | OwnerMessage::Interrupt { .. },
                ) if !reply => OwnerTurn,
                Some(OwnerMessage::Direct { .. } | OwnerMessage::IssueWakeup) => SavedTask,
                _ if role_attempt || role_result => SavedTask,
                _ if direct && !turn.request.extra.contains_key("resource_event_keys") => {
                    control_target_scope
                        .map_or(SourcePolicy, StandInPermissionSource::ControlSavedTask)
                }
                _ => SourcePolicy,
            },
        }
    }
}

pub(super) fn control_target_saved_permissions(
    link: &RuntimeTaskLink,
    scope: &ControlAccountScope,
    device: &str,
) -> bool {
    let origin = &link.runtime_handle["origin"];
    let source = if origin["type"] == "stand_in_task" {
        match StandInPermissionSource::from_queued_value(
            link.runtime_handle.get("standInTaskPermissionsAccount"),
        ) {
            StandInPermissionSource::ControlSavedTask(account) => Some(account),
            _ => None,
        }
    } else if super::super::conversation_sessions::is_stand_in_issue_origin(origin) {
        issue_source_backend(origin).and_then(|_| ControlAccountScope::new(scope.user))
    } else {
        None
    };
    link.status != "archived"
        && super::stand_in_role_delegation::owned_role_task(link, scope.user, device)
        && task_permissions(link).is_some()
        && source.as_ref() == Some(scope)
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
}

impl IssueTaskPermissions {
    fn displayed(&self) -> StandInTaskPermissions {
        self.grant.unwrap_or(StandInTaskPermissions {
            permission_mode: self.baseline,
            command_approval: None,
        })
    }
}

pub(super) fn issue_conversation_identity(origin: &Value) -> String {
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
    pub(super) async fn inherited_task_permissions(
        &self,
        actor: &RuntimeTaskLink,
        connection: Option<&ConnectionConfig>,
    ) -> Result<InitialStandInPermissions, AppIpcError> {
        use super::stand_in_role_delegation::{denied, owned_role_task};
        let origin = &actor.runtime_handle["origin"];
        let user = origin["userId"].as_i64().ok_or_else(denied)?;
        if !owned_role_task(actor, user, &self.device_id)
            || matches!(actor.status.as_str(), "archived" | "cancelled")
            || connection.is_some_and(|connection| connection.authenticated_user_id != Some(user))
        {
            return Err(denied());
        }
        let account = connection.and_then(ControlAccountScope::from_connection);
        let role = origin["standInId"].as_str().unwrap_or("@primary");
        let permissions = match origin["type"].as_str() {
            Some("stand_in_identity") => match connection {
                Some(connection) => self
                    .verified_account_role_permissions_on(connection, role)
                    .await?
                    .unwrap_or_default(),
                None if user == 0 => LocalTaskStore::open(self.task_store_path.as_ref())
                    .map_err(super::stand_in::settings_error)?
                    .stored_assistant_task_permissions(user, role)
                    .map_err(super::stand_in::settings_error)?
                    .map(|(permissions, _)| permissions)
                    .unwrap_or_default(),
                None => return Err(denied()),
            },
            Some("issue_dispatch") => {
                if task_permissions(actor).is_some() {
                    self.validate_saved_issue_override_account(origin)?;
                }
                let grant = match self.bound_issue_account_role(&actor.local_task_id) {
                    Some(role) => Some(self.read_issue_account_grant(role).await?),
                    None => None,
                };
                self.resolve_issue_permissions_with_account(
                    &actor.local_task_id,
                    origin,
                    task_permissions(actor),
                    grant.as_ref(),
                )
                .ok_or_else(denied)?
                .displayed()
            }
            Some("stand_in_task") => {
                if user != 0
                    && !account.as_ref().is_some_and(|scope| {
                        control_target_saved_permissions(actor, scope, &self.device_id)
                    })
                {
                    return Err(denied());
                }
                task_permissions(actor).ok_or_else(denied)?
            }
            _ => return Err(denied()),
        };
        Ok(InitialStandInPermissions {
            permissions,
            account,
            source: None,
        })
    }

    fn saved_issue_grant_account(&self, origin: &Value, identity: &str) -> Option<Value> {
        issue_source_backend(origin)?;
        let user = origin["userId"].as_i64().filter(|user| *user > 0)?;
        Some(json!({
            "controlUserId": user,
            "issueIdentity": identity,
        }))
    }

    pub(super) fn bind_saved_task_grant_account(&self, turn: &mut SpawnTurnRequest, refresh: bool) {
        turn.request.extra.remove(SAVED_TASK_GRANT_ACCOUNT);
        let uses_role_grant = matches!(
            StandInPermissionSource::from_queued_request(&turn.request),
            StandInPermissionSource::SavedTask | StandInPermissionSource::OwnerTurn
        );
        let issue_origin = turn
            .request
            .extra
            .get("origin")
            .is_some_and(super::super::conversation_sessions::is_stand_in_issue_origin);
        // Restored assistant turns can already have a task kind but lack the origin in the request.
        if (!uses_role_grant && !issue_origin && turn.task_kind() != RuntimeTaskKind::StandIn)
            || turn.request.extra.contains_key("resource_event_keys")
        {
            return;
        }
        if refresh && (uses_role_grant || issue_origin) {
            self.store.refresh_index_from_disk_if_changed();
        }
        let account = self
            .store
            .read_loaded_task_with_conversation_bindings(&turn.local_task_id, |link, issues, _| {
                if uses_role_grant
                    && matches!(
                        link.runtime_handle["origin"]["type"].as_str(),
                        Some("stand_in_task" | "stand_in_schedule")
                    )
                {
                    return link
                        .runtime_handle
                        .get("standInTaskPermissionsAccount")
                        .cloned();
                }
                task_permissions(link)?;
                let origin = self.owned_issue_origin(link)?;
                let identity = issue_conversation_identity(origin);
                if issues.get(&identity) != Some(&turn.local_task_id) {
                    return None;
                }
                self.saved_issue_grant_account(origin, &identity)
            })
            .flatten();
        if let Some(account) = account {
            turn.request.extra.insert(
                SAVED_TASK_GRANT_ACCOUNT.into(),
                if account.is_object() {
                    account
                } else {
                    json!({})
                },
            );
        }
    }

    fn validate_saved_issue_override_account(&self, origin: &Value) -> Result<(), AppIpcError> {
        let owner = origin["userId"]
            .as_i64()
            .ok_or_else(super::stand_in_role_delegation::denied)?;
        if owner == 0 {
            return Ok(());
        }
        let same_scope = self.backend_connection.lock().is_ok_and(|connection| {
            connection.as_ref().is_none_or(|connection| {
                connection
                    .authenticated_user_id
                    .is_none_or(|user| user == owner)
            })
        });
        if !same_scope {
            return Err(super::stand_in_role_delegation::denied());
        }
        Ok(())
    }

    pub(super) fn validate_saved_task_grant_account(
        &self,
        task_id: &str,
        request: &ExecutionRequest,
    ) -> Result<Option<ConnectionConfig>, AppIpcError> {
        let connection = match StandInPermissionSource::queued_account(request) {
            StandInPermissionSource::ControlSavedTask(scope) => {
                if matches!(StandInPermissionSource::from_queued_request(request),
                    StandInPermissionSource::ControlSavedTask(ref caller) if caller != &scope)
                {
                    return Err(super::stand_in_role_delegation::denied());
                }
                if Self::preserves_saved_grant_credentials(request)
                    && [
                        request.auth_token.as_deref(),
                        request.runtime_auth_token.as_deref(),
                        request.skill_identity_token.as_deref(),
                    ]
                    .into_iter()
                    .flatten()
                    .any(|token| !token.trim().is_empty())
                {
                    let compiled = request
                        .extra
                        .get(super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT);
                    if !compiled.is_some_and(|account| {
                        account["taskId"] == task_id
                            && matches!(
                                StandInPermissionSource::from_queued_value(Some(account)),
                                StandInPermissionSource::ControlSavedTask(ref source) if source == &scope
                            )
                    }) {
                        return Err(super::stand_in_role_delegation::denied());
                    }
                }
                let connection = self.backend_connection_snapshot()?;
                if ControlConnectionReadiness::from_connection(
                    connection.as_ref(),
                    Some(&self.verified_connection_owner),
                )
                .waits_for_scope(&scope)
                {
                    return Err(AppIpcError::new(
                        CONTROL_ACCOUNT_PENDING,
                        "Waiting for the saved task grant's authenticated account",
                    ));
                }
                connection.filter(|connection| {
                    let owner_verified = super::runtime_owner::usable_owner_credential(connection)
                        && super::runtime_owner::cached_connection_owner(
                            &self.verified_connection_owner,
                            connection,
                        ) == Some(Some(scope.user));
                    owner_verified
                        && ControlAccountScope::from_connection(connection).as_ref() == Some(&scope)
                })
            }
            StandInPermissionSource::UnscopedControlSavedTask => None,
            _ => return Ok(None),
        };
        connection.map(Some).ok_or_else(|| {
            AppIpcError::new(
                "permission_denied",
                "Sign in with the account that granted these task permissions",
            )
        })
    }

    pub(super) fn preserves_saved_grant_credentials(request: &ExecutionRequest) -> bool {
        Self::uses_scoped_project_credentials(request)
            || request
                .extra
                .get(SAVED_TASK_GRANT_ACCOUNT)
                .is_some_and(|account| account["issueIdentity"].is_string())
    }

    pub(super) fn apply_stand_in_turn_permissions(
        &self,
        turn: &mut SpawnTurnRequest,
        issue_grant: Option<&IssueAccountGrant>,
    ) -> Result<(), AppIpcError> {
        let permission_source = StandInPermissionSource::from_queued_request(&turn.request);
        let resource_event_turn = turn.request.extra.contains_key("resource_event_keys");
        let ci_event = super::control::connection_events::ci::is_ci_input(&turn.request);
        let use_saved_stand_in_permissions =
            permission_source != StandInPermissionSource::SourcePolicy && !resource_event_turn;
        let (saved_permissions, issue_command_approval, private_chat, private_conversation) = {
            let (saved, private, issue, issue_origin, private_conversation, role_account_changed) =
                self.store
                    .read_task_with_conversation_bindings(
                        &turn.local_task_id,
                        |link, issue_conversations, identity_instance| {
                            let origin = &link.runtime_handle["origin"];
                            let private_conversation = origin["type"] == "stand_in_identity"
                                && origin["conversationScope"].is_null()
                                && origin["deviceId"] == self.device_id
                                && turn.request.extra.get("origin") == Some(origin)
                                && origin["userId"].as_i64().is_some_and(|user| {
                                    let identity =
                                        super::stand_in_conversations::conversation_task_id(
                                            user,
                                            origin["standInId"].as_str(),
                                        );
                                    link.runtime_handle["executionRequest"]["user_id"] == user
                                        && (identity == turn.local_task_id
                                            || identity_instance == Some(identity.as_str()))
                                });
                            let use_saved_stand_in_permissions = use_saved_stand_in_permissions
                                && match &permission_source {
                                    StandInPermissionSource::ControlSavedTask(scope) => {
                                        control_target_saved_permissions(
                                            link,
                                            scope,
                                            &self.device_id,
                                        )
                                    }
                                    StandInPermissionSource::UnscopedControlSavedTask => false,
                                    _ => true,
                                };
                            let issue = !resource_event_turn
                                && super::super::conversation_sessions::is_stand_in_issue_origin(
                                    origin,
                                );
                            let saved = if ci_event {
                                // Source events never inherit grants. Carry only tighter limits
                                // from the current task into the native launch.
                                let (permissions, required) =
                                    stand_in_task_permissions::task_permission_state(link);
                                permissions
                                    .or_else(|| required.then(StandInTaskPermissions::default))
                            } else {
                                (issue || use_saved_stand_in_permissions)
                                    .then(|| task_permissions(link))
                                    .flatten()
                            };
                            let role_account_changed = use_saved_stand_in_permissions
                                && matches!(
                                    permission_source,
                                    StandInPermissionSource::SavedTask
                                        | StandInPermissionSource::OwnerTurn
                                )
                                && matches!(
                                    origin["type"].as_str(),
                                    Some("stand_in_task" | "stand_in_schedule")
                                )
                                && !same_saved_permission_account(
                                    link.runtime_handle.get("standInTaskPermissionsAccount"),
                                    turn.request.extra.get(SAVED_TASK_GRANT_ACCOUNT),
                                );
                            let issue_origin = issue
                                .then(|| self.owned_issue_origin(link).cloned())
                                .flatten()
                                .map(|origin| {
                                    let identity = issue_conversation_identity(&origin);
                                    let bound = issue_conversations.get(&identity)
                                        == Some(&turn.local_task_id);
                                    (origin, identity, bound)
                                });
                            (
                                saved,
                                use_saved_stand_in_permissions
                                    && !matches!(
                                        permission_source,
                                        StandInPermissionSource::ControlSavedTask(_)
                                            | StandInPermissionSource::UnscopedControlSavedTask
                                    )
                                    && super::super::util::runtime_origin(&link.runtime_handle)
                                        .is_some_and(super::super::util::private_stand_in_chat),
                                issue,
                                issue_origin,
                                private_conversation,
                                role_account_changed,
                            )
                        },
                    )
                    .unwrap_or_default();
            if role_account_changed {
                return Err(super::stand_in_role_delegation::denied());
            }
            if issue
                || turn
                    .request
                    .extra
                    .get(SAVED_TASK_GRANT_ACCOUNT)
                    .is_some_and(|account| account.get("issueIdentity").is_some())
            {
                let scoped_account = issue_origin
                    .as_ref()
                    .filter(|(_, _, bound)| *bound && saved.is_some())
                    .and_then(|(origin, identity, _)| {
                        self.saved_issue_grant_account(origin, identity)
                    });
                if !same_saved_permission_account(
                    scoped_account.as_ref(),
                    turn.request.extra.get(SAVED_TASK_GRANT_ACCOUNT),
                ) {
                    return Err(super::stand_in_role_delegation::denied());
                }
                if scoped_account.is_none() {
                    if let Some((origin, _, _)) = issue_origin.as_ref().filter(|_| saved.is_some())
                    {
                        self.validate_saved_issue_override_account(origin)?;
                    }
                }
            }
            let (permissions, issue_command_approval) = if ci_event {
                let saved = if let Some(origin) = turn
                    .request
                    .extra
                    .get("origin")
                    .filter(|origin| origin["type"] == "issue_dispatch")
                {
                    self.resolve_issue_permissions_with_account(
                        &turn.local_task_id,
                        origin,
                        saved,
                        issue_grant,
                    )
                    .ok_or_else(super::stand_in_role_delegation::denied)?
                    .grant
                } else {
                    saved
                };
                let manual = saved
                    .and_then(|p| p.command_approval)
                    .filter(|mode| *mode == crate::protocol::StandInCommandApproval::Manual);
                (
                    saved.filter(|p| p.permission_mode == StandInPermissionMode::ReadOnly),
                    manual,
                )
            } else if issue {
                match issue_origin.filter(|(_, _, bound)| *bound).and_then(
                    |(origin, identity, _)| {
                        self.resolve_bound_issue_permissions(&origin, &identity, saved, issue_grant)
                    },
                ) {
                    Some(resolved) => (resolved.grant, None),
                    None => match saved {
                        Some(permissions)
                            if permissions.permission_mode == StandInPermissionMode::FullAccess =>
                        {
                            (None, permissions.command_approval)
                        }
                        _ => (saved, None),
                    },
                }
            } else {
                (saved, None)
            };
            (
                permissions,
                issue_command_approval,
                private,
                private_conversation,
            )
        };
        turn.request.stand_in_task_permissions = saved_permissions;
        if (ci_event && issue_command_approval.is_some())
            || turn
                .request
                .extra
                .get("origin")
                .is_some_and(|origin| origin["type"] == "issue_dispatch")
        {
            turn.request.stand_in_command_approval = issue_command_approval;
        }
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
        turn.request.stand_in_private_conversation = private_conversation;
        Ok(())
    }

    pub(super) async fn assistant_creation_permissions(
        &self,
        user: Option<i64>,
        role: &Value,
        authority: AssistantPermissionAuthority,
    ) -> Result<Option<InitialStandInPermissions>, AppIpcError> {
        match authority {
            AssistantPermissionAuthority::SourcePolicy => return Ok(None),
            AssistantPermissionAuthority::LocalRoleGrant => {}
            AssistantPermissionAuthority::Resolved(grant) => return Ok(grant),
        }
        let denied = super::stand_in_role_delegation::denied;
        let user = user.ok_or_else(denied)?;
        if user == 0 {
            return Ok(Some(InitialStandInPermissions {
                permissions: StandInTaskPermissions::from_role(role),
                account: None,
                source: None,
            }));
        }
        let connection = self.require_runtime_connection()?;
        let permissions = self
            .account_role_permissions_for_user(
                &connection,
                user,
                role["id"].as_str().unwrap_or("@primary"),
            )
            .await?
            .unwrap_or_default();
        Ok(Some(InitialStandInPermissions::from_account(
            permissions,
            user,
        )))
    }

    pub(super) async fn account_role_permissions_for_user(
        &self,
        connection: &ConnectionConfig,
        user: i64,
        role_id: &str,
    ) -> Result<Option<StandInTaskPermissions>, AppIpcError> {
        let verified = self.verify_role_grant_connection(connection, user).await?;
        self.verified_account_role_permissions_on(&verified, role_id)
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
        self.store
            .read_task_with_conversation_bindings(task_id, |link, issue_conversations, _| {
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
                let identity = issue_conversation_identity(origin);
                if issue_conversations.get(&identity).map(String::as_str) != Some(task_id) {
                    return None;
                }
                Some(IssueAccountRole {
                    identity,
                    user,
                    role_id: origin["standInId"].as_str()?.to_owned(),
                })
            })
            .flatten()
    }

    pub(super) async fn read_issue_account_grant(
        &self,
        role: IssueAccountRole,
    ) -> Result<IssueAccountGrant, AppIpcError> {
        let connection = self.require_runtime_connection()?;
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
        let candidates: Vec<_> = links
            .iter()
            .enumerate()
            .filter_map(|(index, link)| {
                if task_permissions(link).is_some() {
                    return None;
                }
                let origin = self.owned_issue_origin(link)?;
                let user = origin["userId"].as_i64()?;
                let identity = issue_conversation_identity(origin);
                let role_id = origin["standInId"]
                    .as_str()
                    .filter(|_| user == 0)
                    .map(str::to_owned);
                Some((index, identity, role_id, origin["askBeforeAct"] == true))
            })
            .collect();
        if candidates.is_empty() {
            return;
        }
        let Some(bound) = self.store.read_issue_conversations(|bindings| {
            candidates
                .into_iter()
                .filter(|(index, identity, _, _)| {
                    bindings.get(identity).map(String::as_str)
                        == Some(links[*index].local_task_id.as_str())
                })
                .collect::<Vec<_>>()
        }) else {
            return;
        };
        let local_roles: HashSet<_> = bound
            .iter()
            .filter_map(|(_, _, role_id, _)| role_id.as_deref())
            .collect();
        let mut role_grants = if local_roles.is_empty() {
            HashMap::new()
        } else {
            self.issue_store_pool
                .open(&self.task_store_path)
                .and_then(|store| store.stored_assistant_task_permissions_for_roles(0, local_roles))
                .unwrap_or_default()
        };
        role_grants.retain(|_, (_, device)| self.stored_issue_grant_runs_here(device.as_deref()));
        for (index, _, role_id, ask_before_act) in &bound {
            let grant = role_id
                .as_deref()
                .and_then(|id| role_grants.get(id).map(|(permissions, _)| *permissions));
            let permissions = issue_task_permissions(grant, *ask_before_act).displayed();
            if let Some(handle) = links[*index].runtime_handle.as_object_mut() {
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

    fn stored_assistant_permissions(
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
        self.stored_issue_grant_runs_here(device.as_deref())
            .then_some(permissions)
    }

    fn stored_issue_grant_runs_here(&self, device: Option<&str>) -> bool {
        device.is_none_or(|device| self.stand_in_device_runs_here(device))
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
        let identity = issue_conversation_identity(origin);
        if self.store.issue_conversation(&identity).as_deref() != Some(task) {
            return None;
        }
        self.resolve_bound_issue_permissions(origin, &identity, saved, account)
    }

    fn resolve_bound_issue_permissions(
        &self,
        origin: &Value,
        identity: &str,
        saved: Option<StandInTaskPermissions>,
        account: Option<&IssueAccountGrant>,
    ) -> Option<IssueTaskPermissions> {
        let user = origin["userId"].as_i64()?;
        let grant = saved.or_else(|| match user {
            0 => self.stored_assistant_permissions(user, origin["standInId"].as_str()?),
            _ => account.and_then(|account| {
                let current = account.identity == identity
                    && (origin["projectStore"] == "local"
                        || issue_source_backend(origin).is_some())
                    && account.connection.authenticated_user_id == Some(user)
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
        let permission_connection = self.backend_connection_snapshot()?;
        let (origin, issue_origin, account, stored, revision) = self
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
                    link.runtime_handle
                        .get("standInTaskPermissionsAccount")
                        .cloned(),
                    task_permissions(link),
                    link.snapshot_revision.clone(),
                ))
            })
            .flatten()
            .ok_or_else(super::stand_in_role_delegation::denied)?;
        let issue_identity = issue_origin.as_ref().map(issue_conversation_identity);
        let authorized = if super::super::conversation_sessions::is_stand_in_issue_origin(&origin) {
            if let Some(origin) = issue_origin.as_ref().filter(|origin| {
                self.resolve_issue_permissions(task, origin, stored)
                    .is_some()
            }) {
                if user > 0 && issue_source_backend(origin).is_some() {
                    let scope = ControlAccountScope::new(user)
                        .ok_or_else(super::stand_in_role_delegation::denied)?;
                    self.backend_connection_snapshot()?
                        .as_ref()
                        .and_then(ControlAccountScope::from_connection)
                        .as_ref()
                        == Some(&scope)
                        && self
                            .verified_grant_connection()
                            .await?
                            .as_ref()
                            .and_then(ControlAccountScope::from_connection)
                            .as_ref()
                            == Some(&scope)
                } else {
                    true
                }
            } else {
                false
            }
        } else {
            match StandInPermissionSource::from_queued_value(account.as_ref()) {
                StandInPermissionSource::ControlSavedTask(scope) => {
                    stored.is_some()
                        && self
                            .backend_connection_snapshot()?
                            .as_ref()
                            .and_then(ControlAccountScope::from_connection)
                            .as_ref()
                            == Some(&scope)
                        && self
                            .verified_grant_connection()
                            .await?
                            .as_ref()
                            .and_then(ControlAccountScope::from_connection)
                            .as_ref()
                            == Some(&scope)
                }
                _ => stored.is_some() && account.is_none(),
            }
        };
        if !authorized {
            return Err(super::stand_in_role_delegation::denied());
        }
        if stored == Some(permissions)
            && issue_identity.as_ref().is_none_or(|identity| {
                self.store.issue_conversation(identity).as_deref() == Some(task)
            })
        {
            return Ok(json!({"taskPermissions":permissions,"snapshotRevision":revision}));
        }

        if self.backend_connection_snapshot()? != permission_connection {
            return Err(super::stand_in_role_delegation::denied());
        }
        let mut saved = false;
        let updated = self
            .store
            .try_update_task_with_issue_binding(task, issue_identity.as_deref(), |link| {
                if link.status != "archived"
                    && link.runtime_handle["origin"] == origin
                    && link.runtime_handle.get("standInTaskPermissionsAccount") == account.as_ref()
                    && super::stand_in_role_delegation::owned_role_task(link, user, &self.device_id)
                {
                    stand_in_task_permissions::save_task_permissions(
                        link,
                        permissions,
                        uuid::Uuid::new_v4(),
                    );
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
        if super::providers::requires_stop_on_permission_change(&updated) {
            self.request_active_turn_stop(&updated.local_task_id);
        }
        emit_runtime_work_changed(&self.event_tx, &self.device_id, task);
        Ok(json!({"taskPermissions":permissions,"snapshotRevision":updated.snapshot_revision}))
    }
}

#[cfg(test)]
mod tests {
    use super::super::turns::TurnAdmission;
    use super::*;

    fn task_with_saved_role_grant(device: &str) -> RuntimeTaskLink {
        let mut link =
            RuntimeTaskLink::new_pending("task".into(), "/tmp/task".into(), "Task".into());
        link.runtime_handle = json!({
            "origin":{"type":"stand_in_task","initiatedBy":"stand_in","deviceId":device,"userId":7,"sourceTaskId":"parent"},
            "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":"parent"}},
            "standInTaskPermissionsAccount":{"controlUserId":7},
            "taskPermissions":{"permissionMode":"workspace-write","commandApproval":"ai"},
        });
        link
    }

    #[tokio::test]
    async fn derived_tasks_keep_the_parents_saved_permission_and_account_boundary() {
        let (handler, _root) =
            super::super::tests::isolated_runtime_work_handler("derived-task-grant");
        let backend = "https://original.example";
        let mut parent = task_with_saved_role_grant(&handler.device_id);
        parent.runtime_handle["origin"]["standInId"] = json!("@primary");
        let expected = StandInTaskPermissions::deserialize(
            &json!({"permissionMode":"workspace-write","commandApproval":"ai"}),
        )
        .unwrap();
        let connection = ConnectionConfig {
            backend_url: backend.into(),
            auth_token: "authenticated-test-connection".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        let inherited = handler
            .inherited_task_permissions(&parent, Some(&connection))
            .await
            .unwrap();
        assert_eq!(inherited.permissions, expected);
        assert!(inherited.account == ControlAccountScope::new(7));

        let other_account = ConnectionConfig {
            authenticated_user_id: Some(8),
            ..connection.clone()
        };
        let other_entry = ConnectionConfig {
            backend_url: "https://replacement.example".into(),
            ..connection.clone()
        };
        for connection in [None, Some(&other_account)] {
            let error = handler
                .inherited_task_permissions(&parent, connection)
                .await
                .err()
                .unwrap();
            assert_eq!(error.code, "permission_denied");
        }
        let inherited = handler
            .inherited_task_permissions(&parent, Some(&other_entry))
            .await
            .unwrap();
        assert_eq!(inherited.permissions, expected);
        assert!(inherited.account == ControlAccountScope::new(7));

        let mut foreign = parent.clone();
        foreign.runtime_handle["origin"]["deviceId"] = json!("another-device");
        let error = handler
            .inherited_task_permissions(&foreign, Some(&connection))
            .await
            .err()
            .unwrap();
        assert_eq!(error.code, "permission_denied");

        parent.runtime_handle["origin"]["userId"] = json!(0);
        parent.runtime_handle["executionRequest"]["user_id"] = json!(0);
        parent.runtime_handle["executionRequest"]["standInDelegation"]["userId"] = json!(0);
        parent
            .runtime_handle
            .as_object_mut()
            .unwrap()
            .remove("standInTaskPermissionsAccount");
        let local = handler
            .inherited_task_permissions(&parent, None)
            .await
            .unwrap();
        assert_eq!(local.permissions, expected);
        assert!(local.account.is_none());
    }

    #[tokio::test]
    async fn project_bound_primary_tasks_apply_and_pass_on_their_saved_permission() {
        let (handler, _root) =
            super::super::tests::isolated_runtime_work_handler("project-bound-task-grant");
        let backend = "https://original.example";
        let connection = ConnectionConfig {
            backend_url: backend.into(),
            auth_token: "authenticated-test-connection".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        let expected = StandInTaskPermissions::deserialize(
            &json!({"permissionMode":"workspace-write","commandApproval":"ai"}),
        )
        .unwrap();
        for project_store in ["local", "cloud"] {
            let mut parent = task_with_saved_role_grant(&handler.device_id);
            let branch =
                json!({"root":"branch","ancestors":["parent"],"roles":["@owner","@primary"]});
            let origin = &mut parent.runtime_handle["origin"];
            origin["standInId"] = json!("@primary");
            origin["cloudProjectId"] = json!("project");
            origin["projectStore"] = json!(project_store);
            origin["roleDelegation"] = branch.clone();
            parent.runtime_handle["executionRequest"]["standInDelegation"]["roleDelegation"] =
                branch;
            let inherited = handler
                .inherited_task_permissions(&parent, Some(&connection))
                .await
                .unwrap();
            assert_eq!(inherited.permissions, expected);
            assert!(inherited.account == ControlAccountScope::new(7));

            handler.store.upsert_task(parent.clone());
            let mut request = ExecutionRequest::default();
            request
                .extra
                .insert("origin".into(), parent.runtime_handle["origin"].clone());
            let source = StandInPermissionAdmission::NewTask {
                input: TaskStartInput::Other,
                has_grant: true,
            };
            let mut turn = SpawnTurnRequest::new("task".into(), "codex".into(), request);
            if let Some(value) = source.permission_source(&turn).queued_value() {
                turn.request
                    .extra
                    .insert("useSavedStandInTaskPermissions".into(), value);
            }
            handler.bind_saved_task_grant_account(&mut turn, true);
            handler
                .apply_stand_in_turn_permissions(&mut turn, None)
                .unwrap();
            assert_eq!(turn.request.stand_in_task_permissions, Some(expected));

            let mut unrelated = parent.clone();
            unrelated.runtime_handle["origin"]["standInId"] = json!("specialist");
            assert!(task_permissions(&unrelated).is_none());
            unrelated = parent.clone();
            unrelated.runtime_handle["executionRequest"]["standInDelegation"]["roleDelegation"] =
                json!({"root":"unrelated-branch"});
            assert!(task_permissions(&unrelated).is_none());
            parent
                .runtime_handle
                .as_object_mut()
                .unwrap()
                .remove(TASK_PERMISSIONS);
            assert!(task_permissions(&parent).is_none());
        }
    }

    #[tokio::test]
    async fn shared_role_admission_checks_the_grant_before_acknowledging_a_turn() {
        let (handler, root) =
            super::super::tests::isolated_runtime_work_handler("bound-role-grant");
        handler
            .store
            .upsert_task(task_with_saved_role_grant(&handler.device_id));
        let turn = || {
            let mut request = ExecutionRequest::default();
            request.extra.insert(
                SAVED_TASK_GRANT_ACCOUNT.into(),
                json!({
                    "controlUserId":7
                }),
            );
            let mut turn = SpawnTurnRequest::new("task".into(), "codex".into(), request);
            turn.resume_thread_id = Some("native-thread".into());
            turn
        };
        let connection = |url: &str, user| ConnectionConfig {
            backend_url: url.into(),
            authenticated_user_id: user,
            auth_token: "wg-authenticated".into(),
            ..Default::default()
        };
        let foreign = connection("https://replacement.example", Some(8));
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&foreign),
            Some(8),
        ));
        *handler.backend_connection.lock().unwrap() = Some(foreign);
        for source in [
            StandInPermissionSource::OwnerTurn,
            StandInPermissionSource::SavedTask,
            StandInPermissionSource::ControlSavedTask(ControlAccountScope::new(7).unwrap()),
        ] {
            assert_eq!(
                handler
                    .schedule_turn(turn(), TurnAdmission::Normal, source)
                    .await
                    .unwrap_err()
                    .code,
                "permission_denied"
            );
        }

        *handler.backend_connection.lock().unwrap() = None;
        assert!(handler
            .schedule_turn(
                turn(),
                TurnAdmission::Normal,
                StandInPermissionSource::SavedTask
            )
            .await
            .unwrap());
        assert!(handler
            .turn_scheduler
            .lock()
            .unwrap()
            .queued_position("task")
            .is_some());
        assert!(handler
            .turn_scheduler
            .lock()
            .unwrap()
            .take_available()
            .is_empty());
        let verified = connection("https://original.example", Some(7));
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&verified),
            Some(7),
        ));
        *handler.backend_connection.lock().unwrap() = Some(verified);
        let mut ready = handler
            .turn_scheduler
            .lock()
            .unwrap()
            .take_available()
            .pop()
            .unwrap();
        assert!(handler
            .validate_saved_task_grant_account(&ready.local_task_id, &ready.request)
            .unwrap()
            .is_some());
        handler
            .apply_stand_in_turn_permissions(&mut ready, None)
            .unwrap();
        assert_eq!(
            ready.request.stand_in_task_permissions,
            Some(
                StandInTaskPermissions::deserialize(
                    &json!({"permissionMode":"workspace-write","commandApproval":"ai"})
                )
                .unwrap()
            )
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn private_conversation_requires_the_saved_identity_and_its_task_binding() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let identity = super::super::stand_in_conversations::conversation_task_id(7, None);
        let origin = json!({"type":"stand_in_identity","userId":7,"deviceId":"mac"});
        let saved = |id: &str| {
            let mut link =
                RuntimeTaskLink::new_pending(id.into(), "/tmp/task".into(), "Task".into());
            link.runtime_handle = json!({"origin":origin,"executionRequest":{"user_id":7}});
            link
        };
        let mut original = saved(&identity);
        original.status = "archived".into();
        handler.store.upsert_task(original);
        let replacement = handler
            .store
            .reserve_identity_conversation(&identity)
            .unwrap();
        assert_ne!(replacement, identity);
        handler.store.upsert_task(saved(&replacement));
        handler.store.upsert_task(saved("unbound"));
        let full_reads = handler.store.full_task_read_count();

        for (id, submitted, expected) in [
            (replacement.as_str(), origin.clone(), true),
            ("unbound", origin.clone(), false),
            (
                replacement.as_str(),
                json!({"type":"stand_in_identity","userId":8,"deviceId":"mac"}),
                false,
            ),
        ] {
            let mut request = ExecutionRequest::default();
            request.extra.insert("origin".into(), submitted);
            let mut turn = SpawnTurnRequest::new(id.into(), "codex".into(), request);
            handler
                .apply_stand_in_turn_permissions(&mut turn, None)
                .unwrap();
            assert_eq!(turn.request.stand_in_private_conversation, expected);
        }
        assert_eq!(handler.store.full_task_read_count(), full_reads);
    }

    #[test]
    fn saved_grant_comparison_keeps_account_and_issue_identity_across_entry_points() {
        let queued = json!({
            "controlUserId": 7, "controlBackendUrl": "https://old.example", "issueIdentity": "issue-a"
        });
        let current = json!({"controlUserId": 7, "issueIdentity": "issue-a"});
        assert!(same_saved_permission_account(Some(&queued), Some(&current)));
        for mismatched in [
            json!({"controlUserId": 8, "issueIdentity": "issue-a"}),
            json!({"controlUserId": 7, "issueIdentity": "issue-b"}),
            json!({"controlUserId": 7}),
        ] {
            assert!(!same_saved_permission_account(
                Some(&queued),
                Some(&mismatched)
            ));
        }
        assert!(!same_saved_permission_account(Some(&queued), None));
    }

    #[tokio::test]
    async fn an_account_changes_a_role_grant_through_any_entry_point() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        handler
            .store
            .upsert_task(task_with_saved_role_grant(&handler.device_id));
        let update = json!({"taskId":"task","userId":7,
            "taskPermissions":{"permissionMode":"read-only"}});
        let connection = |url: &str| ConnectionConfig {
            backend_url: url.into(),
            auth_token: "authenticated".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        for (url, owner) in [
            ("https://other.example", Some(8)),
            ("https://first.example", Some(7)),
        ] {
            let verified = ConnectionConfig {
                authenticated_user_id: owner,
                ..connection(url)
            };
            *handler.verified_connection_owner.lock().unwrap() = Some((
                super::super::runtime_owner::connection_owner_key(&verified),
                owner,
            ));
            *handler.backend_connection.lock().unwrap() = Some(verified);
            if owner == Some(8) {
                assert_eq!(
                    handler
                        .set_stand_in_task_permissions(update.clone())
                        .await
                        .unwrap_err()
                        .code,
                    "permission_denied"
                );
                continue;
            }
            let result = handler
                .set_stand_in_task_permissions(update.clone())
                .await
                .unwrap();
            assert_eq!(result["taskPermissions"]["permissionMode"], "read-only");
            let restore = json!({"taskId":"task","userId":7,
                "taskPermissions":{"permissionMode":"workspace-write"}});
            handler
                .set_stand_in_task_permissions(restore)
                .await
                .unwrap();
        }
    }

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
        let scope_for = |user| ControlAccountScope::new(user).unwrap();
        let first = scope_for(7);
        assert!(!control_target_saved_permissions(&link, &first, "mac"));
        link.runtime_handle[TASK_PERMISSIONS] =
            json!({"permissionMode":"workspace-write","commandApproval":"ai"});
        link.runtime_handle["standInTaskPermissionsAccount"] =
            StandInPermissionSource::ControlSavedTask(first.clone())
                .queued_value()
                .unwrap();
        assert!(control_target_saved_permissions(&link, &first, "mac"));
        assert!(!control_target_saved_permissions(
            &link,
            &scope_for(8),
            "mac"
        ));
        assert!(!control_target_saved_permissions(
            &link,
            &first,
            "other-device"
        ));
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
        let connection = |backend: &str, user| ConnectionConfig {
            backend_url: backend.to_owned(),
            auth_token: "wg-connection-token".to_owned(),
            authenticated_user_id: Some(user),
            ..Default::default()
        };
        let original = connection("https://first.example", 7);
        let scope = ControlAccountScope::from_connection(&original).unwrap();
        let marker = StandInPermissionSource::ControlSavedTask(scope.clone())
            .queued_value()
            .unwrap();
        assert_eq!(marker, json!({"controlUserId":7}));
        let admission = |control_target_scope| StandInPermissionAdmission::Message {
            owner: Some(OwnerMessage::AuthenticatedControl(scope.clone())),
            control_target_scope,
            reply: false,
            role_attempt: false,
            role_result: false,
        };
        assert!(matches!(
            admission(Some(scope.clone())).permission_source(&turn),
            StandInPermissionSource::ControlSavedTask(saved) if saved == scope
        ));
        assert!(matches!(
            admission(None).permission_source(&turn),
            StandInPermissionSource::SourcePolicy
        ));
        turn.request
            .extra
            .insert("standInAutomatic".into(), json!(true));
        assert!(matches!(
            admission(Some(scope.clone())).permission_source(&turn),
            StandInPermissionSource::SourcePolicy
        ));
        turn.request.extra.remove("standInAutomatic");
        for (user, expected_permission) in [(7, Some(expected)), (8, None)] {
            turn.request.extra.insert(
                "useSavedStandInTaskPermissions".into(),
                json!({"controlUserId": user}),
            );
            handler
                .apply_stand_in_turn_permissions(&mut turn, None)
                .unwrap();
            assert_eq!(turn.request.stand_in_task_permissions, expected_permission);
            assert!(!turn.request.owner_stand_in_chat);
        }

        turn.request
            .extra
            .insert("useSavedStandInTaskPermissions".into(), marker);
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&original),
            Some(7),
        ));
        *handler.backend_connection.lock().unwrap() = Some(original);
        handler
            .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
            .unwrap();
        let foreign = connection("https://first.example", 8);
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&foreign),
            Some(8),
        ));
        *handler.backend_connection.lock().unwrap() = Some(foreign);
        assert_eq!(
            handler
                .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
                .unwrap_err()
                .code,
            "permission_denied",
        );
        let other_entry = connection("https://second.example", 7);
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&other_entry),
            Some(7),
        ));
        *handler.backend_connection.lock().unwrap() = Some(other_entry);
        assert!(handler
            .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
            .unwrap()
            .is_some());
        *handler.backend_connection.lock().unwrap() = None;
        assert_eq!(
            handler
                .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
                .unwrap_err()
                .code,
            CONTROL_ACCOUNT_PENDING,
        );
        let restored = connection("https://first.example", 7);
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&restored),
            Some(7),
        ));
        *handler.backend_connection.lock().unwrap() = Some(restored);
        turn.request.extra.insert(
            "useSavedStandInTaskPermissions".into(),
            json!({"controlUserId":7}),
        );
        assert!(handler
            .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
            .unwrap()
            .is_some());
        for legacy in [Value::Bool(true), json!("owner-turn")] {
            turn.request
                .extra
                .insert("useSavedStandInTaskPermissions".into(), legacy);
            handler
                .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
                .unwrap();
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
    async fn local_and_remote_role_grants_keep_the_same_verified_account_scope() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend_url = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/api/users/me",
            axum::routing::get(|| async { axum::Json(json!({"id":7})) }),
        ).route(
            "/api/v1/personal-assistant",
            axum::routing::get(|| async {
                axum::Json(json!({
                    "roleId":"review",
                    "taskPermissions":{"permissionMode":"workspace-write","commandApproval":"ai"}
                }))
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let handler = RuntimeWorkRpcHandler::new("mac", "unused");
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            backend_url: backend_url.clone(),
            auth_token: "runtime-token".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        });
        let local = handler
            .assistant_creation_permissions(
                Some(7),
                &json!({"id":"review"}),
                AssistantPermissionAuthority::LocalRoleGrant,
            )
            .await
            .unwrap()
            .unwrap();
        let expected = StandInTaskPermissions::deserialize(
            &json!({"permissionMode":"workspace-write","commandApproval":"ai"}),
        )
        .unwrap();
        let remote = InitialStandInPermissions::from_account(expected, 7);
        assert_eq!(local.permissions, remote.permissions);
        assert!(local.account.is_some() && local.account == remote.account);
        handler
            .backend_connection
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .authenticated_user_id = Some(8);
        assert_eq!(
            handler
                .assistant_creation_permissions(
                    Some(8),
                    &json!({"id":"review"}),
                    AssistantPermissionAuthority::LocalRoleGrant,
                )
                .await
                .err()
                .unwrap()
                .code,
            "permission_denied",
        );
        server.abort();
    }

    #[tokio::test]
    async fn issue_permission_override_requires_the_owned_durable_binding() {
        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        handler.task_store_path = Arc::new(root.path().join("tasks.sqlite"));
        handler.turn_queue_path = Arc::new(root.path().join("turn-queue.json"));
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
        *handler.backend_connection.lock().unwrap() = Some(connection.clone());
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
        let notification = json!({"taskId":"issue-chat","includeTaskPermissions":false});
        let snapshot = handler
            .get_task_with_active_provider(&notification)
            .await
            .unwrap();
        let handle = &snapshot["task"]["runtimeHandle"];
        assert_eq!(handle["origin"]["loopItemId"], "issue");
        assert!(handle.get(TASK_PERMISSIONS).is_none());
        assert!(handle.get("taskPermissionsError").is_none());
        let mut workspace_override = update(7);
        workspace_override[TASK_PERMISSIONS] = json!({"permissionMode":"workspace-write"});
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&connection),
            Some(7),
        ));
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

        let snapshot = handler
            .get_task_with_active_provider(&notification)
            .await
            .unwrap();
        assert!(snapshot["task"]["runtimeHandle"]
            .get(TASK_PERMISSIONS)
            .is_none());
        let opened = handler
            .get_task_with_active_provider(&json!({"taskId":"issue-chat"}))
            .await
            .unwrap();
        assert_eq!(
            opened["task"]["runtimeHandle"][TASK_PERMISSIONS],
            updated[TASK_PERMISSIONS]
        );

        let current_task = handler.local_task_link("issue-chat").unwrap();
        assert!(!inherited_task_permission_inputs_match(
            &updated_task,
            &current_task,
        ));
        let child = RuntimeTaskLink::new_pending("child".into(), "".into(), "Child".into());
        assert!(handler
            .store
            .try_upsert_task_if_source_matches(child, Some("issue-chat"), None, |current| {
                current.is_some_and(|current| {
                    inherited_task_permission_inputs_match(&updated_task, current)
                })
            })
            .unwrap()
            .is_none());
        assert!(handler.local_task_link("child").is_none());
        let updated_task = current_task;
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

        let mut turn = SpawnTurnRequest::new(
            "issue-chat".into(),
            "codex".into(),
            ExecutionRequest::default(),
        );
        turn.bind_task_kind(&handler.store);
        turn.request
            .extra
            .insert("automaticStandIn".into(), json!(true));
        handler.bind_saved_task_grant_account(&mut turn, false);
        assert_eq!(
            turn.request.extra[SAVED_TASK_GRANT_ACCOUNT]["issueIdentity"],
            identity
        );
        let mut resource_event = turn.clone();
        resource_event
            .request
            .extra
            .insert("resource_event_keys".into(), json!(["source"]));
        handler.bind_saved_task_grant_account(&mut resource_event, false);
        assert!(!resource_event
            .request
            .extra
            .contains_key(SAVED_TASK_GRANT_ACCOUNT));
        *handler.verified_connection_owner.lock().unwrap() = None;
        assert_eq!(
            handler
                .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
                .unwrap_err()
                .code,
            CONTROL_ACCOUNT_PENDING,
        );
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&connection),
            Some(7),
        ));
        assert!(handler
            .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
            .unwrap()
            .is_some());
        let mut compiled_issue = turn.request.clone();
        compiled_issue.auth_token = Some("scoped-issue-token".into());
        let validate_compiled = |request: &ExecutionRequest| {
            handler.validate_saved_task_grant_account(&turn.local_task_id, request)
        };
        assert_eq!(
            validate_compiled(&compiled_issue).unwrap_err().code,
            "permission_denied"
        );
        compiled_issue.extra.insert(
            super::super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT.into(),
            json!({"controlUserId":7,"taskId":"other-issue"}),
        );
        assert_eq!(
            validate_compiled(&compiled_issue).unwrap_err().code,
            "permission_denied"
        );
        compiled_issue
            .extra
            .get_mut(super::super::runtime_rpc::COMPILED_CONTINUATION_ACCOUNT)
            .unwrap()["taskId"] = json!(turn.local_task_id);
        let verified = validate_compiled(&compiled_issue).unwrap();
        handler.apply_backend_connection_with_snapshot(&mut compiled_issue, verified, false);
        assert_eq!(
            compiled_issue.auth_token.as_deref(),
            Some("scoped-issue-token")
        );
        assert!(compiled_issue.runtime_auth_token.is_none());
        assert!(handler
            .apply_stand_in_turn_permissions(&mut turn, None)
            .is_ok());
        let foreign = ConnectionConfig {
            authenticated_user_id: Some(8),
            ..connection.clone()
        };
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&foreign),
            foreign.authenticated_user_id,
        ));
        *handler.backend_connection.lock().unwrap() = Some(foreign);
        assert_eq!(
            handler
                .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            handler
                .schedule_turn(
                    turn.clone(),
                    TurnAdmission::Continuation,
                    StandInPermissionSource::SourcePolicy
                )
                .await
                .unwrap_err()
                .code,
            "permission_denied",
        );
        // The same account through another HTTP entry point keeps the saved grant.
        let other_entry = ConnectionConfig {
            backend_url: "http://other-backend.invalid".to_owned(),
            ..connection.clone()
        };
        *handler.verified_connection_owner.lock().unwrap() = Some((
            super::super::runtime_owner::connection_owner_key(&other_entry),
            other_entry.authenticated_user_id,
        ));
        let _placement = super::super::stand_in_lifecycle::fixture_execution_placement_relay(
            &handler,
            other_entry.backend_url.clone(),
            7,
            "mac",
            &["review"],
            true,
        );
        *handler.backend_connection.lock().unwrap() = Some(other_entry);
        assert!(handler
            .validate_saved_task_grant_account(&turn.local_task_id, &turn.request)
            .unwrap()
            .is_some());
        assert!(handler
            .schedule_turn(
                turn.clone(),
                TurnAdmission::Continuation,
                StandInPermissionSource::SourcePolicy
            )
            .await
            .unwrap());
        let mut local_task = updated_task;
        local_task.runtime_handle["origin"]["projectStore"] = json!("local");
        local_task.runtime_handle["origin"]
            .as_object_mut()
            .unwrap()
            .remove("backendUrl");
        handler.store.upsert_task(local_task);
        turn.bind_task_kind(&handler.store);
        handler.bind_saved_task_grant_account(&mut turn, false);
        *handler.backend_connection.lock().unwrap() = None;
        assert!(handler
            .apply_stand_in_turn_permissions(&mut turn, None)
            .is_ok());
        *handler.backend_connection.lock().unwrap() = Some(ConnectionConfig {
            authenticated_user_id: Some(8),
            ..connection
        });
        assert_eq!(
            handler
                .apply_stand_in_turn_permissions(&mut turn, None)
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }

    #[test]
    fn unbound_issue_keeps_saved_manual_review_without_full_access() {
        use crate::protocol::StandInCommandApproval;

        let root = tempfile::tempdir().unwrap();
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(root.path().join("runtime.json"));
        let origin = json!({
            "type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
            "deviceId":"mac","userId":0,"standInId":"review","projectStore":"local",
            "cloudProjectId":"p","loopItemId":"issue"
        });
        let mut task = RuntimeTaskLink::new_pending("unbound".into(), "".into(), "Issue".into());
        task.runtime_handle = json!({
            "origin":origin,
            "executionRequest":{"user_id":0},
            "taskPermissions":{"permissionMode":"full-access","commandApproval":"manual"}
        });
        handler.store.upsert_task(task.clone());
        let mut request = ExecutionRequest::default();
        request.extra.insert("origin".into(), origin);
        let mut turn = SpawnTurnRequest::new("unbound".into(), "codex".into(), request);

        handler
            .apply_stand_in_turn_permissions(&mut turn, None)
            .unwrap();
        assert_eq!(turn.request.stand_in_task_permissions, None);
        assert_eq!(
            turn.request.stand_in_command_approval,
            Some(StandInCommandApproval::Manual)
        );

        task.runtime_handle[TASK_PERMISSIONS] = json!({"permissionMode":"full-access"});
        handler.store.upsert_task(task);
        handler
            .apply_stand_in_turn_permissions(&mut turn, None)
            .unwrap();
        assert_eq!(turn.request.stand_in_task_permissions, None);
        assert_eq!(turn.request.stand_in_command_approval, None);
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
        let permission_revision = || {
            handler
                .store
                .read_task(
                    "specialist",
                    stand_in_task_permissions::task_permission_revision,
                )
                .flatten()
                .unwrap()
        };
        let workspace_write_revision = permission_revision();
        assert_ne!(workspace_write_revision, uuid::Uuid::nil());

        let read_only = update("specialist", 7, "read-only");
        let restored = handler.handle_runtime_rpc(read_only.clone()).await.unwrap();
        assert!(revision(&restored) > revision(&saved));
        let restored_permission_revision = permission_revision();
        assert_ne!(restored_permission_revision, workspace_write_revision);
        assert_eq!(
            handler.handle_runtime_rpc(read_only).await.unwrap(),
            restored
        );
        assert_eq!(permission_revision(), restored_permission_revision);
        let reloaded = RuntimeWorkStore::new(index).get_task("specialist").unwrap();
        assert_eq!(
            stand_in_task_permissions::task_permission_revision(&reloaded),
            Some(restored_permission_revision)
        );
        assert_eq!(
            json!(task_permissions(&reloaded).unwrap()),
            restored[TASK_PERMISSIONS]
        );
        assert_eq!(
            reloaded.snapshot_revision.as_deref(),
            restored["snapshotRevision"].as_str()
        );
    }

    #[tokio::test]
    async fn non_codex_specialists_require_an_explicit_owned_grant() {
        let root = tempfile::tempdir().unwrap();
        let index = root.path().join("runtime.json");
        let mut handler = RuntimeWorkRpcHandler::new("mac", "unused");
        handler.store = RuntimeWorkStore::new(index.clone());
        for runtime in ["claude_code", "acp"] {
            let mut link = RuntimeTaskLink::new_pending_with_runtime(
                runtime.into(),
                "".into(),
                runtime.into(),
                runtime,
            );
            let branch = json!({"root":"branch"});
            link.runtime_handle = json!({
                "origin":{"type":"stand_in_task","initiatedBy":"stand_in","deviceId":"mac","userId":7,"sourceTaskId":"parent","roleDelegation":branch},
                "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":"parent","roleDelegation":branch}},
            });
            assert_eq!(task_permissions(&link), None);
            let owner_permissions = |task: &RuntimeTaskLink| {
                handler.store.upsert_task(task.clone());
                let mut turn = SpawnTurnRequest::new(
                    runtime.into(),
                    runtime.into(),
                    ExecutionRequest::default(),
                );
                turn.request.extra.insert(
                    "useSavedStandInTaskPermissions".into(),
                    StandInPermissionSource::OwnerTurn.queued_value().unwrap(),
                );
                handler.bind_saved_task_grant_account(&mut turn, false);
                handler
                    .apply_stand_in_turn_permissions(&mut turn, None)
                    .unwrap();
                turn.request.stand_in_task_permissions
            };
            assert_eq!(owner_permissions(&link), None);
            link.runtime_handle[TASK_PERMISSIONS] = json!({"permissionMode":"read-only"});
            assert_eq!(
                owner_permissions(&link),
                Some(StandInTaskPermissions::default())
            );
            assert_eq!(
                task_permissions(&link),
                Some(StandInTaskPermissions::default())
            );

            let mut source = link.clone();
            source.runtime_handle["executionRequest"]["standInDelegation"]["sourceMessageId"] =
                json!("external-event");
            assert_eq!(task_permissions(&source), None);
            let mut wrong_branch = link.clone();
            wrong_branch.runtime_handle["executionRequest"]["standInDelegation"]
                ["roleDelegation"] = json!({"root":"another-branch"});
            assert_eq!(task_permissions(&wrong_branch), None);
            let mut forked = link.clone();
            forked.parent = Some(json!({"taskId":"other"}));
            assert_eq!(task_permissions(&forked), None);
            let mut ephemeral = link.clone();
            ephemeral.ephemeral = true;
            assert_eq!(task_permissions(&ephemeral), None);

            let request = json!({"method":"runtime.tasks.permissions.set","payload":{
                "taskId":runtime,"userId":7,"taskPermissions":{"permissionMode":"workspace-write"}
            }});
            let result = handler.handle_runtime_rpc(request).await.unwrap();
            let reloaded = RuntimeWorkStore::new(index.clone())
                .get_task(runtime)
                .unwrap();
            assert_eq!(
                json!(task_permissions(&reloaded).unwrap()),
                result[TASK_PERMISSIONS]
            );
        }
    }
}
