// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
};

use sha2::{Digest, Sha256};
use tokio::{io::AsyncReadExt, process::Command};
use wegent_claude_harness::permission::ToolApproval;
use wegent_local_task_store::ApprovedCommandClaim;
use wegent_subprocess::GroupedChild;

use super::*;
use crate::task_runtime::{
    mcp::SpaceMcpClientConfig,
    mcp_http::{self, HostedCommandCallback, HostedCommandExecution, HostedCommandRequest},
};

const OUTPUT_LIMIT: usize = 64 * 1024;
const COMMAND_TIMEOUT: Duration = Duration::from_secs(120);

/// Constructed by the host after resolving an executable in a trusted installation.
#[derive(serde::Serialize)]
struct HostedCommand {
    executable: PathBuf,
    arguments: Vec<String>,
    workspace: PathBuf,
    #[serde(skip)]
    executable_identity: FileIdentity,
    #[serde(skip)]
    workspace_identity: FileIdentity,
    #[cfg(unix)]
    #[serde(skip)]
    workspace_directory: Arc<std::fs::File>,
}

#[derive(PartialEq, Eq)]
struct FileIdentity {
    #[cfg(unix)]
    device_and_inode: (u64, u64),
    contents: Option<(u64, std::time::SystemTime)>,
}

impl FileIdentity {
    fn read(path: &Path, executable: bool) -> io::Result<Self> {
        Self::from_metadata(path.metadata()?, executable)
    }

    fn from_metadata(metadata: std::fs::Metadata, executable: bool) -> io::Result<Self> {
        if (executable && !metadata.is_file()) || (!executable && !metadata.is_dir()) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Command path is unavailable",
            ));
        }
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            #[cfg(unix)]
            device_and_inode: (metadata.dev(), metadata.ino()),
            contents: if executable {
                Some((metadata.len(), metadata.modified()?))
            } else {
                None
            },
        })
    }
}

impl HostedCommand {
    fn create(executable: &Path, arguments: Vec<String>, workspace: &Path) -> io::Result<Self> {
        if !executable.is_absolute() || !workspace.is_absolute() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Absolute paths required",
            ));
        }
        let executable = executable.canonicalize()?;
        let workspace = workspace.canonicalize()?;
        let executable_identity = FileIdentity::read(&executable, true)?;
        let workspace_identity = FileIdentity::read(&workspace, false)?;
        #[cfg(unix)]
        let workspace_directory = {
            use std::os::unix::fs::MetadataExt;
            let directory = std::fs::File::open(&workspace)?;
            let metadata = directory.metadata()?;
            if !metadata.is_dir()
                || (metadata.dev(), metadata.ino()) != workspace_identity.device_and_inode
            {
                return Err(io::Error::other(
                    "Command workspace changed while opening it",
                ));
            }
            Arc::new(directory)
        };
        Ok(Self {
            executable,
            arguments,
            workspace,
            executable_identity,
            workspace_identity,
            #[cfg(unix)]
            workspace_directory,
        })
    }

    fn process(&self) -> Command {
        let mut command = Command::new(&self.executable);
        command
            .args(&self.arguments)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let directory = Arc::clone(&self.workspace_directory);
            // fchdir is async-signal-safe and uses the directory opened before approval.
            unsafe {
                command.pre_exec(move || {
                    if libc::fchdir(directory.as_raw_fd()) == 0 {
                        Ok(())
                    } else {
                        Err(io::Error::last_os_error())
                    }
                });
            }
        }
        command
    }
}

impl ShellRuntimeEventSink {
    pub(in crate::runtime_work::handler) async fn bind_hosted_command_tools(
        &self,
        executables: BTreeMap<String, PathBuf>,
        workspace: PathBuf,
        directory: Arc<std::fs::File>,
    ) -> Result<(HostedCommandExecution, SpaceMcpClientConfig), String> {
        if !cfg!(unix) {
            return Err("Hosted command workspace identity is unavailable on this platform".into());
        }
        mcp_http::ensure_space_mcp_http_endpoint().await?;
        let executable_ids = executables.keys().cloned().collect();
        let sink = self.clone();
        let execute: HostedCommandCallback =
            Arc::new(move |request: HostedCommandRequest, revocation| {
                let sink = sink.clone();
                let executable = executables.get(&request.executable_id).cloned();
                let workspace = workspace.clone();
                let directory = Arc::clone(&directory);
                Box::pin(async move {
                    let executable = executable.ok_or("Unknown host command executable")?;
                    sink.execute_hosted_command(
                        request.request_id,
                        &executable,
                        request.arguments,
                        revocation,
                        &workspace,
                        &directory,
                    )
                    .await
                })
            });
        mcp_http::register_hosted_command_execution(executable_ids, execute)
    }

