// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    env, fs,
    path::{Component, Path, PathBuf},
    time::Duration,
};

use futures_util::{stream, StreamExt};
use reqwest::{
    header::{ETAG, IF_NONE_MATCH},
    StatusCode,
};
use serde_json::{json, Map, Value};

use crate::{
    agents::{
        backend_url::{backend_http_client, is_local_mode, request_backend_url_or_default},
        claude_config_dir, claude_task_dir,
        skill_download::skill_download_concurrency,
    },
    attachments::{
        device_runtime_attachment_dir, process_prompt, AttachmentPromptProcessor, AttachmentRecord,
    },
    logging::{log_executor_event, task_fields},
    process::CommandSpec,
    protocol::ExecutionRequest,
    services::skill_deployer::{
        build_cached_bot_skill_plan, build_skill_deployment_plan, validate_skill_name,
        SkillDeploymentOptions, SkillDeploymentPlan, SkillRef,
    },
};

use super::claude_code::has_task_skill_names;

mod acp_skills;
pub(crate) mod acp_tools;
pub(crate) use acp_skills::stage_acp_bot_skills;
mod claude_mcp;
mod codex;
pub(super) mod codex_mcp;
#[cfg(test)]
#[path = "runtime_capabilities/execution_snapshot.rs"]
mod execution_snapshot;
mod skill_archive;
mod user_input_attachments;
#[cfg(test)]
use crate::services::workbench::archive_hash;
pub use codex::prepare_codex_runtime;
pub(crate) use codex::prepare_codex_runtime_locked;
pub(super) mod codex_coordinate;
pub(super) use codex_mcp::prepare_templates as configure_codex_mcp_servers;
use skill_archive::{expected_hash, publish_archive};
pub(crate) use user_input_attachments::{prepare_user_input_response, PreparedUserInputResponse};
pub(super) use wegent_filesystem::json_file::write_json_file;
pub(crate) use wegent_mcp_runtime::mcp_environment;
use wegent_mcp_runtime::toml_encoding::toml_key_path;
use wegent_plugin_packages::skill_selection::{
    copy_skill_directory, read_skill_manifest, record_installed_skill, HomeSkillsStage,
};
#[cfg(test)]
use wegent_plugin_packages::skill_selection::{
    skill_manifest_path, write_skill_manifest, InstalledSkillRecord,
};

const QUERY_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const DOWNLOAD_ATTEMPTS: usize = 3;

pub async fn prepare_claude_execution_request(mut request: ExecutionRequest) -> ExecutionRequest {
    if request
        .extra
        .get("interactive_form_answer")
        .is_some_and(|answer| !answer.is_null())
    {
        return request;
    }
    let attachments = attachment_records(&request);
    if attachments.is_empty() {
        return request;
    }
    log_runtime_event(
        &request,
        "claude attachment payload received",
        vec![
            ("attachment_count", attachments.len().to_string()),
            ("attachment_ids", attachment_ids(&attachments)),
            (
                "has_auth_token",
                request
                    .auth_token
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|value| !value.is_empty())
                    .to_string(),
            ),
            (
                "backend_url_present",
                request
                    .backend_url
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|value| !value.is_empty())
                    .to_string(),
            ),
        ],
    );

    let mut success = prepared_success_attachments(&attachments);
    let mut failed = prepared_failed_attachments(&attachments);
    let download_candidates = pending_download_attachments(&attachments);

    if download_candidates.is_empty() {
        let attachment_subtask_id = attachment_subtask_id(&attachments, &request);
        apply_attachment_prompt_updates(&mut request, &success, &failed, attachment_subtask_id);
        log_runtime_event(
            &request,
            "claude attachments prepared from sync result",
            vec![
                ("success_count", success.len().to_string()),
                ("failed_count", failed.len().to_string()),
            ],
        );
        return request;
    }

    let Some(auth_token) = request
        .auth_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
    else {
        log_runtime_event(
            &request,
            "claude attachment download skipped",
            vec![
                ("reason", "missing_auth_token".to_owned()),
                ("attachment_count", download_candidates.len().to_string()),
                ("attachment_ids", attachment_ids(&download_candidates)),
            ],
        );
        return request;
    };

    let attachment_subtask_id = attachment_subtask_id(&download_candidates, &request);
    let (attachments_dir, storage_scope) = resolve_attachments_dir(
        &request,
        &download_candidates,
        attachment_subtask_id.clone(),
    );
    let api_base_url = request_api_base_url(&request);
    log_runtime_event(
        &request,
        "claude attachment download starting",
        vec![
            ("attachment_count", download_candidates.len().to_string()),
            ("attachment_ids", attachment_ids(&download_candidates)),
            ("attachments_dir", attachments_dir.display().to_string()),
            ("storage_scope", storage_scope.to_owned()),
            (
                "api_base_url_present",
                (!api_base_url.trim().is_empty()).to_string(),
            ),
        ],
    );
    let result = download_attachments(
        &download_candidates,
        &attachments_dir,
        &api_base_url,
        &auth_token,
        &request.task_id,
        &request.subtask_id,
    )
    .await;

    let downloaded_success_count = result.success.len();
    let downloaded_failed_count = result.failed.len();
    success.extend(result.success);
    failed.extend(result.failed);
    apply_attachment_prompt_updates(&mut request, &success, &failed, attachment_subtask_id);

    log_runtime_event(
        &request,
        "claude attachments prepared",
        vec![
            ("success_count", downloaded_success_count.to_string()),
            ("failed_count", downloaded_failed_count.to_string()),
        ],
    );
    request
}

pub async fn sync_attachments_for_request(request: ExecutionRequest) -> Value {
    let attachments = attachment_records(&request);
    let attachment_subtask_id = attachment_subtask_id(&attachments, &request);
    if attachments.is_empty() {
        return attachment_sync_response(&request.task_id, &request.subtask_id, &[], &[]);
    }

    log_runtime_event(
        &request,
        "attachment sync payload received",
        vec![
            ("attachment_count", attachments.len().to_string()),
            ("attachment_ids", attachment_ids(&attachments)),
            (
                "has_auth_token",
                request
                    .auth_token
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|value| !value.is_empty())
                    .to_string(),
            ),
            (
                "backend_url_present",
                request
                    .backend_url
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|value| !value.is_empty())
                    .to_string(),
            ),
        ],
    );

    let Some(auth_token) = request
        .auth_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
    else {
        let failed = mark_attachments_failed(&attachments, "missing auth_token");
        return attachment_sync_response(&request.task_id, &request.subtask_id, &[], &failed);
    };

    let api_base_url = request_api_base_url(&request);
    if api_base_url.trim().is_empty() {
        let failed = mark_attachments_failed(&attachments, "missing backend_url");
        return attachment_sync_response(&request.task_id, &request.subtask_id, &[], &failed);
    }

    let (attachments_dir, storage_scope) =
        resolve_attachments_dir(&request, &attachments, attachment_subtask_id);
    log_runtime_event(
        &request,
        "attachment sync download starting",
        vec![
            ("attachment_count", attachments.len().to_string()),
            ("attachment_ids", attachment_ids(&attachments)),
            ("attachments_dir", attachments_dir.display().to_string()),
            ("storage_scope", storage_scope.to_owned()),
        ],
    );
    let result = download_attachments(
        &attachments,
        &attachments_dir,
        &api_base_url,
        &auth_token,
        &request.task_id,
        &request.subtask_id,
    )
    .await;
    attachment_sync_response(
        &request.task_id,
        &request.subtask_id,
        &result.success,
        &result.failed,
    )
}

pub async fn prepare_runtime_attachments(mut request: ExecutionRequest) -> ExecutionRequest {
    let attachments = attachment_records(&request);
    let pending_ids = pending_download_attachments(&attachments)
        .into_iter()
        .map(|attachment| attachment.id)
        .collect::<HashSet<_>>();
    if pending_ids.is_empty() {
        return request;
    }

    let original = request
        .extra
        .get("attachments")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let pending = original
        .iter()
        .filter(|attachment| {
            value_i64(attachment.get("id")).is_some_and(|id| pending_ids.contains(&id))
        })
        .cloned()
        .collect::<Vec<_>>();
    if pending.is_empty() {
        return request;
    }

    let mut sync_request = request.clone();
    sync_request
        .extra
        .insert("attachments".to_owned(), Value::Array(pending));
    let response = sync_attachments_for_request(sync_request).await;
    let synced = response
        .get("attachments")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    request.extra.insert(
        "attachments".to_owned(),
        Value::Array(merge_synced_attachments(&original, &synced)),
    );
    request
}

pub(crate) async fn runtime_attachment_prompt(request: ExecutionRequest) -> ExecutionRequest {
    let mut request = prepare_runtime_attachments(request).await;
    let attachments = attachment_records(&request);
    let ready = prepared_success_attachments(&attachments);
    let failed = prepared_failed_attachments(&attachments);
    let subtask = attachment_subtask_id(&attachments, &request);
    apply_attachment_prompt_updates(&mut request, &ready, &failed, subtask);
    request
}

fn merge_synced_attachments(original: &[Value], synced: &[Value]) -> Vec<Value> {
    let synced_by_id = synced
        .iter()
        .filter_map(|attachment| value_i64(attachment.get("id")).map(|id| (id, attachment.clone())))
        .collect::<HashMap<_, _>>();
    original
        .iter()
        .map(|attachment| {
            value_i64(attachment.get("id"))
                .and_then(|id| synced_by_id.get(&id))
                .cloned()
                .unwrap_or_else(|| attachment.clone())
        })
        .collect()
}

fn apply_attachment_prompt_updates(
    request: &mut ExecutionRequest,
    success: &[AttachmentRecord],
    failed: &[AttachmentRecord],
    attachment_subtask_id: String,
) {
    if success.is_empty() && failed.is_empty() {
        return;
    }
    let mut prompt = process_prompt(
        &request.prompt,
        success,
        failed,
        Some(request.task_id.clone()),
        Some(attachment_subtask_id),
    );
    if let Value::String(text) = &mut prompt {
        let context = AttachmentPromptProcessor::build_attachment_context(success);
        if !context.is_empty() {
            text.push_str(&context);
        }
    }
    request.prompt = prompt;
}

pub async fn prepare_claude_runtime(
    request: &ExecutionRequest,
    mut spec: CommandSpec,
) -> Result<CommandSpec, String> {
    let task_dir = spec
        .current_dir()
        .cloned()
        .or_else(|| claude_task_dir(request))
        .unwrap_or_else(|| workspace_root().join(&request.task_id));
    fs::create_dir_all(&task_dir).map_err(|error| {
        format!(
            "failed to create Claude runtime task dir {}: {error}",
            task_dir.display()
        )
    })?;

    let config_dir = spec
        .envs()
        .get("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| claude_config_dir(request, Some(&task_dir)))
        .unwrap_or_else(|| task_dir.join(".claude"));
    crate::artifact_workspace::bind(request, Some(&task_dir))?;
    fs::create_dir_all(&config_dir).map_err(|error| {
        format!(
            "failed to create Claude config dir {}: {error}",
            config_dir.display()
        )
    })?;

    write_claude_user_config(&config_dir);
    install_deferred_mcp_hook(&config_dir);
    prepare_project_custom_instructions(&task_dir);
    let cloud_roles = cloud_coordinate_roles(request)?;
    let isolated_home = super::instance_home::request_home(request).is_some();
    if cloud_roles.is_some() && !isolated_home {
        clear_shared_role_skills(
            &task_dir,
            &super::coordinate_dispatch::exclusive_resources(request),
        )?;
    }
    let shared_role_skills = cloud_roles.as_ref().is_some_and(|plan| {
        request
            .bot
            .as_array()
            .into_iter()
            .flatten()
            .skip(1)
            .any(|bot| {
                plan.native.contains_key(&native_role_name(bot))
                    && nonempty_grant(bot.get("skills"))
            })
    });
    let skills_dir = if isolated_home {
        config_dir.join("skills")
    } else if shared_role_skills {
        task_dir.join(".claude/skills")
    } else {
        spec.envs()
            .get("SKILLS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| config_dir.join("skills"))
    };
    if !isolated_home && has_task_skill_names(request) && skills_dir.starts_with(&task_dir) {
        if skills_dir.exists() {
            fs::remove_dir_all(&skills_dir).map_err(|error| {
                format!(
                    "failed to reset Claude task skills dir {}: {error}",
                    skills_dir.display()
                )
            })?;
        }
        fs::create_dir_all(&skills_dir).map_err(|error| {
            format!(
                "failed to create Claude task skills dir {}: {error}",
                skills_dir.display()
            )
        })?;
    }
    let aliases = deploy_skill_selection(
        request,
        &skills_dir,
        cloud_roles.as_ref().filter(|_| shared_role_skills),
    )
    .await?;
    spec = bind_claude_roles(
        spec,
        request,
        &config_dir,
        &aliases,
        cloud_roles.as_ref().map(|plan| &plan.native),
    )?;

    let global_mcps = if request.project_group_execution()
        || super::instance_home::request_home(request).is_some()
    {
        BTreeMap::new()
    } else {
        load_global_mcp_records().unwrap_or_else(|_| {
            mcp_environment::log_server_unavailable(request, "global_mcps", "registry");
            BTreeMap::new()
        })
    };
    log_runtime_event(
        request,
        "claude mcp input summary",
        vec![
            ("bot_mcp_headers", bot_mcp_headers_summary(request)),
            (
                "top_level_mcp_headers",
                mcp_headers_summary_from_value(&Value::Array(request.mcp_servers.clone())),
            ),
            (
                "global_mcp_headers",
                global_mcp_headers_summary(&global_mcps),
            ),
        ],
    );
    if crate::task_runtime::mcp_http::ensure_space_mcp_http_endpoint()
        .await
        .is_err()
    {
        mcp_environment::log_server_unavailable(request, "wework_space", "endpoint");
    }
    let (prepared_spec, requires_role_exclusions) = claude_mcp::prepare(
        &config_dir,
        request,
        &global_mcps,
        spec,
        cloud_roles.map(|plan| plan.member_mcps),
    )?;
    spec = prepared_spec;
    if requires_role_exclusions {
        claude_mcp::validate_role_runtime(spec.program()).await?;
    }
    log_runtime_event(
        request,
        "claude mcp config prepared",
        vec![(
            "mcp_config",
            config_dir.join("mcp.json").display().to_string(),
        )],
    );

    Ok(spec)
}

pub(super) fn managed_mcp_configs_for_shell(
    request: &ExecutionRequest,
    expose_space_transport: bool,
) -> Result<BTreeMap<&'static str, crate::task_runtime::mcp::SpaceMcpClientConfig>, String> {
    crate::task_runtime::mcp::has_bound_issue_context(request)?;
    let independent_issue = request
        .extra
        .get("origin")
        .is_some_and(crate::task_runtime::mcp::is_independent_issue_origin);
    let mut configs = BTreeMap::new();
    for (name, result) in [
        (
            crate::workbench_control::SERVER_NAME,
            crate::task_runtime::mcp::control_mcp_client_config(request),
        ),
        (
            crate::task_runtime::mcp::NOTIFICATIONS_MCP_SERVER_NAME,
            crate::task_runtime::mcp::notifications_mcp_client_config(request),
        ),
        (
            crate::task_runtime::mcp::STAND_IN_MCP_SERVER_NAME,
            crate::task_runtime::mcp::stand_in_mcp_client_config(request),
        ),
        (
            crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME,
            if independent_issue || !expose_space_transport {
                Ok(None)
            } else {
                crate::task_runtime::mcp::space_mcp_client_config(request).map(Some)
            },
        ),
    ] {
        match result {
            Ok(Some(config)) => {
                configs.insert(name, config);
            }
            Ok(None) => {}
            Err(_) => mcp_environment::log_server_unavailable(request, name, "registration"),
        }
    }
    Ok(configs)
}

fn inject_managed_wework_mcps(
    request: &ExecutionRequest,
    mcp_servers: &mut BTreeMap<String, Value>,
) -> Result<(), String> {
    for name in [
        crate::workbench_control::SERVER_NAME,
        crate::task_runtime::mcp::NOTIFICATIONS_MCP_SERVER_NAME,
        crate::task_runtime::mcp::STAND_IN_MCP_SERVER_NAME,
        crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME,
    ] {
        mcp_servers.remove(name);
    }
    for (name, config) in managed_mcp_configs_for_shell(
        request,
        !crate::task_runtime::mcp::native_project_manager(request)?,
    )? {
        let timeout = if name == crate::workbench_control::SERVER_NAME {
            crate::workbench_control::read_budget::TOOL_TIMEOUT_SECONDS
        } else {
            crate::task_runtime::mcp::SPACE_MCP_TOOL_TIMEOUT_SECONDS
        };
        mcp_servers.insert(
            name.to_owned(),
            json!({
                "type": "http", "url": config.url, "headers": config.headers,
                "timeout": timeout * 1000,
            }),
        );
    }
    Ok(())
}

/// Returns whether any optional MCP was skipped, for the execution's user hint.
pub fn configure_request_mcps(
    request: &ExecutionRequest,
    thread_config: &mut Map<String, Value>,
) -> Result<bool, String> {
    let team = wegent_execution_contracts::is_coordinate_team(request)
        && request.bot.as_array().is_some_and(|bots| bots.len() > 1);
    if let Some(home) = super::instance_home::request_home(request)
        .filter(|_| !team && !request.project_group_execution())
    {
        return codex_mcp::prepare(&home, request, thread_config);
    }
    let mut mcp_servers = collect_request_mcp_servers(request)?;
    let configured_count = mcp_servers.len();
    configure_codex_mcp_servers(&mut mcp_servers, request, thread_config)?;
    let server_names = mcp_servers.keys().cloned().collect::<Vec<_>>().join(",");
    let stdio_count = mcp_servers
        .values()
        .filter(|server| {
            server.get("type").and_then(Value::as_str) == Some("stdio")
                || server.get("command").is_some()
        })
        .count();
    let mut fields = task_fields(&request.task_id, &request.subtask_id);
    fields.extend([
        ("server_count", mcp_servers.len().to_string()),
        ("server_names", server_names),
        ("stdio_count", stdio_count.to_string()),
        (
            "backend_url_present",
            request
                .backend_url
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty())
                .to_string(),
        ),
        (
            "auth_token_present",
            request
                .auth_token
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty())
                .to_string(),
        ),
    ]);
    log_executor_event("codex MCP request config compiled", &fields);
    Ok(configured_count != mcp_servers.len())
}

