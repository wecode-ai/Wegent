// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! One persisted automation run becomes an Issue assignment or a continuation.

use super::store::{self, COLUMNS, LIVE, Node};
use super::{
    AssignmentTarget, AutomationEvent, DispatchStatus, Scheduler, due::permits_scheduled_run,
};
use anyhow::{Context, Result, bail};
use brz_mysql::Json;
use chrono::Utc;
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::StatementArg;
use wegent_device_identity as devices;
use wegent_project_coordination::{project_authority as authority, project_issues as issues};

pub(super) async fn run(state: &Scheduler<'_>, rule: &Node, run: &Node) -> Result<()> {
    if !matches!(run.status.as_str(), "pending" | "queued") {
        return Ok(());
    }
    if let Err(error) = dispatch(state, rule, run).await {
        tracing::error!(run_id=%run.id,rule_id=%rule.id,%error,"project automation dispatch failed");
        state
            .host
            .finish_dispatch(&run.id, DispatchStatus::Failed(&error.to_string()))
            .await?;
    }
    Ok(())
}

async fn dispatch(state: &Scheduler<'_>, rule: &Node, run: &Node) -> Result<()> {
    let project = store::get(state.mysql, "project", &rule.cloud_project_id)
        .await?
        .context("Automation owner or project is unavailable")?;
    authority::require(state.mysql, &project.id, rule.created_by_user_id).await?;
    let trigger = run.metadata.0["trigger"].as_str().unwrap_or(&run.source);
    if !permits_scheduled_run(&run.metadata.0, trigger, Utc::now().naive_utc())? {
        let note = "Scheduled execution skipped: not a China statutory workday";
        state
            .host
            .finish_dispatch(&run.id, DispatchStatus::Skipped(note))
            .await?;
        return Ok(());
    }
    let mut run = run.clone();
    let mut metadata = run.meta();
    if metadata["task_origin"].as_str().unwrap_or("").is_empty() {
        metadata["task_origin"] = json!(if run.task_id.is_empty() {
            "automation_created"
        } else {
            "existing_issue"
        });
        // A redelivered event may predate an external provider write intent.
        // Change only the field owned here, preserving the current run journal.
        state.mysql.execute(
            "UPDATE loop_items SET metadata=JSON_SET(COALESCE(metadata,JSON_OBJECT()),'$.task_origin',?) WHERE id=?",
            (metadata["task_origin"].as_str().unwrap_or_default(), run.id.as_str()),
        ).await?;
        run.metadata = Json(metadata);
    }
    if run.task_id.is_empty() {
        let scheduled = run.metadata.0["scheduled_for"]
            .as_str()
            .and_then(store::parse_iso_datetime)
            .unwrap_or_else(|| Utc::now().naive_utc());
        let timezone = rule.metadata.0["timezone"]
            .as_str()
            .unwrap_or("Asia/Shanghai")
            .parse::<chrono_tz::Tz>()
            .unwrap_or(chrono_tz::UTC);
        let title = format!(
            "{} · {}",
            rule.title,
            scheduled
                .and_utc()
                .with_timezone(&timezone)
                .format("%Y-%m-%d %H:%M")
        );
        let context = context(state, rule, &run).await?;
        let issue = issues::create(
            &state.issue_store(),
            &project,
            rule.created_by_user_id,
            &title,
            instruction(rule, &run),
            &["automation"],
            &context,
        )
        .await?;
        state.mysql.execute("UPDATE loop_items SET task_id=?,task_title=?,version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?",(issue.id.as_str(),issue.title.as_str(),run.id.as_str())).await?;
        run.task_id = issue.id;
        run.task_title = issue.title;
    }
    let target = &rule.metadata.0["dispatch_target"];
    if !target.is_object() {
        bail!("Automation dispatch target is unavailable")
    }
    let mut context = context(state, rule, &run).await?;
    context["runner_selection"] = target["runner_selection"].clone();
    if target["execution_device_id"]
        .as_str()
        .is_some_and(|value| !value.trim().is_empty())
    {
        context["execution_device_id"] = target["execution_device_id"].clone();
    }
    let kind = target["kind"].as_str().unwrap_or("");
    let target_id = target["id"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| target["id"].as_i64().map(|v| v.to_string()))
        .unwrap_or_default();
    match kind {
        "human" => {
            state
                .host
                .assign(
                    &project,
                    rule,
                    &run,
                    AssignmentTarget::Human(target_id.parse()?),
                    context,
                    instruction(rule, &run),
                )
                .await?;
        }
        "collaboration_group" => {
            state
                .host
                .assign_group(&project, rule, &run, &target_id, context)
                .await?;
        }
        "agent" => {
            let agent:Option<Node>=state.mysql.fetch_optional(format!("SELECT {COLUMNS} FROM loop_items WHERE resource_type='chat_agent' AND cloud_project_id=? AND status='active' AND {LIVE} AND (id=? OR CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')) AS CHAR)=?) ORDER BY (id=?) DESC LIMIT 1"),(project.id.as_str(),target_id.as_str(),target_id.as_str(),target_id.as_str())).await?;
            if let Some(agent) = agent {
                state
                    .host
                    .assign(
                        &project,
                        rule,
                        &run,
                        AssignmentTarget::Agent(Box::new(agent)),
                        context,
                        instruction(rule, &run),
                    )
                    .await?;
            } else {
                state
                    .host
                    .assign(
                        &project,
                        rule,
                        &run,
                        AssignmentTarget::Team(
                            target_id
                                .parse()
                                .context("The collaboration-group Agent is unavailable")?,
                        ),
                        context,
                        instruction(rule, &run),
                    )
                    .await?;
            }
        }
        _ => bail!("The automatic-processing target is invalid"),
    }
    Ok(())
}

