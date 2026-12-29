// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::resource_library_listings::repository::escape_sql_like;
use crate::resource_library_listings::service::{effective_capability, listing_publisher_id};
use crate::resource_library_listings::skill_bindings::is_user_default_binding;
use crate::skills::saved_git_location;
use wegent_access::permissions::{effective_roles_for_names, effective_roles_in_groups};

#[derive(Serialize)]
pub(super) struct SkillActions {
    can_edit: bool,
    can_edit_share_scope: bool,
    can_update_from_git: bool,
    can_download: bool,
    can_enable_default: bool,
}

impl SkillActions {
    fn for_source(source: &KindRow, user_id: i64, admin: bool, role: Option<&str>) -> Self {
        let owner = source.kinds_user_id == user_id;
        let personal = source.kinds_namespace == "default";
        let maintainer = !personal && role.is_some_and(|role| has_permission(role, "Maintainer"));
        let manageable = source.kinds_user_id != 0 && (admin || owner || maintainer);
        let spec = source.payload().map(|payload| &payload.spec);
        let git = spec
            .and_then(|spec| spec.source.as_ref())
            .and_then(saved_git_location)
            .is_some();
        let publicly_published = spec
            .and_then(|spec| spec.capability.as_ref())
            .is_some_and(|capability| {
                matches!(&capability.visibility, Some(JsonScalar::Text(value)) if value == "public")
                    && matches!(&capability.publish_status, Some(JsonScalar::Text(value)) if value == "published")
            });
        Self {
            can_edit: manageable,
            can_edit_share_scope: manageable && (admin || maintainer || (personal && owner)),
            can_update_from_git: manageable && git,
            can_download: source.kinds_user_id != 0,
            can_enable_default: owner
                || source.kinds_user_id == 0
                || publicly_published
                || (!personal && role.is_some_and(|role| has_permission(role, "Reporter"))),
        }
    }
}

#[derive(FromMysqlRow)]
struct Candidate {
    install_id: i64,
    skill_id: i64,
    total: i64,
}

#[derive(FromMysqlRow)]
struct Total {
    total: i64,
}

const VISIBLE: &str = "NOT ((JSON_TYPE(JSON_EXTRACT(kinds.json, '$.spec.visible')) = 'BOOLEAN' \
    AND JSON_UNQUOTE(JSON_EXTRACT(kinds.json, '$.spec.visible')) = 'false') IS TRUE)";

