// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `app/services/runner_cloud_models.py`: authorize a cloud model reference
//! persisted in an execution route.
//!
//! The queue annotation lives in `wegent-project-coordination`, which owns the
//! runner-routing reads but not the model catalog, the public-model whitelist,
//! or the LLM proxy protocol. This adapter binds those services to the
//! coordination crate's [`wegent_project_coordination::RunnerCloudModels`]
//! interface, so the annotation performs the same call graph as the source
//! without duplicating the model services.

use crate::permissions::ResourceLookup;
use serde_json::Value;
use wegent_identity::user_reader::USER_BY_ID_REFRESH_QUERY;
use wegent_project_coordination::CloudModelDenial;

/// One persisted [`CloudModelReference`](backend/app/schemas/runner_routing.py).
struct CloudModelReference {
    name: String,
    model_type: String,
    namespace: String,
    resource_user_id: i64,
}

impl CloudModelReference {
    /// `ModelIdentity.cloud_model`; an absent or malformed reference denies.
    fn parse(model: &Value) -> Option<Self> {
        let cloud = model.get("cloud_model")?.as_object()?;
        Some(Self {
            name: cloud.get("name")?.as_str()?.to_string(),
            model_type: cloud.get("type")?.as_str()?.to_string(),
            namespace: cloud.get("namespace")?.as_str()?.to_string(),
            resource_user_id: cloud.get("resource_user_id")?.as_i64()?,
        })
    }
}

pub(crate) struct RunnerCloudModels {
    queue_scan: bool,
    mysql: brz_mysql::MysqlService,
    redis: Option<brz_redis::RedisService>,
    resolvers: crate::permissions::EntityResolvers,
}

impl wegent_teams::BotPolicyValidator for RunnerCloudModels {
    fn validate<'a>(
        &'a self,
        user: &'a wegent_identity::auth::UserRow,
        spec: &'a mut Value,
        runtime: &'a str,
    ) -> wegent_teams::PolicyCheck<'a> {
        Box::pin(
            wegent_project_coordination::cloud_projects::validate_bot_policies(
                &self.mysql,
                self,
                user,
                spec,
                runtime,
            ),
        )
    }
}

impl RunnerCloudModels {
    pub(crate) fn new(lookup: ResourceLookup<'_>) -> Self {
        Self {
            queue_scan: false,
            mysql: lookup.mysql.clone(),
            redis: lookup.redis.cloned(),
            resolvers: lookup.entity_resolvers.clone(),
        }
    }

    pub(crate) async fn model_choices(
        &self,
        mysql: &wegent_project_coordination::loop_item_executions::TransactionView<'_>,
        user: &wegent_identity::auth::UserRow,
    ) -> Result<Vec<Value>, crate::http_compat::FastApiError> {
        let query = crate::models_unified::models::UnifiedQuery {
            shell_type: None,
            include_config: false,
            scope: "all".into(),
            group_name: None,
            model_category_type: Some("llm".into()),
            client_origin: Some("wework".into()),
        };
        let models = crate::models_unified::aggregation::list_available_model_resources_for_user(
            mysql,
            self.redis.as_ref(),
            &self.resolvers,
            user.id,
            &user.user_name,
            &query,
        )
        .await
        .map_err(|error| {
            tracing::error!(%error,"runner selection model catalog lookup failed");
            crate::http_compat::FastApiError::unhandled()
        })?;
        models
            .into_iter()
            .filter(|(m, _)| m.is_active && matches!(m.model_type, "public" | "user" | "group"))
            .map(|(model, _)| {
                let mut entry = serde_json::to_value(model.into_response(false))
                    .map_err(|_| crate::http_compat::FastApiError::unhandled())?;
                restrict_configuration(&mut entry);
                Ok(entry)
            })
            .collect::<Result<_, crate::http_compat::FastApiError>>()
    }
    pub(crate) fn for_scan(lookup: ResourceLookup<'_>) -> Self {
        Self {
            queue_scan: true,
            ..Self::new(lookup)
        }
    }

