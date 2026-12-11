//! DingTalk replies retain their existing approval and source-message binding.
use crate::local::app_ipc::AppIpcError;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(crate) async fn reply(
    user: i64,
    source: &Value,
    message: &Value,
    work: &str,
    text: &str,
    mentions: &Value,
    admit: &super::local_connector_auth::ToolAdmission<'_>,
) -> Result<Value, AppIpcError> {
    let args = reply_arguments(source, message, work, text, mentions)?;
    super::local_connector_auth::run_declared_plugin_tool_checked(
        "dingtalk", "dws", user, &args, admit,
    )
    .await
}

pub(crate) async fn reply_send_status(
    user: i64,
    profile: &str,
    task_id: &str,
) -> Result<Value, AppIpcError> {
    let args = [
        "chat",
        "message",
        "query-send-status",
        "--open-task-id",
        task_id,
        "--profile",
        profile,
        "--format",
        "json",
    ]
    .map(str::to_owned);
    run_inquiry_cli(user, profile, &args).await
}

pub(crate) fn status_matches_reply(status: &Value, thread: &str, native_id: &str) -> bool {
    status["success"] == true
        && status["result"]["sendStatus"] == "SUCCESS"
        && status["result"]["openConversationId"] == thread
        && status["result"]["openMessageId"] == native_id
}

pub(crate) async fn send_inquiry(
    source: &Value,
    recipient: &str,
    text: &str,
    uuid: &str,
) -> Result<Value, AppIpcError> {
    let profile = required(source, "profile")?;
    let args = inquiry_arguments(source, recipient, text, uuid)?;
    let user = source["inquiryOwner"]
        .as_i64()
        .filter(|user| *user > 0)
        .ok_or_else(|| {
            AppIpcError::new("permission_denied", "DingTalk inquiry owner is missing")
        })?;
    run_inquiry_cli(user, profile, &args).await
}

async fn run_inquiry_cli(user: i64, profile: &str, args: &[String]) -> Result<Value, AppIpcError> {
    #[cfg(test)]
    if let Some(fixture) = inquiry_cli_fixture::get(profile) {
        return fixture(args.to_vec()).await;
    }
    #[cfg(not(test))]
    let _ = profile;
    super::local_connector_auth::run_declared_plugin_tool("dingtalk", "dws", user, args).await
}

#[cfg(test)]
pub(crate) mod inquiry_cli_fixture {
    use super::*;
    use futures_util::future::BoxFuture;
    use std::collections::hash_map::Entry;
    use std::sync::{Arc, Mutex, OnceLock};

    type Transport =
        Arc<dyn Fn(Vec<String>) -> BoxFuture<'static, Result<Value, AppIpcError>> + Send + Sync>;
    fn fixtures() -> &'static Mutex<std::collections::HashMap<String, Transport>> {
        static FIXTURES: OnceLock<Mutex<std::collections::HashMap<String, Transport>>> =
            OnceLock::new();
        FIXTURES.get_or_init(Default::default)
    }
    pub(crate) struct Guard(String);
    impl Drop for Guard {
        fn drop(&mut self) {
            fixtures().lock().unwrap().remove(&self.0);
        }
    }
    pub(crate) fn install(profile: &str, transport: Transport) -> Guard {
        let duplicate = {
            let mut map = fixtures().lock().unwrap();
            match map.entry(profile.into()) {
                Entry::Vacant(slot) => {
                    slot.insert(transport);
                    false
                }
                Entry::Occupied(_) => true,
            }
        };
        assert!(
            !duplicate,
            "Duplicate DingTalk inquiry fixture registration for profile {profile}"
        );
        Guard(profile.into())
    }
    pub(super) fn get(profile: &str) -> Option<Transport> {
        fixtures().lock().unwrap().get(profile).cloned()
    }
}