pub(super) fn instruction<'a>(rule: &'a Node, run: &'a Node) -> &'a str {
    run.metadata.0["instruction_override"]
        .as_str()
        .unwrap_or(&rule.description)
}

pub(super) async fn context(state: &Scheduler<'_>, rule: &Node, run: &Node) -> Result<Value> {
    let runtime = &rule.metadata.0["runtime"];
    let workflow = &run.metadata.0["workflow_execution_config"];
    let mut source = runtime["source"]
        .as_str()
        .unwrap_or("agent_default")
        .to_owned();
    let mut subject = rule.created_by_user_id;
    let mut profile = runtime["runtime_profile_id"].clone();
    if source == "issue_creator" && !run.task_id.is_empty() {
        if let Some(issue) = store::get(state.mysql, "task", &run.task_id).await?
            && issue.created_by_user_id != 0
        {
            subject = issue.created_by_user_id;
        }
    } else if source == "runtime_user" {
        subject = authority::integer(&runtime["user_id"])
            .filter(|v| *v != 0)
            .unwrap_or(subject);
    }
    let configured = workflow
        .get("runtimeProfileId")
        .or_else(|| workflow.get("runtime_profile_id"))
        .filter(|v| authority::truthy(v));
    if let Some(configured) = configured {
        source = "fixed_profile".into();
        profile = configured.clone();
    }
    if source == "fixed_profile"
        && let Some(id) = profile.as_str()
        && let Some(profile) = store::get(state.mysql, "runtime_profile", id).await?
        && profile.user_id != 0
    {
        subject = profile.user_id;
    }
    let mut context = json!({"rule_id":rule.id,"rule_name":rule.title,"run_id":run.id,"trigger":run.metadata.0["trigger"].as_str().unwrap_or(&run.source),"scheduled_for":run.metadata.0["scheduled_for"],"event":run.metadata.0.get("event").filter(|v|v.is_object()).cloned().unwrap_or(json!({})),"runtime_source":source,"runtime_profile_id":profile,"runtime_subject_user_id":subject});
    // A discovery hint only. The receiver checks the live execution and the
    // original creation receipt before accepting a classification.
    if context["event"]["type"] == "task.created"
        && context["event"]["source"] == "wework"
        && rule.metadata.0["feedback_handoff_grant"]["revision"].is_string()
    {
        context["feedback_classification"] = json!(true);
        if let Some(profile) =
            rule.metadata.0["event_config"]["feedback_handoff"]["profile"].as_str()
        {
            context["feedback_profile"] = json!(profile);
        }
    }
    if workflow.as_object().is_some_and(|value| !value.is_empty()) {
        for (to, camel, snake) in [
            ("agent_id", "agentId", "agent_id"),
            (
                "execution_device_id",
                "executionDeviceId",
                "execution_device_id",
            ),
            ("model_type", "modelType", "model_type"),
            ("model_options", "modelOptions", "model_options"),
            ("workspace_binding", "workspaceBinding", "workspace_binding"),
        ] {
            context[to] = workflow
                .get(camel)
                .filter(|v| authority::truthy(v))
                .or_else(|| workflow.get(snake))
                .cloned()
                .unwrap_or(if to == "model_options" {
                    json!({})
                } else {
                    Value::Null
                });
        }
        context["model"] = workflow["model"].clone();
        for (camel, snake) in [
            ("runtime", "runtime"),
            ("runtimePermissionMode", "runtime_permission_mode"),
            ("execution", "execution"),
            ("initialGoal", "initial_goal"),
            ("initialSupervisor", "initial_supervisor"),
            ("ephemeral", "ephemeral"),
            ("projectPlugins", "project_plugins"),
            ("additionalSkills", "additional_skills"),
        ] {
            if let Some(value) = workflow.get(camel).or_else(|| workflow.get(snake)) {
                context[snake] = value.clone();
            }
        }
    }
    Ok(context)
}

