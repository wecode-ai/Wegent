//! Durable intake for one authenticated native cloud page.
use super::*;

const PAGE: usize = 100;
const PROTOCOL: &str = "cloud-native-seq";

fn cloud_start(target: &Value) -> Result<i64, TaskRuntimeError> {
    if target["projectStore"] != "cloud" || target["binding"]["sourceProtocol"] != PROTOCOL {
        return Err(invalid("Native cloud coordination is unavailable"));
    }
    target["binding"]["sourceStartSeq"]
        .as_i64()
        .filter(|cursor| *cursor >= 0)
        .ok_or_else(|| invalid("Missing native cloud binding cursor"))
}

fn point_key(event: &Value) -> Value {
    json!({"kind":event["sourceKind"],"entityId":event["sourceId"],"issueId":event["issueId"]})
}

fn pending(connection: &Connection, context: &str) -> Result<Vec<Value>, TaskRuntimeError> {
    let mut query = connection.prepare_cached(
        "SELECT payload FROM project_router_pending WHERE context_id=?1 ORDER BY due,event_id LIMIT ?2",
    )?;
    let rows = query.query_map(params![context, PAGE], |row| row.get::<_, String>(0))?;
    rows.map(|row| feed::parse(row?)).collect()
}

// Persist only the latest revision per Issue. A new full-board scan is never
// needed to reconstruct this state on restart or to recheck pending access.
fn collect_issues(
    tx: &Connection,
    state: &mut Value,
    context: &str,
    page: &Value,
    accepted: &mut HashSet<String>,
    make_event: impl Fn(&Value) -> Result<Option<Value>, TaskRuntimeError>,
) -> Result<bool, TaskRuntimeError> {
    let Some(rows) = page["issues"].as_array() else {
        return Ok(false);
    };
    if rows.len() > 20 {
        return Err(invalid("Too many cloud Issues"));
    }
    let cutoff = state["target"]["binding"]["sourceCutoff"]
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .ok_or_else(|| invalid("Project source cutoff is unavailable"))?;
    let include = planning::policy(&state["target"]).is_some_and(|p| p.include_existing_issues);
    for row in rows {
        let Some(mut event) = make_event(row)? else {
            continue;
        };
        let id = event["issueId"]
            .as_str()
            .ok_or_else(|| invalid("Missing cloud Issue identity"))?
            .to_owned();
        planning::observe(state, &event["issue"]);
        let key = format!("issue:{id}");
        let digest = LocalTaskStore::coordination_event_version(&event["issue"]);
        let changed=tx.execute(
            "INSERT INTO project_router_receipts(context_id,snapshot_id,receipt) VALUES(?1,?2,?3)
             ON CONFLICT(context_id,snapshot_id) DO UPDATE SET receipt=excluded.receipt WHERE receipt<>excluded.receipt",
            params![context,key,json!(digest).to_string()])?;
        if changed == 0 {
            continue;
        }
        let at = event["receivedAt"]
            .as_str()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .ok_or_else(|| invalid("Invalid cloud Issue timestamp"))?;
        if at < cutoff {
            if !include || state["questions"].get(&id).is_some() {
                continue;
            }
            let Some(input) = planning::candidate(&state["target"], &event["issue"]) else {
                continue;
            };
            event = input;
        } else if let Some(questions) = state["questions"].as_object_mut() {
            questions.remove(&id);
        }
        let entity = LocalTaskStore::coordination_event_version(&json!(["issue", id]));
        event["sourceEntity"] = json!(entity);
        event["sourceKind"] = json!("issue");
        event["sourceId"] = json!(id);
        event["status"] = json!("pending");
        feed::save_pending(tx, context, &event)?;
        accepted.insert(entity);
    }
    state["cloudIssueCursor"] = page["nextIssue"].clone();
    if state["cloudIssueCursor"].is_null() {
        state["bootstrapDone"] = json!(true);
    }
    Ok(state["bootstrapDone"] != true)
}

// The persisted maps preserve insertion order. Keep discovery independent of
// this rotation so unreviewed results do not trigger a tight intake loop.
fn tracked_page(state: &Value) -> (Vec<String>, usize) {
    let maps = ["activeWork", "outcomes"]
        .into_iter()
        .filter_map(|key| state[key].as_object());
    let total = maps.clone().map(|map| map.len()).sum::<usize>();
    let offset = state["cloudWorkOffset"].as_u64().unwrap_or_default() as usize;
    let start = if offset < total { offset } else { 0 };
    let previous = state["lastReview"]["issueId"].as_str();
    let mut ids = maps
        .flat_map(|map| map.keys())
        .skip(start)
        .take(PAGE - usize::from(previous.is_some()))
        .cloned()
        .collect::<Vec<_>>();
    let end = start + ids.len();
    if let Some(id) = previous {
        if !ids.iter().any(|key| key == id) {
            ids.push(id.to_owned());
        }
    }
    (ids, if end < total { end } else { 0 })
}

