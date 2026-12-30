// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Resolve a historical manager conversation only through assignments recorded
//! by the time this agent activity was written.

use super::*;
use sha2::{Digest, Sha256};

pub(super) async fn validate<M: Mysql>(
    mysql: &M,
    project_id: i64,
    issue_id: &str,
    activity_id: i64,
    dispatch: &ExecutionRow,
    task_id: &str,
) -> Result<(), FastApiError> {
    let deleted = UNSET_DATETIME_FILTER.replace("{column}", "project_chat_messages.deleted_at");
    let sql = format!(
        "SELECT {MANAGER_METADATA} FROM project_chat_messages \
        WHERE project_chat_messages.project_id = ? AND project_chat_messages.task_id = ? \
        AND project_chat_messages.id <= ? AND {deleted} ORDER BY project_chat_messages.id ASC"
    );
    let rounds: Vec<ManagerMessageRow> = mysql
        .fetch_all(sql, (project_id.to_string(), issue_id, activity_id))
        .await
        .map_err(mysql_failure)?;
    validate_rounds(
        dispatch.conversation_task_id(),
        &dispatch.runtime_origin_context()["dispatch_id"],
        task_id,
        rounds
            .iter()
            .filter_map(|row| row.metadata.as_ref().map(|meta| &meta.0)),
    )
}

fn resumed(base: &str, round: &str) -> String {
    let candidate = format!("{base}-manager-after-{round}");
    if candidate.chars().count() <= 255 {
        return candidate;
    }
    let identity = serde_json::to_vec(&[base, round]).expect("strings serialize");
    format!("collaboration-manager-{:x}", Sha256::digest(identity))
}

fn validate_rounds<'a>(
    mut current: String,
    dispatch: &Value,
    task: &str,
    rounds: impl Iterator<Item = &'a Value>,
) -> Result<(), FastApiError> {
    let mut known = HashSet::from([current.clone()]);
    let mut seen = HashSet::new();
    for meta in rounds {
        if meta["dispatch_id"] != *dispatch || meta["activity_type"] != "manager_assignment" {
            continue;
        }
        let Some(round) = meta["coordination_round_id"]
            .as_str()
            .filter(|id| !id.is_empty() && seen.insert(*id))
        else {
            continue;
        };
        if let Some(base) = meta["manager_runtime_task_id"]
            .as_str()
            .filter(|base| !base.is_empty())
        {
            if !known.contains(base) {
                return Err(FastApiError::detail(
                    brz_http_server::StatusCode::CONFLICT,
                    "Collaboration round has an invalid manager session",
                ));
            }
            current = base.to_owned();
        }
        current = resumed(&current, round);
        known.insert(current.clone());
    }
    if !known.contains(task) {
        return Err(FastApiError::detail(
            brz_http_server::StatusCode::CONFLICT,
            "Collaboration activity has an invalid manager session",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_known_manager_sessions_can_be_resumed() {
        let round = json!({"dispatch_id":"one","activity_type":"manager_assignment","coordination_round_id":"a"});
        let mut rounds = vec![round.clone(), round];
        let check = |rows: &[Value], task: &str| {
            validate_rounds("base".to_owned(), &json!("one"), task, rows.iter())
        };
        assert!(check(&rounds, "base-manager-after-a").is_ok());
        assert!(check(&rounds, "base-manager-after-a-manager-after-a").is_err());
        rounds[0]["manager_runtime_task_id"] = json!("unrelated");
        assert!(check(&rounds, "base").is_err());
        assert!(resumed(&"x".repeat(240), "abc").starts_with("collaboration-manager-"));
    }
}