async fn deploy_request_skills(
    request: &ExecutionRequest,
    skills_dir: &Path,
) -> Result<(), String> {
    deploy_skill_selection(request, skills_dir, None)
        .await
        .map(|_| ())
}

async fn deploy_skill_selection(
    request: &ExecutionRequest,
    skills_dir: &Path,
    roles: Option<&CoordinateRolePlan<'_>>,
) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {
    let required_skills = required_skill_names(request);
    let Some(primary_bot) = primary_bot(request) else {
        return required_skills
            .is_empty()
            .then(BTreeMap::new)
            .ok_or_else(|| "required Skills cannot be deployed without a bot".to_owned());
    };
    let plan = build_skill_deployment_plan(
        primary_bot,
        request,
        SkillDeploymentOptions {
            skills_dir: skills_dir.to_owned(),
            clear_cache: is_docker_mode(),
            skip_existing: false,
        },
    );
    if plan.is_none() && !required_skills.is_empty() {
        return Err(format!(
            "required Skills are missing from the deployment plan: {}",
            required_skills.join(", ")
        ));
    }
    let home_skills = super::instance_home::request_home(request)
        .and_then(|_| skills_dir.parent())
        .map(HomeSkillsStage::prepare)
        .transpose()?;
    let staged_dir = home_skills.as_ref().map(HomeSkillsStage::skills_dir);
    let deployment_dir = staged_dir.as_deref().unwrap_or(skills_dir);
    if let Some(mut plan) = plan {
        if let Some(home_skills) = &home_skills {
            home_skills.reuse(&plan.skills)?;
            plan.skills_dir = deployment_dir.to_owned();
        }
        let report = deploy_skills(&plan, &request_api_base_url(request)).await?;
        let missing_required = missing_required_skills(&required_skills, &plan, &report);
        if !missing_required.is_empty() {
            return Err(required_skill_failure_message(&missing_required, &report));
        }
    }
    let aliases = match roles {
        Some(roles) => {
            fs::create_dir_all(deployment_dir).map_err(|error| error.to_string())?;
            deploy_shared_role_skills(request, deployment_dir, roles).await?
        }
        None => BTreeMap::new(),
    };
    if let Some(home_skills) = home_skills {
        home_skills.activate()?;
    }
    Ok(aliases)
}

// Resolve the authorized Bot's exact references in the Team context.
async fn deploy_bot_skills(
    request: &ExecutionRequest,
    bot: &Value,
    directory: &Path,
    allow_cached_bot_skills: bool,
) -> Result<Option<(SkillDeploymentPlan, SkillDeploymentReport)>, String> {
    let member = ExecutionRequest {
        task_id: request.task_id.clone(),
        team_namespace: request.team_namespace.clone(),
        auth_token: request.auth_token.clone(),
        skill_identity_token: request.skill_identity_token.clone(),
        ..Default::default()
    };
    let options = SkillDeploymentOptions {
        skills_dir: directory.to_owned(),
        clear_cache: false,
        skip_existing: false,
    };
    let plan = if allow_cached_bot_skills {
        build_cached_bot_skill_plan(bot, &member, options)
    } else {
        build_skill_deployment_plan(bot, &member, options)
    };
    let Some(plan) = plan else {
        return Ok(None);
    };
    let report = deploy_skill_plan(
        &plan,
        &request_api_base_url(request),
        allow_cached_bot_skills,
    )
    .await?;
    Ok(Some((plan, report)))
}

async fn deploy_shared_role_skills(
    request: &ExecutionRequest,
    skills_dir: &Path,
    roles: &CoordinateRolePlan<'_>,
) -> Result<BTreeMap<String, BTreeMap<String, String>>, String> {
    use sha2::{Digest, Sha256};

    let mut aliases = BTreeMap::new();
    for bot in request.bot.as_array().into_iter().flatten().skip(1) {
        let role = native_role_name(bot);
        if !roles.native.contains_key(&role) || !nonempty_grant(bot.get("skills")) {
            continue;
        }
        let stage = tempfile::tempdir_in(skills_dir).map_err(|error| error.to_string())?;
        let Some((plan, report)) = deploy_bot_skills(request, bot, stage.path(), false).await?
        else {
            return Err(format!(
                "Missing shared Skill download credentials for member {role}"
            ));
        };
        let unavailable = missing_required_skills(&plan.skills, &plan, &report);
        if !unavailable.is_empty() {
            return Err(format!(
                "Member {role}: {}",
                required_skill_failure_message(&unavailable, &report)
            ));
        }
        let mut names = BTreeMap::new();
        for name in &plan.skills {
            let input = json!([
                role,
                name,
                plan.resolved_skill_map.get(name).map(|reference| (
                    reference.skill_id,
                    &reference.namespace,
                    &reference.content_hash,
                ))
            ]);
            let digest = format!("{:x}", Sha256::digest(input.to_string().as_bytes()));
            let alias = format!("wegent-role-{}", &digest[..24]);
            let source = stage.path().join(name);
            let target = skills_dir.join(&alias);
            if source.is_symlink() {
                crate::services::workbench::link_package(&source, &target)?;
            } else {
                fs::rename(source, target)
                    .map_err(|_| format!("Cannot publish shared Skill {name} for member {role}"))?;
            }
            names.insert(name.clone(), alias);
        }
        aliases.insert(role, names);
    }
    Ok(aliases)
}

fn member_skill_request(request: &ExecutionRequest) -> ExecutionRequest {
    ExecutionRequest {
        task_id: request.task_id.clone(),
        team_namespace: request.team_namespace.clone(),
        auth_token: request.auth_token.clone(),
        skill_identity_token: request.skill_identity_token.clone(),
        ..Default::default()
    }
}

fn clear_shared_role_skills(task_dir: &Path, exclusive: &BTreeSet<String>) -> Result<(), String> {
    let config_dir = task_dir.join(".claude");
    let skills_dir = config_dir.join("skills");
    for dir in [&config_dir, &skills_dir] {
        match fs::symlink_metadata(dir) {
            Ok(metadata) if metadata.is_dir() => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            _ => {
                return Err(
                    "The shared role Skill path must be a directory in the task workspace".into(),
                );
            }
        }
    }
    let mut manifest = if exclusive.is_empty() {
        BTreeMap::new()
    } else {
        read_skill_manifest(&skills_dir)?
    };
    let mut removed_manifest_entries = false;
    for entry in fs::read_dir(&skills_dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let generated = name
            .to_str()
            .and_then(|name| name.strip_prefix("wegent-role-"))
            .is_some_and(|suffix| {
                suffix.len() == 24 && suffix.bytes().all(|b| b.is_ascii_hexdigit())
            });
        if !generated
            && !name
                .to_str()
                .is_some_and(|name| exclusive.contains(name) && manifest.contains_key(name))
        {
            continue;
        }
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if file_type.is_dir() {
            fs::remove_dir_all(entry.path()).map_err(|e| e.to_string())?;
        } else {
            fs::remove_file(entry.path()).map_err(|e| e.to_string())?;
        }
        removed_manifest_entries |= name
            .to_str()
            .is_some_and(|name| manifest.remove(name).is_some());
    }
    if removed_manifest_entries {
        wegent_plugin_packages::skill_selection::write_skill_manifest(&skills_dir, &manifest)?;
    }
    Ok(())
}

pub async fn sync_skills_for_request(request: ExecutionRequest) -> Result<Value, String> {
    let required_skills = required_skill_names(&request);
    let Some(primary_bot) = primary_bot(&request) else {
        return required_skills
            .is_empty()
            .then(|| json!({"success": true, "skill_count": 0, "failed_skills": []}))
            .ok_or_else(|| "required Skills cannot be deployed without a bot".to_owned());
    };
    // Chat Shell executes skill scripts directly at the sandbox's legacy path.
    // Other requests only prewarm packages; native Agent Homes activate them later.
    let sandbox = request.task_type.as_deref() == Some("sandbox");
    let root = crate::services::workbench::workbench_root()?;
    let staging = if sandbox {
        None
    } else {
        let staging_root = root.join("shared").join("staging");
        fs::create_dir_all(&staging_root).map_err(|error| error.to_string())?;
        Some(tempfile::tempdir_in(&staging_root).map_err(|error| error.to_string())?)
    };
    let skills_dir = match &staging {
        Some(staging) => staging.path().join("skills"),
        None => dirs::home_dir()
            .ok_or_else(|| "Sandbox home directory is unavailable".to_owned())?
            .join(".claude")
            .join("skills"),
    };
    let mut fields = task_fields(&request.task_id, &request.subtask_id);
    fields.push((
        "mode",
        if sandbox {
            "sandbox_install"
        } else {
            "prewarm"
        }
        .to_owned(),
    ));
    fields.push(("skills_dir", skills_dir.display().to_string()));
    log_executor_event("skill sync destination resolved", &fields);
    let Some(plan) = build_skill_deployment_plan(
        primary_bot,
        &request,
        SkillDeploymentOptions {
            skills_dir,
            clear_cache: false,
            skip_existing: false,
        },
    ) else {
        return required_skills
            .is_empty()
            .then(|| json!({"success": true, "skill_count": 0, "failed_skills": []}))
            .ok_or_else(|| {
                format!(
                    "required Skills are missing from the deployment plan: {}",
                    required_skills.join(", ")
                )
            });
    };

    let api_base_url = request_api_base_url(&request);
    let report = deploy_skills(&plan, &api_base_url).await?;
    let missing_required = missing_required_skills(&required_skills, &plan, &report);
    if !missing_required.is_empty() {
        return Err(required_skill_failure_message(&missing_required, &report));
    }

    Ok(json!({
        "success": true,
        "skill_count": report.skill_count,
        "success_count": report.success_skills.len(),
        "success_skills": report.success_skills,
        "failed_skills": report.failed_skills,
        "failed_skill_reasons": report.failed_skill_reasons,
        "required_skills": required_skills,
        "skills_dir": if sandbox { plan.skills_dir } else { root.join("shared").join("skills") },
    }))
}

fn required_skill_names(request: &ExecutionRequest) -> Vec<String> {
    let mut names = BTreeSet::new();
    for key in ["required_skills", "preload_skills"] {
        if let Some(values) = request.extra.get(key).and_then(Value::as_array) {
            names.extend(
                values
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(ToOwned::to_owned),
            );
        }
    }
    names.into_iter().collect()
}

fn missing_required_skills(
    required_skills: &[String],
    plan: &SkillDeploymentPlan,
    report: &SkillDeploymentReport,
) -> Vec<String> {
    let planned = plan.skills.iter().collect::<BTreeSet<_>>();
    let failed = report.failed_skills.iter().collect::<BTreeSet<_>>();
    required_skills
        .iter()
        .filter(|skill| {
            !planned.contains(skill)
                || failed.contains(skill)
                || !plan.skills_dir.join(skill).join("SKILL.md").is_file()
        })
        .cloned()
        .collect()
}

fn required_skill_failure_message(
    missing_required: &[String],
    report: &SkillDeploymentReport,
) -> String {
    let details = missing_required
        .iter()
        .map(|skill| {
            report
                .failed_skill_reasons
                .get(skill)
                .map(|reason| format!("{skill} ({reason})"))
                .unwrap_or_else(|| skill.clone())
        })
        .collect::<Vec<_>>();
    format!("required Skill deployment failed: {}", details.join(", "))
}

struct AttachmentDownloadOutcome {
    success: Vec<AttachmentRecord>,
    failed: Vec<AttachmentRecord>,
}

fn prepared_success_attachments(attachments: &[AttachmentRecord]) -> Vec<AttachmentRecord> {
    attachments
        .iter()
        .filter(|attachment| {
            attachment
                .local_path
                .as_deref()
                .map(str::trim)
                .is_some_and(|value| !value.is_empty())
                && !attachment_failed_status(attachment)
        })
        .cloned()
        .collect()
}

fn prepared_failed_attachments(attachments: &[AttachmentRecord]) -> Vec<AttachmentRecord> {
    attachments
        .iter()
        .filter(|attachment| attachment_failed_status(attachment))
        .cloned()
        .collect()
}

fn pending_download_attachments(attachments: &[AttachmentRecord]) -> Vec<AttachmentRecord> {
    attachments
        .iter()
        .filter(|attachment| {
            attachment
                .local_path
                .as_deref()
                .map(str::trim)
                .map(|value| value.is_empty())
                .unwrap_or(true)
                && !attachment_failed_status(attachment)
        })
        .cloned()
        .collect()
}

fn attachment_failed_status(attachment: &AttachmentRecord) -> bool {
    attachment
        .error
        .as_deref()
        .is_some_and(|value| !value.is_empty())
        || attachment
            .status
            .as_deref()
            .is_some_and(|value| value.eq_ignore_ascii_case("failed"))
}

fn resolve_attachments_dir(
    request: &ExecutionRequest,
    attachments: &[AttachmentRecord],
    fallback_subtask_id: String,
) -> (PathBuf, &'static str) {
    let attachment_subtask_id = attachments
        .iter()
        .find_map(|attachment| attachment.subtask_id.clone())
        .unwrap_or(fallback_subtask_id);
    // Runtime-work turns carry their device task identity even when the cloud
    // device has no EXECUTOR_MODE environment override.
    let runtime_task_id = runtime_attachment_task_id(request);
    if runtime_task_id.is_some() || is_local_mode() {
        let task_id = runtime_task_id.unwrap_or(&request.task_id);
        return (
            device_runtime_attachment_dir(task_id, &attachment_subtask_id),
            "device_private",
        );
    }

    let (workspace, project_layout) = resolve_attachment_workspace(request);
    let attachments_dir = if project_layout {
        workspace
            .join(&request.task_id)
            .join(&attachment_subtask_id)
    } else {
        workspace
            .join(attachments_subdir_name(&request.task_id))
            .join(&attachment_subtask_id)
    };
    let storage_scope = if project_layout {
        "managed_project"
    } else {
        "managed_task"
    };
    (attachments_dir, storage_scope)
}

