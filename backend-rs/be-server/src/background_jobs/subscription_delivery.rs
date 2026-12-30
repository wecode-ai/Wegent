//! Subscription follower selection and webhook protocols. Delivery is supplementary.
use super::model::{self, Execution};
use crate::config::AuthConfig;
use crate::erp_provider::ErpProvider;
use crate::http_compat::LogRequestId;
use anyhow::{Context, Result, bail};
use base64::Engine;
use brz_http_server::FromHeader;
use brz_mysql::MysqlService;
use brz_mysql::{FromMysqlRow, Json};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::time::Duration;

struct DingTalkContext<'a> {
    mysql: &'a MysqlService,
    erp: &'a dyn ErpProvider,
    http: &'a brz_http::Client,
}

#[derive(FromMysqlRow)]
struct Follow {
    #[mysql(rename = "subscription_follows_follower_user_id")]
    follower_user_id: i64,
    #[mysql(rename = "subscription_follows_config")]
    config: Option<String>,
}
#[derive(FromMysqlRow)]
struct User {
    #[mysql(rename = "users_preferences")]
    preferences: Option<String>,
}
#[derive(FromMysqlRow)]
struct Channel {
    #[mysql(rename = "kinds_json")]
    json: Json<Value>,
}

pub(crate) async fn notify(
    mysql: &MysqlService,
    auth: &AuthConfig,
    erp: &dyn ErpProvider,
    execution: &Execution,
    status: &str,
    directives: &super::directives::Directives,
) -> Result<()> {
    // `_dispatch_notifications` (`task_completion_handler.py:524-529`) reads the
    // active subscription, then resolves the Team its `teamRef` names
    // (`:552-562`). The source builds a `subscription_info` string from the team
    // display name and never uses it, but the read stays part of the block.
    let Some(subscription) = model::subscription(mysql, execution.subscription_id, true).await?
    else {
        return Ok(());
    };
    if let Some(team_ref) = subscription.json.0["spec"]["teamRef"].as_object()
        && let (Some(team_name), Some(namespace)) = (
            team_ref.get("name").and_then(|value| value.as_str()),
            team_ref.get("namespace").and_then(|value| value.as_str()),
        )
    {
        let _display_name: Option<brz_mysql::MysqlRow> = mysql
            .fetch_optional(model::team_display_statement(), (team_name, namespace))
            .await?;
    }
    let name = subscription.json.0["spec"]["displayName"]
        .as_str()
        .filter(|v| !v.is_empty())
        .unwrap_or(&subscription.name);
    let message = public_links(auth, &format_message(name, status, &directives.content))?;
    let http = brz_http::Client::builder()
        .read_timeout(Duration::from_secs(30))
        .build()?;
    let followers: Vec<Follow> = mysql
        .fetch_all(model::accepted_followers_statement(), (subscription.id,))
        .await?;
    for follower in followers {
        let config = follower
            .config
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or(Value::Null);
        let mut channels = notification_channels(&config).peekable();
        if channels.peek().is_none() {
            continue;
        }
        let user: Option<User> = mysql
            .fetch_optional(
                format!(
                    "SELECT users.id AS users_id, users.user_name AS users_user_name, \
                    users.password_hash AS users_password_hash, users.email AS users_email, \
                    users.git_info AS users_git_info, users.is_active AS users_is_active, \
                    users.`role` AS users_role, users.auth_source AS users_auth_source, \
                    users.preferences AS users_preferences, users.created_at AS users_created_at, \
                    users.updated_at AS users_updated_at FROM users WHERE users.id = {} LIMIT 1",
                    follower.follower_user_id
                ),
                (),
            )
            .await?;
        let owner = model::subscription(mysql, execution.subscription_id, true)
            .await?
            .map(|s| s.user_id);
        let bindings = user
            .and_then(|u| u.preferences)
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .unwrap_or(Value::Null);
        for channel_id in channels {
            let binding = &bindings["im_channels"][channel_id.to_string()];
            if !binding.is_object() {
                continue;
            }
            let channel: Option<Channel> = mysql
                .fetch_optional(
                    format!("SELECT {} FROM kinds WHERE kinds.id = {channel_id} AND kinds.kind = 'Messager' AND kinds.is_active = true LIMIT 1",model::kind_projection()),
                    (),
                )
                .await?;
            let Some(channel) = channel else { continue };
            let spec = &channel.json.0["spec"];
            let result = match spec["channelType"].as_str() {
                Some("dingtalk") => {
                    let binding_config = if owner == Some(follower.follower_user_id) {
                        model::subscription(mysql, execution.subscription_id, true)
                            .await?
                            .map(|s| {
                                s.json.0["_internal"]["notification_channel_bindings"]
                                    [channel_id.to_string()]
                                .clone()
                            })
                            .unwrap_or(Value::Null)
                    } else {
                        Value::Null
                    };
                    dingtalk(
                        DingTalkContext {
                            mysql,
                            erp,
                            http: &http,
                        },
                        &spec["config"],
                        binding,
                        &binding_config,
                        name,
                        &message,
                        directives,
                    )
                    .await
                }
                Some("telegram") => telegram(&http, &spec["config"], binding, name, &message).await,
                _ => Ok(()),
            };
            if let Err(error) = result {
                tracing::warn!(execution_id=execution.id,channel_id,%error,"subscription follower notification failed")
            }
        }
    }
    for target in subscription.json.0["spec"]["notificationWebhooks"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if target["enabled"] == false {
            continue;
        }
        if let Err(error) = webhook(&http, target, name, status, &message).await {
            tracing::warn!(execution_id=execution.id,%error,"subscription webhook notification failed")
        }
    }
    Ok(())
}
fn notification_channels(config: &Value) -> impl Iterator<Item = i64> + '_ {
    config["notification_channel_ids"]
        .as_array()
        .filter(|_| config["notification_level"] == "notify")
        .into_iter()
        .flatten()
        .filter_map(Value::as_i64)
}

