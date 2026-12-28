//! Durable execution facts. Queue maintenance never invents Runtime completion.

use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use chrono::NaiveDateTime;
use serde_json::{Value, json};

pub mod dispatch;
pub mod manager_reply;
pub mod progress;

pub const STALL_NOTE: &str = "AI 执行超过 20 分钟未产生任何输出，已自动停止（疑似卡死）";

/// The execution note also holds private diagnostics. Only public stop reasons
/// may cross from a stored note to a notification.
pub mod stop_reason {
    pub const ARCHIVED: &str = "任务已归档，系统停止了本次执行。";
    pub const REASSIGNED: &str = "任务负责人已变更，系统停止了原负责人的 AI 执行。";
    pub const RECONFIGURED: &str = "任务的执行配置已变更，系统停止了按原配置运行的 AI。";
    pub const STOPPED: &str = "有人在自动化队列中手动停止了本次执行。";
    pub const RUN_CANCELLED: &str = "用户取消了本次自动化运行。";
    pub const PROJECT_ARCHIVED: &str = "项目已归档，系统停止了本次执行。";

    pub fn public(note: &str) -> Option<&'static str> {
        [
            super::STALL_NOTE,
            ARCHIVED,
            REASSIGNED,
            RECONFIGURED,
            STOPPED,
            RUN_CANCELLED,
            PROJECT_ARCHIVED,
        ]
        .into_iter()
        .find(|reason| *reason == note)
    }
}

pub const COLUMNS: &str = "id,COALESCE(loop_item_id,'') AS loop_item_id,COALESCE(cloud_project_id,'') AS cloud_project_id,COALESCE(executor_owner_user_id,0) AS executor_owner_user_id,COALESCE(assigner_user_id,0) AS assigner_user_id,COALESCE(agent_id,'') AS agent_id,COALESCE(team_id,0) AS team_id,COALESCE(automation_run_id,'') AS automation_run_id,COALESCE(execution_environment,'') AS execution_environment,COALESCE(execution_device_id,'') AS execution_device_id,COALESCE(runtime_device_id,'') AS runtime_device_id,COALESCE(runtime_task_id,'') AS runtime_task_id,COALESCE(status,'') AS status,observed_state,COALESCE(approval_status,'') AS approval_status,COALESCE(execution_payload,'') AS execution_payload,COALESCE(error_message,'') AS error_message,COALESCE(execution_note,'') AS execution_note,COALESCE(version,0) AS version,lease_expires_at,start_requested_at,started_at,completed_at";

#[derive(Clone, Debug, FromMysqlRow)]
pub struct Execution {
    pub id: i64,
    pub loop_item_id: String,
    pub cloud_project_id: String,
    pub executor_owner_user_id: i64,
    pub assigner_user_id: i64,
    pub agent_id: String,
    pub team_id: i64,
    pub automation_run_id: String,
    pub execution_environment: String,
    pub execution_device_id: String,
    pub runtime_device_id: String,
    pub runtime_task_id: String,
    pub status: String,
    pub observed_state: Option<String>,
    pub approval_status: String,
    pub execution_payload: String,
    pub error_message: String,
    pub execution_note: String,
    pub version: i64,
    pub start_requested_at: Option<NaiveDateTime>,
    pub completed_at: Option<NaiveDateTime>,
}

/// Both group protocols persist this origin when admitting the manager and members.
pub fn is_group_execution(context: &Value) -> bool {
    context["dispatch_kind"] == "collaboration_group"
        || crate::project_authority::integer(&context["collaboration_dispatch_execution_id"])
            .is_some_and(|id| id > 0)
}

/// Lock affected Issues in database key order before any execution or activity writes.
pub async fn lock_execution_issues<'a>(
    tx: &mut impl MysqlTransaction,
    ids: impl Iterator<Item = &'a str>,
) -> MysqlResult<()> {
    let issues = ids
        .filter(|id| !id.is_empty())
        .collect::<std::collections::BTreeSet<_>>();
    if issues.is_empty() {
        return Ok(());
    }
    let placeholders = crate::sql_support::placeholders(issues.len());
    let args = issues
        .into_iter()
        .map(|id| crate::sql_support::StatementArg::Str(id.to_owned()))
        .collect::<Vec<_>>();
    let _: Vec<String> = tx.fetch_all(
        format!("SELECT id FROM loop_items WHERE id IN ({placeholders}) AND resource_type='task' ORDER BY id FOR UPDATE"),
        args,
    ).await?;
    Ok(())
}

