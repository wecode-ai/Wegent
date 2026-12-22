// SPDX-License-Identifier: Apache-2.0
use super::super::{SkillTarget, db};
use super::{
    FastApiError, ResourceLibraryState, archive, persist_git_skill, provider, reserve_download,
};
use crate::http_compat::validation::{Rule, required, validate};
use crate::skills::saved_git_location;
use brz_mysql::{FromMysqlRow, Json};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use wegent_identity::auth::SessionUser;

#[derive(Default)]
struct BatchResult {
    success: Vec<Value>,
    skipped: Vec<Value>,
    failed: Vec<Value>,
}

#[derive(FromMysqlRow)]
struct BatchSkill {
    id: i64,
    name: String,
    namespace: String,
    git_source: Option<Json<Value>>,
}

impl BatchResult {
    fn response(self) -> Value {
        json!({
            "total_success": self.success.len(),
            "total_skipped": self.skipped.len(),
            "total_failed": self.failed.len(),
            "success": self.success,
            "skipped": self.skipped,
            "failed": self.failed,
        })
    }

    fn skip(&mut self, id: i64, name: Option<&str>, reason: &str) {
        self.skipped
            .push(json!({"id": id, "name": name, "reason": reason}));
    }

    fn fail(&mut self, skill: &BatchSkill, error: &str) {
        self.failed
            .push(json!({"id": skill.id, "name": skill.name, "error": error}));
    }
}

type RepositorySkills<'a> = (&'a str, Vec<(&'a BatchSkill, &'a str)>);

fn requested_ids(mut body: Value) -> Result<Vec<i64>, FastApiError> {
    validate(
        &mut body,
        &[required("skill_ids", Rule::List(&Rule::Integer))],
    )?;
    serde_json::from_value(body["skill_ids"].take()).map_err(|_| FastApiError::internal())
}

#[brz_http_server::post("/api/v1/kinds/skills/git/batch-update")]
async fn batch_update(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Value, FastApiError> {
    let skill_ids = requested_ids(body)?;
    let mut result = BatchResult::default();
    if skill_ids.is_empty() {
        return Ok(result.response());
    }
    let owner = i64::from(user.0.id);
    let unique: Vec<_> = skill_ids
        .iter()
        .copied()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut rows = Vec::new();
    for chunk in unique.chunks(200) {
        let ids = chunk
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        let batch: Vec<BatchSkill> = state.mysql.fetch_all(
            format!(
                "SELECT id, name, namespace, JSON_EXTRACT(json, '$.spec.source') AS git_source \
                 FROM kinds WHERE id IN ({ids}) AND user_id = ? AND kind = 'Skill' AND is_active = true"
            ), (owner,)
        ).await.map_err(db)?;
        rows.extend(batch);
    }
    for (repo, skills) in group_skills(&skill_ids, &rows, &mut result) {
        update_repository(state, owner, repo, skills, &mut result).await;
    }
    Ok(result.response())
}

fn group_skills<'a>(
    ids: &[i64],
    skills: &'a [BatchSkill],
    result: &mut BatchResult,
) -> Vec<RepositorySkills<'a>> {
    let by_id: BTreeMap<_, _> = skills.iter().map(|skill| (skill.id, skill)).collect();
    let mut positions = BTreeMap::new();
    let mut repositories: Vec<RepositorySkills<'a>> = Vec::new();
    for &id in ids {
        let Some(skill) = by_id.get(&id).copied() else {
            result.skip(id, None, "Skill not found");
            continue;
        };
        let source = skill.git_source.as_ref().map(|source| &source.0);
        let Some(source) = source.filter(|source| source["type"] == "git") else {
            result.skip(
                id,
                Some(&skill.name),
                "Skill was not imported from Git repository",
            );
            continue;
        };
        let Some((repo, path)) = saved_git_location(source) else {
            result.skip(
                id,
                Some(&skill.name),
                "Skill source information is incomplete",
            );
            continue;
        };
        let position = positions.entry(repo).or_insert_with(|| {
            let index = repositories.len();
            repositories.push((repo, Vec::new()));
            index
        });
        repositories[*position].1.push((skill, path));
    }
    repositories
}

