// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Public namespace entity resolver backed by the shared resource-members table.
use super::*;
use brz_collections::BrzHashSet;
use brz_mysql::FromMysqlRow;
use std::collections::{HashMap, HashSet};
pub(super) struct NamespaceResolver(pub brz_mysql::MysqlService);
#[derive(FromMysqlRow)]
struct IdRow {
    resource_members_resource_id: i64,
}
#[derive(FromMysqlRow)]
struct BindingRow {
    resource_members_resource_id: i64,
    resource_members_entity_type: String,
    resource_members_entity_id: String,
}
/// `NamespaceEntityResolver.get_resource_ids_by_entity`'s per-type read: only
/// `(resource_id, entity_id)` are projected.
#[derive(FromMysqlRow)]
struct ExternalBindingRow {
    resource_members_resource_id: i64,
    resource_members_entity_id: String,
}
#[async_trait]
impl<R: Redis> EntityResolver<R> for NamespaceResolver {
    async fn match_bindings(
        &self,
        registry: &EntityResolvers<R>,
        redis: Option<&R>,
        user_id: i64,
        entity_ids: &[String],
        purpose: ResolutionPurpose,
    ) -> MysqlResult<Vec<String>> {
        self.match_bindings_on(registry, &mut &self.0, redis, user_id, entity_ids, purpose)
            .await
    }

    async fn match_bindings_on(
        &self,
        registry: &EntityResolvers<R>,
        query: &mut dyn EntityQuery,
        redis: Option<&R>,
        user_id: i64,
        entity_ids: &[String],
        purpose: ResolutionPurpose,
    ) -> MysqlResult<Vec<String>> {
        let mut ids = Vec::new();
        let mut originals = HashMap::new();
        for text in entity_ids {
            if let Ok(id) = text.trim().parse::<i64>()
                && originals.insert(id, text).is_none()
            {
                ids.push(id);
            }
        }
        let hits = namespace_entity_matches(query, redis, registry, user_id, &ids, purpose).await?;
        let hits: HashSet<_> = hits.into_iter().collect();
        Ok(ids
            .into_iter()
            .filter(|id| hits.contains(id))
            .map(|id| originals[&id].clone())
            .collect())
    }

    /// `NamespaceEntityResolver.get_resource_ids_by_entity`: the `resource_type`
    /// resources bound to the user's reachable namespaces. Only
    /// `entity_type == "namespace"` resolves; other types return nothing.
    async fn get_resource_ids_by_entity(
        &self,
        registry: &EntityResolvers<R>,
        mysql: &brz_mysql::MysqlService,
        redis: Option<&R>,
        user_id: i64,
        entity_type: &str,
        resource_type: &str,
    ) -> MysqlResult<Vec<i64>> {
        if entity_type != "namespace" {
            return Ok(Vec::new());
        }

        // 1) Direct user memberships of Namespace resources.
        let direct: Vec<IdRow> = mysql
            .fetch_all(
                "SELECT resource_members.resource_id AS resource_members_resource_id \n\
                 FROM resource_members \n\
                 WHERE resource_members.resource_type = 'Namespace' \
                 AND resource_members.entity_type = 'user' \
                 AND resource_members.entity_id = ? \
                 AND resource_members.status = 'approved'",
                (user_id.to_string(),),
            )
            .await?;
        let mut namespace_ids: Vec<i64> = direct
            .into_iter()
            .map(|row| row.resource_members_resource_id)
            .collect();

        // 2) Entity-derived memberships: namespaces whose non-user entity
        //    bindings the user matches. `NamespaceEntityResolver.get_resource_ids_by_entity`
        //    projects only `(resource_id, entity_id)` and delegates each
        //    external type to its resolver (`namespace_entity_resolver.py:177-220`).
        for other in registry.external_types() {
            let pairs: Vec<ExternalBindingRow> = mysql
                .fetch_all(
                    "SELECT resource_members.resource_id AS resource_members_resource_id, \
                     resource_members.entity_id AS resource_members_entity_id \n\
                     FROM resource_members \n\
                     WHERE resource_members.resource_type = 'Namespace' \
                     AND resource_members.entity_type = ? \
                     AND resource_members.status = 'approved'",
                    (other,),
                )
                .await?;
            if pairs.is_empty() {
                continue;
            }
            let mut entity_ids: Vec<String> = pairs
                .iter()
                .map(|row| row.resource_members_entity_id.clone())
                .collect();
            entity_ids.sort();
            entity_ids.dedup();
            let matched = registry
                .match_bindings(
                    redis,
                    user_id,
                    other,
                    &entity_ids,
                    ResolutionPurpose::ResourceAccess,
                )
                .await?;
            for row in &pairs {
                if matched.contains(&row.resource_members_entity_id) {
                    namespace_ids.push(row.resource_members_resource_id);
                }
            }
        }
        namespace_ids.sort();
        namespace_ids.dedup();
        if namespace_ids.is_empty() {
            return Ok(Vec::new());
        }

        // 3) The `resource_type` resources bound to those namespaces.
        let mut variants = vec![resource_type.to_string()];
        if resource_type == "KnowledgeBase" {
            variants.push("KNOWLEDGE_BASE".to_string());
        }
        let variant_placeholders = vec!["?"; variants.len()].join(", ");
        let namespace_placeholders = vec!["?"; namespace_ids.len()].join(", ");
        let rows: Vec<IdRow> = mysql
            .fetch_all(
                &format!(
                    "SELECT resource_members.resource_id AS resource_members_resource_id \n\
                     FROM resource_members \n\
                     WHERE resource_members.resource_type IN ({variant_placeholders}) \
                     AND resource_members.entity_type = 'namespace' \
                     AND resource_members.entity_id IN ({namespace_placeholders}) \
                     AND resource_members.status = 'approved'"
                ),
                {
                    let mut args = variants;
                    args.extend(namespace_ids.iter().map(i64::to_string));
                    args
                },
            )
            .await?;
        let mut result: Vec<i64> = rows
            .into_iter()
            .map(|row| row.resource_members_resource_id)
            .collect();
        result.sort();
        result.dedup();
        Ok(result)
    }
}
/// `NamespaceEntityResolver.match_entity_bindings` for `namespace` ids:
/// direct user memberships plus entity-derived matches through the other
/// resolvers; returns the matched namespace id strings.
async fn namespace_entity_matches<R>(
    query: &mut dyn EntityQuery,
    redis: Option<&R>,
    resolvers: &crate::permissions::EntityResolvers<R>,
    user_id: i64,
    namespace_ids: &[i64],
    purpose: ResolutionPurpose,
) -> MysqlResult<Vec<i64>>
where
    R: brz_redis::Redis,
{
    // Load a frontier once, including any nested namespaces. Cycles alone
    // do not confer membership.
    let mut visited = HashSet::new();
    let mut pending: BrzHashSet<i64> = namespace_ids.iter().copied().collect();
    let mut members = Vec::new();
    while !pending.is_empty() {
        visited.extend(pending.iter().copied());
        let ids = pending
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let rows = query.fetch_rows(&format!(
            "SELECT resource_id AS resource_members_resource_id, entity_type AS resource_members_entity_type, \
             entity_id AS resource_members_entity_id FROM resource_members \
             WHERE resource_type = 'Namespace' AND resource_id IN ({ids}) AND status = 'approved' \
             AND (entity_type != 'user' OR entity_id = '{user_id}')"
        )).await?;
        pending.clear();
        for row in rows {
            let binding = BindingRow::from_mysql_row(row)?;
            if let Some(id) = binding.child_namespace()
                && !visited.contains(&id)
            {
                pending.insert(id);
            }
            members.push(binding);
        }
    }
    resolve_memberships(
        resolvers,
        query,
        redis,
        user_id,
        purpose,
        Vec::new(),
        members,
    )
    .await
}

