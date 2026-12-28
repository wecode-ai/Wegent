// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Adapt a routed DingTalk chat turn to the legacy task store.

use anyhow::{Result, ensure};
use wegent_channel_streaming::dingtalk_chatbot::{
    LegacyChatMessage, ResolvedChatbotMessage, is_im_command,
};
use wegent_resource_store::kind_rows::KindRow;
use wegent_responses_api::continuation::Continuation;

use crate::responses::create::session::SetupChatSessionInput;
use crate::task_creation::{TaskCrdInput, WorkspaceRepository};

/// The account-bound input for the legacy session writer. The caller must
/// resolve the effective Team, model, and conversation on the normal IM route.
pub struct LegacyDingTalkTurn<'a>(LegacyChatMessage<'a>);

/// Results of server-owned chat routing. Conversation continuations must come
/// from `continuation::resolve` for the authenticated owner.
pub struct LegacyDingTalkSelection<'a> {
    pub team: &'a KindRow,
    pub bot_ids: &'a [i64],
    pub model_id: Option<&'a str>,
    pub model_type: Option<&'a str>,
    pub task_mode: bool,
    pub device_id: Option<&'a str>,
    pub continuation: Option<Continuation>,
    /// The DingTalk source group's ID for a new task.
    pub project_id: i64,
    pub timestamp: &'a str,
}

impl<'a> LegacyDingTalkTurn<'a> {
    /// Use after quoted-card, private session, slash command and mode routing
    /// selects an ordinary legacy chat.
    pub fn from_routed_message(message: &'a ResolvedChatbotMessage) -> Option<Self> {
        message.legacy_text().map(Self)
    }

    /// Preserve the command path when a rich-text message also carries media.
    pub fn from_message(message: &'a ResolvedChatbotMessage, prompt: &'a str) -> Option<Self> {
        if prompt.is_empty() || is_im_command(prompt) {
            return None;
        }
        if let Some(turn) = Self::from_routed_message(message) {
            return Some(turn);
        }
        let mut chars = prompt.chars();
        let title: String = chars.by_ref().take(30).collect();
        let suffix = if chars.next().is_some() { "..." } else { "" };
        Some(Self(LegacyChatMessage {
            user_id: message.user_id(),
            text: prompt,
            title: format!("dingtalk: {title}{suffix}"),
            user_result: serde_json::json!({
                "source": {"source":"im", "channel_type":"dingtalk", "channel_label":"钉钉"}
            }),
        }))
    }

    pub fn text(&self) -> &str {
        self.0.text
    }

    /// Pass to the existing `setup_chat_session` writer inside its normal
    /// request transaction.
    pub fn session_input<'turn>(
        &'turn self,
        selection: LegacyDingTalkSelection<'turn>,
    ) -> Result<SetupChatSessionInput<'turn>> {
        let LegacyDingTalkSelection {
            team,
            bot_ids,
            model_id,
            model_type,
            task_mode,
            device_id,
            continuation,
            project_id,
            timestamp,
        } = selection;
        ensure!(
            team.id > 0 && team.kind == "Team" && team.is_active == 1,
            "DingTalk legacy chat requires an active team"
        );
        ensure!(
            project_id > 0 || continuation.is_some(),
            "New DingTalk chats require their IM source group"
        );
        let message = &self.0;
        let model_id = model_id.filter(|model| !model.is_empty());
        let crd = TaskCrdInput {
            task_id: 0,
            team_name: &team.name,
            team_namespace: &team.namespace,
            team_user_id: team.user_id,
            message: message.text,
            title: Some(&message.title),
            task_type: Some(if task_mode { "task" } else { "chat" }),
            source: "chat_shell",
            project_id,
            api_key_name: None,
            model_id,
            force_override_bot_model: model_id.is_some(),
            is_group_chat: false,
            is_api_call: false,
            auto_delete_executor: None,
            omit_mcp_binary_output: false,
            device_id,
            knowledge_base_refs: &[],
            git_workspace: false,
            created_at: timestamp,
            updated_at: timestamp,
        };
        Ok(SetupChatSessionInput {
            user_id: message.user_id,
            owner_user_id: message.user_id.try_into()?,
            continuation,
            pipeline: team.json.0["spec"]["collaborationModel"] == "pipeline",
            history_window: None,
            deferred_history_limit: None,
            form_lock: None,
            team_id: team.id,
            bot_ids,
            create_assistant: true,
            model_override_type: model_type,
            model_options: None,
            input_text: message.text,
            user_result: Some(&message.user_result),
            additional_skills: &[],
            crd,
            repository: WorkspaceRepository {
                git_url: "",
                git_repo: "",
                git_repo_id: 0,
                git_domain: "",
                branch_name: "",
            },
            client_origin: "frontend",
            project_id,
            created_at: timestamp,
            updated_at: timestamp,
            completed_at: "1970-01-01 00:00:00",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn chat_local_and_cloud_use_the_same_session_writer() {
        let team = KindRow {
            id: 7,
            user_id: 0,
            kind: "Team".into(),
            name: "agent".into(),
            namespace: "default".into(),
            json: brz_mysql::Json(json!({"spec":{}})),
            is_active: 1,
            created_at: None,
            updated_at: None,
        };
        let turn = LegacyDingTalkTurn(LegacyChatMessage {
            user_id: 3,
            text: "[图片]",
            title: "dingtalk: [图片]".into(),
            user_result: json!({"source":{"source":"im"}}),
        });
        for (mode, device, kind) in [
            (false, None, "chat"),
            (true, None, "task"),
            (true, Some("runtime"), "task"),
        ] {
            let input = turn
                .session_input(LegacyDingTalkSelection {
                    team: &team,
                    bot_ids: &[1],
                    model_id: Some("model"),
                    model_type: Some("public"),
                    task_mode: mode,
                    device_id: device,
                    continuation: None,
                    project_id: 1,
                    timestamp: "now",
                })
                .unwrap();
            assert_eq!(input.crd.device_id, device);
            assert_eq!(input.crd.task_type, Some(kind));
            assert_eq!(input.crd.message, "[图片]");
            assert_eq!(input.model_override_type, Some("public"));
        }
    }
}