    /// Call only from a live, turn-scoped provider capability that owns the trusted executable.
    async fn execute_hosted_command(
        &self,
        request_id: uuid::Uuid,
        executable: &Path,
        arguments: Vec<String>,
        revocation: tokio::sync::watch::Receiver<bool>,
        expected_workspace: &Path,
        expected_directory: &std::fs::File,
    ) -> Result<Value, String> {
        if *revocation.borrow() {
            return Err("The approved command's turn ended".into());
        }
        let policy = crate::runtime_work::util::external_work_policy(&self.request);
        if self.request.stand_in_task_permissions.is_none()
            || !policy.is_some_and(|policy| {
                policy.review == crate::protocol::StandInCommandApproval::Manual
            })
        {
            return Err("This task has no manual command authority".into());
        }
        let (owner, workspace) = self.hosted_command_binding()?;
        let action = HostedCommand::create(executable, arguments, Path::new(&workspace))
            .map_err(|error| format!("Could not prepare the approved command: {error}"))?;
        let expected_identity = expected_directory
            .metadata()
            .and_then(|metadata| FileIdentity::from_metadata(metadata, false))
            .map_err(|error| error.to_string())?;
        if action.workspace != expected_workspace || action.workspace_identity != expected_identity
        {
            return Err("The command workspace no longer matches this execution".into());
        }
        let approved_input = serde_json::to_value(&action).map_err(|error| error.to_string())?;
        let digest = format!(
            "{:x}",
            Sha256::digest(approved_input.to_string().as_bytes())
        );
        let request = request_id.to_string();
        let store = LocalTaskStore::open(self.handler.task_store_path.as_ref())
            .map_err(|error| error.to_string())?;
        let binding = (owner, workspace);
        let gate = self
            .handler
            .task_send_gate_for_canonical_id(&self.local_task_id);
        {
            let _guard = gate.lock().await;
            if self.hosted_command_binding()? != binding {
                return Err("The approved command or workspace changed".into());
            }
            if let Some(result) = store
                .read_approved_command_result(owner, &self.local_task_id, &request, &digest)
                .map_err(|error| error.to_string())?
            {
                return self
                    .with_live_hosted_command(&revocation, || result)
                    .ok_or_else(|| "The approved command's turn ended".into());
            }
        }
        if !self
            .decide(
                format!("hosted-command-{request}"),
                "Run command".into(),
                approved_input,
            )
            .await
        {
            return Err("The command was not approved".into());
        }

        let (mut child, claim) = {
            let _schedule = self
                .handler
                .lock_schedule_operation_for_request(&self.request)
                .await;
            let _guard = gate.lock().await;
            if self.hosted_command_binding()? != binding {
                return Err("The approved command or workspace changed".into());
            }
            let claim = match store
                .claim_approved_command(owner, &self.local_task_id, &request, &digest)
                .map_err(|error| error.to_string())?
            {
                ApprovedCommandClaim::Completed(result) => {
                    return self
                        .with_live_hosted_command(&revocation, || result)
                        .ok_or_else(|| "The approved command's turn ended".into());
                }
                ApprovedCommandClaim::Start(claim) => claim,
            };
            let launch = self
                .with_live_hosted_command(&revocation, || {
                    action
                        .paths_are_current()
                        .then(|| GroupedChild::spawn(&mut action.process()))
                })
                .flatten();
            let Some(launch) = launch else {
                store
                    .abandon_unstarted_command(&claim)
                    .map_err(|error| error.to_string())?;
                return Err(
                    "The approved command's turn ended or its paths changed before launch".into(),
                );
            };
            // Process creation can fail after the operating system has created a child.
            // Keep the receipt uncertain unless we know no process was started.
            let child =
                launch.map_err(|_| "The approved command could not start with a known outcome")?;
            (child, claim)
        };

        let result = tokio::time::timeout(COMMAND_TIMEOUT, command_result(&mut child))
            .await
            .map_err(|_| "The approved command timed out with an unknown outcome")?
            .map_err(|_| "The approved command did not produce a known outcome")?;
        store
            .complete_approved_command(&claim, &result)
            .map_err(|error| error.to_string())?;
        let _guard = gate.lock().await;
        if self.hosted_command_binding()? != binding {
            return Err("The approved command or workspace changed".into());
        }
        self.with_live_hosted_command(&revocation, || result)
            .ok_or_else(|| "The approved command's turn ended".into())
    }