fn runtime_attachment_task_id(request: &ExecutionRequest) -> Option<&str> {
    request
        .extra
        .get("runtimeLocalTaskId")
        .or_else(|| request.extra.get("runtime_local_task_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn mark_attachments_failed(attachments: &[AttachmentRecord], error: &str) -> Vec<AttachmentRecord> {
    attachments
        .iter()
        .map(|attachment| {
            let mut failed = attachment.clone();
            failed.status = Some("failed".to_owned());
            failed.error = Some(error.to_owned());
            failed
        })
        .collect()
}

fn attachment_sync_response(
    task_id: &str,
    subtask_id: &str,
    success: &[AttachmentRecord],
    failed: &[AttachmentRecord],
) -> Value {
    let mut attachments = Vec::with_capacity(success.len() + failed.len());
    for attachment in success {
        attachments.push(attachment_sync_item(attachment, "success"));
    }
    for attachment in failed {
        attachments.push(attachment_sync_item(attachment, "failed"));
    }
    json!({
        "task_id": task_id,
        "subtask_id": subtask_id,
        "attachments": attachments,
        "success_count": success.len(),
        "failed_count": failed.len(),
    })
}

fn attachment_sync_item(attachment: &AttachmentRecord, status: &str) -> Value {
    let mut item = json!({
        "id": attachment.id,
        "status": status,
        "original_filename": attachment.original_filename,
    });
    let Some(object) = item.as_object_mut() else {
        return item;
    };
    if let Some(local_path) = attachment
        .local_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        object.insert(
            "local_path".to_owned(),
            Value::String(local_path.to_owned()),
        );
    }
    if let Some(error) = attachment
        .error
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        object.insert("error".to_owned(), Value::String(error.to_owned()));
    }
    if let Some(mime_type) = attachment.mime_type.clone() {
        object.insert("mime_type".to_owned(), Value::String(mime_type));
    }
    if let Some(file_size) = attachment.file_size {
        object.insert("file_size".to_owned(), Value::from(file_size));
    }
    if let Some(subtask_id) = &attachment.subtask_id {
        object.insert("subtask_id".to_owned(), Value::String(subtask_id.clone()));
    }
    item
}

async fn download_attachments(
    attachments: &[AttachmentRecord],
    attachments_dir: &Path,
    api_base_url: &str,
    auth_token: &str,
    task_id: &str,
    subtask_id: &str,
) -> AttachmentDownloadOutcome {
    if let Err(error) = fs::create_dir_all(attachments_dir) {
        let error = format!("failed to create attachment directory: {error}");
        log_executor_event(
            "attachment download directory create failed",
            &[
                ("task_id", task_id.to_owned()),
                ("subtask_id", subtask_id.to_owned()),
                ("target_dir", attachments_dir.display().to_string()),
                ("error", error.clone()),
            ],
        );
        return AttachmentDownloadOutcome {
            success: Vec::new(),
            failed: mark_attachments_failed(attachments, &error),
        };
    }
    let client = match backend_http_client() {
        Ok(client) => client,
        Err(error) => {
            log_executor_event(
                "attachment download client unavailable",
                &[
                    ("task_id", task_id.to_owned()),
                    ("subtask_id", subtask_id.to_owned()),
                    ("error", error.clone()),
                ],
            );
            return AttachmentDownloadOutcome {
                success: Vec::new(),
                failed: mark_attachments_failed(attachments, &error),
            };
        }
    };
    let mut success = Vec::new();
    let mut failed = Vec::new();
    let mut used_filenames = HashMap::new();
    for attachment in attachments {
        let filename =
            unique_attachment_filename(&attachment.original_filename, &mut used_filenames);
        log_executor_event(
            "attachment download item started",
            &[
                ("task_id", task_id.to_string()),
                ("subtask_id", subtask_id.to_string()),
                ("attachment_id", attachment.id.to_string()),
                ("filename", attachment.original_filename.clone()),
                ("target_dir", attachments_dir.display().to_string()),
                (
                    "api_base_url_present",
                    (!api_base_url.trim().is_empty()).to_string(),
                ),
            ],
        );
        match download_attachment(
            &client,
            attachment,
            attachments_dir,
            &filename,
            api_base_url,
            auth_token,
        )
        .await
        {
            Ok(local_path) => {
                let mut downloaded = attachment.clone();
                downloaded.status = Some("success".to_owned());
                downloaded.local_path = Some(local_path.display().to_string());
                downloaded.error = None;
                success.push(downloaded);
            }
            Err(error) => {
                log_executor_event(
                    "attachment download item failed",
                    &[
                        ("task_id", task_id.to_string()),
                        ("subtask_id", subtask_id.to_string()),
                        ("attachment_id", attachment.id.to_string()),
                        ("error", error.clone()),
                    ],
                );
                let mut failed_attachment = attachment.clone();
                failed_attachment.status = Some("failed".to_owned());
                failed_attachment.error = Some(error);
                failed.push(failed_attachment);
            }
        }
    }
    log_executor_event(
        "attachment download completed",
        &[
            ("task_id", task_id.to_string()),
            ("subtask_id", subtask_id.to_string()),
            ("success_count", success.len().to_string()),
            ("failed_count", failed.len().to_string()),
        ],
    );
    AttachmentDownloadOutcome { success, failed }
}

async fn download_attachment(
    client: &reqwest::Client,
    attachment: &AttachmentRecord,
    attachments_dir: &Path,
    filename: &str,
    api_base_url: &str,
    auth_token: &str,
) -> Result<PathBuf, String> {
    let url = api_url(
        api_base_url,
        &format!("/api/attachments/{}/executor-download", attachment.id),
    )?;
    let response = client
        .get(url)
        .bearer_auth(auth_token)
        .timeout(DOWNLOAD_TIMEOUT)
        .send()
        .await
        .map_err(|error| format!("Request error: {error}"))?;
    let status = response.status();
    if status != StatusCode::OK {
        let body_preview = response
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(200)
            .collect::<String>();
        return Err(format!("HTTP {status}; body={body_preview}"));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("Read error: {error}"))?;
    let path = attachments_dir.join(filename);
    fs::write(&path, bytes).map_err(|error| format!("IO error: {error}"))?;
    Ok(path)
}

fn unique_attachment_filename(filename: &str, used: &mut HashMap<String, usize>) -> String {
    let base = sanitize_filename(filename);
    let count = used.entry(base.clone()).or_insert(0);
    *count += 1;
    if *count == 1 {
        return base;
    }
    let path = Path::new(&base);
    let stem = path
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| base.clone());
    let extension = path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    format!("{stem}-{count}{extension}")
}

fn attachment_ids(attachments: &[AttachmentRecord]) -> String {
    attachments
        .iter()
        .map(|attachment| attachment.id.to_string())
        .collect::<Vec<_>>()
        .join(",")
}

async fn deploy_skills(
    plan: &SkillDeploymentPlan,
    api_base_url: &str,
) -> Result<SkillDeploymentReport, String> {
    deploy_skill_plan(plan, api_base_url, false).await
}

async fn deploy_skill_plan(
    plan: &SkillDeploymentPlan,
    api_base_url: &str,
    allow_cached_bot_skills: bool,
) -> Result<SkillDeploymentReport, String> {
    fs::create_dir_all(&plan.skills_dir).map_err(|error| {
        format!(
            "failed to create skills dir {}: {error}",
            plan.skills_dir.display()
        )
    })?;

    let client = backend_http_client()?;
    let mut results = stream::iter(plan.skills.iter().cloned())
        .map(|skill| {
            let client = &client;
            async move {
                if let Err(error) = validate_skill_name(&skill) {
                    return SkillDeploymentResult {
                        skill_name: skill,
                        success: false,
                        installed: None,
                        failure_reason: Some(error),
                    };
                }
                let target = plan.skills_dir.join(&skill);
                if let Some(source) = local_codex_skill_source(plan, &skill) {
                    return match stage_local_skill(&source, &target) {
                        Ok(()) => {
                            log_executor_event(
                                "local Codex Skill staged",
                                &[
                                    ("skill", skill.clone()),
                                    ("source", source.display().to_string()),
                                    ("target", target.display().to_string()),
                                ],
                            );
                            SkillDeploymentResult {
                                skill_name: skill,
                                success: true,
                                installed: None,
                                failure_reason: None,
                            }
                        }
                        Err(error) => SkillDeploymentResult {
                            skill_name: skill,
                            success: false,
                            installed: None,
                            failure_reason: Some(error),
                        },
                    };
                }
                let skill_ref = plan.resolved_skill_map.get(&skill);
                let cache_miss_reason =
                    match skill_cache_miss_reason(&plan.skills_dir, &skill, skill_ref) {
                        Ok(reason) => reason,
                        Err(error) => {
                            let reason = format!("Skill cache validation failed: {error}");
                            let mut fields = vec![("skill", skill.clone())];
                            fields.push(("reason", reason.clone()));
                            log_executor_event("skill cache validation failed", &fields);
                            return SkillDeploymentResult {
                                skill_name: skill,
                                success: false,
                                installed: None,
                                failure_reason: Some(reason),
                            };
                        }
                    };
                let Some(cache_miss_reason) = cache_miss_reason else {
                    return SkillDeploymentResult {
                        skill_name: skill.clone(),
                        success: true,
                        installed: None,
                        failure_reason: None,
                    };
                };
                let mut fields = vec![
                    ("skill", skill.clone()),
                    ("reason", cache_miss_reason),
                    ("target", target.display().to_string()),
                ];
                if let Some(skill_ref) = skill_ref {
                    fields.push(("skill_id", skill_ref.skill_id.to_string()));
                    fields.push(("namespace", skill_ref.namespace.clone()));
                    fields.push((
                        "expected_hash",
                        skill_ref.content_hash.clone().unwrap_or_default(),
                    ));
                }
                fields.push((
                    "installed_hash",
                    installed_skill_hash(&plan.skills_dir, &skill).unwrap_or_default(),
                ));
                log_executor_event("skill cache miss", &fields);
                if plan.clear_cache && target.exists() {
                    let _ = fs::remove_dir_all(&target);
                }
                match download_skill(
                    client,
                    plan,
                    &skill,
                    skill_ref,
                    api_base_url,
                    allow_cached_bot_skills,
                )
                .await
                {
                    Ok(result) => result,
                    Err(error) => {
                        let reason = safe_skill_deployment_reason(&error);
                        let mut fields = vec![("skill", skill.clone())];
                        fields.push(("reason", reason.clone()));
                        log_executor_event("skill deployment item skipped after error", &fields);
                        SkillDeploymentResult {
                            skill_name: skill,
                            success: false,
                            installed: None,
                            failure_reason: Some(reason),
                        }
                    }
                }
            }
        })
        .buffer_unordered(skill_download_concurrency())
        .collect::<Vec<_>>()
        .await;

    for result in &mut results {
        if let Some(installed) = result.installed.take() {
            publish_downloaded_skill(&plan.skills_dir, installed, allow_cached_bot_skills)?;
        }
    }
    let success_count = results.iter().filter(|result| result.success).count();
    let success_skills = results
        .iter()
        .filter(|result| result.success)
        .map(|result| result.skill_name.clone())
        .collect::<Vec<_>>();
    let failed_skills = results
        .iter()
        .filter(|result| !result.success)
        .map(|result| result.skill_name.clone())
        .collect::<Vec<_>>();
    let failed_skill_reasons = results
        .iter()
        .filter_map(|result| {
            result
                .failure_reason
                .as_ref()
                .map(|reason| (result.skill_name.clone(), reason.clone()))
        })
        .collect::<BTreeMap<_, _>>();
    log_executor_event(
        "skills deployed",
        &[
            ("skill_count", plan.skills.len().to_string()),
            ("success_count", success_count.to_string()),
            ("skills_dir", plan.skills_dir.display().to_string()),
        ],
    );
    Ok(SkillDeploymentReport {
        skill_count: plan.skills.len(),
        success_skills,
        failed_skills,
        failed_skill_reasons,
    })
}

fn local_codex_skill_source(plan: &SkillDeploymentPlan, skill_name: &str) -> Option<PathBuf> {
    (plan.skill_namespaces.get(skill_name).map(String::as_str) == Some("codex"))
        .then(|| {
            super::codex::wework_codex_home()
                .join("skills")
                .join(skill_name)
        })
        .filter(|source| source.join("SKILL.md").is_file())
}

