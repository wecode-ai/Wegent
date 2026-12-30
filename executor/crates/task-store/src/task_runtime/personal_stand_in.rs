//! A single device-owned personal stand-in with reusable, independently configured roles.
use super::*;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wegent_protocol::{StandInChannelTaskPolicy, StandInTaskPermissions};

#[path = "personal_stand_in_connections.rs"]
mod connections;
#[path = "personal_execution_team.rs"]
mod execution_team;
use connections::validate_connections;
pub(super) use execution_team::{definition, project_definition};
#[path = "personal_stand_in_share_copy.rs"]
mod share_copy;
#[path = "personal_stand_in_share_sync.rs"]
mod share_sync;
pub use super::stand_in_inbox::temporary_assistant_packages;
pub use share_copy::assistant_share_copy_revision;
pub use share_sync::AssistantShareCopyReceipt;
#[path = "personal_stand_in_teams.rs"]
mod teams;
pub use connections::{
    connection_excludes_resource, connection_memory_scope, issue_training_source,
    source_collection_namespace, source_namespace, source_provider, source_work_title,
    stand_in_collection_connection, stand_in_connection, training_memory_scope,
    training_source_granted,
};
pub use teams::{
    stand_in_team, supports_issue_role_delegation, supports_role_delegation,
    supports_task_derivation, team_scope_id, StandInTeam,
};

pub const DINGTALK_PROVIDER: &str = "@wegent/dsh-connection-dingtalk/dingtalk";
pub const EMAIL_PROVIDER: &str = "@wegent/dsh-connection-runtime/email";
pub const ISSUE_COMMENTS_PROVIDER: &str = "wework/issue-comments";
pub const CONNECTOR_MARKET_PROVIDER: &str = "connector-marketplace";

type ProviderChannelResolver = fn(&str) -> Option<String>;

fn channel_resolver() -> &'static std::sync::RwLock<Option<ProviderChannelResolver>> {
    static RESOLVER: std::sync::OnceLock<std::sync::RwLock<Option<ProviderChannelResolver>>> =
        std::sync::OnceLock::new();
    RESOLVER.get_or_init(|| std::sync::RwLock::new(None))
}

pub fn register_provider_channel_resolver(resolver: ProviderChannelResolver) {
    if let Ok(mut guard) = channel_resolver().write() {
        *guard = Some(resolver);
    }
}

pub fn provider_channel(provider: &str) -> Option<String> {
    if let Ok(guard) = channel_resolver().read() {
        if let Some(resolver) = *guard {
            if let Some(channel) = resolver(provider) {
                return Some(channel);
            }
        }
    }
    if provider == EMAIL_PROVIDER {
        Some("email".to_owned())
    } else {
        None
    }
}

pub fn is_email_source(source: &Value) -> bool {
    let provider = source_provider(source);
    provider == EMAIL_PROVIDER
        || source["channel"].as_str() == Some("email")
        || provider_channel(provider).as_deref() == Some("email")
}

fn implicit_primary() -> Value {
    json!({"enabled":true,"prompt":"","preferences":""})
}

/// Normalize legacy identities and connection policies, reporting whether persistence is needed.
pub(super) fn migrate_personal_settings(value: &mut Value) -> Result<bool, TaskRuntimeError> {
    let mut changed = false;
    let immediate = value["processing"]["mode"] != "silent";
    for identity in value
        .get_mut("roles")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        changed |= normalize_stand_in_identity(identity, immediate, false)?;
    }
    if value["primary"].is_object() {
        changed |= normalize_stand_in_identity(&mut value["primary"], immediate, true)?;
    }
    changed |= value
        .as_object_mut()
        .is_some_and(|fields| fields.remove("processing").is_some());
    Ok(changed)
}

pub(super) fn normalize_stand_in_identity(
    identity: &mut Value,
    immediate: bool,
    primary: bool,
) -> Result<bool, TaskRuntimeError> {
    let mut changed = migrate_agent_binding(identity)?;
    changed |= migrate_identity_connections(identity)?;
    changed |= migrate_handling_policies(identity, immediate, primary);
    changed |= identity
        .get_mut("workspace")
        .and_then(Value::as_object_mut)
        .is_some_and(|workspace| workspace.remove("workspacePath").is_some());
    if let Some(options) = identity
        .get_mut("modelOptions")
        .and_then(Value::as_object_mut)
    {
        if let Some(effort) = options.remove("reasoningEffort") {
            if !effort.is_null() {
                options.entry("reasoning").or_insert(effort);
            }
            changed = true;
        }
        let before_len = options.len();
        options.retain(|_, value| !value.is_null());
        if options.len() != before_len {
            changed = true;
        }
    }
    Ok(changed)
}

/// Convert inherited project boundaries to explicit grants before removing old references.
pub(super) fn migrate_agent_binding(identity: &mut Value) -> Result<bool, TaskRuntimeError> {
    if let Some(project) = identity
        .get("agentProject")
        .filter(|project| !project.is_null())
    {
        if !validate_projects(&json!([project]))
            || identity
                .get("collaboration")
                .is_some_and(|source| !source.is_object())
        {
            return Err(TaskRuntimeError::Invalid(
                "invalid stand-in agent project".into(),
            ));
        }
        let project = project.clone();
        if let Some(source) = identity.get_mut("collaboration") {
            let selected = source["allProjects"] == true
                || source["projects"].as_array().is_some_and(|rows| {
                    rows.iter()
                        .any(|row| row["id"] == project["id"] && row["store"] == project["store"])
                });
            source["allProjects"] = json!(false);
            source["projects"] = if selected {
                json!([project])
            } else {
                json!([])
            };
        }
    }
    let mut changed = false;
    if let Some(fields) = identity.as_object_mut() {
        for key in ["agentId", "agentResourceId", "agentProject"] {
            changed |= fields.remove(key).is_some();
        }
    }
    Ok(changed)
}

fn migrate_handling_policies(identity: &mut Value, immediate: bool, primary: bool) -> bool {
    fn set_timing(policy: &mut Value, immediate: bool) -> bool {
        let Some(fields) = policy.as_object_mut() else {
            return false;
        };
        if fields.contains_key("immediate") {
            return false;
        }
        fields.insert("immediate".into(), json!(immediate));
        true
    }
    // An existing selected chat can resume intake with per-operation confirmation.
    let legacy_primary = primary
        && identity["dingTalkConnectionMode"] != "confirmed"
        && identity["delegation"].is_null();
    let mut changed = false;
    for connection in identity
        .get_mut("connections")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        changed |= set_timing(&mut connection["policy"], immediate);
        if legacy_primary
            && source_provider(connection) == DINGTALK_PROVIDER
            && connection["delegated"] != true
            && connection["policy"]["askBeforeAct"] == false
            && is_selected_conversation(connection)
        {
            connection["policy"]["askBeforeAct"] = json!(true);
            changed = true;
        }
    }
    if identity["collaboration"].is_object() {
        if !identity["collaboration"]["policy"].is_object() {
            identity["collaboration"]["policy"] = json!({"automatic":true,"askBeforeAct":false});
            changed = true;
        }
        changed |= set_timing(&mut identity["collaboration"]["policy"], immediate);
        for project in identity["collaboration"]
            .get_mut("projectPolicies")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            changed |= set_timing(&mut project["policy"], immediate);
        }
    }
    changed
}

pub fn immediate_policy(policy: &Value) -> bool {
    policy["immediate"].as_bool().unwrap_or(true)
}

