// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::future::Future;

use serde_json::Value;

use crate::local::app_ipc::AppIpcError;

use super::util::{id_field, runtime_task_id};

pub(crate) enum ProjectDispatchError {
    Rejected {
        response: Value,
        explicit_reply_rejection: bool,
    },
    Runtime(AppIpcError),
}

impl ProjectDispatchError {
    fn rejected(message: &str) -> Self {
        Self::Rejected {
            response: serde_json::json!({"success": false, "error": message}),
            explicit_reply_rejection: false,
        }
    }
}

/// Dispatch a single agent for an already claimed project execution.
pub(crate) async fn dispatch_project_task<F>(
    mut payload: Value,
    claimed_task_id: &str,
    dispatch: impl FnOnce(&'static str, Value) -> F,
) -> Result<Value, ProjectDispatchError>
where
    F: Future<Output = Result<Value, AppIpcError>>,
{
    let is_reply = payload["runtimeAction"] == "send";
    let requested_task_id = if is_reply {
        runtime_task_id(&payload)
    } else {
        id_field(&payload, "taskId").or_else(|| id_field(&payload, "task_id"))
    };
    if requested_task_id.as_deref() != Some(claimed_task_id) {
        return Err(ProjectDispatchError::rejected(
            "Project execution target does not match the claimed task",
        ));
    }
    let method = if is_reply {
        // A queue continuation must not acquire the authority of an owner message.
        payload["backgroundContinuation"] = Value::Bool(true);
        "runtime.tasks.send"
    } else {
        "runtime.tasks.create"
    };
    let response = dispatch(method, payload)
        .await
        .map_err(ProjectDispatchError::Runtime)?;
    if response["accepted"] != true || response["success"] == false {
        return Err(ProjectDispatchError::Rejected {
            explicit_reply_rejection: is_reply
                && wegent_protocol::collaboration::issue_reply_explicitly_refused(&response),
            response,
        });
    }
    if !is_reply && response["taskId"].as_str() != Some(claimed_task_id) {
        return Err(ProjectDispatchError::rejected(
            "Runtime created a different task than the claimed project execution",
        ));
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn project_dispatch_requires_admission_for_the_claimed_task() {
        for response in [
            json!({"success": true, "taskId": "claim"}),
            json!({"success": true, "accepted": true, "taskId": "another"}),
        ] {
            let rejected = dispatch_project_task(
                json!({"taskId": "claim"}),
                "claim",
                |method, _| async move {
                    assert_eq!(method, "runtime.tasks.create");
                    Ok(response)
                },
            )
            .await;
            assert!(matches!(
                rejected,
                Err(ProjectDispatchError::Rejected { .. })
            ));
        }

        let response =
            json!({"success": true, "accepted": true, "taskId": "claim", "queued": true});
        assert_eq!(
            dispatch_project_task(json!({"task_id": "claim"}), "claim", |_, _| async {
                Ok(response.clone())
            })
            .await
            .ok(),
            Some(response)
        );
    }

    #[tokio::test]
    async fn project_queue_does_not_dispatch_a_different_task() {
        for payload in [
            json!({"taskId": "another"}),
            json!({"runtimeAction": "send", "address": {"taskId": "another"}}),
        ] {
            let rejected = dispatch_project_task(payload, "claim", |_, _| async {
                panic!("A mismatched queue target must not reach the Runtime");
            })
            .await;
            assert!(matches!(
                rejected,
                Err(ProjectDispatchError::Rejected { .. })
            ));
        }
    }

    #[tokio::test]
    async fn project_queue_continuation_preserves_queued_receipt_without_owner_authority() {
        let payload = json!({
            "runtimeAction": "send", "address": {"taskId": "claim"}, "queueIfBusy": true
        });
        let receipt = dispatch_project_task(payload, "claim", |method, payload| async move {
            assert_eq!(method, "runtime.tasks.send");
            assert_eq!(payload["backgroundContinuation"], true);
            assert_eq!(payload["queueIfBusy"], true);
            Ok(json!({"success": true, "accepted": true, "queued": true}))
        })
        .await;
        assert_eq!(
            receipt.ok().map(|value| value["queued"].clone()),
            Some(json!(true))
        );
    }

    #[tokio::test]
    async fn project_reply_requires_explicit_refusal_to_reopen() {
        for (response, expected) in [
            (json!({"accepted": false, "error": "reply cancelled"}), true),
            (json!({"accepted": false, "pending": true}), false),
            (json!({"success": true}), false),
        ] {
            let result = dispatch_project_task(
                json!({"runtimeAction": "send", "taskId": "claim"}),
                "claim",
                |_, _| async { Ok(response.clone()) },
            )
            .await;
            let Err(ProjectDispatchError::Rejected {
                response: actual,
                explicit_reply_rejection,
            }) = result
            else {
                panic!("An unaccepted reply must never be confirmed");
            };
            assert_eq!(actual, response);
            assert_eq!(explicit_reply_rejection, expected);
        }
    }

    #[tokio::test]
    async fn project_dispatch_preserves_backend_error_values() {
        let error_body = json!({"message": "unable to start", "kind": "provider"});
        let rejected = dispatch_project_task(json!({"taskId": "claim"}), "claim", |_, _| async {
            Ok(json!({"success": false, "accepted": false, "error": error_body}))
        })
        .await;
        let Err(ProjectDispatchError::Rejected { response, .. }) = rejected else {
            panic!("A failed Runtime response must be rejected");
        };
        assert_eq!(response["error"], error_body);
    }
}