    fn with_live_hosted_command<T>(
        &self,
        revocation: &tokio::sync::watch::Receiver<bool>,
        run: impl FnOnce() -> T,
    ) -> Option<T> {
        let active = self.handler.active_local_executions.lock().unwrap();
        let revoked = revocation.borrow();
        (!*revoked
            && active.get(&self.local_task_id).is_some_and(|control| {
                control.execution_id == self.execution_id && !control.stop_requested
            }))
        .then(run)
    }

    fn hosted_command_binding(&self) -> Result<(i64, String), String> {
        if !self
            .handler
            .is_local_task_execution_accepting_notifications(&self.local_task_id, self.execution_id)
        {
            return Err("The approved command's turn already ended".into());
        }
        self.handler
            .validate_protected_schedule_authority(&self.request, &self.local_task_id)?;
        let binding = self
            .handler
            .store
            .read_loaded_task(&self.local_task_id, |link| {
                if !self.task_approval_authority().allows(Some(link)) {
                    return None;
                }
                let origin = crate::runtime_work::util::runtime_origin(&link.runtime_handle)?;
                (origin["deviceId"] == self.handler.device_id)
                    .then_some((origin["userId"].as_i64()?, link.workspace_path.clone()))
            })
            .flatten();
        binding.ok_or_else(|| "The command's task authorization changed".into())
    }
}

impl HostedCommand {
    fn paths_are_current(&self) -> bool {
        self.executable
            .canonicalize()
            .is_ok_and(|path| path == self.executable)
            && FileIdentity::read(&self.executable, true)
                .is_ok_and(|identity| identity == self.executable_identity)
            && self
                .workspace
                .canonicalize()
                .is_ok_and(|path| path == self.workspace)
            && FileIdentity::read(&self.workspace, false)
                .is_ok_and(|identity| identity == self.workspace_identity)
    }
}

async fn command_result(child: &mut GroupedChild) -> io::Result<Value> {
    let stdout = child
        .take_stdout()
        .ok_or_else(|| io::Error::other("Missing stdout"))?;
    let stderr = child
        .take_stderr()
        .ok_or_else(|| io::Error::other("Missing stderr"))?;
    let ((stdout, stdout_truncated), (stderr, stderr_truncated)) =
        tokio::try_join!(read_output(stdout), read_output(stderr))?;
    let status = child.wait_and_terminate_group().await?;
    Ok(json!({
        "exitCode": status.code(), "success": status.success(),
        "stdout": stdout, "stderr": stderr,
        "stdoutTruncated": stdout_truncated, "stderrTruncated": stderr_truncated,
    }))
}

