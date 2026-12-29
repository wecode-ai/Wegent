// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! A webhook can only wake the live task that confirmed this exact PR head.
//! Never resolve a strict rule through the legacy branch or PR-number matcher.
use super::{AutomationEvent, CHECKS_COMPLETED, COLUMNS, LIVE, Node, Scheduler};
use anyhow::Result;
use brz_mysql::{FromMysqlRow, MysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use wegent_project_coordination::project_authority as authority;
use wegent_project_coordination::project_change_requests::{
    CHECKS_FAILED, exact_head, github_repository,
};
use wegent_project_polling::sources::text;
use wegent_storage::s3_signing::hex_sha256;

pub(super) struct Revision<'a> {
    instance: &'a str,
    repository: String,
    number: u64,
    head: &'a str,
}

pub(super) struct Confirmed {
    pub(super) binding: Node,
    issue: Node,
}

pub(super) fn required(rule: &Node) -> bool {
    exact_head(&rule.metadata.0)
}

pub(super) fn authorized_route(rule: &Node, event: &AutomationEvent) -> bool {
    let config = &rule.metadata.0["event_config"];
    !event.subscription_id.is_empty()
        && config["subscription_id"] == event.subscription_id
        && config["execution_target"] == "continue_binding"
}

pub(super) fn app_allowed(config: &Value, event: &AutomationEvent) -> bool {
    if !matches!(event.event_type.as_str(), CHECKS_COMPLETED | CHECKS_FAILED) {
        return true;
    }
    let Some(excluded) = config["excluded_check_apps"]
        .as_array()
        .filter(|apps| !apps.is_empty())
    else {
        return true;
    };
    // Workflow runs are native GitHub Actions deliveries and need not include
    // an app. A suite or job must identify its app, never infer it from a title.
    let app = text(&event.payload["check"]["app"]["slug"]);
    let slug = match text(&event.payload["raw_event"]) {
        "workflow_run" if app.is_empty() => "github-actions",
        "workflow_run" | "check_run" | "check_suite" if !app.is_empty() => app,
        _ => return false,
    };
    event.source == "github" && !excluded.iter().any(|v| text(v).eq_ignore_ascii_case(slug))
}

fn check_matches(event: &AutomationEvent, head: &str, number: u64) -> bool {
    let payload = &event.payload;
    let name = text(&payload["raw_event"]);
    if event.event_type == "change_request.merge_conflict" {
        return name == "pull_request" && payload["action"] != "closed";
    }
    let check = &payload["check"];
    if payload["action"] != "completed"
        || !text(&check["head_sha"]).eq_ignore_ascii_case(head)
        || check["id"].as_u64().is_none_or(|id| id == 0)
    {
        return false;
    }
    match event.event_type.as_str() {
        CHECKS_COMPLETED => {
            matches!(name, "check_suite" | "workflow_run") && payload["conclusion"] == "success"
        }
        "change_request.checks_failed" => {
            let Some([pr]) = check["pull_requests"].as_array().map(Vec::as_slice) else {
                return false;
            };
            matches!(name, "check_run" | "check_suite" | "workflow_run")
                && check["status"] == "completed"
                && pr["number"] == number
                && text(&pr["head"]["sha"]).eq_ignore_ascii_case(head)
        }
        _ => false,
    }
}

impl<'a> Revision<'a> {
    pub(super) fn observed(event: &'a AutomationEvent, resource: &Value) -> Option<Self> {
        let subject = &event.payload["subject"];
        let instance = text(&subject["instance_url"]).trim_end_matches('/');
        let repo = github_repository(text(&subject["repository"]));
        let head = subject["head_commit"].as_str()?;
        let number = subject["number"].as_u64()?;
        if event.source != "github"
            || subject["provider"] != "github"
            || event.subject_type != "change_request"
            || number == 0
            || instance.is_empty()
            || !instance.eq_ignore_ascii_case(text(&resource["instance_url"]).trim_end_matches('/'))
            || repo.is_empty()
            || repo != github_repository(text(&resource["path"]))
            || !matches!(head.len(), 40 | 64)
            || !head.bytes().all(|c| c.is_ascii_hexdigit())
            || !check_matches(event, head, number)
        {
            return None;
        }
        Some(Self {
            instance,
            repository: repo,
            number,
            head,
        })
    }