fn migrate_identity_connections(identity: &mut Value) -> Result<bool, TaskRuntimeError> {
    let Some(object) = identity.as_object_mut() else {
        return Ok(false);
    };
    if object.contains_key("dingtalk") && object.contains_key("connections") {
        return Err(TaskRuntimeError::Invalid(
            "conflicting connection formats".into(),
        ));
    }
    let Some(mut legacy) = object.remove("dingtalk") else {
        return Ok(false);
    };
    let rows = legacy
        .as_array_mut()
        .ok_or_else(|| TaskRuntimeError::Invalid("invalid legacy connections".into()))?;
    for source in rows {
        if !source.is_object() {
            return Err(TaskRuntimeError::Invalid(
                "invalid legacy connection".into(),
            ));
        }
        source["providerId"] = json!(DINGTALK_PROVIDER);
    }
    object.insert("connections".into(), legacy);
    Ok(true)
}

pub(super) fn empty_role(id: &str, device: &str) -> Value {
    json!({"id":id,"name":"","enabled":false,"prompt":"","executionDeviceId":device,
        "version":0,"tags":[],"collaboration":{"enabled":false,"allProjects":true,
        "projects":[],"excludedProjects":[],"tags":[]}})
}

fn empty_personal(user: i64, device: &str) -> Value {
    json!({"userId":user,"executionDeviceId":device,"version":0,
        "roles":[]})
}

pub(super) fn personal_key(user: i64) -> String {
    format!("personal-stand-in:{user}")
}

fn bind_personal_device(personal: &mut Value, device: &str) -> bool {
    if device.is_empty() {
        return false;
    }
    let previous_device = personal["executionDeviceId"].clone();
    let mut changed = previous_device != device;
    personal["executionDeviceId"] = json!(device);
    for role in personal["roles"].as_array_mut().into_iter().flatten() {
        if role["executionDeviceId"].is_null() || role["executionDeviceId"] == previous_device {
            changed |= role["executionDeviceId"] != device;
            role["executionDeviceId"] = json!(device);
        }
    }
    changed
}

pub(super) fn read_personal(
    connection: &Connection,
    user: i64,
    device: &str,
) -> Result<Value, TaskRuntimeError> {
    configured_snapshot(connection, user, device).map(|(settings, _)| settings)
}

fn configured_snapshot(
    connection: &Connection,
    user: i64,
    device: &str,
) -> Result<(Value, bool), TaskRuntimeError> {
    let (mut settings, original) = read_personal_state(connection, user, device)?;
    execution_team::bind(&mut settings, user)?;
    Ok((settings, original.is_some()))
}

pub(super) fn personal_snapshot(
    connection: &Connection,
    user: i64,
    device: &str,
) -> Result<(Value, bool), TaskRuntimeError> {
    let (mut settings, original) = read_personal_state(connection, user, device)?;
    bind_personal_device(&mut settings, device);
    let needs_persistence = match original {
        Some(original) => original != settings,
        None => settings["roles"].as_array().is_some_and(|roles| {
            roles
                .iter()
                .any(|role| role["version"].as_i64().unwrap_or(0) > 0)
        }),
    };
    execution_team::bind(&mut settings, user)?;
    Ok((settings, needs_persistence))
}

/// Read the account document or project-era rows and normalize their legacy configuration.
fn read_personal_state(
    connection: &Connection,
    user: i64,
    device: &str,
) -> Result<(Value, Option<Value>), TaskRuntimeError> {
    if let Some(row) = get_item_from(connection, &personal_key(user), "personal_stand_in")? {
        let original = row.metadata;
        let mut settings = original.clone();
        if let Some(fields) = settings.as_object_mut() {
            fields.remove("autoSelect");
            fields.remove("selectionErrors");
        }
        migrate_personal_settings(&mut settings)?;
        return Ok((settings, Some(original)));
    }
    let mut personal = empty_personal(user, device);
    let mut statement = connection.prepare(
        "SELECT id, metadata FROM loop_items WHERE resource_type='stand_in_settings' AND json_extract(metadata, '$.userId')=?1 ORDER BY id",
    )?;
    let rows = statement.query_map(params![user], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut roles = Vec::new();
    for row in rows {
        let (source_id, metadata) = row?;
        let mut role: Value = serde_json::from_str(&metadata)
            .map_err(|error| TaskRuntimeError::Invalid(error.to_string()))?;
        role["name"] = json!(role["name"].as_str().unwrap_or_default());
        role["legacyStandInId"] = role["id"].clone();
        let project = json!({"id":role["projectId"],"store":role["projectStore"]});
        role["collaboration"] = json!({"enabled":true,"allProjects":false,"projects":[project],"excludedProjects":[],"tags":role["tags"]});
        // Preserve project agent permission boundaries when importing old configurations.
        if role["agentId"].is_string() {
            role["agentProject"] = project;
        }
        if roles
            .iter()
            .any(|previous: &Value| previous["id"] == role["id"])
        {
            // Read-only views and eventual migration must expose the same identity.
            let digest = Sha256::digest(source_id.as_bytes());
            role["id"] = json!(format!("{:x}", digest));
        }
        role.as_object_mut().unwrap().remove("projectId");
        role.as_object_mut().unwrap().remove("projectStore");
        roles.push(role);
    }
    if !roles.is_empty() {
        personal["executionDeviceId"] = roles[0]["executionDeviceId"].clone();
        // Project-era device IDs were local aliases, not per-role routing choices.
        for role in &mut roles {
            role["executionDeviceId"] = personal["executionDeviceId"].clone();
        }
        personal["roles"] = json!(roles);
    }
    migrate_personal_settings(&mut personal)?;
    Ok((personal, None))
}

pub(super) fn write_personal(
    connection: &Connection,
    value: &Value,
) -> Result<Value, TaskRuntimeError> {
    let user = value["userId"].as_i64().unwrap();
    let mut value = value.clone();
    execution_team::bind(&mut value, user)?;
    connection.execute(
        "INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at,version) VALUES (?1,'personal_stand_in',?2,?3,?3,?4) ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata,updated_at=excluded.updated_at,version=excluded.version",
        params![personal_key(user),value.to_string(),now(),value["version"].as_i64().unwrap_or_default()],
    )?;
    execution_team::persist(connection, &value)?;
    connection.execute("DELETE FROM loop_items WHERE resource_type='stand_in_settings' AND json_extract(metadata,'$.userId')=?1", params![user])?;
    Ok(value)
}

/// Check effective project intake grants after legacy references have been normalized.
pub fn role_project_matches(role: &Value, project: &str, store: &str) -> bool {
    let connection = &role["collaboration"];
    let matches = |row: &Value| row["id"] == project && row["store"] == store;
    connection["enabled"] == true
        && !connection["excludedProjects"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(matches))
        && (connection["allProjects"] == true
            || connection["projects"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(matches)))
}

pub fn role_receives_participating_issues(role: &Value) -> bool {
    role["collaboration"]["enabled"] == true
        && role["collaboration"]["includeParticipatingIssues"] == true
}

#[derive(Clone, Copy)]
pub enum IssueIntakeTrigger {
    Assignment,
    Mention,
}

impl IssueIntakeTrigger {
    pub fn key(self) -> &'static str {
        match self {
            Self::Assignment => "assignment",
            Self::Mention => "mention",
        }
    }

    pub fn matches(self, role: &Value, scope: &str) -> bool {
        let mode = role["collaboration"].get(scope);
        mode.map_or(
            scope != "independentTrigger" || self.key() == "assignment",
            |mode| mode == "both" || mode == self.key(),
        )
    }
}

const ISSUE_COMMENT_MODE_FIELDS: [&str; 3] = [
    "projectCommentMode",
    "participatingCommentMode",
    "independentCommentMode",
];

fn issue_comment_scope_active(role: &Value, field: &str) -> bool {
    let scope = &role["collaboration"];
    role["enabled"] == true
        && scope["enabled"] == true
        && match field {
            "projectCommentMode" => {
                scope["allProjects"] == true
                    || scope["projects"]
                        .as_array()
                        .is_some_and(|rows| !rows.is_empty())
            }
            "participatingCommentMode" => scope["includeParticipatingIssues"] == true,
            "independentCommentMode" => scope["includeIndependentIssues"] == true,
            _ => false,
        }
}

