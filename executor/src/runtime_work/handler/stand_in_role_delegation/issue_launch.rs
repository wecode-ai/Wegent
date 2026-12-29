//! A direct owner message continues a bound task without accepting a new assignment.
use super::super::turns::StandInPermissionSource;
use super::*;

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) enum IssueRoleCheck {
    Delegation,
    OwnerContinuation,
}

impl IssueRoleCheck {
    pub(super) fn for_turn(turn: &SpawnTurnRequest) -> Self {
        // schedule_turn replaces any caller-provided permission source at admission.
        if StandInPermissionSource::from_queued_request(&turn.request)
            == StandInPermissionSource::OwnerTurn
            && !turn.is_automatic_input()
            && turn.scoped_followup.is_none()
            && !turn.request.extra.contains_key("resource_event_keys")
            && turn
                .request
                .extra
                .get("source")
                .is_none_or(|source| source["source"] != "im")
        {
            Self::OwnerContinuation
        } else {
            Self::Delegation
        }
    }

    // Independent Issues use an assignment as their access grant.
    pub(super) fn manual_project(self, origin: &Value) -> bool {
        self == Self::OwnerContinuation
            && matches!(origin["projectStore"].as_str(), Some("cloud" | "local"))
    }
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn check_issue_source(
        &self,
        store: &LocalTaskStore,
        actor: &RuntimeTaskLink,
        settings: &Value,
        user: i64,
        device: Option<&str>,
        check: IssueRoleCheck,
    ) -> Result<(Value, bool), AppIpcError> {
        let origin = &actor.runtime_handle["origin"];
        let source_role = self.checked_issue_role(actor, settings, user, check)?;
        let cross_device = source_role["channelTaskPolicy"]["issue"]["crossDevice"] != false;
        if !cross_device && device.is_some_and(|device| !self.stand_in_device_runs_here(device)) {
            return Err(issue_channel_denied());
        }
        let issue = if check.manual_project(origin) {
            self.read_stand_in_issue(store, user, origin).await?
        } else {
            self.validated_issue_followup(store, user, &source_role, origin, true, false)
                .await?
                .0
        };
        if origin["projectStore"] == "cloud" && issue["permissions"]["execute"] != true {
            return Err(denied());
        }
        Ok((issue, cross_device))
    }

    pub(super) fn checked_issue_role(
        &self,
        actor: &RuntimeTaskLink,
        settings: &Value,
        user: i64,
        check: IssueRoleCheck,
    ) -> Result<Value, AppIpcError> {
        let origin = &actor.runtime_handle["origin"];
        if !supports_issue_role_delegation(origin)
            || origin["runtimeTaskId"] != actor.local_task_id
            || !owned_role_task(actor, user, &self.device_id)
            || !settings["lifecycle"]["status"].is_null()
            || !self.is_bound_issue_conversation(actor, user)
        {
            return Err(denied());
        }
        stand_in_identities(settings)
            .into_iter()
            .find(|role| {
                role["id"] == origin["standInId"]
                    && (check.manual_project(origin) || role["enabled"] == true)
                    && self.stand_in_role_runs_here(role)
            })
            .ok_or_else(denied)
    }
}
