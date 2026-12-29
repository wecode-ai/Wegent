// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Resource-library installs. Resolve membership once, then visit readable groups
//! in request order and render every listing before suppressing duplicates.

#[path = "personal_installs.rs"]
mod personal;
#[path = "group_skills.rs"]
mod team_skills;

use brz_collections::BrzHashSet;
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Mysql, MysqlResult};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use wegent_access::group_membership::{ErpContext, has_permission};
use wegent_access::namespace_projection::NAMESPACE_COLUMNS;
use wegent_access::permissions::{GroupRoleEntry, iter_user_groups_with_roles_for_names};
use wegent_identity::user_reader::USER_BY_ID_REFRESH_QUERY;

use super::super::handler::{ValidationEntry, parse_limit};
use super::super::models::{
    JsonScalar, KindPayload, Listing, format_datetime, resource_type_entry, scalar_to_int,
};
use super::super::repository::{
    KIND_COLUMNS, KindPayloadRow, KindRow, NamespaceRow, RESOURCE_MEMBER_COLUMNS,
    ResourceMemberRow, quote_literal,
};
use super::super::skill_bindings::extract_skill_id;
use super::{ListingContext, Source, internal_error, project_listing, published::parse_page};
use crate::{ResourceLibraryState, auth::SessionUser, http_compat::FastApiError};

#[derive(Default, Deserialize)]
#[serde(default)]
struct InstallQuery {
    group_names: Option<String>,
    resource_type: Option<String>,
    page: Option<String>,
    limit: Option<String>,
    keyword: Option<String>,
}

#[derive(Debug)]
struct Params {
    groups: Vec<String>,
    resource_type: Option<&'static str>,
    page: i64,
    limit: i64,
    keyword: Option<String>,
}

fn parse_query(query: &InstallQuery) -> Result<Params, FastApiError> {
    let mut errors = Vec::new();
    match query.group_names.as_deref() {
        None => errors.push(ValidationEntry::missing("group_names")),
        Some("") => errors.push(ValidationEntry::too_short("group_names", "", 1)),
        Some(names) if names.chars().count() > 10000 => {
            errors.push(ValidationEntry::too_long("group_names", names, 10000))
        }
        _ => {}
    }
    let mut params = parse_filters(query, errors)?;
    let groups = &mut params.groups;
    for name in query
        .group_names
        .as_deref()
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
    {
        if !name.is_empty() && !groups.iter().any(|group| group == name) {
            if groups.len() == 100 {
                return Err(FastApiError::detail(
                    StatusCode::BAD_REQUEST,
                    "At most 100 groups can be queried at once",
                ));
            }
            groups.push(name.to_owned());
        }
    }
    Ok(params)
}

fn parse_filters<'a>(
    query: &'a InstallQuery,
    mut errors: Vec<ValidationEntry<'a>>,
) -> Result<Params, FastApiError> {
    let resource_type = query.resource_type.as_deref().and_then(|value| {
        if let Some((name, _)) = resource_type_entry(value) {
            Some(name)
        } else {
            errors.push(ValidationEntry::pattern("resource_type", value));
            None
        }
    });
    let page = parse_page(query.page.as_deref(), &mut errors);
    let limit = parse_limit(query.limit.as_deref(), &mut errors);
    if !errors.is_empty() {
        return Err(FastApiError::validation(errors));
    }
    Ok(Params {
        groups: Vec::new(),
        resource_type,
        page,
        limit,
        keyword: query
            .keyword
            .as_deref()
            .map(str::trim)
            .filter(|keyword| !keyword.is_empty())
            .map(str::to_owned),
    })
}

#[derive(Serialize)]
struct InstallList {
    items: Vec<Install>,
    total: usize,
    page: i64,
    limit: i64,
}

#[derive(Serialize)]
struct Install {
    id: i64,
    listing_id: i64,
    version_id: i64,
    user_id: i64,
    resource_type: &'static str,
    listing: Listing,
    installed_kind_id: i64,
    installed_reference: Reference,
    install_status: &'static str,
    error_message: Option<String>,
    installed_at: String,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    skill_actions: Option<team_skills::SkillActions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    skill_author: Option<String>,
}

