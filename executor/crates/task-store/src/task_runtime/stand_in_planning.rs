//! Schedule one durable intake event per configured responsibility. The existing
//! due-work query wakes it, and resolution atomically schedules its successor.
use super::stand_in_processing::{write, EVENT, STATE};
use super::*;
use wegent_protocol::initiative::InitiativePolicy;

fn schedule(
    connection: &Connection,
    user: i64,
    role: &str,
    entry: &mut Value,
) -> Result<(), TaskRuntimeError> {
    let id = stand_in_inbox::stand_in_record_key(
        "stand-in-event",
        &json!([
            user,
            "assistant_planning",
            role,
            entry["planningRevision"],
            entry["nextReviewAt"]
        ]),
    );
    let event = json!({"id":id,"kind":"assistant_planning","roleIds":[role],"userId":user,
        "planningRevision":entry["planningRevision"],"mode":entry["mode"],"status":"pending",
        "notBefore":entry["nextReviewAt"],"createdAt":now()});
    write(connection, EVENT, &event)?;
    entry["eventId"] = json!(id);
    Ok(())
}

pub(super) fn configure(
    connection: &Connection,
    user: i64,
    state: &mut Value,
    settings: &Value,
) -> Result<(), TaskRuntimeError> {
    let mut planning = json!({});
    for role in personal_stand_in::stand_in_identities(settings) {
        if let Some(value) = role.get("initiative") {
            InitiativePolicy::parse(value)
                .map_err(|reason| TaskRuntimeError::Invalid(reason.into()))?;
        }
        let Some(revision) = personal_stand_in::initiative_revision(&role) else {
            continue;
        };
        let Some(id) = role["id"].as_str() else {
            continue;
        };
        let previous = &state["planning"][id];
        if previous["planningRevision"] == revision {
            planning[id] = previous.clone();
        } else {
            planning[id] = json!({"planningRevision":revision,"nextReviewAt":now(),
                "mode":role["initiative"]["mode"],"interval":role["initiative"]["reviewIntervalMinutes"]});
            schedule(connection, user, id, &mut planning[id])?;
        }
    }
    for (role, old) in state["planning"].as_object().into_iter().flatten() {
        if old["eventId"] != planning[role]["eventId"] {
            if let Some(mut item) = get_item_from(
                connection,
                old["eventId"].as_str().unwrap_or_default(),
                EVENT,
            )? {
                if item.metadata["userId"] == user && item.metadata["status"] == "pending" {
                    item.metadata["status"] = json!("cancelled");
                    write(connection, EVENT, &item.metadata)?;
                }
            }
        }
    }
    state["planning"] = planning;
    Ok(())
}

pub(super) fn complete(
    connection: &Connection,
    user: i64,
    event: &Value,
) -> Result<(), TaskRuntimeError> {
    let role = event["roleIds"][0]
        .as_str()
        .ok_or(TaskRuntimeError::VersionConflict)?;
    let mut state = get_item_from(connection, &format!("stand-in-processing:{user}"), STATE)?
        .ok_or(TaskRuntimeError::VersionConflict)?
        .metadata;
    let entry = &mut state["planning"][role];
    if entry["eventId"] != event["id"] || entry["planningRevision"] != event["planningRevision"] {
        return Err(TaskRuntimeError::VersionConflict);
    }
    let interval = entry["interval"]
        .as_i64()
        .ok_or(TaskRuntimeError::VersionConflict)?;
    let now = Utc::now();
    entry["lastReviewAt"] = json!(now.to_rfc3339());
    entry["nextReviewAt"] = json!((now + chrono::Duration::minutes(interval)).to_rfc3339());
    schedule(connection, user, role, entry)?;
    write(connection, STATE, &state)
}
