// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::path::{Path, PathBuf};

use wegent_claude_harness::process::{ProtectedClaudeLaunch, ProtectedClaudeOutcome};

use super::super::stand_in_role_delegation::automatic_role_binding_matches;
use super::*;

pub(in crate::runtime_work::handler) const PROTECTED_CLAUDE_SESSION: &str =
    "protectedClaudeSession";
const PROTECTED_TIMEOUT_SECONDS: u64 = 24 * 60 * 60;

struct ProtectedLaunchState {
    workspace: PathBuf,
    directory: Arc<std::fs::File>,
    private_root: PathBuf,
    native_session: Option<String>,
}

pub(in crate::runtime_work::handler) fn supports_protected_turn(
    request: &ExecutionRequest,
    permission_revision: Option<uuid::Uuid>,
    task: &RuntimeTaskLink,
) -> bool {
    if super::super::automatic_turns::is_automatic_input(request) {
        return supports_protected_delegation(request, permission_revision)
            && request
                .extra
                .get("standInDelegation")
                .is_some_and(|delegation| delegation["sourceRoute"].is_null())
            && automatic_role_binding_matches(task, request);
    }
    supports_protected_delegation(request, permission_revision)
        || (request
            .extra
            .get("origin")
            .is_some_and(super::super::stand_in_schedules::protected_schedule_origin)
            && request
                .extra
                .get("standInSchedule")
                .is_some_and(|schedule| {
                    schedule["continuation"] == false && schedule["askBeforeAct"] == true
                })
            && super::super::stand_in_arrangements::arrangement_run_command(request).is_some()
            && supports_protected_policy(request, permission_revision))
}

pub(in crate::runtime_work::handler) fn supports_protected_delegation(
    request: &ExecutionRequest,
    permission_revision: Option<uuid::Uuid>,
) -> bool {
    request
        .extra
        .get("origin")
        .is_some_and(|origin| origin["type"] == "stand_in_task")
        && !request.extra.contains_key("standInSchedule")
        && supports_protected_policy(request, permission_revision)
}

fn supports_protected_policy(
    request: &ExecutionRequest,
    permission_revision: Option<uuid::Uuid>,
) -> bool {
    use crate::protocol::{StandInCommandApproval, StandInPermissionMode};

    cfg!(target_os = "macos")
        && permission_revision.is_some()
        && request
            .stand_in_task_permissions
            .is_some_and(|permissions| {
                permissions.permission_mode == StandInPermissionMode::ReadOnly
                    && matches!(
                        permissions.command_approval,
                        None | Some(StandInCommandApproval::Manual)
                    )
            })
        && crate::runtime_work::util::external_work_policy(request).is_some_and(|policy| {
            policy.workspace == StandInPermissionMode::ReadOnly
                && policy.review == StandInCommandApproval::Manual
                && policy.network == Some(true)
        })
}

impl ShellRuntimeEventSink {
    pub(super) async fn run_protected_claude(
        &self,
        proxy: &local_model_proxy::HarnessTurnRoute,
        builder: ResponsesEventBuilder,
        mut cancel: oneshot::Receiver<()>,
    ) -> Result<ProtectedClaudeOutcome, String> {
        let state = self.prepare_protected_launch_state().await?;
        let model_id = string_field(&self.request.model_config, "model_id")
            .filter(|model| !model.trim().is_empty())
            .ok_or("Protected Claude Code requires a configured model")?;
        // The host selects this installation. Request metadata cannot substitute an executable.
        let executable = PathBuf::from(wegent_runtime_config::executables::resolve_claude_binary())
            .canonicalize()
            .map_err(|_| "The configured Claude Code executable is unavailable")?;

        let (_broker, config) = self
            .bind_hosted_command_tools(
                BTreeMap::from([("shell".to_owned(), PathBuf::from("/bin/sh"))]),
                state.workspace.clone(),
                Arc::clone(&state.directory),
            )
            .await?;
        let broker_bearer = config
            .headers
            .get("Authorization")
            .and_then(|header| header.strip_prefix("Bearer "))
            .ok_or("Protected Claude Code command authority is unavailable")?;
        let prompt = super::super::super::util::prompt_text(&self.request.prompt);
        let protected = ProtectedClaudeLaunch {
            executable,
            private_root: state.private_root,
            workspace: state.workspace,
            workspace_directory: Some(state.directory),
            model_url: proxy.base_url().to_owned(),
            model_id,
            broker_url: config.url,
            broker_bearer: broker_bearer.to_owned(),
            native_session: state.native_session,
            prompt,
            trusted_system_prompt: self.request.system_prompt.clone(),
        };
        if super::super::automatic_turns::is_automatic_input(&self.request) {
            let handler = &self.handler;
            handler
                .validate_automatic_role_launch(
                    &self.local_task_id,
                    &self.request,
                    self.permission_revision,
                )
                .map_err(|error| error.message)?;
            if let Some(admit) =
                handler.automatic_input_admission(&self.local_task_id, &self.request)
            {
                admit()?;
            }
        }
        let run = protected.run(
            PROTECTED_TIMEOUT_SECONDS,
            self.clone(),
            builder,
            (
                self.request.task_id.clone(),
                self.request.subtask_id.clone(),
            ),
        );
        Ok(tokio::select! {
            biased;
            _ = &mut cancel => ProtectedClaudeOutcome {
                outcome: ExecutionOutcome::Cancelled { message: "cancelled".into() },
                native_session: None,
            },
            outcome = wegent_claude_harness::permission::with_tool_approval(Arc::new(self.clone()), run) => outcome,
        })
    }