    // Keep this tuple in sync with project_change_request_index.index_key.
    fn index_key(&self, project: &str) -> String {
        let key = json!([
            "project-change-request-v1",
            project,
            "github",
            self.instance.to_lowercase(),
            self.repository,
            self.number
        ]);
        hex_sha256(key.to_string().as_bytes())[..36].to_owned()
    }

    pub(super) fn delivery(&self, event: &AutomationEvent) -> String {
        let attempt = event.payload["check"]["run_attempt"].as_u64().unwrap_or(1);
        format!(
            "{}:{}:{}:{attempt}",
            event.event_id,
            self.number,
            self.head.to_ascii_lowercase()
        )
    }

    pub(super) fn signal(&self, event: &AutomationEvent) -> Value {
        json!({
            "type":event.event_type,
            "subject":{"provider":"github","instance_url":self.instance,
                "repository":self.repository,"number":self.number,"head_commit":self.head},
            "check_id":event.payload["check"]["id"].as_u64(),
            "attempt":event.payload["check"]["run_attempt"].as_u64(),
        })
    }

    fn confirmed(&self, stored: &Value) -> bool {
        stored["provider"] == "github"
            && text(&stored["instance_url"])
                .trim_end_matches('/')
                .eq_ignore_ascii_case(self.instance)
            && github_repository(text(&stored["repository"])) == self.repository
            && stored["number"] == self.number
            && text(&stored["head_commit"]).eq_ignore_ascii_case(self.head)
    }

    pub(super) async fn lookup(
        &self,
        state: &Scheduler<'_>,
        receipt: &Node,
    ) -> Result<Option<Confirmed>> {
        let project = receipt.cloud_project_id.as_str();
        let key = self.index_key(project);
        // Publish before lookup. A concurrent confirmation can now atomically
        // requeue either a processing or unresolved receipt by project + path.
        // The locking read below also sees a writer that probed the path before
        // it became visible but has not yet committed its binding.
        if receipt.metadata.0.get("check_retry").is_none() {
            let path = format!("pr-wait:{key}:{}", self.head.to_ascii_lowercase());
            state
                .mysql
                .execute(
                    "UPDATE loop_items SET path=? WHERE id=? AND cloud_project_id=? \
             AND resource_type='incoming_event' AND status='processing' AND version=?",
                    (path, receipt.id.as_str(), project, receipt.version),
                )
                .await?;
        }
        // One unique public_id probe and one primary-key join. The indexed
        // array offset is a hint, never a substitute for checking the parent.
        let sql=format!("SELECT {COLUMNS}, request_position FROM (
            SELECT b.*, idx.request_position FROM loop_items b JOIN (
                SELECT parent_id, sort_order AS request_position FROM loop_items
                WHERE public_id=? AND cloud_project_id=?
                  AND resource_type='change_request_index' AND {LIVE} FOR SHARE
            ) idx ON idx.parent_id=b.id
            FOR SHARE
        ) bound_task WHERE resource_type='execution' AND cloud_project_id=?
          AND loop_item_id IS NOT NULL AND (unlinked_at IS NULL OR unlinked_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
          AND {LIVE}");
        let row: Option<MysqlRow> = state
            .mysql
            .with_transaction(async |tx| {
                tx.fetch_optional(sql, (key.as_str(), project, project))
                    .await
            })
            .await?;
        let Some(row) = row else { return Ok(None) };
        let position: i64 = row.get_required("request_position")?;
        let binding = Node::from_mysql_row(row)?;
        let Some(candidate) = usize::try_from(position)
            .ok()
            .and_then(|position| binding.metadata.0["change_requests"].get(position))
        else {
            return Ok(None);
        };
        if binding.task_user_id <= 0
            || binding.task_id.is_empty()
            || binding.device_id.is_empty()
            || !self.confirmed(candidate)
        {
            return Ok(None);
        }
        let issue:Option<Node>=state.mysql.fetch_optional(
            format!("SELECT {COLUMNS} FROM loop_items WHERE id=? AND resource_type='task' AND cloud_project_id=? AND {LIVE}"),
            (binding.loop_item_id.as_str(), project)).await?;
        Ok(issue.map(|issue| Confirmed { binding, issue }))
    }
}

impl Confirmed {
    // A retry may reuse only the run admitted for this same delivery. Never
    // insert a new run, wait for another binding, or select a replacement task.
    pub(super) async fn retry_run(
        &self,
        state: &Scheduler<'_>,
        receipt: &Node,
        rule: &Node,
        public_id: &str,
    ) -> Result<Option<Node>> {
        let retry = &receipt.metadata.0["check_retry"];
        let run = super::pending_retry(state, retry, rule, public_id).await?;
        Ok(run.filter(|run| {
            let meta = &run.metadata.0;
            meta["event"]["receipt_id"] == receipt.id
                && meta["event"]["rule_version"] == rule.version
                && meta["execution_target"]["binding_id"] == self.binding.id
                && meta["execution_target"]["binding_version"] == self.binding.version
        }))
    }

