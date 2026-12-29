// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//! Persist the definition and its private Team in the caller's transaction.
use super::*;
use brz_mysql::{MysqlError, MysqlRow};
use std::collections::{BTreeMap, HashMap};

pub(super) fn new_agent(project: i64, user: i32, input: &Input) -> AgentRow {
    AgentRow {
        id: crate::project_store::id(),
        cloud_project_id: project.to_string(),
        title: input.name.clone(),
        name: input.name.clone(),
        description: Some(String::new()),
        status: Some("active".into()),
        created_by_user_id: Some(user),
        device_id: None,
        local_project_id: None,
        created_at: None,
        updated_at: None,
        deleted_at: None,
        version: Some(1),
        metadata: None,
    }
}

const AGENT_COLUMNS: &str = "id, cloud_project_id, title, name, description, status, created_by_user_id, \
    device_id, local_project_id, created_at, updated_at, deleted_at, version, metadata";

pub(super) async fn existing(
    mysql: &impl Mysql,
    project: i64,
    id: &str,
    user: i32,
    input: &Input,
) -> Result<(AgentRow, Option<i32>), FastApiError> {
    let row: MysqlRow = mysql
        .fetch_optional(
            format!(
                "SELECT {AGENT_COLUMNS}, updated_by_user_id \nFROM loop_items \nWHERE loop_items.id = {} AND \
            loop_items.cloud_project_id = '{project}' AND (loop_items.deleted_at IS NULL OR \
            loop_items.deleted_at IN ('1970-01-01 00:00:00', '1970-01-01 00:00:01')) AND \
            loop_items.resource_type IN ('chat_agent') \n LIMIT 1",
                quote(id)
            ),
            (),
        )
        .await
        .map_err(internal_error)?
        .ok_or_else(|| FastApiError::not_found("Project chat AI not found"))?;
    let previous = row.get("updated_by_user_id").map_err(internal_error)?;
    let agent = decode_agent(row).map_err(internal_error)?;
    if !agents::agent_visible_to_user(&agent, user) {
        return Err(FastApiError::forbidden(
            "Private Agent is not shared with this member",
        ));
    }
    if agent.version != input.version {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Project chat AI changed",
        ));
    }
    if agent.created_by_user_id != Some(user) {
        let can_edit = agent.bot_config().wegent_team_id().is_none()
            && BoardSnapshotRepository::new(mysql)
                .require_cloud_project_role(project, user)
                .await
                .map_err(internal_error)?
                .is_some_and(|access| has_permission(&access.role, "Maintainer"));
        if !can_edit && input.changes_execution() {
            return Err(FastApiError::forbidden(
                "Only the Agent creator can change executable configuration",
            ));
        }
    }
    Ok((agent, previous))
}

pub(super) async fn refresh(tx: &mut MysqlTransactionService, id: &str) -> MysqlResult<AgentRow> {
    let row: MysqlRow = tx
        .fetch_one(
            format!(
                "SELECT {AGENT_COLUMNS} \nFROM loop_items \nWHERE loop_items.id = {} AND \
        loop_items.resource_type IN ('chat_agent')",
                quote(id)
            ),
            (),
        )
        .await?;
    decode_agent(row)
}

fn decode_agent(row: MysqlRow) -> MysqlResult<AgentRow> {
    Ok(AgentRow {
        id: row.get_required("id")?,
        cloud_project_id: row.get_required("cloud_project_id")?,
        title: row.get("title")?,
        name: row.get("name")?,
        description: row.get("description")?,
        status: row.get("status")?,
        created_by_user_id: row.get("created_by_user_id")?,
        device_id: row.get("device_id")?,
        local_project_id: row.get("local_project_id")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        deleted_at: row.get("deleted_at")?,
        version: row.get("version")?,
        metadata: row.get::<Value>("metadata")?.map(Json),
    })
}