impl BindingRow {
    fn child_namespace(&self) -> Option<i64> {
        if self.resource_members_entity_type != "namespace" {
            return None;
        }
        self.resource_members_entity_id.trim().parse().ok()
    }
}

// Preserve Source insertion order for both resolver calls and their IDs.
#[derive(Default)]
struct EntityBindings<'a> {
    ids: Vec<String>,
    parents: HashMap<&'a str, Vec<i64>>,
}

async fn resolve_memberships<R: Redis>(
    resolvers: &EntityResolvers<R>,
    query: &mut dyn EntityQuery,
    redis: Option<&R>,
    user_id: i64,
    purpose: ResolutionPurpose,
    mut matched: Vec<i64>,
    entity_members: Vec<BindingRow>,
) -> MysqlResult<Vec<i64>> {
    let mut parents = HashMap::<i64, Vec<i64>>::new();
    let mut kinds = Vec::new();
    let mut groups = HashMap::<&str, EntityBindings>::new();
    for row in &entity_members {
        let parent = row.resource_members_resource_id;
        let id = row.resource_members_entity_id.as_str();
        match row.resource_members_entity_type.as_str() {
            "user" => matched.push(parent),
            "namespace" => {
                if let Some(child) = row.child_namespace() {
                    parents.entry(child).or_default().push(parent);
                }
            }
            kind => {
                let group = groups.entry(kind).or_insert_with(|| {
                    kinds.push(kind);
                    EntityBindings::default()
                });
                group
                    .parents
                    .entry(id)
                    .or_insert_with(|| {
                        group.ids.push(id.to_owned());
                        Vec::new()
                    })
                    .push(parent);
            }
        }
    }
    for kind in kinds {
        let group = &groups[kind];
        let hits = resolvers
            .match_bindings_on(query, redis, user_id, kind, &group.ids, purpose)
            .await?;
        for id in hits {
            if let Some(resources) = group.parents.get(id.as_str()) {
                matched.extend(resources);
            }
        }
    }
    let mut seen = HashSet::new();
    matched.retain(|id| seen.insert(*id));
    let mut cursor = 0;
    while cursor < matched.len() {
        if let Some(resources) = parents.get(&matched[cursor]) {
            matched.extend(resources.iter().copied().filter(|id| seen.insert(*id)));
        }
        cursor += 1;
    }
    Ok(matched)
}

