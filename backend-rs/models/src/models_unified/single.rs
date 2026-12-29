// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Single-model resolution for `GET /api/models/unified/{model_name}`, ported
//! from `ModelAggregationService.resolve_model` and
//! `get_model_by_name_and_type` (`app/services/model_aggregation_service.py`).
//!
//! The public route uses `security.get_current_user` for authenticated model reads.
use brz_mysql::Mysql;
use serde_json::{Map as JsonMap, Value as Json};

use super::aggregation::{
    get_user_groups, list_referenced_capabilities_by_namespace, public_model_for_single_read,
};
use super::models::{
    MODEL_TYPE_GROUP, MODEL_TYPE_PUBLIC, MODEL_TYPE_RUNTIME, MODEL_TYPE_USER, UnifiedModel,
    extract_model_info,
};
use super::mysql::{KindRow, SourceKindRow, UserRow};
use crate::http_compat::FastApiError;
use crate::permissions::EntityResolvers;

/// `PublicModelService.get_model_by_name` (`include_hidden=True`): the active
/// public Model with the exact resource identity, first row only.
fn public_model_query(name: &str) -> String {
    let columns = wegent_resource_store::kind_rows::KIND_COLUMNS;
    let name = wegent_identity::auth::quote_literal(name);
    format!(
        "SELECT {columns} \nFROM kinds \nWHERE kinds.user_id = 0 AND kinds.kind = 'Model' AND kinds.namespace = 'default' AND kinds.name = {name} AND kinds.is_active = true \n LIMIT 1"
    )
}

/// `KindBaseService.get_resource` for a personal Model: `_build_filters` adds
/// the owner filter for the `default` namespace and `.first()` renders
/// `LIMIT 1`.
const PERSONAL_MODEL_BY_NAME_SQL: &str = "SELECT id, user_id, kind, name, namespace, json, \
     is_active, created_at, updated_at FROM kinds WHERE kind = 'Model' \
     AND namespace = 'default' AND is_active = true AND user_id = ? AND name = ? LIMIT 1";

/// `runtime_codex_model` constants.
const CODEX_RUNTIME: &str = "codex";
const CODEX_RUNTIME_MODEL_NAME: &str = "codex-gpt-5.5";
const CODEX_RUNTIME_MODEL_DISPLAY_NAME: &str = "GPT-5.5 (Codex)";
const CODEX_RUNTIME_MODEL_PROVIDER: &str = "openai";
const CODEX_RUNTIME_MODEL_ID: &str = "gpt-5.5";
const CODEX_RUNTIME_MODEL_PROTOCOL: &str = "openai-responses";
const CODEX_RUNTIME_MODEL_API_FORMAT: &str = "responses";
const CODEX_RUNTIME_MODEL_GROUP: &str = "Codex";
const CODEX_RUNTIME_MODEL_SUB_GROUP: &str = "Personal";

/// The `source` client-origin value that applies Wework availability.
const CLIENT_ORIGIN_WEWORK: &str = "wework";

/// `ModelType` (`app/services/model_aggregation_service.py`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ModelType {
    Public,
    User,
    Group,
    Runtime,
}

impl ModelType {
    /// `ModelType(model_type)`: an unknown value is the source `ValueError`.
    fn parse(value: &str) -> Option<Self> {
        match value {
            "public" => Some(Self::Public),
            "user" => Some(Self::User),
            "group" => Some(Self::Group),
            "runtime" => Some(Self::Runtime),
            _ => None,
        }
    }

    /// `UnifiedModel.type`.
    fn as_str(self) -> &'static str {
        match self {
            Self::Public => MODEL_TYPE_PUBLIC,
            Self::User => MODEL_TYPE_USER,
            Self::Group => MODEL_TYPE_GROUP,
            Self::Runtime => MODEL_TYPE_RUNTIME,
        }
    }
}

/// Query parameters of `GET /api/models/unified/{model_name}`.
#[derive(Debug, Default, Clone)]
pub(crate) struct SingleModelQuery {
    pub model_type: Option<String>,
    pub client_origin: Option<String>,
    pub model_category_type: Option<String>,
}