fn format_message(name: &str, status: &str, summary: &str) -> String {
    if status == "COMPLETED" {
        return summary.into();
    }
    let mut preview = summary.chars().take(300).collect::<String>();
    if summary.chars().count() > 300 {
        preview.push_str("...")
    }
    format!(
        "📬 订阅任务通知\n\n**订阅**: {name}\n\n**状态**: ❌ 执行失败\n\n**错误信息**:\n\n\n{preview}"
    )
}
fn public_links(auth_config: &AuthConfig, text: &str) -> Result<String> {
    let regex = regex::Regex::new(r"/api/attachments/(\d+)/download")?;
    let frontend = crate::config::env_or_dotenv("FRONTEND_URL")
        .unwrap_or_else(|| "http://localhost:3000".into());
    let external = crate::config::env_or_dotenv("TASK_NOTIFICATION_URL").filter(|v| !v.is_empty());
    let mut result = String::new();
    let mut offset = 0;
    for captures in regex.captures_iter(text) {
        let m = captures.get(0).unwrap();
        result.push_str(&text[offset..m.start()]);
        let id = captures[1].parse::<i64>()?;
        let token = wegent_attachment_links::generate_public_attachment_token(
            auth_config,
            id,
            chrono::Duration::days(7),
            Utc::now(),
        )?;
        let url = download_notification_url(&frontend, external.as_deref(), &token);
        result.push_str(&url);
        offset = m.end();
    }
    result.push_str(&text[offset..]);
    Ok(result)
}

fn download_notification_url(frontend: &str, external: Option<&str>, token: &str) -> String {
    let inner = frontend.trim_end_matches('/');
    let Some(outer) = external.map(|url| url.trim_end_matches('/')) else {
        return format!("{inner}/download/shared?token={token}");
    };
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("target", "download/shared")
        .append_pair("token", token)
        .append_pair("inner", inner)
        .append_pair("outer", outer)
        .finish();
    format!("{outer}/jump?{query}")
}