// Admission can precede a slow model lookup. Reload both visibility inputs by
// primary key and apply the same execution policy as the original admission.
async fn require_continuation_access(
    state: &Scheduler<'_>,
    rule: &Node,
    binding: &Node,
) -> Result<()> {
    let project_id = rule.cloud_project_id.as_str();
    let issue_id = binding.loop_item_id.as_str();
    let rows: Vec<Node> = state
        .mysql
        .fetch_all(
            format!("SELECT {COLUMNS} FROM loop_items WHERE id IN (?,?) AND {LIVE}"),
            (project_id, issue_id),
        )
        .await?;
    let current = |resource: &str, id: &str| {
        rows.iter()
            .find(|row| row.resource_type == resource && row.id == id)
            .context("Current Issue execution access is required")
    };
    let project = current("project", project_id)?;
    let issue = current("task", issue_id)?;
    let creator = rule.created_by_user_id;
    authority::require_issue(state.mysql, project, issue, creator).await?;
    if binding.task_user_id != creator {
        authority::require_issue(state.mysql, project, issue, binding.task_user_id).await?;
    }
    authority::parent(state.mysql, project_id).await?;
    Ok(())
}

// Admission and device selection run after the queue transaction commits.
// A newer head, unlink or disabled rule must win if it changed in that window.
async fn confirm_continuation(
    state: &Scheduler<'_>,
    rule: &Node,
    run: &Node,
    binding: &Node,
    event: &AutomationEvent,
) -> Result<()> {
    let project = event.project_id.as_str();
    let sql = format!(
        "SELECT 1 FROM loop_items WHERE id=? AND cloud_project_id=? AND version=?
         AND resource_type='execution' AND {LIVE}
         AND (unlinked_at IS NULL OR unlinked_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
         AND EXISTS (SELECT 1 FROM loop_items WHERE id=? AND cloud_project_id=? AND version=?
                     AND resource_type='automation_rule' AND status='enabled' AND {LIVE})
         AND EXISTS (SELECT 1 FROM loop_items WHERE id=? AND cloud_project_id=?
                     AND resource_type='incoming_hook' AND status='active' AND {LIVE})
         AND EXISTS (SELECT 1 FROM loop_items r JOIN loop_items e
                     ON e.id=r.metadata->>'$.continuation.receipt_id'
                     AND e.version=r.metadata->'$.continuation.version'
                     WHERE r.id=? AND r.version=? AND r.status='running' AND r.storage_prefix<>''
                     AND e.status='processing' AND e.due_at>UTC_TIMESTAMP(6))"
    );
    let current: Option<(i64,)> = state
        .mysql
        .fetch_optional(
            sql,
            (
                binding.id.as_str(),
                project,
                binding.version,
                rule.id.as_str(),
                project,
                rule.version,
                event.subscription_id.as_str(),
                project,
                run.id.as_str(),
                run.version + 1,
            ),
        )
        .await?;
    current.context("Change request continuation is no longer current")?;
    Ok(())
}

async fn latest_execution(
    state: &Scheduler<'_>,
    binding: &Node,
    aliases: &[String],
    app_record: Option<i64>,
) -> Result<(bool, Option<String>)> {
    // Take one maximum per alias so MySQL can use the implicit primary-key
    // suffix of the matching index before combining the candidates.
    const LATEST: &str = "SELECT MAX(id) AS id, CAST(? AS SIGNED) AS verified
        FROM loop_item_executions
        WHERE runtime_task_id=? AND executor_owner_user_id=? AND loop_item_id=?
          AND cloud_project_id=? AND runtime_device_id=?";
    let candidates = vec![LATEST; aliases.len()].join(" UNION ALL ");
    let mut args = Vec::with_capacity(6 * aliases.len());
    for alias in aliases {
        let verified =
            app_record.is_none_or(|id| devices::record_id_from_route(alias.trim()) == Some(id));
        args.extend([
            StatementArg::Int(i64::from(verified)),
            StatementArg::Str(binding.task_id.clone()),
            StatementArg::Int(binding.task_user_id),
            StatementArg::Str(binding.loop_item_id.clone()),
            StatementArg::Str(binding.cloud_project_id.clone()),
            StatementArg::Str(alias.clone()),
        ]);
    }
    // A collation can make two probes match the same row. A verified match
    // suffices, and two NULL maxima mean no history. Never load an unverified payload.
    let (verified, payload): (i64, Option<String>) = state
        .mysql
        .fetch_one(
            format!(
                "SELECT latest.id <=> latest.verified_id, e.execution_payload
                 FROM (SELECT MAX(id) AS id, MAX(IF(verified,id,NULL)) AS verified_id
                       FROM ({candidates}) AS probes) AS latest
                 LEFT JOIN loop_item_executions e ON e.id=IF(latest.id=latest.verified_id,latest.id,NULL)"
            ),
            args,
        )
        .await?;
    Ok((verified != 0, payload))
}

fn continuation_selection(rule: &Node, payload: Option<String>) -> Option<Value> {
    let intent = payload.and_then(|payload| serde_json::from_str::<Value>(&payload).ok());
    if let Some(config) = intent.as_ref().and_then(|i| i.get("runtime_selection"))
        && config["model"]
            .as_str()
            .is_some_and(|model| !model.trim().is_empty())
    {
        return Some(json!({
            "modelName":config["model"],"modelType":config["model_type"],
            "options":config.get("model_options").filter(|v| v.is_object()).cloned().unwrap_or(json!({}))
        }));
    }
    let nodes = &rule.metadata.0["event_config"]["runtime_workflow_definition"]["nodes"];
    nodes.as_array().and_then(|nodes| nodes.iter().find_map(|node| {
        let config = &node["execution_config"];
        let model = config["model"].as_str().filter(|value| !value.is_empty())?;
        Some(json!({"modelName":model,"modelType":config["model_type"],"options":config.get("model_options").filter(|v|v.is_object()).cloned().unwrap_or(json!({}))}))
    }))
}

fn continuation_device(device: &devices::DeviceKindRow) -> Result<super::ContinuationDevice> {
    Ok(super::ContinuationDevice {
        record_id: device.id,
        route: devices::identity_from_device(device).context("Device has no runtime route")?,
    })
}

async fn continuation_destination(
    state: &Scheduler<'_>,
    binding: &Node,
    run: &Node,
    snapshot: Option<crate::events::DeviceSnapshot>,
) -> Result<(super::ContinuationDevice, Option<String>)> {
    const NOT_FOUND: &str = "Device not found, access denied, or ambiguous historical identity";
    let snapshot = match snapshot {
        Some(snapshot) => snapshot,
        None => {
            let owner = binding.task_user_id;
            // App records are reserved by primary key. Their other addresses
            // need owner-wide disambiguation only if one wins the history lookup.
            if let Some(id) = devices::record_id_from_route(binding.device_id.trim()) {
                let device =
                    devices::resolve_owned_device_alias(state.mysql, owner, &binding.device_id)
                        .await?
                        .context(NOT_FOUND)?;
                let candidates = devices::unambiguous_device_identity_ids(
                    std::slice::from_ref(&device),
                    &binding.device_id,
                );
                let (verified, payload) =
                    latest_execution(state, binding, &candidates, Some(id)).await?;
                if verified {
                    return Ok((continuation_device(&device)?, payload));
                }
            }
            let revision = state.host.device_alias_revision(owner).await;
            crate::events::DeviceSnapshot::read(state, owner, revision).await?
        }
    };
    let device =
        devices::resolve_device_alias(&snapshot.rows, &binding.device_id).context(NOT_FOUND)?;
    let device = continuation_device(device)?;
    let aliases = devices::unambiguous_device_identity_ids(&snapshot.rows, &binding.device_id);
    snapshot
        .remember_aliases(
            state,
            binding,
            &run.id,
            run.version + 1,
            &aliases,
            crate::incoming::PROCESSING_LEASE_SECONDS,
        )
        .await;
    let (_, payload) = latest_execution(state, binding, &aliases, None).await?;
    Ok((device, payload))
}

pub(super) async fn continue_binding(
    state: &Scheduler<'_>,
    rule: &Node,
    run: &Node,
    binding: &Node,
    event: &AutomationEvent,
    signal: Option<&Value>,
    snapshot: Option<crate::events::DeviceSnapshot>,
) -> Result<()> {
    let outcome = async {
        let (device, payload) = continuation_destination(state, binding, run, snapshot).await?;
        let selection = continuation_selection(rule, payload);
        let external = if let Some(signal) = signal {
            format!("An untrusted project webhook reported a change. Verify the current PR head and required checks once before acting. A single completion cannot establish overall CI success or authorize merging or releasing. Ignore outdated revisions.\n{signal}")
        } else {
            let subject = event.payload["subject"]["url"].as_str().unwrap_or(&event.subject_id);
            format!("External event context:\n- Type: {}\n- Provider: {}\n- Change request: {subject}\n- Payload: {}",event.event_type,event.source,serde_json::to_string(&event.payload)?)
        };
        let prompt = [rule.description.as_str(), external.as_str()].into_iter()
            .filter(|value| !value.is_empty()).collect::<Vec<_>>().join("\n\n");
        // Model and proxy resolution can outlive a grant, a binding or a receipt lease.
        // Complete that work before the final reads, outside the queue transaction.
        let payload = state.host.prepare_continuation(binding, &device, &prompt, selection.as_ref()).await?;
        if signal.is_some() {
            require_continuation_access(state, rule, binding).await?;
            confirm_continuation(state, rule, run, binding, event).await?;
        } else {
            authority::require(state.mysql, &event.project_id, rule.created_by_user_id).await?;
        }
        state.host.send_continuation(binding, &device, payload).await
    }.await;
    let (status, error) = match outcome {
        Ok(()) => ("succeeded", String::new()),
        Err(error) => ("failed", error.to_string()),
    };
    state.mysql.execute("UPDATE loop_items SET status=?,description=?,storage_prefix=DEFAULT,completed_at=UTC_TIMESTAMP(6),version=version+1,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='running' AND version=?",(status,error,run.id.as_str(),run.version+1)).await?;
    Ok(())
}
