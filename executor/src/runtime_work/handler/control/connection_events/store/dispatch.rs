//! A damaged receipt blocks its own task, never recovery of unrelated tasks.
use super::*;
use std::collections::BTreeMap;

pub(super) const ACTIVE_OPERATIONS: &str =
    "SELECT section,id,value,task FROM records WHERE section='operations' AND active=1 AND expires IS NULL
     UNION ALL SELECT section,id,value,task FROM records WHERE section='operations' AND active=1 AND expires<=?1
     UNION ALL SELECT section,id,metadata,NULL FROM records WHERE section='observations' AND id IN
        (SELECT source FROM records WHERE section='operations' AND active=1 AND expires IS NULL)";

#[derive(Default)]
pub(crate) struct DispatchBatch {
    pub(crate) by_task: BTreeMap<String, Vec<(String, Value)>>,
    pub(crate) failure: Option<AppIpcError>,
}

pub(crate) fn dispatch_batch(
    path: &Path,
    maintenance: bool,
    collect: bool,
) -> Result<DispatchBatch, AppIpcError> {
    let mut batch = DispatchBatch::default();
    if !path.try_exists().map_err(storage)? {
        return Ok(batch);
    }
    let connection = open(path)?;
    let mut statement = connection.prepare(ACTIVE_OPERATIONS).map_err(storage)?;
    let mut rows = statement.query([now_ms()]).map_err(storage)?;
    let mut operations = serde_json::Map::new();
    let mut observations = serde_json::Map::new();
    let mut blocked = HashSet::new();
    let mut damaged_sources = HashSet::new();
    while let Some(row) = rows.next().map_err(storage)? {
        let section = row.get_ref(0).map_err(storage)?.as_str().map_err(storage)?;
        let id = row.get::<_, String>(1).map_err(storage)?;
        let task = row
            .get_ref(3)
            .map_err(storage)?
            .as_str_or_null()
            .map_err(storage)?;
        let record = row
            .get_ref(2)
            .map_err(storage)?
            .as_str()
            .map_err(storage)
            .and_then(|raw| serde_json::from_str::<Value>(raw).map_err(storage));
        match record {
            Ok(value) if section == "observations" && value.is_object() => {
                observations.insert(id, value);
            }
            Ok(value)
                if section == "operations"
                    && task.is_some()
                    && value["task_id"].as_str() == task =>
            {
                operations.insert(id, value);
            }
            invalid => {
                batch.failure.get_or_insert_with(|| match invalid {
                    Ok(_) => storage("Invalid active event identity"),
                    Err(error) => error,
                });
                if section == "observations" {
                    damaged_sources.insert(id);
                } else if let Some(task) = task {
                    blocked.insert(task.to_owned());
                }
            }
        }
    }
    // Do not dispatch a sibling from a partial view of its task. This batch
    // is read-only. Point reads and all mutation paths still require valid JSON.
    for (id, record) in operations {
        let task = record["task_id"]
            .as_str()
            .ok_or_else(|| storage("Missing task"))?;
        let source = record["observation_id"].as_str();
        if blocked.contains(task) || source.is_some_and(|key| damaged_sources.contains(key)) {
            continue;
        }
        if maintenance || should_dispatch(&record, collect, &observations) {
            batch
                .by_task
                .entry(task.to_owned())
                .or_default()
                .push((id, record));
        }
    }
    Ok(batch)
}

fn should_dispatch(
    record: &Value,
    collect: bool,
    observations: &serde_json::Map<String, Value>,
) -> bool {
    if local_timeout_due(record, now_ms())
        || (record["status"] == "pending"
            && record["pending_wakeup"] == true
            && record["cloud_subscription"].is_null())
    {
        return true;
    }
    collect
        && record["status"] == "armed"
        && !record["cloud_subscription"].is_object()
        && record["observation_id"]
            .as_str()
            .and_then(|key| observations.get(key))
            .is_some_and(|source| {
                source["last_collected_at"] != record["last_collected_at"]
                    || source["error_code"] != record["error_code"]
                    || source["retry_pending"] != record["retry_pending"]
            })
}
