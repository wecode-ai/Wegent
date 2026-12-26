// SPDX-License-Identifier: Apache-2.0

//! Resolve the newest permitted default-namespace Team without fetching
//! unrelated Team documents or doing a permission query per candidate.

use super::{KindCacheStore, KindRow, repo, reporter_or_above};
use crate::permissions::ResolutionPurpose;
use crate::request_sql::RequestSql;
use brz_mysql::{Mysql, MysqlResult};
use brz_redis::Redis;
use std::collections::HashMap;

#[derive(Clone, Copy)]
struct Candidate {
    rank: usize,
    id: i64,
    owner: i64,
}

#[derive(Default)]
struct Bindings {
    ids: Vec<String>,
    // One matched entity grants the newest eligible Team bearing that ID.
    newest: HashMap<String, Candidate>,
}

#[derive(Default)]
struct Grants {
    winner: Option<Candidate>,
    order: Vec<String>,
    entities: HashMap<String, Bindings>,
}

impl Grants {
    fn collect(rows: Vec<repo::TeamGrant>) -> Self {
        let mut grants = Self::default();
        for (rank, row) in rows.into_iter().enumerate() {
            let team = Candidate {
                rank,
                id: row.team_id,
                owner: row.owner_id,
            };
            if let Some(role) = row.direct_role {
                if role.is_empty() || reporter_or_above(&role) {
                    grants.winner = Some(team);
                    // Later grants cannot beat this direct share.
                    break;
                }
                continue;
            }
            let (Some(kind), Some(id), Some(role)) =
                (row.entity_type, row.entity_id, row.entity_role)
            else {
                continue;
            };
            if kind.is_empty() || id.is_empty() || !reporter_or_above(&role) {
                continue;
            }
            // The namespace resolver compares numeric IDs, including padded aliases.
            let id = if kind == "namespace" {
                let Ok(value) = id.trim().parse::<i64>() else {
                    continue;
                };
                value.to_string()
            } else {
                id
            };
            let group = grants.entities.entry(kind.clone()).or_insert_with(|| {
                grants.order.push(kind);
                Bindings::default()
            });
            group.newest.entry(id.clone()).or_insert_with(|| {
                group.ids.push(id);
                team
            });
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
            mut winner,
            order,
            entities,
        } = Grants::collect(rows);
        if let Some(resolvers) = self.resolvers {
            for kind in order {
                let group = &entities[&kind];
                let best = group.newest[&group.ids[0]];
                if winner.is_some_and(|team| team.rank < best.rank) {
                    break;
                }
                let matched = resolvers
                    .match_bindings_on(
                        &mut &*self.mysql,
                        self.redis,
                        user_id,
                        &kind,
                        &group.ids,
                        ResolutionPurpose::ResourceAccess,
                    )
                    .await?;
                for id in matched {
                    if let Some(&team) = group.newest.get(&id)
                        && winner.is_none_or(|current| team.rank < current.rank)
                    {
                        winner = Some(team);
                    }
                }
            }
        }
        let Some(team) = winner else {
            return Ok(None);
        };
        repo::authorized_team_on(sql, team.id, team.owner, name).await
    }
}
