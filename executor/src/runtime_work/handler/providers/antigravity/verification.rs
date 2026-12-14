// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom},
};

use super::*;

const LOG_WINDOW: u64 = 128 * 1024;
const URL_LIMIT: usize = 8192;
const BACKEND_FAILURE: &str = "Failed to make code assist backend request (";

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn check_antigravity_account(
        &self,
    ) -> Result<Value, AppIpcError> {
        let gate =
            self.task_send_gate_for_canonical_id("provider:antigravity:account-verification");
        let _guard = gate.try_lock().map_err(|_| {
            AppIpcError::new(
                "auth_busy",
                "Antigravity account verification is already running",
            )
        })?;
        let handler = self.clone();
        let (generation, provider) =
            tokio::task::spawn_blocking(move || -> Result<_, AppIpcError> {
                Ok((
                    provider_generation(ANTIGRAVITY_ID)?,
                    handler.resolve_acp_provider(ANTIGRAVITY_ID)?,
                ))
            })
            .await
            .map_err(store_error)??;
        let directory = tempfile::tempdir().map_err(verification_io_error)?;
        let log_path = directory.path().join("acp.log");
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let log = options.open(&log_path).map_err(verification_io_error)?;
        // Keep the exact file open while the subprocess owns the diagnostic path.
        let mut launch = provider.launch(directory.path().to_path_buf());
        let path = log_path.to_str().ok_or_else(|| {
            AppIpcError::new(
                "connection_failed",
                "Antigravity diagnostic path is unavailable",
            )
        })?;
        launch.args.extend(["--log-file".into(), path.into()]);
        let session = match tokio::time::timeout(PROBE_TIMEOUT, AcpSession::launch(&launch, None))
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "connection_timed_out",
                    "Antigravity account check timed out",
                )
            })? {
            Ok(session) => Some(session),
            Err(AcpError::AuthenticationRequired) => None,
            Err(_) => {
                return Err(AppIpcError::new(
                    "connection_failed",
                    "Antigravity account check failed",
                ));
            }
        };
        let challenge = tokio::task::spawn_blocking(move || read_validation_error(log))
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "connection_failed",
                    "Antigravity verification could not be read",
                )
            })?
            .map_err(verification_io_error)?;
        let signed_in = session.is_some();
        drop(session);
        let handler = self.clone();
        tokio::task::spawn_blocking(move || -> Result<Value, AppIpcError> {
            if handler.resolve_acp_provider(ANTIGRAVITY_ID)?.revision() != provider.revision()
                || provider_generation(ANTIGRAVITY_ID)? != generation
            {
                return Err(AppIpcError::new(
                    "configuration_changed",
                    "Antigravity configuration changed during verification",
                ));
            }
            if let Some(url) = challenge {
                return Ok(json!({"status":"verification_required","verificationUrl":url}));
            }
            if !signed_in {
                handler.persist_acp_provider(
                    &provider,
                    &Discovery::authentication_required(),
                    generation.as_deref(),
                )?;
                return Ok(json!({"status":"sign_in_required"}));
            }
            Ok(json!({"status":"no_verification_requested"}))
        })
        .await
        .map_err(store_error)?
    }
}

fn verification_io_error(_: std::io::Error) -> AppIpcError {
    AppIpcError::new(
        "connection_failed",
        "Antigravity verification diagnostic is unavailable",
    )
}

fn read_validation_error(mut log: File) -> std::io::Result<Option<String>> {
    let length = log.metadata()?.len();
    log.seek(SeekFrom::Start(length.saturating_sub(LOG_WINDOW)))?;
    let mut bytes = Vec::new();
    log.take(LOG_WINDOW).read_to_end(&mut bytes)?;
    Ok(validation_url(&String::from_utf8_lossy(&bytes)))
}

fn validation_url(log: &str) -> Option<String> {
    let mut offset = log.len();
    log.split_inclusive('\n').rev().find_map(|line| {
        offset -= line.len();
        let line = line.trim_end();
        let (header, request) = line.split_once(BACKEND_FAILURE)?;
        if !header.contains(" http_helpers.go:")
            || !header.ends_with("] ")
            || !request.ends_with(" {")
        {
            return None;
        }
        let body = &log[offset + line.len() - 1..];
        let mut stream = serde_json::Deserializer::from_str(body).into_iter::<Value>();
        let error = stream.next()?.ok()?;
        let error = error.get("error")?;
        if error["code"] != 403 || error["status"] != "PERMISSION_DENIED" {
            return None;
        }
        error["details"].as_array()?.iter().find_map(|detail| {
            let url = detail["metadata"]["validation_url"].as_str()?;
            (detail["@type"] == "type.googleapis.com/google.rpc.ErrorInfo"
                && detail["reason"] == "VALIDATION_REQUIRED"
                && approved_verification_url(url))
            .then(|| url.to_owned())
        })
    })
}