/// `resolve_model`: an explicit type hint selects one branch; otherwise the
/// source tries the caller's own Models before public Models. The runtime-only
/// model is reachable only through an explicit `model_type=runtime`.
pub(crate) async fn resolve_model<M, R: brz_redis::Redis>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user: &UserRow,
    name: &str,
    query: &SingleModelQuery,
) -> Result<Option<UnifiedModel>, FastApiError>
where
    M: Mysql + Sync,
{
    if let Some(model_type) = query.model_type.as_deref() {
        match ModelType::parse(model_type) {
            Some(parsed) => {
                return get_model_by_name_and_type(
                    mysql, redis, resolvers, user, name, parsed, query,
                )
                .await;
            }
            None => tracing::warn!(model_type, "invalid model type"),
        }
    }
    if let Some(model) =
        get_model_by_name_and_type(mysql, redis, resolvers, user, name, ModelType::User, query)
            .await?
    {
        return Ok(Some(model));
    }
    get_model_by_name_and_type(
        mysql,
        redis,
        resolvers,
        user,
        name,
        ModelType::Public,
        query,
    )
    .await
}

/// `get_model_by_name_and_type`: resolve one model from the requested source.
async fn get_model_by_name_and_type<M, R: brz_redis::Redis>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user: &UserRow,
    name: &str,
    model_type: ModelType,
    query: &SingleModelQuery,
) -> Result<Option<UnifiedModel>, FastApiError>
where
    M: Mysql + Sync,
{
    match model_type {
        ModelType::User => user_model(mysql, user, name, query).await,
        ModelType::Group => group_model(mysql, redis, resolvers, user, name, query).await,
        ModelType::Public => public_model(mysql, user, name, query).await,
        ModelType::Runtime => runtime_model(mysql, user, name).await,
    }
}

/// USER branch: the caller's private Model, then a Model referenced into the
/// caller's personal namespace; both keep the same projection.
async fn user_model<M>(
    mysql: &M,
    user: &UserRow,
    name: &str,
    query: &SingleModelQuery,
) -> Result<Option<UnifiedModel>, FastApiError>
where
    M: Mysql + Sync,
{
    let resource = match personal_model(mysql, user.id, name).await? {
        Some(resource) => Some(resource),
        None => referenced_model_in_namespace(mysql, user.id, "default", name).await?,
    };
    let Some(resource) = resource else {
        return Ok(None);
    };
    let info = extract_model_info(&resource.json.0);
    if unavailable_for_client(&info, query) {
        return Ok(None);
    }
    Ok(Some(UnifiedModel {
        name: resource.name,
        model_type: ModelType::User.as_str(),
        display_name: info.display_name,
        provider: info.provider,
        model_id: info.model_id,
        config: info.config,
        is_active: resource.is_active,
        namespace: "default".to_string(),
        // The source passes no `model_category_type` for this branch, so it
        // keeps `UnifiedModel`'s `llm` default.
        model_category_type: "llm".to_string(),
        is_advanced: false,
        model_group: info.model_group,
        model_sub_group: info.model_sub_group,
        context_window: info.context_window,
        max_output_tokens: info.max_output_tokens,
        cost_index: info.cost_index,
        capability: info.capability,
        model_capabilities: info.model_capabilities.map(Into::into),
        resource_id: None,
        resource_user_id: Some(i64::from(resource.user_id)),
        created_at: format_timestamp(resource.created_at),
        updated_at: format_timestamp(resource.updated_at),
        is_reference: false,
    }))
}

