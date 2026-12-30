// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Notification rows commit with the assignment; live hints and private IM
//! delivery run only after that transaction has committed.

use anyhow::Result;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlService, MysqlTransaction};
use brz_redis::Redis;
use chrono::Utc;
use serde_json::{Value, json};
use wegent_project_coordination::{
    board_snapshot::external_provider::url_encode_path,
    loop_tasks::human_task_binding::direct_human_assignment_id,
    project_store::{Node, status_name},
};
use wegent_socket_events::socketio_emit;

mod im;
pub use im::{
    DingTalkAccessToken, active_dingtalk_channel_config, dingtalk_access_token, dingtalk_api_base,
    dingtalk_credentials, send_text, telegram_message,
};

pub struct Pending {
    notification: Value,
    channels: Channels,
    stored: bool,
}
#[derive(Clone, Copy)]
struct Channels {
    in_app: bool,
    system: bool,
    im: bool,
}

const STAND_IN_START_FAILED: &str = "stand_in_start_failed";

fn channels(preferences: &Value, kind: &str) -> Channels {
    let collaboration = matches!(
        kind,
        "assignment"
            | "mention"
            | "execution"
            | "issue_dispatch_assignment"
            | "issue_shared"
            | "issue_participation"
    );
    let category = if collaboration {
        "collaboration"
    } else {
        "general"
    };
    let selected = &preferences["wework_notification_preferences"][category];
    let im_only = kind == "issue_participation";
    let assistant_share = matches!(kind, "assistant_share" | "assistant_share_update");
    Channels {
        in_app: !im_only && selected["in_app"].as_bool().unwrap_or(true),
        system: if collaboration && !im_only {
            selected["system"].as_bool().unwrap_or(true)
        } else {
            false
        },
        im: !assistant_share && selected["im"].as_bool().unwrap_or(true),
    }
}

pub use wegent_project_coordination::project_store::new_uuid as uuid;

/// Creation participation is a transient IM notice for the authenticated actor.
pub fn issue_created(user: i64, preferences: &str, payload: Value) -> Option<Pending> {
    issue_created_with_id(user, preferences, payload, uuid())
}