    /// `db.get(User, user_id)`: the labeled `users_<column>` entity read with
    /// the key inlined as the Source's text `COM_QUERY`.
    async fn user(
        &self,
        user_id: i32,
    ) -> Result<Option<wegent_identity::auth::UserRow>, CloudModelDenial> {
        let statement = USER_BY_ID_REFRESH_QUERY.replacen('?', &user_id.to_string(), 1);
        self.mysql
            .fetch_optional::<_, _, wegent_identity::auth::UserRow>(statement, ())
            .await
            .map_err(|error| CloudModelDenial::Internal(error.to_string()))
    }
}

#[async_trait::async_trait]
impl wegent_project_coordination::RunnerCloudModels for RunnerCloudModels {
    async fn selection_options(
        &self,
        mysql: &wegent_project_coordination::loop_item_executions::TransactionView<'_>,
        user: &wegent_identity::auth::UserRow,
        devices: &[i64],
        authorized: &std::collections::HashSet<i64>,
    ) -> Result<(Vec<Value>, Vec<Value>), crate::http_compat::FastApiError> {
        let environments =
            wegent_workspaces::selection_environments(mysql, Some(user.id), devices, authorized)
                .await?;
        let cloud_models = self.model_choices(mysql, user).await?;
        Ok((environments, cloud_models))
    }

    async fn require_cloud_model(
        &self,
        user_id: i32,
        model: &Value,
        viewer: Option<&wegent_identity::auth::UserRow>,
        project_model_id: Option<i64>,
    ) -> Result<(), CloudModelDenial> {
        // `require_cloud_model` is wrapped in `execution_resource_scope()`, so
        // the catalog and proxy resolution inside it withhold department
        // grants while still iterating every registered entity type.
        let resolvers = self.resolvers.for_execution();
        let Some(reference) = CloudModelReference::parse(model) else {
            return Err(CloudModelDenial::Denied);
        };
        let loaded;
        let user = if let Some(viewer) = viewer.filter(|v| v.id == user_id) {
            viewer
        } else {
            loaded = self.user(user_id).await?;
            loaded.as_ref().ok_or(CloudModelDenial::Denied)?
        };
        self.validate_catalog(&self.mysql, &resolvers, user, &reference, true)
            .await?;
        // `resolve_llm_proxy_model_config` + `resolve_llm_proxy_protocol`: the
        // model must still resolve to an authorized, configured wire protocol.
        let lookup = crate::llm_proxy::ModelLookup {
            mysql: &self.mysql,
            redis: self.redis.as_ref(),
            entity_resolvers: &resolvers,
        };
        let config = if self.queue_scan && project_model_id.is_none() {
            crate::llm_proxy::resolve_queue_model_config(
                &lookup,
                user,
                &reference.name,
                &reference.model_type,
                &reference.namespace,
                reference.resource_user_id,
            )
            .await
        } else {
            crate::llm_proxy::resolve_model_config_with_spec(
                &lookup,
                user,
                &reference.name,
                &reference.model_type,
                &reference.namespace,
                reference.resource_user_id,
                project_model_id.map(|kind_id| {
                    crate::llm_proxy::ModelInterfaceSelection::ProjectOffer {
                        kind_id,
                        preferred: None,
                    }
                }),
            )
            .await
            .map(|(config, _, _)| config)
        }
        .map_err(|_| CloudModelDenial::Denied)?;
        crate::llm_proxy::model_config::resolve_llm_proxy_protocol(&reference.name, &config)
            .map_err(|_| CloudModelDenial::Denied)?;
        Ok(())
    }

