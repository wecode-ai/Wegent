// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! The latest receipt and the last successful conversation are separate.
//! A one-off run or a failed attempt must not replace the instance's context.
use super::*;
use wegent_project_coordination::project_store;
use wegent_project_participation::assignment_index::index_id;

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl Scope {
    pub(super) fn run_id(&self, request: Option<&str>) -> Result<String, FastApiError> {
        match (self.instance.as_deref(), request) {
            (None, None) => Ok(wework::uuid_v4()),
            (Some(instance), Some(request)) if valid_id(instance) && valid_id(request) => {
                let index = receipt_index(self.actor, self.team, &self.issue);
                Ok(index_id(
                    "instance-run",
                    &format!("{index}:{instance}:{request}"),
                ))
            }
            _ => Err(invalid(
                "An instance run requires both an address and a request id",
            )),
        }
    }
}

// Only previous user-visible exchanges are portable. Never restore a private
// runtime session, its tool traces, or its credentials on behalf of a caller.
const MAX_TURNS: usize = 4;
const MAX_CHARS: usize = 2048;

pub(super) struct Context {
    pub(super) address: String,
    pub(super) route: String,
    pub(super) message: String,
    pub(super) history: Vec<Value>,
}

impl Context {
    pub(super) fn new(turn: &Turn, offer: &AgentOffer) -> Result<Option<Self>, FastApiError> {
        let Some(instance) = &turn.scope.instance else {
            return Ok(None);
        };
        let selection = turn.body.selection(offer, turn.scope.actor)?;
        let route = json!([
            turn.owner,
            turn.route.runtime_device_id,
            turn.route.logical_device_id,
            turn.route.runtime_instance_id,
            selection,
            turn.body.device_grant_id,
            turn.body.model_grant_id
        ]);
        Ok(Some(Self {
            address: instance.clone(),
            route: index_id("instance-route", &route.to_string()),
            message: turn.body.message.clone(),
            history: vec![],
        }))
    }

    fn resume(&mut self, mut head: Value) -> Value {
        let mut previous = Value::Null;
        if head["instance_id"] == self.address && head["route"] == self.route {
            previous = head["run_id"].take();
            if let Value::Array(history) = head["history"].take() {
                self.history = history;
            }
        }
        json!({"instance_id":self.address,"previous_run_id":previous,
            "request_digest":self.digest()})
    }

    fn digest(&self) -> String {
        index_id(
            "instance-input",
            &format!("{}:{}", self.route, self.message),
        )
    }

    pub(super) fn apply(&self, payload: &mut Value) {
        if self.history.is_empty() {
            return;
        }
        let message =
            json!({"previous_exchanges":self.history,"current_message":self.message}).to_string();
        payload["executionRequest"]["prompt"] = json!(message);
        payload["message"] = Value::String(message);
    }

    fn completed(&self, run: &str, output: &str) -> Value {
        let mut history = self.history.clone();
        if history.len() == MAX_TURNS {
            history.remove(0);
        }
        let excerpt = |value: &str| value.chars().take(MAX_CHARS).collect::<String>();
        history.push(json!({"request":excerpt(&self.message),"reply":excerpt(output)}));
        json!({"instance_id":self.address,"route":self.route,"run_id":run,"history":history})
    }
}

pub(super) enum Admission {
    Accepted,
    Replay,
    Conflict,
    Active,
    Retired,
}

// Validate the exact grants under the same locks that admit the request.
pub(super) async fn reserve(
    tx: &mut impl MysqlTransaction,
    turn: &mut Turn,
) -> brz_mysql::MysqlResult<Admission> {
    if turn
        .scope
        .authority_on(tx)
        .await?
        .and_then(|offer| turn.body.selected_offer(offer))
        .is_none()
    {
        return Ok(Admission::Retired);
    }
    admit(tx, &turn.scope, &turn.id, turn.context.as_mut()).await
}

