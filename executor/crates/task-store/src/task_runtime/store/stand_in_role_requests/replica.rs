//! Advance an executing device's replica only after the dispatcher verified the turn.
use super::*;
use rusqlite::Transaction;

pub(super) fn verified_request(
    transaction: &Transaction<'_>,
    id: &str,
    user: i64,
    root: &str,
    intent: &Value,
    attempt: u64,
    saved: Value,
) -> Result<Value, TaskRuntimeError> {
    let previous = saved["attempt"].as_u64().unwrap_or(0);
    if saved["userId"] != user || saved["root"] != root || attempt < previous {
        return Err(TaskRuntimeError::VersionConflict);
    }
    if attempt == previous {
        return if saved["intent"] == *intent {
            Ok(saved)
        } else {
            Err(TaskRuntimeError::VersionConflict)
        };
    }
    if saved["cancelRequested"] == true {
        return Err(TaskRuntimeError::StandInRoleRequestCancelled);
    }
    if !same_branch(id, user, &saved["intent"], intent) {
        return Err(TaskRuntimeError::VersionConflict);
    }
    // Addresses, errors, staged results and cancellation acknowledgements describe
    // the old attempt. Only the verified branch identity carries across attempts.
    let metadata = json!({"userId":user,"root":root,"intent":intent,"attempt":attempt});
    transaction.execute(
        "UPDATE loop_items SET metadata=?2,updated_at=?3
         WHERE id=?1 AND resource_type='stand_in_role_request'",
        params![id, metadata.to_string(), now()],
    )?;
    Ok(metadata)
}

