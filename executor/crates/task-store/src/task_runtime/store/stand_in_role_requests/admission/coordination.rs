//! Issue result turns can resume an existing direct specialist under a saved
//! grant. The caller has verified the native or relayed completion and owns
//! both the processing and turn gates. Recheck both records in this transaction.
use super::*;

pub(super) fn admission(id: &str, row: &Value) -> Value {
    let intent = &row["intent"];
    let status = if intent["dependsOn"].is_array() {
        "waiting_for_dependencies"
    } else if intent["sourceRoute"].is_null() {
        "running"
    } else {
        "waiting_for_device"
    };
    json!({"accepted":true,"alreadyAccepted":false,"taskId":id,
        "deviceId":intent["targetDevice"],"status":status,"attempt":row["attempt"]})
}

fn permits(grant: &Value, operation: &str) -> bool {
    grant["operations"]
        .as_array()
        .is_some_and(|items| items.iter().any(|op| op == operation))
}

impl LocalTaskStore {
    /// Verify a task's recorded coordination binding (if present) against the
    /// exact assignment scope. Explicitly unbound (`null`) tasks never satisfy
    /// a prepared trigger scope; pre-upgrade tasks without the field rely on
    /// assignment-window checks in the caller.
    pub fn prepared_coordination_scope_matches(
        id: &str,
        intent: &Value,
        scope: &Value,
        operation: &str,
        allow_explicit_null: bool,
    ) -> bool {
        match intent["issueDelegationGrant"].get("coordination") {
            Some(binding) if !binding.is_null() => {
                binding["taskId"] == id && binding["scope"] == *scope && permits(binding, operation)
            }
            Some(_) => allow_explicit_null,
            None => true,
        }
    }

    pub fn created_on_or_after_assignment(created_at: &str, assignment_start: &str) -> bool {
        let parse = |time: &str| chrono::DateTime::parse_from_rfc3339(time).ok();
        // Cloud assignment history also represents UTC without an offset.
        parse(assignment_start)
            .or_else(|| {
                assignment_start
                    .parse::<chrono::NaiveDateTime>()
                    .ok()
                    .map(|time| time.and_utc().fixed_offset())
            })
            .zip(parse(created_at))
            .is_some_and(|(from, created)| from <= created)
    }

    /// Reject invalid targets before asking the cloud for current assignment
    /// history. This check alone cannot authorize a new continuation.
    pub(in super::super) fn issue_role_candidate(
        id: &str,
        row: &Value,
        authority: &Value,
        operation: &str,
        created_at: &str,
    ) -> bool {
        let scope = &authority["scope"];
        let parent = &scope["runtimeTaskId"];
        let intent = &row["intent"];
        let branch = &intent["roleDelegation"];
        let grant = &intent["issueDelegationGrant"];
        if !permits(authority, operation)
            || scope["userId"].as_i64().is_none_or(|user| user < 0)
            || [
                "deviceId",
                "runtimeTaskId",
                "loopItemId",
                "standInId",
                "humanAssignmentId",
            ]
            .iter()
            .any(|key| scope[*key].as_str().is_none_or(str::is_empty))
            || intent["roleId"].as_str().is_none_or(str::is_empty)
            || intent["targetDevice"].as_str().is_none_or(str::is_empty)
            || row["root"].as_str().is_none_or(str::is_empty)
            || row["userId"] != scope["userId"]
            || row["root"] != branch["root"]
            || intent["sourceTaskId"] != *parent
            || intent["sourceDevice"] != scope["deviceId"]
            || branch["rootDevice"] != scope["deviceId"]
            || branch["ancestors"] != json!([parent])
            || branch["team"] == true
            || branch["roles"] != json!([scope["standInId"], intent["roleId"]])
            || intent["roleId"] == "@primary"
            || intent.get("ownerDelegationGrant").is_some()
            || row["cancelRequested"] == true
            || row["cancelGroup"] == true
            || row["coordinationCancelled"] == true
            || (intent.get("issueDelegationGrant").is_some()
                && (grant["userId"] != scope["userId"]
                    || grant["root"] != row["root"]
                    || grant["rootTaskId"] != *parent))
        {
            return false;
        }
        let membership = grant.get("coordination");
        if let Some(binding) = membership.filter(|value| !value.is_null()) {
            return binding["taskId"] == id
                && binding["scope"] == *scope
                && permits(binding, operation);
        }

        let parse = |time: &str| chrono::DateTime::parse_from_rfc3339(time).ok();
        let (Some(created), Some(through)) = (
            parse(created_at),
            authority["historyThrough"].as_str().and_then(parse),
        ) else {
            return false;
        };
        created <= through
    }