pub const AUTHORIZATION_REVOKED: &str = "authorization_revoked";

pub fn revoked_cancellation(status: &str, note: &str) -> bool {
    matches!(status, "cancel_requested" | "cancelled")
        && note.starts_with(crate::loop_item_executions::REVOCATION_NOTE_PREFIX)
}

/// Borrow either the nested selection or the legacy top-level selection.
pub fn runtime_selection(intent: &Value) -> &Value {
    intent
        .get("runtime_selection")
        .filter(|s| s.is_object())
        .unwrap_or(intent)
}

impl Execution {
    pub fn intent(&self) -> Value {
        serde_json::from_str::<Value>(&self.execution_payload)
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}))
    }

    pub fn selection(&self) -> Value {
        let mut intent = self.intent();
        if intent["runtime_selection"].is_object() {
            intent["runtime_selection"].take()
        } else {
            intent
        }
    }

    pub fn context(&self) -> Value {
        self.intent()
            .get_mut("origin_context")
            .filter(|value| value.is_object())
            .map(Value::take)
            .unwrap_or_else(|| json!({}))
    }

    pub fn assignment_pending(&self) -> bool {
        self.selection()["assignment_request"].is_object()
    }
    pub fn routed(&self) -> bool {
        self.selection()["runner_routing"].is_object()
    }
    pub fn automatic(&self) -> bool {
        !self.automation_run_id.is_empty()
            || crate::project_authority::truthy(&self.context()["run_id"])
    }
    pub fn owns_automation_run(&self) -> bool {
        !self.automation_run_id.is_empty()
            && (self.context()["dispatch_kind"] != "collaboration_group"
                || self.selection()["executor_kind"] == "collaboration_group_dispatch")
    }
    pub fn permits_personal_device(&self, owner: i64, device: i64) -> bool {
        crate::project_device_access::DeviceAccess {
            actor: self.assigner_user_id,
            automatic: self.automatic(),
            selection: &self.selection(),
        }
        .permits_owner(owner, device)
    }
    pub fn terminal(&self) -> bool {
        terminal(&self.status)
    }

    pub fn conversation_id(&self) -> String {
        self.conversation_id_for(&self.intent())
    }

    fn conversation_id_for(&self, intent: &Value) -> String {
        let selection = intent
            .get("runtime_selection")
            .filter(|v| v.is_object())
            .unwrap_or(intent);
        if selection["executor_kind"] == "collaboration_group_dispatch" {
            format!("{}-manager-initial", self.runtime_task_id)
        } else {
            self.runtime_task_id.clone()
        }
    }

    /// Apply a stop to this exact version. Only revocation can upgrade an
    /// existing stop, retaining the original time at which it was requested.
    pub async fn request_cancellation(
        &self,
        tx: &mut impl MysqlTransaction,
        note: &str,
        now: NaiveDateTime,
    ) -> MysqlResult<bool> {
        let revoking = note.starts_with(crate::loop_item_executions::REVOCATION_NOTE_PREFIX);
        let Some(action) = Cancellation::for_execution(self, revoking) else {
            return Ok(false);
        };
        Ok(action.apply(tx, &[self], note, now).await? == 1)
    }

    pub fn can_cancel_without_runtime(&self) -> bool {
        // Managed claims already own a Task before the first Runtime observation.
        match self.status.as_str() {
            "waiting_runtime" | "pending_approval" | "queued" => true,
            "claimed" => {
                unset(self.start_requested_at)
                    && !(self.execution_environment == "wegent" && !self.runtime_task_id.is_empty())
            }
            _ => false,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Cancellation {
    BeforeStart,
    RequestStop,
    RevokeStop,
}

impl Cancellation {
    fn for_execution(row: &Execution, revoking: bool) -> Option<Self> {
        if row.can_cancel_without_runtime() {
            return Some(Self::BeforeStart);
        }
        match row.status.as_str() {
            "claimed" | "running" => Some(Self::RequestStop),
            "cancel_requested"
                if revoking
                    && !row
                        .execution_note
                        .starts_with(crate::loop_item_executions::REVOCATION_NOTE_PREFIX) =>
            {
                Some(Self::RevokeStop)
            }
            _ => None,
        }
    }

    async fn apply(
        self,
        tx: &mut impl MysqlTransaction,
        rows: &[&Execution],
        note: &str,
        now: NaiveDateTime,
    ) -> MysqlResult<u64> {
        // Match the locked snapshots by key. Binary status avoids a dependency on
        // the connection collation when comparing JSON_TABLE with persisted rows.
        let targets = brz_mysql::Json(
            rows.iter()
                .map(|row| (row.id, row.status.as_str(), row.version))
                .collect::<Vec<_>>(),
        );
        let note = note.chars().take(500).collect::<String>();
        let update = |changes: &str| {
            format!(
                "UPDATE JSON_TABLE(?, '$[*]' COLUMNS(
                target_id BIGINT PATH '$[0]', expected_status VARBINARY(96) PATH '$[1]',
                expected_version BIGINT PATH '$[2]'
             )) targets STRAIGHT_JOIN loop_item_executions
             ON id=target_id AND status=expected_status AND version=expected_version
             SET {changes} execution_note=?, version=version+1, updated_at=UTC_TIMESTAMP(6)"
            )
        };
        let result = match self {
            Self::BeforeStart => tx.execute(
                update("status='cancelled', completed_at=?, lease_expires_at='1970-01-01 00:00:01',
                 observed_state='cancelled', observed_at=?, sync_state='in_sync',
                 termination_reason='cancelled_before_start', error_message='',"),
                (targets, now, now, note),
            ).await?,
            Self::RequestStop => tx.execute(
                update("status='cancel_requested', cancel_requested_at=?, sync_state='pending', next_dispatch_at=UTC_TIMESTAMP(6),"),
                (targets, now, note),
            ).await?,
            Self::RevokeStop => tx.execute(update(""), (targets, note)).await?,
        };
        Ok(result.rows_affected)
    }
}

/// The caller has locked all candidate executions under their Issue lock.
/// Group identical transitions without changing the original stop timestamp.
pub async fn cancel_locked_executions<'a>(
    tx: &mut impl MysqlTransaction,
    rows: impl Iterator<Item = &'a Execution>,
    note: &str,
    now: NaiveDateTime,
) -> MysqlResult<()> {
    let revoking = note.starts_with(crate::loop_item_executions::REVOCATION_NOTE_PREFIX);
    let mut batches = std::collections::BTreeMap::<_, Vec<_>>::new();
    for row in rows {
        if let Some(action) = Cancellation::for_execution(row, revoking) {
            batches.entry(action).or_default().push(row);
        }
    }
    for (action, rows) in batches {
        for batch in rows.chunks(256) {
            if action.apply(tx, batch, note, now).await? != batch.len() as u64 {
                return Err(brz_mysql::MysqlError::InvalidQuery {
                    reason: "Locked execution changed during cancellation".into(),
                });
            }
        }
    }
    Ok(())
}