fn secret(value: &Value, key: &str) -> Result<String> {
    let Some(raw) = value[key].as_str().filter(|v| !v.is_empty()) else {
        return Ok(String::new());
    };
    // Subscription webhook signing keys carry the source's ENC: marker; IM
    // channel credentials are stored encrypted without it. Decrypt both, but
    // keep the stored value when an ENC-marked value is not a readable
    // ciphertext (a plaintext key may itself start with ENC:).
    let decrypted = match raw.strip_prefix("ENC:") {
        Some(encrypted) => {
            let decrypted = wegent_identity::sensitive_data::decrypt_sensitive_data(encrypted)
                .map_err(|_| anyhow::anyhow!("Notification credential decryption failed"))?;
            if decrypted == encrypted {
                raw.to_owned()
            } else {
                decrypted
            }
        }
        None => wegent_identity::sensitive_data::decrypt_sensitive_data(raw)
            .map_err(|_| anyhow::anyhow!("Notification credential decryption failed"))?,
    };
    Ok(decrypted)
}
fn notification_http_error(
    status: u16,
    follower_operation: Option<&'static str>,
    headers: &brz_http::reqwest::header::HeaderMap,
) -> anyhow::Error {
    let Some(operation) = follower_operation else {
        return anyhow::anyhow!("Notification returned HTTP {status}");
    };
    // URLs may embed credentials. Only expose the static operation and a safe correlation ID.
    let request_id = ["x-acs-request-id", "x-request-id"]
        .into_iter()
        .find_map(|name| {
            LogRequestId::from_header(headers.get(name)?.as_bytes())
                .ok()?
                .0
        })
        .unwrap_or("-");
    anyhow::anyhow!(
        "Notification returned HTTP {status} operation={operation} request_id={request_id}"
    )
}