fn inquiry_arguments(
    source: &Value,
    recipient: &str,
    text: &str,
    uuid: &str,
) -> Result<Vec<String>, AppIpcError> {
    validate_reply_text(text)?;
    let (flag, target) = match source["kind"].as_str() {
        Some("direct") if source["id"] == recipient => ("--open-dingtalk-id", recipient),
        Some("group") => ("--group", required(source, "id")?),
        _ => {
            return Err(invalid(
                "An inquiry requires an exact direct or group target",
            ));
        }
    };
    let mut args = [
        "chat",
        "message",
        "send",
        flag,
        target,
        "--text",
        text,
        "--ai-tag=true",
        "--uuid",
        uuid,
        "--profile",
        required(source, "profile")?,
        "--format",
        "json",
    ]
    .map(str::to_owned)
    .to_vec();
    if source["kind"] == "group" {
        let ids = mention_ids(source, &json!([recipient]))?;
        if !text.contains(&format!("<@{recipient}>")) {
            return Err(invalid(
                "Include the verified recipient's DingTalk mention in the question",
            ));
        }
        args.extend(["--at-open-dingtalk-ids".into(), ids.join(",")]);
    }
    Ok(args)
}

fn reply_arguments(
    source: &Value,
    message: &Value,
    work: &str,
    text: &str,
    mentions: &Value,
) -> Result<Vec<String>, AppIpcError> {
    validate_reply_text(text)?;
    let mention_ids = mention_ids(source, mentions)?;
    let identity = if mention_ids.is_empty() {
        json!([work, message["id"], text])
    } else {
        json!([work, message["id"], text, mention_ids])
    };
    let uuid = format!("{:x}", Sha256::digest(identity.to_string().as_bytes()));
    let mut args = reply_args(required(source, "profile")?, message, text, &uuid)?;
    if !mention_ids.is_empty() {
        args.extend(["--at-open-dingtalk-ids".into(), mention_ids.join(",")]);
    }
    Ok(args)
}

fn validate_reply_text(text: &str) -> Result<(), AppIpcError> {
    if text.trim().is_empty() || text.len() > 20000 {
        return Err(AppIpcError::new(
            "bad_request",
            "Reply text is required and must fit the message size limit",
        ));
    }
    Ok(())
}

fn reply_args(
    profile: &str,
    message: &Value,
    text: &str,
    attempt: &str,
) -> Result<Vec<String>, AppIpcError> {
    Ok([
        "chat",
        "message",
        "reply",
        "--conversation-id",
        required(message, "conversationId")?,
        "--ref-msg-id",
        required(message, "id")?,
        "--ref-sender",
        required(message, "senderId")?,
        "--text",
        text,
        "--ai-tag=true",
        "--uuid",
        attempt,
        "--profile",
        profile,
        "--format",
        "json",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect())
}

fn mention_ids(source: &Value, mentions: &Value) -> Result<Vec<String>, AppIpcError> {
    if mentions.is_null() {
        return Ok(Vec::new());
    }
    let ids = mentions
        .as_array()
        .filter(|ids| ids.len() <= 30)
        .ok_or_else(|| invalid("Supply at most thirty mentionOpenDingTalkIds"))?;
    if !ids.is_empty() && source["kind"] != "group" {
        return Err(invalid("DingTalk mentions require a group conversation"));
    }
    let mut result = Vec::new();
    for id in ids {
        let id = id
            .as_str()
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 256
                    && !id.chars().any(|c| {
                        c.is_whitespace() || c.is_control() || matches!(c, ',' | '<' | '>' | '@')
                    })
            })
            .ok_or_else(|| {
                invalid("Supply real openDingTalkIds from contact lookup or source messages")
            })?;
        result.push(id.to_owned());
    }
    result.sort();
    result.dedup();
    Ok(result)
}

fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str, AppIpcError> {
    value[key]
        .as_str()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| invalid(&format!("Missing DingTalk {key}")))
}

fn invalid(message: &str) -> AppIpcError {
    AppIpcError::new("dingtalk_response_invalid", message)
}