#[derive(Serialize)]
struct Reference {
    namespace: String,
    name: String,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    skill_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    team_id: Option<i64>,
    resource_type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    ownership: Option<&'static str>,
}

#[derive(FromMysqlRow)]
struct Publisher {
    users_user_name: String,
}

pub(super) async fn publisher_name(mysql: &impl Mysql, id: i64) -> MysqlResult<Option<String>> {
    let row: Option<Publisher> = mysql
        .fetch_optional(USER_BY_ID_REFRESH_QUERY.replace('?', &id.to_string()), ())
        .await?;
    Ok(row.map(|row| row.users_user_name))
}

/// The outer catalog accepts namespace-derived memberships, whereas
/// list_group_bindings uses the default permission filter. Both checks use
/// the same loaded facts and consider only the closest membership layer.
fn can_read(memberships: &[GroupRoleEntry], mut group: &str, include_namespaces: bool) -> bool {
    loop {
        let mut matched = false;
        for entry in memberships {
            if entry.group_name != group
                || (!include_namespaces && entry.source_entity_type.as_deref() == Some("namespace"))
            {
                continue;
            }
            matched = true;
            if has_permission(&entry.role, "Reporter") {
                return true;
            }
        }
        if matched {
            return false;
        }
        let Some((parent, _)) = group.rsplit_once('/') else {
            return false;
        };
        group = parent;
    }
}

#[brz_http_server::get("/api/resource-library/groups/installs")]
async fn list_group_installs(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    query: Query<InstallQuery>,
) -> Result<InstallList, FastApiError> {
    let params = parse_query(&query)?;
    let user_id = i64::from(user.id);
    let memberships = iter_user_groups_with_roles_for_names(
        &state.mysql,
        &state.entity_resolvers,
        state.redis.as_ref(),
        user_id,
        &params.groups,
    )
    .await
    .map_err(internal_error)?;
    let reader = Reader {
        mysql: &state.mysql,
        erp: ErpContext {
            erp: state.erp.as_ref(),
            redis: state.redis.as_ref(),
        },
        user_id,
        user_name: &user.user_name,
    };
    if params.resource_type == Some("skill") {
        return team_skills::list(state, &reader, &params, &memberships, user.role == "admin")
            .await
            .map_err(internal_error);
    }
    let mut items = Vec::new();
    for group in &params.groups {
        if !can_read(&memberships, group, true) {
            continue;
        }
        if matches!(params.resource_type, None | Some("agent")) {
            items.extend(reader.agents(group).await.map_err(internal_error)?);
        }
        if matches!(params.resource_type, None | Some("skill")) {
            items.extend(
                reader
                    .skills(group, can_read(&memberships, group, false))
                    .await
                    .map_err(internal_error)?,
            );
        }
    }
    Ok(paginate(items, &params))
}

fn paginate(mut items: Vec<Install>, params: &Params) -> InstallList {
    items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(b.id.cmp(&a.id)));
    let total = items.len();
    let offset = (params.page - 1).saturating_mul(params.limit) as usize;
    let items = items
        .into_iter()
        .skip(offset)
        .take(params.limit as usize)
        .collect();
    InstallList {
        items,
        total,
        page: params.page,
        limit: params.limit,
    }
}

struct Reader<'a, M> {
    mysql: &'a M,
    erp: ErpContext<'a>,
    user_id: i64,
    user_name: &'a str,
}

struct Origin {
    id: i64,
    user_id: i64,
    created: NaiveDateTime,
    updated: NaiveDateTime,
    kind: &'static str,
    owned: bool,
}

impl Origin {
    fn member(member: &ResourceMemberRow) -> Self {
        Self {
            id: member.resource_members_id,
            user_id: member.resource_members_user_id,
            created: member.resource_members_created_at,
            updated: member.resource_members_updated_at,
            kind: "Team",
            owned: false,
        }
    }