fn candidates_sql(readable: &[String], bindings: &[String], keyword: Option<&str>) -> String {
    let quoted = |names: &[String]| {
        names
            .iter()
            .map(|name| quote_literal(name))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let names = quoted(readable);
    let prefix = keyword.map_or_else(String::new, |term| {
        // Keep the indexed name column bare and interpret user wildcards literally.
        let pattern = quote_literal(&format!("{}%", escape_sql_like(term)));
        format!(" AND kinds.name LIKE {pattern} ESCAPE '\\\\'")
    });
    let skill_filter =
        format!("kinds.kind = 'Skill' AND kinds.is_active = true AND {VISIBLE}{prefix}");
    let mut sql = format!(
        "SELECT kinds.id AS install_id, kinds.id AS skill_id, kinds.updated_at AS updated_at \
         FROM kinds WHERE {skill_filter} AND kinds.namespace IN ({names})"
    );
    if bindings.is_empty() {
        return sql;
    }
    let names = quoted(bindings);
    let camel = "JSON_EXTRACT(binding.json, '$.spec.skillRef.skillId')";
    let snake = "JSON_EXTRACT(binding.json, '$.spec.skillRef.skill_id')";
    let chosen = format!("COALESCE(NULLIF({camel}, CAST('null' AS JSON)), {snake})");
    let text = format!("TRIM(JSON_UNQUOTE({chosen}))");
    let source_id = format!(
        "CASE WHEN JSON_TYPE({chosen}) IN ('DOUBLE', 'DECIMAL') \
              THEN CAST(TRUNCATE({text}, 0) AS SIGNED) \
              WHEN {text} REGEXP '^[+]?[0-9]+$' THEN CAST({text} AS SIGNED) END"
    );
    sql.push_str(&format!(
        " UNION ALL SELECT binding.id, kinds.id, binding.updated_at FROM kinds AS binding \
         JOIN kinds ON kinds.id = ({source_id}) \
         WHERE binding.kind = 'SkillBinding' AND binding.is_active = true \
         AND binding.namespace IN ({names}) AND kinds.namespace <> binding.namespace \
         AND CAST(JSON_UNQUOTE(JSON_EXTRACT(binding.json, '$.spec.targetType')) AS BINARY) = 'group' \
         AND CAST(JSON_UNQUOTE(JSON_EXTRACT(binding.json, '$.spec.targetId')) AS BINARY) \
             = CAST(binding.namespace AS BINARY) AND {skill_filter}"
    ));
    sql
}

pub(super) async fn list(
    state: &ResourceLibraryState,
    reader: &Reader<'_, impl Mysql>,
    params: &Params,
    memberships: &[GroupRoleEntry],
    admin: bool,
) -> MysqlResult<InstallList> {
    let readable = readable_groups(memberships, &params.groups);
    if readable.is_empty() {
        return Ok(paginate(Vec::new(), params));
    }
    let binding_memberships = memberships
        .iter()
        .filter(|entry| entry.source_entity_type.as_deref() != Some("namespace"))
        .cloned()
        .collect::<Vec<_>>();
    let binding_roles: HashMap<_, _> =
        effective_roles_in_groups(&binding_memberships, &params.groups)
            .into_iter()
            .collect();
    let bindings = readable
        .iter()
        .filter(|name| {
            binding_roles
                .get(*name)
                .is_some_and(|role| has_permission(role, "Reporter"))
        })
        .cloned()
        .collect::<Vec<_>>();
    let sql = candidates_sql(&readable, &bindings, params.keyword.as_deref());
    let offset = (params.page - 1).saturating_mul(params.limit);
    let rows: Vec<Candidate> = reader
        .mysql
        .fetch_all(
            format!(
                "SELECT install_id, skill_id, CAST(COUNT(*) OVER () AS SIGNED) AS total \
         FROM ({sql}) AS candidates ORDER BY updated_at DESC, install_id DESC \
         LIMIT {} OFFSET {offset}",
                params.limit,
            ),
            (),
        )
        .await?;
    let total = if let Some(row) = rows.first() {
        row.total
    } else if offset != 0 {
        let total: Total = reader
            .mysql
            .fetch_one(
                format!("SELECT CAST(COUNT(*) AS SIGNED) AS total FROM ({sql}) AS candidates"),
                (),
            )
            .await?;
        total.total
    } else {
        0
    };
    let items = if rows.is_empty() {
        Vec::new()
    } else {
        render_page(state, reader, admin, rows, &params.groups, binding_roles).await?
    };
    Ok(InstallList {
        items,
        total: total as usize,
        page: params.page,
        limit: params.limit,
    })
}

fn readable_groups(memberships: &[GroupRoleEntry], groups: &[String]) -> Vec<String> {
    effective_roles_in_groups(memberships, groups)
        .into_iter()
        .filter_map(|(group, role)| has_permission(&role, "Reporter").then_some(group))
        .collect()
}

async fn render_page(
    state: &ResourceLibraryState,
    reader: &Reader<'_, impl Mysql>,
    admin: bool,
    rows: Vec<Candidate>,
    requested_groups: &[String],
    mut roles: HashMap<String, String>,
) -> MysqlResult<Vec<Install>> {
    let ids = rows
        .iter()
        .flat_map(|row| [row.install_id, row.skill_id])
        .collect::<BrzHashSet<_>>();
    let kinds: Vec<KindRow> = reader
        .mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id IN ({})",
                int_list(ids)
            ),
            (),
        )
        .await?;
    let kinds = source_index(&kinds);
    let sources = rows
        .iter()
        .filter_map(|row| kinds.get(&row.skill_id).copied())
        .filter(|source| source.kinds_is_active != 0 && source.kinds_kind == "Skill")
        .map(|source| (source.kinds_id, source))
        .collect::<HashMap<_, _>>();
    let requested: BrzHashSet<_> = requested_groups.iter().map(String::as_str).collect();
    let other_namespaces = sources
        .values()
        .filter(|source| {
            source.kinds_namespace != "default"
                && !requested.contains(&source.kinds_namespace.as_str())
        })
        .map(|source| source.kinds_namespace.clone())
        .collect::<BrzHashSet<_>>();
    roles.extend(
        effective_roles_for_names(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            reader.user_id,
            &other_namespaces.into_iter().collect::<Vec<_>>(),
            false,
        )
        .await?,
    );
    let metadata = PageMetadata::load(reader.mysql, reader.user_id, &sources).await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let (Some(source), Some(origin)) = (sources.get(&row.skill_id), kinds.get(&row.install_id))
        else {
            continue;
        };
        let kind = if row.install_id == row.skill_id {
            "Skill"
        } else {
            "SkillBinding"
        };
        if origin.kinds_is_active == 0 || origin.kinds_kind != kind {
            continue;
        }
        let actions = SkillActions::for_source(
            source,
            reader.user_id,
            admin,
            roles.get(&source.kinds_namespace).map(String::as_str),
        );
        let projection = Source::from(*source);
        let listing = project_listing(
            reader.mysql,
            &reader.erp,
            &projection,
            reader.user_id,
            metadata.context(&projection, actions.can_enable_default),
        )
        .await?;
        let mut install = reader.install_from_listing(
            &origin.kinds_namespace,
            source,
            Origin::kind(origin, kind),
            listing,
        );
        install.skill_author = source
            .payload()
            .and_then(|payload| payload.spec.author.as_ref()?.as_str())
            .map(str::to_owned);
        install.skill_actions = Some(actions);
        items.push(install);
    }
    Ok(items)
}

