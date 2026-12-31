// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::path::Path;

use super::*;
use crate::task_runtime::mcp_http::HostedCommandExecution;

pub(in crate::runtime_work::handler) const CLOUD_MODEL_KEY: &str = "protectedAcpCloudModel";
pub(in crate::runtime_work::handler) const SESSION_KEY: &str = "protectedAcpSession";
pub(in crate::runtime_work::handler) const OPENCODE: &str = "acp-opencode";
use crate::agents::runtime_capabilities::acp_tools::COMMAND_SERVER;

pub(super) struct ProtectedTurn {
    pub(super) revision: uuid::Uuid,
    pub(super) cloud_reference: Value,
    pub(super) owner: i64,
}

pub(super) struct BoundLaunch {
    pub(super) launch: Launch,
    pub(super) native_session: Option<String>,
    pub(super) broker: HostedCommandExecution,
    pub(super) _model_proxy: local_model_proxy::HarnessTurnRoute,
}

impl RuntimeWorkRpcHandler {
    pub(super) async fn bind_protected_opencode(
        &self,
        task: &str,
        execution_id: u64,
        provider_revision: &str,
        protected: &ProtectedTurn,
        sink: &ShellRuntimeEventSink,
        request: &ExecutionRequest,
    ) -> Result<BoundLaunch, String> {
        let account = if super::super::automatic_turns::is_automatic_input(request) {
            Some(
                self.validate_saved_task_grant_account(task, request)
                    .map_err(|error| error.message)?
                    .ok_or("Protected OpenCode requires the original account's cloud model")?,
            )
        } else {
            None
        };
        let upstream = self
            .protected_runner_model_upstream(
                "opencode",
                &protected.cloud_reference,
                protected.owner,
                account,
            )
            .await
            .map_err(|error| error.message)?;
        let gate = self.task_send_gate_for_canonical_id(task);
        let _guard = gate.lock().await;
        if !self.is_local_task_execution_accepting_notifications(task, execution_id) {
            return Err("The protected OpenCode turn ended before launch".into());
        }
        let (workspace, session) = self
            .store
            .read_loaded_task(task, |link| {
                let origin = crate::runtime_work::util::runtime_origin(&link.runtime_handle)?;
                if !sink.task_approval_authority().allows(Some(link))
                    || origin["deviceId"] != self.device_id
                    || origin["userId"] != protected.owner
                    || link.runtime_handle["providerInstanceId"] != OPENCODE
                    || link.runtime_handle["providerRevision"] != provider_revision
                    || link.runtime_handle[CLOUD_MODEL_KEY] != protected.cloud_reference
                {
                    return None;
                }
                Some((
                    link.workspace_path.clone(),
                    (!request.new_session)
                        .then(|| string_field(&link.runtime_handle, SESSION_KEY))
                        .flatten(),
                ))
            })
            .flatten()
            .ok_or("Protected OpenCode authorization changed before launch")?;
        let workspace = Path::new(&workspace);
        if !workspace.is_absolute() {
            return Err("Protected OpenCode requires an existing workspace".into());
        }
        let workspace = workspace
            .canonicalize()
            .map_err(|_| "Protected OpenCode workspace is unavailable")?;
        let directory = Arc::new(
            std::fs::File::open(&workspace)
                .map_err(|_| "Protected OpenCode workspace is unavailable")?,
        );
        let private_root = self.prepare_protected_acp_state(
            task,
            &workspace,
            &directory,
            OPENCODE,
            provider_revision,
        )?;
        let executable = tokio::task::spawn_blocking(|| {
            wegent_runtime_config::executables::OPENCODE
                .installed()
                .and_then(|path| path.canonicalize().ok())
        })
        .await
        .map_err(|_| "Could not prepare the protected OpenCode process")?
        .ok_or("The installed OpenCode executable is unavailable")?;
        let model_proxy = local_model_proxy::HarnessTurnRoute::messages(upstream)
            .map_err(|_| "Could not open the protected OpenCode model proxy")?;
        write_model_config(&private_root, model_proxy.base_url())?;

        let mut launch = Launch::protected_opencode(
            executable,
            workspace.clone(),
            private_root,
            directory.clone(),
        )
        .map_err(|_| "Could not prepare the protected OpenCode process")?;
        let (broker, config) = sink
            .bind_hosted_command_tools(
                BTreeMap::from([("shell".to_owned(), PathBuf::from("/bin/sh"))]),
                workspace,
                directory,
            )
            .await?;
        launch.add_http_mcp_server(COMMAND_SERVER, config.url, config.headers);
        if request.new_session {
            self.store
                .update_task_metadata(task, |link| {
                    if let Some(handle) = link.runtime_handle.as_object_mut() {
                        handle.remove(SESSION_KEY);
                    }
                })
                .ok_or("Could not clear the previous protected OpenCode session")?;
        }
        Ok(BoundLaunch {
            launch,
            native_session: session,
            broker,
            _model_proxy: model_proxy,
        })
    }
}

