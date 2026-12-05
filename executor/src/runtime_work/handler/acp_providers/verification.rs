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
        let gate = self.task_send_gate("provider:antigravity:account-verification");
        let _guard = gate.try_lock().map_err(|_| {
            AppIpcError::new(
                "auth_busy",
                "Antigravity account verification is already running",
            )
        })?;
        let provider = self.resolve_acp_provider(ANTIGRAVITY_ID)?;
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
        let session = tokio::time::timeout(PROBE_TIMEOUT, AcpSession::launch(&launch, None))
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "connection_timed_out",
                    "Antigravity account check timed out",
                )
            })?
            .map_err(|_| {
                AppIpcError::new("connection_failed", "Antigravity account check failed")
            })?;
        let challenge = tokio::task::spawn_blocking(move || read_validation_error(log))
            .await
            .map_err(|_| {
                AppIpcError::new(
                    "connection_failed",
                    "Antigravity verification could not be read",
                )
            })?
            .map_err(verification_io_error)?;
        drop(session);
        if self.resolve_acp_provider(ANTIGRAVITY_ID)?.revision() != provider.revision() {
            return Err(AppIpcError::new(
                "configuration_changed",
                "Antigravity configuration changed during verification",
            ));
        }
        Ok(match challenge {
            Some(url) => json!({"status":"verification_required","verificationUrl":url}),
            None => json!({"status":"no_verification_requested"}),
        })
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
