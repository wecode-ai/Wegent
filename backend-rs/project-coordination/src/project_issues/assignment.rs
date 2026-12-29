// SPDX-License-Identifier: Apache-2.0

use super::*;

fn provider_labels(issue: &Value) -> impl Iterator<Item = &str> {
    issue["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|label| label.as_str().or_else(|| label["name"].as_str()))
}

fn assignment_labels(
    value: &Value,
    kind: &str,
    target: &str,
    only_if_unassigned: bool,
    completed: bool,
) -> Option<Vec<String>> {
    let mut labels = Vec::new();
    for label in provider_labels(value) {
        if !label.starts_with("wegent:assignee:") {
            labels.push(label.to_owned());
        } else if only_if_unassigned {
            return None;
        }
    }
    let encoded = if kind == "human" { "user" } else { kind };
    labels.push(format!("wegent:assignee:{encoded}:{target}"));
    if kind != "human" && !completed {
        labels.retain(|label| !label.starts_with("wegent:status:"));
        labels.push("wegent:status:in_progress".into());
    }
    Some(labels)
}

fn group_confirmed(value: &Value, target: &str) -> bool {
    let expected = format!("wegent:assignee:group:{target}");
    let mut assigned = false;
    let mut started = false;
    for label in provider_labels(value) {
        if label.starts_with("wegent:assignee:") {
            if label != expected {
                return false;
            }
            assigned = true;
        }
        if label.starts_with("wegent:status:") {
            if label != "wegent:status:in_progress" {
                return false;
            }
            started = true;
        }
    }
    assigned && started && value["state"] != "closed"
}

// The provider cannot join the queue transaction. Persist the intent before
// sending the PUT. A redelivery may adopt exactly this run's confirmed labels
// after a lost response or transaction rollback, never a different owner.
async fn reserve_group(
    mysql: &MysqlService,
    run_id: &str,
    issue_id: &str,
    version: i64,
    target: &str,
    assigned: bool,
) -> Result<bool> {
    let intent = format!("{version}:{target}");
    let reserved = mysql
        .with_transaction(async |tx| {
            let current: Option<(String,)> = tx
                .fetch_optional(
                    "SELECT CAST(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.provider_group_intent')),'') AS CHAR CHARACTER SET utf8mb4) \
                     FROM loop_items WHERE id=? AND resource_type='automation_run' AND task_id=? \
                     AND status='pending' AND version=? FOR UPDATE",
                    (run_id, issue_id, version),
                )
                .await?;
            let Some((prior,)) = current else {
                return Ok(false);
            };
            if assigned || !prior.is_empty() {
                return Ok(prior == intent);
            }
            tx.execute(
                "UPDATE loop_items SET metadata=JSON_SET(metadata,'$.provider_group_intent',?) WHERE id=?",
                (intent.as_str(), run_id),
            )
            .await?;
            Ok(true)
        })
        .await?;
    Ok(reserved)
}

pub async fn assign_external(
    state: &IssueStore<'_>,
    project: &Node,
    issue: &Node,
    kind: &str,
    target: &str,
    creation: Option<&Node>,
) -> Result<bool> {
    let number = issue
        .id
        .rsplit('-')
        .next()
        .and_then(|v| v.parse::<i64>().ok())
        .context("TODO not found")?;
    let path = issue_path(project, Some(number))?;
    let value = provider_request(state, project, "GET", &path, &Value::Null).await?;
    let completed = issue.status == "completed"
        || value["state"] == "closed"
        || provider_labels(&value).any(|l| l == "wegent:status:completed");
    if kind == "group" && completed {
        return Ok(false);
    }
    if kind == "group" {
        let confirmed = group_confirmed(&value, target);
        if let Some(run) = creation {
            let assigned = provider_labels(&value).any(|l| l.starts_with("wegent:assignee:"));
            if (assigned && !confirmed)
                || !reserve_group(
                    state.mysql,
                    &run.id,
                    &run.task_id,
                    run.version,
                    target,
                    assigned,
                )
                .await?
            {
                return Ok(false);
            }
        }
        if confirmed {
            return Ok(true);
        }
    }
    let Some(labels) = assignment_labels(&value, kind, target, creation.is_some(), completed)
    else {
        return Ok(false);
    };
    let github = project.metadata.0["task_provider"] == "github";
    let body = json!({"labels":if github{json!(labels)}else{json!(labels.join(","))}});
    let updated = provider_request(
        state,
        project,
        if github { "PATCH" } else { "PUT" },
        &path,
        &body,
    )
    .await?;
    if kind == "group" && !group_confirmed(&updated, target) {
        bail!("Issue provider did not confirm the collaboration group and in-progress status");
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn group_assignment_replay_requires_the_original_pending_run_intent() {
        use crate::sql_test_support::mysql_rows::{MysqlRows, Value as Cell};
        // Prepared statements keep the run id in bound parameters. Provide
        // independent database snapshots before and after the durable reservation.
        let snapshot = |intent: &'static str| {
            MysqlRows::start_results_with_text_updates(move |sql| {
                if sql.starts_with("UPDATE") {
                    return (vec![], vec![]);
                }
                let row = vec![("intent", Cell::Text(intent.into()))];
                (row.clone(), vec![row])
            })
        };
        let new = snapshot("").await;
        assert!(
            !reserve_group(&new.mysql, "run", "P-1", 3, "42", true)
                .await
                .unwrap()
        );
        assert!(
            reserve_group(&new.mysql, "run", "P-1", 3, "42", false)
                .await
                .unwrap()
        );
        let reserved = snapshot("3:42").await;
        let replay =
            |target, version| reserve_group(&reserved.mysql, "run", "P-1", version, target, true);
        assert!(replay("42", 3).await.unwrap());
        assert!(!replay("99", 3).await.unwrap());
        assert!(!replay("42", 4).await.unwrap());
    }

    #[test]
    fn group_assignment_replay_requires_exact_ownership_and_progress() {
        let mut value =
            json!({"labels":["wegent:assignee:group:42","wegent:status:in_progress","bug"]});
        assert!(group_confirmed(&value, "42"));
        assert!(!group_confirmed(&value, "43"));
        value["labels"][2] = json!("wegent:assignee:user:7");
        assert!(!group_confirmed(&value, "42"));
        value["labels"][2] = json!("wegent:status:pending");
        assert!(!group_confirmed(&value, "42"));
    }
    #[test]
    fn group_assignment_preserves_provider_tags_and_respects_a_new_owner() {
        for labels in [
            json!(["bug", "wegent:status:inbox"]),
            json!([{"name":"bug"},{"name":"wegent:status:inbox"}]),
        ] {
            let issue = json!({"labels":labels});
            assert_eq!(
                assignment_labels(&issue, "group", "42", true, false).unwrap(),
                [
                    "bug",
                    "wegent:assignee:group:42",
                    "wegent:status:in_progress"
                ]
            );
        }
        let assigned = json!({"labels":["wegent:assignee:user:7"]});
        assert!(assignment_labels(&assigned, "group", "42", true, false).is_none());
    }
}
