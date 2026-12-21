// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! MySQL data access for `GET /api/users/recent-teams`
//! (`team_kinds_service.get_recent_accessible_teams`), mirroring the source
//! SQLAlchemy renderings token for token: the two-extract recent-task
//! projection and the tuple-IN literal lists inlined as COM_QUERY text (the
//! source renders the kind refs as inline literals). The accessible-team
//! fallback reuses the shared `team_union` renderer.
use crate::sql_support::quote_sql_literal;
use brz_json::OpaqueJson;
use brz_mysql::{FromMysqlRow, Json, MysqlResult, MysqlRow, MysqlTransaction};

use super::super::teams_repository::KIND_COLUMNS;
use wegent_python_compat::py_str_set_order::{
    PyStrPairSetOrder,
    TupleField::{Int, Str},
    tuple_set_order,
};

/// `(name, namespace, owner_id)` kind reference extracted from recent tasks
/// (`_get_recent_team_refs`). `owner_id` is `None` for refs without a usable
/// `user_id`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TeamRef {
    pub name: String,
    pub namespace: String,
    pub owner_id: Option<i64>,
}

/// One `kinds` Team row (`_query_recent_team_kinds` / recent-kind lookup).
#[derive(Debug, FromMysqlRow)]
pub struct RecentKindRow {
    pub kinds_id: i64,
    pub kinds_user_id: i64,
    pub kinds_name: String,
    pub kinds_namespace: String,
    pub kinds_json: Json<OpaqueJson>,
}

/// One `list_recent_task_team_refs` row: the two JSON extracts SQLAlchemy
/// labels `anon_1` (`metadata.labels.taskType`) and `anon_2` (`spec.teamRef`),
/// each the raw JSON value or absent when its path is SQL NULL.
pub(crate) struct RecentTaskTeamRef {
    pub(crate) task_type: Option<OpaqueJson>,
    pub(crate) team_ref: Option<OpaqueJson>,
}

/// Decode one recent-team-ref row by the two JSON extracts' SQLAlchemy labels,
/// so a deployment's store may add its own ordering columns around them.
pub(crate) fn decode_recent_task_team_ref(row: &MysqlRow) -> MysqlResult<RecentTaskTeamRef> {
    Ok(RecentTaskTeamRef {
        task_type: row.get::<Json<OpaqueJson>>("anon_1")?.map(|json| json.0),
        team_ref: row.get::<Json<OpaqueJson>>("anon_2")?.map(|json| json.0),
    })
}

/// `_query_recent_team_kinds`: active Teams matching the extracted refs.
///
/// Both tuple predicates use PyMySQL's text protocol. Passing even one
/// argument to the driver would prepare the entire mixed query.
pub async fn query_recent_team_kinds(
    transaction: &mut brz_mysql::MysqlTransactionService,
    refs: &[TeamRef],
) -> MysqlResult<Vec<RecentKindRow>> {
    let Some(statement) = recent_team_kinds_statement(refs) else {
        return Ok(Vec::new());
    };
    transaction.fetch_all(statement, ()).await
}

/// Both the ownerless predicate and the fallback's exclusion filter consume
/// Python sets of (name, namespace) pairs.
pub(super) fn identity_order(
    values: impl IntoIterator<Item = (String, String)>,
) -> Vec<(String, String)> {
    PyStrPairSetOrder::from_values(values).order()
}

