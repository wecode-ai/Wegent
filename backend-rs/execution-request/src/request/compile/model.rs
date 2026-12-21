// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

/// Both the flat config and the Bot config resolve the selected model.
/// Detached REST execution checks only namespaces with matching candidates.
pub(super) async fn selected_model(
    state: &RequestServices<'_>,
    input: &BuildExecutionRequestInput<'_>,
    name: &str,
    bot_spec: &Value,
    override_name: Option<&str>,
) -> Result<Option<KindRow>, ModelResolutionError> {
    let (mysql, resolvers, redis) = (state.mysql, state.entity_resolvers, state.redis.as_ref());
    if state.device_caller.is_some() {
        crate::resolution::check_model_override(
            mysql,
            resolvers,
            redis,
            input.user_id,
            bot_spec,
            &input.bot.name,
            override_name,
        )
        .await?;
        return crate::resolution::resolve_scan_model(mysql, resolvers, redis, input.user_id, name)
            .await;
    }
    resolve_model_for_bot_with_override(
        mysql,
        resolvers,
        redis,
        input.user_id,
        name,
        bot_spec,
        &input.bot.name,
        override_name,
    )
    .await
}
