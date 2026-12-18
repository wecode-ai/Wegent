// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::{
    EntityResolvers, KindRow, ModelResolutionError, MysqlResult, MysqlService, NamedKindRow, Redis,
    Value, bind_model_pointer, check_model_override, find_visible_model,
};

pub(super) async fn find_model_with_namespace<R: Redis>(
    mysql: &MysqlService,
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
        enforce_public_whitelist,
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
        true,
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
    resolve_execution_model(mysql, resolvers, redis, user_id, name).await
}

/// Resolve a selected model and its bindings with the caller's ordinary visibility.
pub async fn resolve_execution_model<R: Redis>(
    mysql: &MysqlService,
    resolvers: &EntityResolvers<R>,
    redis: Option<&R>,
    user_id: i64,
    name: &str,
) -> Result<Option<KindRow>, ModelResolutionError> {
    let models = super::model_catalog::load_execution_models(
        mysql,
        resolvers,
        redis,
        user_id,
        [name.to_owned()],
        true,
    )
    .await?;
    follow_model_bindings(name, |name| std::future::ready(Ok(models.get(&name))))
        .await
        .map(|model| model.cloned())
}

pub(super) const MAX_BIND_MODEL_DEPTH: usize = 5;

pub(super) async fn follow_model_bindings<F, T>(
    name: &str,
    mut lookup: impl FnMut(String) -> F,
) -> Result<Option<T>, ModelResolutionError>
where
    F: std::future::Future<Output = MysqlResult<Option<T>>>,
    T: std::borrow::Borrow<KindRow>,
{
    // Match the Python resolver's depth limit and resolve every hop with the
    // same caller's model visibility checks as the initial model.
    let mut visited = std::collections::HashSet::new();
    let mut model = lookup(name.to_owned()).await?;
    while let Some(current) = model.as_ref() {
        let current = current.borrow();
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