pub fn issue_created_with_id(
    user: i64,
    preferences: &str,
    mut payload: Value,
    id: String,
) -> Option<Pending> {
    let preferences = serde_json::from_str(preferences).unwrap_or(Value::Null);
    let kind = "issue_participation";
    let channels = channels(&preferences, kind);
    if !channels.im {
        return None;
    }
    let project = payload["projectId"].as_str()?;
    let issue = payload["itemId"].as_str()?;
    let url = format!(
        "wework://boards/{}/issues/{}",
        url_encode_path(project),
        url_encode_path(issue)
    );
    payload
        .as_object_mut()?
        .retain(|_, value| !value.is_null() && value != "");
    Some(Pending {
        notification: json!({
            "id": id,
            "user_id": user,
            "kind": kind,
            "title": "事项已创建",
            "body": "打开 Wework 查看事项。",
            "url": url,
            "payload": payload,
        }),
        channels,
        stored: false,
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn create_on(
    tx: &mut impl MysqlTransaction,
    user: i64,
    actor: i64,
    kind: &str,
    title: &str,
    body: &str,
    payload: Value,
) -> MysqlResult<Pending> {
    #[derive(FromMysqlRow)]
    struct Preferences {
        preferences: Option<String>,
    }
    let user_preferences: Option<Preferences> = tx
        .fetch_optional("SELECT preferences FROM users WHERE id=?", (user,))
        .await?;
    let preferences = user_preferences.and_then(|user| user.preferences);
    create_with_preferences_on(
        tx,
        user,
        actor,
        kind,
        title,
        body,
        payload,
        preferences.as_deref(),
    )
    .await
}

/// Write a notification using the recipient preferences already available to
/// the owning command. This keeps the write on the caller's transaction.
#[allow(clippy::too_many_arguments)]
pub async fn create_with_preferences_on(
    tx: &mut impl MysqlTransaction,
    user: i64,
    actor: i64,
    kind: &str,
    title: &str,
    body: &str,
    payload: Value,
    preferences: Option<&str>,
) -> MysqlResult<Pending> {
    let pending = prepare(user, kind, title, body, payload, preferences);
    if pending.stored {
        let id = pending.id();
        let title = pending.notification["title"]
            .as_str()
            .expect("notification title");
        let url = pending.notification["url"].as_str().unwrap_or_default();
        let now = Utc::now().naive_utc();
        tx.execute("INSERT INTO wework_notifications (id,user_id,actor_user_id,kind,title,body,url,payload,created_at,is_read,read_status_changed_at) VALUES (?,?,?,?,?,?,?,?,?,false,?)",(id,user,actor,kind,title,body,url,Json(pending.notification["payload"].clone()),now,now)).await?;
    }
    Ok(pending)
}

impl Pending {
    pub fn set_destination(&mut self, destination: String) {
        self.notification["url"] = Value::String(destination);
    }

    pub fn id(&self) -> &str {
        self.notification["id"].as_str().expect("notification id")
    }
    pub fn stored(&self) -> bool {
        self.stored
    }
    pub fn fields(&self) -> &Value {
        &self.notification
    }
}

/// Prepare a notification for an owner that flushes its rows as a unit.
pub fn prepare(
    user: i64,
    kind: &str,
    title: &str,
    body: &str,
    payload: Value,
    preferences: Option<&str>,
) -> Pending {
    prepare_with_id(uuid(), user, kind, title, body, payload, preferences)
}

pub fn prepare_with_id(
    id: String,
    user: i64,
    kind: &str,
    title: &str,
    body: &str,
    payload: Value,
    preferences: Option<&str>,
) -> Pending {
    let preferences = preferences
        .and_then(|value| serde_json::from_str::<Value>(value).ok())
        .unwrap_or(json!({}));
    let channels = if payload["action"] == STAND_IN_START_FAILED {
        let selected = &preferences["wework_notification_preferences"]["stand_in"];
        Channels {
            in_app: selected["in_app"].as_bool().unwrap_or(true),
            system: selected["system"].as_bool().unwrap_or(true),
            im: false,
        }
    } else {
        channels(&preferences, kind)
    };
    let project = payload["projectId"].as_str().unwrap_or("");
    let issue = payload["itemId"].as_str().unwrap_or("");
    let encode = url_encode_path;
    let mut url = if let Some(id) = payload["personalIssueId"].as_str() {
        format!("wework://personal-issues/{}", encode(id))
    } else if project.is_empty() {
        String::new()
    } else if issue.is_empty() {
        format!("wework://boards/{}", encode(project))
    } else {
        format!(
            "wework://boards/{}/issues/{}",
            encode(project),
            encode(issue)
        )
    };
    if !issue.is_empty()
        && !url.is_empty()
        && let Some(comment) = payload["commentId"].as_str().filter(|id| !id.is_empty())
    {
        url.push_str("/comments/");
        url.push_str(&encode(comment));
    }
    // The Issue title can already span 255 characters before adding an
    // assignment prefix. Truncate the preview only, preserving the payload.
    let title = title
        .char_indices()
        .nth(256)
        .map_or(title, |(end, _)| &title[..end]);
    Pending {
        notification: json!({"id":id,"user_id":user,"kind":kind,"title":title,"body":body,"url":url,"payload":payload}),
        channels,
        stored: channels.in_app,
    }
}

pub async fn stand_in_start_failure_on(
    tx: &mut impl MysqlTransaction,
    user: i64,
    project: &str,
    issue: &str,
    title: &str,
    code: Option<&str>,
) -> MysqlResult<Pending> {
    let (code, body) = match code {
        Some("workspace_unavailable") => (
            "workspace_unavailable",
            "所选工作目录在执行设备上不可用。请检查助理的运行环境后重试。",
        ),
        Some("workspace_not_git") => (
            "workspace_not_git",
            "所选工作目录不是 Git 仓库。请检查助理的工作区设置后重试。",
        ),
        _ => (
            "stand_in_start_failed",
            "助理未能启动。请检查助理的运行环境后重试。",
        ),
    };
    let notification_title = format!("助理启动失败：{title}");
    create_on(
        tx,
        user,
        user,
        "execution",
        &notification_title,
        body,
        json!({"projectId":project,"itemId":issue,"itemTitle":title,
            "action":STAND_IN_START_FAILED,"failureCode":code,"status":"failed"}),
    )
    .await
}

pub async fn target(
    mysql: &MysqlService,
    project: &Node,
    issue: &Node,
    assignee: i64,
) -> Result<Value> {
    #[derive(FromMysqlRow)]
    struct User {
        user_name: String,
    }
    let name: Option<User> = if assignee == 0 {
        None
    } else {
        mysql
            .fetch_optional("SELECT user_name FROM users WHERE id=?", (assignee,))
            .await?
    };
    Ok(target_with_name(
        project,
        issue,
        name.as_ref().map(|user| user.user_name.as_str()),
    ))
}

fn target_with_name(project: &Node, issue: &Node, name: Option<&str>) -> Value {
    let key = if !issue.name.trim().is_empty() {
        Some(issue.name.trim())
    } else if regex::Regex::new(r"^[A-Za-z0-9]+-\d+$")
        .expect("display key")
        .is_match(issue.id.trim())
    {
        Some(issue.id.trim())
    } else {
        None
    };
    let status = status_name(project, &issue.status);
    let mut payload = json!({"projectId":project.id,"projectName":project.name,"itemId":issue.id,"itemKey":key,"itemTitle":issue.title,"itemStatus":if status.is_empty(){issue.status.as_str()}else{status.as_str()},"itemPriority":issue.priority,"itemDueAt":issue.due_at.filter(|value|value.and_utc().timestamp()>86400).map(|value|value.format("%Y-%m-%dT%H:%M:%S%.f").to_string()),"assigneeName":name});
    payload
        .as_object_mut()
        .unwrap()
        .retain(|_, value| !value.is_null() && value.as_str() != Some(""));
    payload
}

fn detail_preview(text: &str) -> String {
    match text.char_indices().nth(239) {
        Some((end, last)) if end + last.len_utf8() < text.len() => format!("{}…", &text[..end]),
        _ => text.to_owned(),
    }
}

/// The caller has just inserted this assignment under the Issue lock. Replays
/// reuse its ID and never enter the notification path.
pub async fn direct_human_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    issue: &Node,
    user: i64,
    actor: i64,
    assignee: &str,
    assignment: &str,
) -> MysqlResult<Pending> {
    let actor_name: Option<(String,)> = tx
        .fetch_optional("SELECT user_name FROM users WHERE id=?", (actor,))
        .await?;
    let mut payload = target_with_name(project, issue, Some(assignee));
    if let Some((name,)) = actor_name {
        payload["actorName"] = json!(name);
    }
    enrich_assignment(&mut payload, issue, assignee, assignment);
    create_on(
        tx,
        user,
        actor,
        "issue_dispatch_assignment",
        &format!("新任务：{}", issue.title.trim()),
        &detail_preview(issue.description.trim()),
        payload,
    )
    .await
}

/// The Issue and first assignment were created under the same intent lock.
/// Use the resolved members instead of querying notification history and
/// both accounts again for every child.
pub fn initial_assignment(
    project: &Node,
    issue: &Node,
    actor: &wegent_project_coordination::cloud_projects::members::DispatchMember,
    assignee: &wegent_project_coordination::cloud_projects::members::DispatchMember,
    assignment: &str,
) -> Pending {
    let mut payload = target_with_name(project, issue, Some(&assignee.user_name));
    payload["actorName"] = json!(actor.user_name);
    enrich_assignment(&mut payload, issue, &assignee.user_name, assignment);
    prepare(
        i64::from(assignee.id),
        "issue_dispatch_assignment",
        &format!("新任务：{}", issue.title.trim()),
        &detail_preview(issue.description.trim()),
        payload,
        assignee.preferences.as_deref(),
    )
}

fn enrich_assignment(payload: &mut Value, issue: &Node, assignee: &str, assignment: &str) {
    let human_id = direct_human_assignment_id(&issue.id, assignment);
    let title = issue.title.trim();
    let instructions = if issue.description.trim().is_empty() {
        title
    } else {
        issue.description.trim()
    };
    for (key, value) in [
        ("assigneeName", json!(assignee)),
        ("action", json!("open_issue")),
        ("issueId", json!(issue.id)),
        ("dispatchTaskId", json!(human_id)),
        ("humanAssignmentId", json!(human_id)),
        ("dispatchId", json!(format!("direct-human:{assignment}"))),
        ("roundId", json!("direct")),
        ("assignmentId", json!(assignment)),
        ("taskTitle", json!(title)),
        ("instructions", json!(instructions)),
        ("workflowStageId", Value::Null),
        (
            "idempotencyKey",
            json!(format!("human-assignment:{human_id}")),
        ),
    ] {
        payload[key] = value;
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn execution_on(
    tx: &mut impl MysqlTransaction,
    mysql: &MysqlService,
    project: &Node,
    issue: &Node,
    execution_id: i64,
    owner: i64,
    status: &str,
    detail: &str,
) -> MysqlResult<Option<Pending>> {
    let recipient = if issue.assignee_user_id != 0 {
        issue.assignee_user_id
    } else {
        issue.created_by_user_id
    };
    if recipient == 0
        || !matches!(
            status,
            "queued"
                | "claimed"
                | "running"
                | "pending_approval"
                | "waiting_runtime"
                | "completed"
                | "failed"
                | "cancelled"
        )
    {
        return Ok(None);
    }
    let mut payload = target(mysql, project, issue, issue.assignee_user_id)
        .await
        .map_err(|error| brz_mysql::MysqlError::InvalidQuery {
            reason: error.to_string(),
        })?;
    payload["status"] = json!(status);
    payload["executionId"] = json!(execution_id.to_string());
    let item = if issue.title.is_empty() {
        "任务"
    } else {
        &issue.title
    };
    let tail = execution_tail(status);
    let detail = detail.trim();
    if matches!(status, "failed" | "cancelled") {
        payload["hasReason"] = json!(!detail.is_empty());
    }
    let body = execution_body(status, item, detail);
    Ok(Some(
        create_on(
            tx,
            recipient,
            if owner == 0 { recipient } else { owner },
            "execution",
            &format!("「{item}」{tail}"),
            &body,
            payload,
        )
        .await?,
    ))
}

pub fn notification_detail<'a>(status: &str, note: &str, detail: &'a str) -> &'a str {
    use wegent_project_coordination::project_execution::{STALL_NOTE, stop_reason};
    if status != "cancelled" {
        return detail;
    }
    // Execution notes can contain private diagnostics. Only publish known reasons.
    match note {
        STALL_NOTE => "AI 已超过 20 分钟没有输出，系统自动停止了本次执行。",
        stop_reason::ARCHIVED => "任务已归档，系统停止了本次执行。",
        stop_reason::REASSIGNED => "任务负责人已变更，系统停止了原负责人的 AI 执行。",
        stop_reason::RECONFIGURED => "任务的执行配置已变更，系统停止了按原配置运行的 AI。",
        stop_reason::STOPPED => "有人在自动化队列中手动停止了本次执行。",
        stop_reason::RUN_CANCELLED => "用户取消了本次自动化运行。",
        stop_reason::PROJECT_ARCHIVED => "项目已归档，系统停止了本次执行。",
        _ => detail,
    }
}

fn execution_body(status: &str, item: &str, detail: &str) -> String {
    // Execution results stay on the task. All notification channels share
    // the same bounded preview, even for reports larger than a MySQL TEXT.
    match (status, detail) {
        ("pending_approval", "") => "机器人任务已进入队列，需要你确认后才会开始执行。".into(),
        ("waiting_runtime", "") => "任务已就绪，选择设备和模型后即可开始执行。".into(),
        ("queued" | "claimed" | "running", "") => {
            format!("{item} 已进入执行，完成后会再次通知你。")
        }
        ("completed", "") => "任务已完成，请打开任务查看结果。".into(),
        ("failed", "") => "暂时无法确认失败原因。请打开任务查看执行记录，确认进度后再重试。".into(),
        ("cancelled", "") => {
            "暂时无法确认取消原因。请打开任务查看执行记录，确认是否需要重试。".into()
        }
        _ => detail_preview(detail),
    }
}

fn execution_tail(status: &str) -> &str {
    match status {
        "pending_approval" => "等待你审批",
        "waiting_runtime" => "需要选择运行设备",
        "failed" | "FAILED" => "本次 AI 执行失败",
        "cancelled" | "CANCELLED" => "本次 AI 执行已取消",
        "completed" => "已完成",
        "queued" | "claimed" | "running" => "已开始执行",
        _ => "有新的 AI 回复",
    }
}

#[async_trait::async_trait]
pub trait LocalEmit: Send + Sync {
    async fn emit(&self, event: &str, room: &str, frame: &Value);
}

/// A private recipient identifier scoped to the selected IM channel.
pub struct IssueImRecipient {
    pub channel_id: i64,
    pub recipient_id: String,
}

#[async_trait::async_trait]
pub trait IssueImRecipientResolver: Send + Sync {
    async fn resolve(&self, user_id: i64) -> Result<Option<IssueImRecipient>>;
}

pub async fn deliver(
    mysql: &MysqlService,
    redis: Option<&brz_redis::RedisService>,
    local: &dyn LocalEmit,
    pending: Pending,
) {
    deliver_with_issue_im_recipient(mysql, redis, local, None, pending).await;
}

pub async fn deliver_with_issue_im_recipient(
    mysql: &MysqlService,
    redis: Option<&brz_redis::RedisService>,
    local: &dyn LocalEmit,
    issue_im_recipient: Option<&dyn IssueImRecipientResolver>,
    pending: Pending,
) {
    emit_inbox(redis, local, &pending).await;
    let notification = &pending.notification;
    let user = notification["user_id"].as_i64().unwrap_or(0);
    if pending.channels.im {
        let base = wegent_backend_config::env_or_dotenv("FRONTEND_URL")
            .unwrap_or_else(|| "http://localhost:3000".into());
        let links = im_links(notification, &base);
        if let Err(error) =
            im::send_im(mysql, redis, user, notification, &links, issue_im_recipient).await
        {
            tracing::error!(notification_id=%notification["id"],%error,"Wework IM notification delivery failed");
        }
    }
}

/// Keep the notification read and the corresponding channel lookups in one snapshot.
pub async fn deliver_private_on(
    tx: &mut impl MysqlTransaction,
    socketio: Option<&brz_redis::RedisService>,
    redis: Option<&brz_redis::RedisService>,
    local: &dyn LocalEmit,
    pending: &Pending,
) -> Result<()> {
    emit_inbox(socketio, local, pending).await;
    if let Some(redis) = redis.filter(|_| pending.channels.im) {
        let notification = &pending.notification;
        let user = notification["user_id"].as_i64().unwrap_or(0);
        let base = wegent_backend_config::env_or_dotenv("FRONTEND_URL")
            .unwrap_or_else(|| "http://localhost:3000".into());
        let links = im_links(notification, &base);
        im::send_private_on(tx, redis, user, notification, &links).await?;
    }
    Ok(())
}

async fn emit_inbox(
    redis: Option<&brz_redis::RedisService>,
    local: &dyn LocalEmit,
    pending: &Pending,
) {
    let notification = &pending.notification;
    let user = notification["user_id"].as_i64().unwrap_or(0);
    if let Some(redis) = redis {
        let mut frames = Vec::new();
        let stand_in_alert =
            pending.channels.system && notification["payload"]["action"] == STAND_IN_START_FAILED;
        if pending.stored || stand_in_alert {
            let mut payload = json!({"id":notification["id"]});
            if !pending.stored {
                payload["stored"] = json!(false);
            }
            if stand_in_alert {
                payload["standInStartFailure"] = json!({
                    "userId":user,"itemTitle":notification["payload"]["itemTitle"],
                    "code":notification["payload"]["failureCode"],"url":notification["url"],
                });
            }
            frames.push(json!({"event":"wework.notification.created","payload":payload}));
        }
        if pending.channels.system && notification["kind"] == "assignment" {
            frames.push(json!({"event":"project.task.assigned","payload":notification["payload"]}));
        }
        if pending.channels.system && notification["kind"] == "issue_shared" {
            frames.push(json!({
                "event":"wework.issue.shared",
                "payload":{
                    "id":notification["id"],"userId":user,"title":notification["title"],
                    "body":notification["body"],"url":notification["url"]
                }
            }));
        }
        let room = format!("wework-runtime:user:{user}");
        for frame in frames {
            local.emit("runtime:event", &room, &frame).await;
            let message = socketio_emit::emit_message(
                "runtime:event",
                &serde_json::to_string(&json!([frame])).expect("JSON value"),
                "/wework-runtime",
                &room,
            );
            if let Err(error) = redis
                .publish(socketio_emit::SOCKETIO_CHANNEL, message)
                .await
            {
                tracing::error!(%error,"Wework live notification delivery failed");
            }
        }
    }
}

fn im_links(notification: &Value, base: &str) -> Vec<(String, String)> {
    let payload = &notification["payload"];
    let encode = url_encode_path;
    let web_path = if let Some(issue) = payload["personalIssueId"].as_str() {
        let scope = if payload["assigned"] == true {
            "assigned"
        } else {
            "participating"
        };
        Some(format!(
            "/collaboration/{scope}?personalIssueId={}",
            encode(issue)
        ))
    } else {
        payload["projectId"]
            .as_str()
            .zip(payload["itemId"].as_str())
            .map(|(project, issue)| {
                format!(
                    "/collaboration/{}/issues/{}",
                    encode(project),
                    encode(issue)
                )
            })
    };
    let app_link = notification["url"]
        .as_str()
        .filter(|url| !url.is_empty())
        .map(|url| ("在 Wework 中打开".into(), url.into()));
    let shared = notification["kind"] == "issue_shared";
    let mut links = Vec::new();
    if !shared {
        links.extend(app_link.clone());
    }
    if let Some(path) = web_path {
        let label = if shared {
            "在网页中查看事项"
        } else {
            "查看任务"
        };
        links.push((
            label.into(),
            format!("{}{path}", base.trim_end_matches('/')),
        ));
    }
    if shared {
        links.extend(app_link);
    }
    links
}

fn push_facts(payload: &Value) -> Vec<(String, String)> {
    let status = payload["status"].as_str().map(execution_tail);
    [
        ("任务标题", payload["itemTitle"].as_str()),
        (
            "任务编号",
            payload["itemKey"]
                .as_str()
                .or_else(|| payload["itemId"].as_str()),
        ),
        (
            "任务状态",
            status.or_else(|| payload["itemStatus"].as_str()),
        ),
        ("当前负责人", payload["assigneeName"].as_str()),
        ("看板", payload["projectName"].as_str()),
    ]
    .into_iter()
    .filter_map(|(label, value)| {
        value
            .filter(|value| !value.is_empty())
            .map(|value| (label.into(), value.into()))
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_participation_uses_only_the_collaboration_im_channel() {
        let default = channels(&Value::Null, "issue_participation");
        assert!(!default.in_app && !default.system && default.im);
        let disabled = channels(
            &json!({"wework_notification_preferences":{"collaboration":{"im":false},"general":{"im":true}}}),
            "issue_participation",
        );
        assert!(!disabled.in_app && !disabled.system && !disabled.im);
    }

    #[tokio::test]
    async fn issue_without_a_private_session_resolves_only_enabled_issue_recipients() {
        #[derive(Default)]
        struct Resolver(std::sync::Mutex<Vec<i64>>);
        #[async_trait::async_trait]
        impl IssueImRecipientResolver for Resolver {
            async fn resolve(&self, user_id: i64) -> Result<Option<IssueImRecipient>> {
                self.0.lock().unwrap().push(user_id);
                Ok(None)
            }
        }

        struct NoEmit;
        #[async_trait::async_trait]
        impl LocalEmit for NoEmit {
            async fn emit(&self, _: &str, _: &str, _: &Value) {}
        }

        let unused = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mysql = MysqlService::connect_lazy(&format!(
            "mysql://ci:ci@{}/unused",
            unused.local_addr().unwrap()
        ))
        .unwrap();
        let resolver = Resolver::default();
        let opted_out = json!({
            "wework_notification_preferences":{"collaboration":{"im":false}}
        });
        for (user, kind, preferences) in [
            (10, "issue_shared", &Value::Null),
            (11, "issue_participation", &Value::Null),
            (12, "issue_shared", &opted_out),
            (13, "assignment", &Value::Null),
        ] {
            let pending = Pending {
                notification: json!({"user_id": user, "kind": kind}),
                channels: channels(preferences, kind),
                stored: false,
            };
            deliver_with_issue_im_recipient(&mysql, None, &NoEmit, Some(&resolver), pending).await;
        }
        assert_eq!(*resolver.0.lock().unwrap(), vec![10, 11]);
    }

    #[test]
    fn disabled_inbox_does_not_disable_other_channels() {
        let selected = channels(
            &json!({"wework_notification_preferences":{"collaboration":{"in_app":false,"system":true,"im":false}}}),
            "assignment",
        );
        assert!(!selected.in_app);
        assert!(selected.system);
        assert!(!selected.im);
    }
    #[test]
    fn a_full_issue_title_still_fits_the_prefixed_inbox_notice() {
        let title = "审".repeat(255);
        let notice = prepare(
            7,
            "issue_dispatch_assignment",
            &format!("新任务：{title}"),
            "",
            json!({"taskTitle": title}),
            None,
        );
        assert_eq!(
            notice.fields()["title"],
            format!("新任务：{}", "审".repeat(252))
        );
        assert_eq!(notice.fields()["payload"]["taskTitle"], title);
    }

    #[test]
    fn notification_ids_are_uuid4() {
        let id = uuid();
        assert_eq!(id.len(), 36);
        assert_eq!(&id[14..15], "4");
    }

    #[test]
    fn share_messages_open_web_collaboration_for_the_recipient() {
        for (payload, path) in [
            (
                json!({"personalIssueId":"share-1","assigned":true}),
                "/collaboration/assigned?personalIssueId=share-1",
            ),
            (
                json!({"personalIssueId":"share-1","assigned":false}),
                "/collaboration/participating?personalIssueId=share-1",
            ),
            (
                json!({"projectId":"123","itemId":"share-1"}),
                "/collaboration/123/issues/share-1",
            ),
        ] {
            let notification = json!({"kind":"issue_shared","payload":payload,"url":"wework://personal-issues/share-1"});
            assert_eq!(
                im_links(&notification, "https://wegent.example/"),
                vec![
                    (
                        "在网页中查看事项".into(),
                        format!("https://wegent.example{path}")
                    ),
                    (
                        "在 Wework 中打开".into(),
                        "wework://personal-issues/share-1".into()
                    )
                ]
            );
        }
    }
    #[test]
    fn human_work_identity_matches_the_source_uuid5_and_uses_collaboration_preferences() {
        assert_eq!(
            direct_human_assignment_id("issue-1", "assignment-1"),
            "0c1524ed-5607-54bc-b2fe-313d54d26484"
        );
        for kind in [
            "assignment",
            "execution",
            "mention",
            "issue_dispatch_assignment",
        ] {
            let selected = channels(
                &json!({"wework_notification_preferences":{"collaboration":{"in_app":false,"system":false,"im":false},"general":{"in_app":true,"im":true}}}),
                kind,
            );
            assert!(!selected.in_app && !selected.system && !selected.im);
        }
    }
}