#[cfg(test)]
mod tests {
    use super::*;
    use brz_redis::RedisService;

    fn unavailable_mysql() -> brz_mysql::MysqlService {
        brz_mysql::MysqlService::connect_lazy("mysql://test:test@127.0.0.1:1/test").unwrap()
    }
    fn registry() -> EntityResolvers {
        EntityResolvers::public(unavailable_mysql())
    }
    struct MatchesOne;
    #[async_trait]
    impl EntityResolver<RedisService> for MatchesOne {
        async fn match_bindings(
            &self,
            _: &EntityResolvers,
            _: Option<&RedisService>,
            _: i64,
            ids: &[String],
            _: ResolutionPurpose,
        ) -> MysqlResult<Vec<String>> {
            Ok(ids
                .iter()
                .filter(|id| id.as_str() == "allowed")
                .cloned()
                .collect())
        }

        async fn get_resource_ids_by_entity(
            &self,
            _: &EntityResolvers,
            _: &brz_mysql::MysqlService,
            _: Option<&RedisService>,
            _: i64,
            _: &str,
            _: &str,
        ) -> MysqlResult<Vec<i64>> {
            Ok(Vec::new())
        }
    }
    fn binding(namespace: i64, id: &str) -> BindingRow {
        BindingRow {
            resource_members_resource_id: namespace,
            resource_members_entity_type: "external_team".into(),
            resource_members_entity_id: id.into(),
        }
    }
    #[tokio::test]
    async fn public_defaults_preserve_direct_membership_and_skip_unregistered_entities() {
        let registry = registry();
        assert!(registry.contains("namespace"));
        assert_eq!(registry.external_types().count(), 0);
        let matched = resolve_memberships(
            &registry,
            &mut &unavailable_mysql(),
            None,
            7,
            ResolutionPurpose::ResourceAccess,
            vec![1],
            vec![binding(2, "allowed")],
        )
        .await
        .unwrap();
        assert_eq!(matched, [1]);
        assert!(
            registry
                .match_bindings(
                    None,
                    7,
                    "namespace",
                    &["invalid".into()],
                    ResolutionPurpose::ResourceAccess
                )
                .await
                .unwrap()
                .is_empty()
        );
    }
    #[tokio::test]
    async fn registered_entities_add_only_matching_namespace_memberships() {
        let mut registry = registry();
        registry.register("external_team", MatchesOne);
        let matched = resolve_memberships(
            &registry,
            &mut &unavailable_mysql(),
            None,
            7,
            ResolutionPurpose::ResourceAccess,
            vec![1],
            vec![binding(2, "allowed"), binding(3, "denied")],
        )
        .await
        .unwrap();
        assert_eq!(matched, [1, 2]);
    }
    struct CyclicResolver;
    #[async_trait]
    impl EntityResolver<RedisService> for CyclicResolver {
        async fn match_bindings(
            &self,
            registry: &EntityResolvers,
            redis: Option<&RedisService>,
            user_id: i64,
            ids: &[String],
            purpose: ResolutionPurpose,
        ) -> MysqlResult<Vec<String>> {
            registry
                .match_bindings(redis, user_id, "cycle", ids, purpose)
                .await
        }

        async fn get_resource_ids_by_entity(
            &self,
            _: &EntityResolvers,
            _: &brz_mysql::MysqlService,
            _: Option<&RedisService>,
            _: i64,
            _: &str,
            _: &str,
        ) -> MysqlResult<Vec<i64>> {
            Ok(Vec::new())
        }
    }
    #[tokio::test]
    async fn cyclic_entities_do_not_grant_access_or_affect_later_resolutions() {
        let mut registry = registry();
        registry.register("cycle", CyclicResolver);
        assert!(
            registry
                .match_bindings(
                    None,
                    7,
                    "cycle",
                    &["1".into()],
                    ResolutionPurpose::ResourceAccess
                )
                .await
                .unwrap()
                .is_empty()
        );
        registry.register("external_team", MatchesOne);
        assert_eq!(
            registry
                .match_bindings(
                    None,
                    7,
                    "external_team",
                    &["allowed".into()],
                    ResolutionPurpose::ResourceAccess
                )
                .await
                .unwrap(),
            ["allowed"]
        );
    }
    #[tokio::test]
    async fn nested_cycles_only_grant_from_a_real_membership() {
        let registry = registry();
        let child = |parent, id| BindingRow {
            resource_members_entity_type: "namespace".into(),
            ..binding(parent, id)
        };
        let rows = vec![
            child(1, "2"),
            child(2, "1"),
            child(3, "4"),
            child(4, "3"),
            child(5, "bad"),
            child(6, "1"),
            BindingRow {
                resource_members_entity_type: "user".into(),
                ..binding(2, "7")
            },
        ];
        let hits = resolve_memberships(
            &registry,
            &mut &unavailable_mysql(),
            None,
            7,
            ResolutionPurpose::ResourceAccess,
            vec![],
            rows,
        )
        .await
        .unwrap();
        assert_eq!(hits, [2, 1, 6]);
    }
}
