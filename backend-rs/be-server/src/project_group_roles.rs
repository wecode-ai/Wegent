// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

pub(crate) struct ProjectGroupRoles {
    mysql: brz_mysql::MysqlService,
    redis: Option<brz_redis::RedisService>,
    resolvers: crate::permissions::EntityResolvers,
}

impl ProjectGroupRoles {
    pub(crate) fn new(lookup: crate::permissions::ResourceLookup<'_>) -> Self {
        Self {
            mysql: lookup.mysql.clone(),
            redis: lookup.redis.cloned(),
            resolvers: lookup.entity_resolvers.clone(),
        }
    }
}

#[async_trait::async_trait]
impl wegent_project_coordination::TeamGroupRoles for ProjectGroupRoles {
    async fn effective_roles(
        &self,
        user_id: i64,
        namespaces: &[String],
    ) -> brz_mysql::MysqlResult<Vec<(String, String)>> {
        wegent_access::permissions::effective_roles_for_names(
            &self.mysql,
            &self.resolvers,
            self.redis.as_ref(),
            user_id,
            namespaces,
            true,
        )
        .await
    }
    async fn effective_role(
        &self,
        user_id: i64,
        namespace: &str,
    ) -> brz_mysql::MysqlResult<Option<String>> {
        crate::knowledge_bases_all_grouped::membership::effective_role_in_group(
            &self.mysql,
            self.redis.as_ref(),
            &self.resolvers,
            user_id,
            namespace,
        )
        .await
    }
}