    async fn prepare_protected_launch_state(&self) -> Result<ProtectedLaunchState, String> {
        let gate = self
            .handler
            .task_send_gate_for_canonical_id(&self.local_task_id);
        let _guard = gate.lock().await;
        if !self
            .handler
            .is_local_task_execution_accepting_notifications(&self.local_task_id, self.execution_id)
        {
            return Err("The protected Claude Code turn ended before launch".into());
        }
        let automatic = super::super::automatic_turns::is_automatic_input(&self.request);

        let (workspace, session) = self
            .handler
            .store
            .read_loaded_task(&self.local_task_id, |link| {
                let origin = crate::runtime_work::util::runtime_origin(&link.runtime_handle)?;
                if !self.task_approval_authority().allows(Some(link))
                    || origin["deviceId"] != self.handler.device_id
                    || (automatic && !automatic_role_binding_matches(link, &self.request))
                {
                    return None;
                }
                Some((
                    link.workspace_path.clone(),
                    (!self.request.new_session)
                        .then(|| string_field(&link.runtime_handle, PROTECTED_CLAUDE_SESSION))
                        .flatten(),
                ))
            })
            .flatten()
            .ok_or("Protected Claude Code authorization changed before launch")?;
        let workspace = Path::new(&workspace);
        if !workspace.is_absolute() {
            return Err("Protected Claude Code requires an existing workspace".into());
        }
        let workspace = workspace
            .canonicalize()
            .map_err(|_| "Protected Claude Code workspace is unavailable")?;
        let directory = Arc::new(
            std::fs::File::open(&workspace)
                .map_err(|_| "Protected Claude Code workspace is unavailable")?,
        );
        let private_root = self.handler.prepare_protected_claude_state(
            &self.local_task_id,
            &workspace,
            &directory,
        )?;
        if self.request.new_session {
            self.handler
                .store
                .update_task_metadata(&self.local_task_id, |link| {
                    let Some(handle) = link.runtime_handle.as_object_mut() else {
                        return;
                    };
                    if let Some(old) = handle.remove(PROTECTED_CLAUDE_SESSION) {
                        if handle
                            .get("executorSession")
                            .is_some_and(|session| session["sessionId"] == old)
                        {
                            handle.remove("executorSession");
                        }
                    }
                })
                .ok_or("Could not clear the previous protected Claude session")?;
        }
        Ok(ProtectedLaunchState {
            workspace,
            directory,
            private_root,
            native_session: session,
        })
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use crate::protocol::StandInTaskPermissions;
    use crate::runtime_work::stand_in_task_permissions::save_task_permissions;

    #[test]
    fn protected_claude_automatic_launch_requires_the_live_saved_role_attempt() {
        let (handler, _root) =
            super::super::super::tests::isolated_runtime_work_handler("protected-claude-role");
        let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
        let role = json!({"root":"root","ancestors":["parent"],"roles":["@primary","specialist"]});
        let origin = json!({
            "type":"stand_in_task","initiatedBy":"stand_in","deviceId":handler.device_id,
            "userId":0,"sourceTaskId":"parent","standInId":"specialist","roleDelegation":role,
        });
        let delegation = json!({
            "userId":0,"sourceTaskId":"parent","roleDelegation":role,"attempt":0
        });
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            "task".into(),
            "/tmp".into(),
            "Protected specialist".into(),
            "claude_code",
        );
        link.runtime_handle = json!({
            "origin":origin, "executionRequest":{"user_id":0,"standInDelegation":delegation}
        });
        let permissions = StandInTaskPermissions::default();
        let revision = uuid::Uuid::new_v4();
        save_task_permissions(&mut link, permissions, revision);
        handler.store.upsert_task(link.clone());
        let intent = json!({
            "roleId":"specialist","sourceTaskId":"parent","sourceDevice":handler.device_id,
            "targetDevice":handler.device_id,"roleDelegation":role,
        });
        store
            .reserve_stand_in_role_request("task", 0, "root", &intent, 16)
            .unwrap();
        let mut request = ExecutionRequest {
            stand_in_task_permissions: Some(permissions),
            extra: serde_json::Map::from_iter([
                ("origin".into(), origin),
                ("standInDelegation".into(), delegation),
                ("standInAutomatic".into(), json!(true)),
                ("useSavedStandInTaskPermissions".into(), json!(true)),
                ("runtime_command_id".into(), json!("task:create")),
                ("taskPermissionRevision".into(), json!(revision.to_string())),
            ]),
            ..Default::default()
        };
        use super::super::super::stand_in_task_permissions::StandInPermissionAdmission;
        use super::super::super::tasks::TaskStartInput;
        use super::super::super::turns::StandInPermissionSource;
        let turn = SpawnTurnRequest::new("task".into(), "claude_code".into(), request.clone());
        for (has_grant, expected) in [
            (true, StandInPermissionSource::SavedTask),
            (false, StandInPermissionSource::SourcePolicy),
        ] {
            let source = StandInPermissionAdmission::NewTask {
                input: TaskStartInput::Other,
                has_grant,
            };
            assert!(source.permission_source(&turn) == expected);
        }
        assert!(supports_protected_turn(&request, Some(revision), &link));
        request
            .extra
            .insert("resource_event_keys".into(), json!(["source-event"]));
        assert!(!supports_protected_turn(&request, Some(revision), &link));
        request.extra.remove("resource_event_keys");
        let mut sink =
            ShellRuntimeEventSink::new(handler.clone(), "claude_code", "task".into(), 1, request);
        sink.requires_task_link = true;
        sink.permission_revision = Some(revision);
        assert!(handler
            .validate_automatic_role_launch("task", &sink.request, sink.permission_revision)
            .is_ok());
        sink.request.extra.get_mut("standInDelegation").unwrap()["attempt"] = json!(1);
        sink.request
            .extra
            .insert("runtime_command_id".into(), json!("task:retry:1"));
        assert!(handler
            .validate_automatic_role_launch("task", &sink.request, sink.permission_revision)
            .is_err());
        sink.request.extra.get_mut("standInDelegation").unwrap()["attempt"] = json!(0);
        sink.request
            .extra
            .insert("runtime_command_id".into(), json!("task:create"));
        sink.permission_revision = Some(uuid::Uuid::new_v4());
        assert!(handler
            .validate_automatic_role_launch("task", &sink.request, sink.permission_revision)
            .is_err());
        sink.permission_revision = Some(revision);
        store
            .request_stand_in_role_cancellation(0, &handler.device_id, "parent", "root", None)
            .unwrap();
        assert!(handler
            .validate_automatic_role_launch("task", &sink.request, sink.permission_revision)
            .is_err());
    }