/// GROUP branch: the first referenced Model in the caller's group namespaces,
/// ordered by `(namespace, Kind.id)`, that passes the client filters.
async fn group_model<M, R: brz_redis::Redis>(
    mysql: &M,
    redis: Option<&R>,
    resolvers: &EntityResolvers<R>,
    user: &UserRow,
    name: &str,
    query: &SingleModelQuery,
) -> Result<Option<UnifiedModel>, FastApiError>
where
    M: Mysql + Sync,
{
    let groups = get_user_groups(mysql, redis, resolvers, user.id)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "unified model group membership read failed");
            FastApiError::unhandled()
        })?;
    if groups.is_empty() {
        return Ok(None);
    }
    let mut by_namespace =
        list_referenced_capabilities_by_namespace(mysql, "Model", user.id, &groups)
            .await
            .map_err(|error| {
                tracing::error!(error = %error, "unified model referenced read failed");
                FastApiError::unhandled()
            })?;

    let mut candidates: Vec<(String, KindRow)> = Vec::new();
    for namespace in &groups {
        let Some(rows) = by_namespace.remove(namespace) else {
            continue;
        };
        for row in rows {
            if row.name == name {
                candidates.push((namespace.clone(), row));
            }
        }
    }
    candidates.sort_by(|(left_namespace, left), (right_namespace, right)| {
        left_namespace
            .cmp(right_namespace)
            .then_with(|| left.id.cmp(&right.id))
    });

    for (namespace, resource) in candidates {
        let info = extract_model_info(&resource.json.0);
        if unavailable_for_client(&info, query) {
            continue;
        }
        return Ok(Some(UnifiedModel {
            name: resource.name,
            model_type: ModelType::Group.as_str(),
            display_name: info.display_name,
            provider: info.provider,
            model_id: info.model_id,
            config: info.config,
            is_active: resource.is_active,
            namespace,
            model_category_type: info.model_category_type,
            is_advanced: false,
            model_group: None,
            model_sub_group: None,
            context_window: None,
            max_output_tokens: None,
            cost_index: None,
            capability: info.capability,
            model_capabilities: None,
            resource_id: None,
            resource_user_id: Some(i64::from(resource.user_id)),
            created_at: None,
            updated_at: format_timestamp(resource.updated_at),
            is_reference: false,
        }));
    }
    Ok(None)
}

/// PUBLIC branch: the active public Model, its `allowedUsers` gate, then the
/// Wework availability and category filters.
async fn public_model<M>(
    mysql: &M,
    user: &UserRow,
    name: &str,
    query: &SingleModelQuery,
) -> Result<Option<UnifiedModel>, FastApiError>
where
    M: Mysql + Sync,
{
    let Some(resource) = public_model_by_name(mysql, name).await? else {
        return Ok(None);
    };
    let model_json = brz_json::OpaqueJson::from(resource.json.0.clone());
    if !wegent_access::public_models::allowed_for_user_name(
        &model_json,
        Some(user.user_name.as_str()),
    ) {
        return Err(FastApiError::forbidden(format!(
            "Model '{name}' is restricted to whitelisted users"
        )));
    }
    Ok(public_model_for_single_read(
        &resource,
        query.client_origin.as_deref(),
        query.model_category_type.as_deref(),
    ))
}

/// RUNTIME branch: the runtime-only Codex model when the caller enabled their
/// own Codex runtime.
async fn runtime_model<M>(
    mysql: &M,
    user: &UserRow,
    name: &str,
) -> Result<Option<UnifiedModel>, FastApiError>
where
    M: Mysql + Sync,
{
    if name != CODEX_RUNTIME_MODEL_NAME {
        return Ok(None);
    }
    let status = wegent_backend_users::users_runtime_configs::get_execution_config(
        mysql,
        i64::from(user.id),
        user.preferences.as_deref().unwrap_or_default(),
        CODEX_RUNTIME,
    )
    .await?;
    if !(status.configured && status.use_user_config) {
        return Ok(None);
    }
    Ok(Some(UnifiedModel {
        name: CODEX_RUNTIME_MODEL_NAME.to_string(),
        model_type: ModelType::Runtime.as_str(),
        display_name: Some(CODEX_RUNTIME_MODEL_DISPLAY_NAME.to_string()),
        provider: Some(CODEX_RUNTIME_MODEL_PROVIDER.to_string()),
        model_id: Some(CODEX_RUNTIME_MODEL_ID.to_string()),
        config: codex_runtime_config(),
        is_active: true,
        namespace: "default".to_string(),
        model_category_type: "llm".to_string(),
        is_advanced: false,
        model_group: Some(CODEX_RUNTIME_MODEL_GROUP.to_string()),
        model_sub_group: Some(CODEX_RUNTIME_MODEL_SUB_GROUP.to_string()),
        context_window: None,
        max_output_tokens: None,
        cost_index: None,
        capability: None,
        model_capabilities: None,
        resource_id: None,
        resource_user_id: None,
        created_at: None,
        updated_at: None,
        is_reference: false,
    }))
}