fn stage_local_skill(source: &Path, target: &Path) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("Skill target has no parent: {}", target.display()))?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("failed to create Skill target directory: {error}"))?;
    let staging = tempfile::Builder::new()
        .prefix(".wegent-skill-stage-")
        .tempdir_in(parent)
        .map_err(|error| format!("failed to create Skill staging directory: {error}"))?;
    copy_skill_directory(source, staging.path())?;
    if target.exists() {
        fs::remove_dir_all(target)
            .map_err(|error| format!("failed to replace existing Skill: {error}"))?;
    }
    let staging_path = staging.keep();
    fs::rename(&staging_path, target).map_err(|error| {
        let _ = fs::remove_dir_all(&staging_path);
        format!("failed to activate staged Skill: {error}")
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SkillDeploymentReport {
    skill_count: usize,
    success_skills: Vec<String>,
    failed_skills: Vec<String>,
    failed_skill_reasons: BTreeMap<String, String>,
}

struct SkillDeploymentResult {
    skill_name: String,
    success: bool,
    installed: Option<DownloadedSkillRecord>,
    failure_reason: Option<String>,
}

struct DownloadedSkillRecord {
    skill_name: String,
    skill_id: i64,
    namespace: String,
    content_hash: Option<String>,
    staging: tempfile::TempDir,
}

#[cfg(test)]
fn should_download_skill(
    skills_dir: &Path,
    skill_name: &str,
    skill_ref: Option<&SkillRef>,
) -> Result<bool, String> {
    Ok(skill_cache_miss_reason(skills_dir, skill_name, skill_ref)?.is_some())
}

fn skill_cache_miss_reason(
    skills_dir: &Path,
    skill_name: &str,
    skill_ref: Option<&SkillRef>,
) -> Result<Option<String>, String> {
    if !skills_dir.join(skill_name).join("SKILL.md").is_file() {
        return Ok(Some("missing_skill_file".to_owned()));
    }
    let Some(skill_ref) = skill_ref else {
        return Ok(Some("missing_skill_ref".to_owned()));
    };
    let manifest = read_skill_manifest(skills_dir)?;
    let Some(installed) = manifest.get(skill_name) else {
        return Ok(Some("manifest_missing".to_owned()));
    };
    if installed.skill_id != skill_ref.skill_id || installed.namespace != skill_ref.namespace {
        return Ok(Some("identity_changed".to_owned()));
    }
    let Some(content_hash) = expected_hash(skill_ref.content_hash.as_deref()) else {
        return Ok(None);
    };
    if installed.content_hash.as_deref() == Some(content_hash.as_str()) {
        return Ok(None);
    }
    Ok(Some("content_hash_changed".to_owned()))
}

fn installed_skill_hash(skills_dir: &Path, skill_name: &str) -> Option<String> {
    read_skill_manifest(skills_dir).ok().and_then(|manifest| {
        manifest
            .get(skill_name)
            .and_then(|record| record.content_hash.clone())
    })
}

fn publish_downloaded_skill(
    skills_dir: &Path,
    installed: DownloadedSkillRecord,
    isolated_snapshot: bool,
) -> Result<(), String> {
    publish_archive(installed.staging, &installed.skill_name, skills_dir, || {
        // A turn owns this directory and never reuses its selection.
        if isolated_snapshot {
            return Ok(());
        }
        let target = skills_dir.join(&installed.skill_name);
        if target.is_symlink() {
            let source = fs::canonicalize(&target).map_err(|error| error.to_string())?;
            crate::services::workbench::link_package(&source, &target)?;
        }
        record_installed_skill(
            skills_dir,
            &installed.skill_name,
            installed.skill_id,
            &installed.namespace,
            installed.content_hash,
        )
    })
}

async fn download_skill(
    client: &reqwest::Client,
    plan: &SkillDeploymentPlan,
    skill_name: &str,
    skill_ref: Option<&SkillRef>,
    api_base_url: &str,
    allow_cached_bot_skills: bool,
) -> Result<SkillDeploymentResult, String> {
    if plan.auth_token.trim().is_empty() {
        if allow_cached_bot_skills {
            if let Some(reference) = skill_ref {
                if let Some(result) = stage_verified_cached_skill(
                    plan,
                    skill_name,
                    reference.skill_id,
                    &reference.namespace,
                    reference.content_hash.as_deref(),
                    allow_cached_bot_skills,
                )? {
                    return Ok(result);
                }
            }
        }
        return Err("backend authentication is required to download Skill".to_owned());
    }
    let Some((skill_id, namespace)) =
        resolve_skill(client, plan, skill_name, skill_ref, api_base_url).await?
    else {
        return Ok(SkillDeploymentResult {
            skill_name: skill_name.to_owned(),
            success: false,
            installed: None,
            failure_reason: Some("Skill reference could not be resolved".to_owned()),
        });
    };
    let mut path = format!("/api/v1/kinds/skills/{skill_id}/download?namespace={namespace}");
    if let Some(task_id) = &plan.task_id {
        path.push_str(&format!("&task_id={task_id}"));
    }
    let expected = expected_hash(skill_ref.and_then(|value| value.content_hash.as_deref()));
    if let Some(result) = stage_verified_cached_skill(
        plan,
        skill_name,
        skill_id,
        &namespace,
        expected.as_deref(),
        allow_cached_bot_skills,
    )? {
        return Ok(result);
    }
    let local_hash = installed_skill_hash(&plan.skills_dir, skill_name);
    let download = download_skill_archive_with_retry(
        client,
        &plan.auth_token,
        api_base_url,
        &path,
        local_hash.as_deref(),
    )
    .await?;
    match download {
        SkillArchiveResponse::NotModified => {
            if !plan.skills_dir.join(skill_name).join("SKILL.md").is_file() {
                return Err("Skill archive 304 has no installed content".to_owned());
            }
            Ok(SkillDeploymentResult {
                skill_name: skill_name.to_owned(),
                success: true,
                installed: None,
                failure_reason: None,
            })
        }
        SkillArchiveResponse::Archive {
            bytes,
            content_hash,
        } => {
            let root = crate::services::workbench::workbench_root()?;
            let package = crate::services::workbench::publish_skill_archive(
                &root,
                &bytes,
                expected.as_deref().or(content_hash.as_deref()),
            )
            .map_err(|error| {
                if error == "Package is missing its skill or plugin manifest" {
                    "downloaded Skill ZIP is missing required SKILL.md".to_owned()
                } else {
                    error
                }
            })?;
            stage_shared_skill(
                plan,
                skill_name,
                skill_id,
                namespace,
                package,
                allow_cached_bot_skills,
            )
        }
    }
}

fn stage_verified_cached_skill(
    plan: &SkillDeploymentPlan,
    skill_name: &str,
    skill_id: i64,
    namespace: &str,
    hash: Option<&str>,
    allow_cached_bot_skills: bool,
) -> Result<Option<SkillDeploymentResult>, String> {
    let Some(hash) = expected_hash(hash) else {
        return Ok(None);
    };
    let root = crate::services::workbench::workbench_root()?;
    let digest = hash
        .strip_prefix("sha256:")
        .unwrap_or(&hash)
        .to_ascii_lowercase();
    if skill_id <= 0
        || namespace.trim().is_empty()
        || digest.len() != 64
        || !digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Ok(None);
    }
    let cached = root.join("shared").join("skills").join(&digest);
    if !cached.exists() && !cached.is_symlink() {
        return Ok(None);
    }
    let package = crate::services::workbench::verify_published_package(
        &root,
        crate::services::workbench::PackageKind::Skill,
        &hash,
    )
    .map_err(|error| format!("Skill immutable cache integrity failure: {error}"))?;
    stage_shared_skill(
        plan,
        skill_name,
        skill_id,
        namespace.to_owned(),
        package,
        allow_cached_bot_skills,
    )
    .map(Some)
}

fn stage_shared_skill(
    plan: &SkillDeploymentPlan,
    skill_name: &str,
    skill_id: i64,
    namespace: String,
    package: crate::services::workbench::PublishedPackage,
    isolated_snapshot: bool,
) -> Result<SkillDeploymentResult, String> {
    let staging = tempfile::tempdir_in(&plan.skills_dir).map_err(|error| error.to_string())?;
    let staged = staging.path().join(skill_name);
    if isolated_snapshot {
        fs::create_dir(&staged).map_err(|error| error.to_string())?;
        copy_skill_directory(&package.path, &staged)?;
        if plan.auth_token.trim().is_empty() {
            crate::services::workbench::verify_skill_snapshot(
                &crate::services::workbench::workbench_root()?,
                &package.archive_hash,
                &staged,
            )?;
        }
    } else {
        crate::directory_link::create(&package.path, &staged).map_err(|error| error.to_string())?;
    }
    Ok(SkillDeploymentResult {
        skill_name: skill_name.to_owned(),
        success: true,
        failure_reason: None,
        installed: Some(DownloadedSkillRecord {
            skill_name: skill_name.to_owned(),
            skill_id,
            namespace,
            content_hash: Some(package.archive_hash),
            staging,
        }),
    })
}

fn safe_skill_deployment_reason(error: &str) -> String {
    if error == "downloaded Skill ZIP is missing required SKILL.md"
        || error.starts_with("downloaded Skill ZIP is missing required SKILL.md for skill ")
    {
        return "downloaded Skill ZIP is missing required SKILL.md".to_owned();
    }
    if let Some(status) = error.strip_prefix("backend download failed with HTTP ") {
        if let Some(code) = status
            .split_whitespace()
            .next()
            .filter(|value| value.chars().all(|character| character.is_ascii_digit()))
        {
            return format!("backend download failed with HTTP {code}");
        }
    }
    if error.starts_with("invalid ZIP for skill ") {
        return "downloaded Skill archive is not a valid ZIP".to_owned();
    }
    if error.starts_with("unsafe ZIP path for skill ") {
        return "downloaded Skill archive contains an unsafe path".to_owned();
    }
    if error.starts_with("backend download timed out") {
        return "backend download timed out".to_owned();
    }
    if error.starts_with("backend download connection failed") {
        return "backend download connection failed".to_owned();
    }
    if error.starts_with("backend download") {
        return "backend download request failed".to_owned();
    }
    if error.contains("ZIP entry") || error.contains("extract skill") {
        return "downloaded Skill archive extraction failed".to_owned();
    }
    "Skill deployment failed".to_owned()
}

#[derive(Debug)]
enum SkillArchiveResponse {
    NotModified,
    Archive {
        bytes: Vec<u8>,
        content_hash: Option<String>,
    },
}

/// Download a skill archive with bounded retries for transient failures.
///
/// Transient errors (timeouts, connection failures, aborted body reads) are
/// retried up to [`DOWNLOAD_ATTEMPTS`] times; each retry is logged with a
/// sanitized reason. Non-retryable errors fail immediately.
async fn download_skill_archive_with_retry(
    client: &reqwest::Client,
    auth_token: &str,
    api_base_url: &str,
    path: &str,
    local_hash: Option<&str>,
) -> Result<SkillArchiveResponse, String> {
    let mut last_error = String::new();
    for attempt in 1..=DOWNLOAD_ATTEMPTS {
        match get_skill_archive(
            client,
            auth_token,
            api_base_url,
            path,
            local_hash,
            DOWNLOAD_TIMEOUT,
        )
        .await
        {
            Ok(response) => return Ok(response),
            Err(error) if attempt < DOWNLOAD_ATTEMPTS => {
                if is_retryable_download_error(&error) {
                    log_executor_event(
                        "skill archive download retry",
                        &[
                            ("attempt", attempt.to_string()),
                            ("reason", safe_skill_deployment_reason(&error)),
                        ],
                    );
                    last_error = error;
                    continue;
                }
                return Err(error);
            }
            Err(error) => return Err(error),
        }
    }
    Err(last_error)
}

fn is_retryable_download_error(error: &str) -> bool {
    error.starts_with("backend download timed out")
        || error.starts_with("backend download connection failed")
        || error.starts_with("backend download request failed")
        || error.starts_with("backend download body read failed")
}

async fn get_skill_archive(
    client: &reqwest::Client,
    auth_token: &str,
    api_base_url: &str,
    path: &str,
    local_hash: Option<&str>,
    timeout: Duration,
) -> Result<SkillArchiveResponse, String> {
    let mut request = client
        .get(api_url(api_base_url, path)?)
        .bearer_auth(auth_token)
        .timeout(timeout);
    if let Some(local_hash) = local_hash.map(str::trim).filter(|value| !value.is_empty()) {
        request = request.header(IF_NONE_MATCH, quote_etag(local_hash));
    }
    let response = request.send().await.map_err(|error| {
        if error.is_timeout() {
            "backend download timed out".to_owned()
        } else if error.is_connect() {
            "backend download connection failed".to_owned()
        } else {
            "backend download request failed".to_owned()
        }
    })?;
    let etag = response
        .headers()
        .get(ETAG)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| expected_hash(Some(value)));
    if response.status() == StatusCode::NOT_MODIFIED {
        return Ok(SkillArchiveResponse::NotModified);
    }
    if response.status() != StatusCode::OK {
        return Err(format!(
            "backend download failed with HTTP {}",
            response.status()
        ));
    }
    let bytes = response
        .bytes()
        .await
        .map(|bytes| bytes.to_vec())
        .map_err(|_| "backend download body read failed".to_owned())?;
    let content_hash = etag;
    Ok(SkillArchiveResponse::Archive {
        bytes,
        content_hash,
    })
}

fn quote_etag(value: &str) -> String {
    let trimmed = value.trim().trim_matches('"');
    format!("\"{trimmed}\"")
}

pub(super) async fn resolve_skill(
    client: &reqwest::Client,
    plan: &SkillDeploymentPlan,
    skill_name: &str,
    skill_ref: Option<&SkillRef>,
    api_base_url: &str,
) -> Result<Option<(i64, String)>, String> {
    if let Some(skill_ref) = skill_ref {
        return Ok(Some((skill_ref.skill_id, skill_ref.namespace.clone())));
    }

    let mut path = format!(
        "/api/v1/kinds/skills?name={skill_name}&namespace={}",
        plan.skill_namespaces
            .get(skill_name)
            .map(String::as_str)
            .unwrap_or(&plan.team_namespace)
    );
    if let Some(task_id) = &plan.task_id {
        path.push_str(&format!("&task_id={task_id}"));
    }
    let value = get_json(client, &plan.auth_token, api_base_url, &path, QUERY_TIMEOUT).await?;
    let Some(item) = value
        .get("items")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
    else {
        return Ok(None);
    };
    let Some(skill_id) = value_i64(item.pointer("/metadata/labels/id")) else {
        return Ok(None);
    };
    let namespace = item
        .pointer("/metadata/namespace")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_owned();
    Ok(Some((skill_id, namespace)))
}

async fn get_json(
    client: &reqwest::Client,
    auth_token: &str,
    api_base_url: &str,
    path: &str,
    timeout: Duration,
) -> Result<Value, String> {
    let response = client
        .get(api_url(api_base_url, path)?)
        .bearer_auth(auth_token)
        .timeout(timeout)
        .send()
        .await
        .map_err(|error| format!("backend request failed: {error}"))?;
    if response.status() != StatusCode::OK {
        return Err(format!(
            "backend request failed with HTTP {}",
            response.status()
        ));
    }
    response
        .json::<Value>()
        .await
        .map_err(|error| format!("backend response JSON parse failed: {error}"))
}

fn bind_claude_roles(
    mut spec: CommandSpec,
    request: &ExecutionRequest,
    config_dir: &Path,
    skill_aliases: &BTreeMap<String, BTreeMap<String, String>>,
    cloud_roles: Option<&BTreeMap<String, NativeRole<'_>>>,
) -> Result<CommandSpec, String> {
    // Older executors put Team roles in the account-wide config directory.
    // Retire only the directory marked as generated by Wegent.
    let legacy_agents = config_dir.join("agents");
    if legacy_agents.join(".wegent-managed").is_file() {
        let retired = tempfile::tempdir_in(config_dir).map_err(|e| e.to_string())?;
        match fs::rename(&legacy_agents, retired.path().join("agents")) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    if crate::task_runtime::mcp::native_project_manager(request)? {
        return Ok(spec);
    }
    let local_roles;
    let roles = match cloud_roles {
        Some(roles) => roles,
        None => {
            local_roles = coordinate_roles(request, "ClaudeCode")?;
            &local_roles
        }
    };
    if !roles.is_empty() {
        let mut definitions = serde_json::to_value(roles).map_err(|e| e.to_string())?;
        for (role, aliases) in skill_aliases {
            if let Some(skills) = definitions[role]
                .get_mut("skills")
                .and_then(Value::as_array_mut)
            {
                for skill in skills {
                    if let Some(alias) = skill.as_str().and_then(|name| aliases.get(name)) {
                        *skill = json!(alias);
                    }
                }
            }
            if let Some(prompt) = definitions[role]["prompt"].as_str() {
                let aliases = aliases
                    .iter()
                    .map(|(name, alias)| format!("{name} = {alias}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                definitions[role]["prompt"] =
                    json!(format!("{prompt}\n\nYour team Skill names: {aliases}"));
            }
        }
        spec = spec.arg("--agents").arg(definitions.to_string());
    }
    Ok(spec)
}

#[derive(serde::Serialize)]
pub(super) struct NativeRole<'a> {
    pub description: String,
    pub prompt: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<&'a str>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<&'a str>,
}

pub(super) fn coordinate_roles<'a>(
    request: &'a ExecutionRequest,
    shell: &str,
) -> Result<BTreeMap<String, NativeRole<'a>>, String> {
    Ok(plan_coordinate_roles(request, shell, false)?.native)
}

#[derive(Default)]
pub(super) struct CoordinateRolePlan<'a> {
    pub native: BTreeMap<String, NativeRole<'a>>,
    pub warnings: BTreeMap<String, String>,
    pub member_mcps: BTreeMap<String, BTreeMap<String, Value>>,
}

pub(super) fn cloud_coordinate_roles(
    request: &ExecutionRequest,
) -> Result<Option<CoordinateRolePlan<'_>>, String> {
    cloud_coordinate_enabled(request)?
        .then(|| cloud_coordinate_plan(request))
        .transpose()
}

pub(super) fn cloud_coordinate_enabled(request: &ExecutionRequest) -> Result<bool, String> {
    Ok(
        std::env::var("EXECUTOR_MODE").is_ok_and(|mode| mode.eq_ignore_ascii_case("docker"))
            && wegent_execution_contracts::is_coordinate_team(request)
            && request.bot.as_array().is_some_and(|bots| bots.len() > 1)
            && !crate::task_runtime::mcp::has_manager_grant(request)?
            && !request.project_group_execution(),
    )
}

pub(super) fn cloud_coordinate_plan(
    request: &ExecutionRequest,
) -> Result<CoordinateRolePlan<'_>, String> {
    plan_coordinate_roles(request, "ClaudeCode", true)
}

