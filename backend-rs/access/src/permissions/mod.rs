// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! External entity bindings augment the built-in user, role and namespace rules.
use async_trait::async_trait;
use brz_mysql::MysqlResult;
use brz_redis::Redis;
use std::{collections::BTreeMap, sync::Arc};

mod group_roles;
mod namespace;

pub use group_roles::{
    GroupRoleEntry, accessible_namespace_ids, active_namespace_names,
    check_group_permission_for_names, check_group_permission_on, dedupe_group_roles,
    effective_roles_for_names, effective_roles_in_groups, group_roles_on,
    iter_user_groups_with_roles, iter_user_groups_with_roles_for_names,
    list_resources_by_entity_match, organization_names, raw_group_memberships,
    raw_group_memberships_for_names, user_groups, user_groups_for_names,
};
pub use wegent_backend_persistence::entity_query::EntityQuery;

/// The operation requesting an entity match. Providers may refresh identities
/// for downloads while using cached membership for document reads.
#[derive(Clone, Copy, Default)]
pub enum ResolutionPurpose {
    #[default]
    ResourceAccess,
    SkillDownload,
    CachedResourceAccess,
}

#[async_trait]
pub trait EntityResolver<R: Redis>: Send + Sync {
    /// Whether execution directory lookups may expose this resolver's provider.
    /// Entity binding resolution still iterates the type under
    /// [`EntityResolvers::for_execution`], where the resolver withholds its
    /// execution grants.
    fn allows_execution(&self) -> bool {
        true
    }

    /// Complete set of external IDs that match this user for resource
    /// access. Providers that can only test supplied bindings return None.
    async fn user_entity_ids(
        &self,
        _redis: Option<&R>,
        _user_id: i64,
    ) -> MysqlResult<Option<Vec<String>>> {
        Ok(None)
    }

    /// Only confirmed decisions may authorize destructive cleanup. Missing entries
    /// are unknown, including for resolvers that only support ordinary reads.
    async fn revocation_membership(
        &self,
        _redis: Option<&R>,
        _users: &[i64],
        _entity_ids: &[String],
    ) -> MysqlResult<BTreeMap<i64, bool>> {
        Ok(BTreeMap::new())
    }

    async fn match_bindings(
        &self,
        registry: &EntityResolvers<R>,
        redis: Option<&R>,
        user_id: i64,
        entity_ids: &[String],
        purpose: ResolutionPurpose,
    ) -> MysqlResult<Vec<String>>;

    /// `match_entity_bindings(db, ...)`: the same resolution on a caller-owned
    /// query handle, so a resolver that reads the database joins the caller's
    /// transaction. Implementations without a database read keep the default.
    async fn match_bindings_on(
        &self,
        registry: &EntityResolvers<R>,
        query: &mut dyn EntityQuery,
        redis: Option<&R>,
        user_id: i64,
        entity_ids: &[String],
        purpose: ResolutionPurpose,
    ) -> MysqlResult<Vec<String>> {
        let _ = query;
        self.match_bindings(registry, redis, user_id, entity_ids, purpose)
            .await
    }

    /// `IExternalEntityResolver.get_resource_ids_by_entity`: the ids of
    /// `resource_type` the user can reach through this entity type's bindings.
    /// The source declares this abstract and every resolver implements it.
    ///
    /// `mysql` is supplied by the caller because not every resolver owns a
    /// connection (the ERP resolver holds only a provider); `registry` is passed
    /// for resolvers that delegate to the other entity types.
    async fn get_resource_ids_by_entity(
        &self,
        registry: &EntityResolvers<R>,
        mysql: &brz_mysql::MysqlService,
        redis: Option<&R>,
        user_id: i64,
        entity_type: &str,
        resource_type: &str,
    ) -> MysqlResult<Vec<i64>>;
}

/// Borrowed dependencies for resolving user-visible resources and their grants.
#[derive(Clone, Copy)]
pub struct ResourceLookup<'a> {
    pub mysql: &'a brz_mysql::MysqlService,
    pub redis: Option<&'a brz_redis::RedisService>,
    pub entity_resolvers: &'a EntityResolvers,
}

/// A registry scoped to one application. Unknown entity types grant no roles.
pub struct EntityResolvers<R: Redis = brz_redis::RedisService> {
    resolvers: Arc<BTreeMap<String, Arc<dyn EntityResolver<R>>>>,
    active: Vec<(String, i64, Vec<String>)>,
    execution_scope: bool,
}

/// Registration is confined to startup. Readers share a snapshot of the
/// resolver map while each resolution keeps its own recursion guard.
impl<R: Redis> Clone for EntityResolvers<R> {
    fn clone(&self) -> Self {
        Self {
            resolvers: Arc::clone(&self.resolvers),
            active: self.active.clone(),
            execution_scope: self.execution_scope,
        }
    }
}