fn issue_comment_mode_enabled(role: &Value, field: &str, mode: &str) -> bool {
    issue_comment_scope_active(role, field)
        && match role["collaboration"][field].as_str() {
            Some("all") => matches!(mode, "following" | "all"),
            Some("following") => mode == "following",
            _ => false,
        }
}

/// A passive comment trigger also requires its concrete project/Issue grant and boundary.
pub fn issue_comment_mode_enabled_after<'a>(
    role: &'a Value,
    field: &str,
    mode: &str,
) -> Option<&'a str> {
    if !issue_comment_mode_enabled(role, field, mode) {
        return None;
    }
    role["issueCommentBoundaries"][field][mode].as_str()
}

pub fn collaboration_scope_tags<'a>(role: &'a Value, scope: &str) -> &'a Value {
    let source = &role["collaboration"];
    source["tagFilters"].get(scope).unwrap_or(&source["tags"])
}

pub fn collaboration_project_tags<'a>(role: &'a Value, project: &str, store: &str) -> &'a Value {
    let source = &role["collaboration"];
    if let Some(filter) = source["projectTagFilters"].as_array().and_then(|rows| {
        rows.iter()
            .find(|row| row["id"] == project && row["store"] == store)
    }) {
        return &filter["tags"];
    }
    collaboration_scope_tags(role, "projects")
}

pub fn project_role(role: &Value, user: i64, project: &str, store: &str) -> Value {
    let mut config = role.clone();
    if let Some(fields) = config.as_object_mut() {
        for key in [
            "manual",
            "intakeRouted",
            "recoveringDispatch",
            "triggerCommentId",
            "triggerMessage",
            "issueScopeTags",
            "feedbackScope",
            "feedbackReason",
            "issueFeedbackId",
        ] {
            fields.remove(key);
        }
    }
    config["projectId"] = json!(project);
    config["projectStore"] = json!(store);
    config["userId"] = json!(user);
    config["tags"] = collaboration_project_tags(role, project, store).clone();
    config["handlingPolicy"] = project_policy(role, project, store);
    if let Some(boundary) = role["projectBoundaries"].as_array().and_then(|rows| {
        rows.iter()
            .find(|row| row["id"] == project && row["store"] == store)
    }) {
        config["enabledAfter"] = boundary["enabledAfter"].clone();
    }
    config
}

fn valid_project_ref(project: &Value) -> bool {
    project["id"]
        .as_str()
        .is_some_and(|id| !id.trim().is_empty())
        && matches!(project["store"].as_str(), Some("local" | "cloud"))
}

fn validate_projects(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|projects| projects.iter().all(valid_project_ref))
}

/// Validate a normalized independent role and its execution and connection settings.
fn protected_model_owner_required() -> TaskRuntimeError {
    TaskRuntimeError::Invalid(
        "Connect the role owner account to change its protected OpenCode model".into(),
    )
}

pub(super) fn validate_role(role: &Value) -> Result<(), TaskRuntimeError> {
    let id = role["id"].as_str().unwrap_or_default();
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
        || role["name"].as_str().is_none()
        || role["prompt"].as_str().is_none()
        || role["enabled"].as_bool().is_none()
        || role
            .get("selfLearningEnabled")
            .is_some_and(|v| !v.is_boolean())
        || !role["executionDeviceId"]
            .as_str()
            .is_some_and(|id| !id.trim().is_empty())
        || !valid_collaboration(&role["collaboration"])
    {
        return Err(TaskRuntimeError::Invalid(
            "invalid personal stand-in role".into(),
        ));
    }
    validate_learning_model(role)?;
    if role.get("protectedOpenCodeModel").is_some_and(|model| {
        !model.is_null() && crate::runner_routing::cloud_model_reference(model).is_none()
    }) {
        return Err(TaskRuntimeError::Invalid(
            "Invalid cloud model for protected OpenCode tasks".into(),
        ));
    }
    validate_task_permissions(role)?;
    validate_connections(role)?;
    super::stand_in::validate_execution_settings(role)
}

fn validate_learning_model(identity: &Value) -> Result<(), TaskRuntimeError> {
    if let Some(selection) = identity.get("selfLearningModel") {
        let model = &selection["model"];
        let claude_cloud_text = model["runtime"] == "claude_code"
            && model["source"] == "cloud"
            && crate::runner_routing::cloud_model_reference(&model["cloud_model"]).is_some();
        if model["runtime"] != "codex" && !claude_cloud_text {
            return Err(TaskRuntimeError::Invalid("invalid learning model".into()));
        }
        super::stand_in::validate_execution_settings(selection)?;
    }
    Ok(())
}

fn validate_task_permissions(identity: &Value) -> Result<(), TaskRuntimeError> {
    if let Some(permissions) = identity.get("taskPermissions") {
        StandInTaskPermissions::deserialize(permissions)
            .map_err(|_| TaskRuntimeError::Invalid("invalid Stand-in task permissions".into()))?;
    }
    if let Some(policy) = identity.get("channelTaskPolicy") {
        StandInChannelTaskPolicy::deserialize(policy).map_err(|_| {
            TaskRuntimeError::Invalid("invalid Stand-in channel task policy".into())
        })?;
    }
    Ok(())
}

fn validate_policy(policy: &Value) -> bool {
    policy["automatic"].is_boolean()
        && policy["askBeforeAct"].is_boolean()
        && policy.get("immediate").is_none_or(Value::is_boolean)
        && policy
            .get("sessionStrategy")
            .is_none_or(|strategy| matches!(strategy.as_str(), Some("independent" | "reuse")))
}

#[cfg(test)]
mod session_policy_tests {
    use super::*;

    #[test]
    fn role_devices_survive_profile_reads_and_primary_identity_changes() {
        let mut settings = empty_personal(7, "mac");
        settings["roles"] = json!([empty_role("default", "mac")]);
        settings["roles"][0]["executionDeviceId"] = json!("remote");
        settings["primary"] = implicit_primary();
        bind_personal_device(&mut settings, "new-mac");
        assert_eq!(settings["executionDeviceId"], "new-mac");
        assert_eq!(settings["roles"][0]["executionDeviceId"], "remote");
        validate_role(&settings["roles"][0]).unwrap();
        let identities = stand_in_identities(&settings);
        assert_eq!(identities[0]["executionDeviceId"], "remote");
        assert_eq!(identities[1]["executionDeviceId"], "new-mac");
    }

    #[test]
    fn saved_role_device_is_not_replaced_by_the_profile_device() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        assert_eq!(settings["roles"], json!([]));
        store.materialize_implicit_primary(7, "mac").unwrap();
        settings = store.personal_stand_in(7, "mac").unwrap();
        let identities = stand_in_identities(&settings);
        assert_eq!(identities.len(), 1);
        assert_eq!(identities[0]["id"], "@primary");
        settings["roles"] = json!([empty_role("default", "mac")]);
        settings["roles"][0]["executionDeviceId"] = json!("remote");
        store.save_personal_stand_in(7, "mac", settings).unwrap();
        let restored = store.personal_stand_in(7, "mac").unwrap();
        assert_eq!(restored["executionDeviceId"], "mac");
        assert_eq!(restored["roles"][0]["id"], "default");
        assert_eq!(restored["roles"][0]["executionDeviceId"], "remote");
    }

    #[test]
    fn validates_session_strategy_independently_of_timing_and_approval() {
        for automatic in [false, true] {
            for ask in [false, true] {
                for immediate in [false, true] {
                    for strategy in ["independent", "reuse"] {
                        assert!(validate_policy(
                            &json!({"automatic":automatic,"askBeforeAct":ask,"immediate":immediate,"sessionStrategy":strategy})
                        ));
                    }
                }
            }
        }
        assert!(validate_policy(
            &json!({"automatic":true,"askBeforeAct":true})
        ));
        for strategy in [json!("automatic"), json!(false), Value::Null, json!(1)] {
            assert!(!validate_policy(
                &json!({"automatic":true,"askBeforeAct":true,"sessionStrategy":strategy})
            ));
        }
    }
}

