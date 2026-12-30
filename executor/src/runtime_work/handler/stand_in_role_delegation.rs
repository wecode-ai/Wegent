//! Specialist tasks share the existing stand-in task lifecycle.
use super::stand_in_role_dependencies::{
    role_settings_changed, RoleAttemptAdmission, RoleAttemptInput,
};
use super::stand_in_task_permissions::AssistantPermissionAuthority;
use super::stand_in_task_results::completion_generation;
use super::stand_in_tasks::required;
use super::*;
use crate::task_runtime::personal_stand_in::{
    stand_in_team, supports_issue_role_delegation, supports_role_delegation,
    supports_task_derivation, team_scope_id,
};
use crate::task_runtime::{
    mcp::StandInMcpIdentity, personal_stand_in::stand_in_identities, TaskRuntimeError,
};
use crate::workbench_control::read_budget::ReadBudget;
use sha2::{Digest, Sha256};

use super::control::connection_events::ci;

mod branches;
mod continuation;
mod coordination;
mod dynamic;
mod issue_launch;
mod issue_scope;
use continuation::role_dependencies;
pub(super) use continuation::RoleContinuationAdmission;
pub(super) use coordination::{
    coordination_is_current, formal_coordination_assignment, issue_coordination_scope,
    validate_coordination_assignment,
};
use issue_launch::IssueRoleCheck;
pub(super) use issue_scope::retain_issue_coordination_grant;
mod remote;

pub(super) const MAX_ROLE_TASKS: usize = 16;
pub(super) const OWNER_GRANT: &str = "ownerDelegationGrant";
pub(super) const ISSUE_GRANT: &str = "issueDelegationGrant";
const ROLE_RELAY_TIMEOUT_MS: u64 = 45_000;

pub(super) struct VerifiedIssueRoleLaunch {
    check: IssueRoleCheck,
    pub(super) user: i64,
    connection: Option<ConnectionConfig>,
    intent: Value,
    attempt: u64,
}

pub(super) struct AssistantTaskReservation<'a> {
    pub store: &'a LocalTaskStore,
    pub task_id: &'a str,
    pub user: i64,
    pub root: &'a str,
    pub intent: &'a Value,
}

pub(super) fn has_bound_role_grant(intent: &Value) -> bool {
    intent.get(OWNER_GRANT).is_some() || intent.get(ISSUE_GRANT).is_some()
}

pub(super) fn denied() -> AppIpcError {
    AppIpcError::new(
        "permission_denied",
        "An owned personal assistant task is required",
    )
}

fn issue_channel_denied() -> AppIpcError {
    AppIpcError::new(
        "issue_channel_cross_device_disabled",
        "This assistant's Issue channel does not allow cross-device tasks",
    )
}

pub(super) fn owned_role_task(link: &RuntimeTaskLink, user: i64, device: &str) -> bool {
    let origin = &link.runtime_handle["origin"];
    !link.ephemeral
        && origin["userId"] == user
        && origin["deviceId"] == device
        && link.runtime_handle["executionRequest"]["user_id"] == user
}

fn matches_saved_role_delegation(task: &RuntimeTaskLink, request: &ExecutionRequest) -> bool {
    use crate::runtime_work::stand_in_task_permissions::task_permissions;

    let saved_origin = &task.runtime_handle["origin"];
    let Some(origin) = request.extra.get("origin") else {
        return false;
    };
    let Some(delegation) = request.extra.get("standInDelegation") else {
        return false;
    };
    let role = &saved_origin["roleDelegation"];
    role.is_object()
        && task_permissions(task)
            .is_some_and(|saved| Some(saved) == request.stand_in_task_permissions)
        && origin["roleDelegation"] == *role
        && delegation["roleDelegation"] == *role
        && ["userId", "sourceTaskId"]
            .into_iter()
            .all(|key| origin[key] == saved_origin[key] && delegation[key] == saved_origin[key])
        && origin["deviceId"] == saved_origin["deviceId"]
        && origin["standInId"] == saved_origin["standInId"]
        && ["sourceProvider", "workId", "cloudProjectId", "loopItemId"]
            .into_iter()
            .all(|key| origin[key].is_null())
        && delegation["sourceMessageId"].is_null()
        && crate::runtime_work::util::cloud_project_id(request).is_none()
}

pub(super) fn automatic_role_binding_matches(
    task: &RuntimeTaskLink,
    request: &ExecutionRequest,
) -> bool {
    use super::turns::StandInPermissionSource;
    use crate::runtime_work::stand_in_task_permissions::{
        task_permission_revision, TASK_PERMISSION_REVISION,
    };

    let queued_revision = request
        .extra
        .get(TASK_PERMISSION_REVISION)
        .and_then(Value::as_str)
        .and_then(|value| uuid::Uuid::parse_str(value).ok());
    queued_revision.is_some()
        && queued_revision == task_permission_revision(task)
        && matches!(
            StandInPermissionSource::from_queued_request(request),
            StandInPermissionSource::SavedTask
        )
        && !request.extra.contains_key("resource_event_keys")
        && request.extra.get("enable_tools") != Some(&Value::Bool(false))
        && request
            .extra
            .get("standInDelegation")
            .and_then(|delegation| delegation.get("readSources"))
            .is_none_or(|sources| sources.as_array().is_some_and(Vec::is_empty))
        && task.runtime_handle.get("standInTaskPermissionsAccount")
            == request.extra.get(super::turns::SAVED_TASK_GRANT_ACCOUNT)
        && (task.runtime_handle["origin"]["userId"] == 0
            || request
                .extra
                .contains_key(super::turns::SAVED_TASK_GRANT_ACCOUNT))
        && matches_saved_role_delegation(task, request)
}

pub(super) fn remote_role_intent_matches_link(link: &RuntimeTaskLink, intent: &Value) -> bool {
    role_intent_matches_link(link, intent)
        && link.runtime_handle["origin"]["sourceDeviceId"] == intent["sourceDevice"]
}

pub(super) fn role_intent_matches_link(link: &RuntimeTaskLink, intent: &Value) -> bool {
    let origin = &link.runtime_handle["origin"];
    origin["type"] == "stand_in_task"
        && origin["standInId"] == intent["roleId"]
        && origin["sourceTaskId"] == intent["sourceTaskId"]
        && origin["roleDelegation"] == intent["roleDelegation"]
}

impl RuntimeWorkRpcHandler {
    pub(super) fn validate_automatic_role_launch(
        &self,
        task: &str,
        request: &ExecutionRequest,
        permission_revision: Option<uuid::Uuid>,
    ) -> Result<(), AppIpcError> {
        use super::stand_in_tasks::role_attempt_command;
        use crate::runtime_work::stand_in_task_permissions::task_permission_revision;

        let delegation = request.extra.get("standInDelegation").ok_or_else(denied)?;
        let user = delegation["userId"].as_i64().ok_or_else(denied)?;
        let attempt = delegation["attempt"].as_u64().unwrap_or_default();
        if request
            .extra
            .get("runtime_command_id")
            .and_then(Value::as_str)
            != Some(role_attempt_command(task, attempt).as_str())
        {
            return Err(denied());
        }
        self.validate_stand_in_lifecycle(request, task)?;
        let account = self.validate_saved_task_grant_account(task, request)?;
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let row = store
            .stand_in_role_request(task, user)
            .map_err(super::stand_in::settings_error)?
            .filter(|row| {
                let intent = &row["intent"];
                row["attempt"].as_u64().unwrap_or_default() == attempt
                    && row["cancelRequested"] != true
                    && row["cancelGroup"] != true
                    && row["terminalError"].is_null()
                    && row["resultReceipt"].is_null()
                    && intent["targetDevice"] == self.device_id
                    && intent["followupSourcePolicy"] != true
                    && intent["followupRequestId"] == delegation["followupRequestId"]
            })
            .ok_or_else(denied)?;
        let intent = &row["intent"];
        let local = intent["sourceRoute"].is_null();
        if local {
            if intent["sourceDevice"] != self.device_id {
                return Err(denied());
            }
            self.validate_local_primary_followup(intent)?;
        } else if !account.as_ref().is_some_and(|connection| {
            intent["backendUrl"] == connection.backend_url
                && intent["backendUrl"] == delegation["sourceBackendUrl"]
                && intent["sourceRoute"] == delegation["sourceRoute"]
                && intent["sourceDevice"] == delegation["sourceDeviceId"]
        }) {
            return Err(denied());
        }
        self.store
            .read_task(task, |link| {
                owned_role_task(link, user, &self.device_id)
                    && !matches!(link.status.as_str(), "archived" | "cancelled")
                    && permission_revision.is_some()
                    && task_permission_revision(link) == permission_revision
                    && automatic_role_binding_matches(link, request)
                    && if local {
                        role_intent_matches_link(link, intent)
                    } else {
                        remote_role_intent_matches_link(link, intent)
                    }
            })
            .filter(|allowed| *allowed)
            .map(|_| ())
            .ok_or_else(denied)
    }

    pub(super) fn issue_delegation_grant(
        &self,
        user: i64,
        task: &str,
        root: &str,
    ) -> Result<Value, AppIpcError> {
        Ok(json!({"root":root,"rootTaskId":task,"userId":user}))
    }

    pub(super) async fn reserve_initial_assistant_task(
        &self,
        actor: &RuntimeTaskLink,
        caller_command: Option<&str>,
        reservation: AssistantTaskReservation<'_>,
    ) -> Result<Value, AppIpcError> {
        let requires_owner = reservation.intent["roleDelegation"]
            .get(ci::TARGET)
            .is_some();
        self.with_current_delegation_command(actor, caller_command, requires_owner, || {
            reservation
                .store
                .reserve_stand_in_role_request(
                    reservation.task_id,
                    reservation.user,
                    reservation.root,
                    reservation.intent,
                    MAX_ROLE_TASKS,
                )
                .map_err(reservation_error)
        })
        .await
    }

    pub(super) async fn assistant_dispatch_connection(
        &self,
        user: i64,
    ) -> Result<ConnectionConfig, AppIpcError> {
        let connection = self.require_runtime_connection()?;
        if self.connected_runtime_user(&connection).await? != user {
            return Err(denied());
        }
        Ok(connection)
    }

    pub(super) fn is_bound_issue_conversation(&self, link: &RuntimeTaskLink, user: i64) -> bool {
        let origin = &link.runtime_handle["origin"];
        if origin["userId"] != user {
            return false;
        }
        let issue_identity = super::stand_in_task_permissions::issue_conversation_identity(origin);
        self.store.issue_conversation(&issue_identity).as_deref()
            == Some(link.local_task_id.as_str())
    }

    pub(super) async fn validate_issue_delegation_context(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        settings: &Value,
        user: i64,
    ) -> Result<Value, AppIpcError> {
        self.validate_issue_task_source(store, actor, settings, user, None)
            .await
            .map(|(issue, _)| issue)
    }

    pub(super) async fn validate_issue_task_source(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        settings: &Value,
        user: i64,
        device: Option<&str>,
    ) -> Result<(Value, bool), AppIpcError> {
        self.check_issue_source(
            store,
            actor,
            settings,
            user,
            device,
            IssueRoleCheck::Delegation,
        )
        .await
    }