fn refresh_tracked(
    state: &mut Value,
    page: &Value,
    make_event: impl Fn(&Value) -> Result<Option<Value>, TaskRuntimeError>,
) -> Result<Vec<String>, TaskRuntimeError> {
    let (ids, next) = tracked_page(state);
    if !ids.is_empty() && page["trackedIds"] != json!(ids) {
        return Err(TaskRuntimeError::VersionConflict);
    }
    let rows = page["tracked"].as_array().map_or(&[][..], Vec::as_slice);
    if rows.len() != ids.len() {
        return Err(invalid("Missing cloud work refresh"));
    }
    for (id, row) in ids.iter().zip(rows) {
        if row.is_null() {
            for key in ["activeWork", "outcomes", "questions"] {
                if let Some(map) = state[key].as_object_mut() {
                    map.remove(id);
                }
            }
            if state["lastReview"]["issueId"] == id.as_str() {
                state["lastReview"] = Value::Null;
            }
            continue;
        }
        if row["kind"] != "issue"
            || row["issue"]["id"] != id.as_str()
            || row["entityId"] != id.as_str()
        {
            return Err(invalid("Cloud work refresh changed the Issue identity"));
        }
        let event = make_event(row)?.ok_or_else(|| invalid("Invalid cloud work state"))?;
        planning::observe(state, &event["issue"]);
        if let Some(outcome) = state["outcomes"].get_mut(id.as_str()) {
            outcome["title"] = event["issue"]["title"].clone();
        }
    }
    state["cloudWorkOffset"] = json!(next);
    Ok(ids)
}

impl LocalTaskStore {
    pub fn project_router_cloud_tracked_ids(state: &Value) -> Vec<String> {
        tracked_page(state).0
    }

    pub fn project_router_cloud_request(
        &self,
        target: &Value,
    ) -> Result<(i64, Vec<Value>), TaskRuntimeError> {
        let start = cloud_start(target)?;
        let connection = self.connection()?;
        let state = read_on(&connection, target)?;
        let after = state["sourceCursor"].as_i64().unwrap_or(start);
        Ok((after, pending(&connection, &context_id(target))?))
    }

