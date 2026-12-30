// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Team read/manage/edit permissions for the Workspace Agent authorization
//! endpoint.
//!
//! The source runs `team_share_service.get_resource`,
//! `_ensure_can_manage_members` and `can_edit_team` on the request session,
//! where the Kind cache, the ERP directory and the registered entity resolvers
//! are assembled. This adapter keeps those dependencies in `be-server` and
//! exposes only their boolean outcomes to `wegent_workspaces`.

use crate::erp_provider::ErpProvider;
use crate::permissions::ResourceLookup;
use std::sync::Arc;

use wegent_access::group_membership::has_permission;
use wegent_capabilities::task_skills::kinds::KindCacheStore;

pub(crate) struct WorkspaceTeamAccess {
    mysql: brz_mysql::MysqlService,
    redis: Option<brz_redis::RedisService>,
    erp: Arc<dyn ErpProvider + Send + Sync>,
    resolvers: crate::permissions::EntityResolvers,
}

impl WorkspaceTeamAccess {
    pub(crate) fn new(
        lookup: ResourceLookup<'_>,
        erp: &Arc<dyn ErpProvider + Send + Sync>,
    ) -> Self {
        Self {
            mysql: lookup.mysql.clone(),
            redis: lookup.redis.cloned(),
            erp: Arc::clone(erp),
            resolvers: lookup.entity_resolvers.clone(),
        }
    }

    fn store(&self) -> KindCacheStore<'_, brz_mysql::MysqlService, brz_redis::RedisService> {
        KindCacheStore::new(
            &self.mysql,
            self.redis.as_ref(),
            self.erp.as_ref(),
            &self.resolvers,
        )
    }
}

#[async_trait::async_trait]
impl wegent_workspaces::TeamAccess for WorkspaceTeamAccess {
    async fn can_read_team(&self, team_id: i64, user_id: i64) -> Result<bool, String> {
        // `TeamShareService.check_permission(..., Reporter)`.
        self.store()
            .team_share_check(team_id, user_id, "Reporter")
            .await
            .map_err(|error| error.to_string())
    }

    async fn can_manage_team(&self, team_id: i64, user_id: i64) -> Result<bool, String> {
        // `_ensure_can_manage_members` -> `check_permission(..., Maintainer)`.
        self.store()
            .team_share_check(team_id, user_id, "Maintainer")
            .await
            .map_err(|error| error.to_string())
    }

    async fn can_edit_team(&self, user_id: i64, namespace: &str) -> Result<bool, String> {
        // `can_edit_team`'s non-default branch only; the default namespace is
        // creator-only and decided by the caller.
        if namespace == "default" {
            return Ok(false);
        }
        let role = crate::knowledge_bases_all_grouped::membership::effective_role_in_group(
            &self.mysql,
            self.redis.as_ref(),
            &self.resolvers,
            user_id,
            namespace,
        )
        .await
        .map_err(|error| error.to_string())?;
        Ok(role.is_some_and(|role| has_permission(&role, "Developer")))
    }
}
