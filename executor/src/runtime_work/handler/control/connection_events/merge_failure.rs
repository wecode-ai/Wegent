//! A delivered GitHub merge failure belongs to one consumer, never the shared collector.
use super::*;
use wegent_protocol::connection_events::canonical_json;

pub(super) const SECTION: &str = "merge_failures";
const IDENTITY: &str = "/external/payload/ciFailureIdentity";
const STATE: &str = "/external/payload/statusCheckRollup/state";
const GITHUB: &str = "@wegent/dsh-connection-git/github";

fn key(
    task: &str,
    session: &Value,
    binding: Option<&Value>,
    manager: Option<&Value>,
    source: &Value,
    topic: &Value,
) -> String {
    let mut identity = json!([
        task,
        session,
        binding,
        source["providerId"],
        source["profile"],
        source["id"],
        topic
    ]);
    // Preserve existing personal and CI keys when there is no manager decision.
    if let Some(manager) = manager {
        identity.as_array_mut().unwrap().push(manager.clone());
    }
    format!("{:x}", Sha256::digest(canonical_json(&identity)))
}

fn valid_digest(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}

pub(super) fn is_merge_wait(record: &Value) -> bool {
    record["source"]["providerId"] == GITHUB
        && record["source"]["observeCurrentStatus"] == true
        && record["match"]["/topicId"].is_string()
        && record["match"]["$any"].as_array().is_some_and(|branches| {
            branches
                .iter()
                .any(|branch| branch["/external/eventType"] == "tracked.review_feedback")
        })
}

pub(super) fn record_key(record: &Value) -> Option<String> {
    if !is_merge_wait(record) {
        return None;
    }
    Some(key(
        record["task_id"].as_str()?,
        &record["session"],
        record.get("ci_binding"),
        record.get("manager_binding"),
        &record["source"],
        &record["match"]["/topicId"],
    ))
}

// A null digest clears a delivered failure. Missing data leaves it unchanged.
pub(super) fn receipt(record: &Value) -> Option<Value> {
    let topic = &record["match"]["/topicId"];
    let status = record["events"].as_array()?.iter().rev().find(|event| {
        event["topicId"] == *topic && event["external"]["eventType"] == "tracked.status"
    })?;
    if matches!(
        status
            .pointer("/external/payload/state")
            .and_then(Value::as_str),
        Some("MERGED" | "CLOSED")
    ) {
        return Some(Value::Null);
    }
    let digest = match status.pointer(STATE).and_then(Value::as_str) {
        // Only complete scans carry an identity. Partial samples cannot clear a receipt.
        Some("FAILURE" | "ERROR") => status
            .pointer(IDENTITY)
            .filter(|value| valid_digest(value))?
            .clone(),
        Some("SUCCESS") => Value::Null,
        // A new head without checks has a null rollup.
        _ if status.pointer(IDENTITY) == Some(&Value::Null) => Value::Null,
        _ => return None,
    };
    Some(digest)
}

pub(super) fn renew(
    handler: &RuntimeWorkRpcHandler,
    link: &RuntimeTaskLink,
    binding: Option<&Value>,
    manager: Option<&Value>,
    source: &Value,
    filter: &mut Value,
) -> Result<Option<event_store::Renewal>, AppIpcError> {
    if source["providerId"] != GITHUB {
        return Ok(None);
    }
    let previous = {
        let id = key(
            &link.local_task_id,
            &session::binding(link)?,
            binding,
            manager,
            source,
            &filter["/topicId"],
        );
        event_store::Renewal::acquire(&handler.event_subscription_path(), &id)?
    };
    let Some((renewal, digest)) = previous else {
        return Ok(None);
    };
    if !valid_digest(&digest) {
        return Err(invalid("Invalid delivered GitHub failure"));
    }
    let branches = filter["$any"].as_array_mut().unwrap();
    // $not requires a present pointer. Incomplete pages still carry the aggregate
    // for first-time consumers, but only completed scans can wake a renewal.
    branches.retain(|branch| branch[STATE] != "ERROR");
    for branch in branches {
        if branch[STATE] == "FAILURE" {
            *branch = json!({"/external/eventType":"tracked.status","$not":{IDENTITY:digest}});
        }
    }
    Ok(Some(renewal))
}

fn exclusion(branch: &Value) -> Option<&str> {
    let digest = &branch["$not"][IDENTITY];
    if branch["/external/eventType"] == "tracked.status" && valid_digest(digest) {
        digest.as_str()
    } else {
        None
    }
}

pub(super) fn excluded_digest(record: &Value) -> Option<&str> {
    record["match"]["$any"]
        .as_array()?
        .iter()
        .find_map(exclusion)
}

// Compare merge intents independently of the receipt captured at activation.
pub(super) fn normalize(branches: &mut Vec<Value>) {
    if let Some(index) = branches
        .iter()
        .position(|branch| exclusion(branch).is_some())
    {
        branches.splice(
            index..=index,
            ["FAILURE", "ERROR"]
                .map(|state| json!({"/external/eventType":"tracked.status",STATE:state})),
        );
    }
}
