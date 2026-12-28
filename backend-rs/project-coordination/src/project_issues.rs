// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Provider-aware Issue carriers created by scheduled and external events.

use crate::{
    board_snapshot::external_provider::{
        ProviderCredential, decrypt_provider_token, url_encode_path,
    },
    project_authority as authority,
    project_store::{self as store, Node, iso},
};
use anyhow::{Context, Result, bail};
use brz_mysql::{FromMysqlRow, Json, MysqlService, MysqlTransaction};
use chrono::Utc;
use serde_json::{Value, json};

#[derive(Clone, Copy)]
pub struct IssueStore<'a> {
    pub mysql: &'a MysqlService,
    pub credential_key: &'a str,
}

pub struct Issue {
    pub id: String,
    pub title: String,
}

pub async fn create(
    state: &IssueStore<'_>,
    project: &Node,
    owner: i64,
    title: &str,
    description: &str,
    tags: &[&str],
    context: &Value,
) -> Result<Issue> {
    authority::require(state.mysql, &project.id, owner).await?;
    let title: String = title.chars().take(255).collect();
    if matches!(
        project.metadata.0["task_provider"].as_str(),
        Some("github" | "gitlab")
    ) {
        return create_external(state, project, owner, &title, description, tags).await;
    }
    let metadata = initial_metadata(project, owner, &title, description, tags, context);
    Ok(state
        .mysql
        .with_transaction(async |tx| {
            let mut project = lock_issue_project(tx, &project.id).await?;
            let sequence = reserve_issue_numbers(
                tx,
                &project.id,
                &project.name,
                &mut project.project_key,
                project.next_item_number,
                1,
            )
            .await?;
            insert_issue_on(
                tx,
                &project,
                owner,
                &title,
                description,
                context,
                sequence,
                metadata,
            )
            .await
        })
        .await?)
}

/// Evaluate under the project lock. Imported projects may have a null or default
/// counter. Archived Issues still own their numbers, and provider indexes may
/// have only a numbered ID. Initialized counters avoid the history lookup.
pub const NEXT_ISSUE_NUMBER_SQL: &str =
    "CASE WHEN loop_items.next_item_number > 1 THEN loop_items.next_item_number
    ELSE (SELECT COALESCE(MAX(CASE
            WHEN prior.sequence_number > 0 THEN prior.sequence_number
            WHEN prior.id REGEXP '^[A-Za-z0-9]{2,16}-[1-9][0-9]{0,9}$'
                AND (NULLIF(TRIM(loop_items.project_key), '') IS NULL
                    OR SUBSTRING_INDEX(prior.id, '-', 1) = loop_items.project_key)
                AND CAST(SUBSTRING_INDEX(prior.id, '-', -1) AS SIGNED) <= 2147483647
                THEN CAST(SUBSTRING_INDEX(prior.id, '-', -1) AS SIGNED)
            ELSE 0 END), 0) + 1
        FROM loop_items AS prior
        WHERE prior.cloud_project_id = loop_items.id AND prior.resource_type = 'task')
    END";

pub async fn lock_issue_project(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
) -> brz_mysql::MysqlResult<Node> {
    let row: brz_mysql::MysqlRow = tx
        .fetch_one(
            format!(
                "SELECT {}, {NEXT_ISSUE_NUMBER_SQL} AS first_sequence
                 FROM loop_items WHERE id=? AND resource_type='project' FOR UPDATE",
                store::COLUMNS
            ),
            (project_id,),
        )
        .await?;
    let next_item_number = row.get_required("first_sequence")?;
    Ok(Node {
        next_item_number,
        ..Node::from_mysql_row(row)?
    })
}

pub const ISSUE_NUMBER_LIMIT: &str = "Project issue number limit reached";

