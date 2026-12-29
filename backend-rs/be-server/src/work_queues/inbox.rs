// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! First visit creates a public inbox or promotes an existing one.
use brz_mysql::{Json, MysqlResult, MysqlService, MysqlTransaction};
use serde_json::json;
use wegent_resource_store::kind_rows::KindRow;

pub(super) async fn initialize(
    mysql: &MysqlService,
    uid: i32,
    queues: &[KindRow],
) -> MysqlResult<()> {
    let existing = queues.iter().find(|q| q.name == "inbox").map(|r| r.id);
    mysql.with_transaction(async |tx| {
        for queue in queues {
            let mut doc = queue.json.0.clone();
            if Some(queue.id) == existing {
                doc["spec"]["visibility"] = json!("public");
                doc["spec"]["isDefault"] = json!(true);
            } else if doc["spec"]["isDefault"] == true {
                doc["spec"]["isDefault"] = json!(false);
            } else {
                continue;
            }
            tx.execute(
                "UPDATE kinds SET json=?, updated_at=now() WHERE kinds.id = ?",
                (Json(doc), queue.id),
            ).await?;
        }
        if existing.is_some() {
            return Ok(());
        }
        let doc = json!({
            "apiVersion": "agent.wecode.io/v1", "kind": "WorkQueue",
            "metadata": {"name":"inbox","namespace":"default"},
            "spec": {
                "displayName": "Inbox",
                "description": "Default public inbox for receiving messages",
                "isDefault": true, "visibility": "public",
                "visibleToGroups": null, "inviteCode": null
            },
            "status": {"state":"Available"}
        });
        let id = tx.execute(
            "INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, updated_at) \
             VALUES (?, 'WorkQueue','inbox','default',?,1,now(),now())",
            (uid, Json(doc)),
        ).await?.last_insert_id as i64;
        let messages = WELCOME.map(|content| json!({
            "role": "ASSISTANT", "content": content, "senderUserName": "wegent",
            "createdAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Micros,false)
        }));
        tx.execute(
            "INSERT INTO queue_messages (queue_id, sender_user_id, recipient_user_id, source_task_id, \
             source_subtask_ids, content_snapshot, note, priority, status, process_result, process_task_id, \
             process_subscription_id, created_at, updated_at, processed_at) \
             VALUES (?,1,?,0,'[]',?,'','normal','unread','{}',0,0,utc_timestamp(),utc_timestamp(),utc_timestamp())",
            (id, uid, Json(messages)),
        ).await?;
        Ok(())
    }).await
}

const WELCOME: [&str; 2] = [
    "👋 欢迎使用待办！\n\n待办是一个用于协作的消息收件箱，你可以在这里接收其他用户的消息，并使用AI进行进一步处理。\n\n### 主要功能：\n* 接收其他用户转发给你的对话消息\n* 管理和处理收到的消息\n* 将重要消息保存到你的队列中\n\n### 如何接收消息：\n其他用户可以在对话消息下方点击「转发✈️」按钮，选择转发人，消息将会发送到你的待办收件箱\n\n### 如何处理消息：\n* 在「待办」列表中点击消息，在弹出的对话框中选择「处理」按钮，这条消息会自动附加到聊天输入框中\n* 点「待办」列表上方的选择按钮，可以一次性选择多个并消息附加到新任务\n\n开始使用吧！",
    "👋 Welcome to Inbox!\n\nInbox is a collaborative message inbox where you can receive messages from other users and process them further with AI.\n\n### Key Features:\n* Receive conversation messages forwarded by other users\n* Manage and process received messages\n* Save important messages to your queue\n\n### How to Receive Messages:\nOther users can click the \"Forward ✈️\" button below a conversation message, select the recipient, and the message will be sent to your Inbox.\n\n### How to Process Messages:\n* Click a message in the \"Inbox\" list, then click the \"Process\" button in the popup dialog - the message will be automatically attached to the chat input box\n* Click the select button at the top of the \"Inbox\" list to select multiple messages and attach them to a new task at once\n\nGet started!",
];
