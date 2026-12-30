// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Project rules use the native board mutation and scheduler on each store.
//! Direct targets and explicitly selected assignments retain the native agent
//! and collaboration_group representations. Structural edits merge compatible
//! event filters before sending the native replacement eventConfig.
use super::*;
use crate::task_runtime::{LoopItem, ProjectUpdate};
use project_team::Assignments;
use reqwest::Method;

mod event;
mod patch;
mod runners;
mod schema;
mod subscriptions;
#[cfg(test)]
mod tests;
mod views;

pub(super) use schema::tools;
pub(super) use views::runner_selection;

const LIST: &str = "list_project_automations";
const CREATE: &str = "create_project_automation";
const UPDATE: &str = "update_project_automation";
const RUNS: &str = "list_project_automation_runs";
const RUNNERS: &str = "list_project_runner_options";
const SUBSCRIPTIONS: &str = "list_project_automation_subscriptions";

pub(super) fn handles(name: &str) -> bool {
    matches!(
        name,
        LIST | CREATE | UPDATE | RUNS | RUNNERS | SUBSCRIPTIONS
    )
}

/// Templates validate native trigger semantics before creating any agents.
pub(super) fn validate_draft_trigger(rule: &Value, backend: bool) -> Result<(), String> {
    patch::set_trigger(&mut json!({}), rule, &Value::Null, backend)
}

fn automation_id(args: &Value) -> Result<&str, String> {
    string_argument(args, "automation_id").map_err(|error| error.to_string())
}

fn selects_roles(rule: &Value) -> bool {
    rule.get("assignment_id").is_some()
}

fn find_rule<'a>(rules: &'a [Value], args: &Value) -> Result<&'a Value, String> {
    let id = automation_id(args)?;
    let current = rules
        .iter()
        .find(|rule| rule["id"] == id)
        .ok_or("Project automation was not found")?;
    if current["version"] != args["expected_version"] {
        return Err("version_conflict: read the current automation before editing".into());
    }
    Ok(current)
}

pub(super) fn local(
    runtime: &TaskRuntime,
    project_id: &str,
    name: &str,
    args: &Value,
    user_id: Option<i64>,
) -> Result<Value, String> {
    if name == SUBSCRIPTIONS {
        return Err("Event subscriptions are available in Backend projects only".into());
    }
    if name == RUNNERS {
        return runners::local(args);
    }
    if name == RUNS {
        let (rows, before) = match runtime.stand_in_store().project_automation_run_page(
            project_id,
            automation_id(args)?,
            args["before_run_id"].as_str(),
            args["limit"].as_u64().unwrap_or(50) as usize,
        ) {
            Err(crate::task_runtime::TaskRuntimeError::AutomationHistoryIndexing) => {
                return Ok(json!({
                    "status":"indexing","coverage":{"complete":false},
                    "before_run_id":args["before_run_id"]
                }));
            }
            Err(error) => return Err(error.to_string()),
            Ok(page) => page,
        };
        let mut page = views::runs(rows);
        page["next_before_run_id"] = json!(before);
        return Ok(page);
    }
    if args["rule"]["target_kind"] == "human" {
        let target = args["rule"]["target_id"].as_str();
        if !user_id.is_some_and(|owner| target == Some(owner.to_string().as_str())) {
            return Err("The only local human target is the current project owner".into());
        }
    }
    let mut project = runtime
        .get_project(project_id)
        .map_err(|error| error.to_string())?;
    let mut rules = match project.metadata.get_mut("automatic_processing_rules") {
        Some(Value::Array(rules)) => std::mem::take(rules),
        None | Some(Value::Null) => vec![],
        _ => return Err("Invalid project rule storage".into()),
    };
    let assignments = if selects_roles(&args["rule"])
        || (name == LIST
            && rules
                .iter()
                .any(|rule| rule["targetKind"] == "collaboration_group"))
    {
        Some(Assignments::local(runtime, &mut project)?)
    } else {
        None
    };
    if name == LIST {
        return Ok(views::rules(
            rules,
            assignments.as_ref(),
            Some(&project),
            args,
        ));
    }
    let current = match name {
        CREATE => None,
        UPDATE => Some(find_rule(&rules, args)?),
        _ => return Err("Unknown project automation tool".into()),
    };
    let mut body = patch::write_body(args, current, assignments.as_ref())?;
    if body.get("targetKind").is_some() {
        body["targetName"] = json!(local_target_name(
            runtime,
            project_id,
            &body,
            assignments.as_ref()
        )?);
    }
    let rule = local_rule(project_id, body, current)?;
    let result = views::receipt(&rule);
    if let Some(row) = rules.iter_mut().find(|row| row["id"] == rule["id"]) {
        *row = rule;
    } else {
        rules.push(rule);
    }
    runtime
        .update_project(
            project_id,
            ProjectUpdate {
                version: project.version,
                automatic_processing_rules: Some(Value::Array(rules)),
                ..Default::default()
            },
        )
        .map_err(|error| error.to_string())?;
    Ok(result)
}