/// Reserve one contiguous range under the existing project lock. The key and
/// counter commit only with the Issues, including an entire assistant dispatch.
pub async fn reserve_issue_numbers(
    tx: &mut impl MysqlTransaction,
    project_id: &str,
    name: &str,
    key: &mut String,
    first: i64,
    count: usize,
) -> brz_mysql::MysqlResult<i64> {
    let next = first
        .checked_add_unsigned(count as u64)
        .and_then(|value| i32::try_from(value).ok())
        .ok_or_else(|| brz_mysql::MysqlError::InvalidQuery {
            reason: ISSUE_NUMBER_LIMIT.into(),
        })?;
    if !key.trim().is_empty() {
        tx.execute(
            "UPDATE loop_items SET next_item_number=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
            (next, project_id),
        )
        .await?;
        return Ok(first);
    }
    // Match project creation. The unique index arbitrates concurrent key claims.
    let prefix = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect::<String>()
        .to_ascii_uppercase();
    let prefix = if prefix.is_empty() { "PRJ" } else { &prefix };
    let mut attempt = 0;
    loop {
        attempt += 1;
        let suffix = store::new_uuid()[..6].to_ascii_uppercase();
        let candidate = format!("{prefix}{suffix}");
        match tx.execute(
            "UPDATE loop_items SET project_key=?,next_item_number=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?",
            (candidate.as_str(), next, project_id),
        ).await {
            Ok(_) => {
                *key = candidate;
                return Ok(first);
            }
            Err(error) if error.database_code() == Some(1062) && attempt < 10 => continue,
            Err(error) => return Err(error),
        }
    }
}

/// Insert one local Issue after the caller has locked the project and allocated
/// the sequence number as part of its reservation.
#[allow(clippy::too_many_arguments)]
pub async fn insert_issue_on(
    tx: &mut impl MysqlTransaction,
    project: &Node,
    owner: i64,
    title: &str,
    description: &str,
    context: &Value,
    sequence: i64,
    mut metadata: Value,
) -> brz_mysql::MysqlResult<Issue> {
    let title: String = title.chars().take(255).collect();
    let id = format!("{}-{sequence}", project.project_key);
    let status = initial_issue_status(project, owner, context, &mut metadata);
    store::insert(
        tx,
        "task",
        json!({
            "id":id,"cloud_project_id":project.id,"sequence_number":sequence,
        "created_by_user_id":owner,"title":title,"description":description,
            "priority":"medium","status":status,"metadata":metadata
        }),
    )
    .await?;
    Ok(Issue { id, title })
}

pub fn initial_issue_status<'a>(
    project: &'a Node,
    owner: i64,
    context: &Value,
    metadata: &mut Value,
) -> &'a str {
    let status = project.metadata.0["board_config"]["statuses"]
        .as_array()
        .map(|statuses| {
            statuses
                .first()
                .and_then(|value| value["id"].as_str())
                .unwrap_or("")
        })
        .unwrap_or("inbox");
    if !status.is_empty() {
        metadata["status_history"] = json!([issue_status_event(
            ("", ""),
            (status, &status_name(project, status)),
            "create",
            owner,
            &iso(Utc::now().naive_utc())
        )]);
    }
    attribute_history(metadata, "status_history", &automation_actor(context));
    status
}

pub fn issue_metadata(
    project: &Node,
    owner: i64,
    title: &str,
    description: &str,
    tags: &[&str],
    context: &Value,
) -> Value {
    initial_metadata(project, owner, title, description, tags, context)
}

fn initial_metadata(
    project: &Node,
    owner: i64,
    title: &str,
    description: &str,
    tags: &[&str],
    context: &Value,
) -> Value {
    let mut metadata = json!({"security_level":if project.metadata.0["default_issue_security"]=="related"{"related"}else{"open"},"tags":tags,"automation":context,
        "content_revision":1,"read_revisions":{owner.to_string():1}});
    metadata["automation"]["prompt"] = json!(description);
    let definition = &project.metadata.0["workflow_definition"];
    if definition.is_object()
        && (definition["stage_mode"] == "dag" || definition["advancement_policy"] == "ai")
    {
        metadata["workflow"] = instantiate(definition);
    }
    add_change_request_badges(&mut metadata, &format!("{title}\n{description}"));
    metadata
}

/// Apply the project schema defaults before creating a new Issue snapshot.
/// Explicit instances also need node defaults, even in the absence of stage mode.
pub fn instantiate_workflow(definition: &Value) -> Value {
    let input = brz_json::OpaqueJson::from(definition.clone());
    let defaults =
        crate::cloud_projects::workflow_definition::workflow_definition_value(Some(&input));
    let mut normalized = json!(defaults);
    if definition.get("stage_mode").is_none()
        && normalized["nodes"]
            .as_array()
            .is_some_and(|nodes| !nodes.is_empty())
    {
        normalized["stage_mode"] = json!("dag");
    }
    instantiate(&normalized)
}