    pub fn project_router_cloud_snapshot(
        &self,
        target: &Value,
        project: &Value,
        group: &Value,
        cursor: (i64, &[Value]),
        page: &Value,
        make_event: impl Fn(&Value) -> Result<Option<Value>, TaskRuntimeError>,
    ) -> Result<Value, TaskRuntimeError> {
        let (after, outgoing) = cursor;
        let start = cloud_start(target)?;
        let mut connection = self.connection()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut state = read_on(&tx, target)?;
        if state["batch"].is_object() || !state["error"].is_null() {
            return Ok(json!({"skip":true}));
        }
        if after != state["sourceCursor"].as_i64().unwrap_or(start) {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let context = context_id(target);
        let next = page["next"]
            .as_i64()
            .filter(|cursor| *cursor >= after)
            .ok_or_else(|| invalid("Invalid native cloud page cursor"))?;
        let changes = page["changes"]
            .as_array()
            .filter(|changes| changes.len() <= PAGE)
            .ok_or_else(|| invalid("Invalid native cloud changes"))?;
        let refreshed = page["refreshed"]
            .as_array()
            .filter(|rows| rows.len() == outgoing.len() && rows.len() <= PAGE)
            .ok_or_else(|| invalid("Invalid native cloud point refresh"))?;
        let mut accepted = HashSet::new();
        for (previous, row) in outgoing.iter().zip(refreshed) {
            let entity = previous["sourceEntity"]
                .as_str()
                .ok_or_else(|| invalid("Missing native cloud source key"))?;
            if row.is_null() {
                feed::drop_entity(&tx, &context, entity)?;
                continue;
            }
            if point_key(previous) != remote_key(row) {
                return Err(invalid("Cloud refresh changed the source identity"));
            }
            let Some(current) = make_event(row)? else {
                feed::drop_entity(&tx, &context, entity)?;
                continue;
            };
            let mut event = previous.clone();
            for key in ["issue", "binding", "comment"] {
                event[key] = current[key].clone();
            }
            accepted.insert(entity.to_owned());
            feed::save_pending(&tx, &context, &event)?;
        }
        let tracked = refresh_tracked(&mut state, page, &make_event)?;
        let initial_more =
            collect_issues(&tx, &mut state, &context, page, &mut accepted, &make_event)?;
        let mut previous_seq = after;
        for row in changes {
            previous_seq = row["sequence"]
                .as_i64()
                .filter(|seq| *seq > previous_seq && *seq <= next)
                .ok_or_else(|| invalid("Out-of-order cloud source change"))?;
            let issue_id = &row["issue"]["id"];
            let entity = Self::coordination_event_version(&json!([row["kind"], row["entityId"]]));
            if let (Some(issues), Some(id)) =
                (state["questions"].as_object_mut(), issue_id.as_str())
            {
                issues.remove(id);
            }
            let Some(mut event) = make_event(row)? else {
                feed::drop_entity(&tx, &context, &entity)?;
                continue;
            };
            event["sourceEntity"] = json!(entity);
            event["sourceKind"] = row["kind"].clone();
            event["sourceId"] = row["entityId"].clone();
            event["status"] = json!("pending");
            feed::save_pending(&tx, &context, &event)?;
            accepted.insert(entity);
        }
        state["sourceCursor"] = json!(next);
        let rows = pending(&tx, &context)?;
        let mut deferred = false;
        let mut issues = std::collections::BTreeMap::new();
        let events = rows
            .into_iter()
            .filter(|event| {
                let visible = event["sourceEntity"]
                    .as_str()
                    .is_some_and(|entity| accepted.contains(entity));
                deferred |= !visible;
                visible
            })
            .inspect(|event| {
                if let Some(id) = event["issueId"].as_str() {
                    issues.insert(id.to_owned(), event["issue"].clone());
                }
            })
            .collect();
        state["sourceMore"] = json!(page["more"] == true || deferred || initial_more);
        let source = json!({"project":project,"group":group,"issues":issues.into_values().collect::<Vec<_>>()});
        state["cloudReviewIds"] = json!(tracked);
        let result = build_snapshot(target, &source, &mut state, events);
        save_on(&tx, &mut state)?;
        tx.commit()?;
        Ok(result)
    }
    pub fn project_router_cloud_point_keys(events: &[Value]) -> Vec<Value> {
        events.iter().map(point_key).collect()
    }
}

fn remote_key(row: &Value) -> Value {
    json!({"kind":row["kind"],"entityId":row["entityId"],"issueId":row["issue"]["id"]})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Value {
        json!({"projectStore":"cloud","projectId":"1001","groupId":"201","userId":7,
            "deviceId":"cloud-device","binding":{"enabled":true,"userId":7,
            "deviceId":"cloud-device","generation":"generation-cloud",
            "sourceProtocol":PROTOCOL,"sourceStartSeq":20}})
    }

    fn change(sequence: i64) -> Value {
        json!({"sequence":sequence,"kind":"issue","entityId":"issue-1",
            "issue":{"id":"issue-1","version":sequence},"comment":null})
    }

    fn event(row: &Value) -> Result<Option<Value>, TaskRuntimeError> {
        Ok(Some(
            json!({"id":"event-1","issueId":"issue-1","issue":row["issue"]}),
        ))
    }

    #[test]
    fn off_page_work_releases_capacity_and_revocation_clears_stale_details() {
        let mut state = json!({"activeWork":{"issue-1":{"status":"running"},"removed":{"title":"restricted"}},
            "questions":{"removed":{"question":"restricted"}},"lastReview":{"issueId":"removed","title":"restricted"}});
        let mut done = change(2);
        done["issue"]["executionState"] = json!("succeeded");
        let rows = LocalTaskStore::project_router_cloud_tracked_ids(&state)
            .into_iter()
            .map(|id| {
                if id == "issue-1" {
                    done.clone()
                } else {
                    Value::Null
                }
            })
            .collect::<Vec<_>>();
        let ids = LocalTaskStore::project_router_cloud_tracked_ids(&state);
        refresh_tracked(&mut state, &json!({"tracked":rows,"trackedIds":ids}), event).unwrap();
        assert_eq!(state["activeWork"], json!({}));
        assert_eq!(state["outcomes"]["issue-1"]["executionState"], "succeeded");
        assert!(!state.to_string().contains("restricted"));
    }

    #[test]
    fn rotation_keeps_capacity_and_unreviewed_outcomes_private() {
        let mut target = target();
        target["binding"]["initiative"] = json!({"mode":"autonomous","includeExistingIssues":true,
            "allowCreateIssue":false,"reviewIntervalMinutes":60,"maxConcurrentWork":1});
        let mut state = json!({"target":target});
        for index in 0..PAGE {
            state["activeWork"][format!("active-{index}")] = json!({"title":"off-page"});
            state["outcomes"][format!("done-{index}")] = json!({"title":"old title"});
        }
        state["outcomes"]["later"] = json!({"title":"not reviewed"});
        let refresh = |state: &mut Value| {
            let ids = tracked_page(state).0;
            let rows = ids
                .iter()
                .map(|id| {
                    json!({"kind":"issue","entityId":id,
                "issue":{"id":id,"title":"current title"}})
                })
                .collect::<Vec<_>>();
            refresh_tracked(state, &json!({"tracked":rows,"trackedIds":ids}), event).unwrap()
        };
        assert_eq!(refresh(&mut state).len(), PAGE);
        let ids = refresh(&mut state);
        state["cloudReviewIds"] = json!(ids);
        let snapshot = build_snapshot(&target, &json!({}), &mut state, vec![]);
        assert_eq!(snapshot["available"], 0);
        assert!(snapshot["planning"]["activeWork"].is_null());
        assert_eq!(
            snapshot["planning"]["outcomes"].as_object().unwrap().len(),
            PAGE
        );
        assert_eq!(
            snapshot["planning"]["outcomes"]["done-0"]["title"],
            "current title"
        );
        assert!(!snapshot.to_string().contains("not reviewed"));
        planning::record_review(
            &mut state,
            &snapshot,
            &json!({"review":{"kind":"idle","reason":"Done"}}),
        )
        .unwrap();
        assert_eq!(state["outcomes"], json!({"later":{"title":"not reviewed"}}));
    }

    #[test]
    fn revisiting_a_backlog_page_does_not_requeue_an_unchanged_issue() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cloud.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let mut target = target();
        target["binding"]["initiative"] = json!({"mode":"suggest","includeExistingIssues":true,
            "allowCreateIssue":false,"reviewIntervalMinutes":60,"maxConcurrentWork":1});
        target["binding"]["sourceCutoff"] = json!("2026-01-02T00:00:00Z");
        let fixture = json!({"id":"fixture"});
        let mut page = json!({"next":20,"changes":[],"refreshed":[],"issues":[change(1)]});
        let make_event = |row: &Value| {
            let mut input = event(row)?.unwrap();
            input["receivedAt"] = json!(if row["issue"]["version"] == 1 {
                "2026-01-01T00:00:00Z"
            } else {
                "2026-01-03T00:00:00Z"
            });
            Ok(Some(input))
        };
        let first = store
            .project_router_cloud_snapshot(
                &target,
                &fixture,
                &fixture,
                (20, &[]),
                &page,
                make_event,
            )
            .unwrap();
        assert_eq!(first["events"][0]["kind"], "planning_candidate");
        let (_, pending) = store.project_router_cloud_request(&target).unwrap();
        let revoke = json!({"next":20,"changes":[],"refreshed":[null],"issues":[]});
        store
            .project_router_cloud_snapshot(
                &target,
                &fixture,
                &fixture,
                (20, &pending),
                &revoke,
                make_event,
            )
            .unwrap();
        let reopened = LocalTaskStore::open(&path).unwrap();
        let repeated = reopened
            .project_router_cloud_snapshot(
                &target,
                &fixture,
                &fixture,
                (20, &[]),
                &page,
                make_event,
            )
            .unwrap();
        assert_eq!(repeated["skip"], true);
        page["issues"][0] = change(2);
        let changed = reopened
            .project_router_cloud_snapshot(
                &target,
                &fixture,
                &fixture,
                (20, &[]),
                &page,
                make_event,
            )
            .unwrap();
        assert_eq!(changed["events"][0]["issue"]["version"], 2);
    }

