// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use request::Create;
use std::collections::BTreeMap;
use wegent_access::{
    permissions::{ResolutionPurpose, effective_roles_for_names},
    roles::role_level,
};
use wegent_knowledge::knowledge_documents_content::access::{
    scoped_knowledge_base_permission, shareable_knowledge_base,
};

pub(super) struct Access {
    // Direct and native group grants cannot be revoked by deleting someone else.
    independent_management: bool,
    pub user_id: i64,
    pub namespace: String,
}

fn missing() -> Error {
    Error::not_found("Resource not found")
}

impl Resource {
    pub async fn authorize(
        self,
        state: &TeamsState,
        action: Option<&str>,
        target: Option<&Create>,
    ) -> Result<Access, Error> {
        let (access, manage) = match self.kind {
            Kind::Team => self.team_access(state, action.is_some()).await?,
            Kind::Task => self.task_access(state).await?,
            Kind::KnowledgeBase => self.knowledge_access(state, target).await?,
        };
        if let Some(action) = action
            && !manage
        {
            return Err(Error::forbidden(format!(
                "No permission to {action} members"
            )));
        }
        Ok(access)
    }

    async fn task_access(self, state: &TeamsState) -> Result<(Access, bool), Error> {
        let user_id = state
            .task_store
            .regular_active_task_owner(self.id)
            .await
            .map_err(dependency)?
            .ok_or_else(missing)?;
        let manage = if user_id == self.actor {
            true
        } else {
            // Only an approved, non-copied direct membership admits a task reader.
            let role: String=state.mysql.fetch_optional(
                "SELECT `role` FROM resource_members WHERE resource_type='Task' AND resource_id=?
                 AND entity_type='user' AND entity_id=? AND status='approved' AND copied_resource_id=0 LIMIT 1",
                (self.id,self.actor.to_string()),
            ).await.map_err(dependency)?.ok_or_else(missing)?;
            matches!(role.as_str(), "Maintainer" | "Owner")
        };
        Ok((
            Access {
                user_id,
                namespace: String::new(),
                independent_management: manage,
            },
            manage,
        ))
    }

    async fn knowledge_access(
        self,
        state: &TeamsState,
        target: Option<&Create>,
    ) -> Result<(Access, bool), Error> {
        let kb = shareable_knowledge_base(&state.mysql, self.id)
            .await
            .map_err(dependency)?
            .ok_or_else(missing)?;
        if let Some(id) = target.and_then(Create::namespace_id) {
            let own: Option<i64> = state
                .mysql
                .fetch_optional(
                    "SELECT 1 FROM namespace WHERE id=? AND BINARY name=?",
                    (id, kb.kinds_namespace.as_str()),
                )
                .await
                .map_err(dependency)?;
            if own.is_some() {
                return Err(bad("Cannot share a knowledge base to its own group"));
            }
        }
        let permission = scoped_knowledge_base_permission(
            &state.mysql,
            state.redis.as_ref(),
            &state.entity_resolvers,
            &kb,
            self.actor,
        )
        .await
        .map_err(dependency)?;
        if !permission.allowed {
            return Err(missing());
        }
        let manage = kb.kinds_user_id == self.actor
            || matches!(permission.role.as_deref(), Some("Owner" | "Maintainer"));
        Ok((
            Access {
                user_id: kb.kinds_user_id,
                namespace: kb.kinds_namespace,
                independent_management: false,
            },
            manage,
        ))
    }

    async fn team_access(self, state: &TeamsState, write: bool) -> Result<(Access, bool), Error> {
        let sql =
            "SELECT user_id, namespace FROM kinds WHERE id=? AND kind='Team' AND is_active IS TRUE";
        let (user_id, namespace): (i64, String) = state
            .mysql
            .fetch_optional(sql, (self.id,))
            .await
            .map_err(dependency)?
            .ok_or_else(missing)?;
        let mut team = Access {
            user_id,
            namespace,
            independent_management: user_id == self.actor,
        };
        if team.user_id == self.actor {
            return Ok((team, true));
        }
        if !write && team.user_id == 0 {
            return Ok((team, false));
        }
        let (direct, from_user) = self.member_level(state, None).await?;
        let level = if direct > (if write { 1 } else { 3 }) {
            direct.min(self.group_level(state, &team.namespace).await?)
        } else {
            direct
        };
        if level > 3 && team.user_id != 0 {
            return Err(missing());
        }
        team.independent_management = from_user || direct > 1;
        Ok((team, level <= 1))
    }