fn instantiate(definition: &Value) -> Value {
    let mut nodes = if definition["stage_mode"] == "dag" {
        definition["nodes"].as_array().cloned().unwrap_or_default()
    } else {
        Vec::new()
    };
    for node in &mut nodes {
        let completed = node["node_type"] == "event" && node["role"] == "start";
        let root = node["depends_on"].as_array().is_none_or(|v| v.is_empty())
            && node["loop_id"].as_str().is_none_or(|v| v.is_empty())
            && !matches!(node["node_type"].as_str(), Some("loop_start" | "branch"));
        let status = if completed {
            "completed"
        } else if root {
            "ready"
        } else {
            "blocked"
        };
        let object = node.as_object_mut().expect("validated workflow node");
        object.insert("status".into(), json!(status));
        object.insert(
            "loop_state".into(),
            json!(if completed { "completed" } else { "idle" }),
        );
        for (key, value) in [
            ("attempts", json!(0)),
            ("pending_events", json!([])),
            ("catch_up_done", json!(false)),
            ("task_ids", json!([])),
            ("task_statuses", json!({})),
            ("delivery_ids", json!([])),
            ("decision_history", json!([])),
            ("collectors", json!({})),
        ] {
            object.insert(key.into(), value);
        }
        for key in [
            "active_condition",
            "loop_deadline",
            "exit_reason",
            "last_event",
            "activated_at",
            "task_binding_id",
            "trigger_event",
            "execution_id",
            "automation_run_id",
            "execution_error",
        ] {
            object.insert(key.into(), Value::Null);
        }
    }
    json!({"version":1,"definition_version":definition["version"].as_i64().unwrap_or(1),"stage_mode":definition["stage_mode"].as_str().unwrap_or("none"),"advancement_policy":definition["advancement_policy"].as_str().unwrap_or("manual"),"coordinator_prompt":definition["coordinator_prompt"].as_str().unwrap_or(""),"approval_policy":definition["approval_policy"].as_str().unwrap_or("required"),"ai_automation_rule_id":definition["ai_automation_rule_id"],"execution_config":definition["execution_config"],"orchestration_status":"idle","active_run_id":null,"active_plan_version":null,"current_stage_id":null,"nodes":nodes})
}

pub use store::status_name;

fn add_change_request_badges(metadata: &mut Value, content: &str) {
    update_change_request_source(metadata, "issue", content)
}

