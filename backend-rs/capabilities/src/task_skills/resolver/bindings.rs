// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Request-local binding resolution. A team owner and a viewer can have
//! different grants even when their bindings point to the same skill.
use super::{KindCacheStore, repo};
use crate::crd::CrdDocument;
use brz_mysql::{Mysql, MysqlResult};
use brz_redis::Redis;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub(super) struct Defaults(HashMap<i64, Bindings>);

impl Defaults {
    pub(super) async fn get<M: Mysql, R: Redis>(
        &mut self,
        kinds: &KindCacheStore<'_, M, R>,
        user_id: i64,
    ) -> MysqlResult<&Bindings> {
        let entry = self.0.entry(user_id);
        Ok(match entry {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let rows = repo::user_default_bindings(kinds.mysql, user_id).await?;
                let mut bound =
                    Bindings::load(kinds.mysql, rows, "user", &format!("user:{user_id}")).await?;
                bound.retain_accessible(kinds, user_id).await?;
                entry.insert(bound)
            }
        })
    }
}

pub(super) struct Bindings {
    ordered: Vec<(i64, CrdDocument)>,
    skills: HashMap<i64, repo::KindRow>,
}

impl Bindings {
    pub(super) async fn load<M: Mysql>(
        mysql: &M,
        rows: Vec<repo::KindRow>,
        target: &str,
        target_id: &str,
    ) -> MysqlResult<Self> {
        let mut ordered = Vec::new();
        let mut seen = HashSet::new();
        for row in rows {
            let doc = CrdDocument::project_opaque(&row.kinds_json.0);
            if doc.matches_target(target, target_id)
                && let Some(id) = skill_id(&doc)
                && seen.insert(id)
            {
                // Newest binding wins, even if its exceptions later suppress it.
                ordered.push((id, doc));
            }
        }
        let ids: Vec<_> = ordered.iter().map(|(id, _)| *id).collect();
        let skills = repo::active_skills_by_ids(mysql, &ids)
            .await?
            .into_iter()
            .map(|row| (row.kinds_id, row))
            .collect();
        Ok(Self { ordered, skills })
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = (&CrdDocument, &repo::KindRow)> {
        self.ordered
            .iter()
            .filter_map(|(id, doc)| Some((doc, self.skills.get(id)?)))
    }

    async fn retain_accessible<M: Mysql, R: Redis>(
        &mut self,
        kinds: &KindCacheStore<'_, M, R>,
        user_id: i64,
    ) -> MysqlResult<()> {
        let mut groups = HashSet::new();
        let mut restricted = Vec::new();
        for skill in self.skills.values() {
            if !direct_access(skill, user_id) {
                if skill.kinds_namespace != "default" {
                    groups.insert(skill.kinds_namespace.clone());
                }
                restricted.push(skill.kinds_id);
            }
        }
        let grants = reporter_grants(kinds, user_id, groups.into_iter().collect()).await?;
        for id in restricted {
            if grants.get(&self.skills[&id].kinds_namespace) != Some(&true) {
                self.skills.remove(&id);
            }
        }
        Ok(())
    }
}

fn skill_id(doc: &CrdDocument) -> Option<i64> {
    let reference = doc.spec.as_ref()?.skill_ref.as_ref()?;
    reference
        .skill_id
        .as_ref()
        .or(reference.legacy_skill_id.as_ref())?
        .integer_or_truncated_float()
}

pub(super) fn direct_access(skill: &repo::KindRow, user_id: i64) -> bool {
    skill.kinds_user_id == user_id
        || skill.kinds_user_id == 0
        || CrdDocument::project_opaque(&skill.kinds_json.0).is_published_public()
}

async fn reporter_grants<M: Mysql, R: Redis>(
    kinds: &KindCacheStore<'_, M, R>,
    user_id: i64,
    groups: Vec<String>,
) -> MysqlResult<HashMap<String, bool>> {
    if groups.is_empty() {
        return Ok(HashMap::new());
    }
    if let Some(resolvers) = kinds.resolvers {
        return crate::permissions::check_group_permission_for_names(
            kinds.mysql,
            resolvers,
            kinds.redis,
            user_id,
            &groups,
            "Reporter",
        )
        .await;
    }
    let mut grants = HashMap::new();
    for group in groups {
        let allowed = kinds.has_group_reporter_role(&group, user_id).await?;
        grants.insert(group, allowed);
    }
    Ok(grants)
}