impl<R: Redis> EntityResolvers<R> {
    /// Select a provider according to the registered execution resource policy.
    pub fn execution_directory<'a>(
        &self,
        provider: &'a dyn wegent_directory::erp_provider::ErpProvider<R>,
    ) -> &'a dyn wegent_directory::erp_provider::ErpProvider<R> {
        if provider.entity_type().is_some_and(|kind| {
            self.resolvers
                .get(kind)
                .is_some_and(|resolver| !resolver.allows_execution())
        }) {
            &wegent_directory::erp_provider::NoopErpProvider
        } else {
            provider
        }
    }

    /// Mark this registry as resolving resources for execution. The source's
    /// `execution_resource_scope` context leaves every registered entity type
    /// iterable (`get_all_entity_types`) and lets each resolver withhold
    /// execution grants, so the registry keeps its resolvers and records the
    /// scope for them to observe. `get_resource_ids_by_entity` and the
    /// group-role loops still issue their binding reads under this scope.
    pub fn for_execution(&self) -> Self {
        Self {
            execution_scope: true,
            ..self.clone()
        }
    }

    /// `is_execution_resource_scope()`: whether the current resolution serves
    /// execution resource access rather than discovery or sharing.
    pub fn is_execution_scope(&self) -> bool {
        self.execution_scope
    }

    /// Public defaults include namespace membership backed by the shared database.
    pub fn public(mysql: brz_mysql::MysqlService) -> Self {
        let mut registry = Self {
            resolvers: Arc::default(),
            active: Vec::new(),
            execution_scope: false,
        };
        registry.register("namespace", namespace::NamespaceResolver(mysql));
        registry
    }
    pub fn register(
        &mut self,
        entity_type: impl Into<String>,
        resolver: impl EntityResolver<R> + 'static,
    ) {
        Arc::make_mut(&mut self.resolvers).insert(entity_type.into(), Arc::new(resolver));
    }
    pub fn contains(&self, entity_type: &str) -> bool {
        self.resolvers.contains_key(entity_type)
    }
    /// Every registered entity type, including the built-in `namespace`
    /// resolver. `get_all_entity_types` iterates the whole registry
    /// (`app/services/group_member_helper.py:580`), so a caller reproducing
    /// that loop must not use [`Self::external_types`].
    pub fn types(&self) -> impl Iterator<Item = &str> {
        self.resolvers.keys().map(String::as_str)
    }
    pub fn external_types(&self) -> impl Iterator<Item = &str> {
        self.resolvers
            .keys()
            .map(String::as_str)
            .filter(|name| *name != "namespace")
    }
    /// Seed reverse membership lookups only when all providers can
    /// enumerate their grants. Namespace edges are resolved in the database.
    pub async fn external_memberships(
        &self,
        redis: Option<&R>,
        user_id: i64,
    ) -> MysqlResult<Option<Vec<(&str, String)>>> {
        let mut members = Vec::new();
        for kind in self.external_types() {
            let resolver = &self.resolvers[kind];
            if kind.is_empty()
                || kind == "user"
                || (self.execution_scope && !resolver.allows_execution())
            {
                continue;
            }
            let Some(ids) = resolver.user_entity_ids(redis, user_id).await? else {
                return Ok(None);
            };
            members.extend(
                ids.into_iter()
                    .filter(|id| !id.is_empty())
                    .map(|id| (kind, id)),
            );
        }
        Ok(Some(members))
    }

    pub async fn revocation_membership(
        &self,
        redis: Option<&R>,
        users: &[i64],
        entity_type: &str,
        entity_ids: &[String],
    ) -> MysqlResult<BTreeMap<i64, bool>> {
        match self.resolvers.get(entity_type) {
            Some(resolver) if !self.is_execution_scope() => {
                resolver
                    .revocation_membership(redis, users, entity_ids)
                    .await
            }
            _ => Ok(BTreeMap::new()),
        }
    }

    pub async fn match_bindings_on(
        &self,
        query: &mut dyn EntityQuery,
        redis: Option<&R>,
        user_id: i64,
        entity_type: &str,
        entity_ids: &[String],
        purpose: ResolutionPurpose,
    ) -> MysqlResult<Vec<String>> {
        if entity_ids.is_empty() {
            return Ok(Vec::new());
        }
        let Some(nested) = self.begin(entity_type, user_id, entity_ids) else {
            return Ok(Vec::new());
        };
        match self.resolvers.get(entity_type) {
            Some(resolver) => {
                resolver
                    .match_bindings_on(&nested, query, redis, user_id, entity_ids, purpose)
                    .await
            }
            None => Ok(Vec::new()),
        }
    }

    /// The nested resolver set for one lookup, or `None` when the same lookup
    /// is already in flight or the chain is too deep.
    fn begin(&self, entity_type: &str, user_id: i64, entity_ids: &[String]) -> Option<Self> {
        let mut canonical_ids = entity_ids.to_vec();
        canonical_ids.sort();
        canonical_ids.dedup();
        let key = (entity_type.to_string(), user_id, canonical_ids);
        if self.active.contains(&key) || self.active.len() >= 50 {
            return None;
        }
        let mut nested = self.clone();
        nested.active.push(key);
        Some(nested)
    }

    pub async fn match_bindings(
        &self,
        redis: Option<&R>,
        user_id: i64,
        entity_type: &str,
        entity_ids: &[String],
        purpose: ResolutionPurpose,
    ) -> MysqlResult<Vec<String>> {
        if entity_ids.is_empty() {
            return Ok(Vec::new());
        }
        let Some(nested) = self.begin(entity_type, user_id, entity_ids) else {
            return Ok(Vec::new());
        };
        match self.resolvers.get(entity_type) {
            Some(resolver) => {
                resolver
                    .match_bindings(&nested, redis, user_id, entity_ids, purpose)
                    .await
            }
            None => Ok(Vec::new()),
        }
    }

    /// `IExternalEntityResolver.get_resource_ids_by_entity` for one entity
    /// type; an unregistered type grants nothing.
    pub async fn resource_ids_by_entity(
        &self,
        mysql: &brz_mysql::MysqlService,
        redis: Option<&R>,
        user_id: i64,
        entity_type: &str,
        resource_type: &str,
    ) -> MysqlResult<Vec<i64>> {
        match self.resolvers.get(entity_type) {
            Some(resolver) => {
                resolver
                    .get_resource_ids_by_entity(
                        self,
                        mysql,
                        redis,
                        user_id,
                        entity_type,
                        resource_type,
                    )
                    .await
            }
            None => Ok(Vec::new()),
        }
    }
}