    pub(super) async fn authorize_issue_task_execution(
        &self,
        actor: &RuntimeTaskLink,
        user: i64,
        device: Option<&str>,
    ) -> Result<bool, AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let settings = store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(super::stand_in::settings_error)?;
        self.validate_issue_task_source(&store, actor, &settings, user, device)
            .await
            .map(|(_, cross_device)| cross_device)
    }

    pub(super) fn validate_issue_delegation_source(
        &self,
        actor: &RuntimeTaskLink,
        settings: &Value,
        user: i64,
    ) -> Result<Value, AppIpcError> {
        self.checked_issue_role(actor, settings, user, IssueRoleCheck::Delegation)
    }

    pub(super) fn has_current_stand_in_owner_request(&self, actor: &RuntimeTaskLink) -> bool {
        let owner = &actor.runtime_handle["executionRequest"]
            [super::stand_in_proposal_continuations::OWNER];
        owner["cancelled"] == false
            && self
                .current_stand_in_owner_request(&actor.local_task_id)
                .as_ref()
                == Some(owner)
    }

    pub(super) fn role_grant_is_authorized(&self, actor: &RuntimeTaskLink, intent: &Value) -> bool {
        if intent.get(OWNER_GRANT).is_some() {
            return self.owner_delegation_grant_is_valid(actor, intent);
        }
        if let Some(grant) = intent.get(ISSUE_GRANT) {
            return (self.delegation_grant_account_matches(actor, intent, grant)
                || (grant["userId"] == 0
                    && grant["backend"].is_null()
                    && intent["sourceRoute"].is_null()
                    && intent["targetDevice"]
                        .as_str()
                        .is_none_or(|device| self.stand_in_device_runs_here(device))
                    && intent["sourceTaskId"] == actor.local_task_id
                    && grant["root"] == intent["roleDelegation"]["root"]
                    && owned_role_task(actor, 0, &self.device_id)))
                && (supports_issue_role_delegation(&actor.runtime_handle["origin"])
                    || self
                        .admitted_delegation_grant(
                            actor,
                            grant["userId"].as_i64().unwrap_or(0),
                            ISSUE_GRANT,
                        )
                        .as_ref()
                        == Some(grant));
        }
        let origin = &actor.runtime_handle["origin"];
        let owner = &intent["ownerRequest"];
        // Issue delegation already revalidates the dedicated execution scope.
        supports_issue_role_delegation(origin)
            || (supports_task_derivation(origin)
                && origin["userId"] == 0
                && intent["sourceRoute"].is_null()
                && self.local_owner_derivation_without_grant(actor))
            || (owner.is_object()
                && owner
                    == &actor.runtime_handle["executionRequest"]
                        [super::stand_in_proposal_continuations::OWNER]
                && self.role_owner_request_is_current(actor, owner["commandId"].as_str()))
    }

    fn local_owner_derivation_without_grant(&self, actor: &RuntimeTaskLink) -> bool {
        // Older local Issue children have no grant. Only a known local owner
        // conversation can support derivation without an Issue or account grant.
        actor.runtime_handle["origin"]["roleDelegation"]["ancestors"]
            .get(0)
            .and_then(Value::as_str)
            .and_then(|task| self.local_task_link(task))
            .is_some_and(|root| {
                !matches!(root.status.as_str(), "archived" | "cancelled")
                    && supports_role_delegation(&root.runtime_handle["origin"])
                    && owned_role_task(&root, 0, &self.device_id)
                    && self.role_attempt_is_admitted(actor, 0, role_attempt(actor))
            })
    }

    pub(super) fn assistant_task_intent_is_authorized(
        &self,
        actor: &RuntimeTaskLink,
        intent: &Value,
    ) -> bool {
        let origin = &actor.runtime_handle["origin"];
        if supports_issue_role_delegation(origin) || supports_task_derivation(origin) {
            return self.role_grant_is_authorized(actor, intent);
        }
        if !supports_role_delegation(origin) {
            return false;
        }
        if intent["followupRequestId"].is_string() {
            self.primary_followup_is_authorized(
                &actor.local_task_id,
                &intent["followupOwnerRequest"],
            )
        } else {
            let owner = &intent["ownerRequest"];
            owner
                == &actor.runtime_handle["executionRequest"]
                    [super::stand_in_proposal_continuations::OWNER]
                && self.role_owner_request_is_current(actor, owner["commandId"].as_str())
                && self.role_grant_is_authorized(actor, intent)
        }
    }

    fn owner_delegation_grant_is_valid(&self, actor: &RuntimeTaskLink, intent: &Value) -> bool {
        let grant = &intent[OWNER_GRANT];
        if !self.delegation_grant_account_matches(actor, intent, grant) {
            return false;
        }
        if supports_role_delegation(&actor.runtime_handle["origin"]) {
            return grant["rootTaskId"] == actor.local_task_id
                && grant["ownerRequest"] == intent["ownerRequest"]
                && grant["ownerRequest"]["cancelled"] == false
                && self.stand_in_followup_is_after_last_stop(
                    &actor.local_task_id,
                    &grant["ownerRequest"],
                );
        }
        self.admitted_delegation_grant(actor, grant["userId"].as_i64().unwrap_or(0), OWNER_GRANT)
            .as_ref()
            == Some(grant)
    }

    fn delegation_grant_account_matches(
        &self,
        actor: &RuntimeTaskLink,
        intent: &Value,
        grant: &Value,
    ) -> bool {
        let Some(user) = actor.runtime_handle["origin"]["userId"].as_i64() else {
            return false;
        };
        let Some(connection) = self.backend_connection_snapshot().ok().flatten() else {
            return false;
        };
        user > 0
            && grant["userId"] == user
            && super::runtime_owner::usable_owner_credential(&connection)
            && connection
                .authenticated_user_id
                .is_none_or(|owner| owner == user)
            && super::runtime_owner::cached_connection_owner(
                &self.verified_connection_owner,
                &connection,
            )
            .is_none_or(|owner| owner == Some(user))
            && grant["root"] == intent["roleDelegation"]["root"]
            && intent["sourceTaskId"] == actor.local_task_id
            && owned_role_task(actor, user, &self.device_id)
    }

    pub(super) async fn verify_role_grant_connection(
        &self,
        connection: &ConnectionConfig,
        user: i64,
    ) -> Result<ConnectionConfig, AppIpcError> {
        self.verified_grant_connection()
            .await?
            .filter(|current| {
                current.backend_url == connection.backend_url
                    && current.auth_token == connection.auth_token
                    && current.authenticated_user_id == Some(user)
            })
            .ok_or_else(denied)
    }

    fn admitted_delegation_grant(
        &self,
        actor: &RuntimeTaskLink,
        user: i64,
        key: &str,
    ) -> Option<Value> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref()).ok()?;
        let (grant_key, row) = self
            .admitted_delegation_request(&store, actor, user)
            .ok()??;
        (grant_key == key).then(|| row["intent"][grant_key].clone())
    }

    pub(super) fn admitted_delegation_request(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        user: i64,
    ) -> Result<Option<(&'static str, Value)>, AppIpcError> {
        let request = self.bound_delegation_request(store, actor, user)?;
        if request.as_ref().is_some_and(|(_, row)| {
            !self.role_attempt_is_admitted(actor, user, row["attempt"].as_u64().unwrap_or(0))
        }) {
            return Err(denied());
        }
        Ok(request)
    }

    fn bound_delegation_request(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        user: i64,
    ) -> Result<Option<(&'static str, Value)>, AppIpcError> {
        let Some(row) = self.matching_delegation_request(store, actor, user)? else {
            return Ok(None);
        };
        let key = Self::delegation_grant_key(&row, user)?;
        Ok(key.map(|key| (key, row)))
    }

    fn matching_delegation_request(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        user: i64,
    ) -> Result<Option<Value>, AppIpcError> {
        let origin = &actor.runtime_handle["origin"];
        let branch = &origin["roleDelegation"];
        if origin["type"] != "stand_in_task" || branch["team"] == true {
            return Ok(None);
        }
        let Some(row) = store
            .stand_in_role_request(&actor.local_task_id, user)
            .map_err(super::stand_in::settings_error)?
        else {
            return Ok(None);
        };
        let parent = &row["intent"];
        if matches!(actor.status.as_str(), "archived" | "cancelled")
            || row["cancelRequested"] == true
            || row["cancelGroup"] == true
            || !row["terminalError"].is_null()
            || !role_intent_matches_link(actor, parent)
            || row["root"] != branch["root"]
        {
            return Err(denied());
        }
        Ok(Some(row))
    }

    fn delegation_grant_key(row: &Value, user: i64) -> Result<Option<&'static str>, AppIpcError> {
        let parent = &row["intent"];
        let (key, grant) = match (parent.get(OWNER_GRANT), parent.get(ISSUE_GRANT)) {
            (Some(grant), None) => (OWNER_GRANT, grant),
            (None, Some(grant)) => (ISSUE_GRANT, grant),
            (None, None) => return Ok(None),
            (Some(_), Some(_)) => return Err(denied()),
        };
        if grant["userId"] != user || grant["root"] != row["root"] {
            return Err(denied());
        }
        Ok(Some(key))
    }

    pub(super) fn local_owner_task_request(
        &self,
        store: &LocalTaskStore,
        task: &RuntimeTaskLink,
        user: i64,
    ) -> Result<Option<Value>, AppIpcError> {
        self.local_owner_task_request_with_scope(store, task, user, false)
    }

    pub(super) fn local_owner_history_task_request(
        &self,
        store: &LocalTaskStore,
        task: &RuntimeTaskLink,
        user: i64,
    ) -> Result<Option<Value>, AppIpcError> {
        self.local_owner_task_request_with_scope(store, task, user, true)
    }

    fn local_owner_task_request_with_scope(
        &self,
        store: &LocalTaskStore,
        task: &RuntimeTaskLink,
        user: i64,
        allow_local_history: bool,
    ) -> Result<Option<Value>, AppIpcError> {
        let origin = &task.runtime_handle["origin"];
        let branch = &origin["roleDelegation"];
        if origin["standInId"] != "@primary"
            || branch["roles"] != json!(["@owner", "@primary"])
            || branch["ancestors"] != json!([origin["sourceTaskId"]])
            || branch["rootDevice"] != self.device_id
            || branch["team"] == true
        {
            return Ok(None);
        }
        let Some(row) = self.matching_delegation_request(store, task, user)? else {
            return Ok(None);
        };
        let intent = &row["intent"];
        if intent["sourceDevice"] != self.device_id
            || intent["targetDevice"] != self.device_id
            || !intent["sourceRoute"].is_null()
            || !intent["execution"]["projectSpace"].is_null()
            || !intent["readSources"].as_array().is_some_and(Vec::is_empty)
        {
            return Ok(None);
        }
        let authorized = match Self::delegation_grant_key(&row, user)? {
            Some(OWNER_GRANT) => intent[OWNER_GRANT]["rootTaskId"] == origin["sourceTaskId"],
            None if allow_local_history && user == 0 => {
                intent["backendUrl"].is_null() && self.local_owner_derivation_without_grant(task)
            }
            _ => false,
        };
        Ok(authorized.then_some(row))
    }

    pub(super) fn revalidate_inherited_issue_grant<'a>(
        &'a self,
        actor: &'a RuntimeTaskLink,
        intent: &'a Value,
    ) -> impl Future<Output = Result<(), AppIpcError>> + Send + 'a {
        // Build the recursive relay future only for callers with an Issue grant.
        let verification = intent.get(ISSUE_GRANT).map(|_| {
            super::dispatch::boxed_rpc(|| {
                self.revalidate_issue_grant_within(
                    actor,
                    intent,
                    role_issue_budget(None),
                    intent["sourceRoute"].is_string(),
                    IssueRoleCheck::Delegation,
                )
            })
        });
        async move {
            match verification {
                Some(verification) => verification.await,
                None => Ok(()),
            }
        }
    }

    pub(super) async fn authorize_derived_task_device_catalog(
        &self,
        actor: &RuntimeTaskLink,
        user: i64,
        target: Option<&str>,
    ) -> Result<bool, AppIpcError> {
        if !owned_role_task(actor, user, &self.device_id)
            || !self.role_attempt_is_admitted(actor, user, role_attempt(actor))
        {
            return Err(denied());
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let Some((key, row)) = self.admitted_delegation_request(&store, actor, user)? else {
            return (user == 0 && self.local_owner_derivation_without_grant(actor))
                .then_some(true)
                .ok_or_else(denied);
        };
        if key != ISSUE_GRANT {
            return Ok(true);
        }
        self.authorize_inherited_issue_device(actor, &row["intent"][ISSUE_GRANT], target)
            .await
    }

    async fn authorize_inherited_issue_device(
        &self,
        actor: &RuntimeTaskLink,
        grant: &Value,
        target: Option<&str>,
    ) -> Result<bool, AppIpcError> {
        let mut intent = json!({
            "sourceTaskId":actor.local_task_id,
            "roleDelegation":actor.runtime_handle["origin"]["roleDelegation"],
        });
        intent[ISSUE_GRANT] = grant.clone();
        let remote = target.is_none_or(|device| !self.stand_in_device_runs_here(device));
        match self
            .revalidate_issue_grant_within(
                actor,
                &intent,
                role_issue_budget(None),
                remote,
                IssueRoleCheck::Delegation,
            )
            .await
        {
            Ok(()) => Ok(true),
            Err(error)
                if target.is_none() && error.code == "issue_channel_cross_device_disabled" =>
            {
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    async fn authorize_inherited_issue_role_target(
        &self,
        actor: &RuntimeTaskLink,
        grant: &Value,
        admission: RoleAttemptAdmission<'_, '_, '_>,
    ) -> Result<(), AppIpcError> {
        let user = grant["userId"].as_i64().ok_or_else(denied)?;
        let target = required(admission.intent, "targetDevice")?;
        // A relay can take time to verify the Issue on another executor.
        drop(admission.guard.take());
        let verified = super::dispatch::boxed_rpc(|| {
            self.authorize_inherited_issue_device(actor, grant, Some(target))
        })
        .await;
        *admission.guard = Some(admission.processing.lock().await);
        verified?;
        let current_settings = admission
            .store
            .read_personal_stand_in(user, &self.device_id)
            .map_err(super::stand_in::settings_error)?;
        if current_settings["version"] != *admission.settings_version {
            return Err(role_settings_changed());
        }
        let current = self
            .local_task_link(&actor.local_task_id)
            .ok_or_else(denied)?;
        let matching = self
            .admitted_delegation_request(admission.store, &current, user)?
            .is_some_and(|(key, row)| {
                key == ISSUE_GRANT
                    && row["intent"][ISSUE_GRANT] == *grant
                    && role_attempt(&current) == role_attempt(actor)
                    && current.runtime_handle["origin"] == actor.runtime_handle["origin"]
            });
        if !matching {
            return Err(denied());
        }
        Ok(())
    }

    async fn revalidate_issue_grant_within(
        &self,
        actor: &RuntimeTaskLink,
        intent: &Value,
        budget: ReadBudget,
        require_cross_device: bool,
        check: IssueRoleCheck,
    ) -> Result<(), AppIpcError> {
        let Some(grant) = intent.get(ISSUE_GRANT) else {
            return Ok(());
        };
        let user = grant["userId"].as_i64().ok_or_else(denied)?;
        if !self.role_grant_is_authorized(actor, intent) {
            return Err(denied());
        }
        if supports_issue_role_delegation(&actor.runtime_handle["origin"]) {
            if grant["rootTaskId"] != actor.local_task_id {
                return Err(denied());
            }
            return Ok(());
        }
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let (_, row) = self
            .admitted_delegation_request(&store, actor, user)?
            .filter(|(key, _)| *key == ISSUE_GRANT)
            .ok_or_else(denied)?;
        budget
            .read(
                &actor.local_task_id,
                "verify_delegated_issue",
                Box::pin(self.verify_role_issue_parent(
                    &store,
                    actor,
                    &row,
                    budget,
                    require_cross_device,
                    check,
                )),
            )
            .await
    }

    fn saved_issue_role_launch_request(
        &self,
        store: &LocalTaskStore,
        task_id: &str,
    ) -> Result<Option<(RuntimeTaskLink, Value)>, AppIpcError> {
        let Some(actor) = self
            .store
            .read_task(task_id, RuntimeTaskLink::event_identity_snapshot)
            .filter(|link| link.runtime_handle["origin"]["type"] == "stand_in_task")
        else {
            return Ok(None);
        };
        let user = actor.runtime_handle["origin"]["userId"]
            .as_i64()
            .ok_or_else(denied)?;
        Ok(self
            .admitted_delegation_request(store, &actor, user)?
            .filter(|(key, _)| *key == ISSUE_GRANT)
            .map(|(_, row)| (actor, row)))
    }

    pub(super) fn saved_issue_role_requires_launch_verification(
        &self,
        task_id: &str,
    ) -> Result<bool, AppIpcError> {
        let Some(user) = self
            .store
            .read_task(task_id, |link| {
                let origin = &link.runtime_handle["origin"];
                (origin["type"] == "stand_in_task")
                    .then(|| origin["userId"].as_i64())
                    .flatten()
            })
            .flatten()
        else {
            return Ok(false);
        };
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(super::stand_in::settings_error)?;
        Ok(store
            .stand_in_role_request(task_id, user)
            .map_err(super::stand_in::settings_error)?
            .is_some_and(|row| row["intent"].get(ISSUE_GRANT).is_some()))
    }

    pub(super) async fn verify_saved_issue_role_launch(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Result<VerifiedIssueRoleLaunch, AppIpcError> {
        self.verify_saved_issue_role(&turn.local_task_id, IssueRoleCheck::for_turn(turn))
            .await
    }

    pub(super) async fn verify_saved_issue_role_for_ci(
        &self,
        task_id: &str,
    ) -> Result<(), AppIpcError> {
        // Event delivery never inherits the owner's permission to continue a conversation.
        let proof = self
            .verify_saved_issue_role(task_id, IssueRoleCheck::Delegation)
            .await?;
        self.saved_issue_role_launch_still_current(task_id, Some(proof.attempt), &proof)
    }

    async fn verify_saved_issue_role(
        &self,
        task_id: &str,
        check: IssueRoleCheck,
    ) -> Result<VerifiedIssueRoleLaunch, AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(super::stand_in::settings_error)?;
        let (actor, row) = self
            .saved_issue_role_launch_request(&store, task_id)?
            .ok_or_else(denied)?;
        let grant = &row["intent"][ISSUE_GRANT];
        let user = grant["userId"].as_i64().ok_or_else(denied)?;
        let connection = if user == 0 && grant["backend"].is_null() {
            None
        } else {
            let connection = self.require_runtime_connection()?;
            Some(self.verify_role_grant_connection(&connection, user).await?)
        };
        let budget = role_issue_budget(None);
        // Keep the relay future out of the launch and CI timeout/select stack frames.
        budget
            .read(
                task_id,
                "verify_saved_issue_role_launch",
                Box::pin(self.verify_role_issue_parent(&store, &actor, &row, budget, false, check)),
            )
            .await?;
        Ok(VerifiedIssueRoleLaunch {
            check,
            user,
            connection,
            intent: row["intent"].clone(),
            attempt: row["attempt"].as_u64().unwrap_or_default(),
        })
    }

    pub(super) fn saved_issue_role_launch_still_current(
        &self,
        task_id: &str,
        turn_attempt: Option<u64>,
        proof: &VerifiedIssueRoleLaunch,
    ) -> Result<(), AppIpcError> {
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(super::stand_in::settings_error)?;
        let (_, current) = self
            .saved_issue_role_launch_request(&store, task_id)?
            .ok_or_else(denied)?;
        if turn_attempt != Some(proof.attempt)
            || (proof.connection.is_some()
                && self.backend_connection_snapshot()? != proof.connection)
            || current["attempt"].as_u64().unwrap_or_default() != proof.attempt
            || current["intent"] != proof.intent
        {
            return Err(denied());
        }
        if current["preparedCoordination"].is_object() || current["coordinatedResult"].is_object() {
            let parent = required(&proof.intent, "sourceTaskId")?;
            let current_scope = self
                .store
                .read_task(parent, |link| {
                    proof.check.matches_coordination(link, &current)
                })
                .unwrap_or(false);
            if !current_scope {
                return Err(denied());
            }
        }
        let target = required(&proof.intent, "targetDevice")?;
        let settings = store
            .read_personal_stand_in(proof.user, &self.device_id)
            .map_err(super::stand_in::settings_error)?;
        if proof.connection.is_none() {
            let root = required(&proof.intent[ISSUE_GRANT], "rootTaskId")?;
            let root = self
                .store
                .read_task(root, RuntimeTaskLink::shell_execution_snapshot)
                .ok_or_else(denied)?;
            if matches!(root.status.as_str(), "archived" | "cancelled") {
                return Err(denied());
            }
            self.checked_issue_role(&root, &settings, proof.user, proof.check)?;
        }
        if !self.stand_in_device_runs_here(target)
            || !stand_in_identities(&settings).iter().any(|role| {
                role["id"] == proof.intent["roleId"]
                    && role["enabled"] == true
                    && (role["id"] == "@primary" || self.stand_in_role_runs_here(role))
            })
        {
            return Err(AppIpcError::new(
                "role_unavailable",
                "Role is no longer enabled on this execution device",
            ));
        }
        Ok(())
    }

    async fn verify_role_issue_parent(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        row: &Value,
        budget: ReadBudget,
        require_cross_device: bool,
        check: IssueRoleCheck,
    ) -> Result<(), AppIpcError> {
        let parent = &row["intent"];
        let grant = &parent[ISSUE_GRANT];
        let user = grant["userId"].as_i64().ok_or_else(denied)?;
        let source = parent["sourceTaskId"].as_str().ok_or_else(denied)?;
        let connection = (user != 0)
            .then(|| self.require_runtime_connection())
            .transpose()?;
        if let Some(source_route) = parent["sourceRoute"].as_str() {
            let connection = connection.as_ref().ok_or_else(denied)?;
            let relay = self.open_role_relay(connection, budget).await?;
            let verified = relay
                .verify_role_task(
                    source_route,
                    json!({
                        "userId":user,"taskId":actor.local_task_id,"intent":parent,
                        "attempt":row["attempt"].as_u64().unwrap_or(0),
                        "resumeExistingTask":parent["followupRequestId"].is_string(),
                        "issueGrantTimeoutMs":budget.remaining().as_millis() as u64,
                        "requireIssueCrossDevice":require_cross_device,
                        "ownerContinuation":check == IssueRoleCheck::OwnerContinuation,
                    }),
                )
                .await;
            relay.close().await;
            let verified = verified?;
            if verified["issueChannelCrossDeviceAllowed"] == false {
                return Err(issue_channel_denied());
            }
            let authorized = match check {
                IssueRoleCheck::OwnerContinuation => verified["ownerContinuationVerified"] == true,
                IssueRoleCheck::Delegation => {
                    verified["verified"] == true && verified["roleGrantAuthorized"] == true
                }
            };
            if !authorized || self.backend_connection_snapshot()?.as_ref() != Some(connection) {
                return Err(denied());
            }
            return Ok(());
        }
        let original = self
            .store
            .read_task(source, RuntimeTaskLink::shell_execution_snapshot)
            .ok_or_else(denied)?;
        if !check.matches_coordination(&original, row) {
            return Err(denied());
        }
        if supports_issue_role_delegation(&original.runtime_handle["origin"]) {
            if grant["rootTaskId"] != original.local_task_id
                || (user == 0 && original.runtime_handle["origin"]["projectStore"] == "cloud")
            {
                return Err(denied());
            }
            let settings = store
                .read_personal_stand_in(user, &self.device_id)
                .map_err(super::stand_in::settings_error)?;
            let (issue, allowed) = self
                .check_issue_source(store, &original, &settings, user, None, check)
                .await?;
            check.validate_role_assignment(&original, &issue, row)?;
            if require_cross_device && !allowed {
                return Err(issue_channel_denied());
            }
            let current = self
                .store
                .read_task(source, RuntimeTaskLink::shell_execution_snapshot)
                .ok_or_else(denied)?;
            let current_settings = store
                .read_personal_stand_in(user, &self.device_id)
                .map_err(super::stand_in::settings_error)?;
            if matches!(current.status.as_str(), "archived" | "cancelled")
                || current.runtime_handle["origin"] != original.runtime_handle["origin"]
                || (connection.is_some() && self.backend_connection_snapshot()? != connection)
                || current_settings["version"] != settings["version"]
            {
                return Err(denied());
            }
            self.checked_issue_role(&current, &current_settings, user, check)?;
            return Ok(());
        }
        let parent_depth = original.runtime_handle["origin"]["roleDelegation"]["ancestors"]
            .as_array()
            .ok_or_else(denied)?
            .len();
        let child_depth = actor.runtime_handle["origin"]["roleDelegation"]["ancestors"]
            .as_array()
            .ok_or_else(denied)?
            .len();
        if parent_depth.checked_add(1) != Some(child_depth) {
            return Err(denied());
        }
        Box::pin(self.revalidate_issue_grant_within(
            &original,
            parent,
            budget,
            require_cross_device,
            check,
        ))
        .await
    }

    pub(super) fn role_owner_request_is_current(
        &self,
        actor: &RuntimeTaskLink,
        caller_command: Option<&str>,
    ) -> bool {
        let origin = &actor.runtime_handle["origin"];
        supports_role_delegation(origin)
            && continuation::matches_delegation_command(actor, caller_command, true)
            && self.has_current_stand_in_owner_request(actor)
    }

    pub(super) fn local_role_permission_authority(
        &self,
        actor: &RuntimeTaskLink,
        intent: &Value,
    ) -> AssistantPermissionAuthority {
        if self.role_grant_is_authorized(actor, intent) {
            AssistantPermissionAuthority::LocalRoleGrant
        } else {
            AssistantPermissionAuthority::SourcePolicy
        }
    }

    pub(super) async fn request_role_retry(&self, payload: Value) -> Result<Value, AppIpcError> {
        let user = super::runtime_owner::runtime_user(&payload)?;
        let conversation = super::stand_in_tasks::required(&payload, "taskId")?;
        let root = super::stand_in_tasks::required(&payload, "root")?;
        let id = super::stand_in_tasks::required(&payload, "branchTaskId")?;
        let attempt = payload["attempt"].as_u64().ok_or_else(denied)?;
        let reconciliation = self.task_send_gate(&format!("stand-in-role-relay:{user}"));
        let _reconciliation = reconciliation.lock().await;
        let gate = self.task_send_gate(&format!("stand-in-processing:{user}"));
        let _guard = gate.lock().await;
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let row = store
            .owned_stand_in_role_branch(user, &self.device_id, conversation, root, id)
            .map_err(super::stand_in::settings_error)?
            .ok_or_else(denied)?;
        if let Some(actor) = self
            .local_task_link(conversation)
            .filter(|link| supports_issue_role_delegation(&link.runtime_handle["origin"]))
        {
            let settings = store
                .personal_stand_in(user, &self.device_id)
                .map_err(super::stand_in::settings_error)?;
            self.validate_issue_delegation_context(&store, &actor, &settings, user)
                .await?;
        }
        if role_request_is_retry(&row)
            && attempt
                .checked_add(1)
                .is_some_and(|next| row["attempt"] == next)
        {
            return Ok(json!({"accepted":true}));
        }
        let native_failed = row["intent"]["sourceRoute"].is_null()
            && self.local_task_link(id).is_some_and(|link| {
                owned_role_task(&link, user, &self.device_id)
                    && role_assignment_status(&link) == "failed"
                    && !self.is_busy_local_task(id)
                    && role_attempt(&link) == attempt
            });
        let recorded_failure = row["resultStatus"] == "failed" || row["terminalError"].is_string();
        if !(native_failed || recorded_failure)
            || !store
                .retry_stand_in_role_request(id, user, attempt)
                .map_err(reservation_error)?
        {
            return Err(AppIpcError::new(
                "conflict",
                "This attempt is no longer eligible for retry",
            ));
        }
        Ok(json!({"accepted":true}))
    }

    pub(super) async fn role_delegation_operation(
        &self,
        identity: &StandInMcpIdentity,
        name: &str,
        args: &Value,
        caller_command: Option<&str>,
    ) -> Result<Value, AppIpcError> {
        let actor = self
            .store
            .read_task(&identity.task_id, RuntimeTaskLink::shell_execution_snapshot)
            .ok_or_else(denied)?;
        let origin = &actor.runtime_handle["origin"];
        let branch = &origin["roleDelegation"];
        let delegation = &actor.runtime_handle["executionRequest"]["standInDelegation"];
        let identity_conversation = supports_role_delegation(origin);
        let issue_delegation = supports_issue_role_delegation(origin);
        if issue_delegation
            && (origin["runtimeTaskId"] != identity.task_id || caller_command.is_none())
        {
            return Err(denied());
        }
        if identity.device != self.device_id
            || !owned_role_task(&actor, identity.user, &self.device_id)
            || matches!(actor.status.as_str(), "archived" | "cancelled")
            || !continuation::matches_delegation_command(
                &actor,
                caller_command,
                args.get(ci::TARGET).is_some(),
            )
            || identity.work.is_some()
            || identity.role.as_deref() != origin["standInId"].as_str()
            || !(identity_conversation
                || issue_delegation
                || (origin["type"] == "stand_in_task"
                    && branch.is_object()
                    && delegation["roleDelegation"] == *branch
                    && delegation["userId"] == identity.user
                    && delegation["sourceTaskId"] == origin["sourceTaskId"]))
        {
            return Err(denied());
        }
        if !identity_conversation && !issue_delegation && branch["team"] == true {
            return Err(denied());
        }
        if name == "list_role_tasks" {
            let optional = |key: &str| args.get(key).filter(|value| !value.is_null());
            return match (optional("scope"), optional("cursor")) {
                (None, None) => {
                    let mut group = self.role_task_status(identity, &delegation_root(&actor)?)?;
                    if group["tasks"].as_array().is_some_and(Vec::is_empty)
                        && continuation::matches_delegation_command(&actor, caller_command, true)
                    {
                        group["previousAssignments"] = self
                            .direct_role_task_history(&actor, identity, caller_command, None)
                            .await?;
                    }
                    Ok(group)
                }
                (Some(scope), cursor) if scope == "conversation" => {
                    self.direct_role_task_history(&actor, identity, caller_command, cursor)
                        .await
                }
                (Some(scope), None) if scope == "prepared" && issue_delegation => {
                    self.list_prepared_role_coordination(&actor, identity, caller_command)
                        .await
                }
                _ => Err(AppIpcError::new(
                    "bad_request",
                    "Invalid role task list scope",
                )),
            };
        }
        if identity_conversation && !self.has_current_stand_in_owner_request(&actor) {
            return Err(denied());
        }
        let gate = self.task_send_gate(&format!("stand-in-processing:{}", identity.user));
        let creates_branch = matches!(name, "delegate_role_task" | "activate_prepared_role_task");
        let store = self
            .issue_store_pool
            .open(&self.task_store_path)
            .map_err(super::stand_in::settings_error)?;
        let has_prepare_after = name == "delegate_role_task"
            && args
                .get("prepareAfterTaskId")
                .is_some_and(|value| !value.is_null());
        if has_prepare_after && !issue_delegation {
            return Err(denied());
        }
        let result_target =
            match actor.runtime_handle["executionRequest"]["standInRoleResultRoot"].as_str() {
                Some(root)
                    if name == "delegate_role_task"
                        && issue_delegation
                        && !has_prepare_after
                        && args.get("taskId").is_some() =>
                {
                    Some(dynamic::issue_result_target(
                        &store,
                        &actor,
                        identity.user,
                        required(args, "taskId")?,
                        root,
                    )?)
                }
                _ => None,
            };
        // The result path rechecks live permissions and membership together at
        // admission, without holding either gate across remote I/O.
        let dynamic = result_target
            .as_ref()
            .is_some_and(|target| target.coordinated_creation.is_some());
        let (mut guard, settings, cross_device, prepared, issue_context) = if name
            == "delegate_role_task"
            && !dynamic
            && issue_delegation
        {
            let local_non_mention =
                origin["projectStore"] == "local" && origin["trigger"] != "mention";
            let (guard, settings, issue, allowed) = if local_non_mention {
                let guard = Some(gate.lock().await);
                if creates_branch
                    && store
                        .stand_in_role_cancellation(&identity.task_id, identity.user)
                        .map_err(super::stand_in::settings_error)?
                        .is_some()
                {
                    return Err(AppIpcError::new(
                        "delegation_cancelled",
                        "This branch was cancelled",
                    ));
                }
                let settings = store
                    .personal_stand_in(identity.user, &self.device_id)
                    .map_err(super::stand_in::settings_error)?;
                let (issue, allowed) = self
                    .validate_issue_task_source(&store, &actor, &settings, identity.user, None)
                    .await?;
                (guard, settings, issue, allowed)
            } else {
                // Verify cloud/mention Issue access without holding the account processing gate;
                // serialize per-user cloud revalidation inside a bounded budget so concurrent
                // delegations stay O(N) instead of triggering O(N^2) stampedes on contention.
                let verify_gate =
                    self.task_send_gate(&format!("stand-in-verify:{}", identity.user));
                role_issue_budget(None)
                    .read(&actor.local_task_id, "verify_issue_delegation", async {
                        let _verify = verify_gate.lock().await;
                        loop {
                            if gate.try_lock().is_err() {
                                drop(gate.lock().await);
                            }
                            if creates_branch
                                && store
                                    .stand_in_role_cancellation(&identity.task_id, identity.user)
                                    .map_err(super::stand_in::settings_error)?
                                    .is_some()
                            {
                                return Err(AppIpcError::new(
                                    "delegation_cancelled",
                                    "This branch was cancelled",
                                ));
                            }
                            let initial_settings = store
                                .personal_stand_in(identity.user, &self.device_id)
                                .map_err(super::stand_in::settings_error)?;
                            let (issue, allowed) = self
                                .validate_issue_task_source(
                                    &store,
                                    &actor,
                                    &initial_settings,
                                    identity.user,
                                    None,
                                )
                                .await?;
                            let Ok(guard) = gate.try_lock() else {
                                drop(gate.lock().await);
                                continue;
                            };
                            if creates_branch
                                && store
                                    .stand_in_role_cancellation(&identity.task_id, identity.user)
                                    .map_err(super::stand_in::settings_error)?
                                    .is_some()
                            {
                                return Err(AppIpcError::new(
                                    "delegation_cancelled",
                                    "This branch was cancelled",
                                ));
                            }
                            let settings = store
                                .personal_stand_in(identity.user, &self.device_id)
                                .map_err(super::stand_in::settings_error)?;
                            if settings["version"] != initial_settings["version"] {
                                return Err(role_settings_changed());
                            }
                            if !self
                                .store
                                .read_task(&actor.local_task_id, |link| {
                                    !matches!(link.status.as_str(), "archived" | "cancelled")
                                        && link.runtime_handle["origin"]
                                            == actor.runtime_handle["origin"]
                                        && link.runtime_handle["executionRequest"]
                                            == actor.runtime_handle["executionRequest"]
                                })
                                .unwrap_or(false)
                            {
                                return Err(denied());
                            }
                            return Ok((Some(guard), settings, issue, allowed));
                        }
                    })
                    .await?
            };
            if has_prepare_after || issue_scope::trusted_issue_dispatch(&actor, caller_command) {
                validate_coordination_assignment(&actor, &issue)?;
            }
            let prepared = if has_prepare_after {
                let authority = issue_scope::history_authority(&actor, &issue);
                Some(self.prepare_role_coordination(
                    &store,
                    &actor,
                    args,
                    caller_command,
                    &issue,
                    &authority,
                )?)
            } else {
                None
            };
            (guard, settings, allowed, prepared, Some(issue))
        } else {
            let guard = if name == "delegate_role_task" && !dynamic {
                Some(gate.lock().await)
            } else {
                None
            };
            if creates_branch
                && store
                    .stand_in_role_cancellation(&identity.task_id, identity.user)
                    .map_err(super::stand_in::settings_error)?
                    .is_some()
            {
                return Err(AppIpcError::new(
                    "delegation_cancelled",
                    "This branch was cancelled",
                ));
            }
            let settings = store
                .personal_stand_in(identity.user, &self.device_id)
                .map_err(super::stand_in::settings_error)?;
            if name == "activate_prepared_role_task" {
                if !issue_delegation {
                    return Err(denied());
                }
                let roles = actor_role_directory(&actor, &settings, &delegation["roleDirectory"]);
                return self
                    .activate_role_coordination(&store, &actor, args, caller_command, &roles)
                    .await;
            }
            let (allowed, issue_context) = if issue_delegation && !dynamic {
                let (issue, allowed) = self
                    .validate_issue_task_source(&store, &actor, &settings, identity.user, None)
                    .await?;
                if issue_scope::trusted_issue_dispatch(&actor, caller_command) {
                    validate_coordination_assignment(&actor, &issue)?;
                }
                (allowed, Some(issue))
            } else {
                (true, None)
            };
            (guard, settings, allowed, None, issue_context)
        };
        let roles = actor_role_directory(&actor, &settings, &delegation["roleDirectory"]);
        let actor_role = identity.role.as_deref().unwrap_or("@primary");
        let inherited = self.admitted_delegation_request(&store, &actor, identity.user)?;
        let inherited_issue = inherited
            .as_ref()
            .filter(|(key, _)| *key == ISSUE_GRANT)
            .map(|(_, row)| &row["intent"][ISSUE_GRANT]);
        if name == "list_delegate_roles" {
            let cross_device = if let Some(grant) = inherited_issue {
                super::dispatch::boxed_rpc(|| {
                    self.authorize_inherited_issue_device(&actor, grant, None)
                })
                .await?
            } else {
                cross_device
            };
            let mut project_index: Option<
                std::sync::Arc<crate::runtime_work::codex_global_state::CodexGlobalProjectIndex>,
            > = None;
            let team = team_scope_id(&origin["conversationScope"])
                .and_then(|id| stand_in_team(&settings, id))
                .filter(|team| team.lead_id == actor_role);
            let mut directory = json!({
                "roles":roles.iter().filter(|role| role["id"] != "@primary"
                    && (!issue_delegation || (role["enabled"] == true && role["id"] != actor_role))
                    && (team.is_none() || role["id"] != actor_role))
                .map(|role| {
                    let runs_here = role["executionDeviceId"]
                        .as_str()
                        .is_some_and(|device| self.stand_in_device_runs_here(device));
                    let mut entry = json!({"id":role["id"],"name":role["name"],"responsibilities":role["prompt"].clone(),
                        "enabled":role["enabled"],"deviceId":role["executionDeviceId"],
                        "available":role["enabled"] == true && (runs_here
                            || (cross_device && self.require_runtime_connection().is_ok()))});
                    let workspace = if !runs_here {
                        super::stand_in_workspace::stand_in_role_remote_workspace_summary(role)
                    } else if role.get("workspace").is_some_and(Value::is_object) {
                        let index = project_index.get_or_insert_with(
                            crate::runtime_work::codex_global_state::CodexGlobalProjectIndex::load_shared,
                        );
                        super::stand_in_workspace::stand_in_role_workspace_summary(
                            role,
                            index.as_ref(),
                            true,
                        )
                    } else {
                        None
                    };
                    if let Some(workspace) = workspace {
                        entry["workspace"] = workspace;
                    }
                    if let Some(duty) = role.get("teamDuty") {
                        entry["teamDuty"] = duty.clone();
                    }
                    entry
                })
                .collect::<Vec<_>>()
            });
            if let Some(team) = team {
                directory["teamLeadDuty"] = json!(team.members.get(actor_role));
            }
            return Ok(directory);
        }
        let role_id = super::stand_in_tasks::required(args, "roleId")?;
        let role = roles.into_iter().find(|role| role["id"] == role_id);
        if !settings["lifecycle"]["status"].is_null()
            || (actor_role != "@primary"
                && !settings["roles"].as_array().is_some_and(|roles| {
                    roles
                        .iter()
                        .any(|role| role["id"] == actor_role && role["enabled"] == true)
                }))
        {
            return Err(denied());
        }
        let mut metadata = delegation_metadata(&actor, actor_role, role_id)?;
        if let Some(target) = args.get(ci::TARGET) {
            // Only the owner or a verified self-assignment can issue a new grant.
            // A result, mention or delegated child cannot mint another one.
            if name != "delegate_role_task"
                || args.get("taskId").is_some()
                || has_prepare_after
                || role_id == "@primary"
                || !(identity_conversation
                    || (issue_delegation
                        && issue_context.as_ref().is_some_and(|issue| {
                            issue_scope::trusted_ci_dispatch(&actor, caller_command, issue)
                        })))
            {
                return Err(denied());
            }
            metadata[ci::TARGET] = json!(ci::canonical_target(target)?);
        }
        let root = metadata["root"].as_str().ok_or_else(denied)?;
        let request = super::stand_in_tasks::required(args, "requestId")?;
        let brief = super::stand_in_tasks::required(args, "message")?;
        let message = role
            .as_ref()
            .and_then(|role| role["teamDuty"].as_str())
            .filter(|duty| !duty.trim().is_empty())
            .map_or_else(
                || brief.to_owned(),
                |duty| format!("Team duty: {duty}\n\n{brief}"),
            );
        let mut intent = json!({
            "sourceDevice":self.device_id, "sourceTaskId":identity.task_id, "roleId":role_id,
            "roleDelegation":metadata, "requestId":request, "message":message, "requestBrief":brief
        });
        let dependencies = role_dependencies(args)?;
        if !dependencies.is_null() {
            intent["dependsOn"] = dependencies;
        }
        if let Some(prepared) = prepared {
            intent["preparedCoordination"] = prepared;
        }
        let repositories = normalized_role_repositories(args)?;
        if args.get("taskId").is_some() && repositories.is_some() {
            return Err(AppIpcError::new(
                "bad_request",
                "Cannot change workspace repositories when continuing an existing delegated task",
            ));
        }
        if let Some(repositories) = repositories {
            intent["repositories"] = repositories;
        }
        let id = role_task_id(root, &identity.task_id, request);
        let mut previous = None;
        if args.get("taskId").is_none() {
            intent["title"] = json!(super::stand_in_tasks::required(args, "title")?);
            if let Some(saved) = store
                .stand_in_role_request(&id, identity.user)
                .map_err(super::stand_in::settings_error)?
            {
                let saved_intent = &saved["intent"];
                if saved["root"] != root
                    || saved_intent["sourceDevice"] != self.device_id
                    || saved_intent["sourceTaskId"] != identity.task_id
                    || saved_intent["roleDelegation"] != intent["roleDelegation"]
                {
                    return Err(denied());
                }
                for key in ["targetDevice", "sourceRoute", "backendUrl"] {
                    intent[key] = saved_intent[key].clone();
                }
                let reservation = self
                    .reserve_initial_assistant_task(
                        &actor,
                        caller_command,
                        AssistantTaskReservation {
                            store: &store,
                            task_id: &id,
                            user: identity.user,
                            root,
                            intent: &intent,
                        },
                    )
                    .await?;
                if let Some(response) = self
                    .replay_initial_role_submission(
                        &store,
                        &id,
                        &actor,
                        identity.user,
                        &reservation,
                    )
                    .await?
                {
                    self.remember_issue_delegation(
                        &actor,
                        caller_command,
                        saved_intent,
                        &id,
                        &response,
                    );
                    return Ok(response);
                }
                previous = Some(reservation);
            }
        }
        let mut role = role
            .filter(|role| {
                role["id"] != "@primary"
                    && role["enabled"] == true
                    && (!issue_delegation || role["id"] != actor_role)
            })
            .ok_or_else(|| AppIpcError::new("role_unavailable", "Role is paused or unavailable"))?;
        intent["targetDevice"] = role["executionDeviceId"].clone();
        intent["roleName"] = role["name"].clone();
        if self.role_owner_request_is_current(&actor, caller_command) {
            intent["ownerRequest"] = actor.runtime_handle["executionRequest"]
                [super::stand_in_proposal_continuations::OWNER]
                .clone();
            if self
                .backend_connection_snapshot()?
                .is_some_and(|_| identity.user > 0)
            {
                intent[OWNER_GRANT] = json!({
                    "root":root,"rootTaskId":identity.task_id,"userId":identity.user,
                    "ownerRequest":intent["ownerRequest"],
                });
            }
        } else if let Some((key, row)) = inherited.as_ref().filter(|(key, _)| *key == OWNER_GRANT) {
            intent[OWNER_GRANT] = row["intent"][*key].clone();
            if !self.owner_delegation_grant_is_valid(&actor, &intent) {
                return Err(denied());
            }
        }
        if issue_delegation {
            let mut grant = self.issue_delegation_grant(identity.user, &identity.task_id, root)?;
            // An explicit null distinguishes untrusted new work from pre-upgrade tasks.
            grant["coordination"] =
                issue_scope::trusted_task_grant(&actor, caller_command, &id).unwrap_or(Value::Null);
            intent[ISSUE_GRANT] = grant;
        } else if let Some(grant) = inherited_issue {
            intent[ISSUE_GRANT] = grant.clone();
        }
        let target = role["executionDeviceId"].as_str().ok_or_else(denied)?;
        // Replays returned above do not start work. A pending reservation
        // keeps its original target while a new request uses the current role.
        let dispatch_intent = previous.as_ref().map_or(&intent, |row| &row["intent"]);
        let dispatch_device = required(dispatch_intent, "targetDevice")?;
        if !cross_device && !self.stand_in_device_runs_here(dispatch_device) {
            return Err(issue_channel_denied());
        }
        if let Some(grant) = inherited_issue {
            super::dispatch::boxed_rpc(|| {
                self.authorize_inherited_issue_role_target(
                    &actor,
                    grant,
                    RoleAttemptAdmission {
                        store: &store,
                        intent: dispatch_intent,
                        settings_version: &settings["version"],
                        processing: &gate,
                        guard: &mut guard,
                    },
                )
            })
            .await?;
        }
        if let Some(task_id) = args.get("taskId") {
            intent["taskId"] = task_id.clone();
            let result = super::dispatch::boxed_rpc(|| {
                self.continue_role_task(
                    &actor,
                    &role,
                    intent,
                    caller_command,
                    result_target.filter(|target| target.coordinated_creation.is_some()),
                    RoleContinuationAdmission {
                        store: &store,
                        processing: &gate,
                        guard: &mut guard,
                        source_policy: false,
                        issue: issue_context.as_ref(),
                    },
                )
            })
            .await?;
            self.remember_issue_delegation(
                &actor,
                caller_command,
                &json!({"roleName":role["name"],"targetDevice":result["deviceId"]}),
                required(args, "taskId")?,
                &result,
            );
            return Ok(result);
        }
        let connection = if target == self.device_id {
            None
        } else {
            Some(self.assistant_dispatch_connection(identity.user).await?)
        };
        let source_route = connection
            .as_ref()
            .map(|_| self.cloud_device_id())
            .transpose()?;
        intent["sourceRoute"] = json!(source_route);
        intent["backendUrl"] = json!(connection
            .as_ref()
            .map(|connection| &connection.backend_url));
        let replay_checked = previous.is_some();
        let reservation = if let Some(previous) = previous {
            if ["targetDevice", "sourceRoute"]
                .iter()
                .any(|key| previous["intent"][*key] != intent[*key])
            {
                return Err(reservation_error(TaskRuntimeError::VersionConflict));
            }
            previous
        } else {
            self.reserve_initial_assistant_task(
                &actor,
                caller_command,
                AssistantTaskReservation {
                    store: &store,
                    task_id: &id,
                    user: identity.user,
                    root,
                    intent: &intent,
                },
            )
            .await?
        };
        if !replay_checked {
            if let Some(response) = self
                .replay_initial_role_submission(&store, &id, &actor, identity.user, &reservation)
                .await?
            {
                self.remember_issue_delegation(
                    &actor,
                    caller_command,
                    &reservation["intent"],
                    &id,
                    &response,
                );
                return Ok(response);
            }
        }
        let intent = &reservation["intent"];
        if has_bound_role_grant(intent) && !self.role_grant_is_authorized(&actor, intent) {
            return Err(denied());
        }
        if source_route.is_some() || intent["dependsOn"].is_array() {
            let status = remote_role_status(&reservation);
            let response = json!({"accepted":status != "failed","taskId":id,"deviceId":target,
                "status":status,"alreadyAccepted":reservation["alreadyAccepted"] == true,"errorCode":reservation["terminalError"]});
            self.remember_issue_delegation(&actor, caller_command, intent, &id, &response);
            return Ok(response);
        }
        let link = self.local_task_link(&id);
        let state = (|| {
            if let Some(link) = link.as_ref() {
                self.validate_local_role_attempt_binding(link, intent, identity.user)?;
            }
            self.validate_role_attempt_state_with_store(
                Some(&store),
                link.as_ref(),
                intent,
                identity.user,
                0,
                false,
            )
        })();
        if let Err(error) = state {
            self.record_local_role_attempt_outcome(
                &store,
                &id,
                identity.user,
                0,
                intent,
                Err(error.code.as_str()),
            )?;
            return Err(error);
        }
        let prepared = RoleAttemptInput {
            user: identity.user,
            attempt: None,
            retrying: false,
            role_directory: &delegation["roleDirectory"],
            evidence: &Value::Null,
        }
        .prepare(intent, &mut role);
        let result = super::dispatch::boxed_rpc(|| {
            prepared.start(
                self,
                &id,
                &role,
                identity_conversation.then_some(&actor),
                self.local_role_permission_authority(&actor, intent),
                RoleAttemptAdmission {
                    store: &store,
                    intent,
                    settings_version: &settings["version"],
                    processing: &gate,
                    guard: &mut guard,
                },
            )
        })
        .await;
        let outcome = match &result {
            Ok(result) if result["accepted"] == true => Ok(()),
            Ok(result) => Err(result["code"].as_str().unwrap_or("dispatch_rejected")),
            Err(error) => Err(error.code.as_str()),
        };
        self.record_local_role_attempt_outcome(&store, &id, identity.user, 0, intent, outcome)?;
        if let Ok(response) = &result {
            self.remember_issue_delegation(&actor, caller_command, intent, &id, response);
        }
        result
    }

    async fn replay_initial_role_submission(
        &self,
        store: &LocalTaskStore,
        id: &str,
        actor: &RuntimeTaskLink,
        user: i64,
        reservation: &Value,
    ) -> Result<Option<Value>, AppIpcError> {
        let intent = &reservation["intent"];
        if reservation["alreadyAccepted"] != true {
            return Ok(None);
        }
        if !intent["sourceRoute"].is_null() {
            let connection = self.require_runtime_connection()?;
            if intent["sourceRoute"] != self.cloud_device_id()?
                || self.connected_runtime_user(&connection).await? != user
            {
                return Err(denied());
            }
        }
        if reservation["cancelRequested"] == true {
            return Ok(Some(json!({
                "accepted":false,"taskId":id,"deviceId":intent["targetDevice"],"status":"cancelling"
            })));
        }
        if reservation["attempt"].as_u64().unwrap_or(0) > 0
            || reservation["taskAddress"].is_object()
            || reservation["terminalError"].is_string()
        {
            if has_bound_role_grant(intent) && !self.role_grant_is_authorized(actor, intent) {
                return Err(denied());
            }
            return Ok(Some(self.role_submission_response(
                user,
                id,
                reservation,
                true,
            )));
        }
        if !intent["sourceRoute"].is_null() {
            return Ok(None);
        }
        let Some(link) = self.local_task_link(id) else {
            return Ok(None);
        };
        let outcome = match self.local_role_attempt_is_admitted(&link, intent, user, 0) {
            Ok(true)
                if has_bound_role_grant(intent)
                    && !self.role_grant_is_authorized(actor, intent) =>
            {
                Err(denied())
            }
            Ok(true) => Ok(()),
            Ok(false) => return Ok(None),
            Err(error) => Err(error),
        };
        self.record_local_role_attempt_outcome(
            store,
            id,
            user,
            0,
            intent,
            outcome
                .as_ref()
                .copied()
                .map_err(|error| error.code.as_str()),
        )?;
        outcome?;
        let mut reservation = reservation.clone();
        reservation["taskAddress"] = json!({"deviceId":self.device_id,"taskId":id});
        Ok(Some(self.role_submission_response(
            user,
            id,
            &reservation,
            true,
        )))
    }

    async fn direct_role_task_history(
        &self,
        actor: &RuntimeTaskLink,
        identity: &StandInMcpIdentity,
        caller_command: Option<&str>,
        cursor: Option<&Value>,
    ) -> Result<Value, AppIpcError> {
        let before: Option<(String, String)> = cursor
            .map(|value| {
                value
                    .as_str()
                    .filter(|key| key.len() <= 1024)
                    .and_then(|key| serde_json::from_str(key).ok())
                    .ok_or_else(|| {
                        AppIpcError::new("bad_request", "Invalid role task history cursor")
                    })
            })
            .transpose()?;
        if supports_issue_role_delegation(&actor.runtime_handle["origin"]) {
            return self
                .issue_role_history(
                    actor,
                    identity,
                    caller_command,
                    before
                        .as_ref()
                        .map(|(date, id)| (date.as_str(), id.as_str())),
                )
                .await;
        }
        self.with_current_delegation_command(actor, caller_command, true, || {
            LocalTaskStore::open(self.task_store_path.as_ref())
                .map_err(reservation_error)?
                .direct_role_request_page(
                    identity.user,
                    &identity.device,
                    &identity.task_id,
                    before
                        .as_ref()
                        .map(|(date, id)| (date.as_str(), id.as_str())),
                )
                .map_err(reservation_error)
        })
        .await
    }

    fn role_task_status(
        &self,
        identity: &StandInMcpIdentity,
        root: &str,
    ) -> Result<Value, AppIpcError> {
        let store = LocalTaskStore::open(self.task_store_path.as_ref())
            .map_err(super::stand_in::settings_error)?;
        let mut tasks = Vec::new();
        let mut local_ids = HashSet::new();
        let group = self
            .store
            .role_group_summaries(identity.user, &self.device_id, root);
        let ids: Vec<_> = group
            .iter()
            .map(|link| link.local_task_id.as_str())
            .collect();
        let mut requests = store
            .stand_in_role_requests_by_ids(identity.user, &ids)
            .map_err(super::stand_in::settings_error)?;
        for link in group {
            let origin = &link.runtime_handle["origin"];
            if !owned_role_task(&link, identity.user, &self.device_id)
                || origin["roleDelegation"]["root"] != root
                || !origin["roleDelegation"]["ancestors"]
                    .as_array()
                    .is_some_and(|ancestors| ancestors.iter().any(|id| id == &identity.task_id))
            {
                continue;
            }
            let status = role_assignment_status(&link);
            let error = if status == "failed" {
                role_failure_error_code(&link)
            } else {
                link.runtime_handle["lastErrorCode"].clone()
            };
            let mut row = json!({"taskId":link.local_task_id,"parentTaskId":origin["sourceTaskId"],
                "roleId":origin["standInId"],"title":link.title,"status":status,
                "interaction":link.interaction_status,"errorCode":error});
            if let Some(request) = requests.remove(&link.local_task_id).filter(|request| {
                let intent = &request["intent"];
                request["root"] == root
                    && intent["sourceRoute"].is_null()
                    && intent["sourceDevice"] == self.device_id
                    && intent["targetDevice"] == self.device_id
                    && role_intent_matches_link(&link, intent)
                    && request["attempt"].as_u64().unwrap_or(0) > role_attempt(&link)
            }) {
                let status = remote_role_status(&request);
                row["status"] = json!(if status == "dispatched" {
                    if role_request_is_retry(&request) {
                        "retrying"
                    } else {
                        "running"
                    }
                } else {
                    status
                });
                row["interaction"] = Value::Null;
                row["errorCode"] = request["lastError"].clone();
            }
            local_ids.insert(link.local_task_id);
            tasks.push(row);
        }
        let additional = store
            .remote_stand_in_role_requests(identity.user, &self.device_id, root)
            .map_err(super::stand_in::settings_error)?;
        tasks.extend(additional.into_iter().filter_map(|(id, metadata)| {
            let intent = &metadata["intent"];
            if local_ids.contains(&id) || !intent["roleDelegation"]["ancestors"]
                .as_array()
                .is_some_and(|path| path.iter().any(|ancestor| ancestor == &identity.task_id))
            {
                return None;
            }
            Some(
                json!({"taskId":id,"parentTaskId":intent["sourceTaskId"],"roleId":intent["roleId"],
                "title":intent["title"],"deviceId":intent["targetDevice"],"status":remote_role_status(&metadata),
                "errorCode":metadata["lastError"]}),
            )
        }));
        Ok(json!({"tasks":tasks}))
    }
}

pub(super) fn role_assignment_status(link: &RuntimeTaskLink) -> &str {
    let result = &link.runtime_handle["standInResult"];
    if link.status == "done"
        && matches!(
            result["status"].as_str(),
            Some("waiting_ci" | "cancelled" | "failed")
        )
        && result["generation"] == completion_generation(&link.runtime_handle)
    {
        return match result["status"].as_str() {
            Some("failed") if result["ciDeliveryRejected"] == true => "failed",
            Some("cancelled") => "cancelled",
            Some("waiting_ci") => "running",
            _ => &link.status,
        };
    }
    &link.status
}

pub(super) fn role_attempt(link: &RuntimeTaskLink) -> u64 {
    link.runtime_handle["executionRequest"]["standInDelegation"]["attempt"]
        .as_u64()
        .unwrap_or(0)
}

fn role_failure_error_code(link: &RuntimeTaskLink) -> Value {
    let recorded = &link.runtime_handle["standInResult"];
    if recorded.is_null() {
        return link.runtime_handle["lastErrorCode"].clone();
    }
    if recorded["status"] == "failed"
        && recorded["generation"] == completion_generation(&link.runtime_handle)
    {
        return recorded["errorCode"].clone();
    }
    Value::Null
}

fn remote_role_status(metadata: &Value) -> &str {
    let status = if let Some(status) = metadata["resultStatus"].as_str() {
        status
    } else if metadata["terminalError"].is_string() {
        "failed"
    } else if metadata["preparedCoordination"].is_object()
        && metadata["preparedCoordination"]["activatedReceipt"].is_null()
    {
        if metadata["dependencyStatus"] == "blocked_by_dependency" {
            "blocked_by_dependency"
        } else {
            "waiting_for_dependencies"
        }
    } else if metadata["taskAddress"].is_object() {
        "dispatched"
    } else if metadata["intent"]["dependsOn"].is_array()
        && !metadata["dependencyEvidence"].is_array()
    {
        if metadata["dependencyStatus"] == "blocked_by_dependency" {
            "blocked_by_dependency"
        } else {
            "waiting_for_dependencies"
        }
    } else if role_request_is_retry(metadata) {
        "retrying"
    } else if metadata["intent"]["sourceRoute"].is_null() {
        "running"
    } else {
        "waiting_for_device"
    };
    if metadata["cancelRequested"] != true || !metadata["resultReceipt"].is_null() {
        return status;
    }
    // Requesting cancellation does not make a waiting device reachable.
    match status {
        "waiting_for_device" | "cancelling_waiting_for_device" => "cancelling_waiting_for_device",
        _ => "cancelling",
    }
}

pub(super) fn role_request_is_retry(request: &Value) -> bool {
    // Before follow-ups, a nonzero attempt always meant a manual retry.
    request["retrying"]
        .as_bool()
        .unwrap_or_else(|| request["attempt"].as_u64().unwrap_or(0) > 0)
}

pub(super) fn actor_role_directory(
    actor: &RuntimeTaskLink,
    settings: &Value,
    routes: &Value,
) -> Vec<Value> {
    let origin = &actor.runtime_handle["origin"];
    let mut roles = role_directory(settings, routes);
    if let Some(id) = team_scope_id(&origin["conversationScope"]) {
        let Some(team) = stand_in_team(settings, id)
            .filter(|team| team.lead_id == origin["standInId"].as_str().unwrap_or("@primary"))
        else {
            return Vec::new();
        };
        // An explicit member device belongs to this team. The destination
        // independently verifies the current owner, role and enabled state.
        let mut routes = team.member_routes;
        roles.retain_mut(|role| {
            let Some(id) = role["id"].as_str() else {
                return false;
            };
            let Some(duty) = team.members.get(id) else {
                return false;
            };
            if let Some(route) = routes.get(id) {
                if role["executionDeviceId"] != route.execution_device_id {
                    return false;
                }
                routes.remove(id);
            }
            role["teamDuty"] = json!(duty);
            true
        });
        roles.extend(routes.into_iter().filter_map(|(id, route)| {
            let duty = team.members.get(&id)?;
            (route.execution_device_id != settings["executionDeviceId"]).then(|| {
                json!({"id":id,"name":route.name,"enabled":true,
                    "executionDeviceId":route.execution_device_id,"teamDuty":duty})
            })
        }));
    }
    roles
}

fn role_directory(settings: &Value, verified_routes: &Value) -> Vec<Value> {
    let mut roles = stand_in_identities(settings);
    for route in [&settings["delegationRoutes"], verified_routes]
        .into_iter()
        .flat_map(|routes| routes.as_array().into_iter().flatten())
    {
        // A peer's directory can locate another device. This device always uses
        // its current saved role configuration for local execution.
        if route["executionDeviceId"].is_string()
            && route["executionDeviceId"] != settings["executionDeviceId"]
            && route["id"]
                .as_str()
                .is_some_and(|id| id != "@primary" && !roles.iter().any(|role| role["id"] == id))
        {
            roles.push(route.clone());
        }
    }
    roles
}

fn role_task_id(root: &str, actor: &str, request: &str) -> String {
    format!(
        "stand-in-role-task-{:x}",
        Sha256::digest(json!([root, actor, request]).to_string())
    )
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn open_role_relay(
        &self,
        connection: &ConnectionConfig,
        budget: ReadBudget,
    ) -> Result<crate::runtime_work::reader::RuntimeReader, AppIpcError> {
        let device = self
            .device_role_relay
            .lock()
            .expect("device role relay lock")
            .clone();
        if let Some(device) = device.filter(|device| device.backend == connection.backend_url) {
            return Ok(crate::runtime_work::reader::RuntimeReader::on_device(
                device, budget,
            ));
        }
        if connection.auth_token.starts_with("wg-") {
            return Err(AppIpcError::new(
                "cloud_unavailable",
                "The device relay connection is unavailable",
            ));
        }
        connect_role_relay_with_budget(connection, budget).await
    }
}

pub(super) fn role_issue_budget(remaining_ms: Option<u64>) -> ReadBudget {
    let milliseconds = remaining_ms
        .unwrap_or(ROLE_RELAY_TIMEOUT_MS)
        .min(ROLE_RELAY_TIMEOUT_MS);
    ReadBudget::new(Duration::from_millis(milliseconds))
}

async fn connect_role_relay_with_budget(
    connection: &ConnectionConfig,
    budget: ReadBudget,
) -> Result<crate::runtime_work::reader::RuntimeReader, AppIpcError> {
    let request = ExecutionRequest {
        backend_url: Some(connection.backend_url.clone()),
        auth_token: Some(connection.auth_token.clone()),
        ..Default::default()
    };
    crate::runtime_work::reader::RuntimeReader::connect(&request, connection, budget).await
}

pub(super) fn reservation_error(error: TaskRuntimeError) -> AppIpcError {
    match error {
        TaskRuntimeError::StandInRoleRequestLimit => {
            AppIpcError::new("delegation_limit", error.to_string())
        }
        TaskRuntimeError::StandInRoleRequestCancelled => {
            AppIpcError::new("delegation_cancelled", error.to_string())
        }
        TaskRuntimeError::StandInRoleDependencyInvalid => {
            AppIpcError::new("delegation_dependency_invalid", error.to_string())
        }
        TaskRuntimeError::StandInRoleTurnIncomplete => {
            AppIpcError::new("conflict", error.to_string())
        }
        TaskRuntimeError::StandInRoleResultStale => {
            AppIpcError::new("delegation_result_stale", error.to_string())
        }
        TaskRuntimeError::VersionConflict => AppIpcError::new(
            "conflict",
            "The specialist task or request no longer matches its recorded state. Check the current task status and the original request.",
        ),
        error => super::stand_in::settings_error(error),
    }
}

pub(super) fn retryable_role_dispatch(code: &str) -> bool {
    matches!(
        code,
        "device_offline"
            | "device_disconnected"
            | "device_timeout"
            | "runtime_rpc_timeout"
            | "runtime_route_missing"
            | "cloud_unavailable"
            | "stand_in_busy"
            | "device_query_failed"
            | "query_timeout"
            | "invalid_response"
    )
}

pub(super) fn normalized_role_repositories(args: &Value) -> Result<Option<Value>, AppIpcError> {
    let Some(value) = args.get("repositories").filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let rows = value
        .as_array()
        .filter(|rows| !rows.is_empty() && rows.len() <= MAX_ROLE_TASKS)
        .ok_or_else(|| {
            AppIpcError::new(
                "bad_request",
                "repositories must be a non-empty list of up to 16 entries",
            )
        })?;
    let mut normalized = Vec::with_capacity(rows.len());
    let mut seen = std::collections::HashSet::with_capacity(rows.len());
    for row in rows {
        let Some(object) = row.as_object() else {
            return Err(AppIpcError::new(
                "bad_request",
                "Each repositories entry must be an object",
            ));
        };
        if object
            .keys()
            .any(|key| !matches!(key.as_str(), "path" | "branch"))
        {
            return Err(AppIpcError::new(
                "bad_request",
                "repositories entries only accept path and optional branch",
            ));
        }
        let path = object
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .ok_or_else(|| {
                AppIpcError::new(
                    "bad_request",
                    "Each repositories entry requires a non-empty path",
                )
            })?;
        let key = crate::runtime_work::worktrees::association_path_key(path);
        if !seen.insert(key) {
            return Err(AppIpcError::new(
                "bad_request",
                "Duplicate repository directory in repositories selection",
            ));
        }
        let mut entry = json!({ "path": path });
        if let Some(branch) = object.get("branch").filter(|value| !value.is_null()) {
            let branch = branch
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    AppIpcError::new(
                        "bad_request",
                        "repositories branch must be a non-empty string",
                    )
                })?;
            entry["branch"] = json!(branch);
        }
        normalized.push(entry);
    }
    Ok(Some(Value::Array(normalized)))
}

pub(super) fn validate_remote_intent<'a>(
    intent: &'a Value,
    id: &str,
) -> Result<&'a str, AppIpcError> {
    use super::stand_in_tasks::required;
    for key in [
        "title",
        "message",
        "sourceDevice",
        "sourceRoute",
        "targetDevice",
    ] {
        required(intent, key)?;
    }
    let role = required(intent, "roleId")?;
    let source = required(intent, "sourceTaskId")?;
    let request = required(intent, "requestId")?;
    let branch = &intent["roleDelegation"];
    let root = required(branch, "root")?;
    let ancestors = branch["ancestors"].as_array().ok_or_else(denied)?;
    let roles = branch["roles"].as_array().ok_or_else(denied)?;
    if let Some(target) = branch.get(ci::TARGET) {
        if role == "@primary" || ancestors.len() != 1 || ci::canonical_target(target)? != *target {
            return Err(denied());
        }
    }
    let has_repositories = intent
        .get("repositories")
        .is_some_and(|value| !value.is_null());
    if has_repositories
        && intent
            .get("followupRequestId")
            .is_some_and(|value| !value.is_null())
    {
        return Err(AppIpcError::new(
            "bad_request",
            "repositories cannot be changed when continuing an existing delegated task",
        ));
    }
    let expected = if role == "@primary" {
        if has_repositories {
            return Err(denied());
        }
        let user = intent["userId"].as_i64().ok_or_else(denied)?;
        super::stand_in_tasks::primary_task_id(user, source, request)
    } else {
        if intent.get("execution").is_some() {
            return Err(denied());
        }
        if has_repositories {
            normalized_role_repositories(intent)?;
        }
        role_task_id(root, source, request)
    };
    if id != expected
        || root.len() != 64
        || !root.bytes().all(|byte| byte.is_ascii_hexdigit())
        || ancestors.last().and_then(Value::as_str) != Some(source)
        || roles.last().and_then(Value::as_str) != Some(role)
        || roles.len() != ancestors.len() + 1
        || ancestors.len() > MAX_ROLE_TASKS
        || !ancestors.iter().all(Value::is_string)
        || !roles.iter().all(Value::is_string)
        || {
            let mut seen = HashSet::new();
            roles
                .iter()
                .any(|role| role != "@primary" && !seen.insert(role.as_str()))
        }
        || ancestors
            .iter()
            .filter_map(Value::as_str)
            .collect::<HashSet<_>>()
            .len()
            != ancestors.len()
    {
        return Err(denied());
    }
    Ok(root)
}