    #[test]
    fn protected_claude_starts_in_a_private_sandbox_and_resumes_its_own_session() {
        crate::test_env::run_with_executor_home(async {
            use std::os::unix::fs::PermissionsExt;

            let temp = tempfile::tempdir().unwrap();
            let workspace = temp.path().join("workspace");
            std::fs::create_dir(&workspace).unwrap();
            let executable = temp.path().join("claude-fixture");
            let native_id = "11111111-1111-4111-8111-111111111111";
            std::fs::write(
                &executable,
                r#"#!/bin/sh
set -e
test -z "${R86_UNRELATED_HOST_SETTING:-}"
test "$ANTHROPIC_API_KEY" = "wework-local-router"
IFS= read -r message
case "$message" in *protected-fixture*) ;; *) exit 31 ;; esac
seen_resume=false
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--resume" ]; then
    shift
    test "$1" = "11111111-1111-4111-8111-111111111111"
    seen_resume=true
  fi
  shift
done
if [ -f "$HOME/started" ]; then test "$seen_resume" = true; else test "$seen_resume" = false; fi
printf fixture > "$HOME/started"
if (printf unsafe > "$PWD/forbidden") 2>/dev/null; then exit 32; fi
printf '%s\n' '{"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111"}'
printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"fixture completed"}'
"#,
            ).unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
            let _binary =
                crate::test_env::ScalarEnv::set("CLAUDE_BINARY_PATH", executable.to_str().unwrap());
            let _host_env =
                crate::test_env::ScalarEnv::set("R86_UNRELATED_HOST_SETTING", "fixture-only");
            let mut handler = RuntimeWorkRpcHandler::new("device", "unused");
            handler.store = RuntimeWorkStore::new(temp.path().join("tasks.json"));
            let mut link = RuntimeTaskLink::new_pending_with_runtime(
                "task".into(),
                workspace.display().to_string(),
                "Delegated".into(),
                "claude_code",
            );
            let origin = json!({
                "type":"stand_in_task","initiatedBy":"stand_in","deviceId":"device",
                "userId":7,"sourceTaskId":"parent",
            });
            link.runtime_handle = json!({
                "origin":origin,
                "executionRequest":{"user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":"parent"}}
            });
            let permissions = StandInTaskPermissions::default();
            let revision = uuid::Uuid::new_v4();
            save_task_permissions(&mut link, permissions, revision);
            handler.store.upsert_task(link.clone());
            let mut request = ExecutionRequest {
                task_id: "task".into(),
                subtask_id: "turn".into(),
                prompt: json!("protected-fixture"),
                model_config: json!({
                    "model_id":"fixture-model","api_format":"anthropic",
                    "base_url":"http://127.0.0.1:9","api_key":"synthetic"
                }),
                extra: serde_json::Map::from_iter([("origin".into(), origin)]),
                stand_in_task_permissions: Some(permissions),
                ..Default::default()
            };
            let proxy = prepare_claude_model_proxy(&mut request).unwrap();
            assert!(supports_protected_turn(&request, Some(revision), &link));
            let proxy = proxy.unwrap();

            for _ in 0..2 {
                let (cancel, cancelled) = oneshot::channel();
                let (_ended, stopped) = oneshot::channel();
                let generation = handler.start_local_task_execution("task".into(), cancel, stopped);
                let mut sink = ShellRuntimeEventSink::new(
                    handler.clone(),
                    "claude_code",
                    "task".into(),
                    generation,
                    request.clone(),
                );
                sink.requires_task_link = true;
                sink.permission_revision = Some(revision);
                let result = tokio::time::timeout(
                    Duration::from_secs(10),
                    sink.run_protected_claude(
                        &proxy,
                        ResponsesEventBuilder::new("task", "turn", "fixture-model"),
                        cancelled,
                    ),
                )
                .await
                .expect("Protected process must exit")
                .unwrap();
                assert!(
                    matches!(result.outcome, ExecutionOutcome::Completed { .. }),
                    "{:?}",
                    result.outcome
                );
                assert_eq!(result.native_session.as_deref(), Some(native_id));
                handler.store.update_task("task", |link| {
                    link.runtime_handle[PROTECTED_CLAUDE_SESSION] = json!(native_id);
                });
                assert!(!workspace.join("forbidden").exists());
            }
            let (cancel, _cancelled) = oneshot::channel();
            let (_ended, stopped) = oneshot::channel();
            let generation = handler.start_local_task_execution("task".into(), cancel, stopped);
            let mut fresh = ShellRuntimeEventSink::new(
                handler.clone(),
                "claude_code",
                "task".into(),
                generation,
                ExecutionRequest {
                    new_session: true,
                    ..request
                },
            );
            fresh.requires_task_link = true;
            fresh.permission_revision = Some(revision);
            assert!(fresh
                .prepare_protected_launch_state()
                .await
                .unwrap()
                .native_session
                .is_none());
            assert!(handler
                .store
                .read_task("task", |link| {
                    link.runtime_handle.get(PROTECTED_CLAUDE_SESSION).is_none()
                })
                .unwrap());
        });
    }
}