    #[test]
    fn cursor_and_pending_commit_together_and_denied_refresh_is_discarded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cloud.sqlite");
        let store = LocalTaskStore::open(&path).unwrap();
        let target = target();
        let fixture = json!({"id":"fixture"});
        let invalid = json!({"next":21,"changes":[change(21),change(21)],"refreshed":[]});
        assert!(store
            .project_router_cloud_snapshot(&target, &fixture, &fixture, (20, &[]), &invalid, event,)
            .is_err());
        assert_eq!(
            store.project_router_cloud_request(&target).unwrap(),
            (20, vec![])
        );

        let page = json!({"next":24,"changes":[change(21)],"refreshed":[]});
        let snapshot = store
            .project_router_cloud_snapshot(&target, &fixture, &fixture, (20, &[]), &page, event)
            .unwrap();
        assert_eq!(snapshot["events"][0]["sourceId"], "issue-1");
        drop(store);
        let store = LocalTaskStore::open(&path).unwrap();
        let (after, pending) = store.project_router_cloud_request(&target).unwrap();
        assert_eq!(after, 24);
        assert_eq!(pending.len(), 1);
        assert!(matches!(
            store.project_router_cloud_snapshot(
                &target,
                &fixture,
                &fixture,
                (20, &[]),
                &page,
                event,
            ),
            Err(TaskRuntimeError::VersionConflict)
        ));

        let revoke = json!({"next":24,"changes":[],"refreshed":[null]});
        let snapshot = store
            .project_router_cloud_snapshot(
                &target,
                &fixture,
                &fixture,
                (after, &pending),
                &revoke,
                event,
            )
            .unwrap();
        assert_eq!(snapshot["skip"], true);
        assert_eq!(
            store.project_router_cloud_request(&target).unwrap(),
            (24, vec![])
        );
    }
}
