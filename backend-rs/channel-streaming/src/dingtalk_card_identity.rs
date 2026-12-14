// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Identity and account authorization for a server-bound DingTalk card action.

use serde_json::Value;
use std::future::Future;

use crate::dingtalk_card_inbox::{CardActionRecord, CardBinding, CardTaskId, StoredCardAction};

/// Channel settings are read from the current Messager CRD.
#[derive(Clone, Copy)]
pub enum CardUserMapping {
    StaffId,
    Email,
    SelectUser { target_user_id: Option<i64> },
}

impl Default for CardUserMapping {
    fn default() -> Self {
        // Default of get_channel_user_mapping_config, before resolving a user.
        Self::SelectUser {
            target_user_id: None,
        }
    }
}

/// The trusted enterprise mapper can supply the directory account and email.
pub struct MappedStaff {
    pub user_name: String,
    pub email: Option<String>,
}

/// Result of a Wegent account lookup. Inactive rows never grant access.
pub struct CardAccount {
    pub user_id: i64,
    pub active: bool,
}

/// Read-only account and optional enterprise mapping operations used by card actions.
pub trait CardAccountDirectory: Send + Sync {
    /// `staff_id` has already been validated against the card's company and space.
    fn map_staff(
        &self,
        _actor: &VerifiedCardActor<'_>,
    ) -> impl Future<Output = anyhow::Result<Option<MappedStaff>>> + Send {
        std::future::ready(Ok(None))
    }

    fn by_id(
        &self,
        user_id: i64,
    ) -> impl Future<Output = anyhow::Result<Option<CardAccount>>> + Send;

    fn by_email(
        &self,
        email: &str,
    ) -> impl Future<Output = anyhow::Result<Option<CardAccount>>> + Send;

    fn by_name(
        &self,
        user_name: &str,
    ) -> impl Future<Output = anyhow::Result<Option<CardAccount>>> + Send;
}

/// The verified actor and card issuer. Only opaque staff identifiers from the
/// authenticated DingTalk connection and the durable binding enter this type.
pub struct VerifiedCardActor<'a> {
    staff_id: &'a str,
    corporation_id: &'a str,
    original_issuer: bool,
    binding: &'a CardBinding,
}

impl VerifiedCardActor<'_> {
    #[must_use]
    pub fn staff_id(&self) -> &str {
        self.staff_id
    }

    #[must_use]
    pub fn corporation_id(&self) -> &str {
        self.corporation_id
    }
}

/// A resolved account tied to the authenticated actor and durable card binding.
/// Downstream task authorization uses this binding address and never callback IDs.
pub struct AuthorizedCardAccount<'a> {
    user_id: i64,
    staff_id: &'a str,
    binding: &'a CardBinding,
}

impl AuthorizedCardAccount<'_> {
    #[must_use]
    pub fn user_id(&self) -> i64 {
        self.user_id
    }

    #[must_use]
    pub fn issuer_user_id(&self) -> i64 {
        self.binding.user_id
    }

    #[must_use]
    pub fn legacy_task_id(&self) -> Option<i64> {
        match self.binding.task_id {
            CardTaskId::Legacy(task_id)
                if !self
                    .binding
                    .runtime_task
                    .as_ref()
                    .is_some_and(|task| !task.is_empty()) =>
            {
                Some(task_id)
            }
            _ => None,
        }
    }

    /// Only the original DingTalk group can grant a new legacy membership.
    #[must_use]
    pub fn can_join_bound_group(&self) -> bool {
        self.legacy_task_id().is_some()
            && self
                .binding
                .incoming_data
                .get("conversationType")
                .and_then(Value::as_str)
                == Some("2")
    }

    /// The receipt supplies the event and content, but its immutable card
    /// binding and actor must be the ones that were authorized.
    #[must_use]
    pub fn authorizes_record(&self, record: &CardActionRecord) -> bool {
        &record.binding == self.binding
            && record.actor_staff_id.as_deref().or_else(|| {
                self.binding
                    .incoming_data
                    .get("senderStaffId")
                    .and_then(Value::as_str)
            }) == Some(self.staff_id)
    }
}

/// Source identity and account rejection reasons. They contain no callback data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardIdentityRejection {
    UnsupportedEvent,
    WrongChannelOrCompany,
    InvalidStaffIdentity,
    WrongGroup,
    OriginalIssuerOnly,
    SharedAccountCannotCollaborate,
    IssuerAccountChanged,
    ActorsShareAccount,
    AccountNotFound,
}

impl std::fmt::Display for CardIdentityRejection {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::UnsupportedEvent => "不支持的卡片事件",
            Self::WrongChannelOrCompany => "卡片身份信息不完整或企业不匹配",
            Self::InvalidStaffIdentity => "卡片回调缺少有效的员工身份",
            Self::WrongGroup => "请在原钉钉群内使用此任务卡片",
            Self::OriginalIssuerOnly => "该卡片仅支持原提问者追问",
            Self::SharedAccountCannotCollaborate => {
                "多人协作需要独立账号，请将钉钉通道用户映射改为员工 ID 或邮箱"
            }
            Self::IssuerAccountChanged | Self::AccountNotFound => "当前账号无权访问该卡片对话",
            Self::ActorsShareAccount => "不同钉钉用户映射到了同一个账号，请检查用户映射配置",
        })
    }
}

impl std::error::Error for CardIdentityRejection {}

