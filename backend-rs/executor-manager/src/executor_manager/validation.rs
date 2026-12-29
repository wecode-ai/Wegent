// SPDX-License-Identifier: Apache-2.0

//! Shell validation requests use the existing Executor Manager pool.

use super::ExecutorManager;
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Debug)]
pub enum SubmissionFailure {
    Timeout,
    Connection(String),
    Rejected(String),
    Invalid(String),
}

impl From<brz_http::Error> for SubmissionFailure {
    fn from(error: brz_http::Error) -> Self {
        if error.is_timeout() {
            Self::Timeout
        } else {
            Self::Connection(error.without_url().to_string())
        }
    }
}

impl ExecutorManager {
    pub async fn validate_image(
        &self,
        body: &impl serde::Serialize,
        timeout: Duration,
    ) -> Result<Value, SubmissionFailure> {
        let url = format!("{}/executor-manager/images/validate", self.base);
        let response = self
            .archive_client
            .post(url)?
            .header("user-agent", super::SOURCE_USER_AGENT)
            .json(body)
            .timeout(timeout)
            .send()
            .await?;
        if response.status().as_u16() != 200 {
            return Err(SubmissionFailure::Rejected(response.text().await?));
        }
        let bytes = response.bytes().await?;
        serde_json::from_slice(&bytes).map_err(|e| SubmissionFailure::Invalid(e.to_string()))
    }

    /// The validation callback only provides a name, without a task or namespace.
    pub async fn cleanup_validation(&self, name: &str) -> anyhow::Result<()> {
        let url = format!("{}/executor-manager/executor/delete", self.base);
        let response = self
            .client
            .post(url)?
            .header("user-agent", super::SOURCE_USER_AGENT)
            .json(&json!({"executor_name": name}))
            .timeout(Duration::from_secs(10))
            .send()
            .await?;
        anyhow::ensure!(response.status().as_u16() == 200, "cleanup request failed");
        anyhow::ensure!(
            response.json::<Value>().await?["status"] == "success",
            "cleanup rejected"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::executor_manager::archive_request_tests::read_request;
    use std::io::Write;
    use std::net::TcpListener;

    #[tokio::test]
    async fn manager_reports_http_rejection_and_receives_name_only_for_cleanup() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let manager =
            ExecutorManager::new(format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            for (path, status, response) in [
                ("images/validate", "400 Bad Request", "invalid tag"),
                ("executor/delete", "200 OK", r#"{"status":"success"}"#),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_request(&mut stream);
                assert!(request.starts_with(&format!("POST /executor-manager/{path} HTTP/1.1")));
                if path == "executor/delete" {
                    assert!(request.ends_with(r#"{"executor_name":"validator"}"#));
                }
                write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",response.len()).unwrap();
            }
        });
        let failed = manager
            .validate_image(&json!({"image":"ubuntu"}), Duration::from_secs(3))
            .await;
        assert!(matches!(failed, Err(SubmissionFailure::Rejected(text)) if text=="invalid tag"));
        manager.cleanup_validation("validator").await.unwrap();
        server.join().unwrap();
    }
}