// A verified source may add membership to an older direct Issue assignment.
// The issuer, parent, branch and any other fields in the original grant stay fixed.
pub(super) fn verified_issue_membership(
    id: &str,
    user: i64,
    previous: &Value,
    next: &Value,
) -> bool {
    let grant = &next["issueDelegationGrant"];
    let membership = &grant["coordination"];
    let scope = &membership["scope"];
    if !next["followupRequestId"].is_string()
        || next["roleId"] == "@primary"
        || previous.get("ownerDelegationGrant").is_some()
        || previous["issueDelegationGrant"]
            .get("coordination")
            .is_some_and(|value| !value.is_null())
        || next["roleDelegation"]["team"] == true
        || next["roleDelegation"]["ancestors"] != json!([next["sourceTaskId"]])
        || next["roleDelegation"]["roles"] != json!([scope["standInId"], next["roleId"]])
        || membership["taskId"] != id
        || !membership["operations"]
            .as_array()
            .is_some_and(|ops| !ops.is_empty() && ops.iter().all(|op| op.is_string()))
        || scope["userId"] != user
        || scope["runtimeTaskId"] != next["sourceTaskId"]
        || scope["deviceId"] != next["sourceDevice"]
        || !scope["humanAssignmentId"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
        || grant["userId"] != user
        || grant["root"] != next["roleDelegation"]["root"]
        || grant["rootTaskId"] != next["sourceTaskId"]
    {
        return false;
    }
    let mut expected = previous.get("issueDelegationGrant").cloned().unwrap_or_else(||
        json!({"userId":user, "rootTaskId":next["sourceTaskId"], "root":next["roleDelegation"]["root"]}));
    if !expected.is_object() {
        return false;
    }
    expected["coordination"] = membership.clone();
    expected == *grant
}

fn same_branch(id: &str, user: i64, previous: &Value, next: &Value) -> bool {
    let verified_membership = previous["issueDelegationGrant"] != next["issueDelegationGrant"]
        && verified_issue_membership(id, user, previous, next);
    // A continuation uses the original native workspace. The initial
    // repository selection is never accepted on a follow-up.
    let resumed_workspace =
        next["followupRequestId"].is_string() && next.get("repositories").is_none();
    // All other fields, including future identity and routing fields, are immutable.
    let (Some(previous), Some(next)) = (previous.as_object(), next.as_object()) else {
        return false;
    };
    let primary = previous.get("roleId").and_then(Value::as_str) == Some("@primary");
    let mutable = |key: &str| {
        matches!(key, "message" | "dependsOn" | "followupRequestId")
            || (primary && key == "followupOwnerRequest")
            || (verified_membership && key == "issueDelegationGrant")
            || (resumed_workspace && key == "repositories")
    };
    previous
        .iter()
        .all(|(key, value)| mutable(key) || next.get(key) == Some(value))
        && next
            .keys()
            .all(|key| mutable(key) || previous.contains_key(key))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verified_issue_followup_binds_a_legacy_replica_without_changing_its_workspace() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let first = json!({"sourceDevice":"desktop","sourceRoute":"dispatcher",
            "targetDevice":"cloud","roleId":"writer","sourceTaskId":"parent",
            "roleDelegation":{"root":"batch","rootDevice":"desktop","roles":["owner","writer"],"ancestors":["parent"]},
            "title":"Original","requestId":"initial","message":"draft",
            "repositories":[{"path":"site","branch":"develop"}]});
        let reserve = |intent: &Value, attempt| {
            store.reserve_verified_stand_in_role_request(
                "site-task",
                7,
                "batch",
                intent,
                16,
                attempt,
            )
        };
        reserve(&first, 0).unwrap();
        let mut next = first.clone();
        next.as_object_mut().unwrap().remove("repositories");
        next["message"] = json!("review");
        next["followupRequestId"] = json!("result-turn");
        next["issueDelegationGrant"] = json!({"root":"batch","rootTaskId":"parent","userId":7,
            "coordination":{"taskId":"site-task","operations":["status","continue"],
                "scope":{"userId":7,"deviceId":"desktop","runtimeTaskId":"parent",
                    "standInId":"owner","humanAssignmentId":"assigned","projectStore":"cloud",
                    "cloudProjectId":"project","loopItemId":"issue"}}});
        for invalid in [
            {
                let mut changed = next.clone();
                changed["issueDelegationGrant"]["coordination"]["taskId"] = json!("other");
                changed
            },
            {
                let mut changed = next.clone();
                changed["issueDelegationGrant"]["coordination"]["scope"] = json!("other");
                changed
            },
            {
                let mut changed = next.clone();
                changed["issueDelegationGrant"]["coordination"]["scope"]["humanAssignmentId"] =
                    json!("");
                changed
            },
            {
                let mut changed = next.clone();
                changed["issueDelegationGrant"]["coordination"]["operations"] = json!("continue");
                changed
            },
            {
                let mut changed = next.clone();
                changed["issueDelegationGrant"]["coordination"]["operations"] = json!([]);
                changed
            },
        ] {
            assert!(matches!(
                reserve(&invalid, 1),
                Err(TaskRuntimeError::VersionConflict)
            ));
        }
        let mut changed = next.clone();
        changed["repositories"] = json!([{"path":"admin","branch":"main"}]);
        assert!(matches!(
            reserve(&changed, 1),
            Err(TaskRuntimeError::VersionConflict)
        ));
        let admitted = reserve(&next, 1).unwrap();
        assert_eq!(admitted["intent"], next);
        assert_eq!(reserve(&next, 1).unwrap(), admitted);
        assert!(matches!(
            reserve(&changed, 2),
            Err(TaskRuntimeError::VersionConflict)
        ));
        // Once coordination membership is bound, later turns cannot rebind assignment or widen operations.
        for mutation in [
            {
                let mut rebound = next.clone();
                rebound["followupRequestId"] = json!("rebind-turn");
                rebound["issueDelegationGrant"]["coordination"]["scope"]["humanAssignmentId"] =
                    json!("new-assignment");
                rebound
            },
            {
                let mut widened = next.clone();
                widened["followupRequestId"] = json!("widen-turn");
                widened["issueDelegationGrant"]["coordination"]["operations"] =
                    json!(["status", "continue", "admin"]);
                widened
            },
        ] {
            assert!(matches!(
                reserve(&mutation, 2),
                Err(TaskRuntimeError::VersionConflict)
            ));
        }
    }

    #[test]
    fn verified_replica_rejects_reordered_turns_and_late_side_effects() {
        let directory = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(directory.path().join("tasks.sqlite")).unwrap();
        let first = json!({"sourceDevice":"desktop","targetDevice":"cloud","roleId":"writer",
            "sourceTaskId":"parent","title":"Original","requestId":"initial","message":"draft","requestBrief":"draft"});
        let mut next = first.clone();
        next["message"] = json!("revise");
        next["requestBrief"] = json!("revise");
        next["followupRequestId"] = json!("second");
        let reserve = |intent: &Value, attempt| {
            store.reserve_verified_stand_in_role_request("task", 7, "root", intent, 16, attempt)
        };
        let initial = reserve(&first, 0).unwrap();
        assert!(initial["intent"].get("requestBrief").is_none());
        assert_eq!(reserve(&first, 0).unwrap(), initial);
        store
            .record_stand_in_role_task_address("task", 7, 0, "cloud")
            .unwrap();
        let outcome = json!({"status":"done","resultId":"old"});
        assert!(store
            .stage_remote_stand_in_role_result("task", 7, 0, &outcome)
            .unwrap());
        let second = reserve(&next, 1).unwrap();
        assert!(second["intent"].get("requestBrief").is_none());
        assert!(second["taskAddress"].is_null() && second["pendingResult"].is_null());
        assert_eq!(second["attempt"], 1);
        assert_eq!(reserve(&next, 1).unwrap(), second);
        let mut changed = next.clone();
        changed["targetDevice"] = json!("other");
        for (intent, attempt) in [(&changed, 2), (&first, 0), (&first, 1)] {
            assert!(matches!(
                reserve(intent, attempt),
                Err(TaskRuntimeError::VersionConflict)
            ));
        }
        assert!(!store
            .stage_remote_stand_in_role_result("task", 7, 0, &outcome)
            .unwrap());
        store
            .record_remote_stand_in_role_result("task", 7, 0, "done", Some("old"))
            .unwrap();
        store
            .record_stand_in_role_route_failure("task", 7, 0, "stale_error", false)
            .unwrap();
        assert!(!store
            .record_stand_in_role_dependency_state("task", 7, 0, "ready", Some(&json!([])))
            .unwrap());
        assert!(store
            .record_stand_in_role_task_address("task", 7, 0, "cloud")
            .is_err());
        assert!(store
            .mark_inbound_stand_in_role_cancellation("task", 7, 0)
            .is_err());
        assert_eq!(
            store.stand_in_role_request("task", 7).unwrap(),
            Some(second)
        );
    }
}