/// Verify the actor of an already authenticated Stream frame against the
/// server-owned card binding loaded in the same channel by its out-track ID.
pub fn verify_card_actor<'a>(
    channel_id: i64,
    binding: &'a CardBinding,
    callback: &'a Value,
) -> Result<VerifiedCardActor<'a>, CardIdentityRejection> {
    use CardIdentityRejection::*;
    if callback["type"] != "actionCallback" {
        return Err(UnsupportedEvent);
    }
    let address = BoundCardAddress::load(channel_id, binding)?;
    if callback["corpId"].as_str() != Some(address.corporation) {
        return Err(WrongChannelOrCompany);
    }
    let Some(staff_id) = callback["userId"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
    else {
        return Err(InvalidStaffIdentity);
    };
    if callback["userIdType"].as_i64() != Some(1) {
        return Err(InvalidStaffIdentity);
    }
    if let Some(group) = address.group
        && (callback["spaceType"] != "im" || callback["spaceId"].as_str() != Some(group))
    {
        return Err(WrongGroup);
    }
    address.verify_staff(binding, staff_id)
}

/// Restore the identity admitted by the authenticated callback. Only the
/// server-owned inbox can supply the stored actor and original card binding.
pub fn verify_stored_card_actor(
    channel_id: i64,
    stored: &StoredCardAction,
) -> Result<VerifiedCardActor<'_>, CardIdentityRejection> {
    let record = stored.record();
    let address = BoundCardAddress::load(channel_id, &record.binding)?;
    let staff = record
        .actor_staff_id
        .as_deref()
        .unwrap_or(address.issuer_staff);
    address.verify_staff(&record.binding, staff)
}

struct BoundCardAddress<'a> {
    issuer_staff: &'a str,
    corporation: &'a str,
    group: Option<&'a str>,
}

impl<'a> BoundCardAddress<'a> {
    fn load(channel_id: i64, binding: &'a CardBinding) -> Result<Self, CardIdentityRejection> {
        use CardIdentityRejection::*;
        let field = |name| {
            binding
                .incoming_data
                .get(name)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        };
        if binding.channel_id != channel_id {
            return Err(WrongChannelOrCompany);
        }
        let issuer_staff = field("senderStaffId").ok_or(WrongChannelOrCompany)?;
        let corporation = field("senderCorpId").ok_or(WrongChannelOrCompany)?;
        let group = if field("conversationType") == Some("2") {
            Some(field("conversationId").ok_or(WrongGroup)?)
        } else {
            None
        };
        Ok(Self {
            issuer_staff,
            corporation,
            group,
        })
    }

    fn verify_staff(
        self,
        binding: &'a CardBinding,
        staff_id: &'a str,
    ) -> Result<VerifiedCardActor<'a>, CardIdentityRejection> {
        use CardIdentityRejection::*;
        if staff_id.trim().is_empty() {
            return Err(InvalidStaffIdentity);
        }
        let original_issuer = staff_id == self.issuer_staff;
        if !original_issuer
            && (self.group.is_none()
                || binding
                    .runtime_task
                    .as_ref()
                    .is_some_and(|task| !task.is_empty()))
        {
            return Err(OriginalIssuerOnly);
        }
        Ok(VerifiedCardActor {
            staff_id,
            corporation_id: self.corporation,
            original_issuer,
            binding,
        })
    }
}

/// Resolve an existing active account and enforce the issuer/collaborator
/// identity boundary before checking task access or joining a group task.
pub async fn resolve_card_account<'a>(
    directory: &impl CardAccountDirectory,
    mapping: CardUserMapping,
    actor: &VerifiedCardActor<'a>,
) -> anyhow::Result<AuthorizedCardAccount<'a>> {
    use CardIdentityRejection::*;
    if !actor.original_issuer && matches!(mapping, CardUserMapping::SelectUser { .. }) {
        return Err(SharedAccountCannotCollaborate.into());
    }
    let account = find_existing_account(directory, mapping, actor)
        .await?
        .ok_or(AccountNotFound)?;
    match (
        actor.original_issuer,
        account.user_id == actor.binding.user_id,
    ) {
        (true, false) => Err(IssuerAccountChanged.into()),
        (false, true) => Err(ActorsShareAccount.into()),
        _ => Ok(AuthorizedCardAccount {
            user_id: account.user_id,
            staff_id: actor.staff_id,
            binding: actor.binding,
        }),
    }
}

async fn find_existing_account(
    directory: &impl CardAccountDirectory,
    mapping: CardUserMapping,
    actor: &VerifiedCardActor<'_>,
) -> anyhow::Result<Option<CardAccount>> {
    if let CardUserMapping::SelectUser {
        target_user_id: Some(id),
    } = mapping
        && id > 0
        && let Some(account) = active(directory.by_id(id).await?)
    {
        return Ok(Some(account));
    }
    // The Source falls back to the verified staff ID when its optional mapper fails.
    let mapped = match directory.map_staff(actor).await {
        Ok(mapped) => mapped,
        Err(_) => {
            tracing::warn!("DingTalk enterprise account mapper unavailable");
            None
        }
    };
    if matches!(mapping, CardUserMapping::Email)
        && let Some(email) = mapped
            .as_ref()
            .and_then(|entry| entry.email.as_deref())
            .filter(|email| !email.is_empty())
        && let Some(account) = active(directory.by_email(email).await?)
    {
        return Ok(Some(account));
    }
    let name = mapped
        .as_ref()
        .map(|entry| entry.user_name.as_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(actor.staff_id);
    Ok(active(directory.by_name(name).await?))
}

fn active(account: Option<CardAccount>) -> Option<CardAccount> {
    account.filter(|account| account.active && account.user_id > 0)
}

#[cfg(test)]
mod tests;