    async fn require_cloud_model_on(
        &self,
        tx: &mut brz_mysql::MysqlTransactionService,
        viewer: &wegent_identity::auth::UserRow,
        model: &Value,
        allow_hidden: bool,
    ) -> Result<(), CloudModelDenial> {
        let reference = CloudModelReference::parse(model).ok_or(CloudModelDenial::Denied)?;
        let resolvers = self.resolvers.for_execution();
        {
            let mysql = wegent_project_coordination::loop_item_executions::TransactionView::new(
                tx,
                &self.mysql,
            );
            self.validate_catalog(&mysql, &resolvers, viewer, &reference, allow_hidden)
                .await?;
        }
        let lookup = crate::llm_proxy::ModelLookup {
            mysql: &self.mysql,
            redis: self.redis.as_ref(),
            entity_resolvers: &resolvers,
        };
        let spec = crate::llm_proxy::resolve_model_spec_in_transaction(
            tx,
            &lookup,
            viewer,
            &reference.name,
            &reference.model_type,
            &reference.namespace,
            reference.resource_user_id,
        )
        .await
        .map_err(|_| CloudModelDenial::Denied)?;
        let config = crate::llm_proxy::model_config::extract_and_process_model_config(
            &spec,
            i64::from(viewer.id),
            &viewer.user_name,
        )
        .map_err(|_| CloudModelDenial::Denied)?;
        crate::llm_proxy::model_config::resolve_llm_proxy_protocol(&reference.name, &config)
            .map_err(|_| CloudModelDenial::Denied)?;
        Ok(())
    }
}

impl RunnerCloudModels {
    async fn validate_catalog(
        &self,
        mysql: &impl brz_mysql::Mysql,
        resolvers: &crate::permissions::EntityResolvers,
        user: &wegent_identity::auth::UserRow,
        reference: &CloudModelReference,
        allow_hidden: bool,
    ) -> Result<(), CloudModelDenial> {
        let user_id = user.id;
        // `cloud_model_catalog(db, user_id)`: the visible Wework LLM catalog.
        let catalog = crate::models_unified::aggregation::cloud_model_catalog(
            mysql,
            self.redis.as_ref(),
            resolvers,
            user_id,
            &user.user_name,
        )
        .await
        .map_err(|error| CloudModelDenial::Internal(error.to_string()))?;
        let available = catalog.iter().any(|entry| {
            entry.name == reference.name
                && entry.model_type == reference.model_type
                && entry.namespace == reference.namespace
                && entry.resource_user_id == reference.resource_user_id
        });
        if !available && !allow_hidden {
            return Err(CloudModelDenial::Denied);
        }
        if !available {
            // The route is a persisted snapshot, so the Source reads the exact
            // model again with `allow_hidden=True`. Hidden is the only state a
            // persisted reference survives; the Wework availability and `llm`
            // category filters still apply.
            let persisted = crate::models_unified::aggregation::persisted_cloud_model_kind(
                mysql,
                &user.user_name,
                &reference.model_type,
                &reference.namespace,
                &reference.name,
                reference.resource_user_id,
            )
            .await
            .map_err(|error| CloudModelDenial::Internal(error.to_string()))?;
            if !persisted {
                return Err(CloudModelDenial::Denied);
            }
        }

        Ok(())
    }
}

fn restrict_configuration(entry: &mut Value) {
    if let Some(config) = entry["config"].as_object_mut() {
        config.retain(|key, _| {
            matches!(
                key.as_str(),
                "protocol"
                    | "apiFormat"
                    | "api_format"
                    | "wire_api"
                    | "codex_catalog_model_id"
                    | "native_tool_search"
                    | "native_namespace_tools"
            )
        });
    } else {
        entry["config"] = serde_json::json!({});
    }
}

#[cfg(test)]
#[test]
fn runner_selection_never_exposes_credentials_or_backend_config() {
    let mut entry = serde_json::json!({"name":"test","config":{"protocol":"openai","env":{"api_key":"test"},"url":"private","apiKey":"test"}});
    restrict_configuration(&mut entry);
    assert_eq!(
        entry,
        serde_json::json!({"name":"test","config":{"protocol":"openai"}})
    );
}
