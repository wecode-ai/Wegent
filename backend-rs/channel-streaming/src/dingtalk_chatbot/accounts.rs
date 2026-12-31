// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use anyhow::Result;
use brz_mysql::{FromMysqlRow, MysqlService};
use serde_json::{Value, json};

use crate::dingtalk_card_identity::MappedStaff;
use crate::messager_config::active_dingtalk_channel_spec;

use super::ChatbotMessage;

/// Look up the employee represented by the authenticated chatbot message.
pub trait ChatbotUserMapper: Sync {
    fn map_staff(
        &self,
        message: &ChatbotMessage,
    ) -> impl Future<Output = Result<Option<MappedStaff>>> + Send;
}

#[derive(FromMysqlRow)]
struct ActiveAccount {
    id: i64,
    user_name: String,
}

/// A callback paired with the active account selected by its own Messager.
pub struct ResolvedChatbotMessage {
    message: ChatbotMessage,
    account: ActiveAccount,
    created: bool,
}

/// Ordinary text handled by Source's legacy chat branch after routing.
pub struct LegacyChatMessage<'a> {
    pub user_id: i64,
    pub text: &'a str,
    pub title: String,
    pub user_result: Value,
}

impl ResolvedChatbotMessage {
    /// Rebuild a conversation only from a verified, server-owned receipt.
    pub async fn from_card(
        mysql: &MysqlService,
        actor: &crate::dingtalk_card_identity::AuthorizedCardAccount<'_>,
        record: &crate::dingtalk_card_inbox::CardActionRecord,
    ) -> Result<Self> {
        anyhow::ensure!(
            actor.authorizes_record(record),
            "DingTalk card actor mismatch"
        );
        let account = mysql
            .fetch_optional(
                "SELECT id,user_name FROM users WHERE id=? AND is_active=true LIMIT 1",
                (actor.user_id(),),
            )
            .await?
            .ok_or_else(|| anyhow::anyhow!("Inactive card actor"))?;
        let mut data = Value::Object(record.binding.incoming_data.clone());
        data["msgId"] = json!(record.event_id);
        data["senderStaffId"] = json!(record.actor_staff_id);
        Ok(Self {
            message: ChatbotMessage {
                channel_id: record.binding.channel_id,
                stream_message_id: record.event_id.clone(),
                request_id: None,
                data,
                text: record.text.clone(),
                images: Vec::new(),
            },
            account,
            created: false,
        })
    }

    pub fn message(&self) -> &ChatbotMessage {
        &self.message
    }

    pub fn created(&self) -> bool {
        self.created
    }

    pub fn user_id(&self) -> i64 {
        self.account.id
    }

    pub fn user_name(&self) -> &str {
        &self.account.user_name
    }

    /// Input for plain legacy chat after session, quote, device and mode routing.
    pub fn legacy_text(&self) -> Option<LegacyChatMessage<'_>> {
        self.message.eligible_for_legacy_text().then(|| {
            let text = self.message.text();
            let mut prefix = text.chars();
            let title: String = prefix.by_ref().take(30).collect();
            let ending = if prefix.next().is_some() { "..." } else { "" };
            LegacyChatMessage {
                user_id: self.account.id,
                text,
                title: format!("dingtalk: {title}{ending}"),
                user_result: json!({
                    "source": {"source": "im", "channel_type": "dingtalk", "channel_label": "钉钉"}
                }),
            }
        })
    }
}

/// Resolve an existing active account using the current active Messager.
/// Application-owned provisioning can handle an unmapped sender separately.
pub async fn resolve_existing_account(
    mysql: &MysqlService,
    mapper: &impl ChatbotUserMapper,
    message: ChatbotMessage,
) -> Result<Option<ResolvedChatbotMessage>> {
    resolve_account(mysql, mapper, message, false).await
}

/// Only authenticated live messages may provision a new user. Recovery always
/// checks the existing binding and never creates an account from a receipt.
pub async fn resolve_account(
    mysql: &MysqlService,
    mapper: &impl ChatbotUserMapper,
    message: ChatbotMessage,
    provision: bool,
) -> Result<Option<ResolvedChatbotMessage>> {
    let spec = active_dingtalk_channel_spec(mysql, message.channel_id()).await?;
    let config = &spec["config"];
    let mut created = false;
    let account = resolve(mysql, mapper, config, &message, provision, &mut created).await?;
    Ok(account.map(|account| ResolvedChatbotMessage {
        message,
        account,
        created,
    }))
}

async fn resolve(
    mysql: &MysqlService,
    mapper: &impl ChatbotUserMapper,
    config: &Value,
    message: &ChatbotMessage,
    provision: bool,
    created: &mut bool,
) -> Result<Option<ActiveAccount>> {
    let mode = config
        .get("user_mapping_mode")
        .map(|value| value.as_str().unwrap_or("staff_id"))
        .unwrap_or("select_user");
    if mode == "select_user"
        && let Some(target) = config["user_mapping_config"]["target_user_id"].as_i64()
        && target > 0
    {
        let account = mysql
            .fetch_optional(
                "SELECT id,user_name FROM users WHERE id=? AND is_active=true LIMIT 1",
                (target,),
            )
            .await?;
        if account.is_some() {
            return Ok(account);
        }
    }

    let Some(staff) = message.sender_staff_id() else {
        return Ok(None);
    };
    let mapped = match mapper.map_staff(message).await {
        Ok(mapped) => mapped,
        Err(_) => {
            tracing::warn!(
                channel_id = message.channel_id(),
                "DingTalk employee mapping failed"
            );
            None
        }
    };
    if mode == "email"
        && let Some(email) = mapped.as_ref().and_then(|mapped| mapped.email.as_deref())
        && !email.is_empty()
    {
        let account = mysql
            .fetch_optional(
                "SELECT id,user_name FROM users WHERE email=? AND is_active=true AND auth_source <> 'bot' LIMIT 1",
                (email,),
            )
            .await?;
        if account.is_some() {
            return Ok(account);
        }
    }
    let user_name = mapped
        .as_ref()
        .map(|mapped| mapped.user_name.as_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(staff);
    const BY_NAME: &str = "SELECT id,user_name FROM users WHERE user_name=? AND is_active=true AND auth_source <> 'bot' LIMIT 1";
    let account = mysql.fetch_optional(BY_NAME, (user_name,)).await?;
    if !provision || account.is_some() {
        return Ok(account);
    }
    let email = mapped
        .as_ref()
        .and_then(|staff| staff.email.as_deref())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{user_name}@dingtalk.com"));
    let mut random = [0u8; 32];
    getrandom::getrandom(&mut random)
        .map_err(|_| anyhow::anyhow!("DingTalk provisioning entropy unavailable"))?;
    let password =
        tokio::task::spawn_blocking(move || bcrypt::hash(random, bcrypt::DEFAULT_COST)).await??;
    let inserted = mysql.execute(
        "INSERT INTO users (user_name,password_hash,email,git_info,is_active,`role`,auth_source,preferences,created_at,updated_at) VALUES (?,?,?,'[]',1,'user','dingtalk','{}',NOW(),NOW())",
        (user_name,password,email)
    ).await;
    // A concurrent message may have created the same user. Never reactivate
    // disabled users or select a different account on an email conflict.
    *created = inserted.is_ok();
    if !*created {
        tracing::warn!("DingTalk user creation failed, checking for a concurrent registration");
    }
    Ok(mysql.fetch_optional(BY_NAME, (user_name,)).await?)
}