fn local_target_name(
    runtime: &TaskRuntime,
    project_id: &str,
    body: &Value,
    assignments: Option<&Assignments>,
) -> Result<String, String> {
    let id = body["targetId"].as_str().ok_or("Missing project target")?;
    match body["targetKind"].as_str() {
        Some("agent") => runtime
            .stand_in_store()
            .project_agent_names(project_id, &[id])
            .map_err(|error| error.to_string())?
            .remove(id)
            .ok_or_else(|| "Automation agent is unavailable in this project".into()),
        Some("collaboration_group") => assignments
            .and_then(|index| index.get(id))
            .and_then(|assignment| assignment["name"].as_str())
            .map(str::to_owned)
            .ok_or_else(|| "The agent's roles are unavailable".into()),
        Some("human") if id.parse::<i64>().is_ok() => Ok(id.into()),
        _ => Err("Invalid project automation target".into()),
    }
}

fn local_rule(project_id: &str, body: Value, current: Option<&Value>) -> Result<Value, String> {
    let stamp = chrono::Utc::now().to_rfc3339();
    let mut rule = current.cloned().unwrap_or_else(|| {
        json!({
            "id":uuid::Uuid::new_v4().to_string(), "projectId":project_id,
            "createdAt":stamp,"nextRunAt":null,"lastRunAt":null,"lastRunStatus":null,
            "executionDeviceId":null,"runnerSelection":null,
        })
    });
    let Value::Object(fields) = body else {
        return Err("Invalid project rule".into());
    };
    rule.as_object_mut()
        .ok_or("Invalid stored project rule")?
        .extend(fields);
    let previous = rule["version"].as_i64().unwrap_or(0);
    rule["version"] = json!(previous
        .checked_add(1)
        .ok_or("Invalid automation version")?);
    rule["updatedAt"] = json!(stamp);
    rule["nextRunAt"] = Value::Null;
    Ok(rule)
}

async fn backend_rules(
    context: &BackendToolContext<'_>,
    query: &[(&str, &str)],
) -> Result<Vec<Value>, String> {
    let result = project_config::get_with_query(context, &["automations"], query).await?;
    match result {
        Value::Array(rows) => Ok(rows),
        _ => Err("Unexpected project automation list".into()),
    }
}

pub(super) async fn backend(
    context: &BackendToolContext<'_>,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    match name {
        RUNNERS => runners::backend(context, args).await,
        SUBSCRIPTIONS => {
            let mut response = json!({});
            response["items"] = Value::Array(subscriptions::available(context).await?);
            Ok(response)
        }
        LIST => {
            let rules = backend_rules(context, &[]).await?;
            let assignments = if rules
                .iter()
                .any(|rule| rule["targetKind"] == "collaboration_group")
            {
                Some(Assignments::backend(context).await?)
            } else {
                None
            };
            Ok(views::rules(rules, assignments.as_ref(), None, args))
        }
        RUNS => {
            if args.get("before_run_id").is_some() {
                return Err("Backend projects expose only the latest execution window".into());
            }
            let path = ["automations", automation_id(args)?, "runs"];
            let rows = project_config::request(context, Method::GET, &path, None).await?;
            let Value::Array(mut rows) = rows else {
                return Err("Unexpected project automation run list".into());
            };
            rows.truncate(args["limit"].as_u64().unwrap_or(100) as usize);
            let mut result = views::runs(rows);
            result["recent_only"] = json!(true);
            Ok(result)
        }
        CREATE | UPDATE => backend_write(context, name, args).await,
        _ => Err("Unknown project automation tool".into()),
    }
}

async fn backend_write(
    context: &BackendToolContext<'_>,
    name: &str,
    args: &Value,
) -> Result<Value, String> {
    let mut path = vec!["automations"];
    let method = if name == CREATE {
        Method::POST
    } else {
        path.push(automation_id(args)?);
        Method::PATCH
    };
    let rule = &args["rule"];
    // Structural edits and re-enabling a rule need its current configuration,
    // including the trigger's subscription, but never the execution history.
    let existing;
    let current = if name == UPDATE && patch::needs_current(rule) {
        existing = backend_rules(
            context,
            &[
                ("automation_id", automation_id(args)?),
                ("include_history", "false"),
            ],
        )
        .await?;
        Some(find_rule(&existing, args)?)
    } else {
        None
    };
    let assignments = if selects_roles(rule) {
        let index = Assignments::backend(context).await?;
        if rule["target_kind"] == "agent"
            && rule["target_id"]
                .as_str()
                .and_then(|id| index.agent_name(id))
                .is_none()
        {
            return Err("The target agent is unavailable in this project".into());
        }
        Some(index)
    } else {
        if rule["target_kind"] == "agent" {
            let target = string_argument(rule, "target_id").map_err(|e| e.to_string())?;
            Assignments::require_agent(context, target).await?;
        }
        None
    };
    let body = patch::write_body(args, current, assignments.as_ref())?;
    subscriptions::validate(context, &body, current).await?;
    let response = project_config::request(context, method, &path, Some(&body)).await?;
    Ok(views::receipt(&response))
}