/// `build_codex_runtime_model_config`.
fn codex_runtime_config() -> JsonMap<String, Json> {
    match serde_json::json!({
        "protocol": CODEX_RUNTIME_MODEL_PROTOCOL,
        "apiFormat": CODEX_RUNTIME_MODEL_API_FORMAT,
        "ui": {
            "family": "gpt",
            "modelLabel": "GPT-5.5",
            "controls": ["speed"],
            "sortOrder": 10,
        },
    }) {
        Json::Object(map) => map,
        _ => JsonMap::new(),
    }
}

/// The shared Wework availability and category filters of the USER and GROUP
/// branches.
fn unavailable_for_client(info: &super::models::ModelInfo, query: &SingleModelQuery) -> bool {
    (query.client_origin.as_deref() == Some(CLIENT_ORIGIN_WEWORK) && !info.is_wework_available)
        || query
            .model_category_type
            .as_deref()
            .is_some_and(|category| info.model_category_type != category)
}

/// `public_model_service.get_model_by_name(..., include_hidden=True)`.
async fn public_model_by_name<M>(mysql: &M, name: &str) -> Result<Option<KindRow>, FastApiError>
where
    M: Mysql + Sync,
{
    mysql
        .fetch_optional::<_, _, SourceKindRow>(public_model_query(name), ())
        .await
        .map(|row| row.map(SourceKindRow::into_kind_row))
        .map_err(database_error)
}

/// `kind_service.get_resource(user_id, "Model", "default", name)`.
async fn personal_model<M>(
    mysql: &M,
    user_id: i32,
    name: &str,
) -> Result<Option<KindRow>, FastApiError>
where
    M: Mysql + Sync,
{
    mysql
        .fetch_optional(PERSONAL_MODEL_BY_NAME_SQL, (user_id, name))
        .await
        .map_err(database_error)
}

/// `get_referenced_capability(kind="Model", ...)`: the first approved
/// referenced Model whose target-visible name matches.
async fn referenced_model_in_namespace<M>(
    mysql: &M,
    user_id: i32,
    namespace: &str,
    name: &str,
) -> Result<Option<KindRow>, FastApiError>
where
    M: Mysql + Sync,
{
    let mut by_namespace = list_referenced_capabilities_by_namespace(
        mysql,
        "Model",
        user_id,
        &[namespace.to_string()],
    )
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "unified model referenced read failed");
        FastApiError::unhandled()
    })?;
    Ok(by_namespace
        .remove(namespace)
        .unwrap_or_default()
        .into_iter()
        .find(|row| row.name == name))
}

/// `datetime` serialization: FastAPI's `jsonable_encoder` renders the naive
/// database time as `isoformat()` seconds.
fn format_timestamp(value: chrono::NaiveDateTime) -> Option<String> {
    Some(value.format("%Y-%m-%dT%H:%M:%S").to_string())
}

fn database_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(error = %error, "unified model read failed");
    FastApiError::unhandled()
}

#[cfg(test)]
mod single_model_contracts {
    use super::*;
    use serde_json::json;

    fn timestamp() -> chrono::NaiveDateTime {
        chrono::NaiveDateTime::parse_from_str("2026-01-02 03:04:05", "%Y-%m-%d %H:%M:%S")
            .expect("timestamp")
    }

    fn public_row(document: Json) -> KindRow {
        KindRow {
            id: 7,
            user_id: 0,
            kind: "Model".to_string(),
            name: "model-x".to_string(),
            namespace: "default".to_string(),
            json: brz_mysql::Json(document),
            is_active: true,
            created_at: timestamp(),
            updated_at: timestamp(),
        }
    }