    /// An explicitly unbound task needs both a later trusted dispatch and
    /// evidence that the current assignment already covered it at creation.
    pub fn issue_role_member(
        id: &str,
        row: &Value,
        authority: &Value,
        operation: &str,
        created_at: &str,
    ) -> bool {
        if !Self::issue_role_candidate(id, row, authority, operation, created_at) {
            return false;
        }
        let membership = row["intent"]["issueDelegationGrant"].get("coordination");
        if membership.is_some_and(|binding| !binding.is_null()) {
            return true;
        }
        match authority.get("historyFrom") {
            Some(start) => start
                .as_str()
                .is_some_and(|value| Self::created_on_or_after_assignment(created_at, value)),
            None => membership.is_none(),
        }
    }

    /// Return the durable admission, including the original target generation,
    /// even if the worker has already advanced while the notification was replayed.
    pub fn continue_issue_role_from_result(
        &self,
        id: &str,
        user: i64,
        intent: &Value,
        authority: &Value,
        action: &Value,
        expected_attempt: Option<u64>,
    ) -> Result<Value, TaskRuntimeError> {
        let invalid = || TaskRuntimeError::VersionConflict;
        let root = branch_root(intent)?;
        let source_root = action["triggerRoot"].as_str().ok_or_else(invalid)?;
        let trigger = action["triggerTaskId"].as_str().ok_or_else(invalid)?;
        let receipt = action["receipt"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(invalid)?;
        if id == trigger
            || authority["scope"] != action["scope"]
            || authority["scope"]["userId"] != user
        {
            return Err(invalid());
        }

        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rows = delegation_rows(&tx, user, root)?;
        let other_root = (root != source_root)
            .then(|| delegation_rows(&tx, user, source_root))
            .transpose()?;
        let sources = other_root.as_ref().unwrap_or(&rows);
        let mut row = rows.get(id).cloned().ok_or_else(invalid)?;
        let source = sources.get(trigger).ok_or_else(invalid)?;
        let saved = &row["intent"];
        check_cancellation(&rows, id, saved)?;
        check_cancellation(sources, trigger, &source["intent"])?;
        for (task, record, operation) in [(trigger, source, "status"), (id, &row, "continue")] {
            let created: String =
                if record["intent"]["issueDelegationGrant"]["coordination"].is_null() {
                    tx.query_row(
                        "SELECT created_at FROM loop_items WHERE id=?1",
                        [task],
                        |row| row.get(0),
                    )?
                } else {
                    String::new()
                };
            if cancellation::stopped(
                &tx,
                user,
                task,
                record["attempt"].as_u64().unwrap_or_default(),
            )? || !Self::issue_role_member(task, record, authority, operation, &created)
            {
                return Err(invalid());
            }
        }
        let grant = &intent["issueDelegationGrant"];
        if !saved["issueDelegationGrant"]["coordination"].is_null() {
            if saved["issueDelegationGrant"] != *grant {
                return Err(invalid());
            }
        } else if !replica::verified_issue_membership(id, user, saved, intent)
            || grant["coordination"]["scope"] != authority["scope"]
            || grant["coordination"]["operations"] != authority["operations"]
        {
            return Err(invalid());
        }
        let current = source["attempt"].as_u64().unwrap_or_default();
        let trigger_attempt = action["triggerAttempt"].as_u64().ok_or_else(invalid)?;
        if !same_followup_target(saved, intent) || trigger_attempt > current {
            return Err(invalid());
        }
        let request = ledger::coordination_id(user, id, action);
        let check_replayed_stop = |response: Value| -> Result<Value, TaskRuntimeError> {
            let admitted = response["attempt"].as_u64().ok_or_else(invalid)?;
            if admitted != row["attempt"].as_u64().unwrap_or_default()
                && cancellation::stopped(&tx, user, id, admitted)?
            {
                return Err(invalid());
            }
            Ok(response)
        };
        // A newer turn can replace the live result and its coordination marker.
        // Only the receipt of this exact, still-authorized action survives that change.
        if trigger_attempt < current {
            if cancellation::stopped(&tx, user, trigger, trigger_attempt)? {
                return Err(invalid());
            }
            return ledger::coordination_receipt(&tx, id, user, root, intent, &request)?
                .ok_or(TaskRuntimeError::StandInRoleResultStale)
                .and_then(check_replayed_stop);
        }
        let prior = &source["coordinatedResult"];
        let prepared = &source["preparedCoordination"];
        let coordinated = (prior["scope"] == authority["scope"] && prior["receipt"].is_string())
            || (prepared["scope"] == authority["scope"]
                && prepared["activatedReceipt"].is_string());
        if (root == source_root && !coordinated)
            || source["terminalError"].is_string()
            || (!source["intent"]["sourceRoute"].is_null()
                && source["resultReceipt"] != receipt
                && source["pendingResult"]["resultId"] != receipt)
        {
            return Err(invalid());
        }
        if let Some(response) = ledger::coordination_receipt(&tx, id, user, root, intent, &request)?
        {
            return check_replayed_stop(response);
        }
        let attempt = row["attempt"].as_u64().unwrap_or_default();
        if expected_attempt != Some(attempt)
            || source["resultConsumedReceipt"] == receipt
            || !row["taskAddress"].is_object()
            || row["terminalError"].is_string()
            || row["pendingPreparedCoordination"].is_object()
            || row["preparedCoordination"]["activatedReceipt"] == receipt
            || (!saved["sourceRoute"].is_null()
                && (row["resultStatus"] != "done" || !row["resultReceipt"].is_string()))
        {
            return Err(invalid());
        }
        let bounds = dependency_bounds(&rows, id, intent)?;
        let mut next = intent.clone();
        next["followupRequestId"] = json!(request);
        if saved["followupRequestId"].is_null() {
            ledger::record(&tx, id, &row, saved, false, true)?;
        }
        advance_followup(&tx, user, id, &mut row, &next, bounds)?;
        row["coordinatedResult"] = action.clone();
        let response = admission(id, &row);
        tx.execute(
            "UPDATE loop_items SET metadata=?2,updated_at=?3 WHERE id=?1",
            params![id, row.to_string(), now()],
        )?;
        ledger::record_coordinated(&tx, id, &row, &next, &response)?;
        tx.commit()?;
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope() -> Value {
        json!({"userId":7,"deviceId":"desktop","runtimeTaskId":"parent","projectStore":"cloud",
            "cloudProjectId":"project","loopItemId":"issue","standInId":"coordinator","humanAssignmentId":"assignment"})
    }

    fn assignment(id: &str) -> Value {
        json!({"requestId":id,"title":id,"sourceDevice":"desktop","targetDevice":"desktop",
            "sourceTaskId":"parent","roleId":"developer","message":"initial",
            "roleDelegation":{"ancestors":["parent"],"roles":["coordinator","developer"],
                "root":id,"rootDevice":"desktop"},
            "issueDelegationGrant":{"userId":7,"root":id,"rootTaskId":"parent",
                "coordination":{"scope":scope(),"taskId":id,"operations":["status","continue"]}}})
    }

    #[test]
    fn a_legacy_record_requires_a_trusted_cutoff_and_new_memberships_are_exact() {
        let authority = json!({"scope":scope(),"operations":["status","continue"],"historyThrough":"2026-12-01T12:00:00Z"});
        let mut row = json!({"userId":7,"root":"main","intent":assignment("main")});
        let check = |record: &Value, date: &str| {
            LocalTaskStore::issue_role_member("main", record, &authority, "continue", date)
        };
        assert!(check(&row, ""));
        for key in [
            "userId",
            "deviceId",
            "runtimeTaskId",
            "projectStore",
            "cloudProjectId",
            "loopItemId",
            "standInId",
            "humanAssignmentId",
        ] {
            let mut changed = row.clone();
            changed["intent"]["issueDelegationGrant"]["coordination"]["scope"][key] =
                json!("other");
            assert!(!check(&changed, "2026-01-01T00:00:00Z"), "{key}");
        }
        row["intent"]["issueDelegationGrant"]["coordination"]["operations"] = json!(["status"]);
        assert!(!check(&row, ""));
        row["intent"]["issueDelegationGrant"]["coordination"] = Value::Null;
        assert!(!check(&row, "2026-01-01T00:00:00Z"));
        let mut renewed = authority.clone();
        renewed["historyFrom"] = json!("2026-12-01T10:00:00");
        let eligible =
            |at| LocalTaskStore::issue_role_member("main", &row, &renewed, "continue", at);
        assert!(!eligible("2026-12-01T09:59:59Z"));
        assert!(eligible("2026-12-01T19:00:00+08:00"));
        assert!(!eligible("2026-12-01T12:00:00.001Z"));
        assert!(!eligible("invalid"));
        row["intent"]["issueDelegationGrant"]
            .as_object_mut()
            .unwrap()
            .remove("coordination");
        assert!(!check(&row, "2026-12-02T00:00:00Z"));
        assert!(!check(&row, "invalid"));
        assert!(!check(&row, "2026-12-01T12:00:00.001Z"));
        assert!(check(&row, "2026-12-01T20:00:00+08:00"));
        assert!(check(&row, "2026-11-30T00:00:00Z"));
        row["intent"]
            .as_object_mut()
            .unwrap()
            .remove("issueDelegationGrant");
        assert!(check(&row, "2026-11-30T00:00:00Z"));
        row["intent"]["roleDelegation"]["ancestors"] = json!(["parent", "indirect"]);
        assert!(!check(&row, "2026-11-30T00:00:00Z"));
    }

    #[test]
    fn an_activated_site_can_retest_a_sibling_only_with_the_verified_result() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let mut site = assignment("site");
        let mut qa = assignment("qa");
        qa["roleDelegation"]["root"] = json!("site");
        qa["issueDelegationGrant"]["root"] = json!("site");
        for (id, root, request) in [
            ("site", "site", &site),
            ("qa", "site", &qa),
            ("admin", "admin", &assignment("admin")),
        ] {
            store
                .reserve_stand_in_role_request(id, 7, root, request, 16)
                .unwrap();
            store
                .record_stand_in_role_task_address(id, 7, 0, "desktop")
                .unwrap();
        }
        let mut plan = json!({"scope":scope(),"triggerTaskId":"admin","triggerRoot":"admin","triggerAttempt":0});
        site["followupRequestId"] = json!("adapt");
        site["preparedCoordination"] = plan.clone();
        store
            .continue_stand_in_role_request("site", 7, "admin", &site, Some(0))
            .unwrap();
        plan["receipt"] = json!("admin-result");
        plan["evidence"] = json!({"taskId":"admin","attempt":0,"status":"done"});
        store
            .activate_prepared_role_task("site", 7, 1, &plan)
            .unwrap();
        store
            .record_stand_in_role_task_address("site", 7, 1, "desktop")
            .unwrap();
        let authority = json!({"scope":scope(),"operations":["status","continue"]});
        let action = json!({"scope":scope(),"triggerTaskId":"site","triggerRoot":"site","triggerAttempt":1,"receipt":"adapted"});
        assert!(
            store
                .issue_role_result_target("qa", 7, "site", Some("site"), Some(1), &authority)
                .unwrap()
                .unwrap()
                .2
        );
        qa["followupRequestId"] = json!("retest");
        let retest =
            || store.continue_issue_role_from_result("qa", 7, &qa, &authority, &action, Some(0));
        let first = retest().unwrap();
        assert_eq!(first["attempt"], 1);
        assert_eq!(retest().unwrap()["alreadyAccepted"], true);

        let mut revision = assignment("admin");
        revision["followupRequestId"] = json!("revise-admin");
        store
            .continue_stand_in_role_request("admin", 7, "admin", &revision, Some(0))
            .unwrap();
        drop(store);
        let store = LocalTaskStore::open(dir.path().join("tasks.sqlite")).unwrap();
        let accepted = store.stand_in_role_request("site", 7).unwrap().unwrap();
        let replay =
            |activation: &Value| store.activate_prepared_role_task("site", 7, 1, activation);
        assert_eq!(replay(&plan).unwrap(), (accepted.clone(), true));
        let mut stale = plan.clone();
        stale["receipt"] = json!("unaccepted");
        assert!(replay(&stale).is_err());
        let mut altered = plan.clone();
        altered["evidence"]["status"] = json!("failed");
        assert!(replay(&altered).is_err());
        assert_eq!(
            store.stand_in_role_request("site", 7).unwrap().unwrap(),
            accepted
        );
        store
            .request_stand_in_role_cancellation(7, "desktop", "parent", "admin", Some("admin"))
            .unwrap();
        assert!(replay(&plan).is_err());
    }

    #[test]
    fn original_admission_survives_restart_and_only_new_results_advance_the_target() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tasks.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let mut site = assignment("site");
        let mut admin = assignment("admin");
        admin["sourceRoute"] = json!("route");
        admin["targetDevice"] = json!("remote");
        for (id, intent, device) in [("site", &site, "desktop"), ("admin", &admin, "remote")] {
            store
                .reserve_stand_in_role_request(id, 7, id, intent, 16)
                .unwrap();
            store
                .record_stand_in_role_task_address(id, 7, 0, device)
                .unwrap();
        }
        store
            .mark_stand_in_role_result_consumed(
                7,
                "desktop",
                "parent",
                Some("site"),
                "site-outcome",
                Some(0),
            )
            .unwrap();
        assert_eq!(
            store
                .direct_role_requests_for_parent(7, "desktop", "parent")
                .unwrap()
                .len(),
            1
        );
        store
            .record_remote_stand_in_role_result("admin", 7, 0, "done", Some("first"))
            .unwrap();
        let authority = json!({"scope":scope(),"operations":["status","continue"]});
        let mut action = json!({"scope":scope(),"triggerTaskId":"admin","triggerRoot":"admin","triggerAttempt":0,"receipt":"first"});
        let submit = |db: &LocalTaskStore, task: &Value, result: &Value, attempt| {
            db.continue_issue_role_from_result("site", 7, task, &authority, result, attempt)
        };
        site["message"] = json!("Check the admin response");
        site["followupRequestId"] = json!("request");
        let mut replaced = site.clone();
        replaced["issueDelegationGrant"]["coordination"]["operations"] =
            json!(["status", "continue", "other"]);
        assert!(submit(&store, &replaced, &action, Some(0)).is_err());
        let accepted = submit(&store, &site, &action, Some(0)).unwrap();
        assert_eq!(accepted["attempt"], 1);
        assert_eq!(
            store
                .direct_role_requests_for_parent(7, "desktop", "parent")
                .unwrap()
                .len(),
            2
        );
        drop(store);
        let store = LocalTaskStore::open(&path).unwrap();
        site["followupRequestId"] = json!("different");
        site["message"] = json!("Rephrased");
        let mut replay = accepted;
        replay["alreadyAccepted"] = json!(true);
        assert_eq!(submit(&store, &site, &action, None).unwrap(), replay);
        store
            .record_stand_in_role_task_address("site", 7, 1, "desktop")
            .unwrap();
        let mut qa = assignment("qa");
        qa["roleDelegation"]["root"] = json!("site");
        qa["issueDelegationGrant"]["root"] = json!("site");
        store
            .reserve_stand_in_role_request("qa", 7, "site", &qa, 16)
            .unwrap();
        let route = |attempt| {
            store
                .issue_role_result_target("qa", 7, "site", Some("site"), Some(attempt), &authority)
                .unwrap()
                .map(|(_, _, coordinated)| coordinated)
        };
        assert_eq!(route(1), Some(true));
        let revoked = json!({"scope":scope(),"operations":["status"]});
        assert!(store
            .issue_role_result_target("qa", 7, "site", Some("site"), Some(1), &revoked)
            .unwrap()
            .is_none());
        let mut ordinary = site.clone();
        ordinary["followupRequestId"] = json!("trusted-ordinary");
        store
            .continue_stand_in_role_request("site", 7, "site", &ordinary, Some(1))
            .unwrap();
        store
            .record_stand_in_role_task_address("site", 7, 2, "desktop")
            .unwrap();
        // A stale source must be verified by coordinated admission, never routed as ordinary work.
        assert_eq!(
            route(1),
            Some(true),
            "Late result cannot use the ordinary route"
        );
        assert_eq!(route(2), Some(false));
        assert_eq!(submit(&store, &site, &action, Some(2)).unwrap(), replay);
        admin["followupRequestId"] = json!("correction");
        store
            .continue_stand_in_role_request("admin", 7, "admin", &admin, Some(0))
            .unwrap();
        store
            .record_stand_in_role_task_address("admin", 7, 1, "remote")
            .unwrap();
        store
            .record_remote_stand_in_role_result("admin", 7, 1, "done", Some("second"))
            .unwrap();
        // Advancing the source cannot erase an admission or authorize other work.
        let mut unrelated = action.clone();
        unrelated["receipt"] = json!("unaccepted");
        assert!(matches!(
            submit(&store, &site, &unrelated, Some(2)),
            Err(TaskRuntimeError::StandInRoleResultStale)
        ));
        assert_eq!(submit(&store, &site, &action, None).unwrap(), replay);
        assert_eq!(
            store.stand_in_role_request("site", 7).unwrap().unwrap()["attempt"],
            2
        );
        action["triggerAttempt"] = json!(1);
        assert!(matches!(
            submit(&store, &site, &action, Some(2)),
            Err(TaskRuntimeError::VersionConflict)
        ));
        action["receipt"] = json!("second");
        assert!(submit(&store, &site, &action, Some(1)).is_err());
        assert_eq!(
            submit(&store, &site, &action, Some(2)).unwrap()["attempt"],
            3
        );
        store
            .request_stand_in_role_cancellation(7, "desktop", "parent", "admin", Some("admin"))
            .unwrap();
        assert!(submit(&store, &site, &action, None).is_err());
        assert_eq!(
            store.stand_in_role_request("admin", 7).unwrap().unwrap()["resultReceipt"],
            "second"
        );
    }
}
