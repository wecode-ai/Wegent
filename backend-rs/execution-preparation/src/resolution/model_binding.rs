// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    EntityResolvers, KindRow, ModelResolutionError, Mysql, MysqlResult, MysqlService, NamedKindRow,
    Redis, Value, bind_model_pointer, check_model_override, find_visible_model,
};

pub(super) async fn find_model_with_namespace<R: Redis>(
    mysql: &impl Mysql,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    name: &str,
    enforce_public_whitelist: bool,
) -> MysqlResult<Option<KindRow>> {
    find_visible_model(
        mysql,
        resolvers,
        redis,
        user_id,
        name,
        super::Visibility::Request {
            enforce_public_whitelist,
        },
        None,
    )
    .await
}

#[derive(Clone, Copy)]
pub struct RecordedModel<'a> {
    pub name: &'a str,
    pub namespace: Option<&'a str>,
    pub owner_id: Option<i64>,
}

pub struct FixedCloudBinding<'a> {
    pub name: &'a str,
    namespace: &'a str,
    owner_id: i64,
}

/// Only a complete fixed cloud identity can supply an ordinary request default.
/// Never turn a partial policy into a name lookup.
pub fn fixed_cloud_binding(spec: &Value) -> Option<FixedCloudBinding<'_>> {
    let policy = &spec["model_policy"];
    let model = &policy["model"];
    let cloud = &model["cloud_model"];
    if !spec["modelRef"].is_null()
        || spec["agent_config"]["bind_model"]
            .as_str()
            .is_some_and(|name| !name.trim().is_empty())
        || policy["mode"] != "fixed"
        || model["source"] != "cloud"
        || !matches!(model["runtime"].as_str(), Some("codex" | "claude_code"))
        || !matches!(
            spec["execution_policy"]["mode"].as_str(),
            Some("fixed" | "project_pool" | "user_select")
        )
    {
        return None;
    }
    if model["provider"].as_str()?.trim().is_empty()
        || model["model_id"].as_str()?.trim().is_empty()
        || (spec["execution_policy"]["mode"] == "fixed"
            && spec["execution_policy"]["environment_id"]
                .as_str()?
                .trim()
                .is_empty())
    {
        return None;
    }
    let name = cloud["name"].as_str()?.trim();
    let namespace = cloud["namespace"].as_str()?.trim();
    let owner = cloud["resource_user_id"].as_i64()?;
    let kind = match (owner, namespace) {
        (0, "default") => "public",
        (1.., "default") => "user",
        (1.., _) => "group",
        _ => return None,
    };
    if name.is_empty() || namespace.is_empty() || cloud["type"] != kind {
        return None;
    }
    Some(FixedCloudBinding {
        name,
        namespace,
        owner_id: owner,
    })
}

pub fn request_model_name(spec: &Value, force: bool, explicit: Option<&str>) -> Option<String> {
    super::resolve_model_name(spec, force, explicit)
        .or_else(|| fixed_cloud_binding(spec).map(|binding| binding.name.to_owned()))
}

