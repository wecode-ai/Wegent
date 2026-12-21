// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! The create flow's Team use-permission port: `TeamShareService._get_resource`
//! with `for_use=True` (`app/services/share/team_share_service.py`), the gate
//! `_resolve_task_default_knowledge_bases` applies before it reads a task's
//! Team-member default knowledge bases.
use super::knowledge::AclContextSource;
use brz_mysql::MysqlResult;
use brz_redis::Redis;
use wegent_capabilities::task_skills::kinds::KindCacheStore;

/// `team_share_service.get_resource_for_use` (`_get_resource(for_use=True)`):
/// the owner or a public Team is admitted directly; otherwise
/// `TeamShareService.check_permission(Reporter)` — the direct member row, then
/// the entity bindings, then the native group role of a non-`default`
/// namespace — or `can_use_group_teams` (`TEAM_USE_ROLE` in the Team's own
/// namespace) must admit the caller.
pub async fn team_shared_for_use<R: Redis>(
    acl: &AclContextSource<'_, R>,
    team_id: i64,
    user_id: i64,
) -> MysqlResult<bool> {
    // `TeamShareService._get_resource`: the Team is re-read by primary key
    // (`Kind.id + kind='Team' + is_active`), and the owner/public
    // short-circuit uses that row.
    let Some(team) =
        wegent_execution_preparation::resolution::team_by_id(acl.mysql(), team_id).await?
    else {
        return Ok(false);
    };
    if team.user_id == user_id || team.user_id == 0 {
        return Ok(true);
    }
    let store = KindCacheStore {
        redis: acl.redis(),
        resolvers: Some(acl.resolvers()),
        ..KindCacheStore::sql(acl.mysql())
    };
    store.team_use_permission(team.id, user_id).await
}
