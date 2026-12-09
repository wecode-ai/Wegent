//! Durable delivery intent. An uncertain delivery is never silently retried.
use crate::local::app_ipc::AppIpcError;
use fs2::FileExt;
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    path::Path,
};

const RETAINED_OPERATIONS: usize = 500;

pub(crate) fn transact<T>(
    path: &Path,
    update: impl FnOnce(&mut Value) -> Result<T, AppIpcError>,
) -> Result<T, AppIpcError> {
    let io_error =
        |error: std::io::Error| AppIpcError::new("control_storage_failed", error.to_string());
    fs::create_dir_all(path.parent().expect("journal parent")).map_err(io_error)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))
        .map_err(io_error)?;
    lock.lock_exclusive().map_err(io_error)?;
    let mut state: Value = match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|_| AppIpcError::new("control_storage_failed", "Invalid control journal"))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            json!({"version":1,"operations":{}})
        }
        Err(error) => return Err(io_error(error)),
    };
    if state.get("version").and_then(Value::as_u64) != Some(1)
        || !state.get("operations").is_some_and(Value::is_object)
    {
        return Err(AppIpcError::new(
            "control_storage_failed",
            "Invalid control journal structure or version",
        ));
    }
    let original = state.clone();
    let result = update(&mut state)?;
    prune_operations(&mut state);
    if original == state {
        return Ok(result);
    }
    let bytes = serde_json::to_vec(&state).map_err(|_| {
        AppIpcError::new("control_storage_failed", "Cannot serialize control journal")
    })?;
    crate::runtime_work::store::atomic_write_file(path, &bytes).map_err(io_error)?;
    Ok(result)
}

fn prune_operations(state: &mut Value) {
    let Some(operations) = state.get_mut("operations").and_then(Value::as_object_mut) else {
        return;
    };
    if operations.len() <= RETAINED_OPERATIONS {
        return;
    }
    let mut ordered = operations
        .iter()
        .map(|(key, value)| {
            (
                value["created_at"].as_i64().unwrap_or_default(),
                key.clone(),
            )
        })
        .collect::<Vec<_>>();
    ordered.sort_by_key(|(created_at, _)| *created_at);
    for (_, key) in ordered
        .into_iter()
        .take(operations.len().saturating_sub(RETAINED_OPERATIONS))
    {
        operations.remove(&key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reading_a_missing_default_journal_does_not_create_a_document() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("journal.json");
        assert_eq!(
            transact(&path, |state| Ok(state["operations"].clone())).unwrap(),
            json!({})
        );
        assert!(!path.exists());
    }

    #[test]
    fn old_operations_are_bounded() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("journal.json");
        transact(&path, |state| {
            for index in 0..=RETAINED_OPERATIONS {
                state["operations"][format!("op-{index}")] = json!({"created_at":index});
            }
            Ok(())
        })
        .unwrap();
        let operations = transact(&path, |state| Ok(state["operations"].clone())).unwrap();
        let operations = operations.as_object().unwrap();
        assert_eq!(operations.len(), RETAINED_OPERATIONS);
        assert!(!operations.contains_key("op-0"));
        assert!(operations.contains_key(&format!("op-{RETAINED_OPERATIONS}")));
    }
}