pub(crate) fn runtime_work_summaries(user: i64, role: Option<&str>) -> Vec<Value> {
    super::store::RuntimeWorkStore::from_env()
        .list_task_summaries(false)
        .into_iter()
        .filter(|task| {
            let origin = &task.runtime_handle["origin"];
            origin["initiatedBy"] == "stand_in"
                && origin["userId"] == user
                && role.is_none_or(|role| origin["standInId"] == role)
        })
        .map(super::response::local_task_json)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(mentions: Value) -> Vec<String> {
        reply_arguments(
            &json!({"kind":"group","profile":"account"}),
            &json!({"id":"message","conversationId":"chat","senderId":"sender"}),
            "work",
            "Please investigate",
            &mentions,
        )
        .unwrap()
    }

    #[test]
    fn successful_dingtalk_send_status_matches_only_the_exact_message_and_conversation() {
        let mut status = json!({"success":true,"result":{
            "sendStatus":"SUCCESS","openConversationId":"thread","openMessageId":"sent"
        }});
        assert!(status_matches_reply(&status, "thread", "sent"));
        assert!(!status_matches_reply(&status, "other-thread", "sent"));
        assert!(!status_matches_reply(&status, "thread", "other-message"));
        status["result"]["sendStatus"] = json!("PENDING");
        assert!(!status_matches_reply(&status, "thread", "sent"));
    }

    fn flag<'a>(args: &'a [String], key: &str) -> &'a str {
        &args[args.iter().position(|value| value == key).unwrap() + 1]
    }

    #[test]
    fn dingtalk_inquiry_send_uses_verified_native_recipient_and_stable_uuid() {
        let source = json!({"kind":"direct","id":"alice","profile":"org:user"});
        let direct = inquiry_arguments(&source, "alice", "Please investigate", "stable").unwrap();
        assert_eq!(&direct[..3], &["chat", "message", "send"]);
        assert_eq!(flag(&direct, "--open-dingtalk-id"), "alice");
        assert_eq!(flag(&direct, "--uuid"), "stable");
        assert!(direct.contains(&"--ai-tag=true".into()));
        assert!(inquiry_arguments(&source, "bob", "Please investigate", "stable").is_err());
        let group = json!({"kind":"group","id":"team","profile":"org:user"});
        assert!(inquiry_arguments(&group, "alice", "Please investigate", "stable").is_err());
        let group =
            inquiry_arguments(&group, "alice", "<@alice> Please investigate", "stable").unwrap();
        assert_eq!(flag(&group, "--group"), "team");
        assert_eq!(flag(&group, "--at-open-dingtalk-ids"), "alice");
    }

    #[test]
    fn replies_forward_structured_mentions_and_preserve_source_and_ai_label() {
        let mentioned = args(json!(["person-b", "person-a", "person-a"]));
        assert_eq!(
            flag(&mentioned, "--at-open-dingtalk-ids"),
            "person-a,person-b"
        );
        assert_eq!(flag(&mentioned, "--conversation-id"), "chat");
        assert_eq!(flag(&mentioned, "--ref-msg-id"), "message");
        assert_eq!(flag(&mentioned, "--ref-sender"), "sender");
        assert_eq!(flag(&mentioned, "--profile"), "account");
        assert!(mentioned.contains(&"--ai-tag=true".into()));
        assert_eq!(mentioned, args(json!(["person-a", "person-b"])));
        assert_ne!(
            flag(&mentioned, "--uuid"),
            flag(&args(Value::Null), "--uuid")
        );
    }

    #[test]
    fn replies_without_mentions_keep_the_existing_idempotency_key() {
        let plain = args(Value::Null);
        assert_eq!(plain, args(json!([])));
        assert!(!plain.contains(&"--at-open-dingtalk-ids".into()));
        assert_eq!(
            flag(&plain, "--uuid"),
            format!(
                "{:x}",
                Sha256::digest(
                    json!(["work", "message", "Please investigate"])
                        .to_string()
                        .as_bytes()
                )
            )
        );
    }

    #[test]
    fn malformed_mentions_and_direct_chat_mentions_fail_before_sending() {
        for input in [
            json!("person"),
            json!([null]),
            json!([""]),
            json!(["a,b"]),
            json!(["@Name"]),
            json!(["<@person>"]),
            json!(["a\nb"]),
            json!(["a b"]),
            json!(vec!["person"; 31]),
        ] {
            assert!(mention_ids(&json!({"kind":"group"}), &input).is_err());
        }
        assert!(mention_ids(&json!({"kind":"direct"}), &json!(["person"])).is_err());
    }
}
