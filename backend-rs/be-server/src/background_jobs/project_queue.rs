// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Admission creates the authoritative execution and immutable, non-secret
//! Runtime V2 intent. Runtime remains the owner of claims and termination.

use super::{authority, profile, routing, store::Node};
use brz_mysql::MysqlService;

use anyhow::{Context, Result, bail};
use brz_mysql::MysqlExecutor;
use brz_mysql::{FromMysqlRow, MysqlResult, MysqlTransaction};
use chrono::Utc;
use serde_json::{Value, json};

pub(crate) use profile::Admission;
use wegent_project_coordination::project_execution::dispatch;

pub(crate) struct Execution {
    pub runtime_task_id: String,
    pub id: i64,
    pub status: String,
    pub device_id: String,
}

#[derive(FromMysqlRow)]
struct Previous {
    id: i64,
    attempt_no: i64,
}

async fn previous_attempt(
    tx: &mut impl MysqlTransaction,
    scope: &str,
) -> MysqlResult<Option<Previous>> {
    use std::sync::LazyLock;
    use wegent_backend_persistence::sql_support::quote_sql_literal;

    // The secondary index orders entries by scope, status, then primary key.
    // Looking up the latest ID across all statuses directly can make MySQL
    // walk and lock unrelated projects in reverse primary-key order.
    static QUERY: LazyLock<(String, usize)> = LazyLock::new(|| {
        let statuses: Vec<_> = crate::loop_item_executions::ACTIVE_STATUSES
            .into_iter()
            .chain(["completed", "failed", "cancelled"])
            .map(quote_sql_literal)
            .collect();
        let latest = |condition: &str| {
            format!(
                "(SELECT id,attempt_no FROM loop_item_executions \
                 WHERE execution_scope=? AND status {condition} ORDER BY id DESC LIMIT 1 FOR UPDATE)"
            )
        };
        let mut branches: Vec<_> = statuses.iter().map(|s| latest(&format!("= {s}"))).collect();
        // Include historical status values without scanning known statuses.
        branches.push(latest(&format!("NOT IN ({})", statuses.join(","))));
        let sql = branches.join(" UNION ALL ") + " ORDER BY id DESC LIMIT 1";
        (sql, branches.len())
    });
    tx.fetch_optional(QUERY.0.as_str(), vec![scope; QUERY.1])
        .await
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Attempt {
    First,
    Retry,
    Superseded,
}

/// Assignment activity persists across retries. Only a new, explicitly
/// authorized pending version can enqueue another execution for the run.
pub(super) async fn attempt_on(
    tx: &mut impl MysqlTransaction,
    run: &Node,
    rule: &Node,
) -> MysqlResult<Attempt> {
    let Some(floor) = run.metadata.0["retry_execution_floor_id"].as_i64() else {
        return Ok(Attempt::First);
    };
    let pending: Option<(i64,)> = tx.fetch_optional(
        "SELECT version FROM loop_items WHERE id=? AND resource_type='automation_run' AND parent_id=? AND status='pending' AND version=? FOR UPDATE",
        (run.id.as_str(), rule.id.as_str(), run.version),
    ).await?;
    if pending.is_none() {
        return Ok(Attempt::Superseded);
    }
    let current: Option<(i64,)> = tx.fetch_optional(
        "SELECT version FROM loop_items WHERE id=? AND resource_type='automation_rule' AND status='enabled' AND version=? FOR SHARE",
        (rule.id.as_str(),rule.version),
    ).await?;
    let latest: Option<(i64,String)> = tx.fetch_optional(
        "SELECT id,status FROM loop_item_executions WHERE automation_run_id=? ORDER BY id DESC LIMIT 1 FOR UPDATE",
        (run.id.as_str(),),
    ).await?;
    let eligible = match latest {
        Some((id, status)) => id == floor && matches!(status.as_str(), "failed" | "cancelled"),
        None => floor == 0,
    };
    if current.is_none() || !eligible {
        return Err(brz_mysql::MysqlError::InvalidQuery {
            reason: "The automation rule or execution changed before retry admission".into(),
        });
    }
    Ok(Attempt::Retry)
}

pub(crate) async fn prepare(
    mut mysql: &MysqlService,
    issue: &Node,
    input: &mut Admission,
) -> Result<()> {
    prepare_on(&mut mysql, issue, input).await
}

pub(crate) async fn prepare_on(
    query: &mut impl MysqlExecutor,
    issue: &Node,
    input: &mut Admission,
) -> Result<()> {
    authority::require_on(query, &issue.cloud_project_id, input.assigner).await?;
    if !input.agent_id.is_empty() {
        let agent = authority::agent_on(
            query,
            &issue.cloud_project_id,
            &input.agent_id,
            input.assigner,
            true,
        )
        .await?;
        if input.team_id != 0
            && authority::integer(&agent.metadata.0["wegent_team_id"]) != Some(input.team_id)
        {
            bail!("Project Agent authorization changed")
        }
    } else if input.team_id != 0 {
        authority::team_on(query, &issue.cloud_project_id, input.team_id).await?;
    }
    let offer = crate::loop_item_executions::agent_offer::checked_on(
        query,
        &issue.cloud_project_id,
        &input.agent_id,
        &input.runtime_selection["runner_routing"],
    )
    .await?
    .context("Project resource offer revoked")?;
    if !input.device_id.is_empty() {
        let device = if let Some(device) = offer.device {
            device
                .resolve_on(query, input.owner, &input.device_id)
                .await?
        } else {
            crate::device_identity::resolve_owned_device_alias_on(
                query,
                input.owner,
                &input.device_id,
            )
            .await?
        }
        .context("Execution device is unavailable")?;
        let personal = super::device_access::DeviceAccess {
            actor: input.assigner,
            automatic: authority::truthy(&input.context["run_id"]),
            selection: &input.runtime_selection,
        }
        .permits_owner(
            super::device_access::personal_owner(input.owner, &device.json),
            device.id,
        );
        if offer.device.is_none()
            && !personal
            && !routing::allowed_devices_on(query, &issue.cloud_project_id, &input.agent_id)
                .await?
                .contains(&device.id)
        {
            bail!("Execution authorization is revoked or unavailable")
        }
        if let Some(identity) = crate::device_identity::identity_from_device(&device) {
            input.device_id = identity.runtime_device_id;
        }
    }
    validate_non_secret_plugins(&input.context["project_plugins"])?;
    Ok(())
}

pub(super) fn project_robot_scope(issue_id: &str) -> String {
    format!("project_robot:{issue_id}")
}

pub(crate) async fn enqueue_on(
    tx: &mut impl MysqlTransaction,
    mysql: &MysqlService,
    issue: &Node,
    run: &Node,
    input: &Admission,
) -> MysqlResult<Execution> {
    let scope = if !input.agent_id.is_empty() {
        project_robot_scope(&issue.id)
    } else if input.team_id != 0 {
        format!("wegent_team:{}", issue.id)
    } else {
        format!(
            "automation:{}",
            if run.id.is_empty() {
                &issue.id
            } else {
                &run.id
            }
        )
    };
    let execution = enqueue_intent_on(
        tx,
        issue,
        Some(&run.id),
        IntentScope::Reusable(&scope),
        input,
    )
    .await?;
    if !input.waiting_runtime
        && input.environment != "wegent"
        && !input.device_id.is_empty()
        && input.runtime_selection["executor_kind"] != "collaboration_group_dispatch"
        && input.context["dispatch_protocol_version"] != 2
    {
        let request = profile::build(mysql, issue, execution.id, input)
            .await
            .map_err(|error| brz_mysql::MysqlError::InvalidQuery {
                reason: error.to_string(),
            })?;
        validate_non_secret_plugins(&request["projectPlugins"]).map_err(|error| {
            brz_mysql::MysqlError::InvalidQuery {
                reason: error.to_string(),
            }
        })?;
        let mut payload = execution_intent(&input.runtime_selection, &input.context);
        dispatch::store_profile(&mut payload, &request);
        tx.execute("UPDATE loop_item_executions SET execution_payload=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?",(dispatch::encode(&payload)?,execution.id)).await?;
    }
    tx.execute("UPDATE loop_items SET status=?,device_id=?,version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND resource_type='automation_run'",(if input.waiting_runtime{"waiting_device"}else if input.requires_approval{"pending"}else{"queued"},input.device_id.as_str(),run.id.as_str())).await?;
    Ok(execution)
}

pub(crate) fn execution_intent(selection: &Value, context: &Value) -> Value {
    let mut intent = json!({
        "schema_version": 2,
        "runtime_selection": selection,
        "origin_context": context
    });
    if selection["executor_kind"] == "collaboration_group_dispatch" {
        intent["dispatch_request"] = json!({"kind":"collaboration_group"});
    }
    intent
}

pub(crate) enum IntentScope<'a> {
    /// A newly generated identity. A locking range lookup for a nonexistent
    /// attempt can conflict with a different project's adjacent scope.
    Fresh(&'a str),
    Reusable(&'a str),
}

pub(crate) async fn enqueue_intent_on(
    tx: &mut impl MysqlTransaction,
    issue: &Node,
    automation_run_id: Option<&str>,
    scope: IntentScope<'_>,
    input: &Admission,
) -> MysqlResult<Execution> {
    let valid =
        super::runner_recovery::revalidate_on(&mut &mut *tx, issue, &input.runtime_selection, 0)
            .await
            .map_err(|error| brz_mysql::MysqlError::InvalidQuery {
                reason: error.to_string(),
            })?;
    if !valid {
        return Err(brz_mysql::MysqlError::InvalidQuery {
            reason: "ISSUE_RUNNER_CONFLICT: recovery binding or execution occupancy changed before admission".into(),
        });
    }
    let status = if input.waiting_runtime {
        "waiting_runtime"
    } else if input.requires_approval {
        "pending_approval"
    } else {
        "queued"
    };
    let payload = execution_intent(&input.runtime_selection, &input.context);
    let (scope, previous) = match scope {
        IntentScope::Fresh(key) => (key, None),
        IntentScope::Reusable(key) => (key, previous_attempt(tx, key).await?),
    };
    let attempt = previous
        .as_ref()
        .map_or(1, |previous| previous.attempt_no + 1);
    let previous_id = previous.as_ref().map_or(0, |previous| previous.id);
    let now = Utc::now().naive_utc();
    let note = if input.waiting_runtime {
        "Select a model or workspace before this execution can start"
    } else {
        ""
    };
    let args = vec![
        crate::sql_support::StatementArg::Str(issue.id.clone()),
        crate::sql_support::StatementArg::Str(issue.cloud_project_id.clone()),
        crate::sql_support::StatementArg::Int(input.owner),
        crate::sql_support::StatementArg::Str(input.agent_id.clone()),
        crate::sql_support::StatementArg::Int(input.execution_team_id()),
        crate::sql_support::StatementArg::Str(automation_run_id.unwrap_or_default().to_owned()),
        crate::sql_support::StatementArg::Str(input.environment.clone()),
        crate::sql_support::StatementArg::Str(input.device_id.clone()),
        crate::sql_support::StatementArg::Int(input.assigner),
        crate::sql_support::StatementArg::Str(status.into()),
        crate::sql_support::StatementArg::Int(priority(&issue.priority)),
        crate::sql_support::StatementArg::DateTime(now),
        crate::sql_support::StatementArg::Int(attempt),
        crate::sql_support::StatementArg::Int(previous_id),
        crate::sql_support::StatementArg::Str(scope.to_owned()),
        crate::sql_support::StatementArg::Str(note.into()),
        crate::sql_support::StatementArg::Str(
            if input.requires_approval {
                "pending"
            } else {
                ""
            }
            .into(),
        ),
        crate::sql_support::StatementArg::Str(dispatch::encode(&payload)?),
    ];
    let inserted=tx.execute("INSERT INTO loop_item_executions (loop_item_id,cloud_project_id,executor_owner_user_id,agent_id,team_id,automation_run_id,execution_environment,execution_device_id,assigner_user_id,status,priority_weight,queued_at,attempt_no,previous_execution_id,execution_scope,execution_note,approval_status,execution_payload,error_message,max_retries,observed_state,sync_state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'',1,'unconfirmed','pending')",args).await?;
    let id = inserted.last_insert_id as i64;
    let runtime_task_id = input.context["comment_continue_task_id"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("codex-queue-{id}"));
    tx.execute(
        "UPDATE loop_item_executions SET runtime_task_id=? WHERE id=?",
        (runtime_task_id.as_str(), id),
    )
    .await?;
    Ok(Execution {
        runtime_task_id,
        id,
        status: status.into(),
        device_id: input.device_id.clone(),
    })
}

fn priority(value: &str) -> i64 {
    match value {
        "low" => 10,
        "medium" => 20,
        "high" => 30,
        "urgent" => 40,
        _ => 0,
    }
}

pub(crate) fn validate_non_secret_plugins(plugins: &Value) -> Result<()> {
    if plugins.is_null() {
        return Ok(());
    }
    let plugins = plugins
        .as_array()
        .context("Project plugin configuration must be a list")?;
    for plugin in plugins {
        let plugin = plugin
            .as_object()
            .context("Project plugin configuration must be an object")?;
        if let Some(config) = plugin.get("config").filter(|v| !v.is_null()) {
            if !config.is_object() {
                bail!("Plugin config must be an object")
            }
            validate_non_secret_json(config)?;
        }
        if let Some(references) = plugin
            .get("credential_refs")
            .or_else(|| plugin.get("credentialRefs"))
            .filter(|v| !v.is_null())
        {
            let references = references
                .as_array()
                .context("Plugin credential_refs must be a list")?;
            for reference in references {
                if !reference.is_object()
                    || ["name", "ref"].iter().any(|key| {
                        reference[*key]
                            .as_str()
                            .is_none_or(|value| value.trim().is_empty())
                    })
                {
                    bail!("Plugin credential_refs require non-empty name and ref")
                }
            }
        }
    }
    Ok(())
}

fn validate_non_secret_json(value: &Value) -> Result<()> {
    use std::sync::LazyLock;
    static BOUNDARY: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new("([a-z0-9])([A-Z])").expect("static pattern"));
    static NORMALIZE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new("[^a-z0-9]+").expect("static pattern"));
    static PRIVATE_KEY: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new("(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----").expect("static pattern")
    });
    match value {
        Value::Object(values) => {
            for (key, value) in values {
                let split = BOUNDARY.replace_all(key, "${1}_${2}").to_lowercase();
                let normalized = NORMALIZE
                    .replace_all(&split, "_")
                    .trim_matches('_')
                    .to_owned();
                if [
                    "api_key",
                    "apikey",
                    "app_secret",
                    "auth_token",
                    "authorization",
                    "bearer_token",
                    "client_secret",
                    "credential",
                    "credentials",
                    "password",
                    "passwd",
                    "private_key",
                    "private_key_pem",
                    "pwd",
                    "refresh_token",
                    "secret",
                    "signing_key",
                    "token",
                ]
                .contains(&normalized.as_str())
                    || normalized.contains("private_key")
                    || [
                        "_api_key",
                        "_auth_token",
                        "_credential",
                        "_credentials",
                        "_password",
                        "_private_key",
                        "_secret",
                        "_token",
                    ]
                    .iter()
                    .any(|suffix| normalized.ends_with(suffix))
                {
                    bail!("Plugin config must not contain credentials; use credential_refs")
                }
                validate_non_secret_json(value)?;
            }
        }
        Value::Array(values) => {
            for value in values {
                validate_non_secret_json(value)?;
            }
        }
        Value::String(value) if PRIVATE_KEY.is_match(value) => {
            bail!("Plugin config must not contain private key material; use credential_refs")
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_claim_requires_a_group_request_only_for_group_dispatch() {
        let context = json!({"dispatch_kind":"collaboration_group","assignment_key":"current"});
        let selection = json!({"executor_kind":"collaboration_group_dispatch"});
        let group = execution_intent(&selection, &context);
        assert_eq!(group["dispatch_request"]["kind"], "collaboration_group");
        assert_eq!(group["origin_context"], context);
        let direct = execution_intent(&json!({"executor_kind":"project_robot"}), &context);
        assert!(direct.get("dispatch_request").is_none());
    }

    #[test]
    fn admission_rejects_persisted_plugin_credentials() {
        assert!(
            validate_non_secret_plugins(
                &json!([{"id":"a","config":{"nested":[{"clientSecret":"secret"}]}}])
            )
            .is_err()
        );
        assert!(validate_non_secret_plugins(&json!([{"id":"a","version":"1","credential_refs":[{"name":"auth","ref":"vault:auth"}]}])).is_ok());
    }
}
