// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use brz_schedule::{
    Job, JobProvider, JobStatus, Registry, Worker, WorkerOptions, memory::MemoryProvider,
};
use tokio::sync::{Notify, oneshot};
use wegent_job_runtime::{BackgroundJobsClient, config::BackgroundJobsConfig, with_lock_watchdog};

#[test]
fn provider_status_url_appends_one_opaque_job_segment() {
    let url = provider_status_url("https://example.test/api/v3/", "job/123").unwrap();
    assert_eq!(url.path(), "/api/v3/contents/generations/tasks/job%2F123");
}

#[test]
fn estimated_progress_is_monotonic_and_below_completion() {
    assert_eq!(estimate(10, 1, 50), 50);
    assert_eq!(estimate(100, 1, 0), 99);
    assert_eq!(estimate(0, 10000, 0), 99);
    assert!(estimate(0, 1, 0) >= 5);
}

fn input() -> Poll {
    serde_json::from_value(json!({
        "subtask_id":42,"task_id":7,"user_id":3,"job_id":"generation-1",
        "provider_protocol":"seedance","video_block_id":"block-1",
        "model_config":{},"message_id":null,"poll_count":8,"last_progress":60,
        "intent_result":{"generation_mode_id":"text_to_video"},
    }))
    .unwrap()
}

fn client(provider: Arc<MemoryProvider>) -> BackgroundJobsClient {
    let client = BackgroundJobsClient::new(BackgroundJobsConfig {
        scheduler_enabled: false,
        worker_enabled: true,
        shutdown_grace: Duration::from_secs(1),
    });
    client
        .bind_providers(provider.clone(), provider, Default::default())
        .unwrap();
    client
}

#[tokio::test]
async fn worker_shutdown_during_polling_keeps_the_cursor_and_failure_budget() {
    let provider = Arc::new(MemoryProvider::new(4).unwrap());
    let client = client(provider.clone());
    let poll = input();
    let mut job = Job::new("video-poll", super::super::POLL, &poll).unwrap();
    // Even the last available attempt must survive an ordinary process stop.
    job.max_failures = 1;
    provider.submit(job).await.unwrap();
    let started = Arc::new(Notify::new());
    let observed = started.clone();
    let mut registry = Registry::default();
    registry
        .register(super::super::POLL, move |context, payload| {
            let client = client.clone();
            let started = started.clone();
            async move {
                let poll: Poll = serde_json::from_value(payload)?;
                let result = with_lock_watchdog(
                    &client,
                    &context,
                    "wegent:lock:video:poll:42",
                    Duration::from_secs(5),
                    || async move {
                        started.notify_one();
                        std::future::pending::<Result<Completion>>().await
                    },
                )
                .await;
                finish_attempt(&context, &poll, result)
                    .map_err(|error| brz_schedule::Error::Worker(error.to_string()))
            }
        })
        .unwrap();
    let worker = Worker::new(
        provider.clone(),
        registry,
        WorkerOptions {
            shutdown_grace: Duration::from_secs(1),
            ..Default::default()
        },
    )
    .unwrap();
    let (stop, stopped) = oneshot::channel();
    let running = tokio::spawn(async move {
        worker
            .run_until(async {
                let _ = stopped.await;
            })
            .await
    });
    tokio::time::timeout(Duration::from_secs(5), observed.notified())
        .await
        .unwrap();
    let stopping_at = brz_schedule::now_ms();
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let record = provider.get("video-poll").await.unwrap().unwrap();
    assert_eq!(record.status, JobStatus::Queued);
    assert_eq!(record.failures, 0);
    assert_eq!(record.deliveries, 1);
    assert!(record.last_error.is_none());
    assert_eq!(record.job.payload, serde_json::to_value(&poll).unwrap());
    assert!(record.job.run_at_ms >= stopping_at + super::super::interval() * 1000);
}

#[tokio::test]
async fn a_watchdog_error_without_shutdown_still_consumes_a_failed_attempt() {
    let provider = Arc::new(MemoryProvider::new(4).unwrap());
    let mut job = Job::new("video-poll", super::super::POLL, input()).unwrap();
    job.max_failures = 1;
    provider.submit(job).await.unwrap();
    let mut registry = Registry::default();
    registry
        .register(super::super::POLL, |context, payload| async move {
            let poll: Poll = serde_json::from_value(payload)?;
            finish_attempt(
                &context,
                &poll,
                Err(anyhow::anyhow!("business lock ownership lost")),
            )
            .map_err(|error| brz_schedule::Error::Worker(error.to_string()))
        })
        .unwrap();
    Worker::new(provider.clone(), registry, WorkerOptions::default())
        .unwrap()
        .run_once()
        .await
        .unwrap();
    let record = provider.get("video-poll").await.unwrap().unwrap();
    assert_eq!(record.status, JobStatus::Failed);
    assert_eq!(record.failures, 1);
    assert!(
        record
            .last_error
            .unwrap()
            .contains("business lock ownership lost")
    );
}

#[test]
fn unexpected_errors_retry_only_for_cards_with_budget() {
    let mut poll = input();
    poll.card_context = None;
    poll.poll_count = 0;
    assert!(!retry_card(&poll));
    poll.card_context = Some(json!({}));
    assert!(retry_card(&poll));
    poll.poll_count = super::super::maximum();
    assert!(!retry_card(&poll));
}