fn delegation_root(actor: &RuntimeTaskLink) -> Result<String, AppIpcError> {
    let handle = &actor.runtime_handle;
    let branch = &handle["origin"]["roleDelegation"];
    let request = &handle["executionRequest"];
    if let Some(root) = branch["root"]
        .as_str()
        .or_else(|| request["standInRoleResultRoot"].as_str())
    {
        return Ok(root.to_owned());
    }
    let command = request["runtime_command_id"].as_str().ok_or_else(denied)?;
    Ok(format!(
        "{:x}",
        Sha256::digest(json!([actor.local_task_id, command]).to_string())
    ))
}

pub(super) fn delegation_metadata(
    actor: &RuntimeTaskLink,
    actor_role: &str,
    role: &str,
) -> Result<Value, AppIpcError> {
    let branch = &actor.runtime_handle["origin"]["roleDelegation"];
    let root = delegation_root(actor)?;
    let mut roles = branch["roles"].as_array().cloned().unwrap_or_default();
    if roles.is_empty() {
        roles.push(json!(actor_role));
    }
    if role != "@primary" && roles.iter().any(|seen| seen == role) {
        return Err(AppIpcError::new(
            "delegation_cycle",
            "This role is already in the current delegation branch",
        ));
    }
    roles.push(json!(role));
    let mut ancestors = branch["ancestors"].as_array().cloned().unwrap_or_default();
    ancestors.push(json!(actor.local_task_id));
    let root_device = branch
        .get("rootDevice")
        .unwrap_or(&actor.runtime_handle["origin"]["deviceId"]);
    let mut metadata =
        json!({"root":root,"roles":roles,"ancestors":ancestors,"rootDevice":root_device});
    if team_scope_id(&actor.runtime_handle["origin"]["conversationScope"]).is_some() {
        metadata["team"] = json!(true);
    }
    Ok(metadata)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_grant_requires_the_parent_admission_and_matching_account() {
        let (handler, path) =
            super::super::tests::isolated_runtime_work_handler("nested-role-grant");
        let connection = ConnectionConfig {
            backend_url: "https://example.invalid".into(),
            auth_token: "fixture".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        *handler.backend_connection.lock().unwrap() = Some(connection.clone());
        let key = super::super::runtime_owner::connection_owner_key(&connection);
        *handler.verified_connection_owner.lock().unwrap() = Some((key, Some(7)));
        let root = "root";
        let parent_id = "parent";
        let branch = json!({"root":root,"ancestors":["owner"],"roles":["@primary","specialist"]});
        let grant = json!({"root":root,"rootTaskId":"owner","userId":7,
            "backend":"https://another-entry.example","ownerRequest":{"revision":1,"cancelled":false}});
        let actor = RuntimeTaskLink {
            local_task_id: parent_id.into(),
            thread_id: Some("specialist-thread".into()),
            runtime_handle: json!({
                "origin":{"type":"stand_in_task","standInId":"specialist","userId":7,
                    "sourceTaskId":"owner","deviceId":handler.device_id,"roleDelegation":branch},
                "executionRequest":{"user_id":7}
            }),
            ..Default::default()
        };
        let mut child = json!({"sourceTaskId":parent_id,"roleDelegation":{"root":root}});
        child[OWNER_GRANT] = grant.clone();
        assert!(!handler.role_grant_is_authorized(&actor, &child));
        let mut parent =
            json!({"sourceTaskId":"owner","roleId":"specialist","roleDelegation":branch});
        parent[OWNER_GRANT] = grant;
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        store
            .reserve_stand_in_role_request(parent_id, 7, root, &parent, MAX_ROLE_TASKS)
            .unwrap();
        assert!(handler.role_grant_is_authorized(&actor, &child));
        child["roleDelegation"]["root"] = json!("other-root");
        assert!(!handler.role_grant_is_authorized(&actor, &child));
        child["roleDelegation"]["root"] = json!(root);
        *handler.verified_connection_owner.lock().unwrap() = Some((key, Some(8)));
        assert!(!handler.role_grant_is_authorized(&actor, &child));
        fs::remove_dir_all(path).unwrap();
    }

    #[tokio::test]
    async fn local_issue_descendants_require_the_admitted_issue_grant() {
        let (handler, path) =
            super::super::tests::isolated_runtime_work_handler("local-issue-role-grant");
        let device = &handler.device_id;
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut issue = RuntimeTaskLink::new_pending("issue".into(), "".into(), "Issue".into());
        issue.runtime_handle = json!({
            "origin":{"type":"issue_dispatch","initiatedBy":"stand_in","publicConversation":true,
                "userId":0,"deviceId":device,"runtimeTaskId":"issue","loopItemId":"item","projectStore":"independent"},
            "executionRequest":{"user_id":0}
        });
        handler.store.try_upsert_task(issue.clone()).unwrap();
        let branch = json!({"root":"root","roles":["@owner","@primary"],
            "ancestors":["issue"],"rootDevice":device});
        let mut parent = json!({"sourceTaskId":"issue","sourceDevice":device,
            "targetDevice":device,"roleId":"@primary","roleDelegation":branch});
        parent[ISSUE_GRANT] = handler.issue_delegation_grant(0, "issue", "root").unwrap();
        assert!(handler.role_grant_is_authorized(&issue, &parent));
        let mut actor = RuntimeTaskLink::new_pending("child".into(), "".into(), "Child".into());
        actor.runtime_handle = json!({
            "origin":{"type":"stand_in_task","initiatedBy":"stand_in","userId":0,
                "deviceId":device,"standInId":"@primary","sourceTaskId":"issue","roleDelegation":branch},
            "executionRequest":{"user_id":0}
        });
        let mut descendant = json!({"sourceTaskId":"child","targetDevice":device,
            "roleDelegation":{"root":"root","ancestors":["issue","child"]}});
        assert!(!handler.role_grant_is_authorized(&actor, &descendant));
        descendant[ISSUE_GRANT] = parent[ISSUE_GRANT].clone();
        assert!(!handler.role_grant_is_authorized(&actor, &descendant));
        store
            .reserve_stand_in_role_request("child", 0, "root", &parent, MAX_ROLE_TASKS)
            .unwrap();
        assert!(handler.role_grant_is_authorized(&actor, &descendant));
        assert_eq!(
            handler
                .revalidate_inherited_issue_grant(&actor, &descendant)
                .await
                .unwrap_err()
                .code,
            "permission_denied"
        );
        descendant["targetDevice"] = json!("other-device");
        assert!(!handler.role_grant_is_authorized(&actor, &descendant));
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn issue_launch_proof_requires_the_same_attempt_and_current_role_device() {
        let (handler, path) =
            super::super::tests::isolated_runtime_work_handler("issue-role-launch-proof");
        let connection = ConnectionConfig {
            backend_url: "https://example.invalid".into(),
            auth_token: "fixture".into(),
            authenticated_user_id: Some(7),
            ..Default::default()
        };
        *handler.backend_connection.lock().unwrap() = Some(connection.clone());
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let mut settings = store.personal_stand_in(7, &handler.device_id).unwrap();
        settings["roles"] = json!([{"id":"specialist","name":"Specialist","enabled":true,
            "prompt":"Review the Issue","executionDeviceId":handler.device_id,
            "collaboration":{"enabled":false,"allProjects":true,
                "projects":[],"excludedProjects":[],"tags":[]}}]);
        let mut settings = store
            .save_personal_stand_in(7, &handler.device_id, settings)
            .unwrap();
        let task = "issue-specialist";
        let branch = json!({"root":"root","ancestors":["issue"],"roles":["owner","specialist"]});
        let mut intent = json!({"roleId":"specialist","sourceTaskId":"issue",
            "roleDelegation":branch,"targetDevice":handler.device_id});
        intent[ISSUE_GRANT] = json!({"root":"root","rootTaskId":"issue","userId":7,
            "backend":connection.backend_url});
        store
            .reserve_stand_in_role_request(task, 7, "root", &intent, MAX_ROLE_TASKS)
            .unwrap();
        let mut link =
            RuntimeTaskLink::new_pending(task.into(), "/tmp/role".into(), "Issue".into());
        link.runtime_handle = json!({
            "origin":{"type":"stand_in_task","standInId":"specialist","userId":7,
                "sourceTaskId":"issue","deviceId":handler.device_id,"roleDelegation":branch},
            "executionRequest":{"user_id":7,"standInDelegation":{"attempt":0}}
        });
        handler.store.try_upsert_task(link).unwrap();
        let proof = VerifiedIssueRoleLaunch {
            check: IssueRoleCheck::Delegation,
            user: 7,
            connection: Some(connection),
            intent,
            attempt: 0,
        };
        handler
            .saved_issue_role_launch_still_current(task, Some(0), &proof)
            .unwrap();
        assert_eq!(
            handler
                .saved_issue_role_launch_still_current(task, Some(1), &proof)
                .unwrap_err()
                .code,
            "permission_denied"
        );
        settings["roles"][0]["executionDeviceId"] = json!("another-device");
        store
            .save_personal_stand_in(7, &handler.device_id, settings)
            .unwrap();
        assert_eq!(
            handler
                .saved_issue_role_launch_still_current(task, Some(0), &proof)
                .unwrap_err()
                .code,
            "role_unavailable"
        );
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    fn pending_status_distinguishes_legacy_retries_from_followup_work() {
        let mut row = json!({"attempt":1,"intent":{"sourceRoute":"relay"}});
        assert_eq!(remote_role_status(&row), "retrying");
        row["retrying"] = json!(false);
        assert_eq!(remote_role_status(&row), "waiting_for_device");
        row["cancelRequested"] = json!(true);
        assert_eq!(remote_role_status(&row), "cancelling_waiting_for_device");
        row["intent"]["sourceRoute"] = Value::Null;
        assert_eq!(remote_role_status(&row), "cancelling");
        row["cancelRequested"] = json!(false);
        assert_eq!(remote_role_status(&row), "running");
        row["intent"]["dependsOn"] = json!(["review"]);
        assert_eq!(remote_role_status(&row), "waiting_for_dependencies");
        row["retrying"] = json!(true);
        row["dependencyStatus"] = json!("blocked_by_dependency");
        assert_eq!(remote_role_status(&row), "blocked_by_dependency");
    }

    #[test]
    fn specialist_directory_adds_verified_routes_without_restoring_revoked_local_roles() {
        let settings = json!({"executionDeviceId":"target","roles":[
            {"id":"existing","enabled":false}
        ]});
        let routes = json!([
            {"id":"@primary","executionDeviceId":"source","enabled":true},
            {"id":"existing","executionDeviceId":"source","enabled":true},
            {"id":"removed","executionDeviceId":"target","enabled":true},
            {"id":"database","executionDeviceId":"source","enabled":true},
        ]);
        let directory = role_directory(&settings, &routes);
        assert_eq!(directory.len(), 2);
        assert_eq!(directory[0]["id"], "existing");
        assert_eq!(directory[0]["enabled"], false);
        assert_eq!(directory[1]["id"], "database");
        assert_eq!(directory[1]["executionDeviceId"], "source");
    }

    #[test]
    fn team_directory_only_resolves_its_members_and_current_duties() {
        let id = "0cad1151-ed2d-4456-9546-d3954d3314c9";
        let actor = RuntimeTaskLink {
            runtime_handle: json!({"origin":{"type":"stand_in_identity","conversationScope":format!("team:{id}")}}),
            ..Default::default()
        };
        let mut settings = json!({"executionDeviceId":"local","roles":[{"id":"outside"},{"id":"data","executionDeviceId":"local","enabled":true}],
            "teams":[{"id":id,"name":"Reports","leadId":"@primary","members":{"@primary":"","data":"weekly metrics"},
            "memberRoutes":{"data":{"executionDeviceId":"remote","name":"Data"}}}]});
        let directory = actor_role_directory(&actor, &settings, &Value::Null);
        assert_eq!(directory.len(), 1);
        assert_eq!(directory[0]["id"], "data");
        assert_eq!(directory[0]["teamDuty"], "weekly metrics");
        assert_eq!(directory[0]["executionDeviceId"], "remote");
        settings["teams"][0]["members"] = json!({"@primary":""});
        assert!(actor_role_directory(&actor, &settings, &Value::Null).is_empty());
    }

    #[test]
    fn specialist_split_preserves_root_and_rejects_recursive_role_cycles() {
        let root = RuntimeTaskLink {
            local_task_id: "original".into(),
            runtime_handle: json!({"executionRequest":{"runtime_command_id":"owner-turn"}}),
            ..Default::default()
        };
        let engineering = delegation_metadata(&root, "@primary", "engineering").unwrap();
        let writing = delegation_metadata(&root, "@primary", "writing").unwrap();
        assert_eq!(engineering["root"], writing["root"]);
        let worker = RuntimeTaskLink {
            local_task_id: "engineering-task".into(),
            runtime_handle: json!({"origin":{"roleDelegation":engineering}}),
            ..Default::default()
        };
        let nested = delegation_metadata(&worker, "engineering", "database").unwrap();
        assert_eq!(nested["root"], writing["root"]);
        assert_eq!(nested["ancestors"], json!(["original", "engineering-task"]));
        assert_eq!(
            delegation_metadata(&worker, "engineering", "engineering")
                .unwrap_err()
                .code,
            "delegation_cycle"
        );
    }
}
