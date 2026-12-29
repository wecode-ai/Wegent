// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    CallbackRequest, CallbackResponse, DispatchResources, FastApiError, Outcome, apply_request,
    parse_request, validation_error,
};
use serde_json::{Value, json};
use std::sync::Arc;

#[brz_http_server::post("/api/internal/callback/batch", access = public)]
async fn handle_batch_callback(
    #[inject(dispatch)] state: &Arc<DispatchResources>,
    body: Value,
) -> Result<CallbackResponse, FastApiError> {
    // Validate the entire list before publishing anything. Delivery order matters
    // when a terminal event follows earlier deltas for the same subtask.
    let requests = parse_batch(body).map_err(validation_error)?;
    let mut summary = Summary::default();
    for request in requests {
        summary.record(request.subtask_id, apply_request(state, request).await);
    }
    Ok(summary.response())
}

fn parse_batch(body: Value) -> Result<Vec<CallbackRequest>, Vec<Value>> {
    let Value::Array(items) = body else {
        return Err(vec![
            json!({"loc":["body"],"type":"list_type","msg":"Input should be a valid list","input":body}),
        ]);
    };
    let mut requests = Vec::with_capacity(items.len());
    let mut errors = Vec::new();
    for (index, item) in items.into_iter().enumerate() {
        match parse_request(&item) {
            Ok(request) => requests.push(request),
            Err(details) => {
                for mut detail in details {
                    if let Some(loc) = detail["loc"].as_array_mut() {
                        loc.insert(1, json!(index));
                    }
                    errors.push(detail);
                }
            }
        }
    }
    if errors.is_empty() {
        Ok(requests)
    } else {
        Err(errors)
    }
}

#[derive(Default)]
struct Summary {
    total: usize,
    processed: usize,
    skipped: usize,
    errors: Vec<String>,
}

impl Summary {
    fn record(&mut self, id: i64, outcome: Result<Outcome, FastApiError>) {
        self.total += 1;
        match outcome {
            Ok(Outcome::Delivered) => self.processed += 1,
            Ok(Outcome::Lifecycle | Outcome::Stale) => self.skipped += 1,
            Err(error) => {
                if self.errors.len() < 5 {
                    let reason = error.detail_message().unwrap_or("Internal Server Error");
                    self.errors
                        .push(format!("Error processing event for subtask {id}: {reason}"));
                }
            }
        }
    }

    fn response(self) -> CallbackResponse {
        let (status, message) = if self.errors.is_empty() {
            (
                "ok",
                format!(
                    "Processed {} events, {} skipped",
                    self.processed, self.skipped
                ),
            )
        } else {
            (
                "partial",
                format!(
                    "Processed {}/{} events. Errors: {}",
                    self.processed,
                    self.total,
                    self.errors.join("; ")
                ),
            )
        };
        CallbackResponse {
            status: status.into(),
            message: Some(message),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_all_items_with_indices() {
        let valid = json!({"task_id":1,"subtask_id":2,"event_type":"response.in_progress"});
        let errors = parse_batch(json!([valid, null, 1])).err().unwrap();
        assert_eq!(errors[0]["loc"], json!(["body", 1]));
        assert_eq!(errors[1]["loc"], json!(["body", 2]));
        assert!(parse_batch(valid.clone()).is_err());
        assert_eq!(parse_batch(json!([valid])).unwrap()[0].subtask_id, 2);
    }

    #[test]
    fn empty_and_skipped_events() {
        assert_eq!(
            Summary::default().response().message.as_deref(),
            Some("Processed 0 events, 0 skipped")
        );
        let mut summary = Summary::default();
        summary.record(1, Ok(Outcome::Stale));
        summary.record(2, Ok(Outcome::Lifecycle));
        summary.record(3, Ok(Outcome::Delivered));
        let response = summary.response();
        assert_eq!(response.status, "ok");
        assert_eq!(
            response.message.as_deref(),
            Some("Processed 1 events, 2 skipped")
        );
    }

    #[test]
    fn errors_are_capped_without_losing_later_successes() {
        let mut summary = Summary::default();
        for id in 1..=6 {
            summary.record(id, Err(FastApiError::internal()));
        }
        summary.record(7, Ok(Outcome::Delivered));
        let response = summary.response();
        assert_eq!(response.status, "partial");
        let message = response.message.unwrap();
        assert!(message.starts_with("Processed 1/7 events. Errors: "));
        assert_eq!(message.matches("Error processing event").count(), 5);
        assert!(!message.contains("subtask 6:"));
    }
}