#[test]
fn provider_request_failures_retry_until_the_budget_is_spent() {
    let mut poll = input();
    poll.provider_failures = 0;
    assert!(!provider_failure_budget_spent(&poll));
    poll.provider_failures = super::super::maximum_provider_failures() - 1;
    assert!(!provider_failure_budget_spent(&poll));
    poll.provider_failures = super::super::maximum_provider_failures();
    assert!(provider_failure_budget_spent(&poll));
}

#[test]
fn legacy_poll_payloads_default_provider_failures_to_zero() {
    let poll = input();
    assert_eq!(poll.provider_failures, 0);
    assert!(!poll.result_pending);
    let encoded = serde_json::to_value(&poll).unwrap();
    assert_eq!(encoded["provider_failures"], 0);
    assert_eq!(encoded["result_pending"], false);
    let decoded: Poll = serde_json::from_value(json!({
        "subtask_id":42,"task_id":7,"user_id":3,"job_id":"generation-1",
        "provider_protocol":"seedance","video_block_id":"block-1",
        "model_config":{},"message_id":null,"poll_count":8,"last_progress":60
    }))
    .unwrap();
    assert_eq!(decoded.provider_failures, 0);
    assert!(!decoded.result_pending);
}

#[test]
fn completed_status_enters_a_result_phase_that_survives_continuations() {
    let mut poll = input();
    poll.provider_failures = 4;
    begin_result_fetch(&mut poll);
    assert!(poll.result_pending);
    assert_eq!(poll.provider_failures, 0);

    poll.provider_failures = 1;
    let resumed: Poll = serde_json::from_value(serde_json::to_value(&poll).unwrap()).unwrap();
    assert!(resumed.result_pending);
    assert_eq!(resumed.provider_failures, 1);
}

#[test]
fn provider_http_errors_retry_only_transient_failures() {
    let status = |code: u16| brz_http::StatusCode::from_u16(code).unwrap();
    for code in [408, 425, 429, 500, 502, 503, 504] {
        let error = provider_http_error(status(code));
        assert!(error.retryable, "HTTP {code} should be retried");
        assert_eq!(
            error.to_string(),
            format!("Video provider returned HTTP {code}")
        );
    }
    for code in [400, 401, 403, 404, 409, 422] {
        let error = provider_http_error(status(code));
        assert!(!error.retryable, "HTTP {code} should not be retried");
        assert_eq!(
            error.to_string(),
            format!("Video provider returned HTTP {code}")
        );
    }
}

#[test]
fn permanent_provider_failures_stop_immediately_and_transient_failures_respect_budget() {
    let mut poll = input();
    poll.provider_failures = 0;
    let unauthorized = ProviderRequestError::permanent("Video provider returned HTTP 401");
    assert_eq!(
        provider_failure_action(&poll, &unauthorized),
        ProviderFailureAction::Fail
    );

    let transient = ProviderRequestError::transient("Video provider returned HTTP 503");
    poll.provider_failures = 1;
    assert_eq!(
        provider_failure_action(&poll, &transient),
        ProviderFailureAction::Retry
    );
    poll.provider_failures = super::super::maximum_provider_failures();
    assert_eq!(
        provider_failure_action(&poll, &transient),
        ProviderFailureAction::Fail
    );
    poll.poll_count = super::super::maximum();
    assert_eq!(
        provider_failure_action(&poll, &transient),
        ProviderFailureAction::Timeout
    );
}

fn spawn_provider_response(status_line: &str, body: &str) -> (String, std::thread::JoinHandle<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let response = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let handle = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() >= deadline {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => return,
            }
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut request = [0_u8; 1024];
        let _ = std::io::Read::read(&mut stream, &mut request);
        let _ = std::io::Write::write_all(&mut stream, response.as_bytes());
    });
    (format!("http://{address}"), handle)
}

#[derive(Clone, Default)]
struct LogCapture(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for LogCapture {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn provider_error_bodies_are_never_logged_or_returned() {
    let capture = LogCapture::default();
    let writer = capture.clone();
    let _logs = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .without_time()
            .with_writer(move || writer.clone())
            .finish(),
    );
    let sensitive_body = "denied for api-key-sensitive-provider-token";
    for (status_line, expected_code, retryable) in [
        ("503 Service Unavailable", 503, true),
        ("429 Too Many Requests", 429, true),
        ("401 Unauthorized", 401, false),
        ("403 Forbidden", 403, false),
    ] {
        let (base_url, server) = spawn_provider_response(status_line, sensitive_body);
        let mut poll = input();
        poll.model_config = json!({"base_url": base_url, "api_key": "test-key"});
        let error = request_with_timeout(&poll, Duration::from_secs(5))
            .await
            .expect_err("non-success status must fail");
        server.join().unwrap();
        log_provider_request_failure(&poll, &error);
        assert_eq!(error.retryable, retryable, "{status_line}");
        assert_eq!(
            error.to_string(),
            format!("Video provider returned HTTP {expected_code}")
        );
        assert!(!error.to_string().contains(sensitive_body));
    }
    let logs = String::from_utf8_lossy(&capture.0.lock().unwrap()).into_owned();
    assert!(logs.contains("Video provider request failed"));
    assert!(!logs.contains(sensitive_body));
}