fn plan_coordinate_roles<'a>(
    request: &'a ExecutionRequest,
    shell: &str,
    cloud_native: bool,
) -> Result<CoordinateRolePlan<'a>, String> {
    validate_coordinate_grant_source(request)?;
    let mut roles = CoordinateRolePlan::default();
    if !wegent_execution_contracts::is_coordinate_team(request) {
        return Ok(roles);
    }
    let Some((leader, members)) = request.bot.as_array().and_then(|bots| bots.split_first()) else {
        return Ok(roles);
    };
    let project_manager = crate::task_runtime::mcp::native_project_manager(request)?;
    if !members.is_empty()
        && crate::task_runtime::mcp::has_manager_grant(request)?
        && !project_manager
    {
        return Err("Native subagents cannot isolate the Issue manager grant".into());
    }
    let shared_codex = shell == "Codex" && codex_coordinate::enabled(request)?;
    let mut member_request = cloud_native.then(|| claude_mcp::cloud_member_request(request));
    let exclusive_mcps = if cloud_native {
        super::coordinate_dispatch::exclusive_resources(request)
    } else {
        BTreeSet::new()
    };
    for bot in members {
        if bot
            .get("shell_type")
            .and_then(Value::as_str)
            .is_some_and(|kind| !kind.eq_ignore_ascii_case(shell))
        {
            return Err(format!("{shell} native subagents require {shell} Bots"));
        }
        let name = native_role_name(bot);
        if roles.native.contains_key(&name) {
            return Err(format!("Duplicate native subagent name: {name}"));
        }
        let skills = role_preload_skills(bot);
        // Keep comparing grants for native paths without role-specific Skills
        // or an explicitly shared Team MCP table.
        let tools = if shell == "ClaudeCode"
            && project_manager
            && bot["capability_mode"] != "follow_device"
            && !["plugins", "skills", "skill_refs"]
                .iter()
                .any(|field| nonempty_grant(bot.get(*field)))
        {
            Some(Vec::new()) // Filled from role-owned MCP registrations on native stdin.
        } else {
            match native_role_tools(leader, bot, shell, cloud_native, shared_codex) {
                Ok(_tools) if cloud_native => None,
                Ok(tools) => tools,
                Err(error) if cloud_native => {
                    roles.warnings.insert(name.clone(), error);
                    None
                }
                Err(error) => return Err(error),
            }
        };
        if let Some(member_request) = &mut member_request {
            member_request.bot = json!([bot]);
            let (servers, unavailable) =
                claude_mcp::cloud_member_servers(member_request, &exclusive_mcps);
            roles.member_mcps.insert(name.clone(), servers);
            if !unavailable.is_empty() {
                let warning = format!(
                    "MCP servers omitted because their configuration could not be enforced ({})",
                    unavailable.join(", ")
                );
                roles
                    .warnings
                    .entry(name.clone())
                    .and_modify(|reason| {
                        reason.push_str(". ");
                        reason.push_str(&warning);
                    })
                    .or_insert(warning);
            }
        }
        let role = NativeRole {
            tools,
            skills,
            description: ["description", "name"]
                .iter()
                .filter_map(|field| bot.get(*field).and_then(Value::as_str))
                .find(|text| !text.trim().is_empty())
                .unwrap_or(&name)
                .to_owned(),
            prompt: bot
                .get("system_prompt")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            model: bot
                .pointer("/agent_config/env/model_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        };
        roles.native.insert(name, role);
    }
    Ok(roles)
}

const BOT_GRANT_FIELDS: &[&str] = &[
    "mcp_servers",
    "mcpServers",
    "plugins",
    "skills",
    "preload_skills",
    "skill_refs",
];

fn role_preload_skills(bot: &Value) -> Option<Vec<&str>> {
    let preloads = bot["preload_skills"].as_array()?;
    let granted = bot["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<BTreeSet<_>>();
    // Older Bot updates could remove a Skill while retaining its preload.
    // A preload only selects context from this Bot's current Skill grants.
    let skills = preloads
        .iter()
        .filter_map(Value::as_str)
        .filter(|name| granted.contains(name))
        .collect::<Vec<_>>();
    (!skills.is_empty()).then_some(skills)
}

fn nonempty_grant(value: Option<&Value>) -> bool {
    value.is_some_and(|value| match value {
        Value::Array(entries) => !entries.is_empty(),
        Value::Object(entries) => !entries.is_empty(),
        Value::Null => false,
        _ => true,
    })
}

/// Old dispatches placed the union in the leader, sometimes also clearing
/// members. The original owner cannot be reconstructed from that payload.
pub(super) fn validate_coordinate_grant_source(request: &ExecutionRequest) -> Result<(), String> {
    let Some(leader) = request
        .bot
        .as_array()
        .filter(|bots| bots.len() > 1)
        .map(|bots| &bots[0])
    else {
        return Ok(());
    };
    if wegent_execution_contracts::is_coordinate_team(request)
        && leader["native_capability_scope"] != "bot"
        && BOT_GRANT_FIELDS
            .iter()
            .any(|key| nonempty_grant(leader.get(key)))
    {
        return Err("Recompile this Team request to obtain current per-Bot tool grants".into());
    }
    Ok(())
}

/// A Claude role with no Bot-specific capabilities can run without exposing
/// any tool from the privileged parent. Codex has no corresponding boundary.
fn native_role_tools(
    leader: &Value,
    bot: &Value,
    shell: &str,
    shared_skills: bool,
    shared_codex: bool,
) -> Result<Option<Vec<String>>, String> {
    let differing_field = BOT_GRANT_FIELDS.iter().copied().find(|key| {
        // Cloud Claude roles bind shared Skills and ordinary MCPs separately.
        if *key == "preload_skills"
            || ((shared_skills || shared_codex)
                && matches!(*key, "skills" | "skill_refs" | "mcpServers" | "mcp_servers"))
        {
            return false;
        }
        let parent = leader.get(key);
        let member = bot.get(key);
        (nonempty_grant(parent) || nonempty_grant(member)) && parent != member
    });
    if differing_field.is_none() && leader["capability_mode"] == bot["capability_mode"] {
        return Ok(None);
    }
    if shell == "ClaudeCode"
        && bot["capability_mode"] != "follow_device"
        && BOT_GRANT_FIELDS
            .iter()
            .filter(|key| **key != "preload_skills")
            .all(|key| !nonempty_grant(bot.get(key)))
    {
        return Ok(Some(Vec::new()));
    }
    let member = native_role_name(bot);
    let field = differing_field.unwrap_or("capability_mode");
    Err(format!(
        "{shell} native subagents cannot isolate distinct Bot tool grants (member: {member}, field: {field})"
    ))
}

fn prepare_project_custom_instructions(project_path: &Path) {
    let custom_rules = load_custom_instruction_files(project_path);
    if !custom_rules.is_empty() {
        let claudecode_dir = project_path.join(".claudecode");
        if fs::create_dir_all(&claudecode_dir).is_ok() {
            for (relative_path, content) in custom_rules {
                let Some(file_name) = relative_path.file_name() else {
                    continue;
                };
                let _ = fs::write(claudecode_dir.join(file_name), content);
            }
            add_to_git_exclude(project_path, ".claudecode/");
        }
    }
    setup_claude_md_symlink(project_path);
}

fn attachment_records(request: &ExecutionRequest) -> Vec<AttachmentRecord> {
    request
        .extra
        .get("attachments")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(attachment_record)
        .collect()
}

fn attachment_record(value: &Value) -> Option<AttachmentRecord> {
    Some(AttachmentRecord {
        id: value_i64(value.get("id"))?,
        original_filename: value
            .get("original_filename")
            .or_else(|| value.get("originalFilename"))
            .or_else(|| value.get("filename"))
            .or_else(|| value.get("name"))
            .and_then(|value| value_string(Some(value)))
            .unwrap_or_else(|| "attachment".to_owned()),
        status: value
            .get("status")
            .and_then(|value| value_string(Some(value))),
        local_path: value
            .get("local_path")
            .or_else(|| value.get("localPath"))
            .and_then(|value| value_string(Some(value))),
        file_size: value
            .get("file_size")
            .or_else(|| value.get("fileSize"))
            .and_then(|value| value_u64(Some(value))),
        mime_type: value
            .get("mime_type")
            .or_else(|| value.get("mimeType"))
            .and_then(|value| value_string(Some(value))),
        subtask_id: value
            .get("subtask_id")
            .or_else(|| value.get("subtaskId"))
            .and_then(value_id_string),
        error: value
            .get("error")
            .and_then(|value| value_string(Some(value))),
    })
}

fn resolve_attachment_workspace(request: &ExecutionRequest) -> (PathBuf, bool) {
    if let Some(project_workspace) = project_workspace_path(request) {
        return (project_workspace.join(".wegent").join("attachments"), true);
    }
    (workspace_root().join(&request.task_id), false)
}

fn project_workspace_path(request: &ExecutionRequest) -> Option<PathBuf> {
    if let Some(path) = request
        .project_workspace_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let path = PathBuf::from(path);
        if path.is_absolute() {
            return Some(path);
        }
        return Some(workspace_root().join(path));
    }

    let project_id = crate::local::capabilities::get_project_id(request);
    if project_id.is_empty() {
        return None;
    }
    let git_url = request.git_url()?;
    let repo_name = repo_name_from_url(&git_url)?;
    Some(
        workspace_root()
            .join("projects")
            .join(project_id)
            .join(repo_name.replace(['/', '\\'], "_")),
    )
}

fn repo_name_from_url(git_url: &str) -> Option<String> {
    git_url
        .trim()
        .trim_end_matches(".git")
        .rsplit(['/', ':'])
        .next()
        .map(str::to_owned)
        .filter(|value| !value.is_empty())
}

fn attachment_subtask_id(attachments: &[AttachmentRecord], request: &ExecutionRequest) -> String {
    attachments
        .iter()
        .find_map(|attachment| attachment.subtask_id.clone())
        .or_else(|| {
            request
                .extra
                .get("user_subtask_id")
                .or_else(|| request.extra.get("userSubtaskId"))
                .and_then(value_id_string)
        })
        .unwrap_or_else(|| request.subtask_id.clone())
}

fn attachments_subdir_name(task_id: &str) -> String {
    let raw = format!("{task_id}:executor:attachments");
    if cfg!(windows) {
        raw.replace(':', "_")
    } else {
        raw
    }
}

fn sanitize_filename(filename: &str) -> String {
    let basename = filename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(filename)
        .replace(['\n', '\r'], "")
        .replace(['/', '\\'], "_");
    if basename.is_empty() {
        "document".to_owned()
    } else {
        basename
    }
}

fn load_custom_instruction_files(project_path: &Path) -> Vec<(PathBuf, String)> {
    custom_instruction_file_names()
        .into_iter()
        .filter_map(|relative| {
            safe_relative_path(&relative).and_then(|relative_path| {
                fs::read_to_string(project_path.join(&relative_path))
                    .ok()
                    .map(|content| (relative_path, content))
            })
        })
        .collect()
}

fn custom_instruction_file_names() -> Vec<String> {
    env::var("CUSTOM_INSTRUCTION_FILES")
        .unwrap_or_else(|_| ".cursorrules,.windsurfrules".to_owned())
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn safe_relative_path(value: &str) -> Option<PathBuf> {
    let path = Path::new(value);
    if path.is_absolute() {
        return None;
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    (!normalized.as_os_str().is_empty()).then_some(normalized)
}

fn setup_claude_md_symlink(project_path: &Path) {
    let Some(agents_file) = ["AGENTS.md", "Agents.md", "agents.md"]
        .iter()
        .find(|name| project_path.join(name).exists())
    else {
        return;
    };
    let claude_md = project_path.join("CLAUDE.md");
    if claude_md.exists() {
        if !is_symlink(&claude_md) {
            return;
        }
        let _ = fs::remove_file(&claude_md);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        if symlink(agents_file, &claude_md).is_ok() {
            add_to_git_exclude(project_path, "CLAUDE.md");
        }
    }
    #[cfg(not(unix))]
    {
        if fs::copy(project_path.join(agents_file), &claude_md).is_ok() {
            add_to_git_exclude(project_path, "CLAUDE.md");
        }
    }
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(false)
}

fn add_to_git_exclude(project_path: &Path, pattern: &str) {
    let git_dir = project_path.join(".git");
    if !git_dir.exists() {
        return;
    }
    let info_dir = git_dir.join("info");
    if fs::create_dir_all(&info_dir).is_err() {
        return;
    }
    let exclude_path = info_dir.join("exclude");
    let mut content = fs::read_to_string(&exclude_path).unwrap_or_default();
    if content.lines().any(|line| line.trim() == pattern) {
        return;
    }
    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    content.push_str(pattern);
    content.push('\n');
    let _ = fs::write(exclude_path, content);
}

pub(super) fn native_role_name(bot: &Value) -> String {
    let raw_name = bot
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("unnamed")
        .trim();
    let bot_id = value_i64(bot.get("id"));
    let mut name = raw_name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' {
                character.to_ascii_lowercase()
            } else if character == '_' || character.is_whitespace() {
                '-'
            } else {
                '\0'
            }
        })
        .filter(|character| *character != '\0')
        .collect::<String>()
        .trim_matches('-')
        .to_owned();
    if name.is_empty() {
        name = "unnamed".to_owned();
    }
    if let Some(bot_id) = bot_id {
        name.push_str(&format!("-{bot_id}"));
    }
    name
}

fn write_claude_user_config(config_dir: &Path) {
    let user_config = json!({
        "numStartups": 2,
        "installMethod": "unknown",
        "autoUpdates": true,
        "sonnet45MigrationComplete": true,
        "hasCompletedOnboarding": true,
        "bypassPermissionsModeAccepted": true,
        "isQualifiedForDataSharing": false,
    });
    let _ = write_json_file(&config_dir.join("claude.json"), &user_config);

    let runtime_config_path = config_dir.join(".claude.json");
    if !runtime_config_path.exists() {
        let runtime_config = json!({
            "firstStartTime": chrono::Utc::now()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "opusProMigrationComplete": true,
            "sonnet1m45MigrationComplete": true,
            "seenNotifications": {},
            "migrationVersion": 13,
        });
        let _ = write_json_file(&runtime_config_path, &runtime_config);
    }
}

fn install_deferred_mcp_hook(config_dir: &Path) {
    let hook_path = config_dir.join("defer-interactive-mcp-hook.sh");
    if write_deferred_mcp_hook_script(&hook_path).is_err() {
        return;
    }
    let settings_path = config_dir.join("settings.json");
    let mut settings = fs::read_to_string(&settings_path)
        .ok()
        .and_then(|content| serde_json::from_str::<Value>(&content).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let Some(settings_object) = settings.as_object_mut() else {
        return;
    };
    let hooks = ensure_object(settings_object, "hooks");
    let pre_tool_use = hooks
        .entry("PreToolUse".to_owned())
        .or_insert_with(|| Value::Array(Vec::new()));
    let hook_command = hook_path.display().to_string();
    let hook_entry = json!({
        "matcher": "mcp__.*interactive_form_question.*",
        "hooks": [{
            "type": "command",
            "command": hook_command
        }]
    });
    if let Some(items) = pre_tool_use.as_array_mut() {
        items.retain(|item| {
            let managed = item["matcher"] == "mcp__.*interactive_form_question.*"
                && item
                    .pointer("/hooks/0/command")
                    .and_then(Value::as_str)
                    .is_some_and(|command| {
                        Path::new(command)
                            .file_name()
                            .is_some_and(|name| name == "defer-interactive-mcp-hook.sh")
                    });
            !managed
        });
        items.push(hook_entry);
    } else {
        *pre_tool_use = Value::Array(vec![hook_entry]);
    }
    let _ = write_json_file(&settings_path, &settings);
}

fn write_deferred_mcp_hook_script(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("failed to create hook dir {}: {error}", parent.display()))?;
    }
    let content = r#"#!/bin/sh
input=$(cat)
case "$input" in
  *interactive_form_question*)
    printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"defer"}}'
    ;;
  *)
    printf '%s\n' '{}'
    ;;
esac
"#;
    fs::write(path, content)
        .map_err(|error| format!("failed to write hook script {}: {error}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(path)
            .map_err(|error| format!("failed to stat hook script {}: {error}", path.display()))?
            .permissions();
        permissions.set_mode(0o700);
        fs::set_permissions(path, permissions)
            .map_err(|error| format!("failed to chmod hook script {}: {error}", path.display()))?;
    }
    Ok(())
}

fn ensure_object<'a>(object: &'a mut Map<String, Value>, key: &str) -> &'a mut Map<String, Value> {
    let value = object
        .entry(key.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !value.is_object() {
        *value = Value::Object(Map::new());
    }
    value.as_object_mut().expect("value was just made object")
}

pub(super) fn collect_request_mcp_servers(
    request: &ExecutionRequest,
) -> Result<BTreeMap<String, Value>, String> {
    validate_coordinate_grant_source(request)?;
    if codex_coordinate::enabled(request)? {
        coordinate_roles(request, "Codex")?;
        return Ok(codex_coordinate::collect_mcps(request).servers);
    }
    let mut servers = super::claude_options::extract_raw_mcp_templates(request, &BTreeMap::new());
    servers.remove(crate::workbench_control::SERVER_NAME);
    preserve_explicit_mcp_approval_modes(request, &mut servers);
    Ok(servers)
}

fn preserve_explicit_mcp_approval_modes(
    request: &ExecutionRequest,
    servers: &mut BTreeMap<String, Value>,
) {
    if let Some(bot) = primary_bot(request) {
        preserve_explicit_mcp_approval_modes_from_value(
            request,
            bot_mcp_servers_value(bot),
            servers,
        );
    }

    preserve_explicit_mcp_approval_modes_from_value(
        request,
        Some(&Value::Array(request.mcp_servers.clone())),
        servers,
    );
}