impl FixedCloudBinding<'_> {
    /// Exact identity for sharing an authorized snapshot within one caller's request.
    pub fn resource_key(&self) -> (i64, String, String) {
        (
            self.owner_id,
            self.namespace.to_owned(),
            self.name.to_owned(),
        )
    }

    async fn resolve<R: Redis>(
        &self,
        mysql: &MysqlService,
        resolvers: &EntityResolvers<R>,
        redis: Option<&R>,
        user_id: i64,
    ) -> MysqlResult<Option<KindRow>> {
        let row: Option<KindRow> = mysql.fetch_optional(format!(
            "SELECT {} FROM kinds WHERE kinds.kind='Model' AND kinds.name=? AND kinds.namespace=? AND kinds.user_id=? AND kinds.is_active IS true LIMIT 1",
            super::KIND_COLUMNS), (self.name, self.namespace, self.owner_id)).await?;
        let Some(row) = row else { return Ok(None) };
        let spec = &row.json.0["spec"];
        if row.name != self.name
            || row.namespace != self.namespace
            || spec["isWeworkAvailable"] != true
            || crate::model_selection::model_category(Some(spec)) != "llm"
            || bind_model_pointer(&row).is_some()
        {
            return Ok(None);
        }
        let allowed = if self.owner_id == 0 {
            let user = match crate::subscription::session_name(user_id) {
                Some(name) => Some(name),
                None => super::scan_model::user_name(mysql, user_id).await?,
            };
            wegent_access::public_models::allowed_for_user_name(
                &row.json.0.clone().into(),
                user.as_deref(),
            )
        } else if self.namespace == "default" && self.owner_id == user_id {
            true
        } else {
            self.shared_with(mysql, resolvers, redis, user_id, row.id)
                .await?
        };
        Ok(allowed.then_some(row))
    }

    // Restrict grant and group checks to this exact resource, even when a
    // personal or shared model shadows a public model of the same name.
    async fn shared_with<R: Redis>(
        &self,
        mysql: &MysqlService,
        resolvers: &EntityResolvers<R>,
        redis: Option<&R>,
        user_id: i64,
        id: i64,
    ) -> MysqlResult<bool> {
        let direct: Option<(i64,)> = mysql.fetch_optional(
            "SELECT resource_id FROM resource_members WHERE resource_type='Model' AND resource_id=? AND status='approved' AND entity_type='user' AND entity_id=? LIMIT 1",
            (id, user_id.to_string())).await?;
        if direct.is_some() {
            return Ok(true);
        }
        let rows: Vec<(String,)> = mysql.fetch_all(
            "SELECT name FROM namespace WHERE name=? AND name!='default' AND is_active IS true
             UNION SELECT n.name FROM resource_members r JOIN namespace n ON n.id=CAST(r.entity_id AS UNSIGNED) AND r.entity_id=CAST(n.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
             WHERE r.resource_type='Model' AND r.resource_id=? AND r.status='approved' AND r.entity_type='namespace' AND n.is_active IS true",
            (self.namespace, id)).await?;
        if rows.is_empty() {
            return Ok(false);
        }
        let names = rows.into_iter().map(|(name,)| name).collect::<Vec<_>>();
        let allowed = super::scan_model::authorized_model_namespaces(
            mysql, resolvers, redis, user_id, &names,
        )
        .await?;
        Ok(!allowed.is_empty())
    }
}

/// Recheck visibility while selecting the provider already recorded by a job.
pub async fn resolve_recorded_model<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    recorded: RecordedModel<'_>,
) -> MysqlResult<Option<KindRow>> {
    find_visible_model(
        mysql,
        resolvers,
        redis,
        user_id,
        recorded.name,
        super::Visibility::Request {
            enforce_public_whitelist: true,
        },
        Some(recorded),
    )
    .await
}

pub(super) fn first_visible_model(
    rows: Vec<NamedKindRow>,
    name: &str,
    recorded: Option<RecordedModel<'_>>,
) -> Option<KindRow> {
    rows.into_iter()
        .find(|row| {
            row.requested_name == name
                && recorded.is_none_or(|recorded| {
                    row.kind.name == recorded.name
                        && recorded
                            .namespace
                            .is_none_or(|namespace| row.kind.namespace == namespace)
                        && recorded
                            .owner_id
                            .is_none_or(|owner_id| row.kind.user_id == owner_id)
                })
        })
        .map(|row| row.kind)
}