    fn public_document(is_wework_available: bool) -> Json {
        json!({
            "kind": "Model",
            "apiVersion": "agent.wecode.io/v1",
            "metadata": {"name": "model-x", "namespace": "default", "displayName": "Model X"},
            "spec": {
                "modelConfig": {
                    "env": {"model": "openai", "model_id": "m-1", "api_key": "secret"},
                    "context_window": 4096,
                },
                "protocol": "openai-responses",
                "isWeworkAvailable": is_wework_available,
                "modelCapabilities": {"supportsImage": true},
            },
        })
    }

    /// `PublicModelService.get_model_by_name`: the exact resource identity,
    /// active only, first row.
    #[tokio::test]
    async fn public_single_lookup_matches_source_statement() {
        let mysql = crate::sql_test_support::KindQueryCapture::default();
        assert!(
            public_model_by_name(&mysql, "model-x")
                .await
                .unwrap()
                .is_none()
        );
        let queries = mysql.queries();
        assert_eq!(queries.len(), 1);
        assert_eq!(
            queries[0].sql,
            format!(
                "SELECT {} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = 'Model' AND kinds.namespace = 'default' AND kinds.name = 'model-x' AND kinds.is_active = true LIMIT 1",
                wegent_resource_store::kind_rows::KIND_COLUMNS
            )
        );
        assert_eq!(queries[0].args, 0);
        assert!(super::public_model_query("model'中文").contains("model\\'中文"));
    }

    /// The single-model public projection is `to_full_dict`: `id`/`listingId`
    /// stay null, `resourceUserId` is 0, `isActive` is always present, and
    /// `env` never reaches the response while `modelCapabilities` survives.
    #[test]
    fn public_single_projection_matches_to_full_dict() {
        let row = public_row(public_document(true));
        let model = public_model_for_single_read(&row, Some("wework"), Some("llm"))
            .expect("the wework-available model resolves");
        let body = serde_json::to_value(model.into_response(true)).expect("response serializes");

        assert_eq!(body["id"], json!(null));
        assert_eq!(body["type"], json!("public"));
        assert_eq!(body["namespace"], json!("default"));
        assert_eq!(body["isReference"], json!(false));
        assert_eq!(body["listingId"], json!(null));
        assert_eq!(body["resourceUserId"], json!(0));
        assert_eq!(body["isActive"], json!(true));
        assert_eq!(body["created_at"], json!("2026-01-02T03:04:05"));
        assert_eq!(body["runtime"]["family"], json!("openai.openai-responses"));
        assert!(body["config"].get("env").is_none());
        assert_eq!(
            body["config"]["modelCapabilities"],
            json!({"supportsImage": true})
        );

        // `to_full_dict` emits every `UnifiedModel` field plus `isActive`.
        let mut keys: Vec<&str> = body
            .as_object()
            .expect("response is an object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "capability",
                "config",
                "contextWindow",
                "costIndex",
                "created_at",
                "displayName",
                "id",
                "isActive",
                "isAdvanced",
                "isReference",
                "listingId",
                "maxOutputTokens",
                "modelCapabilities",
                "modelCategoryType",
                "modelGroup",
                "modelId",
                "modelSubGroup",
                "name",
                "namespace",
                "provider",
                "resourceUserId",
                "runtime",
                "type",
                "updated_at",
            ]
        );
    }

    /// The recorded contract keeps the list endpoint's Wework availability and
    /// category filters on a direct single-model read.
    #[test]
    fn public_single_read_keeps_the_client_filters() {
        let unavailable = public_row(public_document(false));
        assert!(
            public_model_for_single_read(&unavailable, Some("wework"), Some("llm")).is_none(),
            "a model not marked available for Wework is hidden from that client"
        );
        assert!(
            public_model_for_single_read(&unavailable, None, Some("llm")).is_some(),
            "another client has no Wework filter"
        );

        let available = public_row(public_document(true));
        assert!(
            public_model_for_single_read(&available, None, Some("video")).is_none(),
            "a required category must match"
        );
    }
}