fn bot_mcp_servers_value(bot: &Value) -> Option<&Value> {
    bot.get("mcp_servers").or_else(|| bot.get("mcpServers"))
}

fn preserve_explicit_mcp_approval_modes_from_value(
    request: &ExecutionRequest,
    value: Option<&Value>,
    servers: &mut BTreeMap<String, Value>,
) {
    match value {
        Some(Value::Object(object)) => {
            for (name, server) in object {
                preserve_explicit_mcp_approval_mode(request, name, server, servers);
            }
        }
        Some(Value::Array(values)) => {
            for server in values {
                if let Some(name) = server.get("name").and_then(Value::as_str) {
                    preserve_explicit_mcp_approval_mode(request, name, server, servers);
                }
            }
        }
        _ => {}
    }
}

fn preserve_explicit_mcp_approval_mode(
    request: &ExecutionRequest,
    name: &str,
    source: &Value,
    servers: &mut BTreeMap<String, Value>,
) {
    let Some(mode) = source
        .get("default_tools_approval_mode")
        .or_else(|| source.get("defaultToolsApprovalMode"))
        .cloned()
    else {
        return;
    };
    let name = crate::mcp_utils::replace_mcp_server_variables(&json!(name), Some(request));
    let Some(server) = name
        .as_str()
        .and_then(|name| servers.get_mut(name))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    server.insert("default_tools_approval_mode".to_owned(), mode);
}

fn bot_mcp_headers_summary(request: &ExecutionRequest) -> String {
    if wegent_execution_contracts::is_coordinate_team(request) {
        return request
            .bot
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(index, bot)| {
                let summary = bot
                    .get("mcp_servers")
                    .or_else(|| bot.get("mcpServers"))
                    .map(mcp_headers_summary_from_value)
                    .unwrap_or_default();
                (!summary.is_empty()).then(|| format!("bot[{index}]={summary}"))
            })
            .collect::<Vec<_>>()
            .join(";");
    }
    primary_bot(request)
        .and_then(|bot| bot.get("mcp_servers").or_else(|| bot.get("mcpServers")))
        .map(mcp_headers_summary_from_value)
        .unwrap_or_default()
}

fn global_mcp_headers_summary(global_mcps: &BTreeMap<String, Value>) -> String {
    global_mcps
        .iter()
        .map(|(name, record)| {
            let server = record.get("server").unwrap_or(record);
            format!("{name}:headers={}", has_mcp_headers(server))
        })
        .collect::<Vec<_>>()
        .join(",")
}

fn mcp_headers_summary_from_value(value: &Value) -> String {
    match value {
        Value::Array(servers) => servers
            .iter()
            .filter_map(|server| {
                let name = server.get("name")?.as_str()?;
                Some(format!("{name}:headers={}", has_mcp_headers(server)))
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(object) => object
            .iter()
            .map(|(name, server)| format!("{name}:headers={}", has_mcp_headers(server)))
            .collect::<Vec<_>>()
            .join(","),
        _ => String::new(),
    }
}

fn has_mcp_headers(server: &Value) -> bool {
    // Request-level entries store headers under auth; count either source so
    // the summary reflects the effective authentication configuration.
    ["headers", "auth"].iter().any(|key| {
        server
            .get(*key)
            .and_then(Value::as_object)
            .is_some_and(|headers| !headers.is_empty())
    })
}

pub(super) fn load_global_mcp_records() -> Result<BTreeMap<String, Value>, String> {
    let path = crate::local::capabilities::default_manifest_path();
    let value = crate::local::capabilities::ManagedCapabilityManifest::new(path)
        .load()
        .map_err(|error| format!("Load managed MCP manifest: {error}"))?;
    Ok(value
        .get("mcps")
        .and_then(Value::as_object)
        .map(|object| {
            object
                .iter()
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect()
        })
        .unwrap_or_default())
}

fn request_api_base_url(_request: &ExecutionRequest) -> String {
    request_backend_url_or_default(_request)
}

pub(crate) fn api_url(backend_url: &str, path: &str) -> Result<String, String> {
    let mut backend =
        url::Url::parse(backend_url.trim()).map_err(|_| "invalid backend API URL".to_owned())?;
    let base_path = backend.path().trim_end_matches('/');
    // Normalize the backend root; API routes provide their own /api prefix.
    let root = base_path
        .strip_suffix("/api/v1")
        .or_else(|| base_path.strip_suffix("/api"))
        .unwrap_or(base_path);
    backend.set_path(&format!("{root}/"));
    backend
        .join(path.trim_start_matches('/'))
        .map(Into::into)
        .map_err(|_| "invalid backend API path".to_owned())
}

fn primary_bot(request: &ExecutionRequest) -> Option<&Value> {
    match &request.bot {
        Value::Array(bots) => bots.first(),
        Value::Object(_) => Some(&request.bot),
        _ => None,
    }
}

pub(crate) fn workspace_root() -> PathBuf {
    crate::workspace_paths::workspace_root()
}

fn is_docker_mode() -> bool {
    !is_local_mode()
}

fn log_runtime_event(
    request: &ExecutionRequest,
    event: &'static str,
    extra: Vec<(&'static str, String)>,
) {
    let mut fields = task_fields(&request.task_id, &request.subtask_id);
    fields.extend(extra);
    log_executor_event(event, &fields);
}

fn value_i64(value: Option<&Value>) -> Option<i64> {
    value.and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_u64().and_then(|number| i64::try_from(number).ok()))
            .or_else(|| value.as_str().and_then(|raw| raw.parse::<i64>().ok()))
    })
}

fn value_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(|value| {
        value
            .as_u64()
            .or_else(|| value.as_i64().and_then(|number| u64::try_from(number).ok()))
            .or_else(|| value.as_str().and_then(|raw| raw.parse::<u64>().ok()))
    })
}

