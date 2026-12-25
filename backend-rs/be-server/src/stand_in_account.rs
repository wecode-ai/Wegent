//! Account-owned personal assistant definitions and atomic first-time initialization.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlError, MysqlResult, MysqlTransaction};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wegent_protocol::StandInTaskPermissions;

mod definition_settings;
pub(crate) mod execution_placement;
mod group_visibility;
use definition_settings::DefinitionSettings;

use crate::{
    attachments::upload::Param,
    auth::{RuntimeAccount, SessionUser},
    http_compat::FastApiError,
    state::AppState,
};

const NAMESPACE: &str = "personal-assistant";
const ACCOUNT_KIND: &str = "PersonalAssistantSettings";
const DEFAULT_NAME: &str = "primary";
const SELECT: &str = "SELECT kind,name,json AS document FROM kinds WHERE user_id=? AND namespace=? AND kind IN ('PersonalAssistantSettings','Team','Bot','Ghost') AND is_active=true";

#[derive(FromMysqlRow)]
struct Row {
    kind: String,
    name: String,
    document: Json<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Definition {
    execution_device_id: Option<String>,
    role_id: String,
    name: String,
    prompt: String,
    #[serde(default, deserialize_with = "definition_model_change")]
    model: Option<Option<NativeModel>>,
    task_permissions: Option<StandInTaskPermissions>,
    settings: Option<DefinitionSettings>,
    stopped: Option<bool>,
    stop_pending: Option<bool>,
    start_pending: Option<bool>,
    stopped_device_ids: Option<Vec<String>>,
    activation_pending_device_ids: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NativeModel {
    runtime: NativeRuntime,
    provider: String,
    model_id: String,
    #[serde(default)]
    source: NativeModelSource,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum NativeRuntime {
    Codex,
    ClaudeCode,
    Acp,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum NativeModelSource {
    #[default]
    Native,
}

impl NativeModel {
    fn shell(&self) -> &'static str {
        match self.runtime {
            NativeRuntime::Codex => "Codex",
            NativeRuntime::ClaudeCode => "ClaudeCode",
            NativeRuntime::Acp => "ACP",
        }
    }

    fn valid(&self) -> bool {
        [&self.provider, &self.model_id]
            .into_iter()
            .all(|value| !value.is_empty() && value.len() <= 512 && value.trim() == value)
    }
}

fn definition_model_change<'de, D>(source: D) -> Result<Option<Option<NativeModel>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::deserialize(source).map(Some)
}

fn set_definition_model(bot: &mut Value, model: Option<&NativeModel>) {
    bot["spec"]["model_policy"] = match model {
        Some(model) => {
            bot["spec"]["shellRef"] = json!({"name":model.shell(),"namespace":"default"});
            json!({"mode":"fixed","model":model})
        }
        None => json!({"mode":"user_select"}),
    };
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Initialize {
    definitions: Vec<Definition>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DefinitionChange {
    revision: String,
    desired: Initialize,
    retire_role_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum AccountChange {
    Definitions(DefinitionChange),
    Visibility(group_visibility::Change),
    StopIntent(StopIntentUpdate),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopIntentUpdate {
    stop_intent: StopIntentChange,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopIntentChange {
    device_id: String,
    operation: StopIntentOperation,
    request_id: String,
    expected_request_id: Option<String>,
    expected_version: Option<i64>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum StopIntentOperation {
    Mark,
    Clear,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StopIntentState {
    request_id: String,
    pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expected_version: Option<i64>,
}

type StopIntentStates = BTreeMap<String, StopIntentState>;

impl StopIntentChange {
    fn valid(&self) -> bool {
        !self.device_id.trim().is_empty()
            && self.device_id.len() <= 255
            && valid_stop_request_id(&self.request_id)
            && match self.operation {
                StopIntentOperation::Mark => {
                    self.expected_request_id
                        .as_deref()
                        .is_none_or(valid_stop_request_id)
                        && self.expected_version.is_none_or(|version| version >= 0)
                }
                StopIntentOperation::Clear => {
                    self.expected_request_id.is_none() && self.expected_version.is_none()
                }
            }
    }
}

fn valid_stop_request_id(request_id: &str) -> bool {
    !request_id.is_empty()
        && request_id.len() <= 128
        && request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub(crate) fn valid_role_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

#[derive(Debug, Clone, PartialEq, Eq, FromMysqlRow)]
pub(crate) struct RoleDevice {
    pub execution_device_id: Option<String>,
}

pub(crate) async fn role_device(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    role: Option<&str>,
) -> MysqlResult<Option<RoleDevice>> {
    // Resolve only the selected role and its leader; prompts and account revisions are not needed.
    // Unquote at comparison time so the indexed kinds columns determine the collation.
    mysql.fetch_optional(
        "SELECT CAST(CASE WHEN JSON_TYPE(JSON_EXTRACT(bot.json,'$.spec.execution_policy.environment_id'))='STRING' THEN NULLIF(JSON_UNQUOTE(JSON_EXTRACT(bot.json,'$.spec.execution_policy.environment_id')),'') ELSE NULL END AS CHAR CHARACTER SET utf8mb4) AS execution_device_id
         FROM kinds account
         JOIN JSON_TABLE(account.json, '$.spec.identities[*]' COLUMNS(
             role_id VARCHAR(64) PATH '$.roleId',
             name JSON PATH '$.teamRef.name',
             namespace JSON PATH '$.teamRef.namespace'
         )) identity_ref
         JOIN kinds team ON team.user_id=account.user_id AND team.kind='Team' AND team.is_active=TRUE
             AND team.namespace=account.namespace AND team.namespace=JSON_UNQUOTE(identity_ref.namespace)
             AND team.name=JSON_UNQUOTE(identity_ref.name)
         JOIN LATERAL (
             SELECT members.name, members.namespace
             FROM JSON_TABLE(team.json, '$.spec.members[*]' COLUMNS(
                 position FOR ORDINALITY, role VARCHAR(64) PATH '$.role',
                 name JSON PATH '$.botRef.name',
                 namespace JSON PATH '$.botRef.namespace'
             )) members
             ORDER BY (members.role='leader') DESC, members.position ASC LIMIT 1
         ) member_ref ON TRUE
         JOIN kinds bot ON bot.user_id=account.user_id AND bot.kind='Bot' AND bot.is_active=TRUE
             AND bot.namespace=account.namespace AND bot.namespace=JSON_UNQUOTE(member_ref.namespace)
             AND bot.name=JSON_UNQUOTE(member_ref.name)
         WHERE account.kind=? AND account.name=? AND account.namespace=? AND account.user_id=? AND account.is_active=TRUE AND BINARY identity_ref.role_id=? LIMIT 1",
        (ACCOUNT_KIND, DEFAULT_NAME, NAMESPACE, user, role.unwrap_or("@primary")),
    ).await
}

fn stop_intent_states(spec: &Value) -> MysqlResult<StopIntentStates> {
    match spec.get("stopIntentStates") {
        Some(value) => {
            serde_json::from_value(value.clone()).map_err(|_| MysqlError::InvalidQuery {
                reason: "Invalid personal assistant stop intent state".into(),
            })
        }
        None => Ok(BTreeMap::new()),
    }
}

impl Initialize {
    fn valid(&self) -> bool {
        let mut ids = HashSet::new();
        self.definitions.len() <= 101
            && self
                .definitions
                .iter()
                .map(|definition| {
                    definition.prompt.len()
                        + definition
                            .settings
                            .as_ref()
                            .map_or(0, |settings| settings.preferences().len())
                })
                .sum::<usize>()
                <= 2 * 1024 * 1024
            && self.definitions.iter().all(|definition| {
                let id = definition.role_id.as_str();
                ids.insert(id)
                    && (id == "@primary" || valid_role_id(id))
                    && definition
                        .execution_device_id
                        .as_ref()
                        .is_none_or(|id| !id.is_empty() && id.len() <= 255)
                    && definition
                        .model
                        .as_ref()
                        .and_then(Option::as_ref)
                        .is_none_or(|model| {
                            definition.execution_device_id.is_some() && model.valid()
                        })
                    && definition
                        .stopped_device_ids
                        .as_ref()
                        .is_none_or(|ids| ids.iter().all(|id| !id.is_empty() && id.len() <= 255))
                    && definition
                        .activation_pending_device_ids
                        .as_ref()
                        .is_none_or(|ids| ids.iter().all(|id| !id.is_empty() && id.len() <= 255))
                    && definition.name.chars().count() <= 255
                    && definition.prompt.len() <= 256 * 1024
                    && definition
                        .settings
                        .as_ref()
                        .is_none_or(DefinitionSettings::valid)
            })
            && ids.contains("@primary")
    }
}

fn internal(error: MysqlError) -> FastApiError {
    tracing::error!(%error, "Personal assistant account storage failed");
    FastApiError::internal()
}

pub(crate) async fn owns_role_team(
    tx: &mut impl MysqlTransaction,
    owner: i32,
    role: &str,
    team_id: i64,
) -> MysqlResult<bool> {
    let identity: Option<i64> = tx.fetch_optional(
        "SELECT 1 FROM kinds account
         JOIN JSON_TABLE(account.json, '$.spec.identities[*]' COLUMNS(
             role_id VARCHAR(64) PATH '$.roleId',
             name JSON PATH '$.teamRef.name',
             namespace JSON PATH '$.teamRef.namespace'
         )) identity_ref
         JOIN kinds team ON team.user_id=account.user_id AND team.kind='Team' AND team.is_active=TRUE
             AND team.namespace=account.namespace AND team.namespace=JSON_UNQUOTE(identity_ref.namespace)
             AND team.name=JSON_UNQUOTE(identity_ref.name)
         WHERE account.kind=? AND account.name=? AND account.namespace=? AND account.user_id=? AND account.is_active=TRUE AND BINARY identity_ref.role_id=? AND team.id=? LIMIT 1",
        (ACCOUNT_KIND, DEFAULT_NAME, NAMESPACE, owner, role, team_id),
    ).await?;
    Ok(identity.is_some())
}

fn definition_generation(spec: &Value) -> MysqlResult<Option<u64>> {
    spec.get("definitionGeneration")
        .map(|value| {
            value.as_u64().ok_or_else(|| MysqlError::InvalidQuery {
                reason: "Invalid personal assistant definition generation".into(),
            })
        })
        .transpose()
}

fn next_generation(spec: &Value) -> MysqlResult<u64> {
    definition_generation(spec)?
        .unwrap_or(0)
        .checked_add(1)
        .ok_or_else(|| MysqlError::InvalidQuery {
            reason: "Personal assistant definition generation exhausted".into(),
        })
}

fn stored_task_permissions(value: &Value) -> MysqlResult<StandInTaskPermissions> {
    StandInTaskPermissions::deserialize(value).map_err(|_| MysqlError::InvalidQuery {
        reason: "Invalid personal assistant task permissions".into(),
    })
}

fn view(rows: &[Row]) -> MysqlResult<Value> {
    project_account(rows, None)
}

fn project_account(rows: &[Row], next_revision: Option<&mut String>) -> MysqlResult<Value> {
    let resources: HashMap<_, _> = rows
        .iter()
        .map(|row| ((row.kind.as_str(), row.name.as_str()), &row.document.0))
        .collect();
    let Some(account) = resources.get(&(ACCOUNT_KIND, DEFAULT_NAME)) else {
        return Ok(json!({"assistant":null}));
    };
    let spec = &account["spec"];
    let identities = spec["identities"]
        .as_array()
        .ok_or(MysqlError::RowNotFound)?;
    let mut definitions = identities
        .iter()
        .map(|identity| {
            let resolve = |kind, reference: &Value| {
                if reference["namespace"] != NAMESPACE { return Err(MysqlError::RowNotFound); }
                resources.get(&(kind, reference["name"].as_str().ok_or(MysqlError::RowNotFound)?))
                    .copied().ok_or(MysqlError::RowNotFound)
            };
            let team = resolve("Team", &identity["teamRef"])?;
            let mut members = Vec::new();
            for member in team["spec"]["members"].as_array().ok_or(MysqlError::RowNotFound)? {
                let bot = resolve("Bot", &member["botRef"])?;
                let ghost = resolve("Ghost", &bot["spec"]["ghostRef"])?;
                members.push(json!({"member":member,"bot":bot,"ghost":ghost}));
            }
            let primary = members.iter().find(|entry| entry["member"]["role"] == "leader").or_else(|| members.first()).ok_or(MysqlError::RowNotFound)?;
            let bot = &primary["bot"];
            let ghost = &primary["ghost"];
            let mut definition = json!({"roleId":identity["roleId"],"bot":bot,"ghost":ghost,"team":team,"members":members});
            if let Some(value) = identity.get("taskPermissions") {
                definition["taskPermissions"] = json!(stored_task_permissions(value)?);
            }
            for key in ["stopped", "stopPending", "startPending", "stoppedDeviceIds", "activationPendingDeviceIds"] {
                if let Some(value) = identity.get(key) {
                    definition[key] = value.clone();
                }
            }
            if let Some(value) = identity.get("settings") {
                let settings = DefinitionSettings::deserialize(value)
                    .ok()
                    .filter(DefinitionSettings::valid)
                    .ok_or_else(|| MysqlError::InvalidQuery {
                        reason: "Invalid portable personal assistant settings".into(),
                    })?;
                definition["settings"] = json!(settings);
            }
            Ok(definition)
        })
        .collect::<MysqlResult<Vec<_>>>()?;
    let retired = spec["retiredRoleIds"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    // Preserve the existing [definitions, retired, generation?] revision format.
    // A visibility edit changes only the generation, so encode the large fields once.
    let mut encoded = serde_json::to_vec(&(&definitions, &retired)).map_err(|error| {
        MysqlError::InvalidQuery {
            reason: error.to_string(),
        }
    })?;
    let prefix = encoded.len() - 1;
    let mut revision_for = |generation: Option<u64>| {
        encoded.truncate(prefix);
        if let Some(n) = generation {
            encoded.push(b',');
            encoded.extend_from_slice(n.to_string().as_bytes());
        }
        encoded.push(b']');
        crate::hex_sha256(&encoded)
    };
    let revision = revision_for(definition_generation(spec)?);
    if let Some(next) = next_revision {
        *next = revision_for(Some(next_generation(spec)?));
    }
    // Placement receipts and stop intents share the account lock. A new receipt
    // must appear in the next stop response without invalidating unrelated edits.
    for (definition, identity) in definitions.iter_mut().zip(identities) {
        if let Some(history) = identity.get("executionDeviceHistory") {
            definition["executionDeviceHistory"] = history.clone();
        }
    }
    let mut result = json!({"assistant":{"defaultTeamRef":spec["defaultTeamRef"],"revision":revision,"definitions":definitions,"retiredRoleIds":retired}});
    result["assistant"]["groupVisibility"] = json!(group_visibility::Visibility::from_spec(spec));
    let states = stop_intent_states(spec)?;
    if !states.is_empty() {
        let generations: BTreeMap<_, _> = states
            .iter()
            .map(|(device, state)| (device, &state.request_id))
            .collect();
        result["assistant"]["stopIntentGenerations"] = json!(generations);
    }
    let pending: Vec<_> = states
        .into_iter()
        .filter(|(_, state)| state.pending)
        .map(|(device, state)| {
            let mut intent = json!({"deviceId":device,"requestId":state.request_id});
            if let Some(version) = state.expected_version {
                intent["expectedVersion"] = json!(version);
            }
            intent
        })
        .collect();
    if !pending.is_empty() {
        result["assistant"]["stopIntents"] = json!(pending);
    }
    Ok(result)
}

fn resource(kind: &str, name: &str, display_name: &str, spec: Value) -> Value {
    json!({
        "apiVersion":"agent.wecode.io/v1",
        "kind":kind,
        "metadata":{"name":name,"namespace":NAMESPACE,"displayName":display_name},
        "spec":spec,
        "status":{"state":"Available"}
    })
}

fn solo_team(bot: &Value, reference: &Value) -> Value {
    resource(
        "Team",
        reference["name"].as_str().unwrap(),
        bot["metadata"]["displayName"].as_str().unwrap_or_default(),
        json!({"collaborationModel":"solo","members":[{"botRef":reference,"role":"leader"}],"bind_mode":["task"]}),
    )
}

fn definition_identity(
    role_id: String,
    team_ref: Value,
    permissions: Option<Value>,
    settings: Option<Value>,
    lifecycle: Value,
) -> Value {
    let mut identity = json!({"roleId":role_id,"teamRef":team_ref});
    if let Some(permissions) = permissions {
        identity["taskPermissions"] = permissions;
    }
    if let Some(settings) = settings {
        identity["settings"] = settings;
    }
    if let Value::Object(fields) = lifecycle {
        identity.as_object_mut().unwrap().extend(fields);
    }
    identity
}

fn definition_lifecycle(desired: &Definition, previous: &Value) -> Value {
    let stopped = desired.stopped.unwrap_or(previous["stopped"] == true);
    let starting = !stopped
        && desired
            .start_pending
            .unwrap_or(previous["startPending"] == true);
    let mut lifecycle = json!({});
    if stopped {
        lifecycle["stopped"] = json!(true);
        if desired
            .stop_pending
            .unwrap_or(previous["stopPending"] == true)
        {
            lifecycle["stopPending"] = json!(true);
        }
    } else if starting {
        lifecycle["startPending"] = json!(true);
    }
    for (key, devices) in [
        ("stoppedDeviceIds", &desired.stopped_device_ids),
        (
            "activationPendingDeviceIds",
            &desired.activation_pending_device_ids,
        ),
    ] {
        let devices = devices
            .as_ref()
            .map(|devices| json!(devices))
            .or_else(|| previous.get(key).cloned());
        if let Some(devices) = devices.filter(|devices| {
            devices
                .as_array()
                .is_some_and(|devices| !devices.is_empty())
        }) {
            lifecycle[key] = devices;
        }
    }
    lifecycle
}

fn definition_documents(definition: Definition) -> (Value, [Value; 3]) {
    let lifecycle = definition_lifecycle(&definition, &Value::Null);
    let name = if definition.role_id == "@primary" {
        DEFAULT_NAME.to_string()
    } else {
        // Kind names are compared case-insensitively by MySQL.
        crate::hex_sha256(definition.role_id.as_bytes())
    };
    let reference = json!({"name":name,"namespace":NAMESPACE});
    let ghost = resource(
        "Ghost",
        &name,
        &definition.name,
        json!({"systemPrompt":definition.prompt}),
    );
    let mut bot = resource(
        "Bot",
        &name,
        &definition.name,
        json!({
            "ghostRef":reference,"shellRef":{"name":"Codex","namespace":"default"},
            "execution_policy":{"mode":"user_select"},"model_policy":{"mode":"user_select"}
        }),
    );
    if let Some(device) = definition.execution_device_id {
        bot["spec"]["execution_policy"] = json!({"mode":"fixed","environment_id":device});
    }
    if let Some(model) = definition.model.as_ref() {
        set_definition_model(&mut bot, model.as_ref());
    }
    let team = solo_team(&bot, &reference);
    (
        definition_identity(
            definition.role_id,
            reference,
            definition
                .task_permissions
                .map(|permissions| json!(permissions)),
            definition.settings.map(|settings| json!(settings)),
            lifecycle,
        ),
        [ghost, bot, team],
    )
}

async fn create_definitions(
    tx: &mut impl MysqlTransaction,
    user: i64,
    request: Initialize,
) -> MysqlResult<()> {
    let mut identities = Vec::with_capacity(request.definitions.len());
    let mut records = Vec::with_capacity(3 * request.definitions.len() + 1);
    for definition in request.definitions {
        let (identity, documents) = definition_documents(definition);
        records.extend(documents);
        identities.push(identity);
    }
    let account = resource(
        ACCOUNT_KIND,
        DEFAULT_NAME,
        "",
        json!({
            "defaultTeamRef":{"name":DEFAULT_NAME,"namespace":NAMESPACE},
            "identities":identities
        }),
    );
    records.push(account);
    insert_documents(tx, user, records).await
}

async fn insert_documents(
    tx: &mut impl MysqlTransaction,
    user: i64,
    records: Vec<Value>,
) -> MysqlResult<()> {
    let placeholders = vec!["(?,?,?,?,?,true,NOW(),NOW())"; records.len()].join(",");
    let params: Vec<Param> = records
        .into_iter()
        .flat_map(|document| {
            [
                Param::Int(user),
                Param::Text(document["kind"].as_str().unwrap_or_default().to_string()),
                Param::Text(
                    document["metadata"]["name"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                ),
                Param::Text(NAMESPACE.to_string()),
                Param::Text(document.to_string()),
            ]
        })
        .collect();
    tx.execute(
        format!("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) VALUES {placeholders}"),
        params,
    ).await?;
    Ok(())
}

pub(crate) async fn lock_account_owner(
    tx: &mut impl MysqlTransaction,
    user: i64,
) -> MysqlResult<()> {
    let _: (i64,) = tx
        .fetch_optional(
            "SELECT id FROM users WHERE id=? AND is_active=true FOR UPDATE",
            (user,),
        )
        .await?
        .ok_or(MysqlError::RowNotFound)?;
    Ok(())
}

/// Call under the account owner lock before enabling a personal endpoint.
pub(crate) async fn role_is_retired(
    tx: &mut impl MysqlTransaction,
    user: i64,
    role: &str,
) -> MysqlResult<bool> {
    let found: Option<(i64,)> = tx.fetch_optional(
        "SELECT 1 FROM kinds WHERE user_id=? AND namespace=? AND kind=? AND name=? AND is_active=true AND JSON_CONTAINS(json, JSON_QUOTE(?), '$.spec.retiredRoleIds')",
        (user, NAMESPACE, ACCOUNT_KIND, DEFAULT_NAME, role),
    ).await?;
    Ok(found.is_some())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountQuery {
    role_id: Option<String>,
}

#[brz_http_server::get("/api/v1/personal-assistant")]
async fn get(
    #[inject(state)] state: &AppState,
    #[auth] user: RuntimeAccount,
    query: Query<AccountQuery>,
) -> Result<Value, FastApiError> {
    let user = i64::from(user.id);
    if let Some(role) = query.0.role_id {
        if role != "@primary" && !valid_role_id(&role) {
            return Err(FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Invalid personal assistant role ID",
            ));
        }
        let permissions = read_role_task_permissions(&state.mysql, user, &role)
            .await
            .map_err(internal)?;
        return Ok(json!({"roleId": role, "taskPermissions": permissions}));
    }
    read_account(&state.mysql, user).await.map_err(internal)
}

async fn read_role_task_permissions(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    role: &str,
) -> MysqlResult<Option<StandInTaskPermissions>> {
    // Read the committed owner grant from the writer, including revocations.
    let row: Option<(Option<Json<Value>>,)> = mysql
        .with_transaction(async |tx| {
            tx.fetch_optional(
                "SELECT JSON_EXTRACT(account.json, CONCAT('$.spec.identities[', identity_ref.role_position - 1, '].taskPermissions')) AS task_permissions
                 FROM kinds account
                 JOIN JSON_TABLE(account.json, '$.spec.identities[*]' COLUMNS(
                     role_position FOR ORDINALITY, role_id VARCHAR(64) PATH '$.roleId'
                 )) identity_ref ON BINARY identity_ref.role_id = ?
                 WHERE account.user_id = ? AND account.namespace = ? AND account.kind = ?
                   AND account.name = ? AND account.is_active = TRUE",
                (role, user, NAMESPACE, ACCOUNT_KIND, DEFAULT_NAME),
            )
            .await
        })
        .await?;
    row.and_then(|(permissions,)| permissions)
        .map(|permissions| stored_task_permissions(&permissions.0))
        .transpose()
}

async fn read_account(mysql: &brz_mysql::MysqlService, user: i64) -> MysqlResult<Value> {
    // Device lifecycle decisions need current stop intents, including marks
    // committed by another client before this request. Read from the writer.
    let rows: Vec<Row> = mysql
        .with_transaction(async |tx| tx.fetch_all(SELECT, (user, NAMESPACE)).await)
        .await?;
    if needs_migration(&rows) {
        return mysql
            .with_transaction(async |tx| {
                lock_account_owner(tx, user).await?;
                view(&account_rows(tx, user).await?)
            })
            .await;
    }
    view(&rows)
}

#[brz_http_server::post("/api/v1/personal-assistant")]
async fn initialize(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    body: Initialize,
) -> Result<Value, FastApiError> {
    if !body.valid() {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid personal assistant definitions",
        ));
    }
    initialize_for(&state.mysql, i64::from(user.id), body)
        .await
        .map_err(definition_storage_error)
}

fn needs_migration(rows: &[Row]) -> bool {
    rows.iter()
        .filter(|row| row.kind == ACCOUNT_KIND)
        .any(|row| {
            row.document.0["spec"].get("defaultTeamRef").is_none()
                || row.document.0["spec"]["identities"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|id| id.get("teamRef").is_none()))
        })
}

async fn account_rows(tx: &mut impl MysqlTransaction, user: i64) -> MysqlResult<Vec<Row>> {
    let rows: Vec<Row> = tx.fetch_all(SELECT, (user, NAMESPACE)).await?;
    if !needs_migration(&rows) {
        return Ok(rows);
    }
    let mut account = rows
        .iter()
        .find(|r| r.kind == ACCOUNT_KIND && r.name == DEFAULT_NAME)
        .ok_or(MysqlError::RowNotFound)?
        .document
        .0
        .clone();
    let bots: HashMap<_, _> = rows
        .iter()
        .filter(|r| r.kind == "Bot")
        .map(|r| (r.name.as_str(), &r.document.0))
        .collect();
    let mut teams = Vec::new();
    for id in account["spec"]["identities"]
        .as_array_mut()
        .ok_or(MysqlError::RowNotFound)?
    {
        if id.get("teamRef").is_some() {
            continue;
        }
        let reference = id["botRef"].clone();
        if reference["namespace"] != NAMESPACE {
            return Err(MysqlError::RowNotFound);
        }
        let bot = bots
            .get(reference["name"].as_str().ok_or(MysqlError::RowNotFound)?)
            .ok_or(MysqlError::RowNotFound)?;
        teams.push(solo_team(bot, &reference));
        id["teamRef"] = reference;
    }
    account["spec"]["defaultTeamRef"] = json!({"name":DEFAULT_NAME,"namespace":NAMESPACE});
    if !teams.is_empty() {
        insert_documents(tx, user, teams).await?;
    }
    update_document(tx, user, &account).await?;
    tx.fetch_all(SELECT, (user, NAMESPACE)).await
}

async fn initialize_for(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    mut body: Initialize,
) -> MysqlResult<Value> {
    mysql
        .with_transaction(async |tx| {
            // Acquire the existing user row before the first consistent read. Concurrent
            // initializers see the winner's commit without locking an empty Kind index range.
            lock_account_owner(tx, user).await?;
            let current = view(&account_rows(tx, user).await?)?;
            if !current["assistant"].is_null() {
                return Ok(current);
            }
            bind_native_model_devices(tx, user, &mut body, &HashMap::new()).await?;
            create_definitions(tx, user, body).await?;
            view(&tx.fetch_all(SELECT, (user, NAMESPACE)).await?)
        })
        .await
}

#[brz_http_server::patch("/api/v1/personal-assistant")]
async fn update(
    #[inject(state)] state: &AppState,
    #[auth] user: SessionUser,
    body: AccountChange,
) -> Result<Value, FastApiError> {
    let user = i64::from(user.id);
    match body {
        AccountChange::Visibility(change) => group_visibility::update(state, user, change).await,
        AccountChange::Definitions(change) => update_definition(state, user, change).await,
        AccountChange::StopIntent(change) => {
            update_stop_intent(state, user, change.stop_intent).await
        }
    }
}

async fn update_definition(
    state: &AppState,
    user: i64,
    body: DefinitionChange,
) -> Result<Value, FastApiError> {
    if !body.desired.valid()
        || body.retire_role_id.as_deref().is_some_and(|id| {
            !valid_role_id(id)
                || body
                    .desired
                    .definitions
                    .iter()
                    .any(|definition| definition.role_id == id)
        })
    {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid assistant instructions",
        ));
    }
    let outcome = replace_definitions(&state.mysql, user, body)
        .await
        .map_err(definition_storage_error)?;
    outcome.ok_or_else(definition_conflict)
}

fn definition_conflict() -> FastApiError {
    FastApiError::detail(
        StatusCode::CONFLICT,
        "Assistant definition changed. Reload and try again.",
    )
}

#[derive(Debug, PartialEq, Eq)]
enum StopIntentOutcome {
    Updated(Value),
    DeviceNotFound,
    Conflict,
    AssistantNotFound,
}

async fn update_stop_intent(
    state: &AppState,
    user: i64,
    body: StopIntentChange,
) -> Result<Value, FastApiError> {
    if !body.valid() {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid assistant stop intent",
        ));
    }
    match set_stop_intent(&state.mysql, user, body)
        .await
        .map_err(internal)?
    {
        StopIntentOutcome::Updated(view) => Ok(view),
        StopIntentOutcome::DeviceNotFound => Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Device not found or not accessible",
        )),
        StopIntentOutcome::AssistantNotFound => Err(FastApiError::detail(
            StatusCode::NOT_FOUND,
            "Personal assistant is not initialized",
        )),
        StopIntentOutcome::Conflict => Err(FastApiError::detail(
            StatusCode::CONFLICT,
            "Assistant stop intent changed. Reload and try again.",
        )),
    }
}

fn apply_stop_intent(
    states: &mut StopIntentStates,
    device_id: String,
    change: StopIntentChange,
) -> Result<bool, ()> {
    let current = states.get_mut(&device_id);
    match (change.operation, current) {
        // The current request is idempotent even after it was cleared. Keep
        // its tombstone as the expected generation for a fresh stop request.
        (StopIntentOperation::Mark, Some(state)) if state.request_id == change.request_id => {
            if state.expected_version == change.expected_version {
                Ok(false)
            } else {
                Err(())
            }
        }
        (StopIntentOperation::Mark, current) => {
            if current.as_ref().map(|state| state.request_id.as_str())
                != change.expected_request_id.as_deref()
            {
                return Err(());
            }
            if let Some(state) = current.filter(|state| state.pending) {
                // An explicit new confirmation can replace an unresolved generation
                // only with a newer observed profile, never with an unknown or older one.
                if change.expected_version.is_none()
                    || state.expected_version == change.expected_version
                {
                    return Ok(false);
                }
                if state.expected_version > change.expected_version {
                    return Err(());
                }
            }
            states.insert(
                device_id,
                StopIntentState {
                    request_id: change.request_id,
                    pending: true,
                    expected_version: change.expected_version,
                },
            );
            Ok(true)
        }
        (StopIntentOperation::Clear, Some(state)) if state.request_id != change.request_id => {
            Err(())
        }
        (StopIntentOperation::Clear, Some(state)) => {
            Ok(std::mem::replace(&mut state.pending, false))
        }
        (StopIntentOperation::Clear, None) => Ok(false),
    }
}

async fn set_stop_intent(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    body: StopIntentChange,
) -> MysqlResult<StopIntentOutcome> {
    mysql
        .with_transaction(async |tx| {
            // Serialize with account edits and device registration/deletion using
            // the same existing account owner row lock.
            lock_account_owner(tx, user).await?;
            let Some(device) = crate::device_identity::resolve_device_for_binding_on(
                &mut &mut *tx,
                user,
                &body.device_id,
            )
            .await?
            else {
                return Ok(StopIntentOutcome::DeviceNotFound);
            };
            let device_id = crate::device_identity::record_route_id(&device);
            let mut rows = account_rows(tx, user).await?;
            let Some(account) = rows
                .iter_mut()
                .find(|row| row.kind == ACCOUNT_KIND && row.name == DEFAULT_NAME)
            else {
                return Ok(StopIntentOutcome::AssistantNotFound);
            };
            let mut states = stop_intent_states(&account.document.0["spec"])?;
            match apply_stop_intent(&mut states, device_id, body) {
                Err(()) => return Ok(StopIntentOutcome::Conflict),
                Ok(true) => {
                    account.document.0["spec"]["stopIntentStates"] = json!(states);
                    update_document(tx, user, &account.document.0).await?;
                }
                Ok(false) => {}
            }
            Ok(StopIntentOutcome::Updated(view(&rows)?))
        })
        .await
}

fn definition_storage_error(error: MysqlError) -> FastApiError {
    match &error {
        MysqlError::InvalidQuery { reason } if reason == "assistant_model_device" => {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Assistant model requires an owned device",
            )
        }
        MysqlError::InvalidQuery { reason } if reason == "assistant_model_shared_bot" => {
            FastApiError::detail(
                StatusCode::CONFLICT,
                "Edit the shared assistant Team to change its execution device or model",
            )
        }
        MysqlError::InvalidQuery { reason } if reason == "assistant_acp_model_required" => {
            FastApiError::detail(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Select a model for the assistant execution tool",
            )
        }
        _ => internal(error),
    }
}

async fn bind_native_model_devices(
    tx: &mut impl MysqlTransaction,
    user: i64,
    body: &mut Initialize,
    current: &HashMap<&str, &Value>,
) -> MysqlResult<()> {
    let devices = body
        .definitions
        .iter()
        .filter(|definition| {
            if definition.model.as_ref().and_then(Option::as_ref).is_some() {
                return true;
            }
            let Some(entry) = current.get(definition.role_id.as_str()) else {
                return false;
            };
            let spec = &entry["bot"]["spec"];
            let model = &spec["model_policy"]["model"];
            spec["model_policy"]["mode"] == "fixed"
                && model["cloud_model"].is_null()
                && definition
                    .execution_device_id
                    .as_deref()
                    .is_some_and(|device| {
                        spec["execution_policy"]["environment_id"].as_str() != Some(device)
                    })
        })
        .filter_map(|definition| definition.execution_device_id.as_deref())
        .collect();
    let Some(routes) = crate::device_identity::DeviceIdentitySnapshot::binding_routes_on(
        &mut &mut *tx,
        user,
        devices,
    )
    .await?
    else {
        return Err(MysqlError::InvalidQuery {
            reason: "assistant_model_device".into(),
        });
    };
    for definition in &mut body.definitions {
        if let Some(route) = definition
            .execution_device_id
            .as_ref()
            .and_then(|device| routes.get(device))
        {
            definition.execution_device_id = Some(route.clone());
        }
    }
    Ok(())
}

fn account_bot_references(rows: &[Row]) -> HashMap<&str, usize> {
    let mut references = HashMap::new();
    for member in rows
        .iter()
        .filter(|row| row.kind == "Team")
        .flat_map(|row| {
            row.document.0["spec"]["members"]
                .as_array()
                .into_iter()
                .flatten()
        })
    {
        if let Some(name) = member["botRef"]["name"].as_str() {
            *references.entry(name).or_insert(0) += 1;
        }
    }
    references
}

async fn replace_definitions(
    mysql: &brz_mysql::MysqlService,
    user: i64,
    mut body: DefinitionChange,
) -> MysqlResult<Option<Value>> {
    mysql.with_transaction(async |tx| {
        lock_account_owner(tx,user).await?;
        let mut rows = account_rows(tx,user).await?;
        let current = view(&rows)?;
        if current["assistant"]["revision"] != body.revision {
            return Ok(None);
        }
        let bot_references = std::cell::OnceCell::new();
        let existing = current["assistant"]["definitions"].as_array().ok_or(MysqlError::RowNotFound)?;
        let mut previous: HashMap<_, _> = existing.iter()
            .filter_map(|entry| Some((entry["roleId"].as_str()?, entry)))
            .collect();
        bind_native_model_devices(tx, user, &mut body.desired, &previous).await?;
        let mut identities = Vec::with_capacity(body.desired.definitions.len());
        let mut additions = Vec::new();
        let mut retired: BTreeSet<String> = current["assistant"]["retiredRoleIds"]
            .as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect();
        let previous_primary = previous.get("@primary").copied().and_then(|entry| {
            entry["bot"]["spec"]["execution_policy"]["environment_id"].as_str()
        });
        let next_primary = body.desired.definitions.iter()
            .find(|definition| definition.role_id == "@primary")
            .and_then(|definition| definition.execution_device_id.clone())
            .or_else(|| previous_primary.map(str::to_owned));
        for desired in body.desired.definitions {
            retired.remove(&desired.role_id);
            if let Some(entry) = previous.remove(desired.role_id.as_str()) {
                let lifecycle = definition_lifecycle(&desired, entry);
                let mut team = entry["team"].clone();
                let mut bot = entry["bot"].clone();
                let mut ghost = entry["ghost"].clone();
                if let Some(device) = desired.execution_device_id {
                    bot["spec"]["execution_policy"] = json!({"mode":"fixed","environment_id":device});
                }
                if let Some(model) = desired.model.as_ref().map(Option::as_ref) {
                    if model.is_none() && bot["spec"]["shellRef"]["name"] == "ACP" {
                        return Err(MysqlError::InvalidQuery { reason: "assistant_acp_model_required".into() });
                    }
                    set_definition_model(&mut bot, model);
                }
                let previous_spec = &entry["bot"]["spec"];
                let next_spec = &bot["spec"];
                let model_changed = next_spec["model_policy"] != previous_spec["model_policy"]
                    || next_spec["shellRef"] != previous_spec["shellRef"];
                let device_changed = next_spec["execution_policy"] != previous_spec["execution_policy"];
                if (model_changed && entry["members"].as_array().is_none_or(|members| members.len() != 1))
                    || ((device_changed || model_changed)
                        && bot_references.get_or_init(|| account_bot_references(&rows))
                            .get(bot["metadata"]["name"].as_str().unwrap_or_default()) != Some(&1))
                {
                    return Err(MysqlError::InvalidQuery { reason: "assistant_model_shared_bot".into() });
                }
                team["metadata"]["displayName"] = json!(desired.name);
                bot["metadata"]["displayName"] = team["metadata"]["displayName"].clone();
                ghost["metadata"]["displayName"] = bot["metadata"]["displayName"].clone();
                ghost["spec"]["systemPrompt"] = json!(desired.prompt);
                if team != entry["team"] {
                    update_document(tx, user, &team).await?;
                }
                if bot != entry["bot"] {
                    update_document(tx, user, &bot).await?;
                }
                if ghost != entry["ghost"] {
                    update_document(tx, user, &ghost).await?;
                }
                let permissions = desired.task_permissions.map(|permissions| json!(permissions))
                    .or_else(|| entry.get("taskPermissions").cloned());
                let settings = desired.settings.map(|settings| json!(settings))
                    .or_else(|| entry.get("settings").cloned());
                let mut identity = definition_identity(
                    desired.role_id,
                    json!({"name":team["metadata"]["name"],"namespace":NAMESPACE}),
                    permissions,
                    settings,
                    lifecycle,
                );
                let mut history: BTreeSet<String> = entry["executionDeviceHistory"]
                    .as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned))
                    .collect();
                let previous_device = entry["bot"]["spec"]["execution_policy"]["environment_id"]
                    .as_str().or(previous_primary);
                let next_device = bot["spec"]["execution_policy"]["environment_id"].as_str()
                    .or(next_primary.as_deref());
                if next_device != previous_device {
                    if identity["stopped"] != true && next_device.is_some_and(|device| {
                        ["stoppedDeviceIds", "activationPendingDeviceIds"].into_iter().any(|key| {
                            identity[key].as_array().is_some_and(|ids| ids.iter().any(|id| id == device))
                        })
                    }) {
                        identity["startPending"] = json!(true);
                    }
                    if let Some(device) = previous_device {
                        history.insert(device.to_owned());
                    }
                }
                if !history.is_empty() {
                    identity["executionDeviceHistory"] = json!(history);
                }
                identities.push(identity);
            } else {
                let (identity, documents) = definition_documents(desired);
                identities.push(identity);
                additions.extend(documents);
            }
        }
        let retired_teams: HashSet<_> = previous.values().filter_map(|entry|entry["team"]["metadata"]["name"].as_str()).collect();
        let retained_bots: HashSet<_> = rows.iter().filter(|row| row.kind=="Team" && !retired_teams.contains(row.name.as_str()))
            .flat_map(|row|row.document.0["spec"]["members"].as_array().into_iter().flatten())
            .filter_map(|member|member["botRef"]["name"].as_str()).collect();
        let mut removed_roles: HashSet<&str> = previous.keys().copied().collect();
        removed_roles.extend(body.retire_role_id.as_deref());
        retired.extend(removed_roles.iter().map(|id| (*id).to_owned()));
        for entry in previous.into_values() {
            for resource in ["bot", "ghost", "team"] {
                if resource != "team" && retained_bots.contains(entry["bot"]["metadata"]["name"].as_str().unwrap_or_default()) {continue;}
                let document = &entry[resource];
                let (kind, name) = document_key(document)?;
                tx.execute(
                    "UPDATE kinds SET is_active=false,updated_at=NOW() WHERE user_id=? AND kind=? AND namespace=? AND name=? AND is_active=true",
                    (user,kind,NAMESPACE,name)
                ).await?;
            }
        }
        disable_retired_project_roster_entries(tx, user, removed_roles).await?;
        if !additions.is_empty() {
            insert_documents(tx, user, additions).await?;
        }
        let account = rows.iter_mut().find(|row| row.kind == ACCOUNT_KIND && row.name == DEFAULT_NAME)
            .ok_or(MysqlError::RowNotFound)?;
        let spec = &mut account.document.0["spec"];
        spec["definitionGeneration"] = json!(next_generation(spec)?);
        spec["identities"] = json!(identities);
        spec["retiredRoleIds"] = json!(retired);
        update_document(tx, user, &account.document.0).await?;
        view(&tx.fetch_all(SELECT, (user, NAMESPACE)).await?).map(Some)
    }).await
}