async fn read_output(mut pipe: impl tokio::io::AsyncRead + Unpin) -> io::Result<(String, bool)> {
    let mut kept = Vec::new();
    let mut truncated = false;
    let mut chunk = [0; 8192];
    loop {
        let count = pipe.read(&mut chunk).await?;
        if count == 0 {
            return Ok((String::from_utf8_lossy(&kept).into_owned(), truncated));
        }
        let count_kept = count.min(OUTPUT_LIMIT - kept.len());
        kept.extend_from_slice(&chunk[..count_kept]);
        truncated |= count_kept < count;
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn hosted_command_runs_exact_approval_once_and_rechecks_before_spawn() {
        crate::test_env::run_with_executor_home(assert_hosted_command_approval(false));
    }

    #[test]
    fn hosted_command_rechecks_schedule_edited_after_approval() {
        crate::test_env::run_with_executor_home(assert_hosted_command_approval(true));
    }

    async fn assert_hosted_command_approval(scheduled: bool) {
        use crate::protocol::StandInTaskPermissions;
        use crate::runtime_work::stand_in_task_permissions::save_task_permissions;

        let root = tempfile::tempdir().unwrap();
        let (events, mut receiver) = broadcast::channel(32);
        let mut handler = RuntimeWorkRpcHandler::with_event_sender("device", "unused", events);
        handler.store = RuntimeWorkStore::new(root.path().join("tasks.json"));
        handler.task_store_path = Arc::new(root.path().join("stand-in.sqlite"));
        let mut task_id = "task".to_owned();
        let mut schedule = None;
        let mut arrangement = None;
        if scheduled {
            use crate::runtime_work::automations::{Automation, AutomationStore};
            handler.automation_store = AutomationStore::new(root.path().join("automations.json"));
            let store = LocalTaskStore::open(handler.task_store_path.as_ref()).unwrap();
            let mut settings = store.personal_stand_in(7, "device").unwrap();
            settings["primary"] = json!({"enabled":true,"prompt":"","preferences":"",
                "calendar":{"policy":{"automatic":true,"askBeforeAct":true}}});
            let settings = store.save_personal_stand_in(7, "device", settings).unwrap();
            let entry: Automation = serde_json::from_value(json!({
                "id":"schedule","version":0,"name":"Review","prompt":"Review",
                "schedule":{"type":"cron","expression":"0 9 * * *"},
                "taskPayload":{"runtime":"claude_code"},
                "taskRequest":{"deviceId":"device","standInOwner":{"userId":7,"roleId":"@primary"}}
            }))
            .unwrap();
            handler.automation_store.create(entry).unwrap();
            let (entry, run) = handler
                .automation_store
                .start_manual_run("schedule")
                .unwrap();
            task_id = run.coordination.as_ref().unwrap().task_id.clone();
            schedule = Some((
                json!({"id":entry.id,"version":entry.version,"runId":run.id,
                "userId":7,"roleId":"@primary","settingsVersion":settings["version"],
                "manual":true,"continuation":false,"askBeforeAct":true}),
                format!("arrangement-run:{}", run.id),
            ));
            arrangement = Some(entry);
        }
        let mut link = RuntimeTaskLink::new_pending_with_runtime(
            task_id.clone(),
            root.path().display().to_string(),
            "Delegation".into(),
            "claude_code",
        );
        let mut origin = json!({
            "type":"stand_in_task","initiatedBy":"stand_in","deviceId":"device",
            "userId":7,"sourceTaskId":"parent",
        });
        link.runtime_handle = json!({
            "origin":origin,
            "executionRequest":{
                "user_id":7,"standInDelegation":{"userId":7,"sourceTaskId":"parent"}
            }
        });
        let mut permissions = StandInTaskPermissions::default();
        let mut extra = serde_json::Map::new();
        if let Some((schedule, command_id)) = schedule {
            origin = json!({"type":"stand_in_schedule","initiatedBy":"stand_in",
                "deviceId":"device","userId":7,"standInId":"@primary",
                "automationId":"schedule","askBeforeAct":true});
            link.runtime_handle = json!({"origin":origin,
                "executionRequest":{"user_id":7,"standInSchedule":schedule}});
            extra.insert("standInSchedule".into(), schedule);
            extra.insert("runtime_command_id".into(), json!(command_id));
            extra.insert("user_id".into(), json!(7));
            permissions.command_approval = Some(crate::protocol::StandInCommandApproval::Manual);
        }
        extra.insert("origin".into(), origin);
        let revision = uuid::Uuid::new_v4();
        save_task_permissions(&mut link, permissions, revision);
        handler.store.upsert_task(link);
        let (cancel, _cancelled) = oneshot::channel();
        let (_stopped, stop) = oneshot::channel();
        let generation = handler.start_local_task_execution(task_id.clone(), cancel, stop);
        let mut sink = ShellRuntimeEventSink::new(
            handler.clone(),
            "claude_code",
            task_id.clone(),
            generation,
            ExecutionRequest {
                subtask_id: "turn".into(),
                stand_in_task_permissions: Some(permissions),
                extra,
                ..Default::default()
            },
        );
        sink.requires_task_link = true;
        sink.permission_revision = Some(revision);
        if scheduled {
            let mut stripped = sink.request.clone();
            stripped.extra.remove("standInSchedule");
            stripped.extra.remove("origin");
            assert_eq!(
                handler.validate_protected_schedule_authority(&stripped, &task_id),
                Err("Protected execution requires its saved arrangement".into())
            );
        }

        let args = ["-c", "printf x >> marker; printf confirmed"];
        let program = Path::new("/bin/sh");
        let (registration, endpoint) = sink
            .bind_hosted_command_tools(
                BTreeMap::from([("fixture".into(), program.to_path_buf())]),
                root.path().canonicalize().unwrap(),
                Arc::new(std::fs::File::open(root.path()).unwrap()),
            )
            .await
            .unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let discovery = client
            .post(&endpoint.url)
            .header("Authorization", &endpoint.headers["Authorization"])
            .json(&json!({"jsonrpc":"2.0","id":42,"method":"tools/list"}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            discovery.json::<Value>().await.unwrap()["result"]["tools"][0]["name"],
            "run_command",
        );
        registration.wait_for_tool_discovery().await.unwrap();
        let run_command = |request_id| {
            let body = json!({"jsonrpc":"2.0","id":0,"method":"tools/call","params":{
                "name":"run_command",
                "arguments":{"requestId":request_id,"executableId":"fixture","arguments":args}
            }});
            let request = client
                .post(&endpoint.url)
                .header("Authorization", &endpoint.headers["Authorization"])
                .json(&body);
            async move {
                let response = request.send().await.unwrap();
                if !response.status().is_success() {
                    return Err(response.status().to_string());
                }
                let response = response.json::<Value>().await.unwrap();
                let text = response["result"]["content"][0]["text"].as_str().unwrap();
                if response["result"]["isError"] == true {
                    Err(text.into())
                } else {
                    Ok(serde_json::from_str::<Value>(text).unwrap())
                }
            }
        };
        let marker = root.path().join("marker");
        let completed = uuid::Uuid::new_v4();
        for (request, answer, revise) in [
            (uuid::Uuid::new_v4(), "Decline", false),
            (completed, "Allow", false),
            (uuid::Uuid::new_v4(), "Allow", true),
        ] {
            let run = run_command(request);
            tokio::pin!(run);
            let approval = tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    tokio::select! {
                        outcome = &mut run => panic!("Command returned before review: {outcome:?}"),
                        event = receiver.recv() => {
                            let event = event.unwrap();
                            let item = &event["payload"]["data"]["block"]["render_payload"];
                            if item["requestId"] == format!("hosted-command-{request}") {
                                break item.clone();
                            }
                        }
                    }
                }
            })
            .await
            .expect("The exact command must be shown for approval");
            assert_eq!(approval["toolArguments"]["arguments"], json!(args));
            assert_eq!(
                approval["toolArguments"]["workspace"],
                json!(root.path().canonicalize().unwrap())
            );
            assert_eq!(
                approval["toolArguments"]["executable"],
                json!(program.canonicalize().unwrap())
            );
            if answer == "Decline" {
                assert!(!marker.exists());
            }
            let gate = if scheduled {
                handler.task_send_gate("automation-operation:schedule")
            } else {
                handler.task_send_gate(&task_id)
            };
            let guard = if revise {
                Some(gate.lock().await)
            } else {
                None
            };
            let response = handler.respond_to_shell_approval(&task_id, &json!({
                "requestId":approval["requestId"],"interactionScope":approval["interactionScope"],
                "answers":{"__mcp_approval":{"answers":[answer]}}
            }), true, None).unwrap();
            assert_eq!(response["accepted"], true);

            if revise {
                if let Some(mut entry) = arrangement.clone() {
                    entry.prompt = "Changed during approval".into();
                    handler.automation_store.update(entry).unwrap();
                } else {
                    handler.store.update_task(&task_id, |link| {
                        save_task_permissions(link, permissions, uuid::Uuid::new_v4());
                    });
                }
            }
            drop(guard);
            let result = tokio::time::timeout(Duration::from_secs(3), &mut run)
                .await
                .unwrap();
            if answer == "Decline" {
                assert!(result.unwrap_err().contains("not approved"));
                assert!(!marker.exists());
            } else if revise {
                assert!(result.unwrap_err().contains(if scheduled {
                    "arrangement changed"
                } else {
                    "authorization changed"
                }));
            } else {
                let value = result.unwrap();
                assert_eq!(value["stdout"], "confirmed");
                assert_eq!(value["exitCode"], 0);
                let replay = tokio::time::timeout(Duration::from_secs(2), run_command(request))
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(replay, value);
                assert_eq!(std::fs::read_to_string(&marker).unwrap(), "x");
            }
        }
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "x");
        assert!(run_command(completed)
            .await
            .unwrap_err()
            .contains(if scheduled {
                "arrangement changed"
            } else {
                "authorization changed"
            }));
        drop(registration);
        assert_eq!(
            run_command(uuid::Uuid::new_v4()).await.unwrap_err(),
            "401 Unauthorized"
        );
    }
}