pub fn update_change_request_source(metadata: &mut Value, source: &str, content: &str) {
    let regex =
        regex::Regex::new(r#"(?i)https?://[^\s<>\"'`\])}（）【】］》」』”’、。，；：！？]+"#)
            .expect("static URL pattern");
    let mut urls = std::collections::BTreeSet::new();
    for found in regex.find_iter(content) {
        let raw = found.as_str().trim_end_matches([
            '.', ',', ';', ':', '!', '?', '。', '，', '；', '：', '！', '？', '、', '）', ']',
            '】', '］', '〉', '》', '」', '』', '”', '’',
        ]);
        if let Ok(url) = url::Url::parse(raw) {
            if !url.username().is_empty() || url.password().is_some() {
                continue;
            }
            let segments: Vec<_> = url.path().trim_matches('/').split('/').collect();
            let marker = segments
                .iter()
                .position(|part| *part == "pull")
                .filter(|index| *index == 2)
                .or_else(|| {
                    segments
                        .windows(2)
                        .position(|parts| parts == ["-", "merge_requests"])
                        .map(|index| index + 1)
                });
            if let Some(index) = marker
                && let Some(number) = segments
                    .get(index + 1)
                    .and_then(|v| v.parse::<u64>().ok())
                    .filter(|v| *v > 0 && *v <= 9_007_199_254_740_991)
            {
                let path = segments[..=index].join("/");
                urls.insert(format!(
                    "{}/{path}/{number}",
                    url.origin().ascii_serialization()
                ));
            }
        }
    }
    let badges:Vec<_>=urls.into_iter().map(|url|json!({"id":url,"label":format!("{}{}",if url.contains("/-/merge_requests/"){"!"}else{"#"},url.rsplit('/').next().unwrap_or("")),"url":url,"icon":"git-pull-request","tone":"neutral"})).collect();
    if !metadata.is_object() {
        *metadata = json!({})
    }
    let previous = metadata["badge_sources"].as_object();
    let mut sources = previous.cloned().unwrap_or_default();
    if badges.is_empty() && !sources.contains_key(source) {
        return;
    }
    if previous.is_none() {
        let unmanaged: Vec<_> = metadata["badges"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|badge| badge["id"].is_string() && badge["label"].is_string())
            .cloned()
            .collect();
        if !unmanaged.is_empty() {
            sources.insert("unmanaged".into(), json!(unmanaged));
        }
    }
    if badges.is_empty() {
        sources.remove(source);
    } else {
        sources.insert(source.into(), json!(badges));
    }
    let mut merged = std::collections::BTreeMap::new();
    for badges in sources.values() {
        for badge in badges.as_array().into_iter().flatten() {
            if let Some(id) = badge["id"].as_str() {
                merged.insert(id.to_owned(), badge.clone());
            }
        }
    }
    metadata["badge_sources"] = Value::Object(sources);
    metadata["badges"] = json!(merged.into_values().collect::<Vec<_>>());
}

async fn provider_request(
    state: &IssueStore<'_>,
    project: &Node,
    method: &str,
    path: &str,
    body: &Value,
) -> Result<Value> {
    let provider = project.metadata.0["task_provider"].as_str().unwrap_or("");
    let config = &project.metadata.0["provider_config"];
    let repository = config["repository"]
        .as_str()
        .unwrap_or("")
        .trim()
        .trim_matches('/');
    if repository.is_empty() {
        bail!("Provider repository is required")
    }
    let domain = config["domain"]
        .as_str()
        .unwrap_or(if provider == "github" {
            "github.com"
        } else {
            "gitlab.com"
        })
        .trim();
    let credential: ProviderCredential = serde_json::from_value(config["credential"].clone())
        .context("Provider credential is not configured")?;
    if credential.context != format!("{provider}:{domain}:{repository}") {
        bail!("provider credential context does not match project")
    }
    let token =
        decrypt_provider_token(state.credential_key, &credential).map_err(anyhow::Error::msg)?;
    let default = if provider == "github" {
        "https://api.github.com".to_owned()
    } else {
        format!("https://{domain}/api/v4")
    };
    let base = config["api_base"]
        .as_str()
        .unwrap_or(&default)
        .trim_end_matches('/');
    static CLIENT: std::sync::OnceLock<brz_http::Client> = std::sync::OnceLock::new();
    if CLIENT.get().is_none() {
        let client = brz_http::Client::builder()
            .read_timeout(std::time::Duration::from_secs(30))
            .build()?;
        let _ = CLIENT.set(client);
    }
    let client = CLIENT.get().context("Issue HTTP client unavailable")?;
    let url = format!("{base}{path}");
    let request = match method {
        "POST" => client.post(&url)?,
        "PATCH" => client.request(brz_http::Method::PATCH, &url)?,
        "PUT" => client.put(&url)?,
        _ => client.get(&url)?,
    };
    let request = if provider == "github" {
        request
            .header("authorization", format!("Bearer {token}"))
            .header("accept", "application/vnd.github+json")
    } else {
        request.header("PRIVATE-TOKEN", token)
    };
    let response = if method == "GET" {
        request
    } else {
        request.json(body)
    }
    .send()
    .await?;
    if !response.status().is_success() {
        return Err(ProviderRequestError {
            status: response.status().as_u16(),
        }
        .into());
    }
    Ok(response.json().await?)
}

#[derive(Debug)]
pub struct ProviderRequestError {
    pub status: u16,
}
impl std::fmt::Display for ProviderRequestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Provider request failed: HTTP {}", self.status)
    }
}
impl std::error::Error for ProviderRequestError {}

fn issue_path(project: &Node, number: Option<i64>) -> Result<String> {
    let repository = project.metadata.0["provider_config"]["repository"]
        .as_str()
        .context("Provider repository is required")?
        .trim()
        .trim_matches('/');
    let mut path = if project.metadata.0["task_provider"] == "github" {
        format!("/repos/{repository}/issues")
    } else {
        format!("/projects/{}/issues", url_encode_path(repository))
    };
    if let Some(number) = number {
        path.push_str(&format!("/{number}"));
    }
    Ok(path)
}