fn valid_collaboration(source: &Value) -> bool {
    let valid_tags = |value: &Value| {
        value.as_array().is_some_and(|tags| {
            tags.iter()
                .all(|tag| tag.as_str().is_some_and(|tag| !tag.trim().is_empty()))
        })
    };
    source["enabled"].is_boolean()
        && source["allProjects"].is_boolean()
        && source
            .get("includeIndependentIssues")
            .is_none_or(Value::is_boolean)
        && source
            .get("includeParticipatingIssues")
            .is_none_or(Value::is_boolean)
        && [
            "projectTrigger",
            "participatingTrigger",
            "independentTrigger",
        ]
        .iter()
        .all(|key| {
            source.get(key).is_none_or(|value| {
                matches!(value.as_str(), Some("both" | "assignment" | "mention"))
            })
        })
        && ISSUE_COMMENT_MODE_FIELDS.iter().all(|key| {
            source
                .get(*key)
                .is_none_or(|value| matches!(value.as_str(), Some("off" | "following" | "all")))
        })
        && validate_projects(&source["projects"])
        && validate_projects(&source["excludedProjects"])
        && valid_tags(&source["tags"])
        && source.get("tagFilters").is_none_or(|filters| {
            filters.as_object().is_some_and(|filters| {
                filters.iter().all(|(key, tags)| {
                    matches!(key.as_str(), "projects" | "participating" | "independent")
                        && valid_tags(tags)
                })
            })
        })
        && source.get("projectTagFilters").is_none_or(|filters| {
            filters.as_array().is_some_and(|filters| {
                filters
                    .iter()
                    .all(|row| valid_project_ref(row) && valid_tags(&row["tags"]))
            })
        })
}

pub fn initiative_revision(role: &Value) -> Option<String> {
    use wegent_protocol::initiative::{InitiativeMode, InitiativePolicy};
    let policy = InitiativePolicy::parse(&role["initiative"]).ok()?;
    if role["enabled"] != true
        || policy.mode == InitiativeMode::Reactive
        || role["prompt"].as_str()?.trim().is_empty()
    {
        return None;
    }
    Some(LocalTaskStore::coordination_event_version(&json!([
        role["id"],
        role["initiative"],
        role["prompt"],
        role["executionDeviceId"],
        role["enabledAfter"]
    ])))
}

pub fn stand_in_identities(settings: &Value) -> Vec<Value> {
    let mut identities = settings["roles"].as_array().cloned().unwrap_or_default();
    if settings["primary"].is_object() {
        let mut primary = settings["primary"].clone();
        primary["id"] = json!("@primary");
        primary["name"] = json!("我的助理");
        primary["version"] = settings["version"].clone();
        identities.push(primary);
    }
    for identity in &mut identities {
        identity["userId"] = settings["userId"].clone();
        if identity["executionDeviceId"].is_null() {
            identity["executionDeviceId"] = settings["executionDeviceId"].clone();
        }
        identity["sharedPreferences"] = settings["primary"]["preferences"].clone();
    }
    identities
}

pub fn is_primary_dingtalk(identity: &Value, source: &Value) -> bool {
    identity["id"] == "@primary" && source_provider(source) == DINGTALK_PROVIDER
}

pub fn requires_dingtalk_delegation(identity: &Value, source: &Value) -> bool {
    // Keep legacy delegation out of ordinary DingTalk connections.
    is_primary_dingtalk(identity, source)
        && (source["delegated"] == true
            || (identity["dingTalkConnectionMode"] != "confirmed"
                && (source["policy"]["askBeforeAct"] != true
                    || identity["delegation"]["version"].as_u64().unwrap_or(0) > 0
                    || !is_selected_conversation(source))))
}

fn is_selected_conversation(source: &Value) -> bool {
    matches!(source["kind"].as_str(), Some("direct" | "group"))
        && source["id"]
            .as_str()
            .is_some_and(|id| !id.is_empty() && id != "*")
        && source.get("scope").is_none()
        && source.get("collectionKey").is_none()
}

pub fn matches_delegation_account(settings: &Value, role: &Value, source: &Value) -> bool {
    if source["delegated"] == true {
        return false;
    }
    if role != "@primary" || source_provider(source) != DINGTALK_PROVIDER {
        return true;
    }
    let prior = &settings["primary"]["delegation"];
    prior["accountId"].is_null() && prior["accountInvalidated"] != true
}

/// Project a saved identity or team into the fields allowed to leave its account.
pub fn assistant_share_definition(
    settings: &Value,
    kind: &str,
    id: &str,
) -> Option<crate::protocol::assistant_share::AssistantShareDefinition> {
    use crate::protocol::assistant_share::{
        AssistantDefinition, AssistantShareDefinition, AssistantTeamDefinition,
    };
    match kind {
        "team" => {
            let team = stand_in_team(settings, id)?;
            Some(AssistantShareDefinition::Team(AssistantTeamDefinition {
                id: team.id,
                name: team.name,
                lead_id: team.lead_id,
                members: team.members,
            }))
        }
        "assistant" => {
            let role = if id == "@primary" {
                settings.get("primary").filter(|role| role.is_object())
            } else {
                settings["roles"].as_array()?.iter().find(|role| {
                    role["id"] == id && role["executionDeviceId"] == settings["executionDeviceId"]
                })
            };
            if role.is_none() && id != "@primary" {
                return None;
            }
            Some(AssistantShareDefinition::Assistant(AssistantDefinition {
                id: id.to_owned(),
                name: role
                    .and_then(|role| role["name"].as_str())
                    .filter(|name| !name.trim().is_empty())
                    .unwrap_or("我的助理")
                    .to_owned(),
                prompt: role
                    .and_then(|role| role["prompt"].as_str())
                    .unwrap_or_default()
                    .to_owned(),
            }))
        }
        _ => None,
    }
}

pub fn project_policy(role: &Value, project: &str, store: &str) -> Value {
    role["collaboration"]["projectPolicies"]
        .as_array()
        .and_then(|rows| {
            rows.iter()
                .find(|row| row["id"] == project && row["store"] == store)
        })
        .map(|row| row["policy"].clone())
        .or_else(|| role["collaboration"].get("policy").cloned())
        .unwrap_or_else(|| json!({"automatic":role["enabled"] == true,"askBeforeAct":false}))
}

#[derive(Default)]
pub struct VerifiedPersonalSettings<'a> {
    pub workspace_owner: bool,
    pub copy_team_role_id: Option<&'a str>,
    pub copy_team_prompt: Option<bool>,
    pub owned_team: Option<&'a Value>,
}

fn retire_dingtalk_delegation(identity: &mut Value) {
    if let Some(fields) = identity.as_object_mut() {
        fields.remove("delegation");
    }
    if let Some(sources) = identity
        .get_mut("connections")
        .and_then(Value::as_array_mut)
    {
        sources.retain(|source| {
            source_provider(source) != DINGTALK_PROVIDER || source["delegated"] != true
        });
    }
}

#[derive(Clone, Copy)]
pub(super) struct StandInSaveOptions<'a> {
    pub(super) workspace_owner: bool,
    pub(super) backend: Option<&'a str>,
}

fn stored_role_task_grant(
    settings: &Value,
    role: &Value,
) -> Option<(StandInTaskPermissions, Option<String>)> {
    if role["enabled"] != true {
        return None;
    }
    let permissions = StandInTaskPermissions::deserialize(&role["taskPermissions"]).ok()?;
    let device = role["executionDeviceId"]
        .as_str()
        .or_else(|| settings["executionDeviceId"].as_str())
        .map(str::to_owned);
    Some((permissions, device))
}