fn recent_team_kinds_statement(refs: &[TeamRef]) -> Option<String> {
    if refs.is_empty() {
        return None;
    }
    // SQLAlchemy receives a second set comprehension over exact_refs. Its
    // insertion order is the first set's iteration order, not task recency.
    let exact = tuple_set_order(
        refs.iter()
            .filter_map(|r| Some((r.name.as_str(), r.namespace.as_str(), r.owner_id?))),
        |(name, namespace, owner)| [Str(name), Str(namespace), Int(*owner)],
    );
    let exact = tuple_set_order(
        exact
            .into_iter()
            .map(|(name, namespace, owner)| (owner, "Team", namespace, true, name)),
        |(owner, kind, namespace, active, name)| {
            [
                Int(*owner),
                Str(kind),
                Str(namespace),
                Int(i64::from(*active)),
                Str(name),
            ]
        },
    );
    let ownerless = identity_order(
        refs.iter()
            .filter(|r| r.owner_id.is_none())
            .map(|r| (r.name.clone(), r.namespace.clone())),
    );
    let mut groups = Vec::new();
    if !exact.is_empty() {
        let tuples = exact
            .into_iter()
            .map(|(owner, kind, namespace, active, name)| {
                format!(
                    "({owner}, {}, {}, {}, {})",
                    quote_sql_literal(kind),
                    quote_sql_literal(namespace),
                    i64::from(active),
                    quote_sql_literal(name)
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        groups.push(format!(
            "(kinds.user_id, kinds.kind, kinds.namespace, kinds.is_active, kinds.name) \
             IN ({tuples})"
        ));
    }
    if !ownerless.is_empty() {
        let rows = ownerless
            .iter()
            .map(|(name, namespace)| {
                format!(
                    "({}, {})",
                    quote_sql_literal(name),
                    quote_sql_literal(namespace)
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        groups.push(format!("(kinds.name, kinds.namespace) IN ({rows})"));
    }
    let condition = match groups.as_slice() {
        [group] => group.clone(),
        groups => format!("({})", groups.join(" OR ")),
    };
    Some(format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \n\
         WHERE kinds.kind = 'Team' AND kinds.is_active IS true AND {condition}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reference(name: &str, namespace: &str, owner: Option<i64>) -> TeamRef {
        TeamRef {
            name: name.to_string(),
            namespace: namespace.to_string(),
            owner_id: owner,
        }
    }

    #[test]
    fn quoted_literals_keep_non_ascii_text() {
        assert_eq!(quote_sql_literal("default"), "'default'");
        assert_eq!(quote_sql_literal("a'b\\c"), "'a\\'b\\\\c'");
        // Every byte of a UTF-8 literal must survive: a byte-wise renderer that
        // pushes `byte as char` turns `平台架构周报` into Latin-1 mojibake.
        assert_eq!(quote_sql_literal("平台架构周报"), "'平台架构周报'");
    }

    #[test]
    fn mixed_query_inlines_escaped_ownerless_refs_and_deduplicates_pairs() {
        let pair = reference(r"a'b\c", "空间", None);
        let sql = recent_team_kinds_statement(&[
            pair.clone(),
            reference("bot", "default", Some(2)),
            pair,
        ])
        .unwrap();
        assert!(sql.ends_with(r#"AND ((kinds.user_id, kinds.kind, kinds.namespace, kinds.is_active, kinds.name) IN ((2, 'Team', 'default', 1, 'bot')) OR (kinds.name, kinds.namespace) IN (('a\'b\\c', '空间')))"#));
    }

    #[test]
    fn exact_refs_rehash_the_first_set_before_rendering() {
        // CPython 3.12, PYTHONHASHSEED=1. These tuples collide in the second
        // set, so using input order directly swaps owners 6 and 12.
        let refs = (0..13)
            .map(|n| reference(&format!("example{n}"), "default", Some(n)))
            .collect::<Vec<_>>();
        let sql = recent_team_kinds_statement(&refs).unwrap();
        let expected = [1, 11, 5, 8, 2, 7, 4, 3, 0, 9, 6, 10, 12]
            .map(|n| format!("({n}, 'Team', 'default', 1, 'example{n}')"))
            .join(", ");
        assert!(sql.ends_with(&format!("IN ({expected})")), "{sql}");
    }

    #[test]
    fn ownerless_and_exclusion_sets_use_pair_order() {
        let refs = [
            reference("项目甲", "测试", None),
            reference("alpha", "one", None),
            reference("solo", "two", None),
        ];
        let sql = recent_team_kinds_statement(&refs).unwrap();
        assert!(sql.ends_with("AND (kinds.name, kinds.namespace) IN (('alpha', 'one'), ('solo', 'two'), ('项目甲', '测试'))"),"{sql}");
        assert_eq!(recent_team_kinds_statement(&[]), None);
    }

    #[test]
    fn a_single_exact_ref_group_keeps_the_sqlalchemy_conjunction_shape() {
        let refs = [reference("wegent-chat", "default", Some(0))];
        let sql = recent_team_kinds_statement(&refs).unwrap();
        assert!(
            sql.ends_with(
                "WHERE kinds.kind = 'Team' AND kinds.is_active IS true AND \
                 (kinds.user_id, kinds.kind, kinds.namespace, kinds.is_active, \
                 kinds.name) IN ((0, 'Team', 'default', 1, 'wegent-chat'))"
            ),
            "{sql}"
        );
    }
}