fn int_list(ids: impl IntoIterator<Item = i64>) -> String {
    ids.into_iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

#[derive(FromMysqlRow)]
struct PublisherName {
    id: i64,
    user_name: String,
}

#[derive(FromMysqlRow)]
struct InstallCount {
    kind_id: i64,
    install_count: i64,
}

#[derive(Default)]
struct PageMetadata {
    publishers: HashMap<i64, String>,
    counts: HashMap<i64, i64>,
    defaults: BrzHashSet<i64>,
}

impl PageMetadata {
    async fn load(
        mysql: &impl Mysql,
        user_id: i64,
        sources: &HashMap<i64, &KindRow>,
    ) -> MysqlResult<Self> {
        if sources.is_empty() {
            return Ok(Self::default());
        }
        let publishers = sources
            .values()
            .map(|row| {
                let source = Source::from(*row);
                listing_publisher_id(&source, &effective_capability(&source))
            })
            .filter(|id| *id > 0)
            .collect::<BrzHashSet<_>>();
        let names: Vec<PublisherName> = if publishers.is_empty() {
            Vec::new()
        } else {
            mysql
                .fetch_all(
                    format!(
                        "SELECT id, user_name FROM users WHERE id IN ({})",
                        int_list(publishers)
                    ),
                    (),
                )
                .await?
        };
        let counts: Vec<InstallCount> = mysql.fetch_all(format!(
            "SELECT kind_id, install_count FROM marketplace_resources WHERE kind_id IN ({})",
            int_list(sources.keys().copied()),
        ), ()).await?;
        let defaults = page_default_ids(mysql, user_id, sources.keys().copied()).await?;
        Ok(Self {
            publishers: names
                .into_iter()
                .map(|row| (row.id, row.user_name))
                .collect(),
            counts: counts
                .into_iter()
                .map(|row| (row.kind_id, row.install_count))
                .collect(),
            defaults,
        })
    }

    fn context(&self, source: &Source<'_>, can_enable_default: bool) -> ListingContext<'_> {
        let publisher_id = listing_publisher_id(source, &effective_capability(source));
        ListingContext::GroupSkill {
            publisher_name: self.publishers.get(&publisher_id).map(String::as_str),
            install_count: self.counts.get(&source.id).copied().unwrap_or_default(),
            is_installed: can_enable_default && self.defaults.contains(&source.id),
        }
    }
}

async fn page_default_ids(
    mysql: &impl Mysql,
    user_id: i64,
    ids: impl Iterator<Item = i64>,
) -> MysqlResult<BrzHashSet<i64>> {
    let names = ids
        .map(|id| (format!("user-{user_id}-skill-{id}"), id))
        .collect::<HashMap<_, _>>();
    let names_sql = names
        .keys()
        .map(|name| quote_literal(name))
        .collect::<Vec<_>>()
        .join(", ");
    let rows: Vec<KindRow> = mysql
        .fetch_all(
            format!(
                "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {user_id} \
         AND kinds.kind = 'SkillBinding' AND kinds.namespace = 'default' \
         AND kinds.is_active = true AND kinds.name IN ({names_sql})",
            ),
            (),
        )
        .await?;
    let target = format!("user:{user_id}");
    Ok(rows
        .iter()
        .filter_map(|row| {
            let payload = row.payload()?;
            let id = extract_skill_id(payload)?;
            (names.get(&row.kinds_name) == Some(&id) && is_user_default_binding(payload, &target))
                .then_some(id)
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use wegent_backend_test_support::mysql_rows::MysqlRows;

    #[tokio::test]
    async fn git_actions_depend_on_source_membership_and_complete_git_location() {
        let db = MysqlRows::start_results(|_| {
            let rows = vec![
                super::super::tests::kind(7, "Skill", "demo", r#"{"spec":{"tags":"legacy","source":{"type":"git","repo_url":"https://example.com/demo","skill_path":"demo"}}}"#),
                super::super::tests::kind(8, "Skill", "draft", r#"{"spec":{"source":{"type":"git","repo_url":"https://example.com/demo","skill_path":" "}}}"#),
            ];
            (rows[0].clone(), rows)
        }).await;
        let rows: Vec<KindRow> = db.mysql.fetch_all("SELECT 1", ()).await.unwrap();
        let developer = SkillActions::for_source(&rows[0], 19, false, Some("Developer"));
        assert!(!developer.can_edit && !developer.can_update_from_git);
        assert!(developer.can_download && developer.can_enable_default);
        let maintainer = SkillActions::for_source(&rows[0], 19, false, Some("Maintainer"));
        assert!(
            maintainer.can_edit
                && maintainer.can_edit_share_scope
                && maintainer.can_update_from_git
        );
        let owner = SkillActions::for_source(&rows[0], 15, false, Some("Developer"));
        assert!(owner.can_edit && owner.can_update_from_git && !owner.can_edit_share_scope);
        assert!(
            !SkillActions::for_source(&rows[1], 19, false, Some("Maintainer")).can_update_from_git
        );
    }
}