impl LocalTaskStore {
    pub fn materialize_implicit_primary(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Option<Value>, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut previous = read_personal(&connection, user, device)?;
        bind_personal_device(&mut previous, device);
        if previous["primary"].is_object() {
            return Ok(None);
        }
        // Persist the UI's implicit default without editing any identity or its version.
        let mut initialized = previous.clone();
        initialized["primary"] = implicit_primary();
        let saved = write_personal(&connection, &initialized)?;
        super::personal_team_project::refresh_changed_sources(&connection, &previous, &saved)?;
        connection.commit()?;
        Ok(Some(previous))
    }

    pub fn restore_implicit_primary(
        &self,
        user: i64,
        device: &str,
        previous: &Value,
    ) -> Result<(), TaskRuntimeError> {
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_personal(&connection, user, device)?;
        let mut expected = previous.clone();
        expected["primary"] = implicit_primary();
        execution_team::bind(&mut expected, user)?;
        if current != expected {
            return Err(TaskRuntimeError::VersionConflict);
        }
        // Compare the entire snapshot so compensation never overwrites a concurrent edit.
        write_personal(&connection, previous)?;
        super::personal_team_project::refresh_changed_sources(&connection, &current, previous)?;
        connection.commit()?;
        Ok(())
    }

    /// Publish a coherent read view without persisting migrations or reserving a writer.
    pub fn read_personal_stand_in(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Value, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let (settings, _) = personal_snapshot(&transaction, user, device)?;
        transaction.commit()?;
        Ok(settings)
    }

    /// Read an explicit grant from the indexed account record.
    pub fn stored_assistant_task_permissions(
        &self,
        user: i64,
        role_id: &str,
    ) -> Result<Option<(StandInTaskPermissions, Option<String>)>, TaskRuntimeError> {
        let Some(settings) = self.stored_assistant_settings(user)? else {
            return Ok(None);
        };
        let role = if role_id == "@primary" {
            settings.get("primary")
        } else {
            settings["roles"]
                .as_array()
                .and_then(|roles| roles.iter().find(|role| role["id"] == role_id))
        };
        Ok(role.and_then(|role| stored_role_task_grant(&settings, role)))
    }