async fn disable_retired_project_roster_entries(
    tx: &mut impl MysqlTransaction,
    user: i64,
    roles: HashSet<&str>,
) -> MysqlResult<()> {
    if roles.is_empty() {
        return Ok(());
    }
    tx.execute(
        "UPDATE loop_items
         SET status='disabled',version=version+1,updated_at=UTC_TIMESTAMP(6)
         WHERE user_id=? AND resource_type='project_assistant_roster' AND status='active'
         AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
         AND metadata->>'$.endpoint_kind' IN ('local_wework','cloud_device')
         AND JSON_CONTAINS(?, JSON_EXTRACT(metadata,'$.role_id'))",
        (user, Json(roles)),
    )
    .await?;
    Ok(())
}

fn document_key(document: &Value) -> MysqlResult<(&str, &str)> {
    let kind = document["kind"].as_str().ok_or(MysqlError::RowNotFound)?;
    let name = document["metadata"]["name"]
        .as_str()
        .ok_or(MysqlError::RowNotFound)?;
    Ok((kind, name))
}

async fn update_document(
    tx: &mut impl MysqlTransaction,
    user: i64,
    document: &Value,
) -> MysqlResult<()> {
    let (kind, name) = document_key(document)?;
    tx.execute(
        "UPDATE kinds SET json=?,updated_at=NOW() WHERE user_id=? AND kind=? AND namespace=? AND name=? AND is_active=true",
        (Json(document),user,kind,NAMESPACE,name)
    ).await?;
    Ok(())
}

#[cfg(test)]
#[path = "stand_in_account_tests.rs"]
mod tests;
#[cfg(test)]
pub(crate) use group_visibility::verify_group_visibility;
#[cfg(test)]
pub(crate) use tests::verify_concurrent_initialization;
