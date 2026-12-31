// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::local::event_stream::{is_local_invalidation, BACKEND_STATUS_CHANGED};

impl<T, R> LocalBackendRunner<T, R>
where
    T: LocalBackendTransport,
    R: TaskRunner,
{
    pub(super) fn notify_backend_status_changed(&self) {
        if let Some(hub) = &self.runtime_event_hub {
            let _ = hub
                .raw_sender()
                .send(json!({"event": BACKEND_STATUS_CHANGED}));
        }
    }

    pub(super) fn start_runtime_event_forwarder(&mut self, event_hub: ExecutorEventHub) {
        if let Some(forwarder) = self.runtime_event_forwarder.take() {
            forwarder.abort();
        }
        let client = self.client.clone();
        let connection_status = Arc::clone(&self.connection_status);
        let cursor = Arc::clone(&self.runtime_event_cursor);
        self.runtime_event_forwarder = Some(tokio::spawn(async move {
            let mut delivered_sequence = cursor.load(Ordering::Acquire);
            loop {
                while !connection_status.load(Ordering::Acquire) {
                    sleep(RUNTIME_EVENT_CONNECTION_POLL_INTERVAL).await;
                }
                let mut subscription = event_hub.subscribe_for_relay(delivered_sequence);
                let mut reconnect = false;
                for event in subscription.replay.drain(..) {
                    if !connection_status.load(Ordering::Acquire) {
                        reconnect = true;
                        break;
                    }
                    let sequence = event_sequence(&event).unwrap_or(delivered_sequence);
                    match relay_event(&client, event).await {
                        Ok(()) => {
                            delivered_sequence = sequence;
                            cursor.fetch_max(delivered_sequence, Ordering::AcqRel);
                        }
                        Err(error) => {
                            connection_status.store(false, Ordering::Release);
                            write_executor_error_line(&format_executor_log(
                                "runtime event relay paused until reconnect",
                                &[("error", error)],
                            ));
                            reconnect = true;
                            break;
                        }
                    }
                }
                if reconnect {
                    while connection_status.load(Ordering::Acquire) {
                        sleep(RUNTIME_EVENT_CONNECTION_POLL_INTERVAL).await;
                    }
                    continue;
                }
                delivered_sequence = delivered_sequence.max(subscription.resume_after);
                cursor.fetch_max(delivered_sequence, Ordering::AcqRel);
                loop {
                    if !connection_status.load(Ordering::Acquire) {
                        break;
                    }
                    match subscription.receiver.recv().await {
                        Ok(event) => {
                            let sequence = event_sequence(&event).unwrap_or(delivered_sequence);
                            if sequence <= delivered_sequence {
                                continue;
                            }
                            match relay_event(&client, event).await {
                                Ok(()) => {
                                    delivered_sequence = sequence;
                                    cursor.fetch_max(delivered_sequence, Ordering::AcqRel);
                                }
                                Err(error) => {
                                    connection_status.store(false, Ordering::Release);
                                    write_executor_error_line(&format_executor_log(
                                        "runtime event relay paused until reconnect",
                                        &[("error", error)],
                                    ));
                                    break;
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => break,
                        Err(broadcast::error::RecvError::Closed) => return,
                    }
                }
            }
        }));
    }
}

async fn relay_event<T: LocalBackendTransport>(
    client: &LocalBackendClient<T>,
    event: Arc<Value>,
) -> Result<(), String> {
    if is_local_invalidation(&event) {
        return Ok(());
    }
    let diagnostic = crate::runtime_work::codex_stream_debug_enabled().then(|| Arc::clone(&event));
    // Only the backend transport takes ownership and can add device-specific fields.
    let payload = client.runtime_event(Arc::unwrap_or_clone(event));
    client.emit_raw_event(RUNTIME_EVENT_EVENT, payload).await?;
    if let Some(envelope) = diagnostic {
        log_terminal_relay(&envelope);
    }
    Ok(())
}

fn log_terminal_relay(envelope: &Value) {
    let payload = &envelope["payload"];
    let name = envelope["event"].as_str().unwrap_or_default();
    let original = payload["originalEvent"].as_str().unwrap_or(name);
    if !matches!(
        original,
        "response.completed" | "response.failed" | "response.incomplete"
    ) {
        return;
    }
    let identity = |field: &str| payload[field].as_str().unwrap_or_default().to_owned();
    log_executor_event(
        "runtime terminal event sent to backend socket",
        &[
            ("event", name.to_owned()),
            ("original_event", original.to_owned()),
            ("task_id", identity("taskId")),
            ("subtask_id", identity("subtaskId")),
            (
                "sequence",
                event_sequence(envelope).unwrap_or_default().to_string(),
            ),
        ],
    );
}