    fn kind(row: &KindRow, kind: &'static str) -> Self {
        Self {
            id: row.kinds_id,
            user_id: row.kinds_user_id,
            created: row.kinds_created_at,
            updated: row.kinds_updated_at,
            kind,
            owned: kind != "SkillBinding",
        }
    }
}

fn group_kinds_sql(group: &str, kind: &str) -> String {
    let active = if kind == "Team" { "IS true" } else { "= true" };
    let order = if kind == "SkillBinding" {
        " ORDER BY kinds.created_at DESC"
    } else {
        ""
    };
    format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE kinds.kind = '{kind}' AND kinds.namespace = {} AND kinds.is_active {active}{order}",
        quote_literal(group)
    )
}

fn binding_source(payload: &KindPayload, group: &str) -> Option<i64> {
    let spec = &payload.spec;
    if !matches!(&spec.target_type,Some(JsonScalar::Text(value)) if value=="group")
        || !matches!(&spec.target_id,Some(JsonScalar::Text(value)) if value==group)
    {
        return None;
    }
    extract_skill_id(payload)?;
    // The binding validator also accepts skill_id. The catalog specifically
    // reads skillRef.skillId when joining the source row.
    scalar_to_int(spec.skill_ref.as_ref()?.skill_id.as_ref()?)
}

fn source_index(sources: &[KindRow]) -> HashMap<i64, &KindRow> {
    sources
        .iter()
        .map(|source| (source.kinds_id, source))
        .collect()
}

/// Match Python's `{member.resource_id: member for member in members}` order.
/// A repeated key keeps its first position and its last value.
fn group_members_by_last_value(members: &[ResourceMemberRow]) -> Vec<&ResourceMemberRow> {
    let mut latest = HashMap::with_capacity(members.len());
    for member in members {
        latest.insert(member.resource_members_resource_id, member);
    }
    let mut seen = BrzHashSet::with_capacity(latest.len());
    let mut ordered = Vec::with_capacity(latest.len());
    for member in members {
        let id = member.resource_members_resource_id;
        if !seen.insert(id) {
            continue;
        }
        if let Some(member) = latest.get(&id) {
            ordered.push(*member);
        }
    }
    ordered
}