fn approved_verification_url(value: &str) -> bool {
    if value.len() > URL_LIMIT || value.chars().any(char::is_whitespace) {
        return false;
    }
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    if url.origin().ascii_serialization() != "https://accounts.google.com"
        || url.path() != "/v3/signin/continue"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let mut redirect = None;
    for (key, value) in url.query_pairs() {
        if key == "continue" && redirect.replace(value).is_some() {
            return false;
        }
    }
    redirect.as_deref()
        == Some("https://developers.google.com/gemini-code-assist/auth/auth_success_gemini")
}

#[cfg(test)]
mod tests {
    use super::*;

    const VERIFIED: &str = "https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini";

    #[cfg(unix)]
    #[test]
    fn expired_antigravity_session_removes_only_its_models_and_keeps_its_profile() {
        use std::os::unix::fs::PermissionsExt;
        crate::test_env::run_with_executor_home(async {
            let directory = tempfile::tempdir().unwrap();
            let cli = directory.path().join("agy");
            std::fs::write(
                &cli,
                r#"#!/bin/sh
if [ "${1:-}" = "acp" ]; then
    [ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "1" ] || exit 41
    [ -n "$GEMINI_HOME" ] || exit 42
    [ -z "${AGY_ACP_FORCE_FILE_STORAGE+x}" ] || exit 43
    [ -z "${SSH_CONNECTION+x}" ] || exit 44
fi
read -r request
printf '%s\n' '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"mcpCapabilities":{"http":true}}}}'
read -r request
printf '%s\n' '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"Authentication required"}}'
"#,
            )
            .unwrap();
            std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
            let handler = RuntimeWorkRpcHandler::new("mac", "unused");
            let mut provider = AcpProvider::antigravity();
            provider.executable = cli.to_string_lossy().into_owned();
            provider.profile_directory = Some("saved-profile".into());
            let initial = Discovery {
                models: discovered_models(&[]),
                ..Discovery::default()
            };
            handler
                .persist_acp_provider(&provider, &initial, None)
                .unwrap();
            handler
                .persist_acp_provider(&AcpProvider::opencode(), &initial, None)
                .unwrap();

            let (before, models) = read_catalog(false, true).unwrap();
            assert_eq!(before[0]["available"], true);
            assert_eq!(models.len(), 2);
            let discovery = discover(&provider.launch(directory.path().into())).await;
            assert_eq!(discovery.error.as_deref(), Some("authentication_required"));
            let generic = Launch::stdio(
                provider.executable.clone(),
                Vec::new(),
                directory.path().into(),
            );
            assert_eq!(
                discover(&generic).await.error.as_deref(),
                Some("connection_failed")
            );
            let update = json!({
                "id": ANTIGRAVITY_ID,
                "kind": ANTIGRAVITY_ID,
                "executable": provider.executable,
                "workspacePath": directory.path(),
            });
            let unavailable = handler.write_acp_provider(update.clone()).await.unwrap();
            assert_eq!(unavailable["error"], "authentication_required");
            assert_eq!(read_catalog(false, true).unwrap().1.len(), 1);
            let generation = provider_generation(ANTIGRAVITY_ID).unwrap();
            handler
                .persist_acp_provider(&provider, &initial, generation.as_deref())
                .unwrap();
            let cli_script = std::fs::read_to_string(&cli).unwrap();
            std::fs::write(
                &cli,
                cli_script.replace("Authentication required", "Service unavailable"),
            )
            .unwrap();
            let failure = handler.write_acp_provider(update).await.unwrap();
            assert_eq!(failure["error"], "connection_failed");
            assert_eq!(read_catalog(false, true).unwrap().1.len(), 2);
            std::fs::write(&cli, cli_script).unwrap();
            assert_eq!(
                handler.check_antigravity_account().await.unwrap(),
                json!({"status":"sign_in_required"}),
            );

            let (after, models) = read_catalog(false, true).unwrap();
            assert_eq!(after[0]["available"], false);
            assert_eq!(after[0]["error"], "authentication_required");
            assert_eq!(models.len(), 1);
            assert_eq!(models[0]["provider"], "acp-opencode");

            let generation = provider_generation(ANTIGRAVITY_ID).unwrap();
            handler
                .persist_acp_provider(&provider, &initial, generation.as_deref())
                .unwrap();
            let current_generation = provider_generation(ANTIGRAVITY_ID).unwrap().unwrap();
            assert_eq!(read_catalog(false, true).unwrap().1.len(), 2);
            let lease = handler
                .live_acp_sessions
                .acquire(ANTIGRAVITY_ID, &provider.revision());
            handler.mark_antigravity_sign_in_required("stale-revision", &current_generation);
            assert_eq!(read_catalog(false, true).unwrap().1.len(), 2);
            handler.mark_antigravity_sign_in_required(&provider.revision(), "stale-generation");
            assert_eq!(read_catalog(false, true).unwrap().1.len(), 2);
            handler.mark_antigravity_sign_in_required(&provider.revision(), &current_generation);
            assert!(!*lease.revocation().borrow());
            let after_first_mark = provider_generation(ANTIGRAVITY_ID).unwrap().unwrap();
            handler.mark_antigravity_sign_in_required(&provider.revision(), &after_first_mark);
            assert_eq!(
                provider_generation(ANTIGRAVITY_ID).unwrap().as_deref(),
                Some(after_first_mark.as_str()),
                "repeating sign-in expiration must not rewrite an already-marked snapshot"
            );

            handler
                .persist_acp_provider(&provider, &initial, Some(after_first_mark.as_str()))
                .unwrap();
            assert_eq!(read_catalog(false, true).unwrap().1.len(), 2);
            let (events, mut receiver) = tokio::sync::broadcast::channel(16);
            let mut turn_handler =
                RuntimeWorkRpcHandler::with_event_sender_deferred_startup_recovery(
                    "mac", "unused", events, None, None,
                );
            turn_handler.store = crate::runtime_work::store::RuntimeWorkStore::new(
                directory.path().join("tasks.json"),
            );
            let mut link = crate::runtime_work::response::RuntimeTaskLink::new_pending_with_runtime(
                "antigravity-turn".into(),
                directory.path().display().to_string(),
                "Antigravity".into(),
                "acp",
            );
            link.runtime_handle = json!({
                "providerInstanceId": ANTIGRAVITY_ID,
                "providerRevision": provider.revision(),
            });
            turn_handler.store.upsert_task(link);
            let shell = turn_handler
                .prepare_acp_shell(
                    crate::runtime_work::handler::SpawnTurnRequest::new(
                        "antigravity-turn".into(),
                        "acp".into(),
                        crate::protocol::ExecutionRequest {
                            task_id: "antigravity-turn".into(),
                            subtask_id: "subtask-1".into(),
                            prompt: json!("hello"),
                            ..Default::default()
                        },
                    ),
                    None,
                    false,
                    false,
                )
                .unwrap();
            turn_handler.register_shell_turn(shell)();
            let error_message = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let event = receiver.recv().await.unwrap();
                    if event["event"] == "error" {
                        break event["payload"]["data"]["message"]
                            .as_str()
                            .unwrap_or_default()
                            .to_owned();
                    }
                }
            })
            .await
            .expect("expired Antigravity turn must emit terminal error event");
            assert_eq!(
                error_message,
                crate::runtime_work::handler::providers::antigravity::SIGN_IN_REQUIRED_MESSAGE
            );
            let (after_turn, models) = read_catalog(false, true).unwrap();
            assert_eq!(after_turn[0]["available"], false);
            assert_eq!(after_turn[0]["error"], "authentication_required");
            assert_eq!(models.len(), 1);
            let retained = handler.resolve_acp_provider(ANTIGRAVITY_ID).unwrap();
            assert_eq!(retained.profile_directory, provider.profile_directory);
            assert_eq!(retained.revision(), provider.revision());
        });
    }

    #[test]
    fn requires_the_structured_backend_challenge_and_the_google_redirect() {
        let record = |reason, url| {
            format!(
                "I1204 14:04:36.763302 140 http_helpers.go:1080] {BACKEND_FAILURE}request {}\nother output",
                serde_json::to_string_pretty(&json!({"error":{"code":403,"status":"PERMISSION_DENIED","details":[{
                    "@type":"type.googleapis.com/google.rpc.ErrorInfo",
                    "reason":reason,"metadata":{"validation_url":url}
                }]}})).unwrap()
            )
        };
        assert_eq!(
            validation_url(&record("VALIDATION_REQUIRED", VERIFIED)).as_deref(),
            Some(VERIFIED)
        );
        assert!(validation_url(&record("OTHER", VERIFIED)).is_none());
        assert!(validation_url(&record(
            "VALIDATION_REQUIRED",
            "https://accounts.google.com/v3/signin/continue?continue=https://example.com"
        ))
        .is_none());
        assert!(!approved_verification_url(&format!(
            "{VERIFIED}&continue=https://example.com"
        )));
        assert!(!approved_verification_url(&VERIFIED.replace(
            "accounts.google.com",
            "accounts.google.com.example.com"
        )));
    }
}
