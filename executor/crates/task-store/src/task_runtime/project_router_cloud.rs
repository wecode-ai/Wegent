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

impl LocalTaskStore {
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
        state["sourceMore"] = json!(page["more"] == true || deferred);
        let source = json!({"project":project,"group":group,"issues":issues.into_values().collect::<Vec<_>>()});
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