async fn create_external(
    state: &IssueStore<'_>,
    project: &Node,
    owner: i64,
    title: &str,
    description: &str,
    tags: &[&str],
) -> Result<Issue> {
    #[derive(FromMysqlRow)]
    struct User {
        user_name: String,
    }
    let owner_row: User = state
        .mysql
        .fetch_one("SELECT user_name FROM users WHERE id=?", (owner,))
        .await?;
    let name = owner_row
        .user_name
        .replace([':', ','], " ")
        .trim()
        .to_owned();
    let mut labels: Vec<String> = tags
        .iter()
        .filter(|value| {
            ![
                "wegent:priority:",
                "wegent:status:",
                "wegent:assignee:",
                "wegent:security:",
            ]
            .iter()
            .any(|prefix| value.starts_with(prefix))
        })
        .map(|v| v.to_string())
        .collect();
    labels.extend([
        format!("wegent:creator:{owner}:{name}"),
        "wegent:priority:medium".into(),
        "wegent:status:inbox".into(),
        format!(
            "wegent:security:{}",
            if project.metadata.0["default_issue_security"] == "related" {
                "related"
            } else {
                "open"
            }
        ),
    ]);
    let github = project.metadata.0["task_provider"] == "github";
    let payload = if github {
        json!({"title":title,"body":description,"labels":labels})
    } else {
        json!({"title":title,"description":description,"labels":labels.join(",")})
    };
    let value = provider_request(
        state,
        project,
        "POST",
        &issue_path(project, None)?,
        &payload,
    )
    .await?;
    let number = value[if github { "number" } else { "iid" }]
        .as_i64()
        .context("Provider returned an Issue without its number")?;
    let id = format!("{}-{number}", project.project_key);
    let mut metadata = json!({"external_index":true});
    add_change_request_badges(&mut metadata, &format!("{title}\n{description}"));
    if metadata["badges"]
        .as_array()
        .is_some_and(|values| !values.is_empty())
    {
        state
            .mysql
            .with_transaction(async |tx| {
                store::insert(
                    tx,
                    "task",
                    json!({"id":id,"cloud_project_id":project.id,"metadata":metadata}),
                )
                .await?;
                Ok(())
            })
            .await?;
    }
    Ok(Issue {
        id,
        title: title.into(),
    })
}

/// `_require_issue`'s carrier read on the execution path: a local project
/// resolves the issue through the labeled `loop_items` point query
/// (`db.get(LoopItem, ...)`), while an external provider keeps [`load`]'s
/// provider branch (and its credential/API work).
pub async fn load_execution_issue(
    state: &IssueStore<'_>,
    project: &Node,
    id: &str,
    user: i64,
) -> Result<Node> {
    if matches!(
        project.metadata.0["task_provider"].as_str(),
        Some("github" | "gitlab")
    ) {
        return load(state, project, id, user).await;
    }
    let row = crate::loop_tasks::loop_repository::LoopItemRepository::new(state.mysql)
        .get_loop_item_raw(id, "task")
        .await?
        .context("Automation task carrier is unavailable")?;
    Ok(Node {
        id: row.id,
        cloud_project_id: row.cloud_project_id,
        created_by_user_id: row.created_by_user_id.unwrap_or(0),
        assignee_user_id: row.assignee_user_id.unwrap_or(0),
        metadata: Json(
            row.metadata
                .map(|metadata| metadata.0)
                .unwrap_or_else(|| json!({})),
        ),
        resource_type: "task".into(),
        parent_id: String::new(),
        loop_item_id: String::new(),
        name: String::new(),
        project_key: String::new(),
        next_item_number: 1,
        local_project_id: 0,
        assignee_team_id: 0,
        priority: String::new(),
        title: String::new(),
        description: String::new(),
        status: String::new(),
        source: String::new(),
        user_id: 0,
        task_user_id: 0,
        task_id: String::new(),
        task_title: String::new(),
        device_id: String::new(),
        backend_task_id: 0,
        assignee_agent_id: String::new(),
        due_at: None,
        version: 1,
    })
}