    pub(super) async fn authorized(
        &self,
        state: &Scheduler<'_>,
        project: &Node,
        rule: &Node,
    ) -> bool {
        let owner = self.binding.task_user_id;
        authority::require_issue(state.mysql, project, &self.issue, rule.created_by_user_id)
            .await
            .is_ok()
            && (owner == rule.created_by_user_id
                || authority::require_issue(state.mysql, project, &self.issue, owner)
                    .await
                    .is_ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "68f084598b44a05ce53735dc9fb9d38e8808d4f0";
    fn event() -> AutomationEvent {
        AutomationEvent {
            event_type: "change_request.checks_failed".into(),
            project_id: "42".into(),
            subject_id: "acme/app#7".into(),
            source: "github".into(),
            actor_user_id: 1,
            subject_type: "change_request".into(),
            event_id: "e".into(),
            subscription_id: "h".into(),
            payload: json!({"subject":{"provider":"github","instance_url":"https://github.com","repository":"Acme/App","number":7,"head_commit":SHA},
                "raw_event":"workflow_run","action":"completed","check":{"id":12,"status":"completed","head_sha":SHA,
                    "pull_requests":[{"number":7,"head":{"sha":SHA}}],"log":"private"}}),
        }
    }

    #[test]
    fn same_number_does_not_override_a_stale_head_or_a_different_origin() {
        let mut delivery = event();
        let resource = json!({"instance_url":"https://github.com","path":"acme/app"});
        let revision = Revision::observed(&delivery, &resource).unwrap();
        assert_eq!(
            revision.index_key("42"),
            "6c88e59df556341dd200c74cca14c8c8c55b"
        );
        assert!(!revision.signal(&delivery).to_string().contains("private"));
        let mut stored = delivery.payload["subject"].clone();
        assert!(revision.confirmed(&stored));
        for (key, value) in [
            ("head_commit", json!("b".repeat(40))),
            ("head_commit", Value::Null),
            ("instance_url", json!("https://other.example")),
            ("repository", json!("acme/fork")),
            ("number", json!(8)),
        ] {
            stored[key] = value;
            assert!(!revision.confirmed(&stored));
            stored[key] = delivery.payload["subject"][key].clone();
        }
        delivery.payload["check"]["head_sha"] = json!("a".repeat(40));
        assert!(Revision::observed(&delivery, &resource).is_none());
        delivery.event_type = "change_request.merge_conflict".into();
        delivery.payload["raw_event"] = json!("pull_request");
        delivery.payload["action"] = json!("synchronize");
        assert!(Revision::observed(&delivery, &resource).is_some());
        delivery.payload["subject"]["head_commit"] = json!("abc1234");
        assert!(Revision::observed(&delivery, &resource).is_none());
    }
}