async fn post(
    http: &brz_http::Client,
    url: &str,
    payload: &Value,
    header: Option<(&str, &str)>,
    follower_operation: Option<&'static str>,
) -> Result<Value> {
    let mut request = http.post(url)?.json(payload);
    if let Some((name, value)) = header {
        request = request.header(name, value)
    }
    let response = request.send().await?;
    if !response.status().is_success() {
        return Err(notification_http_error(
            response.status().as_u16(),
            follower_operation,
            response.headers(),
        ));
    }
    let bytes = response.bytes().await?;
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    Ok(serde_json::from_slice(&bytes)?)
}
fn sign(key: &str, message: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC accepts every key");
    mac.update(message.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
}
async fn webhook(
    http: &brz_http::Client,
    value: &Value,
    name: &str,
    _status: &str,
    message: &str,
) -> Result<()> {
    let endpoint = value["url"].as_str().context("Webhook URL missing")?;
    let signing = secret(value, "secret")?;
    let mut url = endpoint.to_owned();
    let mut header = None;
    let payload = match value["type"].as_str().unwrap_or("custom") {
        "dingtalk" => {
            if !signing.is_empty() {
                let timestamp = Utc::now().timestamp_millis().to_string();
                let signature = sign(&signing, &format!("{timestamp}\n{signing}"));
                let query = url::form_urlencoded::Serializer::new(String::new())
                    .append_pair("timestamp", &timestamp)
                    .append_pair("sign", &signature)
                    .finish();
                url = format!(
                    "{endpoint}{}{query}",
                    if endpoint.contains('?') { "&" } else { "?" }
                );
            }
            let mut preview = message.chars().take(20).collect::<String>();
            if message.chars().count() > 20 {
                preview.push_str("...")
            }
            json!({"msgtype":"markdown","markdown":{"title":preview.replace('\n'," ").trim(),"text":format!("### {name}\n\n{message}")}})
        }
        "feishu" => {
            let mut payload = json!({"msg_type":"post","content":{"post":{"zh_cn":{"title":name,"content":[[{"tag":"text","text":message}]]}}}});
            if !signing.is_empty() {
                let time = Utc::now().timestamp().to_string();
                payload["timestamp"] = json!(time);
                payload["sign"] = json!(sign(&format!("{time}\n{signing}"), ""));
            }
            payload
        }
        _ => {
            if !signing.is_empty() {
                header = Some(("X-Webhook-secret", signing.as_str()))
            }
            json!({"content":message,"subscription_name":name,"timestamp":Utc::now().timestamp()})
        }
    };
    let result = post(http, &url, &payload, header, None).await?;
    if value["type"] == "dingtalk" && result["errcode"] != 0 {
        bail!("DingTalk webhook rejected notification")
    }
    if value["type"] == "feishu" && result["code"] != 0 && result["StatusCode"] != 0 {
        bail!("Feishu webhook rejected notification")
    }
    Ok(())
}
async fn telegram(
    http: &brz_http::Client,
    config: &Value,
    binding: &Value,
    name: &str,
    message: &str,
) -> Result<()> {
    let token = secret(config, "bot_token")?;
    if token.is_empty() {
        return Ok(());
    }
    let chat = binding["sender_id"]
        .as_str()
        .and_then(|v| v.parse::<i64>().ok())
        .context("Telegram binding has no chat id")?;
    let result = post(
        http,
        &format!("https://api.telegram.org/bot{token}/sendMessage"),
        &json!({"chat_id":chat,"text":format!("*{name}*\n\n{message}"),"parse_mode":"Markdown"}),
        None,
        Some("telegram.sendMessage"),
    )
    .await?;
    if result["ok"] != true {
        bail!("Telegram rejected notification")
    }
    Ok(())
}
async fn card_token(
    http: &brz_http::Client,
    api: &str,
    client_id: &str,
    client_secret: &str,
) -> Result<String> {
    let result = post(
        http,
        &format!("{api}/v1.0/oauth2/accessToken"),
        &json!({"appKey":client_id,"appSecret":client_secret}),
        None,
        Some("dingtalk.accessToken"),
    )
    .await?;
    result["accessToken"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .context("DingTalk access token missing")
}
async fn dingtalk(
    context: DingTalkContext<'_>,
    config: &Value,
    binding: &Value,
    options: &Value,
    title: &str,
    message: &str,
    directives: &super::directives::Directives,
) -> Result<()> {
    let DingTalkContext { mysql, erp, http } = context;
    let client_id = config["client_id"].as_str().unwrap_or("");
    let client_secret = secret(config, "client_secret")?;
    if client_id.is_empty() || client_secret.is_empty() {
        return Ok(());
    }
    let api = crate::background_jobs::project::notifications::dingtalk_api_base(config);
    let user = binding["sender_staff_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| binding["sender_id"].as_str())
        .unwrap_or("");
    let private = options["bind_private"].as_bool().unwrap_or(true);
    let template = config["card_template_id"]
        .as_str()
        .filter(|s| !s.is_empty());
    if let Some(template) = template {
        if private && !user.is_empty() {
            card(
                http,
                &client_secret,
                client_id,
                template,
                &format!("dtv1.card//IM_ROBOT.{user}"),
                title,
                message,
                &[],
                api,
            )
            .await?;
        }
        if options["bind_group"] == true
            && !directives.silent
            && let Some(group) = options["group_conversation_id"]
                .as_str()
                .filter(|s| !s.is_empty())
        {
            // Only per-message directives create mention targets. The removed
            // static group_mention_user_ids setting must not leak old targets.
            let mentions = mentions(mysql, erp, &directives.mentions).await;
            card(
                http,
                &client_secret,
                client_id,
                template,
                &format!("dtv1.card//IM_GROUP.{group}"),
                title,
                message,
                &mentions,
                api,
            )
            .await?;
        }
    } else if private && !user.is_empty() {
        let token = card_token(http, api, client_id, &client_secret).await?;
        let access = token.as_str();
        let mut preview = message.chars().take(20).collect::<String>();
        if message.chars().count() > 20 {
            preview.push_str("...")
        }
        post(http,&format!("{api}/v1.0/robot/oToMessages/batchSend"),&json!({"robotCode":client_id,"userIds":[user],"msgKey":"sampleMarkdown","msgParam":serde_json::to_string(&json!({"title":preview.replace('\n'," ").trim(),"text":format!("### {title}\n\n{message}")}))?}),Some(("x-acs-dingtalk-access-token",access)),Some("dingtalk.batchSend")).await?;
    }
    Ok(())
}
async fn mentions(
    mysql: &MysqlService,
    erp: &dyn ErpProvider,
    values: &[String],
) -> Vec<(String, String)> {
    let mut result = Vec::new();
    for value in values {
        let (id, provided) = value.split_once(':').unwrap_or((value.as_str(), ""));
        let mut name = provided.to_owned();
        if id.chars().all(|c| c.is_ascii_digit())
            && let Some(employee) = erp.search_employee(id).await
            && let Some(resolved) = employee.name.filter(|value| !value.is_empty())
        {
            name = resolved;
        }
        if id.chars().all(|c| c.is_ascii_digit())
            && name.is_empty()
            && let Ok(Some(user)) = mysql
                .fetch_optional::<_, _, brz_mysql::MysqlRow>(
                    "SELECT email FROM users WHERE user_name=? AND is_active=1 LIMIT 1",
                    (id,),
                )
                .await
            && let Ok(Some(email)) = user.get::<String>("email")
            && let Some(url) =
                crate::config::env_or_dotenv("DINGTALK_USER_INFO_URL").filter(|v| !v.is_empty())
            && let Ok(http) = brz_http::Client::builder()
                .read_timeout(std::time::Duration::from_secs(5))
                .build()
            && let Ok(users) = post(&http, &url, &json!({"emails":[email]}), None, None).await
            && users[0]["notExist"] != true
            && let Some(resolved) = users[0]["NAME"].as_str().filter(|v| !v.is_empty())
        {
            name = resolved.into();
        }
        if name.is_empty() {
            name = id.into()
        }
        result.push((id.into(), name));
    }
    result
}
#[allow(clippy::too_many_arguments)]
async fn card(
    http: &brz_http::Client,
    client_secret: &str,
    robot: &str,
    template: &str,
    space: &str,
    title: &str,
    message: &str,
    mentions: &[(String, String)],
    api: &str,
) -> Result<()> {
    let track = super::super::project::notifications::uuid();
    let content = if mentions.is_empty() {
        message.to_owned()
    } else {
        format!(
            "{}\n\n{message}",
            mentions
                .iter()
                .map(|(_, name)| format!("@{name}"))
                .collect::<Vec<_>>()
                .join(" ")
        )
    };
    let mut payload = json!({"outTrackId":track,"cardTemplateId":template,"openSpaceId":space,"cardData":{"cardParamMap":{"title":title,"content":content,"sys_full_json_obj":"{\"config\":{\"autoLayout\":true}}"}}});
    if space.contains("IM_GROUP") {
        payload["imGroupOpenSpaceModel"] =
            json!({"supportForward":true,"lastMessageI18n":{"ZH_CN":"您收到一条订阅通知"}});
        let at = mentions
            .iter()
            .map(|(id, name)| (id.clone(), json!(name)))
            .collect::<serde_json::Map<String, Value>>();
        payload["imGroupOpenDeliverModel"] = json!({"spaceType":"IM_GROUP","robotCode":robot});
        if !mentions.is_empty() {
            payload["imGroupOpenDeliverModel"]["atUserIds"] = Value::Object(at);
        }
    } else {
        payload["imRobotOpenSpaceModel"] =
            json!({"supportForward":true,"lastMessageI18n":{"ZH_CN":"您收到一条订阅通知"}});
        payload["imRobotOpenDeliverModel"] = json!({"spaceType":"IM_ROBOT"});
    }
    let token = card_token(http, api, robot, client_secret).await?;
    let header = Some(("x-acs-dingtalk-access-token", token.as_str()));
    let result = post(
        http,
        &format!("{api}/v1.0/card/instances/createAndDeliver"),
        &payload,
        header,
        Some("dingtalk.createAndDeliver"),
    )
    .await?;
    if result.get("code").is_some_and(|v| v != "0") {
        bail!("DingTalk card rejected")
    }
    let access = card_token(http, api, robot, client_secret).await?;
    let guid = super::super::project::notifications::uuid();
    let final_frame = json!({"outTrackId":track,"cardTemplateId":template,"openSpaceId":space,"key":"content","content":content,"isFull":true,"guid":guid,"isFinalize":true});
    let response = http
        .put(format!("{api}/v1.0/card/streaming"))?
        .header("x-acs-dingtalk-access-token", access.as_str())
        .json(&final_frame)
        .send()
        .await;
    if let Err(error) = response {
        tracing::warn!(%error,"DingTalk final card frame failed")
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn follower_http_errors_only_include_safe_correlation_metadata() {
        let mut headers = brz_http::reqwest::header::HeaderMap::new();
        headers.insert("x-acs-request-id", "private/request/id".parse().unwrap());
        headers.insert("x-request-id", "trace-42".parse().unwrap());
        let operation = Some("dingtalk.createAndDeliver");
        assert_eq!(
            notification_http_error(500, operation, &headers).to_string(),
            "Notification returned HTTP 500 operation=dingtalk.createAndDeliver request_id=trace-42"
        );
        headers.insert("x-request-id", "a".repeat(129).parse().unwrap());
        assert_eq!(
            notification_http_error(500, operation, &headers).to_string(),
            "Notification returned HTTP 500 operation=dingtalk.createAndDeliver request_id=-"
        );
    }

    #[test]
    fn download_jump_passes_only_base_urls_and_one_token() {
        let inner = "https://internal.example/app/";
        let outer = "https://external.example/";
        let link = download_notification_url(inner, Some(outer), "a.b-c_d");
        let url = url::Url::parse(&link).unwrap();
        assert_eq!(url.path(), "/jump");
        let params = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(params["target"], "download/shared");
        assert_eq!(params["token"], "a.b-c_d");
        assert_eq!(params["inner"], "https://internal.example/app");
        assert_eq!(params["outer"], "https://external.example");
        assert_eq!(
            download_notification_url(inner, None, "a.b-c_d"),
            "https://internal.example/app/download/shared?token=a.b-c_d"
        );
    }

    #[test]
    fn followers_need_an_enabled_channel_before_loading_preferences() {
        for config in [
            json!({"notification_level":"notify"}),
            json!({"notification_level":"notify","notification_channel_ids":[]}),
            json!({"notification_level":"silent","notification_channel_ids":[42]}),
        ] {
            assert!(notification_channels(&config).next().is_none());
        }
        let config = json!({"notification_level":"notify","notification_channel_ids":[42,31]});
        assert_eq!(notification_channels(&config).collect::<Vec<_>>(), [42, 31]);
    }
    #[test]
    fn webhook_signing_key_accepts_the_enc_marker() {
        wegent_identity::sensitive_data::use_test_key();
        let plain = "SECtest-signing-key";
        let encrypted = format!(
            "ENC:{}",
            wegent_identity::sensitive_data::encrypt_sensitive_data(plain).unwrap()
        );
        let stored =
            json!({"url":"https://oapi.dingtalk.com/robot/send?access_token=t","secret":encrypted});
        assert_eq!(secret(&stored, "secret").unwrap(), plain);
        let raw = json!({"url":"u","secret":plain});
        assert_eq!(secret(&raw, "secret").unwrap(), plain);
    }
    #[test]
    fn webhook_signing_key_keeps_unreadable_enc_marked_values() {
        wegent_identity::sensitive_data::use_test_key();
        for value in ["ENC:plain-secret", "ENC:AAAA"] {
            let stored = json!({"url":"u","secret":value});
            assert_eq!(secret(&stored, "secret").unwrap(), value);
        }
    }
    #[test]
    fn credential_decrypts_unprefixed_ciphertext() {
        wegent_identity::sensitive_data::use_test_key();
        let plain = "SECunprefixed-credential";
        let encrypted = wegent_identity::sensitive_data::encrypt_sensitive_data(plain).unwrap();
        assert!(!encrypted.starts_with("ENC:"));
        let stored = json!({"url":"u","secret":encrypted});
        assert_eq!(secret(&stored, "secret").unwrap(), plain);
    }
    #[test]
    fn signatures_use_provider_specific_key_and_message_order() {
        assert_ne!(sign("secret", "1000\nsecret"), sign("1000\nsecret", ""));
        assert_eq!(format_message("日报", "COMPLETED", "### 输出"), "### 输出");
        assert!(format_message("日报", "FAILED", "bad").contains("执行失败"));
    }
}