pub async fn load(state: &IssueStore<'_>, project: &Node, id: &str, user: i64) -> Result<Node> {
    if !matches!(
        project.metadata.0["task_provider"].as_str(),
        Some("github" | "gitlab")
    ) {
        // Dispatch may run inline immediately after Issue creation.
        return state
            .mysql
            .with_transaction(async |tx| store::get_on(&mut &mut *tx, "task", id).await)
            .await?
            .filter(|issue| issue.cloud_project_id == project.id)
            .context("Automation task carrier is unavailable");
    }
    let prefix = format!("{}-", project.project_key);
    let number = id
        .strip_prefix(&prefix)
        .and_then(|number| number.parse::<i64>().ok())
        .context("Automation task carrier is unavailable")?;
    let value = provider_request(
        state,
        project,
        "GET",
        &issue_path(project, Some(number))?,
        &Value::Null,
    )
    .await?;
    let labels: Vec<_> = value["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|label| label.as_str().or_else(|| label["name"].as_str()))
        .collect();
    let title = value["title"].as_str().unwrap_or("");
    let description = value[if project.metadata.0["task_provider"] == "github" {
        "body"
    } else {
        "description"
    }]
    .as_str()
    .unwrap_or("");
    let status = labels
        .iter()
        .find_map(|label| label.strip_prefix("wegent:status:"))
        .unwrap_or("pending");
    let priority = labels
        .iter()
        .find_map(|label| label.strip_prefix("wegent:priority:"))
        .unwrap_or("none");
    let creator = labels
        .iter()
        .find_map(|label| label.strip_prefix("wegent:creator:"))
        .and_then(|value| value.split(':').next())
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    let security = labels
        .iter()
        .find_map(|label| label.strip_prefix("wegent:security:"))
        .unwrap_or(
            if project.metadata.0["default_issue_security"] == "related" {
                "related"
            } else {
                "open"
            },
        );
    let assigned_user = labels
        .iter()
        .find_map(|label| label.strip_prefix("wegent:assignee:user:"))
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    let mut snapshot = store::get(state.mysql, "task", id)
        .await?
        .unwrap_or_else(|| {
            let mut issue = project.clone();
            issue.id = id.into();
            issue.resource_type = "task".into();
            issue.cloud_project_id = project.id.clone();
            issue
        });
    snapshot.created_by_user_id = creator;
    snapshot.assignee_user_id = assigned_user;
    snapshot.metadata = Json(json!({"security_level":security}));
    authority::require_issue(state.mysql, project, &snapshot, user).await?;
    let tags = Value::Array(
        labels
            .into_iter()
            .filter(|label| !label.starts_with("wegent:"))
            .map(Value::from)
            .collect(),
    );
    // Missing adjacent Issue IDs share an InnoDB gap under REPEATABLE READ.
    // Lock only existing rows. If two readers discover the same new Issue,
    // the unique key picks the creator and both refresh the locked winner.
    let issue = state.mysql.with_transaction_options(store::automation_write_options(), async |tx| {
        let mut existing = store::locked(tx, "task", id).await?;
        if existing.is_none() {
            store::insert_once(tx, "task", json!({
                "id": id, "cloud_project_id": project.id, "title": title,
                "description": description, "status": status, "priority": priority,
                "created_by_user_id": creator, "assignee_user_id": assigned_user,
                "metadata":{"external_index":true,"security_level":security,"tags":tags}
            })).await?;
            existing = store::locked(tx, "task", id).await?;
        }
        let Some(row) = existing.filter(|row| row.cloud_project_id == project.id) else {
            return Ok(None);
        };
        if row.title == title && row.description == description && row.status == status
            && row.priority == priority && row.created_by_user_id == creator
            && row.assignee_user_id == assigned_user && row.metadata.0["external_index"] == true
            && row.metadata.0["security_level"] == security && row.metadata.0["tags"] == tags
        {
            return Ok(Some(row));
        }
        let mut metadata = row.meta();
        metadata["external_index"] = json!(true);
        metadata["security_level"] = json!(security);
        metadata["tags"] = tags;
        tx.execute(
            "UPDATE loop_items SET title=?,description=?,status=?,priority=?,created_by_user_id=?,assignee_user_id=?,metadata=? WHERE id=?",
            (title, description, status, priority, creator, assigned_user, Json(metadata), id),
        ).await?;
        // Dispatch needs the exact row just written, even before replication catches up.
        store::get_on(&mut &mut *tx, "task", id).await
    })
        .await?
        .context("Automation task carrier is unavailable")?;
    authority::require_issue(state.mysql, project, &issue, user).await?;
    Ok(issue)
}

mod assignment;
pub use assignment::assign_external;

/// Keep the automation source distinct from the user used for authorization.
pub fn automation_actor(context: &Value) -> Value {
    if !context["rule_id"].is_string() || !context["run_id"].is_string() {
        return Value::Null;
    }
    json!({"rule_id":context["rule_id"],"rule_name":context.get("rule_name").filter(|v|v.as_str().is_some_and(|s|!s.is_empty())).unwrap_or(&context["rule_id"]),"run_id":context["run_id"]})
}

pub fn attribute_history(metadata: &mut Value, key: &str, automation: &Value) {
    if automation.is_object()
        && let Some(last) = metadata[key]
            .as_array_mut()
            .and_then(|rows| rows.last_mut())
    {
        last["automation"] = automation.clone();
    }
}

pub fn assignment_status_history(
    metadata: &mut Value,
    project: &Node,
    previous: &str,
    current: &str,
    user: i64,
) {
    let mut history = metadata["status_history"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    history.push(issue_status_event(
        (previous, &status_name(project, previous)),
        (current, &status_name(project, current)),
        "assignment",
        user,
        &Utc::now().to_rfc3339(),
    ));
    metadata["status_history"] = json!(history);
}

pub fn issue_status_event(
    from: (&str, &str),
    to: (&str, &str),
    trigger: &str,
    actor: i64,
    at: &str,
) -> Value {
    json!({
        "from_status": from.0,
        "from_status_name": from.1,
        "to_status": to.0,
        "to_status_name": to.1,
        "trigger": trigger,
        "by_user_id": actor,
        "at": at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workflow_roots_and_start_events_have_the_source_initial_states() {
        let result = instantiate(
            &json!({"stage_mode":"dag","nodes":[{"id":"start","node_type":"event","role":"start"},{"id":"a","node_type":"task","depends_on":[]},{"id":"b","node_type":"task","depends_on":["a"]},{"id":"branch","node_type":"branch","depends_on":[]}]}),
        );
        assert_eq!(result["nodes"][0]["status"], "completed");
        assert_eq!(result["nodes"][1]["status"], "ready");
        assert_eq!(result["nodes"][2]["status"], "blocked");
        assert_eq!(result["nodes"][3]["status"], "blocked");
    }
    #[test]
    fn issue_links_end_before_localized_punctuation() {
        let mut metadata = json!({});
        update_change_request_source(
            &mut metadata,
            "issue",
            "https://gitlab.example/acme/app/-/merge_requests/3（已合并）HTTPS://github.com/acme/app/pull/7，待审核",
        );
        let badges = metadata["badges"].as_array().unwrap();
        assert_eq!(badges.len(), 2);
        assert_eq!(badges[0]["label"], "#7");
        assert_eq!(badges[1]["label"], "!3");
    }

    #[test]
    fn source_badges_preserve_unmanaged_and_other_activities_and_remove_only_their_source() {
        let mut metadata = json!({"badges":[{"id":"legacy","label":"old"}]});
        update_change_request_source(
            &mut metadata,
            "activity:m1",
            "Created https://github.com/acme/app/pull/7.",
        );
        assert_eq!(metadata["badge_sources"]["unmanaged"][0]["id"], "legacy");
        assert_eq!(metadata["badges"].as_array().unwrap().len(), 2);
        update_change_request_source(
            &mut metadata,
            "activity:m2",
            "https://gitlab.example/acme/app/-/merge_requests/3",
        );
        update_change_request_source(&mut metadata, "activity:m1", "");
        assert!(metadata["badge_sources"].get("activity:m1").is_none());
        assert_eq!(metadata["badge_sources"]["activity:m2"][0]["label"], "!3");
        assert_eq!(metadata["badges"].as_array().unwrap().len(), 2);
        let before = metadata.clone();
        update_change_request_source(&mut metadata, "activity:missing", "");
        assert_eq!(metadata, before);
    }
}