async fn update_repository(
    state: &ResourceLibraryState,
    owner: i64,
    repo: &str,
    skills: Vec<(&BatchSkill, &str)>,
    result: &mut BatchResult,
) {
    let archive = async {
        let permit = reserve_download()?;
        let (content, owner_name) = provider::download(state, owner, repo).await?;
        let paths = skills.iter().map(|(_, path)| *path);
        Ok::<_, FastApiError>((archive::open(content, permit, paths).await?, owner_name))
    }
    .await;
    let (archive, owner_name) = match archive {
        Ok(value) => value,
        Err(error) => {
            let detail = error_message(&error);
            let detail = if detail == "Invalid repository structure: no root directory found" {
                detail
            } else {
                format!("Failed to download repository: {detail}")
            };
            for (skill, _) in skills {
                result.fail(skill, &detail);
            }
            return;
        }
    };
    let mut remaining = skills.into_iter();
    let mut archive = Some(archive);
    while let (Some((skill, path)), Some(repository)) = (remaining.next(), archive.as_ref()) {
        let prepared = repository.pack(path).await;
        if remaining.len() == 0 {
            drop(archive.take());
        }
        let updated = async {
            let (filename, package) = prepared?;
            let target = SkillTarget {
                id: skill.id,
                owner,
                name: &skill.name,
                namespace: &skill.namespace,
            };
            persist_git_skill(state, target, repo, path, &filename, package, &owner_name).await
        }
        .await;
        match updated {
            Ok(skill) => result.success.push(skill),
            Err(error) => result.fail(skill, &error_message(&error)),
        }
    }
}

fn error_message(error: &FastApiError) -> String {
    error
        .detail_message()
        .unwrap_or("Internal server error")
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_raw_sources_and_keeps_per_skill_skip_order() {
        let skill = |id, source| BatchSkill {
            id,
            name: format!("skill-{id}"),
            namespace: "default".to_owned(),
            git_source: Some(Json(source)),
        };
        let git = |repo, path| json!({"type":"git","repo_url":repo,"skill_path":path});
        let skills = [
            skill(1, git("first", "one")),
            skill(2, git("second", "two")),
            skill(3, git("first", "")),
            skill(4, json!({"type":"upload"})),
            skill(5, git("first", "five")),
        ];
        let mut result = BatchResult::default();
        let grouped = group_skills(&[5, 2, 9, 1, 3, 4], &skills, &mut result);
        assert_eq!(grouped[0].0, "first");
        assert_eq!(
            grouped[0]
                .1
                .iter()
                .map(|(skill, path)| (skill.id, *path))
                .collect::<Vec<_>>(),
            [(5, "five"), (1, "one")]
        );
        assert_eq!(grouped[1].0, "second");
        assert_eq!(
            result.skipped[0],
            json!({"id":9,"name":null,"reason":"Skill not found"})
        );
        assert_eq!(
            result.skipped[1]["reason"],
            "Skill source information is incomplete"
        );
        assert_eq!(
            result.skipped[2]["reason"],
            "Skill was not imported from Git repository"
        );
    }

    #[test]
    fn validates_batch_ids_and_retains_order_and_duplicates() {
        assert_eq!(
            requested_ids(json!({"skill_ids": [8, "2", 8]})).unwrap(),
            [8, 2, 8]
        );
        let invalid = requested_ids(json!({"skill_ids": [1, "invalid"]})).unwrap_err();
        assert_eq!(
            invalid.body_json()["errors"][0]["loc"],
            json!(["body", "skill_ids", 1])
        );
        assert!(requested_ids(json!({})).is_err());
    }

    #[test]
    fn registers_batch_update_with_the_gateway() {
        const POST: u16 = 1 << 5;
        assert!(
            crate::registered_routes()
                .iter()
                .any(
                    |(route, methods)| *route == "/api/v1/kinds/skills/git/batch-update"
                        && methods & POST != 0
                )
        );
    }
}