/// The root route and each collaboration member's persisted runner policy.
pub fn runner_routes<'a>(
    root_agent: &'a str,
    selection: &'a Value,
) -> impl Iterator<Item = (&'a str, &'a Value)> {
    std::iter::once((root_agent, &selection["runner_routing"])).chain(
        selection["group_runner_requirements"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(agent, route)| (agent.as_str(), route)),
    )
}

pub fn unset(value: Option<NaiveDateTime>) -> bool {
    value.is_none_or(|value| value.and_utc().timestamp() <= 1)
}

pub fn terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_group_execution_follows_the_dispatch_and_its_continuations() {
        for role in ["manager", "member"] {
            assert!(is_group_execution(
                &json!({"dispatch_kind":"collaboration_group", "dispatch_role":role})
            ));
            assert!(is_group_execution(
                &json!({"collaboration_dispatch_execution_id":17, "dispatch_role":role, "comment_continue_task_id":"task"})
            ));
        }
        assert!(!is_group_execution(
            &json!({"dispatch_role":"executor","dispatch_kind":"human_assignment"})
        ));
        assert!(!is_group_execution(
            &json!({"dispatch_role":"member","collaboration_dispatch_execution_id":0})
        ));
    }

    #[test]
    fn automation_cannot_reuse_a_manual_owners_routing_snapshot() {
        let mut row = execution("queued", None);
        row.assigner_user_id = 7;
        row.execution_payload = json!({"runtime_selection":{"runner_routing":{"execution_policy":{"mode":"fixed","environment_id":"42"}}}}).to_string();
        assert!(row.permits_personal_device(7, 42));
        row.automation_run_id = "run-1".into();
        assert!(!row.permits_personal_device(7, 42));
        row.automation_run_id.clear();
        let mut intent = row.intent();
        intent["origin_context"] = json!({"run_id":"run-1"});
        row.execution_payload = intent.to_string();
        assert!(!row.permits_personal_device(7, 42));
    }

    #[test]
    fn claimed_unrouted_execution_does_not_gain_personal_authority() {
        let mut row = execution("queued", None);
        row.assigner_user_id = 7;
        row.execution_payload = json!({"runtime_selection":{}}).to_string();
        assert!(!row.permits_personal_device(7, 42));
        row.status = "claimed".into();
        row.execution_device_id = "app-record-42".into();
        row.runtime_device_id = "app-record-42".into();
        assert!(!row.permits_personal_device(7, 42));
        row.status = "running".into();
        assert!(!row.permits_personal_device(7, 42));
    }

    #[test]
    fn only_undelivered_claims_can_release_capacity_without_runtime_truth() {
        for (status, start, expected) in [
            ("waiting_runtime", None, true),
            ("pending_approval", None, true),
            ("queued", None, true),
            ("claimed", None, true),
            (
                "claimed",
                Some(chrono::DateTime::UNIX_EPOCH.naive_utc()),
                true,
            ),
            ("claimed", Some(chrono::Utc::now().naive_utc()), false),
            ("running", None, false),
            ("cancel_requested", None, false),
        ] {
            let row = execution(status, start);
            assert_eq!(row.can_cancel_without_runtime(), expected, "{status}");
        }
        let mut managed = execution("claimed", None);
        managed.execution_environment = "wegent".into();
        managed.runtime_task_id = "123".into();
        assert!(!managed.can_cancel_without_runtime());
        managed.status = "queued".into();
        assert!(managed.can_cancel_without_runtime());
    }

    #[test]
    fn v1_and_v2_selection_preserve_pending_admission_and_manager_identity() {
        let mut row = execution("queued", None);
        row.execution_payload = json!({"assignment_request":{"environment":"cloud"}}).to_string();
        assert!(row.assignment_pending());
        row.execution_payload=json!({"schema_version":2,"runtime_selection":{"executor_kind":"collaboration_group_dispatch"}}).to_string();
        row.runtime_task_id = "codex-queue-1".into();
        assert_eq!(row.conversation_id(), "codex-queue-1-manager-initial");
        row.execution_payload = "malformed".into();
        assert_eq!(row.selection(), json!({}));
    }

    fn execution(status: &str, start_requested_at: Option<NaiveDateTime>) -> Execution {
        Execution {
            id: 1,
            loop_item_id: "P-1".into(),
            cloud_project_id: "2".into(),
            executor_owner_user_id: 7,
            assigner_user_id: 8,
            agent_id: "a".into(),
            team_id: 0,
            automation_run_id: String::new(),
            execution_environment: "cloud".into(),
            execution_device_id: String::new(),
            runtime_device_id: String::new(),
            runtime_task_id: String::new(),
            status: status.into(),
            observed_state: None,
            approval_status: String::new(),
            execution_payload: String::new(),
            error_message: String::new(),
            execution_note: String::new(),
            version: 1,
            start_requested_at,
            completed_at: None,
        }
    }
}