/// `_resolve_model_for_bot` with a task-level `override_model_name`
/// (`model_resolver.py:461-566`).
///
/// Before the executing resolution, an override runs
/// `_resolve_allowed_model_names` (`model_resolver.py:534-545`): it reads each
/// bound Model's metadata through `_find_model_with_namespace` to discover a
/// `modelConfig.allowed_models` whitelist, and rejects an override the bot does
/// not allow. The probe is a full resolution chain, so an override request
/// issues twice as many Model reads as a plain one.
#[allow(clippy::too_many_arguments)]
pub async fn resolve_model_for_bot_with_override<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    name: &str,
    bot_spec: &Value,
    bot_name: &str,
    override_model_name: Option<&str>,
) -> Result<Option<KindRow>, ModelResolutionError> {
    check_model_override(
        mysql,
        resolvers,
        redis,
        user_id,
        bot_spec,
        bot_name,
        override_model_name,
    )
    .await?;
    if override_model_name.is_none_or(str::is_empty)
        && let Some(binding) = fixed_cloud_binding(bot_spec)
    {
        return Ok(binding.resolve(mysql, resolvers, redis, user_id).await?);
    }
    resolve_execution_model(mysql, resolvers, redis, user_id, name).await
}

/// Resolve a selected model and its bindings with the caller's ordinary visibility.
pub async fn resolve_execution_model<R: Redis>(
    mysql: &impl Mysql,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    name: &str,
) -> Result<Option<KindRow>, ModelResolutionError> {
    follow_model_bindings(name, |name| async move {
        find_model_with_namespace(mysql, resolvers, redis, user_id, &name, true).await
    })
    .await
}

pub(super) async fn follow_model_bindings<F>(
    name: &str,
    mut lookup: impl FnMut(String) -> F,
) -> Result<Option<KindRow>, ModelResolutionError>
where
    F: std::future::Future<Output = MysqlResult<Option<KindRow>>>,
{
    // Match the Python resolver's depth limit and resolve every hop with the
    // same caller's model visibility checks as the initial model.
    const MAX_BIND_MODEL_DEPTH: usize = 5;
    let mut visited = std::collections::HashSet::new();
    let mut model = lookup(name.to_owned()).await?;
    while let Some(current) = model.as_ref() {
        let Some(target) = bind_model_pointer(current) else {
            break;
        };
        if visited.len() >= MAX_BIND_MODEL_DEPTH || !visited.insert(target.to_owned()) {
            return Err(ModelResolutionError::Invalid(format!(
                "Model bind_model pointer chain is too deep or cyclic while resolving '{target}'"
            )));
        }
        let Some(next) = lookup(target.to_owned()).await? else {
            return Err(ModelResolutionError::Invalid(format!(
                "Model '{}' binds to model '{target}', which was not found",
                current.name
            )));
        };
        model = Some(next);
    }
    Ok(model)
}

#[test]
fn request_defaults_to_an_exact_fixed_cloud_model_only() {
    use serde_json::json;
    let mut spec = json!({"execution_policy":{"mode":"user_select"},
        "model_policy":{"mode":"fixed","model":{"source":"cloud","runtime":"codex","provider":"openai","model_id":"m",
        "cloud_model":{"type":"group","namespace":"team","name":"chosen","resource_user_id":42}}}});
    let binding = fixed_cloud_binding(&spec).unwrap();
    assert_eq!((binding.namespace, binding.owner_id), ("team", 42));
    assert_eq!(
        request_model_name(&spec, false, None).as_deref(),
        Some("chosen")
    );
    assert_eq!(
        request_model_name(&spec, false, Some("other")).as_deref(),
        Some("other")
    );
    spec["modelRef"] = json!({"name":"legacy"});
    assert_eq!(
        request_model_name(&spec, false, None).as_deref(),
        Some("legacy")
    );
    assert!(fixed_cloud_binding(&spec).is_none());
    spec["modelRef"] = Value::Null;
    spec["model_policy"]["model"]["cloud_model"]["resource_user_id"] = Value::Null;
    assert!(request_model_name(&spec, false, None).is_none());
    spec["model_policy"] = json!({"mode":"user_select"});
    assert!(request_model_name(&spec, false, None).is_none());
}
