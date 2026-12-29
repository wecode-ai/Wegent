// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `openapi/chat_session.py:102-170`: the guarded long-term-memory step.
//!
//! After `prepare_execution_session`'s commit and before the endpoint reloads
//! the request user/Team, the source builds the context messages
//! synchronously (`memory/utils.py`) and then schedules a fire-and-forget
//! `MemoryManager.save_user_message_async` (`:137-170`). `memory/utils.py:207-214`
//! touches each expired existing subtask's `status`/`role`, which is the
//! primary-key refresh per row performed here before the messages are built.
use std::{
    collections::{HashSet, VecDeque},
    time::Duration,
};

use brz_mysql::{Json, Mysql, MysqlResult, MysqlRow};
use serde_json::{Value, json};

use wegent_backend_config::env_or_dotenv;
use wegent_task_store::task_store::TaskStore;

/// `settings.MEMORY_CONTEXT_MESSAGES` (source default `3`).
pub fn context_limit() -> usize {
    env_or_dotenv("MEMORY_CONTEXT_MESSAGES")
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(3)
}

/// `MemoryManager.is_enabled`: the deployment's `MEMORY_ENABLED` flag.
pub fn enabled() -> bool {
    wegent_backend_users::users_features::memory_enabled()
}

/// `task_crd.spec.is_group_chat` from the Task snapshot the setup returned.
pub fn is_group_chat(task_json: &Value) -> bool {
    task_json
        .get("spec")
        .and_then(|spec| spec.get("is_group_chat"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// `f"{workspaceRef.namespace}/{workspaceRef.name}"`, `None` without a ref
/// (`chat_session.py:118-124`).
pub fn workspace_id(task_json: &Value) -> Option<String> {
    let reference = task_json.get("spec")?.get("workspaceRef")?;
    let namespace = reference.get("namespace")?.as_str()?;
    let name = reference.get("name")?.as_str()?;
    Some(format!("{namespace}/{name}"))
}

/// `chat_session.py:157-166`: the memory metadata's `project_id` is the raw
/// Task property rendered as a string when truthy, never the
/// `metadata.labels.projectId` selector fallback.
pub fn metadata_project_id(raw_project_id: Option<i64>) -> Option<String> {
    raw_project_id
        .filter(|project_id| *project_id > 0)
        .map(|project_id| project_id.to_string())
}

/// The fire-and-forget save request (`MemoryManager.save_user_message_async`).
pub struct SaveRequest {
    pub messages: Vec<Value>,
    pub user_id: String,
    pub team_id: String,
    pub task_id: String,
    pub subtask_id: String,
    pub workspace_id: Option<String>,
    pub project_id: Option<String>,
    pub is_group_chat: bool,
}

/// One existing subtask read at the memory build's position.
#[derive(Debug)]
struct ContextRow {
    role: String,
    status: String,
    prompt: String,
    result_value: String,
    sender_user_id: i64,
}

/// One message selected for the context, with its group-chat sender name
/// resolved (`memory/utils.py:315-360`).
struct SelectedMessage {
    role: String,
    content: String,
    sender_user_id: i64,
    sender_name: Option<String>,
}

/// Build the memory context messages for the current turn.
///
/// `existing_subtasks` is the fork-history list the setup already resolved
/// (`message_id, created_at, id` ascending); the source re-reads each row
/// through its expired ORM attributes, which is the primary-key refresh this
/// loop performs.
#[allow(clippy::too_many_arguments)]
pub async fn build_context_messages<M: Mysql>(
    mysql: &M,
    task_store: &dyn TaskStore,
    task_id: i64,
    existing_subtasks: &[MysqlRow],
    current_message: &str,
    current_user_id: i64,
    current_user_name: &str,
    is_group_chat: bool,
) -> MysqlResult<Vec<Value>> {
    let mut rows = Vec::with_capacity(existing_subtasks.len());
    for existing in existing_subtasks {
        let Some(id) = existing.get_at::<Option<i64>>(0)? else {
            continue;
        };
        let Some(row) = task_store.refresh_subtask(task_id, id).await? else {
            continue;
        };
        rows.push(context_row(&row)?);
    }
    render_context_messages(
        mysql,
        rows,
        current_message,
        current_user_id,
        current_user_name,
        is_group_chat,
    )
    .await
}

/// Build context from already loaded rows, including rows on ancestor task shards.
pub async fn build_loaded_context_messages<M: Mysql>(
    mysql: &M,
    existing_subtasks: &[MysqlRow],
    current_message: &str,
    current_user_id: i64,
    current_user_name: &str,
    is_group_chat: bool,
) -> MysqlResult<Vec<Value>> {
    let rows = existing_subtasks
        .iter()
        .map(context_row)
        .collect::<MysqlResult<_>>()?;
    render_context_messages(
        mysql,
        rows,
        current_message,
        current_user_id,
        current_user_name,
        is_group_chat,
    )
    .await
}

async fn render_context_messages<M: Mysql>(
    mysql: &M,
    rows: Vec<ContextRow>,
    current_message: &str,
    current_user_id: i64,
    current_user_name: &str,
    is_group_chat: bool,
) -> MysqlResult<Vec<Value>> {
    let mut messages = select_history(&rows, context_limit());
    if is_group_chat {
        resolve_sender_names(mysql, &mut messages).await?;
    }
    Ok(render_messages(
        &messages,
        current_message,
        current_user_id,
        current_user_name,
        is_group_chat,
    ))
}

fn context_row(row: &MysqlRow) -> MysqlResult<ContextRow> {
    let result = row.get::<Json<Value>>("result")?;
    Ok(ContextRow {
        role: row.get::<String>("role")?.unwrap_or_default(),
        status: row.get::<String>("status")?.unwrap_or_default(),
        prompt: row.get::<String>("prompt")?.unwrap_or_default(),
        result_value: result
            .and_then(|result| {
                result
                    .0
                    .get("value")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_default(),
        sender_user_id: row.get::<i64>("sender_user_id")?.unwrap_or_default(),
    })
}

/// `memory.utils.build_context_messages`'s selection: only completed
/// USER/ASSISTANT rows, the first `context_limit - 1` of them in list order,
/// with empty content skipped.
fn select_history(rows: &[ContextRow], context_limit: usize) -> Vec<SelectedMessage> {
    let completed: Vec<&ContextRow> = rows
        .iter()
        .filter(|row| row.status == "COMPLETED" && (row.role == "USER" || row.role == "ASSISTANT"))
        .collect();
    let history_count = context_limit.saturating_sub(1).min(completed.len());
    let mut messages = Vec::with_capacity(history_count);
    for row in completed.into_iter().take(history_count) {
        let content = if row.role == "USER" {
            row.prompt.clone()
        } else {
            row.result_value.clone()
        };
        if content.is_empty() {
            continue;
        }
        messages.push(SelectedMessage {
            role: row.role.clone(),
            content,
            sender_user_id: row.sender_user_id,
            sender_name: None,
        });
    }
    messages
}

/// `_format_message_content`'s group-chat sender lookup
/// (`db.query(User).filter(User.id == sender_user_id).first()`): one users read
/// per USER history message; a miss renders `User{id}`.
async fn resolve_sender_names<M: Mysql>(
    mysql: &M,
    messages: &mut [SelectedMessage],
) -> MysqlResult<()> {
    for message in messages.iter_mut().filter(|message| message.role == "USER") {
        let user = wegent_identity::user_summary::user_by_id(mysql, message.sender_user_id).await?;
        message.sender_name = Some(match user.map(|user| user.users_user_name) {
            Some(name) if !name.is_empty() => name,
            _ => format!("User{}", message.sender_user_id),
        });
    }
    Ok(())
}

/// `build_context_messages`'s message assembly, reversed to chronological
/// order and followed by the current user message.
fn render_messages(
    messages: &[SelectedMessage],
    current_message: &str,
    current_user_id: i64,
    current_user_name: &str,
    is_group_chat: bool,
) -> Vec<Value> {
    let mut rendered: Vec<Value> = messages
        .iter()
        .map(|message| {
            let role = if is_group_chat
                && !(message.role == "USER" && message.sender_user_id == current_user_id)
            {
                "assistant"
            } else if message.role == "USER" {
                "user"
            } else {
                "assistant"
            };
            let content = if is_group_chat {
                format_group_content(message)
            } else {
                message.content.clone()
            };
            json!({"role": role, "content": content})
        })
        .collect();
    rendered.reverse();

    let current_marker = format!("User[{current_user_name}]: ");
    let current = if is_group_chat && !current_message.starts_with(&current_marker) {
        format!("{current_marker}{current_message}")
    } else {
        current_message.to_string()
    };
    rendered.push(json!({"role": "user", "content": current}));
    rendered
}

/// `_format_message_content`: USER messages gain `User[{name}]: ` and
/// ASSISTANT messages `AI: `; an already prefixed text is kept.
fn format_group_content(message: &SelectedMessage) -> String {
    if message.role == "USER" {
        let prefix = format!(
            "User[{}]: ",
            message.sender_name.as_deref().unwrap_or_default()
        );
        if message.content.starts_with(&prefix) {
            message.content.clone()
        } else {
            format!("{prefix}{}", message.content)
        }
    } else if message.content.starts_with("AI: ") {
        message.content.clone()
    } else {
        format!("AI: {}", message.content)
    }
}

/// `MemoryManager.save_user_message_async`'s transport: the startup-owned
/// responses supervisor runs this fire-and-forget, and every transport or HTTP
/// failure is logged without changing the create response. The body is
/// `MemoryCreateRequest.model_dump(exclude_none=True)` with the prefixed user
/// id and `MemoryMetadata.model_dump()` (`task_id`, `subtask_id`, `team_id`,
/// `workspace_id`, `project_id`, `is_group_chat`).
pub async fn post_save(http: &brz_http::Client, save: SaveRequest) {
    let api_key = env_or_dotenv("MEMORY_API_KEY").unwrap_or_default();
    let user_id = prefixed_user(&save.user_id);
    let page = json!({
        "messages": save.messages,
        "user_id": user_id,
        "metadata": {
            "task_id": save.task_id,
            "subtask_id": save.subtask_id,
            "team_id": save.team_id,
            "workspace_id": save.workspace_id,
            "project_id": save.project_id,
            "is_group_chat": save.is_group_chat,
        },
    });
    let url = format!("{}/memories", memory_base_url());
    let mut request = match http.post(url.as_str()) {
        Ok(request) => request,
        Err(error) => {
            tracing::warn!(%error, "failed to store memory (endpoint)");
            return;
        }
    };
    request = request
        .header("Content-Type", "application/json")
        .timeout(write_timeout());
    if !api_key.is_empty() {
        request = request.header("Authorization", format!("Bearer {api_key}"));
    }
    match request.json(&page).send().await {
        // `client.py`: only HTTP 200 counts as success.
        Ok(response) if response.status().as_u16() == 200 => {
            tracing::info!("stored memory for user {}", save.user_id);
        }
        Ok(response) => {
            tracing::error!(
                status = %response.status(),
                "failed to store memory for user {}",
                save.user_id
            );
        }
        Err(error) => {
            tracing::warn!(%error, "failed to store memory for user {}", save.user_id);
        }
    }
}

fn prefixed_user(user: &str) -> String {
    let prefix = env_or_dotenv("MEMORY_USER_ID_PREFIX").unwrap_or_else(|| "wegent_user:".into());
    format!("{prefix}{user}")
}

fn task_memory_search(user_id: &str, task_id: i64) -> Value {
    json!({"query": "*", "user_id": user_id, "filters": {"task_id": task_id.to_string()}, "limit": 1000})
}

#[derive(serde::Deserialize)]
struct TaskMemoryPage {
    #[serde(default)]
    results: Vec<TaskMemory>,
}

#[derive(serde::Deserialize)]
struct TaskMemory {
    id: String,
}

fn memory_entry_url(base: &str, id: &str) -> Option<String> {
    // The memory service returns UUIDs. Keep an unexpected ID from changing the route.
    (!id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')))
    .then(|| format!("{base}/memories/{id}"))
}

/// Best-effort removal from Mem0, run by the post-commit cleanup supervisor.
#[derive(Default, serde::Deserialize, serde::Serialize)]
pub struct TaskMemoryCleanupProgress {
    #[serde(default)]
    recently_deleted: VecDeque<String>,
    #[serde(skip)]
    deleted_in_slice: usize,
}

impl TaskMemoryCleanupProgress {
    pub fn made_progress(&self) -> bool {
        self.deleted_in_slice != 0
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum TaskMemoryCleanupOutcome {
    Complete,
    Retry,
}

pub async fn cleanup_task_memories(
    http: &brz_http::Client,
    owner: i64,
    task_id: i64,
    progress: &mut TaskMemoryCleanupProgress,
) -> TaskMemoryCleanupOutcome {
    progress.deleted_in_slice = 0;
    let base = memory_base_url();
    if base.is_empty() {
        return TaskMemoryCleanupOutcome::Complete;
    }
    let api_key = env_or_dotenv("MEMORY_API_KEY").unwrap_or_default();
    let timeout = memory_timeout("MEMORY_TIMEOUT_SECONDS", 2.0);
    cleanup_task_memories_at(
        http,
        &base,
        &api_key,
        timeout,
        &prefixed_user(&owner.to_string()),
        task_id,
        progress,
    )
    .await
}

async fn cleanup_task_memories_at(
    http: &brz_http::Client,
    base: &str,
    api_key: &str,
    timeout: Duration,
    user_id: &str,
    task_id: i64,
    cleanup: &mut TaskMemoryCleanupProgress,
) -> TaskMemoryCleanupOutcome {
    let search_url = format!("{base}/search");
    let search_body = task_memory_search(user_id, task_id);
    let search = async || -> Option<TaskMemoryPage> {
        let mut request = http.post(search_url.as_str()).ok()?.timeout(timeout);
        if !api_key.is_empty() {
            request = request.header("Authorization", format!("Bearer {api_key}"));
        }
        let response = request.json(&search_body).send().await.ok()?;
        if response.status().as_u16() != 200 {
            return None;
        }
        serde_json::from_slice(&response.bytes().await.ok()?).ok()
    };

    let mut no_progress = 0;
    let recently_deleted = &mut cleanup.recently_deleted;
    let mut removed: HashSet<_> = recently_deleted.iter().cloned().collect();
    while no_progress < 3 {
        let Some(page) = search().await else {
            tracing::warn!(task_id, "could not search memories for deleted task");
            return TaskMemoryCleanupOutcome::Retry;
        };
        if page.results.is_empty() {
            return TaskMemoryCleanupOutcome::Complete;
        }
        let mut progress = false;
        let mut failed_delete = false;
        for memory in page.results {
            if removed.contains(&memory.id) {
                continue;
            }
            let Some(url) = memory_entry_url(base, &memory.id) else {
                continue;
            };
            let Ok(mut request) = http.delete(url.as_str()) else {
                continue;
            };
            request = request
                .header("Content-Type", "application/json")
                .timeout(timeout);
            if !api_key.is_empty() {
                request = request.header("Authorization", format!("Bearer {api_key}"));
            }
            if request
                .send()
                .await
                .is_ok_and(|response| response.status().as_u16() == 200)
            {
                // Keep at most one search page of acknowledged IDs across time slices.
                if recently_deleted.len() >= 1000
                    && let Some(oldest) = recently_deleted.pop_front()
                {
                    removed.remove(&oldest);
                }
                removed.insert(memory.id.clone());
                recently_deleted.push_back(memory.id);
                cleanup.deleted_in_slice += 1;
                progress = true;
            } else {
                failed_delete = true;
            }
        }
        no_progress = if progress { 0 } else { no_progress + 1 };
        if no_progress == 3 && failed_delete {
            return TaskMemoryCleanupOutcome::Retry;
        }
    }
    tracing::warn!(
        task_id,
        "task memory cleanup made no progress after three attempts"
    );
    TaskMemoryCleanupOutcome::Complete
}

/// `settings.MEMORY_BASE_URL` without its trailing slash (source default
/// `http://localhost:8080`, so an enabled deployment still attempts the save).
fn memory_base_url() -> String {
    env_or_dotenv("MEMORY_BASE_URL")
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .unwrap_or_else(|| "http://localhost:8080".to_string())
}

/// `settings.MEMORY_WRITE_TIMEOUT_SECONDS` (default `10`).
fn write_timeout() -> Duration {
    memory_timeout("MEMORY_WRITE_TIMEOUT_SECONDS", 10.0)
}

fn memory_timeout(setting: &str, default_seconds: f64) -> Duration {
    env_or_dotenv(setting)
        .and_then(|value| value.trim().parse::<f64>().ok())
        .and_then(|seconds| Duration::try_from_secs_f64(seconds.max(0.001)).ok())
        .unwrap_or_else(|| Duration::from_secs_f64(default_seconds))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_memory_search_is_scoped_to_owner_and_task() {
        assert_eq!(
            task_memory_search("deployment:user:41", 72),
            json!({"query":"*", "user_id":"deployment:user:41", "filters":{"task_id":"72"}, "limit":1000})
        );
        assert_eq!(
            memory_entry_url("http://memories", "masked-uuid"),
            Some("http://memories/memories/masked-uuid".into())
        );
        assert_eq!(memory_entry_url("http://memories", "../search"), None);
    }

    #[tokio::test]
    async fn task_memory_cleanup_stops_after_three_pages_without_progress() {
        for (stale_page, resumed) in [(false, false), (true, false), (true, true)] {
            check_no_progress_pages(stale_page, resumed).await;
        }
    }

    async fn check_no_progress_pages(stale_page: bool, resumed: bool) {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let page = r#"{"results":[{"id":"memory-a"}]}"#;
            let blocked_page = r#"{"results":[{"id":"memory-b"}]}"#;
            let mut exchanges = Vec::new();
            if !resumed {
                exchanges.extend([
                    ("POST /search", "200 OK", page),
                    ("DELETE /memories/memory-a", "200 OK", ""),
                ]);
            }
            for _ in 0..3 {
                if stale_page {
                    exchanges.push(("POST /search", "200 OK", page));
                } else {
                    exchanges.extend([
                        ("POST /search", "200 OK", blocked_page),
                        ("DELETE /memories/memory-b", "503 Unavailable", ""),
                    ]);
                }
            }
            for (method, status, body) in exchanges {
                let (socket, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(socket);
                let mut line = String::new();
                stream.read_line(&mut line).await.unwrap();
                assert!(line.starts_with(method), "{line}");
                let mut length = 0;
                let mut authenticated = false;
                loop {
                    line.clear();
                    stream.read_line(&mut line).await.unwrap();
                    let header = line.trim().to_ascii_lowercase();
                    if header.is_empty() {
                        break;
                    }
                    if let Some(value) = header.strip_prefix("content-length: ") {
                        length = value.parse::<usize>().unwrap();
                    }
                    authenticated |= header == "authorization: bearer test-token";
                }
                assert!(authenticated);
                if method == "POST /search" {
                    let mut request = vec![0; length];
                    stream.read_exact(&mut request).await.unwrap();
                    assert_eq!(
                        serde_json::from_slice::<Value>(&request).unwrap(),
                        task_memory_search("deployment:user:41", 72)
                    );
                }
                stream.get_mut().write_all(format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()
                ).as_bytes()).await.unwrap();
            }
        });
        let http = brz_http::Client::builder().build().unwrap();
        let mut progress = if resumed {
            serde_json::from_value(json!({"recently_deleted": ["memory-a"]})).unwrap()
        } else {
            TaskMemoryCleanupProgress::default()
        };
        let outcome = cleanup_task_memories_at(
            &http,
            &base,
            "test-token",
            Duration::from_secs(2),
            "deployment:user:41",
            72,
            &mut progress,
        )
        .await;
        assert_eq!(
            outcome,
            if stale_page {
                TaskMemoryCleanupOutcome::Complete
            } else {
                TaskMemoryCleanupOutcome::Retry
            }
        );
        assert_eq!(progress.deleted_in_slice, usize::from(!resumed));
        assert_eq!(progress.recently_deleted, ["memory-a"]);
        tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
    }

    fn row(role: &str, status: &str, prompt: &str, value: &str, sender: i64) -> ContextRow {
        ContextRow {
            role: role.to_string(),
            status: status.to_string(),
            prompt: prompt.to_string(),
            result_value: value.to_string(),
            sender_user_id: sender,
        }
    }

    fn with_names(messages: &mut [SelectedMessage], names: &[&str]) {
        for (message, name) in messages.iter_mut().zip(names) {
            message.sender_name = Some((*name).to_string());
        }
    }

    #[test]
    fn completed_history_is_taken_from_the_front_then_reversed() {
        let rows = vec![
            row("USER", "COMPLETED", "first", "", 6498),
            row("ASSISTANT", "COMPLETED", "", "second", 0),
            row("USER", "PENDING", "ignored", "", 6498),
        ];
        let messages = select_history(&rows, 3);
        assert_eq!(
            render_messages(&messages, "current", 6498, "示例用户", false),
            vec![
                json!({"role": "assistant", "content": "second"}),
                json!({"role": "user", "content": "first"}),
                json!({"role": "user", "content": "current"}),
            ]
        );
    }

    #[test]
    fn empty_content_is_skipped_and_context_limit_caps_the_history() {
        let rows = vec![
            row("USER", "COMPLETED", "", "", 6498),
            row("USER", "COMPLETED", "one", "", 6498),
            row("ASSISTANT", "COMPLETED", "", "two", 0),
            row("USER", "COMPLETED", "three", "", 6498),
            row("ASSISTANT", "RUNNING", "", "running", 0),
        ];
        // `context_limit = 2` keeps the first completed row only, which has
        // empty content and is skipped, like the source's `continue`.
        let messages = select_history(&rows, 2);
        assert!(messages.is_empty());
        let rendered = render_messages(&messages, "current", 6498, "示例用户", false);
        assert_eq!(
            rendered,
            vec![json!({"role": "user", "content": "current"})]
        );
        // A wider limit takes the next completed rows in list order.
        let messages = select_history(&rows, 4);
        let contents: Vec<&str> = messages.iter().map(|m| m.content.as_str()).collect();
        assert_eq!(contents, ["one", "two"]);
    }

    #[test]
    fn group_chat_prefixes_and_roles_follow_the_sender() {
        let rows = vec![
            row("USER", "COMPLETED", "hello", "", 7),
            row("ASSISTANT", "COMPLETED", "", "answer", 0),
            row("USER", "COMPLETED", "mine", "", 6498),
        ];
        let mut messages = select_history(&rows, 4);
        with_names(&mut messages, &["Alice", "", "示例用户"]);
        let rendered = render_messages(&messages, "current", 6498, "示例用户", true);
        assert_eq!(
            rendered,
            vec![
                json!({"role": "user", "content": "User[示例用户]: mine"}),
                json!({"role": "assistant", "content": "AI: answer"}),
                json!({"role": "assistant", "content": "User[Alice]: hello"}),
                json!({"role": "user", "content": "User[示例用户]: current"}),
            ]
        );
    }

    #[test]
    fn workspace_id_renders_namespace_and_name() {
        let task =
            json!({"spec": {"workspaceRef": {"namespace": "default", "name": "workspace-1"}}});
        assert_eq!(workspace_id(&task), Some("default/workspace-1".to_string()));
        assert_eq!(workspace_id(&json!({"spec": {}})), None);
    }

    #[test]
    fn metadata_project_id_requires_a_positive_column_value() {
        assert_eq!(metadata_project_id(None), None);
        assert_eq!(metadata_project_id(Some(0)), None);
        assert_eq!(metadata_project_id(Some(2584)), Some("2584".to_string()));
    }

    #[test]
    fn group_flag_reads_the_crd() {
        assert!(is_group_chat(&json!({"spec": {"is_group_chat": true}})));
        assert!(!is_group_chat(&json!({"spec": {}})));
    }
}
