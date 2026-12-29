// SPDX-License-Identifier: Apache-2.0

//! Resolve the newest permitted default-namespace Team without fetching
//! unrelated Team documents or doing a permission query per candidate.

use super::{KindCacheStore, KindRow, repo, reporter_or_above};
use crate::permissions::ResolutionPurpose;
use crate::request_sql::RequestSql;
use brz_mysql::{Mysql, MysqlResult};
use brz_redis::Redis;
use repo::TeamGrant;
use std::collections::HashMap;

#[derive(Default)]
struct Bindings {
    ids: Vec<String>,
    teams: HashMap<String, Vec<TeamGrant>>,
}

impl Bindings {
    fn authorize(mut self, matched: Vec<String>, teams: &mut Vec<TeamGrant>) {
        for id in matched {
            if let Some(granted) = self.teams.remove(&id) {
                teams.extend(granted);
            }
        }
    }
}

#[derive(Default)]
struct Grants {
    authorized: Vec<TeamGrant>,
    order: Vec<String>,
    entities: HashMap<String, Bindings>,
}

impl Grants {
    fn collect(rows: Vec<repo::TeamGrant>) -> Self {
        let mut grants = Self::default();
        for row in rows {
            if row.entity_type == "user" {
                if row.member_role.is_empty() || reporter_or_above(&row.member_role) {
                    grants.authorized.push(row);
                }
                continue;
            }
            let kind = &row.entity_type;
            if kind.is_empty() || row.entity_id.is_empty() || !reporter_or_above(&row.member_role) {
                continue;
            }
            // The namespace resolver compares numeric IDs, including padded aliases.
            let id = if kind == "namespace" {
                let Ok(value) = row.entity_id.trim().parse::<i64>() else {
                    continue;
                };
                value.to_string()
            } else {
                row.entity_id.clone()
            };
            let group = grants.entities.entry(kind.clone()).or_insert_with(|| {
                grants.order.push(kind.clone());
                Bindings::default()
            });
            group
                .teams
                .entry(id.clone())
                .or_insert_with(|| {
                    group.ids.push(id);
                    Vec::new()
                })
                .push(row);
        }
        grants
    }
}

impl<M: Mysql, R: Redis> KindCacheStore<'_, M, R> {
    pub(super) async fn shared_candidate_on(
        &self,
        sql: &mut dyn RequestSql,
        user_id: i64,
        name: &str,
    ) -> MysqlResult<Option<KindRow>> {
        let rows = repo::shared_team_grants_on(sql, user_id, name).await?;
        let Grants {
            mut authorized,
            order,
            mut entities,
        } = Grants::collect(rows);
        let mut unresolved = Vec::new();
        let mut failure = None;
        if let Some(resolvers) = self.resolvers {
            for kind in order {
                let group = entities.remove(&kind).expect("collected binding type");
                let matched = resolvers
                    .match_bindings_on(
                        &mut &*self.mysql,
                        self.redis,
                        user_id,
                        &kind,
                        &group.ids,
                        ResolutionPurpose::ResourceAccess,
                    )
                    .await;
                match matched {
                    Ok(ids) => group.authorize(ids, &mut authorized),
                    Err(error) => {
                        failure.get_or_insert(error);
                        unresolved.extend(group.teams.into_values().flatten());
                    }
                }
            }
        }
        repo::authorized_team_on(sql, authorized, unresolved, failure, user_id, name).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recheck_keeps_all_direct_and_same_entity_candidates_with_their_owners() {
        let grant = |id, direct: Option<&str>, entity: &str| repo::TeamGrant {
            team_id: id,
            owner_id: id + 1000,
            member_id: id + 100,
            entity_type: if direct.is_some() {
                "user"
            } else {
                "namespace"
            }
            .into(),
            entity_id: entity.into(),
            member_role: direct.unwrap_or("Reporter").into(),
        };
        let mut grants = Grants::collect(vec![
            grant(5, Some("Viewer"), "2"),
            grant(4, Some("Reporter"), "2"),
            grant(3, Some(""), "2"),
            grant(2, None, "2"),
            grant(1, None, "02"),
            grant(6, None, "3"),
        ]);
        let group = grants.entities.remove("namespace").unwrap();
        assert_eq!(group.ids, ["2", "3"]);
        group.authorize(vec!["2".into()], &mut grants.authorized);
        let proofs: Vec<_> = grants
            .authorized
            .iter()
            .map(|row| {
                (
                    row.team_id,
                    row.owner_id,
                    row.member_id,
                    row.entity_type.as_str(),
                    row.entity_id.as_str(),
                    row.member_role.as_str(),
                )
            })
            .collect();
        assert_eq!(
            proofs,
            [
                (4, 1004, 104, "user", "2", "Reporter"),
                (3, 1003, 103, "user", "2", ""),
                (2, 1002, 102, "namespace", "2", "Reporter"),
                (1, 1001, 101, "namespace", "02", "Reporter"),
            ]
        );
    }
}