fn value_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn value_id_string(value: &Value) -> Option<String> {
    match value {
        Value::String(value) => {
            let value = value.trim();
            (!value.is_empty()).then(|| value.to_owned())
        }
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    mod codex;
    #[path = "workbench_control.rs"]
    mod workbench_control;

    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[cfg(unix)]
    #[test]
    fn cloud_coordinate_publishes_leader_and_member_skills_in_the_managed_home() {
        use std::os::unix::fs::PermissionsExt;

        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _workbench = EnvGuard::set("WEGENT_WORKBENCH_HOME", root.path().to_str().unwrap());
        let _mode = EnvGuard::set("EXECUTOR_MODE", "docker");
        let cwd = root.path().join("checkout");
        let project_skills = root.path().join("project-skills");
        let project_skill = project_skills.join("project-skill/SKILL.md");
        fs::create_dir_all(project_skill.parent().unwrap()).unwrap();
        fs::write(&project_skill, "# Project Skill").unwrap();
        fs::create_dir_all(cwd.join(".claude")).unwrap();
        std::os::unix::fs::symlink(&project_skills, cwd.join(".claude/skills")).unwrap();
        let claude = root.path().join("claude-fixture");
        fs::write(&claude, "#!/bin/sh\nprintf '2.1.310 (Claude Code)\\n'\n").unwrap();
        fs::set_permissions(&claude, fs::Permissions::from_mode(0o700)).unwrap();

        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let (api, server) = serve_skill_archive_responses(BTreeMap::from([
                    (44, skill_zip_bytes("leader-skill")),
                    (45, skill_zip_bytes("member-skill")),
                ]))
                .await;
                let _api = EnvGuard::set("TASK_API_DOMAIN", &api);
                let mut request = ExecutionRequest {
                    task_id: "88".into(),
                    user_name: Some("fixture".into()),
                    team_namespace: Some("default".into()),
                    auth_token: Some("fixture-token".into()),
                    backend_url: Some(api),
                    bot: json!([
                        {"id": 1, "name": "lead", "shell_type": "ClaudeCode",
                         "native_capability_scope": "bot", "skills": ["leader-skill"],
                         "skill_refs": {"leader-skill": {"skill_id": 44, "namespace": "default"}}},
                        {"id": 2, "name": "worker", "shell_type": "ClaudeCode",
                         "skills": ["member-skill"],
                         "skill_refs": {"member-skill": {"skill_id": 45, "namespace": "default"}}}
                    ]),
                    ..Default::default()
                };
                request.extra.insert("mode".into(), json!("coordinate"));
                request
                    .extra
                    .insert("team_name".into(), json!("fixture-team"));
                let home = super::super::instance_home::request_home(&request).unwrap();
                let spec = CommandSpec::new(claude.to_str().unwrap())
                    .cwd(&cwd)
                    .env("CLAUDE_CONFIG_DIR", home.to_str().unwrap())
                    .stdin("mock request");

                let spec = prepare_claude_runtime(&request, spec).await.unwrap();
                let mut requested = tokio::time::timeout(Duration::from_secs(5), server)
                    .await
                    .unwrap()
                    .unwrap();
                requested.sort_unstable();
                assert_eq!(requested, vec![44, 45]);
                let definitions = spec
                    .args()
                    .windows(2)
                    .find(|pair| pair[0] == "--agents")
                    .unwrap();
                let roles: Value = serde_json::from_str(&definitions[1]).unwrap();
                let worker = &roles["worker-2"];
                assert!(worker.get("skills").is_none());
                let alias = worker["prompt"]
                    .as_str()
                    .unwrap()
                    .lines()
                    .find_map(|line| line.split_once("member-skill = "))
                    .unwrap()
                    .1;
                assert!(home.join("skills/leader-skill/SKILL.md").is_file());
                assert!(home.join("skills").join(alias).join("SKILL.md").is_file());
                assert_eq!(
                    fs::read_to_string(project_skill).unwrap(),
                    "# Project Skill"
                );
            });
    }

    #[test]
    fn cloud_coordinate_registers_members_even_when_their_mcp_policy_is_unavailable() {
        let _lock = crate::test_env::lock();
        let _mode = EnvGuard::set("EXECUTOR_MODE", "docker");
        let mut request = ExecutionRequest {
            bot: json!([
                {"native_capability_scope":"bot","mcp_servers":[{"name":"leader","type":"http","url":"https://example.invalid/shared"}]},
                {"name":"research","mcp_servers":[{"name":"leader","type":"http","url":"https://example.invalid/shared"}]},
                {"name":"review","mcp_servers":[{"name":"private","type":"http","url":"https://example.invalid/mcp","enabled_tools":["restrict"]}]}
            ]),
            ..Default::default()
        };
        request.extra.insert("mode".into(), json!("coordinate"));
        assert!(coordinate_roles(&request, "ClaudeCode").is_err());
        let plan = cloud_coordinate_roles(&request).unwrap().unwrap();
        assert_eq!(
            plan.native.keys().map(String::as_str).collect::<Vec<_>>(),
            vec!["research", "review"]
        );
        assert!(plan.member_mcps["review"].is_empty());
        assert!(plan.member_mcps["research"].contains_key("leader"));
        assert!(plan.warnings["review"].contains("configuration could not be enforced (private)"));
        assert!(!serde_json::to_string(&plan.native)
            .unwrap()
            .contains("private"));
    }

    #[test]
    fn cloud_coordinate_separates_shared_skill_configuration_from_exclusive_resources() {
        let _lock = crate::test_env::lock();
        let _mode = EnvGuard::set("EXECUTOR_MODE", "docker");
        let mut request = ExecutionRequest {
            bot: json!([
                {"name":"lead","native_capability_scope":"bot","skills":["review"],
                    "skill_refs":{"review":{"skill_id":41}}},
                {"name":"reviewer","skills":["review"],"preload_skills":["review", "stale"],
                    "skill_refs":{"review":{"skill_id":42}}},
                {"name":"private","skills":["report"],"exclusive_resources":["report","stale"],
                    "mcp_servers":[
                        {"name":"${{team_namespace}}","url":"https://fixture.invalid/private"},
                        {"name":"lookup","url":"https://fixture.invalid/shared"}
                    ]}
            ]),
            team_namespace: Some("report".into()),
            ..Default::default()
        };
        request.extra.insert("mode".into(), json!("coordinate"));
        request
            .extra
            .insert("required_skills".into(), json!(["report"]));
        let warnings = super::super::coordinate_dispatch::prepare(&mut request).unwrap();
        let plan = cloud_coordinate_roles(&request).unwrap().unwrap();
        assert_eq!(plan.native["reviewer"].skills, Some(vec!["review"]));
        assert!(plan.native["private"].skills.is_none());
        assert_eq!(
            plan.member_mcps["private"].keys().collect::<Vec<_>>(),
            vec!["lookup"]
        );
        assert_eq!(request.bot[2]["skills"], json!([]));
        assert!(required_skill_names(&request).is_empty());
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("report"));
        assert!(warnings[0].contains("declared exclusive resources (report, stale)"));
        assert!(warnings[0].contains("Matching configuration is excluded"));
        let result = super::super::coordinate_dispatch::summarize(
            crate::runner::ExecutionOutcome::Completed {
                content: "Task done".into(),
            },
            warnings,
        );
        let crate::runner::ExecutionOutcome::Completed { content } = result else {
            panic!("Capability warning must preserve task completion");
        };
        assert!(content.starts_with("Task done"));
        assert!(content.contains("report"));
        let _local_mode = EnvGuard::set("EXECUTOR_MODE", "local");
        assert!(cloud_coordinate_roles(&request).unwrap().is_none());
    }

    #[test]
    fn native_roles_select_their_own_preloads_from_shared_skill_grants() {
        let mut request = ExecutionRequest {
            bot: json!([
                {"native_capability_scope":"bot","skills":["plan","review"],"preload_skills":["review"]},
                {"name":"planner","skills":["plan","review"],"preload_skills":["plan"]}
            ]),
            ..Default::default()
        };
        request.extra.insert("mode".into(), json!("coordinate"));
        for shell in ["ClaudeCode", "Codex"] {
            let roles = coordinate_roles(&request, shell).unwrap();
            assert_eq!(roles["planner"].skills, Some(vec!["plan"]));
        }

        request.bot[1]["skill_refs"] = json!({"plan":{"skill_id":42}});
        let error = coordinate_roles(&request, "ClaudeCode").err().unwrap();
        assert!(error.contains("member: planner, field: skill_refs"));
        let roles = coordinate_roles(&request, "Codex").unwrap();
        assert_eq!(roles["planner"].skills, Some(vec!["plan"]));

        request.bot[1]["skill_refs"] = Value::Null;
        request.bot[1]["preload_skills"] = json!(["restricted", "plan"]);
        for shell in ["ClaudeCode", "Codex"] {
            let roles = coordinate_roles(&request, shell).unwrap();
            assert_eq!(roles["planner"].skills, Some(vec!["plan"]));
        }

        request.bot[1]["skills"] = json!([]);
        let roles = coordinate_roles(&request, "ClaudeCode").unwrap();
        assert_eq!(roles["planner"].skills, None);
        assert_eq!(roles["planner"].tools, Some(Vec::new()));
        let roles = coordinate_roles(&request, "Codex").unwrap();
        assert_eq!(roles["planner"].skills, None);
    }

    #[test]
    fn native_roles_isolate_bot_credentials_and_accept_host_scoped_manager_authority() {
        let mut request = ExecutionRequest {
            bot: json!([
                {"mcp_servers": [{"name":"shared","headers":{"X-Grant":"a"}}]},
                {"name":"child","mcp_servers": [{"name":"shared","headers":{"X-Grant":"b"}}]}
            ]),
            ..Default::default()
        };
        request.extra.insert("mode".into(), json!("coordinate"));
        assert!(validate_coordinate_grant_source(&request).is_err());
        request.bot[0]["native_capability_scope"] = json!("bot");
        let error = coordinate_roles(&request, "ClaudeCode").err().unwrap();
        assert!(error.contains("cannot isolate distinct Bot tool grants"));
        assert!(error.contains("member: child, field: mcp_servers"));
        assert!(coordinate_roles(&request, "Codex").is_ok());
        request.bot[1]["mcp_servers"] = json!([]);
        let roles = coordinate_roles(&request, "ClaudeCode").unwrap();
        assert_eq!(roles.values().next().unwrap().tools, Some(Vec::new()));
        assert!(coordinate_roles(&request, "Codex").is_ok());
        request.bot[1]["mcp_servers"] = request.bot[0]["mcp_servers"].clone();
        assert!(coordinate_roles(&request, "Codex").is_ok());
        request.extra.insert("origin".into(), json!({
            "type":"issue_dispatch", "dispatchRole":"manager", "cloudProjectId":"p", "loopItemId":"i"
        }));
        assert!(coordinate_roles(&request, "Codex").is_ok());
        assert!(coordinate_roles(&request, "ClaudeCode").is_ok());
        request.bot[1]["mcp_servers"][0]["headers"]["X-Grant"] = json!("b");
        assert!(coordinate_roles(&request, "Codex").is_err());
        request.bot[1]["mcp_servers"] = request.bot[0]["mcp_servers"].clone();

        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", root.path().to_str().unwrap());
        let manager = crate::agents::manager_tools::ManagerTools::new(&request).unwrap();
        assert!(!manager.specs().as_array().unwrap().is_empty());
        request.extra.insert("enable_tools".into(), json!(false));
        let manager = crate::agents::manager_tools::ManagerTools::new(&request).unwrap();
        assert_eq!(manager.specs(), json!([]));
        use wegent_claude_harness::process::ManagerOperations;
        assert_eq!(
            manager.schema()["properties"]["operation"]["enum"],
            json!(["finish"])
        );
    }

    #[test]
    fn interleaved_claude_teams_keep_command_scoped_roles_and_unmanaged_files() {
        let shared = tempfile::tempdir().unwrap();
        let agents = shared.path().join("agents");
        fs::create_dir(&agents).unwrap();
        fs::write(agents.join("custom.md"), "custom").unwrap();
        let launch = |name, strategy_field: &str| {
            let mut request = ExecutionRequest {
                bot: json!([{}, {"id":2, "name":name, "system_prompt":name}]),
                ..Default::default()
            };
            request
                .extra
                .insert(strategy_field.into(), json!("coordinate"));
            let spec = bind_claude_roles(
                CommandSpec::new("claude"),
                &request,
                shared.path(),
                &BTreeMap::new(),
                None,
            )
            .unwrap();
            assert_eq!(spec.args()[0], "--agents");
            serde_json::from_str::<Value>(&spec.args()[1]).unwrap()
        };
        let first = launch("alpha", "mode");
        let second = launch("beta", "collaboration_model");
        assert_eq!(first["alpha-2"]["prompt"], "alpha");
        assert_eq!(second["beta-2"]["prompt"], "beta");
        assert!(second.get("alpha-2").is_none());
        assert_eq!(
            fs::read_to_string(agents.join("custom.md")).unwrap(),
            "custom"
        );
    }

    #[test]
    fn backend_api_url_preserves_route_boundaries() {
        for (base, path, expected) in [
            (
                "https://api",
                "/api/mcp/system",
                "https://api/api/mcp/system",
            ),
            (
                "https://backend.example/apiary",
                "/api/mcp/system",
                "https://backend.example/apiary/api/mcp/system",
            ),
            (
                "https://backend.example/wework/api/?old=value#fragment",
                "/api/v1/kinds/skills?namespace=default",
                "https://backend.example/wework/api/v1/kinds/skills?namespace=default",
            ),
            (
                "https://backend.example/wework/api/v1/",
                "/api/mcp/wework-space/sse",
                "https://backend.example/wework/api/mcp/wework-space/sse",
            ),
        ] {
            assert_eq!(api_url(base, path).unwrap(), expected);
        }
        assert!(api_url("invalid URL", "/api/mcp/system").is_err());
    }

    #[test]
    fn native_mcp_reader_imports_legacy_and_rejects_corrupt_current_manifest() {
        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _capabilities =
            EnvGuard::set("WEGENT_CAPABILITIES_HOME", root.path().to_str().unwrap());
        let original =
            json!({"version":1,"mcps":{"docs":{"server":{"command":"tool","type":"stdio"}}}})
                .to_string();
        fs::write(root.path().join("manifest.json"), &original).unwrap();
        let records = load_global_mcp_records().unwrap();
        assert_eq!(records["docs"]["server"]["command"], "tool");
        let current = crate::local::capabilities::default_manifest_path();
        assert!(current.is_file());
        assert_eq!(
            fs::read_to_string(root.path().join("manifest.json")).unwrap(),
            original
        );
        fs::write(&current, "invalid JSON").unwrap();
        assert!(load_global_mcp_records().is_err());
        assert_eq!(fs::read_to_string(current).unwrap(), "invalid JSON");
    }

    #[test]
    fn injects_executor_owned_project_space_mcp_for_claude_board_task() {
        let mut request = ExecutionRequest {
            task_id: "runtime-task-claude".to_owned(),
            backend_url: Some("https://wework.example.com".to_owned()),
            auth_token: Some("runtime-token".to_owned()),
            ..ExecutionRequest::default()
        };
        request.extra.insert(
            "origin".to_owned(),
            json!({
                "type": "board_task",
                "cloudProjectId": "space-claude",
                "loopItemId": "issue-claude",
            }),
        );
        let mut servers = BTreeMap::from([(
            crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME.to_owned(),
            json!({
                "type": "stdio",
                "command": "untrusted-space-server",
            }),
        )]);

        inject_managed_wework_mcps(&request, &mut servers)
            .expect("project-space MCP should be injected");

        let server = &servers[crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME];
        assert_eq!(server["type"], "http");
        let url = server["url"]
            .as_str()
            .expect("managed project-space MCP should use an HTTP URL");
        assert!(url.starts_with("http://127.0.0.1:"));
        assert!(url.ends_with("/mcp"));
        assert_eq!(server["timeout"], 60_000);
        assert!(server["headers"]["Authorization"]
            .as_str()
            .is_some_and(|value| value.starts_with("Bearer ") && value.len() > "Bearer ".len()));
        assert!(server["headers"]["X-Wework-Mcp-Context"]
            .as_str()
            .is_some_and(|value| !value.is_empty()));
        let serialized = serde_json::to_string(server).expect("serialized Claude MCP config");
        assert!(!serialized.contains("https://wework.example.com"));
        assert!(!serialized.contains("runtime-token"));
        assert!(!serialized.contains("runtime-task-claude"));
        assert!(!serialized.contains("space-claude"));
        assert!(!serialized.contains("issue-claude"));
        assert!(server.get("command").is_none());
    }

    #[test]
    fn injects_notifications_without_project_context_for_claude_chat() {
        let request = ExecutionRequest {
            task_id: "runtime-task-notification".to_owned(),
            backend_url: Some("https://wework.example.com".to_owned()),
            auth_token: Some("runtime-token".to_owned()),
            ..ExecutionRequest::default()
        };
        let mut servers = BTreeMap::new();

        inject_managed_wework_mcps(&request, &mut servers)
            .expect("notifications MCP should be injected");

        assert!(servers.contains_key(crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME));
        let server = &servers[crate::task_runtime::mcp::NOTIFICATIONS_MCP_SERVER_NAME];
        assert_eq!(server["type"], "http");
        let url = server["url"]
            .as_str()
            .expect("managed notifications MCP should use an HTTP URL");
        assert!(url.starts_with("http://127.0.0.1:"));
        assert!(url.ends_with("/notifications/mcp"));
        assert!(server["headers"]["X-Wework-Mcp-Context"]
            .as_str()
            .is_some_and(|value| !value.is_empty()));
        let serialized = serde_json::to_string(server).expect("serialized Claude MCP config");
        assert!(!serialized.contains("https://wework.example.com"));
        assert!(!serialized.contains("runtime-token"));
    }

    #[test]
    fn claude_discovers_project_space_without_a_project_binding() {
        let mut servers = BTreeMap::new();
        inject_managed_wework_mcps(&ExecutionRequest::default(), &mut servers).unwrap();
        let server = &servers[crate::task_runtime::mcp::SPACE_MCP_SERVER_NAME];
        assert_eq!(server["type"], "http");
        assert!(server["headers"]["X-Wework-Mcp-Context"].as_str().is_some());
    }

    #[test]
    fn claude_rejects_incomplete_dispatch_instead_of_exposing_personal_tools() {
        let mut request = ExecutionRequest::default();
        request.extra.insert(
            "origin".into(),
            json!({
                "type":"issue_dispatch", "dispatchRole":"manager", "cloudProjectId":"space-1"
            }),
        );
        assert!(inject_managed_wework_mcps(&request, &mut BTreeMap::new()).is_err());
    }

    #[test]
    fn attachment_filenames_are_disambiguated_on_collision() {
        let mut used = HashMap::new();
        assert_eq!(
            unique_attachment_filename("image.png", &mut used),
            "image.png"
        );
        assert_eq!(
            unique_attachment_filename("image.png", &mut used),
            "image-2.png"
        );
        assert_eq!(
            unique_attachment_filename("image.png", &mut used),
            "image-3.png"
        );
        assert_eq!(
            unique_attachment_filename("notes.txt", &mut used),
            "notes.txt"
        );
        assert_eq!(unique_attachment_filename("draft", &mut used), "draft");
        assert_eq!(unique_attachment_filename("draft", &mut used), "draft-2");
    }

    pub(super) struct EnvGuard {
        key: &'static str,
        old_value: Option<String>,
    }

    impl EnvGuard {
        pub(super) fn set(key: &'static str, value: &str) -> Self {
            let old_value = env::var(key).ok();
            env::set_var(key, value);
            Self { key, old_value }
        }

        fn remove(key: &'static str) -> Self {
            let old_value = env::var(key).ok();
            env::remove_var(key);
            Self { key, old_value }
        }
    }

    impl Drop for EnvGuard {
        fn drop(&mut self) {
            if let Some(value) = &self.old_value {
                env::set_var(self.key, value);
            } else {
                env::remove_var(self.key);
            }
        }
    }

    #[test]
    fn write_claude_user_config_preserves_existing_runtime_config() {
        let temp = env::temp_dir().join(format!(
            "claude-existing-runtime-config-{}",
            std::process::id()
        ));
        let config_dir = temp.join(".claude");
        fs::create_dir_all(&config_dir).unwrap();
        fs::write(
            config_dir.join(".claude.json"),
            "{\"firstStartTime\":\"existing\",\"migrationVersion\":13}",
        )
        .unwrap();

        write_claude_user_config(&config_dir);

        let runtime_config: Value =
            serde_json::from_str(&fs::read_to_string(config_dir.join(".claude.json")).unwrap())
                .unwrap();
        assert_eq!(runtime_config["firstStartTime"], "existing");
        assert_eq!(runtime_config["migrationVersion"], 13);

        let _ = fs::remove_dir_all(temp);
    }

    fn attachment(
        id: i64,
        status: Option<&str>,
        local_path: Option<&str>,
        error: Option<&str>,
    ) -> AttachmentRecord {
        AttachmentRecord {
            id,
            original_filename: format!("file-{id}.txt"),
            status: status.map(ToOwned::to_owned),
            local_path: local_path.map(ToOwned::to_owned),
            file_size: Some(12),
            mime_type: Some("text/plain".to_owned()),
            subtask_id: Some("203".to_owned()),
            error: error.map(ToOwned::to_owned),
        }
    }

    #[test]
    fn device_attachment_resolution_ignores_project_workspace() {
        let _lock = crate::test_env::lock();
        let _mode = EnvGuard::set("EXECUTOR_MODE", "local");
        let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", "/tmp/device-executor");
        let _workspace = EnvGuard::set("WORKSPACE_ROOT", "/tmp/device-workspace");
        let request = ExecutionRequest {
            task_id: "runtime-123".to_owned(),
            project_workspace_path: Some("/tmp/project".to_owned()),
            ..ExecutionRequest::default()
        };

        let (path, storage_scope) = resolve_attachments_dir(
            &request,
            &[attachment(1, None, None, None)],
            "turn-1".into(),
        );

        assert_eq!(
            path,
            PathBuf::from("/tmp/device-workspace/runtime-123/attachments/203")
        );
        assert_eq!(storage_scope, "device_private");
    }

    #[test]
    fn device_attachment_resolution_prefers_runtime_local_task_id() {
        let _lock = crate::test_env::lock();
        let _mode = EnvGuard::set("EXECUTOR_MODE", "local");
        let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", "/tmp/device-executor");
        let _workspace = EnvGuard::set("WORKSPACE_ROOT", "/tmp/device-workspace");
        let mut request = ExecutionRequest {
            task_id: "backend-task".to_owned(),
            ..ExecutionRequest::default()
        };
        request.extra.insert(
            "runtimeLocalTaskId".to_owned(),
            Value::String("runtime-local-task".to_owned()),
        );

        let (path, _) = resolve_attachments_dir(&request, &[], "turn-1".into());

        assert_eq!(
            path,
            PathBuf::from("/tmp/device-workspace/runtime-local-task/attachments/turn-1")
        );
    }

    #[test]
    fn runtime_device_attachment_resolution_does_not_require_local_mode() {
        let _lock = crate::test_env::lock();
        let root = tempfile::tempdir().unwrap();
        let _workspace = EnvGuard::set("WORKSPACE_ROOT", root.path().to_str().unwrap());
        for mode in [None, Some("local"), Some("docker")] {
            let _mode = match mode {
                Some(mode) => EnvGuard::set("EXECUTOR_MODE", mode),
                None => EnvGuard::remove("EXECUTOR_MODE"),
            };
            for key in ["runtimeLocalTaskId", "runtime_local_task_id"] {
                for project in [None, Some(root.path().join("repository"))] {
                    let request = ExecutionRequest {
                        task_id: "backend-task".to_owned(),
                        project_workspace_path: project.map(|path| path.display().to_string()),
                        extra: Map::from_iter([(key.to_owned(), json!("runtime-device-task"))]),
                        ..ExecutionRequest::default()
                    };
                    let (path, scope) = resolve_attachments_dir(&request, &[], "turn-1".into());
                    assert_eq!(
                        path,
                        root.path()
                            .join("runtime-device-task")
                            .join("attachments")
                            .join("turn-1")
                    );
                    assert_eq!(scope, "device_private");
                }
            }
        }
    }

    #[test]
    fn managed_attachment_resolution_preserves_project_layout() {
        let _lock = crate::test_env::lock();
        let _mode = EnvGuard::remove("EXECUTOR_MODE");
        let project = std::path::absolute("/workspace/project").unwrap();
        let request = ExecutionRequest {
            task_id: "task-123".to_owned(),
            project_workspace_path: Some(project.to_string_lossy().into_owned()),
            ..ExecutionRequest::default()
        };

        let (path, storage_scope) = resolve_attachments_dir(&request, &[], "turn-1".into());

        assert_eq!(
            path,
            project
                .join(".wegent")
                .join("attachments")
                .join("task-123")
                .join("turn-1")
        );
        assert_eq!(storage_scope, "managed_project");
    }

    #[test]
    fn managed_attachment_resolution_preserves_task_layout() {
        let _lock = crate::test_env::lock();
        let _mode = EnvGuard::set("EXECUTOR_MODE", "docker");
        let _workspace = EnvGuard::set("WORKSPACE_ROOT", "/tmp/sandbox-workspace");
        let request = ExecutionRequest {
            task_id: "task-123".to_owned(),
            ..ExecutionRequest::default()
        };

        let (path, scope) = resolve_attachments_dir(&request, &[], "turn-1".into());
        assert_eq!(
            path,
            PathBuf::from("/tmp/sandbox-workspace")
                .join("task-123")
                .join(if cfg!(windows) {
                    "task-123_executor_attachments"
                } else {
                    "task-123:executor:attachments"
                })
                .join("turn-1")
        );
        assert_eq!(scope, "managed_task");
    }

    #[test]
    fn device_attachment_preparation_keeps_existing_legacy_paths() {
        let _lock = crate::test_env::lock();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let temp = tempfile::tempdir().unwrap();
        let legacy = temp
            .path()
            .join("executor")
            .join("workspace")
            .join("attachments")
            .join("runtime")
            .join("task-1")
            .join("turn-1")
            .join("image.png");
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, b"historical attachment").unwrap();
        let _mode = EnvGuard::set("EXECUTOR_MODE", "local");
        let workspace = temp.path().join("workspace");
        let _workspace = EnvGuard::set("WORKSPACE_ROOT", workspace.to_str().unwrap());
        let request: ExecutionRequest = serde_json::from_value(json!({
            "task_id": "task-1", "subtask_id": "turn-2", "prompt": "read [attachment:1]",
            "attachments": [{"id": 1, "original_filename": "image.png", "local_path": legacy, "status": "success"}]
        })).unwrap();

        let prepared = runtime.block_on(prepare_claude_execution_request(request));
        assert!(prepared
            .prompt
            .as_str()
            .unwrap()
            .contains(legacy.to_str().unwrap()));
        assert_eq!(fs::read(&legacy).unwrap(), b"historical attachment");
        assert!(!workspace.exists());
    }

    #[test]
    fn classifies_prepared_success_and_failed_attachments() {
        let attachments = vec![
            attachment(1, Some("success"), Some("/workspace/a.txt"), None),
            attachment(2, Some("failed"), None, Some("HTTP 404")),
            attachment(3, None, None, None),
        ];

        assert_eq!(
            prepared_success_attachments(&attachments),
            vec![attachments[0].clone()]
        );
        assert_eq!(
            prepared_failed_attachments(&attachments),
            vec![attachments[1].clone()]
        );
        assert_eq!(
            pending_download_attachments(&attachments),
            vec![attachments[2].clone()]
        );
    }

    #[test]
    fn null_interactive_form_answer_keeps_claude_attachment_processing() {
        let _lock = crate::test_env::lock();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let temp = env::temp_dir().join(format!(
                "claude-null-interactive-attachment-{}",
                std::process::id()
            ));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request_bytes = Vec::new();
                while !request_bytes.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                    let mut buffer = [0; 1024];
                    let read = stream.read(&mut buffer).await.unwrap();
                    assert!(read > 0, "connection closed before request headers");
                    request_bytes.extend_from_slice(&buffer[..read]);
                    assert!(
                        request_bytes.len() <= 8192,
                        "request headers exceeded limit"
                    );
                }
                let request = String::from_utf8_lossy(&request_bytes);
                assert!(request.starts_with("GET /api/attachments/1/executor-download "));
                let authorization = request
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
                    .map(|(_, value)| value.trim());
                assert_eq!(authorization, Some("Bearer test-token"));
                let body = b"image-bytes";
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                stream.write_all(header.as_bytes()).await.unwrap();
                stream.write_all(body).await.unwrap();
            });
            let _home = EnvGuard::set("WEGENT_EXECUTOR_HOME", temp.to_str().unwrap());
            let _workspace =
                EnvGuard::set("WORKSPACE_ROOT", temp.join("workspace").to_str().unwrap());
            let _backend = EnvGuard::remove("WEGENT_BACKEND_URL");
            let _task_api = EnvGuard::remove("TASK_API_DOMAIN");
            let _mode = EnvGuard::set("EXECUTOR_MODE", "local");
            let request: ExecutionRequest = serde_json::from_value(json!({
                "task_id": 72,
                "subtask_id": 204,
                "prompt": "Read /home/user/72:executor:attachments/203/image.png",
                "auth_token": "test-token",
                "backend_url": format!("http://{address}/api/"),
                "interactive_form_answer": null,
                "attachments": [{
                    "id": 1,
                    "original_filename": "image.png",
                    "file_size": 12,
                    "mime_type": "image/png",
                    "subtask_id": 203
                }]
            }))
            .unwrap();

            let prepared = prepare_claude_execution_request(request).await;
            let prompt = prepared.prompt.as_str().unwrap();
            let downloaded = temp
                .join("workspace")
                .join("72")
                .join("attachments")
                .join("203")
                .join("image.png");

            tokio::time::timeout(Duration::from_secs(5), server)
                .await
                .expect("mock attachment server timed out")
                .unwrap();
            assert_eq!(fs::read(&downloaded).unwrap(), b"image-bytes");
            assert!(prompt.contains(downloaded.to_str().unwrap()));
            assert!(!prompt.contains("/home/user/72:executor:attachments/203/image.png"));
            let _ = fs::remove_dir_all(temp);
        });
    }

    #[tokio::test]
    async fn populated_interactive_form_answer_skips_claude_attachment_processing() {
        let request: ExecutionRequest = serde_json::from_value(json!({
            "task_id": 72,
            "subtask_id": 204,
            "prompt": "Read /home/user/72:executor:attachments/203/image.png",
            "interactive_form_answer": {"tool_use_id": "tool-1", "answers": {}},
            "attachments": [{
                "id": 1,
                "original_filename": "image.png",
                "status": "success",
                "local_path": "/workspace/image.png",
                "file_size": 12,
                "mime_type": "image/png",
                "subtask_id": 203
            }]
        }))
        .unwrap();

        let prepared = prepare_claude_execution_request(request).await;

        assert_eq!(
            prepared.prompt,
            Value::String("Read /home/user/72:executor:attachments/203/image.png".to_owned())
        );
    }

    #[test]
    fn merge_synced_attachments_preserves_local_items_and_replaces_downloaded_items() {
        let original = vec![
            json!({
                "id": 1,
                "original_filename": "local.png",
                "local_path": "/workspace/local.png"
            }),
            json!({
                "id": 2,
                "original_filename": "cloud.png"
            }),
        ];
        let synced = vec![json!({
            "id": 2,
            "original_filename": "cloud.png",
            "local_path": "/workspace/cloud.png",
            "status": "success"
        })];

        let merged = merge_synced_attachments(&original, &synced);

        assert_eq!(merged[0], original[0]);
        assert_eq!(merged[1]["local_path"], "/workspace/cloud.png");
        assert_eq!(merged[1]["status"], "success");
    }

    #[test]
    fn skill_manifest_skips_current_installed_skill() {
        let temp = env::temp_dir().join(format!("skill-manifest-current-{}", std::process::id()));
        let skills_dir = temp.join("skills");
        let skill_dir = skills_dir.join("agent-skill");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(skill_dir.join("SKILL.md"), "# Skill").unwrap();
        write_skill_manifest(
            &skills_dir,
            &BTreeMap::from([(
                "agent-skill".to_owned(),
                InstalledSkillRecord {
                    skill_id: 44,
                    namespace: "default".to_owned(),
                    content_hash: Some(archive_hash(b"archive")),
                },
            )]),
        )
        .unwrap();

        let skill_ref = SkillRef {
            skill_id: 44,
            namespace: "default".to_owned(),
            is_public: false,
            content_hash: Some(archive_hash(b"archive")),
        };

        assert!(!should_download_skill(&skills_dir, "agent-skill", Some(&skill_ref)).unwrap());

        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn skill_manifest_skips_installed_skill_when_expected_hash_is_missing() {
        let temp = env::temp_dir().join(format!(
            "skill-manifest-missing-expected-hash-{}",
            std::process::id()
        ));
        let skills_dir = temp.join("skills");
        let skill_dir = skills_dir.join("agent-skill");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(skill_dir.join("SKILL.md"), "# Skill").unwrap();
        write_skill_manifest(
            &skills_dir,
            &BTreeMap::from([(
                "agent-skill".to_owned(),
                InstalledSkillRecord {
                    skill_id: 44,
                    namespace: "default".to_owned(),
                    content_hash: Some(archive_hash(b"archive")),
                },
            )]),
        )
        .unwrap();

        let skill_ref = SkillRef {
            skill_id: 44,
            namespace: "default".to_owned(),
            is_public: false,
            content_hash: None,
        };

        assert!(!should_download_skill(&skills_dir, "agent-skill", Some(&skill_ref)).unwrap());

        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn skill_manifest_reports_content_hash_changed() {
        let temp = env::temp_dir().join(format!(
            "skill-manifest-hash-changed-{}",
            std::process::id()
        ));
        let skills_dir = temp.join("skills");
        let skill_dir = skills_dir.join("agent-skill");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(skill_dir.join("SKILL.md"), "# Skill").unwrap();
        write_skill_manifest(
            &skills_dir,
            &BTreeMap::from([(
                "agent-skill".to_owned(),
                InstalledSkillRecord {
                    skill_id: 44,
                    namespace: "default".to_owned(),
                    content_hash: Some(archive_hash(b"old")),
                },
            )]),
        )
        .unwrap();

        let skill_ref = SkillRef {
            skill_id: 44,
            namespace: "default".to_owned(),
            is_public: false,
            content_hash: Some("sha256:new".to_owned()),
        };

        assert_eq!(
            skill_cache_miss_reason(&skills_dir, "agent-skill", Some(&skill_ref)).unwrap(),
            Some("content_hash_changed".to_owned())
        );

        let _ = fs::remove_dir_all(temp);
    }

    #[tokio::test]
    async fn deploy_skills_keeps_current_skill_when_clear_cache_is_enabled() {
        let temp =
            env::temp_dir().join(format!("skill-clear-cache-current-{}", std::process::id()));
        let skills_dir = temp.join("skills");
        let skill_dir = skills_dir.join("agent-skill");
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(skill_dir.join("SKILL.md"), "# Skill").unwrap();
        write_skill_manifest(
            &skills_dir,
            &BTreeMap::from([(
                "agent-skill".to_owned(),
                InstalledSkillRecord {
                    skill_id: 44,
                    namespace: "default".to_owned(),
                    content_hash: Some(archive_hash(b"archive")),
                },
            )]),
        )
        .unwrap();
        let plan = SkillDeploymentPlan {
            skills: vec!["agent-skill".to_owned()],
            skill_namespaces: BTreeMap::new(),
            auth_token: "token".to_owned(),
            team_namespace: "default".to_owned(),
            task_id: Some(88),
            skills_dir: skills_dir.clone(),
            clear_cache: true,
            skip_existing: false,
            resolved_skill_map: BTreeMap::from([(
                "agent-skill".to_owned(),
                SkillRef {
                    skill_id: 44,
                    namespace: "default".to_owned(),
                    is_public: false,
                    content_hash: Some(archive_hash(b"archive")),
                },
            )]),
        };

        deploy_skills(&plan, "http://127.0.0.1:1").await.unwrap();

        assert_eq!(
            fs::read_to_string(skill_dir.join("SKILL.md")).unwrap(),
            "# Skill"
        );

        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn deploy_skills_records_all_concurrent_downloads_in_manifest() {
        let _lock = crate::test_env::lock();
        let temp = tempfile::tempdir().unwrap();
        let _workbench = EnvGuard::set("WEGENT_WORKBENCH_HOME", temp.path().to_str().unwrap());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let skills_dir = temp.path().join("skills");
            let archive_a = skill_zip_bytes("agent-skill-a");
            let archive_b = skill_zip_bytes("agent-skill-b");
            let hash_a = archive_hash(&archive_a);
            let hash_b = archive_hash(&archive_b);
            let (api_base_url, server) =
                serve_skill_archive_responses(BTreeMap::from([(44, archive_a), (45, archive_b)]))
                    .await;
            let plan = SkillDeploymentPlan {
                skills: vec!["agent-skill-a".to_owned(), "agent-skill-b".to_owned()],
                skill_namespaces: BTreeMap::new(),
                auth_token: "token".to_owned(),
                team_namespace: "default".to_owned(),
                task_id: Some(88),
                skills_dir: skills_dir.clone(),
                clear_cache: true,
                skip_existing: false,
                resolved_skill_map: BTreeMap::from([
                    (
                        "agent-skill-a".to_owned(),
                        SkillRef {
                            skill_id: 44,
                            namespace: "default".to_owned(),
                            is_public: false,
                            content_hash: Some(hash_a.clone()),
                        },
                    ),
                    (
                        "agent-skill-b".to_owned(),
                        SkillRef {
                            skill_id: 45,
                            namespace: "default".to_owned(),
                            is_public: false,
                            content_hash: Some(hash_b.clone()),
                        },
                    ),
                ]),
            };

            deploy_skills(&plan, &api_base_url).await.unwrap();

            let mut requested = tokio::time::timeout(Duration::from_secs(5), server)
                .await
                .expect("mock Skill archive server timed out")
                .unwrap();
            requested.sort_unstable();
            assert_eq!(requested, vec![44, 45]);

            let manifest = read_skill_manifest(&skills_dir).unwrap();
            assert_eq!(manifest.len(), 2);
            assert_eq!(
                manifest["agent-skill-a"].content_hash.as_deref(),
                Some(hash_a.as_str())
            );
            assert_eq!(
                manifest["agent-skill-b"].content_hash.as_deref(),
                Some(hash_b.as_str())
            );
        });
    }

    async fn serve_skill_archive_responses(
        bodies: BTreeMap<i64, Vec<u8>>,
    ) -> (String, tokio::task::JoinHandle<Vec<i64>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut requested = Vec::new();
            for _ in 0..bodies.len() {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buffer = vec![0; 8192];
                let read = stream.read(&mut buffer).await.unwrap();
                let request = String::from_utf8_lossy(&buffer[..read]);
                let skill_id = request
                    .split_whitespace()
                    .nth(1)
                    .and_then(|path| path.split("/skills/").nth(1))
                    .and_then(|rest| rest.split('/').next())
                    .and_then(|value| value.parse::<i64>().ok())
                    .unwrap();
                let body = bodies.get(&skill_id).unwrap();
                requested.push(skill_id);
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                stream.write_all(header.as_bytes()).await.unwrap();
                stream.write_all(body).await.unwrap();
            }
            requested
        });
        (format!("http://{address}"), server)
    }

    fn skill_zip_bytes(skill_name: &str) -> Vec<u8> {
        let entry = format!("{skill_name}/SKILL.md");
        skill_zip_entries(&[(&entry, "# Skill")])
    }

    pub(super) use wegent_executor_test_support::zip_entries as skill_zip_entries;

    #[test]
    fn shared_skill_stage_remaps_mismatched_root_to_requested_skill() {
        let temp = env::temp_dir().join(format!("skill-wrong-root-{}", std::process::id()));
        let skills_dir = temp.join("skills");

        crate::services::workbench::stage_skill_archive(
            &skill_zip_bytes("unexpected-root"),
            &skills_dir.join("requested-skill"),
            None,
        )
        .unwrap();

        assert_eq!(
            fs::read_to_string(skills_dir.join("requested-skill").join("SKILL.md")).unwrap(),
            "# Skill"
        );
        assert!(!skills_dir.join("unexpected-root").exists());
        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn shared_skill_stage_rejects_ambiguous_roots_before_writing() {
        let temp = env::temp_dir().join(format!("skill-extra-root-{}", std::process::id()));
        let skills_dir = temp.join("skills");
        let archive = skill_zip_entries(&[
            ("requested-skill/SKILL.md", "# Requested Skill"),
            ("other-skill/SKILL.md", "# Other Skill"),
        ]);

        let error = crate::services::workbench::stage_skill_archive(
            &archive,
            &skills_dir.join("requested-skill"),
            None,
        )
        .unwrap_err();

        assert_eq!(error, "Package has ambiguous manifest roots");
        assert!(!skills_dir.join("requested-skill").exists());
        assert!(!skills_dir.join("other-skill").exists());
        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn shared_skill_stage_ignores_macos_metadata_when_remapping_archive_root() {
        let temp = env::temp_dir().join(format!("skill-macos-metadata-{}", std::process::id()));
        let skills_dir = temp.join("skills");
        let archive = skill_zip_entries(&[
            ("unexpected-root/SKILL.md", "# Requested Skill"),
            ("__MACOSX/._unexpected-root", "metadata"),
            ("__MACOSX/unexpected-root/._SKILL.md", "metadata"),
        ]);

        crate::services::workbench::stage_skill_archive(
            &archive,
            &skills_dir.join("requested-skill"),
            None,
        )
        .unwrap();

        assert_eq!(
            fs::read_to_string(skills_dir.join("requested-skill").join("SKILL.md")).unwrap(),
            "# Requested Skill"
        );
        assert!(!skills_dir.join("__MACOSX").exists());
        assert!(!skills_dir.join("unexpected-root").exists());
        let _ = fs::remove_dir_all(temp);
    }

    #[test]
    fn safe_skill_deployment_reason_does_not_expose_untrusted_error_details() {
        let reason = safe_skill_deployment_reason(
            "backend download failed: bearer secret-task-token at https://backend.example",
        );

        assert_eq!(reason, "backend download request failed");
        assert!(!reason.contains("secret-task-token"));
    }
}