pub(super) async fn insert(
    tx: &mut MysqlTransactionService,
    agent: &AgentRow,
    user: i32,
) -> MysqlResult<()> {
    let schema = LoopNodeSchema::load(tx).await?;
    let mut fields = BTreeMap::from([
        ("id", quote(&agent.id)),
        ("resource_type", "'chat_agent'".into()),
        ("cloud_project_id", quote(&agent.cloud_project_id)),
        ("created_by_user_id", user.to_string()),
    ]);
    for (key, val) in values(agent, Some(user)) {
        if let Some(v) = val {
            fields.insert(key, v);
        }
    }
    if let Some(metadata) = &agent.metadata {
        fields.insert("metadata", json_literal(&metadata.0));
    }
    schema.insert(tx, fields).await?;
    save_team(tx, agent, true).await
}

type Values = [(&'static str, Option<String>); 7];
pub(super) fn values(agent: &AgentRow, editor: Option<i32>) -> Values {
    [
        ("name", agent.name.as_deref().map(quote)),
        ("title", agent.title.as_deref().map(quote)),
        ("description", agent.description.as_deref().map(quote)),
        ("updated_by_user_id", editor.map(|n| n.to_string())),
        ("status", agent.status.as_deref().map(quote)),
        (
            "local_project_id",
            agent
                .local_project_id
                .filter(|v| *v != 0)
                .map(|n| n.to_string()),
        ),
        (
            "device_id",
            agent
                .device_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(quote),
        ),
    ]
}

pub(super) async fn update(
    tx: &mut MysqlTransactionService,
    agent: &mut AgentRow,
    old: Values,
    initial_metadata: &Value,
    user: i32,
) -> MysqlResult<()> {
    let schema = LoopNodeSchema::load(tx).await?;
    let mut changes = vec![];
    for ((key, val), (_, previous)) in values(agent, Some(user)).into_iter().zip(old) {
        if val != previous {
            let sentinel = if key == "local_project_id" { "0" } else { "''" };
            let val = val
                .as_deref()
                .unwrap_or_else(|| schema.unset(key, sentinel));
            changes.push(format!("{key}={val}"));
        }
    }
    // SQLAlchemy compares JSON objects by value. Reordering keys alone must
    // not turn a version-only edit into a metadata rewrite.
    if let Some(metadata) = &agent.metadata
        && &metadata.0 != initial_metadata
    {
        changes.push(format!("metadata={}", json_literal(&metadata.0)));
    }
    let version = agent
        .version
        .unwrap_or_default()
        .checked_add(1)
        .ok_or_else(|| invalid("Version overflow"))?;
    agent.version = Some(version);
    changes.push(format!("version={version}"));
    changes.push("updated_at=now()".to_string());
    tx.execute(
        format!(
            "UPDATE loop_items SET {} WHERE loop_items.id = {}",
            changes.join(", "),
            quote(&agent.id)
        ),
        (),
    )
    .await?;
    save_team(tx, agent, false).await
}

#[derive(FromMysqlRow)]
struct Existing {
    id: i64,
    kind: String,
    json: Json<Value>,
    is_active: i8,
}
fn invalid(reason: &str) -> MysqlError {
    MysqlError::InvalidQuery {
        reason: reason.to_owned(),
    }
}

fn specs(meta: &Value, reference: &Value, shell: &str) -> [(&'static str, Value); 4] {
    let skills: Vec<_> = meta["additional_skills"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v["name"].as_str().filter(|name| !name.is_empty()))
        .collect();
    let mut bot = json!({"ghostRef":reference,"shellRef":reference});
    for key in ["execution_policy", "model_policy", "capability_mode"] {
        if !meta[key].is_null() {
            bot[key] = meta[key].clone();
        }
    }
    [
        (
            "Ghost",
            json!({
                "systemPrompt": meta["system_prompt"].as_str().unwrap_or_default(),
                "plugins": meta.get("plugins").cloned().unwrap_or_else(||json!([])),
                "mcpServers": meta.get("mcp_servers").cloned().unwrap_or_else(||json!({})),
                "skills": skills,
            }),
        ),
        ("Shell", json!({"shellType":shell})),
        ("Bot", bot),
        (
            "Team",
            json!({"members":[{"botRef":reference}],"collaborationModel":"solo"}),
        ),
    ]
}

fn team_lookup_sql(owner: i32, ns: &str, key: &str, create: bool) -> String {
    // New agent rows use a fresh Snowflake id; skipping FOR UPDATE avoids InnoDB
    // gap locks across concurrent agent creations while updates still lock rows.
    let lock = if create { "" } else { " FOR UPDATE" };
    format!(
        "SELECT kinds.id, kinds.kind, kinds.json, kinds.is_active \nFROM kinds \nWHERE \
                kinds.user_id = {owner} AND kinds.namespace = {ns} AND kinds.name = {key} AND \
                kinds.kind IN ('Ghost', 'Shell', 'Bot', 'Team'){lock}"
    )
}

async fn save_team(
    tx: &mut MysqlTransactionService,
    agent: &AgentRow,
    create: bool,
) -> MysqlResult<()> {
    let Some(owner) = agent.created_by_user_id.filter(|v| *v > 0) else {
        return Ok(());
    };
    let namespace = format!("projects/{}", agent.cloud_project_id);
    let name = format!("agent-{}", agent.id);
    let (ns, key) = (quote(&namespace), quote(&name));
    let metadata = &agent
        .metadata
        .as_ref()
        .ok_or_else(|| invalid("Agent metadata missing"))?
        .0;
    let mut patched = None;
    if let Some(shell) =
        native_shell(&metadata["runtime"]).filter(|_| metadata["wegent_team_id"].is_null())
    {
        let rows: Vec<Existing> = tx
            .fetch_all(team_lookup_sql(owner, &ns, &key, create), ())
            .await?;
        let mut existing = HashMap::new();
        for row in rows {
            if row.json.0["metadata"]["migrationSource"] != agent.id
                || existing.insert(row.kind.clone(), row).is_some()
            {
                return Err(invalid("Project Agent conflicts with an existing resource"));
            }
        }
        if let Some(previous) = metadata.get("teamRef")
            && !existing
                .get("Team")
                .is_some_and(|row| Some(row.id) == previous.as_i64())
        {
            return Err(invalid(
                "Project Agent Team binding does not match its source",
            ));
        }
        let active = i8::from(agent.status.as_deref() != Some("archived"));
        let reference = json!({"name":name,"namespace":namespace});
        for (kind, spec) in specs(metadata, &reference, shell) {
            let definition = json!({
                "apiVersion": "agent.wecode.io/v1",
                "kind": kind,
                "metadata": {
                    "name": name,
                    "namespace": namespace,
                    "displayName": agent.title.as_deref().or(agent.name.as_deref()),
                    "migrationSource": agent.id,
                },
                "spec": spec,
            });
            let id = if let Some(row) = existing.get(kind) {
                if row.json.0 != definition || row.is_active != active {
                    tx.execute(format!("UPDATE kinds SET json={}, is_active={active}, updated_at=now() WHERE kinds.id = {}",json_literal(&definition),row.id),()).await?;
                }
                row.id as u64
            } else {
                tx.execute(format!("INSERT INTO kinds (user_id, kind, name, namespace, json, is_active, created_at, \
                    updated_at) VALUES ({owner}, '{kind}', {key}, {ns}, {}, {active}, now(), now())",json_literal(&definition)),()).await?.last_insert_id
            };
            if kind == "Team" && metadata["teamRef"] != id {
                let mut doc = metadata.clone();
                doc["teamRef"] = json!(id);
                patched = Some(doc);
            }
        }
    } else if !metadata["teamRef"].is_null() {
        tx.execute(
            format!(
                "UPDATE kinds SET is_active=0, updated_at=now() WHERE kinds.user_id = {owner} AND \
                kinds.namespace = {ns} AND kinds.name = {key} AND \
                JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.metadata.migrationSource')) = {}",
                quote(&agent.id)
            ),
            (),
        )
        .await?;
        let mut doc = metadata.clone();
        doc.as_object_mut().unwrap().remove("teamRef");
        patched = Some(doc);
    }
    if let Some(doc) = patched {
        tx.execute(
            format!(
                "UPDATE loop_items SET metadata={}, updated_at=now() WHERE loop_items.id = {}",
                json_literal(&doc),
                quote(&agent.id)
            ),
            (),
        )
        .await?;
    }
    Ok(())
}

pub(super) async fn share(
    tx: &mut MysqlTransactionService,
    scope: &Scope<'_>,
    agent: &AgentRow,
) -> Result<(), WriteError> {
    let workspace = scope
        .workspace_id
        .ok_or_else(|| FastApiError::not_found("Project not found"))?;
    let mysql = TransactionView::new(tx, &scope.state.mysql);
    let grant = permissions::project_agent_grant(&mysql, workspace, &agent.id)
        .await
        .map_err(write_mysql_error)?;
    if grant.as_ref().is_some_and(team::approved) {
        return Ok(());
    }
    if !BoardSnapshotRepository::new(&mysql)
        .require_cloud_project_role(scope.project_id, scope.user.id)
        .await
        .map_err(write_mysql_error)?
        .is_some_and(|a| has_permission(&a.role, "Maintainer"))
    {
        return Err(FastApiError::forbidden(
            "Project administration is required to authorize this Agent",
        )
        .into());
    }
    if agent.created_by_user_id != Some(scope.user.id) {
        return Err(
            FastApiError::forbidden("Only the definition owner can share this Agent").into(),
        );
    }
    drop(mysql);
    let id = quote(&agent.id);
    let sql = if grant.is_some() {
        format!(
            "UPDATE resource_members SET `role`='Developer', status='approved', \
                updated_at=now() WHERE resource_type='Workspace' AND resource_id={workspace} AND \
                entity_type='project_agent' AND entity_id={id}"
        )
    } else {
        let actor = scope.user.id;
        let now = chrono::Utc::now()
            .format("%Y-%m-%d %H:%M:%S%.6f")
            .to_string();
        format!(
            "INSERT INTO resource_members (resource_type, resource_id, entity_type, entity_id, \
                entity_display_name, user_id, `role`, status, invited_by_user_id, share_link_id, \
                reviewed_by_user_id, reviewed_at, copied_resource_id, requested_at, created_at, \
                updated_at) VALUES ('Workspace', {workspace}, 'project_agent', {id}, '', 0, \
                'Developer', 'approved', {actor}, 0, 0, '1970-01-01 00:00:00', 0, '{now}', now(), \
                now())"
        )
    };
    tx.execute(sql, ()).await.map_err(write_mysql_error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_team_uses_one_reference_and_keeps_execution_policy_on_the_bot() {
        let reference = json!({"namespace":"projects/10","name":"agent-20"});
        let definitions = specs(
            &json!({
                "runtime": "claude_code",
                "additional_skills": [
                    {
                        "name": "docs"
                    }
                ],
                "execution_policy": {
                    "mode": "project_pool"
                },
                "model_policy": null
            }),
            &reference,
            "ClaudeCode",
        );
        let [(_, ghost), (_, shell), (_, bot), (_, team)] = definitions;
        assert_eq!(ghost["skills"], json!(["docs"]));
        assert_eq!(shell["shellType"], "ClaudeCode");
        assert_eq!(bot["execution_policy"], json!({"mode":"project_pool"}));
        assert!(bot.get("model_policy").is_none());
        assert_eq!(bot["ghostRef"], reference);
        assert_eq!(bot["shellRef"], reference);
        assert_eq!(team["members"][0]["botRef"], reference);
    }

    #[test]
    fn team_lookup_skips_gap_lock_on_create_and_locks_existing_rows_on_update() {
        let create_sql = team_lookup_sql(3, "'projects/10'", "'agent-20'", true);
        let update_sql = team_lookup_sql(3, "'projects/10'", "'agent-20'", false);
        assert!(!create_sql.ends_with("FOR UPDATE"));
        assert!(update_sql.ends_with("FOR UPDATE"));
    }
}