// A single row serializes admission for every window. Both lookups are by
// primary key. A retry after another turn still finds its original receipt.
pub(super) async fn admit(
    tx: &mut impl MysqlTransaction,
    scope: &Scope,
    run: &str,
    context: Option<&mut Context>,
) -> brz_mysql::MysqlResult<Admission> {
    let Scope {
        actor, team, issue, ..
    } = scope;
    let key = receipt_index(*actor, *team, issue);
    let mut row = json!({"id":key,"created_by_user_id":actor,"loop_item_id":issue,
        "assignee_team_id":team,"cloud_project_id":""});
    let columns = project_store::InsertColumns::load(tx).await?;
    columns
        .insert_once(tx, "agent_run_index", row.clone())
        .await?;
    let (active, previous, Json(head)): (i32, Option<String>, Json<Value>) = tx.fetch_one(
        format!("SELECT IF(r.status='running' AND r.updated_at>={DATABASE_NOW_SQL} - INTERVAL 6 MINUTE,1,0),
            r.id, IF(?,i.metadata,JSON_OBJECT()) FROM loop_items i
            LEFT JOIN loop_items r ON r.id=i.task_id AND r.resource_type='agent_run'
                AND r.created_by_user_id=i.created_by_user_id AND r.assignee_team_id=i.assignee_team_id
                AND r.loop_item_id=i.loop_item_id
            WHERE i.id=? AND i.resource_type='agent_run_index' FOR UPDATE"),
        (context.is_some(),key.as_str())).await?;
    if let Some(context) = context {
        let prior: Option<(Json<Value>,)> = tx.fetch_optional(
            "SELECT metadata FROM loop_items WHERE id=? AND resource_type='agent_run' AND created_by_user_id=?
             AND assignee_team_id=? AND loop_item_id=? FOR SHARE",
            (run,*actor,*team,issue.as_str())).await?;
        if let Some((Json(meta),)) = prior {
            return Ok(if meta["request_digest"] == context.digest() {
                Admission::Replay
            } else {
                Admission::Conflict
            });
        }
        row["metadata"] = context.resume(head);
    }
    if active != 0 {
        return Ok(Admission::Active);
    }
    // The caller can browse every attempt, including failed and one-off runs.
    // This pointer is never used to hydrate the recipient's conversation.
    if let Some(previous) = previous {
        row["metadata"]["previous_receipt_id"] = Value::String(previous);
    }
    row["id"] = json!(run);
    row["status"] = json!("running");
    columns.insert(tx, "agent_run", row).await?;
    tx.execute(
        "UPDATE loop_items SET task_id=? WHERE id=? AND resource_type='agent_run_index'",
        (run, key.as_str()),
    )
    .await?;
    Ok(Admission::Accepted)
}

pub(super) async fn save(
    tx: &mut impl MysqlTransaction,
    turn: &Turn,
    status: &str,
    output: &str,
) -> brz_mysql::MysqlResult<()> {
    let scope = &turn.scope;
    let mut completed = None;
    let mut result = (status, output);
    if status == "completed"
        && let Some(context) = &turn.context
    {
        if scope
            .authority_on(tx)
            .await?
            .and_then(|offer| turn.body.selected_offer(offer))
            .is_some()
        {
            completed = Some(context.completed(&turn.id, output));
        } else {
            result = ("failed", "");
        }
    }
    let key = receipt_index(scope.actor, scope.team, &scope.issue);
    tx.execute(
        format!(
            "UPDATE loop_items i JOIN loop_items r ON i.task_id=r.id
            SET r.status=?,r.description=?,r.updated_at={DATABASE_NOW_SQL},
                i.metadata=IF(?,CAST(? AS JSON),i.metadata)
            WHERE i.id=? AND i.resource_type='agent_run_index' AND r.resource_type='agent_run'
                AND r.id=? AND r.created_by_user_id=? AND r.status='running'"
        ),
        (
            result.0,
            result.1,
            completed.is_some(),
            Json(completed),
            key,
            turn.id.as_str(),
            scope.actor,
        ),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
fn test_turn(issue: &str, address: &str, request: &str) -> Turn {
    let scope = Scope {
        actor: 7,
        issue: issue.into(),
        team: 3102,
        instance: Some(address.into()),
    };
    let body = serde_json::from_value(json!({
        "instance_id":address,"request_id":request,"message":request,
        "device_id":"owner-device","model":{"name":"test","type":"user","namespace":"default"}
    }))
    .unwrap();
    let mut turn = Turn {
        id: scope.run_id(Some(request)).unwrap(),
        message_id: wework::uuid_v4(),
        owner: 7,
        scope,
        context: None,
        body,
        route: RuntimeRouteIdentity {
            logical_device_id: "owner-device".into(),
            runtime_device_id: "owner-device".into(),
            device_type: device_identity::DeviceType::Local,
            app_device_id: None,
            runtime_instance_id: None,
        },
    };
    turn.context = Context::new(&turn, &AgentOffer::default()).unwrap();
    turn
}

#[cfg(test)]
#[test]
fn continuations_are_bounded_and_do_not_cross_a_resource_or_identity_change() {
    let turn = test_turn("issue", "address", "request");
    let scope = &turn.scope;
    assert!(scope.run_id(None).is_err());
    assert!(scope.run_id(Some("bad:id")).is_err());
    assert_ne!(turn.id, test_turn("other", "address", "request").id);
    let mut context = turn.context.unwrap();
    for i in 0..7 {
        let head = context.completed(&i.to_string(), "ok");
        context.resume(head);
    }
    assert_eq!(context.history.len(), MAX_TURNS);
    let mut payload = json!({"executionRequest":{}});
    context.apply(&mut payload);
    assert_eq!(payload["message"], payload["executionRequest"]["prompt"]);
    for (address, route) in [("new", "owner-device"), ("address", "other-device")] {
        let mut next = test_turn("issue", address, "next");
        next.route.runtime_device_id = route.into();
        let mut fresh = Context::new(&next, &AgentOffer::default())
            .unwrap()
            .unwrap();
        let receipt = fresh.resume(context.completed("old", "private"));
        assert!(receipt["previous_run_id"].is_null());
        assert!(fresh.history.is_empty());
    }
}

#[cfg(test)]
pub(super) async fn verify(state: &crate::AppState, issue: &str, user: fn(i32) -> SessionUser) {
    use crate::collaboration_agent_access::instance;
    let linked = || ReceiptQuery { history: true };
    let latest_for_actor = async || {
        latest(&state.mysql, user(7), issue, 3102, Query(linked()))
            .await
            .unwrap()
    };
    let submit = async |turn: &mut Turn| {
        state
            .mysql
            .with_transaction(async |tx| reserve(tx, turn).await)
            .await
            .unwrap()
    };
    assert!(
        instance::set(state, user(7), 3101, None, true)
            .await
            .is_err(),
        "developer"
    );
    assert!(
        instance::set(state, user(9), 3105, None, true)
            .await
            .is_err(),
        "project private"
    );
    let address = instance::set(state, user(7), 3102, None, true)
        .await
        .unwrap()
        .unwrap();
    instance::verify_search(state, user, &address).await;
    let mut first = test_turn(issue, &address, "first");
    assert!(matches!(submit(&mut first).await, Admission::Accepted));
    assert!(matches!(submit(&mut first).await, Admission::Replay));
    first
        .save(&state.mysql, "completed", "need logs")
        .await
        .unwrap();
    receipts::verify(state, issue, &first.id, &address, user).await;
    let mut second = test_turn(issue, &address, "logs");
    assert!(matches!(submit(&mut second).await, Admission::Accepted));
    assert_eq!(
        second.context.as_ref().unwrap().history[0]["reply"],
        "need logs"
    );
    assert_eq!(
        receipt(&state.mysql, 7, issue, 3102, &second.id, linked())
            .await
            .unwrap()["previous_run_id"],
        first.id
    );
    assert!(matches!(submit(&mut first).await, Admission::Replay));
    instance::set(state, user(7), 3102, Some(address.clone()), false)
        .await
        .unwrap();
    let new = instance::set(state, user(7), 3102, None, true)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(address, new);
    receipts::verify_retired(state, issue, &first.id, user(7)).await;
    assert!(
        instance::set(state, user(7), 3102, Some(address.clone()), false)
            .await
            .is_err()
    );
    second
        .save(&state.mysql, "completed", "late output")
        .await
        .unwrap();
    let late = receipt(&state.mysql, 7, issue, 3102, &second.id, linked())
        .await
        .unwrap();
    assert_eq!(late["status"], "failed");
    assert_eq!(late["output"], "");
    assert!(matches!(submit(&mut second).await, Admission::Retired));
    let mut fresh = test_turn(issue, &new, "first");
    assert!(matches!(submit(&mut fresh).await, Admission::Accepted));
    assert!(fresh.context.as_ref().unwrap().history.is_empty());
    fresh
        .save(&state.mysql, "completed", "fresh")
        .await
        .unwrap();
    let renewed = latest_for_actor().await;
    assert!(renewed["previous_run_id"].is_null());
    assert_eq!(renewed["previous_receipt_id"], second.id);
    assert_eq!(late["previous_receipt_id"], first.id);
    assert!(
        receipt(&state.mysql, 8, issue, 3102, &first.id, linked())
            .await
            .is_err()
    );

    let mut once = test_turn(issue, &new, "one-off");
    once.scope.instance = None;
    once.body.instance_id = None;
    once.body.request_id = None;
    once.context = None;
    once.id = once.scope.run_id(None).unwrap();
    assert!(matches!(submit(&mut once).await, Admission::Accepted));
    once.save(&state.mysql, "completed", "private one-off")
        .await
        .unwrap();
    let single = latest_for_actor().await;
    assert_eq!(single["previous_receipt_id"], fresh.id);
    assert!(single.get("instance_id").is_none());
    let legacy = read(
        &state.mysql,
        user(7),
        issue,
        3102,
        &once.id,
        Query(Default::default()),
    )
    .await
    .unwrap();
    assert_eq!(
        legacy,
        json!({"run_id":once.id, "status":"completed", "output":"private one-off"})
    );

    let mut follow = test_turn(issue, &new, "follow-up");
    assert!(matches!(submit(&mut follow).await, Admission::Accepted));
    let history = &follow.context.as_ref().unwrap().history;
    assert_eq!(history.len(), 1);
    assert_eq!(history[0]["reply"], "fresh");
    follow
        .save(&state.mysql, "completed", "followed up")
        .await
        .unwrap();
    let last = latest_for_actor().await;
    assert_eq!(last["previous_run_id"], fresh.id);
    assert_eq!(last["previous_receipt_id"], once.id);
}