fn write_model_config(root: &Path, endpoint: &str) -> Result<(), String> {
    use std::io::Write;

    let config = json!({
        "autoupdate": false,
        "model": "wework/authorized",
        "small_model": "wework/authorized",
        "enabled_providers": ["wework"],
        "permission": {"*": "deny", "wework_hosted_commands_*": "allow"},
        "provider": {
            "wework": {
                "npm": "@ai-sdk/anthropic",
                "name": "Wework",
                "options": {"baseURL": format!("{endpoint}/v1"), "apiKey": local_model_proxy::API_KEY},
                "models": {"authorized": {"name": "Wework model"}}
            }
        }
    });
    let folder = root.join("config").join("opencode");
    std::fs::create_dir_all(&folder).map_err(|_| "Could not prepare OpenCode configuration")?;
    if folder.canonicalize().ok().as_ref() != Some(&folder) {
        return Err("OpenCode configuration directory changed".into());
    }
    let mut file = tempfile::NamedTempFile::new_in(&folder)
        .map_err(|_| "Could not write OpenCode configuration")?;
    serde_json::to_writer(file.as_file_mut(), &config)
        .map_err(|_| "Could not write OpenCode configuration")?;
    file.flush()
        .map_err(|_| "Could not write OpenCode configuration")?;
    file.persist(folder.join("opencode.json"))
        .map_err(|_| "Could not install OpenCode configuration")?;
    Ok(())
}

pub(in crate::runtime_work::handler) fn save_model_binding(
    link: &mut RuntimeTaskLink,
    payload: &Value,
    initial_permissions: Option<crate::protocol::StandInTaskPermissions>,
    previous_grant: Option<&RuntimeTaskLink>,
) -> Result<(), AppIpcError> {
    if payload.get(CLOUD_MODEL_KEY).is_some() && initial_permissions.is_none() {
        return Err(AppIpcError::new(
            "permission_denied",
            "A cloud model binding must come from the owner’s OpenCode role configuration",
        ));
    }
    let reference = previous_grant
        .and_then(|link| link.runtime_handle.get(CLOUD_MODEL_KEY))
        .or_else(|| payload.get(CLOUD_MODEL_KEY));
    let Some(reference) = reference else {
        return Ok(());
    };
    if link.runtime != "acp"
        || link.runtime_handle["providerInstanceId"] != OPENCODE
        || !crate::runtime_work::stand_in_task_permissions::task_permissions(link)
            .is_some_and(super::is_manual_read_only)
    {
        return Err(super::unsupported_acp_policy());
    }
    let reference = crate::task_runtime::runner_routing::cloud_model_reference(reference)
        .ok_or_else(|| {
            AppIpcError::new(
                "model_unavailable",
                "Choose an authorized cloud model for the OpenCode role",
            )
        })?;
    link.runtime_handle[CLOUD_MODEL_KEY] = reference;
    Ok(())
}