    /// Project requested roles from one read of the same explicit settings record.
    pub fn stored_assistant_task_permissions_for_roles<'a>(
        &self,
        user: i64,
        mut role_ids: HashSet<&'a str>,
    ) -> Result<HashMap<&'a str, (StandInTaskPermissions, Option<String>)>, TaskRuntimeError> {
        let mut grants = HashMap::new();
        if role_ids.is_empty() {
            return Ok(grants);
        }
        let Some(settings) = self.stored_assistant_settings(user)? else {
            return Ok(grants);
        };
        if let Some(id) = role_ids.take("@primary") {
            if let Some(grant) = settings
                .get("primary")
                .and_then(|role| stored_role_task_grant(&settings, role))
            {
                grants.insert(id, grant);
            }
        }
        for role in settings["roles"].as_array().into_iter().flatten() {
            if role_ids.is_empty() {
                break;
            }
            // The first occurrence decides, including when its grant is absent.
            if let Some(id) = role["id"].as_str().and_then(|id| role_ids.take(id)) {
                if let Some(grant) = stored_role_task_grant(&settings, role) {
                    grants.insert(id, grant);
                }
            }
        }
        Ok(grants)
    }

    fn stored_assistant_settings(&self, user: i64) -> Result<Option<Value>, TaskRuntimeError> {
        let connection = self.connection()?;
        Ok(
            get_item_from(&connection, &personal_key(user), "personal_stand_in")?
                .map(|row| row.metadata),
        )
    }

    /// Preserve configured role routes while authenticating learning and delivery evidence.
    pub fn configured_personal_stand_in(
        &self,
        user: i64,
        device: &str,
    ) -> Result<Value, TaskRuntimeError> {
        self.configured_personal_stand_in_snapshot(user, device)
            .map(|(settings, _)| settings)
    }

    /// Only a persisted account record can supply a role grant. A view derived
    /// from legacy project settings can supply context but cannot grant access.
    pub fn configured_personal_stand_in_snapshot(
        &self,
        user: i64,
        device: &str,
    ) -> Result<(Value, bool), TaskRuntimeError> {
        let connection = self.connection()?;
        configured_snapshot(&connection, user, device)
    }

    /// Reconcile execution-owned identity and permission migrations only when needed.
    pub fn personal_stand_in(&self, user: i64, device: &str) -> Result<Value, TaskRuntimeError> {
        let mut connection = self.connection()?;
        let snapshot = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let (settings, needs_persistence) = personal_snapshot(&snapshot, user, device)?;
        snapshot.commit()?;
        if !needs_persistence {
            return Ok(settings);
        }
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Re-read under the writer reservation so a concurrent save is never overwritten.
        let (settings, needs_persistence) = personal_snapshot(&transaction, user, device)?;
        if needs_persistence {
            let previous = read_personal(&transaction, user, device)?;
            write_personal(&transaction, &settings)?;
            super::personal_team_project::refresh_changed_sources(
                &transaction,
                &previous,
                &settings,
            )?;
        }
        transaction.commit()?;
        Ok(settings)
    }

    pub fn save_personal_stand_in(
        &self,
        user: i64,
        device: &str,
        value: Value,
    ) -> Result<Value, TaskRuntimeError> {
        self.save_personal_stand_in_for_backend(user, device, None, value)
    }

    pub fn save_personal_stand_in_for_backend(
        &self,
        user: i64,
        device: &str,
        backend: Option<&str>,
        value: Value,
    ) -> Result<Value, TaskRuntimeError> {
        self.save_verified_personal_settings(user, device, backend, value, Default::default())
    }

    /// Remove one role from the current device profile without applying a settings draft.
    pub fn delete_personal_stand_in_role(
        &self,
        user: i64,
        device: &str,
        backend: Option<&str>,
        role_id: &str,
        version: i64,
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (previous, _) = personal_snapshot(&connection, user, device)?;
        if previous["version"] != version {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if previous["lifecycle"]["status"] == "stopping" {
            return Err(TaskRuntimeError::Invalid(
                "Stand-in cancellation is incomplete".into(),
            ));
        }
        let mut settings = previous.clone();
        let roles = settings["roles"].as_array_mut().unwrap();
        let count = roles.len();
        roles.retain(|role| role["id"] != role_id);
        if roles.len() == count {
            return Ok(settings);
        }
        if let Some(enabled) = settings
            .get_mut("lifecycle")
            .and_then(|lifecycle| lifecycle.get_mut("enabledRoles"))
            .and_then(Value::as_array_mut)
        {
            enabled.retain(|id| *id != role_id);
        }
        let saved = persist_personal_settings(
            &connection,
            user,
            &previous,
            settings,
            StandInSaveOptions {
                workspace_owner: false,
                backend,
            },
        )?;
        connection.commit()?;
        Ok(saved)
    }

    pub fn save_verified_personal_settings(
        &self,
        user: i64,
        device: &str,
        backend: Option<&str>,
        mut value: Value,
        verified: VerifiedPersonalSettings<'_>,
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(role_id) = verified.copy_team_role_id {
            execution_team::copy_referenced_role(
                &connection,
                user,
                device,
                role_id,
                &mut value,
                verified.copy_team_prompt,
            )?;
        }
        if let Some(team) = verified.owned_team {
            let role_id = team["roleId"].as_str().ok_or_else(|| {
                TaskRuntimeError::Invalid("Missing personal role identity".into())
            })?;
            let previous = read_personal(&connection, user, device)?;
            let reference = execution_team::owned_role_reference(user, device, &previous, role_id)?;
            if reference != execution_team::owned_role_reference(user, device, &value, role_id)? {
                return Err(TaskRuntimeError::Invalid(
                    "Configure grants on the currently bound Team".into(),
                ));
            }
            execution_team::replace_bot_grants(&connection, user, &reference, team)?;
        }
        let saved = self.save_personal_stand_in_on(
            &connection,
            user,
            device,
            value,
            StandInSaveOptions {
                workspace_owner: verified.workspace_owner,
                backend,
            },
        )?;
        connection.commit()?;
        Ok(saved)
    }

    /// Update a routing reference without applying intake changes to local identities.
    pub fn save_stand_in_delegation_route(
        &self,
        user: i64,
        device: &str,
        update: &Value,
    ) -> Result<Value, TaskRuntimeError> {
        let invalid = || TaskRuntimeError::Invalid("invalid specialist route".into());
        let id = update["roleId"]
            .as_str()
            .filter(|id| !id.is_empty() && *id != "@primary")
            .ok_or_else(invalid)?;
        let route = update.get("route").ok_or_else(invalid)?;
        if !route.is_null()
            && (route["id"] != id
                || !route["name"].is_string()
                || !route["prompt"].is_string()
                || !route["enabled"].is_boolean()
                || !route["executionDeviceId"]
                    .as_str()
                    .is_some_and(|target| !target.is_empty() && target != device))
        {
            return Err(invalid());
        }
        let mut guard = self.connection()?;
        let connection = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (mut settings, _) = personal_snapshot(&connection, user, device)?;
        if settings["version"] != update["version"] {
            return Err(TaskRuntimeError::VersionConflict);
        }
        let mut routes = settings["delegationRoutes"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        routes.retain(|route| route["id"] != id);
        if !route.is_null() {
            routes.push(json!({
                "id":id, "name":route["name"], "prompt":route["prompt"],
                "enabled":route["enabled"], "executionDeviceId":route["executionDeviceId"],
            }));
        }
        settings["delegationRoutes"] = json!(routes);
        settings["version"] = json!(settings["version"].as_i64().unwrap_or(0) + 1);
        write_personal(&connection, &settings)?;
        connection.commit()?;
        Ok(settings)
    }

    pub fn validate_personal_stand_in_settings(
        &self,
        user: i64,
        device: &str,
        value: Value,
    ) -> Result<Value, TaskRuntimeError> {
        self.validate_personal_settings_for_device_owner(user, device, value, false)
    }

    pub fn validate_personal_settings_for_device_owner(
        &self,
        user: i64,
        device: &str,
        value: Value,
        workspace_owner: bool,
    ) -> Result<Value, TaskRuntimeError> {
        let mut guard = self.connection()?;
        let transaction = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = self.save_personal_stand_in_on(
            &transaction,
            user,
            device,
            value,
            StandInSaveOptions {
                workspace_owner,
                backend: None,
            },
        );
        transaction.rollback()?;
        result
    }

    /// Normalize and atomically save an account draft with version, connection and intake checks.
    pub(super) fn save_personal_stand_in_on(
        &self,
        connection: &Connection,
        user: i64,
        device: &str,
        mut value: Value,
        options: StandInSaveOptions<'_>,
    ) -> Result<Value, TaskRuntimeError> {
        migrate_personal_settings(&mut value)?;
        if let Some(primary) = value.get_mut("primary") {
            retire_dingtalk_delegation(primary);
        }
        if let Some(roles) = value.get_mut("roles").and_then(Value::as_array_mut) {
            for role in roles {
                retire_dingtalk_delegation(role);
            }
        }
        if let Some(object) = value.as_object_mut() {
            object.remove("selectionErrors");
            object.remove("bindableTeams");
            object.remove("teamCopyVersion");
            object.remove("teamImportVersion");
            object.remove("portableTeam");
            object.remove("autoSelect");
        }
        let roles = value["roles"]
            .as_array()
            .filter(|roles| roles.len() <= 100)
            .ok_or_else(|| {
                TaskRuntimeError::Invalid(
                    "personal roles must be an array of at most 100 roles".into(),
                )
            })?;
        if value["executionDeviceId"] != device {
            return Err(TaskRuntimeError::Invalid(
                "settings.executionDeviceId must match the current profile device".into(),
            ));
        }
        if let Some(primary) = value.get("primary") {
            if !primary["enabled"].is_boolean()
                || primary
                    .get("selfLearningEnabled")
                    .is_some_and(|v| !v.is_boolean())
                || !primary["prompt"].is_string()
                || !primary["preferences"].is_string()
            {
                return Err(TaskRuntimeError::Invalid("invalid primary stand-in".into()));
            }
            if let Some(review) = primary.get("reviewModel") {
                if !review.is_object()
                    || (!review["model"].is_null() && review["model"]["runtime"] != "codex")
                {
                    return Err(TaskRuntimeError::Invalid(
                        "invalid memory review model".into(),
                    ));
                }
                super::stand_in::validate_execution_settings(review)?;
            }
            validate_learning_model(primary)?;
            if primary
                .get("protectedOpenCodeModel")
                .is_some_and(|model| !model.is_null())
            {
                return Err(TaskRuntimeError::Invalid(
                    "A protected OpenCode model belongs to a specialist role".into(),
                ));
            }
            validate_task_permissions(primary)?;
            validate_connections(primary)?;
            super::stand_in::validate_execution_settings(primary)?;
        }
        teams::validate_teams(&value)?;
        let mut ids = HashSet::new();
        for role in roles {
            validate_role(role)?;
            if !ids.insert(role["id"].as_str().unwrap().to_owned()) {
                return Err(TaskRuntimeError::Invalid("duplicate personal role".into()));
            }
        }
        let previous = read_personal(connection, user, device)?;
        super::stand_in_lifecycle::preserve_stopped_import(&previous, &mut value)?;
        if value["version"] != previous["version"] {
            return Err(TaskRuntimeError::VersionConflict);
        }
        if !options.workspace_owner
            && previous["roles"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|role| {
                    !role["protectedOpenCodeModel"].is_null()
                        && !role["id"].as_str().is_some_and(|id| ids.contains(id))
                })
        {
            return Err(protected_model_owner_required());
        }
        if let Some(routes) = previous.get("delegationRoutes") {
            value["delegationRoutes"] = routes.clone();
        } else if let Some(fields) = value.as_object_mut() {
            fields.remove("delegationRoutes");
        }
        if value["primary"].is_object() {
            if value["primary"].get("teamRef").is_none() {
                value["primary"]["teamRef"] = previous["primary"]["teamRef"].clone();
            }
            execution_team::update_owned_definition(
                connection,
                user,
                &previous["primary"],
                &value["primary"],
            )?;
            stamp_stand_in_connections(&mut value["primary"], &previous["primary"]);
            stamp_project_enabled(&mut value["primary"], &previous["primary"]);
        }
        let previous_roles: std::collections::HashMap<_, _> = previous["roles"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|role| Some((role["id"].as_str()?, role)))
            .collect();
        for role in value["roles"].as_array_mut().unwrap() {
            let before = role["id"]
                .as_str()
                .and_then(|id| previous_roles.get(id).copied());
            if !options.workspace_owner
                && before
                    .map(|role| &role["protectedOpenCodeModel"])
                    .unwrap_or(&Value::Null)
                    != &role["protectedOpenCodeModel"]
            {
                return Err(protected_model_owner_required());
            }
            if let (None, Some(before)) = (role.get("teamRef"), before) {
                role["teamRef"] = before["teamRef"].clone();
            }
            if before.is_none() && role["migrationSource"].is_string() {
                if role.get("taskPermissions").is_some() {
                    return Err(TaskRuntimeError::Invalid(
                        "A portable Stand-in import cannot carry task permissions".into(),
                    ));
                }
                if !role["protectedOpenCodeModel"].is_null() {
                    return Err(TaskRuntimeError::Invalid(
                        "A portable Stand-in import cannot carry a protected OpenCode model".into(),
                    ));
                }
            }
            let version = before
                .and_then(|before| before["version"].as_i64())
                .unwrap_or(0);
            if let Some(before) = before {
                execution_team::update_owned_definition(connection, user, before, role)?;
            }
            stamp_stand_in_connections(role, before.unwrap_or(&Value::Null));
            role["version"] = json!(version + 1);
            stamp_project_enabled(role, before.unwrap_or(&Value::Null));
        }
        persist_personal_settings(connection, user, &previous, value, options)
    }

    pub fn all_personal_stand_ins(&self, device: &str) -> Result<Vec<Value>, TaskRuntimeError> {
        let users = {
            let connection = self.connection()?;
            let mut statement = connection.prepare("SELECT DISTINCT json_extract(metadata,'$.userId') FROM loop_items WHERE resource_type IN ('stand_in_settings','personal_stand_in')")?;
            let users = statement
                .query_map([], |row| row.get::<_, i64>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            users
        };
        users
            .into_iter()
            .map(|user| self.personal_stand_in(user, device))
            .collect()
    }
}

fn persist_personal_settings(
    connection: &Connection,
    user: i64,
    previous: &Value,
    mut value: Value,
    options: StandInSaveOptions<'_>,
) -> Result<Value, TaskRuntimeError> {
    let grants = stand_in_identities(&value)
        .into_iter()
        .filter_map(|identity| {
            let id = identity["teamRef"].as_str()?;
            (id.starts_with("LA-")
                && (options.workspace_owner
                    || previous["workspaceTeamGrants"]
                        .as_array()
                        .is_some_and(|old| old.iter().any(|v| v == id))))
            .then(|| id.to_owned())
        })
        .collect::<std::collections::BTreeSet<_>>();
    value
        .as_object_mut()
        .expect("validated settings")
        .remove("workspaceTeamGrants");
    if !grants.is_empty() {
        value["workspaceTeamGrants"] = json!(grants);
    }
    value["userId"] = json!(user);
    value["version"] = json!(previous["version"].as_i64().unwrap_or(0) + 1);
    execution_team::bind(&mut value, user)?;
    execution_team::import_transfer(connection, user, &mut value)?;
    write_personal(connection, &value)?;
    super::personal_team_project::refresh_changed_sources(connection, previous, &value)?;
    if let Some(backend) = options.backend.filter(|backend| {
        !backend.is_empty() && share_sync::share_configuration_changed(previous, &value)
    }) {
        share_sync::queue_assistant_share_sync(connection, user, backend, &value)?;
    }
    super::stand_in_ghost_proposals::retire_stale_candidates(connection, user, &value["version"])?;
    super::stand_in_inbox::queue_removed_git_connections(connection, user, previous, &value)?;
    super::stand_in_inbox::queue_removed_temporary_connections(
        connection,
        user,
        options.backend,
        previous,
        &value,
    )?;
    super::stand_in_processing::update_processing_configuration(
        connection, user, previous, &value,
    )?;
    super::stand_in_telemetry::configuration_changes(connection, user, previous, &value);
    Ok(value)
}

pub(super) fn stamp_stand_in_connections(identity: &mut Value, previous: &Value) {
    let preserve = identity["enabled"] == previous["enabled"];
    let mut grants = HashMap::new();
    if preserve {
        for old in previous["connections"].as_array().into_iter().flatten() {
            grants.entry(connections::source_key(old)).or_insert(old);
        }
    }
    for source in identity
        .get_mut("connections")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        source["enabledAfter"] = grants
            .get(&connections::source_key(source))
            .filter(|row| {
                row["generation"] == source["generation"]
                    && row["subscriptionId"] == source["subscriptionId"]
                    && row["transport"] == source["transport"]
                    && (source_provider(source) != CONNECTOR_MARKET_PROVIDER
                        || row.get("arguments") == source.get("arguments"))
                    && row.get("collectionKey") == source.get("collectionKey")
            })
            .and_then(|source| source.get("enabledAfter"))
            .cloned()
            .unwrap_or_else(|| json!(now()));
    }
}

pub(super) fn stamp_project_enabled(identity: &mut Value, previous: &Value) {
    let preserve = identity["enabled"] == previous["enabled"]
        && identity["collaboration"]["enabled"] == previous["collaboration"]["enabled"];
    let enabled_at = json!(now());
    let mut trigger_boundaries = serde_json::Map::new();
    for scope in [
        "projectTrigger",
        "participatingTrigger",
        "independentTrigger",
    ] {
        for trigger in [IssueIntakeTrigger::Assignment, IssueIntakeTrigger::Mention] {
            if !trigger.matches(identity, scope) {
                continue;
            }
            let before = &previous["issueTriggerBoundaries"][scope][trigger.key()];
            let boundary = if !trigger.matches(previous, scope) {
                &enabled_at
            } else {
                before
            };
            if boundary.is_string() {
                trigger_boundaries
                    .entry(scope.to_owned())
                    .or_insert_with(|| json!({}))[trigger.key()] = boundary.clone();
            }
        }
    }
    if trigger_boundaries.is_empty() {
        if let Some(fields) = identity.as_object_mut() {
            fields.remove("issueTriggerBoundaries");
        }
    } else {
        identity["issueTriggerBoundaries"] = Value::Object(trigger_boundaries);
    }
    stamp_issue_comment_boundaries(identity, previous, &enabled_at);
    if identity["enabled"] == true && role_receives_participating_issues(identity) {
        identity["participatingIssuesEnabledAfter"] = if preserve
            && role_receives_participating_issues(previous)
            && previous["participatingIssuesEnabledAfter"].is_string()
        {
            previous["participatingIssuesEnabledAfter"].clone()
        } else {
            enabled_at.clone()
        };
    } else if let Some(fields) = identity.as_object_mut() {
        fields.remove("participatingIssuesEnabledAfter");
    }
    if identity["enabled"] == true
        && identity["collaboration"]["enabled"] == true
        && identity["collaboration"]["includeIndependentIssues"] == true
    {
        identity["independentIssuesEnabledAfter"] = if preserve
            && previous["collaboration"]["includeIndependentIssues"] == true
            && previous["independentIssuesEnabledAfter"].is_string()
        {
            previous["independentIssuesEnabledAfter"].clone()
        } else {
            enabled_at.clone()
        };
    } else if let Some(fields) = identity.as_object_mut() {
        fields.remove("independentIssuesEnabledAfter");
    }
    // Explicit projects keep their own boundary when the catch-all scope changes.
    let mut projects = Vec::new();
    for source in [identity as &Value, previous] {
        for rows in [
            &source["collaboration"]["projects"],
            &source["collaboration"]["excludedProjects"],
            &source["projectBoundaries"],
        ] {
            for row in rows.as_array().into_iter().flatten() {
                let project = json!({"id":row["id"],"store":row["store"]});
                if !projects.contains(&project) {
                    projects.push(project);
                }
            }
        }
    }
    let boundaries: Vec<Value> = projects
        .into_iter()
        .filter_map(|mut project| {
            let id = project["id"].as_str()?;
            let store = project["store"].as_str()?;
            if !role_project_matches(identity, id, store) {
                return None;
            }
            project["enabledAfter"] = if preserve && role_project_matches(previous, id, store) {
                project_role(previous, 0, id, store)["enabledAfter"]
                    .as_str()
                    .map(|time| json!(time))
                    .unwrap_or_else(|| enabled_at.clone())
            } else {
                enabled_at.clone()
            };
            Some(project)
        })
        .collect();
    identity["enabledAfter"] = if preserve
        && !(identity["collaboration"]["allProjects"] == true
            && previous["collaboration"]["allProjects"] != true)
    {
        previous["enabledAfter"]
            .as_str()
            .map(|time| json!(time))
            .unwrap_or_else(|| enabled_at.clone())
    } else {
        enabled_at
    };
    identity["projectBoundaries"] = json!(boundaries);
}

fn stamp_issue_comment_boundaries(identity: &mut Value, previous: &Value, enabled_at: &Value) {
    let mut boundaries = serde_json::Map::new();
    for field in ISSUE_COMMENT_MODE_FIELDS {
        for mode in ["following", "all"] {
            if issue_comment_mode_enabled(identity, field, mode) {
                let boundary = issue_comment_mode_enabled_after(previous, field, mode)
                    .map(|time| json!(time))
                    .unwrap_or_else(|| enabled_at.clone());
                boundaries
                    .entry(field.to_owned())
                    .or_insert_with(|| json!({}))[mode] = boundary;
            }
        }
    }
    if boundaries.is_empty() {
        if let Some(fields) = identity.as_object_mut() {
            fields.remove("issueCommentBoundaries");
        }
    } else {
        identity["issueCommentBoundaries"] = Value::Object(boundaries);
    }
}

#[cfg(test)]
#[path = "project_intake_boundary_tests.rs"]
mod project_intake_boundary_tests;

#[cfg(test)]
mod email_policy_tests {
    use super::*;

    #[test]
    fn git_cli_and_webhook_sources_keep_separate_checkpoints_and_bindings() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let webhook = json!({"providerId":"@wegent/dsh-connection-git/github","kind":"repository","id":"42","profile":"account"});
        let mut cli = webhook.clone();
        cli["transport"] = json!("cli");
        store
            .save_stand_in_source(7, &webhook, &json!({"checkpoint":{"sequence":5}}))
            .unwrap();
        store
            .save_stand_in_source(7, &cli, &json!({"checkpoint":{"activityPage":2}}))
            .unwrap();
        assert_eq!(
            store.stand_in_source(7, &webhook).unwrap()["checkpoint"]["sequence"],
            5
        );
        assert_eq!(
            store.stand_in_source(7, &cli).unwrap()["checkpoint"]["activityPage"],
            2
        );
        let role = json!({"connections":[cli.clone()]});
        assert!(stand_in_connection(&role, &cli).is_some());
        assert!(stand_in_connection(&role, &webhook).is_none());
    }

    #[test]
    fn collection_partition_changes_start_a_new_receiving_boundary() {
        let source = json!({"providerId":"example/events","profile":"account","kind":"resource","id":"shared","enabledAfter":"2020-01-01T00:00:00Z","collectionKey":"first"});
        let previous = json!({"enabled":true,"connections":[source]});
        let mut unchanged = previous.clone();
        stamp_stand_in_connections(&mut unchanged, &previous);
        assert_eq!(
            unchanged["connections"][0]["enabledAfter"],
            source["enabledAfter"]
        );
        let mut changed = previous.clone();
        changed["connections"][0]["collectionKey"] = json!("second");
        stamp_stand_in_connections(&mut changed, &previous);
        assert_ne!(
            changed["connections"][0]["enabledAfter"],
            source["enabledAfter"]
        );
        changed["connections"][0]
            .as_object_mut()
            .unwrap()
            .remove("collectionKey");
        stamp_stand_in_connections(&mut changed, &previous);
        assert_ne!(
            changed["connections"][0]["enabledAfter"],
            source["enabledAfter"]
        );
    }

    #[test]
    fn connection_collection_metadata_is_bounded_and_persisted_without_interpreting_provider_config(
    ) {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let mut settings = store.personal_stand_in(7, "mac").unwrap();
        settings["roles"] = json!([empty_role("default", "mac")]);
        settings["roles"][0]["connections"] = json!([{
            "providerId":"example/events","profile":"account","kind":"resource",
            "id":"shared","name":"Shared","collectionKey":"selected:v1",
            "configurationSummary":"Selected object 42", "providerOwned":{"objects":[42]},
            "policy":{"automatic":true,"askBeforeAct":true}
        }]);
        let saved = store.save_personal_stand_in(7, "mac", settings).unwrap();
        assert_eq!(
            saved["roles"][0]["connections"][0]["providerOwned"],
            json!({"objects":[42]})
        );
        assert_eq!(
            saved["roles"][0]["connections"][0]["collectionKey"],
            "selected:v1"
        );
        for invalid in [
            Value::Null,
            json!(7),
            json!(""),
            json!(" "),
            json!(" padded "),
            json!("x".repeat(257)),
        ] {
            let mut changed = saved.clone();
            changed["roles"][0]["connections"][0]["collectionKey"] = invalid;
            assert!(store.save_personal_stand_in(7, "mac", changed).is_err());
        }
        for invalid in [Value::Null, json!(7), json!(" "), json!("x".repeat(4097))] {
            let mut changed = saved.clone();
            changed["roles"][0]["connections"][0]["configurationSummary"] = invalid;
            assert!(store.save_personal_stand_in(7, "mac", changed).is_err());
        }
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), saved);
    }

    #[test]
    fn git_connection_save_preflight_never_commits_the_draft() {
        let root = tempfile::tempdir().unwrap();
        let store = LocalTaskStore::open(root.path().join("tasks.sqlite")).unwrap();
        let original = store.personal_stand_in(7, "mac").unwrap();
        let mut draft = original.clone();
        draft["primary"] =
            json!({"enabled":false,"prompt":"","preferences":"Draft only","connections":[]});
        store
            .validate_personal_stand_in_settings(7, "mac", draft.clone())
            .unwrap();
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), original);
        let saved = store
            .save_personal_stand_in(7, "mac", draft.clone())
            .unwrap();
        assert!(matches!(
            store.validate_personal_stand_in_settings(7, "mac", draft),
            Err(TaskRuntimeError::VersionConflict)
        ));
        assert_eq!(store.personal_stand_in(7, "mac").unwrap(), saved);
    }
    #[test]
    fn git_takeover_resets_collection_stamp_but_ordinary_saves_preserve_it() {
        let previous = json!({"enabled":true,"connections":[{"providerId":"@wegent/dsh-connection-git/github","profile":"account","id":"repo","kind":"repository","subscriptionId":"receiver","generation":"old","enabledAfter":"2026-01-01T00:00:00Z"}]});
        let mut unchanged = previous.clone();
        stamp_stand_in_connections(&mut unchanged, &previous);
        assert_eq!(
            unchanged["connections"][0]["enabledAfter"],
            previous["connections"][0]["enabledAfter"]
        );
        let mut takeover = previous.clone();
        takeover["connections"][0]["generation"] = json!("new");
        stamp_stand_in_connections(&mut takeover, &previous);
        assert_ne!(
            takeover["connections"][0]["enabledAfter"],
            previous["connections"][0]["enabledAfter"]
        );
    }
    #[test]
    fn email_connections_accept_explicit_confirmation_or_continuous_authorization() {
        let mut role = json!({"connections":[{"providerId":EMAIL_PROVIDER,"profile":"account","kind":"inbox","id":"INBOX","name":"Mailbox","policy":{"automatic":true,"askBeforeAct":true}}]});
        assert!(validate_connections(&role).is_ok());
        role["connections"][0]["policy"]["askBeforeAct"] = json!(false);
        assert!(validate_connections(&role).is_ok());
        for invalid in [Value::Null, json!("false"), json!(0)] {
            role["connections"][0]["policy"]["askBeforeAct"] = invalid;
            assert!(validate_connections(&role).is_err());
        }
        role["connections"][0]["policy"] = json!({"automatic":true});
        assert!(validate_connections(&role).is_err());
        role["connections"][0]["policy"] = json!({"automatic":"true","askBeforeAct":false});
        assert!(validate_connections(&role).is_err());
    }
    #[test]
    fn git_sources_cannot_disable_native_external_write_confirmation() {
        for provider in [
            "@wegent/dsh-connection-git/github",
            "@wegent/dsh-connection-git/gitlab",
        ] {
            let mut role = json!({"connections":[{"providerId":provider,"profile":"account","kind":"personal","id":"personal","name":"Personal events","policy":{"automatic":true,"askBeforeAct":true}}]});
            assert!(validate_connections(&role).is_ok());
            role["connections"][0]["policy"]["askBeforeAct"] = json!(false);
            assert!(validate_connections(&role).is_err());
        }
    }
}