    async fn group_level(self, state: &TeamsState, namespace: &str) -> Result<u8, Error> {
        if self.kind != Kind::Team || namespace == "default" {
            return Ok(u8::MAX);
        }
        let roles = effective_roles_for_names(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            self.actor,
            &[namespace.to_owned()],
            false,
        )
        .await
        .map_err(dependency)?;
        Ok(roles
            .into_iter()
            .find(|(name, _)| name == namespace)
            .and_then(|(_, role)| role_level(&role))
            .unwrap_or(u8::MAX))
    }

    pub async fn retains_management(
        self,
        state: &TeamsState,
        access: &Access,
        excluding: i64,
    ) -> Result<bool, Error> {
        Ok(access.independent_management
            || self.member_level(state, Some(excluding)).await?.0 <= 1
            || self.group_level(state, &access.namespace).await? <= 1)
    }

    // Direct grants take precedence unless testing the union of remaining
    // management sources after removal.
    async fn member_level(
        self,
        state: &TeamsState,
        excluding: Option<i64>,
    ) -> Result<(u8, bool), Error> {
        let approved = format!(
            "{} AND status IN ('approved','APPROVED') {}",
            self.predicate(),
            excluding
                .map(|id| format!("AND id != {id}"))
                .unwrap_or_default()
        );
        let sql = format!(
            "SELECT `role` FROM resource_members WHERE {approved} AND entity_type='user' AND entity_id=? LIMIT 1"
        );
        let direct: Option<String> = state
            .mysql
            .fetch_optional(sql, (self.actor.to_string(),))
            .await
            .map_err(dependency)?;
        if let Some(role) = direct {
            let level = if role.is_empty() {
                3
            } else {
                role_level(&role).unwrap_or(u8::MAX)
            };
            if excluding.is_none() || level <= 1 {
                return Ok((level, true));
            }
        }
        let maximum = if excluding.is_some() { 1 } else { 3 };
        Ok((self.entity_level(state, &approved, maximum).await?, false))
    }

    async fn entity_level(
        self,
        state: &TeamsState,
        approved: &str,
        maximum: u8,
    ) -> Result<u8, Error> {
        #[derive(FromMysqlRow)]
        struct Binding {
            entity_type: String,
            entity_id: String,
            role: String,
        }
        let sql = format!(
            "SELECT entity_type,entity_id,`role` FROM resource_members WHERE {approved} AND entity_type NOT IN ('user','') AND entity_id != ''"
        );
        let rows: Vec<Binding> = state.mysql.fetch_all(sql, ()).await.map_err(dependency)?;
        let mut groups = BTreeMap::<String, BTreeMap<String, u8>>::new();
        for row in rows {
            if let Some(level) = role_level(&row.role)
                && level <= maximum
            {
                let grant = groups
                    .entry(row.entity_type)
                    .or_default()
                    .entry(row.entity_id)
                    .or_insert(level);
                *grant = (*grant).min(level);
            }
        }
        let mut best = u8::MAX;
        for (kind, grants) in groups {
            let ids = grants.keys().cloned().collect::<Vec<_>>();
            let matched = state
                .entity_resolvers
                .match_bindings(
                    state.redis.as_ref(),
                    self.actor,
                    &kind,
                    &ids,
                    ResolutionPurpose::ResourceAccess,
                )
                .await
                .map_err(dependency)?;
            if let Some(level) = matched.iter().filter_map(|id| grants.get(id)).min() {
                best = best.min(*level);
                if best <= 1 {
                    break;
                }
            }
        }
        Ok(best)
    }
}