impl<M: Mysql> Reader<'_, M> {
    async fn install(&self, group: &str, source: &KindRow, origin: Origin) -> MysqlResult<Install> {
        let listing = project_listing(
            self.mysql,
            &self.erp,
            &Source::from(source),
            self.user_id,
            ListingContext::CurrentUser {
                current_user_name: self.user_name,
            },
        )
        .await?;
        Ok(self.install_from_listing(group, source, origin, listing))
    }

    fn install_from_listing(
        &self,
        group: &str,
        source: &KindRow,
        origin: Origin,
        listing: Listing,
    ) -> Install {
        let id = source.kinds_id;
        let agent = origin.kind == "Team";
        let resource_type = if agent { "agent" } else { "skill" };
        let reference = Reference {
            namespace: group.to_owned(),
            name: source.kinds_name.clone(),
            kind: origin.kind,
            skill_id: (!agent).then_some(id),
            team_id: agent.then_some(id),
            resource_type,
            ownership: origin.owned.then_some("group"),
        };
        Install {
            id: origin.id,
            listing_id: id,
            version_id: id,
            user_id: origin.user_id,
            resource_type,
            listing,
            installed_kind_id: if agent { id } else { origin.id },
            installed_reference: reference,
            install_status: "installed",
            error_message: None,
            installed_at: format_datetime(origin.created),
            updated_at: format_datetime(origin.updated),
            skill_actions: None,
            skill_author: None,
        }
    }

    async fn owned(&self, group: &str, kind: &'static str) -> MysqlResult<Vec<Install>> {
        let rows: Vec<KindRow> = self
            .mysql
            .fetch_all(group_kinds_sql(group, kind), ())
            .await?;
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            items.push(self.install(group, &row, Origin::kind(&row, kind)).await?);
        }
        Ok(items)
    }

    async fn sources(&self, ids: BrzHashSet<i64>, agents: bool) -> MysqlResult<Vec<KindRow>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let ids = ids
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let predicate = if agents {
            format!("kinds.kind = 'Team' AND kinds.is_active = true AND kinds.id IN ({ids})")
        } else {
            format!("kinds.id IN ({ids}) AND kinds.kind = 'Skill' AND kinds.is_active = true")
        };
        self.mysql
            .fetch_all(
                format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE {predicate}"),
                (),
            )
            .await
    }

    async fn skills(&self, group: &str, include_bindings: bool) -> MysqlResult<Vec<Install>> {
        let mut items = self.owned(group, "Skill").await?;
        if !include_bindings {
            return Ok(items);
        }
        let owned_names = items
            .iter()
            .map(|item| item.listing.name.clone())
            .collect::<BrzHashSet<_>>();
        let rows: Vec<KindRow> = self
            .mysql
            .fetch_all(group_kinds_sql(group, "SkillBinding"), ())
            .await?;
        let bindings = rows
            .iter()
            .filter_map(|row| binding_source(row.payload()?, group).map(|id| (row, id)))
            .collect::<Vec<_>>();
        let mut ids = bindings
            .iter()
            .map(|(_, id)| *id)
            .collect::<BrzHashSet<_>>();
        ids.remove(&0);
        let sources = self.sources(ids, false).await?;
        let sources = source_index(&sources);
        for (binding, id) in bindings {
            if let Some(source) = sources.get(&id) {
                let install = self
                    .install(
                        &binding.kinds_namespace,
                        source,
                        Origin::kind(binding, "SkillBinding"),
                    )
                    .await?;
                if !owned_names.contains(&install.listing.name) {
                    items.push(install);
                }
            }
        }
        Ok(items)
    }

    async fn agents(&self, group: &str) -> MysqlResult<Vec<Install>> {
        let mut items = self.owned(group, "Team").await?;
        let owned_ids = items
            .iter()
            .map(|item| item.listing_id)
            .collect::<BrzHashSet<_>>();
        let namespace:Option<NamespaceRow> = self.mysql.fetch_optional(format!("SELECT {NAMESPACE_COLUMNS} \nFROM namespace \nWHERE namespace.name = {} AND namespace.is_active IS true \n LIMIT 1",quote_literal(group)),()).await?;
        let Some(namespace) = namespace else {
            return Ok(items);
        };
        let members: Vec<ResourceMemberRow> = self.mysql.fetch_all(format!("SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = 'Team' AND resource_members.entity_type = 'namespace' AND resource_members.entity_id = '{}' AND resource_members.status = 'approved'",namespace.namespace_id),()).await?;
        let sources = self
            .sources(
                members
                    .iter()
                    .map(|m| m.resource_members_resource_id)
                    .collect(),
                true,
            )
            .await?;
        let sources = source_index(&sources);
        for member in group_members_by_last_value(&members) {
            let id = member.resource_members_resource_id;
            let Some(source) = sources.get(&id) else {
                continue;
            };
            let origin = Origin::member(member);
            let install = self.install(group, source, origin).await?;
            if !owned_ids.contains(&install.listing_id) {
                items.push(install);
            }
        }
        Ok(items)
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::{MysqlRows, Row, Value};
    use wegent_directory::erp_provider::NoopErpProvider;

    #[test]
    fn binding_permission_filters_namespace_members_before_inheritance() {
        let entry = |group: &str, role: &str, source: &str| GroupRoleEntry {
            group_name: group.into(),
            role: role.into(),
            source_entity_type: Some(source.into()),
            source_entity_id: None,
        };
        let memberships = [
            entry("a", "Owner", "user"),
            entry("a/b", "Viewer", "user"),
            entry("a/b", "Reporter", "namespace"),
        ];
        assert!(can_read(&memberships, "a/b/c", true));
        assert!(!can_read(&memberships, "a/b/c", false));
        assert!(can_read(&memberships, "a/c", false));
        assert!(!can_read(&memberships, "other", true));
    }

    #[test]
    fn registered_get_preserves_first_group_position_and_defaults() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(
                    |(path, methods)| *path == "/api/resource-library/groups/installs"
                        && methods & (1 << 1) != 0
                )
        );
        let params = parse_query(&InstallQuery {
            group_names: Some(" b , a/x,, b, ".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(params.groups, ["b", "a/x"]);
        assert_eq!(
            (params.resource_type, params.page, params.limit),
            (None, 1, 20)
        );
    }

    #[test]
    fn validation_accumulates_errors_before_the_distinct_group_limit() {
        let error = parse_query(&InstallQuery {
            group_names: None,
            resource_type: Some("bad".into()),
            page: Some("0".into()),
            limit: Some("101".into()),
            keyword: None,
        })
        .unwrap_err();
        let errors: serde_json::Value = serde_json::from_str(&error.validation_detail()).unwrap();
        assert_eq!(errors.as_array().unwrap().len(), 4);
        assert_eq!(errors[0]["type"], "missing");
        assert!(errors[0]["input"].is_null());
        let mut query = InstallQuery {
            group_names: Some(
                (0..101)
                    .map(|id| id.to_string())
                    .collect::<Vec<_>>()
                    .join(","),
            ),
            ..Default::default()
        };
        assert_eq!(
            parse_query(&query).unwrap_err().detail_message(),
            Some("At most 100 groups can be queried at once")
        );
        query.group_names = Some("same,".repeat(101));
        assert_eq!(parse_query(&query).unwrap().groups, ["same"]);
    }

    pub(in crate::resource_library_listings::service) fn kind(
        id: i64,
        kind: &str,
        name: &str,
        document: &str,
    ) -> Row {
        vec![
            ("kinds_id", Value::I64(id)),
            ("kinds_user_id", Value::I64(15)),
            ("kinds_kind", Value::Text(kind.into())),
            ("kinds_name", Value::Text(name.into())),
            ("kinds_namespace", Value::Text("alpha".into())),
            ("kinds_json", Value::Text(document.into())),
            ("kinds_is_active", Value::I8(1)),
            ("kinds_created_at", Value::DateTime),
            ("kinds_updated_at", Value::DateTime),
        ]
    }

    fn member(id: i64, source: i64, user_id: i64) -> Row {
        vec![
            ("resource_members_id", Value::I64(id)),
            ("resource_members_resource_type", Value::Text("Team".into())),
            ("resource_members_resource_id", Value::I64(source)),
            (
                "resource_members_entity_type",
                Value::Text("namespace".into()),
            ),
            ("resource_members_entity_id", Value::Text("41".into())),
            (
                "resource_members_entity_display_name",
                Value::Text("alpha".into()),
            ),
            ("resource_members_user_id", Value::I64(user_id)),
            ("resource_members_role", Value::Text("Viewer".into())),
            ("resource_members_status", Value::Text("approved".into())),
            ("resource_members_invited_by_user_id", Value::I64(0)),
            ("resource_members_share_link_id", Value::I64(0)),
            ("resource_members_reviewed_by_user_id", Value::I64(0)),
            ("resource_members_reviewed_at", Value::Null),
            ("resource_members_copied_resource_id", Value::I64(0)),
            ("resource_members_requested_at", Value::Null),
            ("resource_members_created_at", Value::DateTime),
            ("resource_members_updated_at", Value::DateTime),
        ]
    }

    #[tokio::test]
    async fn group_agent_members_keep_first_position_and_last_value() {
        let db = MysqlRows::start_results(|sql| {
            if sql.contains("kinds.kind = 'Team' AND kinds.namespace = 'alpha'") {
                return (kind(1, "Team", "unused", "{}"), Vec::new());
            }
            if sql.contains("FROM namespace") {
                let row = vec![
                    ("namespace_id", Value::I64(41)),
                    ("namespace_name", Value::Text("alpha".into())),
                ];
                return (row.clone(), vec![row]);
            }
            if sql.contains(
                "resource_members.entity_type = 'namespace' \
                 AND resource_members.entity_id = '41'",
            ) {
                let rows = vec![
                    member(10, 2, 8),
                    member(30, 9, 8),
                    member(20, 2, 18),
                    member(40, 99, 8),
                ];
                return (rows[0].clone(), rows);
            }
            if sql.contains("FROM kinds") && sql.contains("kinds.id IN") {
                let rows = vec![kind(9, "Team", "nine", "{}"), kind(2, "Team", "two", "{}")];
                return (rows[0].clone(), rows);
            }
            let rows = if sql.contains("FROM users") {
                vec![vec![("users_user_name", Value::Text("publisher".into()))]]
            } else if sql.contains("FROM marketplace_resources") {
                vec![vec![("marketplace_resources_install_count", Value::I64(4))]]
            } else if sql.contains("LIMIT 1") {
                vec![vec![("resource_members_id", Value::I64(1))]]
            } else {
                Vec::new()
            };
            (
                rows.first().cloned().unwrap_or_else(|| member(0, 0, 0)),
                rows,
            )
        })
        .await;
        let reader = Reader {
            mysql: &db.mysql,
            erp: ErpContext {
                erp: &NoopErpProvider,
                redis: None,
            },
            user_id: 7,
            user_name: "caller",
        };

        let items = reader.agents("alpha").await.unwrap();

        assert_eq!(
            items
                .iter()
                .map(|item| (item.id, item.user_id, item.listing_id))
                .collect::<Vec<_>>(),
            [(20, 18, 2), (30, 8, 9)]
        );
        let queries = db.queries();
        assert_eq!(queries.len(), 12);
        assert_eq!(
            queries
                .iter()
                .filter(|sql| sql.contains("kinds.id IN"))
                .count(),
            1
        );
        assert_eq!(
            queries
                .iter()
                .filter(|sql| sql.contains("entity_id = '41'"))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn renders_all_bindings_before_eliminating_owned_skill_names() {
        let db=MysqlRows::start_results(|sql| {
            let rows=if sql.contains("kinds.user_id = 7") {
                return (kind(1,"SkillBinding","unused","{}"),Vec::new());
            } else if sql.contains("FROM users") {
                vec![vec![("users_user_name", Value::Text("publisher".into()))]]
            } else if sql.contains("FROM marketplace_resources") {
                vec![vec![("marketplace_resources_install_count",Value::I64(6))]]
            } else if sql.contains("kinds.id IN") {
                vec![kind(2,"Skill","duplicate","{}"),kind(3,"Skill","other","{}")]
            } else if sql.contains("kinds.kind = 'SkillBinding'") {
                [2,3].into_iter().map(|id|kind(20+id,"SkillBinding","binding",&serde_json::json!({"spec":{"targetType":"group","targetId":"alpha","skillRef":{"skillId":id}}}).to_string())).collect()
            } else {
                vec![kind(1,"Skill","duplicate","{}")]
            };
            (rows[0].clone(),rows)
        }).await;
        let reader = Reader {
            mysql: &db.mysql,
            erp: ErpContext {
                erp: &NoopErpProvider,
                redis: None,
            },
            user_id: 7,
            user_name: "caller",
        };
        let items = reader.skills("alpha", true).await.unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].installed_reference.ownership, Some("group"));
        assert_eq!(items[1].id, 23);
        assert_eq!(items[1].listing_id, 3);
        assert_eq!(items[1].installed_reference.skill_id, Some(3));
        assert_eq!(items[1].listing.install_count, 6);
        assert_eq!(
            items[1].listing.publisher_user_name.as_deref(),
            Some("publisher")
        );
        assert!(!items[1].listing.is_installed);
        let queries = db.queries();
        assert_eq!(queries.len(), 12);
        for i in [1, 6, 9] {
            assert!(queries[i].contains("FROM users"));
            assert!(queries[i + 1].contains("FROM marketplace_resources"));
            assert!(queries[i + 2].contains("kinds.namespace = 'default'"));
        }
    }
}
