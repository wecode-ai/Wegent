// SPDX-License-Identifier: Apache-2.0

use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Operation {
    Send,
    Get,
    Cancel,
}

impl Operation {
    pub(super) fn request(self, id: &str, invocation: &str, metadata: &Value) -> Value {
        let previous = &metadata["a2a"];
        let (method, params) = match self {
            Self::Send => {
                let mut message = json!({"role":"ROLE_USER","messageId":invocation,"parts":[{"text":metadata["input"]}]});
                for key in ["taskId", "contextId"] {
                    if previous[key].is_string() {
                        message[key] = previous[key].clone()
                    }
                }
                (
                    "SendMessage",
                    json!({"message":message,"configuration":{
                        "returnImmediately":true,"historyLength":0,"acceptedOutputModes":["text/plain","text/markdown","application/json"]
                    }}),
                )
            }
            Self::Get => (
                "GetTask",
                json!({"id":previous["taskId"],"historyLength":0}),
            ),
            Self::Cancel => ("CancelTask", json!({"id":previous["taskId"]})),
        };
        json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Phase {
    Active,
    Waiting,
    Finished,
}

#[derive(Debug)]
pub(super) struct Update {
    pub reference: Value,
    pub text: String,
    pub status: &'static str,
    pub phase: Phase,
}

fn identifier(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty() && s.len() <= 1024)
}

fn parts(object: &Value) -> Option<String> {
    let parts = object["parts"].as_array()?;
    if parts.is_empty() {
        return None;
    }
    let mut content = Vec::new();
    for part in parts {
        if let Some(text) = part["text"].as_str() {
            content.push(text.to_owned())
        } else if let Some(data) = part.get("data") {
            content.push(data.to_string())
        } else {
            return None;
        }
    }
    Some(content.join("\n"))
}

pub(super) fn decode(
    op: Operation,
    id: &str,
    previous: &Value,
    envelope: &Value,
) -> Option<Update> {
    if envelope["jsonrpc"] != "2.0" || envelope["id"] != id || envelope.get("error").is_some() {
        return None;
    }
    let result = &envelope["result"];
    let update = if op == Operation::Send && result.get("message").is_some() {
        let message = &result["message"];
        if message["role"] != "ROLE_AGENT"
            || result.get("task").is_some()
            || previous["taskId"].is_string()
            || message.get("taskId").is_some()
        {
            return None;
        }
        Update {
            reference: json!({"messageId":identifier(&message["messageId"])?,"contextId":identifier(&message["contextId"])?}),
            text: parts(message)?,
            status: "completed",
            phase: Phase::Finished,
        }
    } else {
        let task = if op == Operation::Send {
            &result["task"]
        } else {
            result
        };
        let state = task["status"]["state"].as_str()?;
        let (status, phase) = match state {
            "TASK_STATE_SUBMITTED" | "TASK_STATE_WORKING" => ("streaming", Phase::Active),
            "TASK_STATE_INPUT_REQUIRED" => ("input_required", Phase::Waiting),
            "TASK_STATE_AUTH_REQUIRED" => ("auth_required", Phase::Waiting),
            "TASK_STATE_COMPLETED" => ("completed", Phase::Finished),
            "TASK_STATE_FAILED" | "TASK_STATE_REJECTED" => ("failed", Phase::Finished),
            "TASK_STATE_CANCELED" => ("cancelled", Phase::Finished),
            _ => return None,
        };
        let mut reference = json!({"state":state,"taskId":identifier(&task["id"])?});
        if let Some(context) =
            identifier(&task["contextId"]).or_else(|| identifier(&previous["contextId"]))
        {
            reference["contextId"] = json!(context);
        }
        let mut text = Vec::new();
        if let Some(message) = task["status"].get("message") {
            text.push(parts(message)?);
        }
        if let Some(artifacts) = task.get("artifacts") {
            let mut ids = Vec::new();
            for artifact in artifacts.as_array()? {
                ids.push(identifier(&artifact["artifactId"])?);
                text.push(parts(artifact)?);
            }
            reference["artifactIds"] = json!(ids);
        }
        Update {
            reference,
            text: text.join("\n\n"),
            status,
            phase,
        }
    };
    if update.text.len() > 60_000
        || ["taskId", "contextId"]
            .iter()
            .any(|k| previous[*k].is_string() && previous[*k] != update.reference[*k])
    {
        return None;
    }

    Some(update)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_reply_and_resumable_task_are_distinct() {
        let envelope = |result: Value| json!({"jsonrpc":"2.0","id":"rpc","result":result});
        let reply = envelope(
            json!({"message":{"role":"ROLE_AGENT","contextId":"c","messageId":"answer","parts":[{"text":"ok"}]}}),
        );
        let direct = decode(Operation::Send, "rpc", &Value::Null, &reply).unwrap();
        assert_eq!(direct.text, "ok");
        assert!(direct.reference.get("taskId").is_none());
        let task = json!({"id":"t","contextId":"c","status":{"state":"TASK_STATE_INPUT_REQUIRED","message":{"parts":[{"text":"Which build?"}]}}});
        let wait = decode(
            Operation::Send,
            "rpc",
            &Value::Null,
            &envelope(json!({"task":task})),
        )
        .unwrap();
        assert_eq!(wait.phase, Phase::Waiting);
        let req =
            Operation::Send.request("rpc", "turn", &json!({"a2a":wait.reference,"input":"1.0"}));
        assert_eq!(req["params"]["message"]["taskId"], "t");
        assert_eq!(req["params"]["message"]["contextId"], "c");
        let finished = envelope(
            json!({"id":"t","contextId":"c","status":{"state":"TASK_STATE_COMPLETED"},"artifacts":[{"artifactId":"r","parts":[{"text":"resolved"}]}]}),
        );
        let report = decode(Operation::Get, "rpc", &wait.reference, &finished).unwrap();
        assert_eq!(report.text, "resolved");
        assert_eq!(report.reference["artifactIds"], json!(["r"]));
        assert!(decode(Operation::Get, "another", &wait.reference, &finished).is_none());
        assert!(decode(Operation::Get, "rpc", &json!({"taskId":"other"}), &finished).is_none());
        assert!(
            decode(
                Operation::Get,
                "rpc",
                &json!({"contextId":"other"}),
                &finished
            )
            .is_none()
        );
        assert_eq!(
            decode(Operation::Cancel, "rpc", &wait.reference, &finished)
                .unwrap()
                .status,
            "completed"
        );
    }
}
