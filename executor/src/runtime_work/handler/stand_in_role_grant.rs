//! Resolve the active role preset before a trusted turn enters the shared permission policy.
use super::turns::StandInPermissionSource;
use super::*;
use crate::protocol::{StandInCommandApproval, StandInPermissionMode, StandInTaskPermissions};
use serde::Deserialize;

const RESTRICTED: StandInTaskPermissions = StandInTaskPermissions {
    permission_mode: StandInPermissionMode::ReadOnly,
    command_approval: Some(StandInCommandApproval::Manual),
};

pub(super) fn local_role_grant(
    role: &Value,
    persisted: bool,
    runs_here: bool,
) -> Option<StandInTaskPermissions> {
    if !persisted || !runs_here || role["enabled"] != true {
        return Some(RESTRICTED);
    }
    (!role["taskPermissions"].is_null()).then(|| {
        StandInTaskPermissions::deserialize(&role["taskPermissions"]).unwrap_or(RESTRICTED)
    })
}

pub(super) enum RoleGrant {
    Local,
    Account {
        user: i64,
        role: String,
        connection: Box<ConnectionConfig>,
        permissions: Option<StandInTaskPermissions>,
    },
}

impl RuntimeWorkRpcHandler {
    // Lookup only. Launch still verifies the live source batch, schedule or
    // owner binding before applying a role's permissions.
    pub(super) fn turn_role<'a>(&self, turn: &'a SpawnTurnRequest) -> Option<(i64, &'a str)> {
        let extra = &turn.request.extra;
        let origin = extra.get("origin")?;
        if !is_codex_runtime(&turn.runtime) || extra.contains_key("resource_event_keys") {
            return None;
        }
        if origin["type"] == "stand_in_identity" {
            return identity_turn_role(turn);
        }
        let user = origin["userId"].as_i64().filter(|user| *user >= 0)?;
        if origin["initiatedBy"] != "stand_in"
            || origin["deviceId"] != self.device_id
            || extra.get("user_id").and_then(Value::as_i64) != Some(user)
        {
            return None;
        }
        let role = origin["standInId"].as_str()?;
        match origin["type"].as_str()? {
            "connection_work" | "dingtalk_work" => {
                if extra.contains_key("standInSchedule") {
                    return None;
                }
                extra.get("standInSourceBindings")?.as_array()?.first()?;
            }
            "stand_in_schedule" => {
                let schedule = extra.get("standInSchedule")?;
                // A continuation can use the original role's preset only when
                // the validated arrangement belongs to that very same role.
                if schedule["userId"] != user
                    || schedule["roleId"] != role
                    || (schedule["continuation"] != true
                        && schedule["id"] != origin["automationId"])
                    || schedule["askBeforeAct"] != false
                    || origin["weeklyReview"] == true
                    || origin["memoryReview"] == true
                    || origin["scheduledHistoryRead"] == true
                    || origin["askBeforeAct"] == true
                {
                    return None;
                }
            }
            _ => return None,
        }
        Some((user, role))
    }

    // Authorization is optional. Bound the wait outside the processing gate
    // and never substitute a stale device copy for a signed-in account.
    pub(super) async fn role_grant(
        &self,
        turn: &SpawnTurnRequest,
    ) -> Result<Option<RoleGrant>, AppIpcError> {
        let Some((user, role)) = self.turn_role(turn) else {
            return Ok(None);
        };
        if user == 0 {
            return Ok(Some(RoleGrant::Local));
        }
        let Ok(connection) = self.require_runtime_connection() else {
            return Ok(None);
        };
        let lookup = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            // Owner verification can populate account metadata in the connection.
            let verified = self.verify_role_grant_connection(&connection, user).await?;
            let permissions = self
                .verified_account_role_permissions_on(&verified, role)
                .await?;
            Ok::<_, AppIpcError>(Some(RoleGrant::Account {
                user,
                role: role.to_owned(),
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

    /// Local presets come from the validated schedule or the role context snapshot.
    pub(super) fn apply_role_grant(
        &self,
        turn: &mut SpawnTurnRequest,
        grant: Option<&RoleGrant>,
    ) -> bool {
        let Some((owner, role_id)) = self.turn_role(turn) else {
            // A different calendar cannot replace a target's grant with its own
            // ambient full-access default when resuming an existing schedule.
            let extra = &turn.request.extra;
            if is_codex_runtime(&turn.runtime)
                && extra
                    .get("standInSchedule")
                    .is_some_and(|s| s["continuation"] == true)
                && extra
                    .get("origin")
                    .is_some_and(|origin| origin["type"] == "stand_in_schedule")
            {
                turn.request.stand_in_task_permissions = Some(RESTRICTED);
            }
            return false;
        };
        // Admission checked the persisted identity in the same read as the task grant.
        if turn.request.extra["origin"]["type"] == "stand_in_identity"
            && !turn.request.stand_in_private_conversation
        {
            return false;
        }
        if matches!(grant, Some(RoleGrant::Local)) && owner == 0 {
            turn.request.stand_in_task_permissions = None;
            return true;
        }
        turn.request.stand_in_task_permissions = match grant {
            Some(RoleGrant::Account {
                user,
                role,
                connection,
                permissions,
            }) if owner == *user
                && role_id == role
                && connection.authenticated_user_id == Some(*user)
                && self.backend_connection_snapshot().ok().flatten().as_ref()
                    == Some(connection.as_ref()) =>
            {
                *permissions
            }
            // Only a successful lookup can establish that no preset exists.
            // Custom connections already require read-only access without a grant.
            _ if crate::runtime_work::custom_connection_work(&turn.request.extra["origin"]) => None,
            _ => Some(RESTRICTED),
        };
        false
    }
}

pub(super) fn identity_turn_role(turn: &SpawnTurnRequest) -> Option<(i64, &str)> {
    use StandInPermissionSource::{OwnerTurn, SavedTask};

    let request = &turn.request;
    let origin = request.extra.get("origin")?;
    if !super::super::util::private_stand_in_chat(origin)
        || !is_codex_runtime(&turn.runtime)
        || request.extra.contains_key("standInSchedule")
        || request.extra.contains_key("standInDelegation")
        || request.extra.contains_key("resource_event_keys")
        || request
            .extra
            .get("source")
            .is_some_and(|source| source["source"] == "im")
    {
        return None;
    }
    // Only Runtime admission can stamp SavedTask on a trusted result continuation.
    // It inherits the receiving role's preset without impersonating direct owner input.
    let admission = StandInPermissionSource::from_queued_request(request);
    let admitted = if super::automatic_turns::is_automatic_input(request) {
        admission == SavedTask
            && request
                .extra
                .get("runtime_command_id")
                .is_some_and(super::stand_in_task_results::is_stand_in_result_command)
    } else {
        matches!(admission, SavedTask | OwnerTurn)
    };
    let (user, role) = super::super::store::assistant_task_owner(origin)?;
    (admitted && user >= 0 && request.extra.get("user_id")?.as_i64() == Some(user))
        .then_some((user, role))
}
