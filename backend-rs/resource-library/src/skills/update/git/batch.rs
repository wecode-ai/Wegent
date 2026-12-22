// SPDX-License-Identifier: Apache-2.0
//! Owner-only batch updates share one download per repository.
use super::{
    FastApiError, KindRow, ResourceLibraryState, SessionUser, Value, apply, download, json,
    location,
};
use crate::resource_library_listings::repository::{KIND_COLUMNS, KindPayloadRow};
use std::collections::HashMap;

#[derive(serde::Deserialize)]
struct Batch {
    skill_ids: Vec<i64>,
}

#[brz_http_server::post("/api/v1/kinds/skills/git/batch-update")]
async fn batch_update(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] current: SessionUser,
    body: Batch,
) -> Result<Value, FastApiError> {
    let owner = i64::from(current.0.id);
    let mut success = Vec::new();
    let mut skipped = Vec::new();
    let mut failed = Vec::new();
    let mut groups: Vec<(String, Vec<(&KindRow, String)>)> = Vec::new();
    let mut positions = HashMap::new();
    let mut skills = HashMap::new();
    for ids in body.skill_ids.chunks(200) {
        let list = ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
        let rows: Vec<KindRow> = state.mysql.fetch_all(
            format!("SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id IN ({list}) AND kinds.user_id = ? AND kinds.kind = 'Skill' AND kinds.is_active = true"),
            (owner,)).await.map_err(super::super::db)?;
        skills.extend(rows.into_iter().map(|row| (row.kinds_id, row)));
    }
    for id in body.skill_ids {
        let Some(skill) = skills.get(&id) else {
            skipped.push(json!({"id":id,"name":null,"reason":"Skill not found"}));
            continue;
        };
        let source = skill
            .payload()
            .and_then(|p| p.spec.source.as_ref())
            .unwrap_or(&Value::Null);
        match location(source, None, &skill.kinds_name) {
            Err(e) => {
                skipped.push(json!({"id":id,"name":skill.kinds_name,"reason":e.detail_message()}))
            }
            Ok((repo, path)) => {
                let index = *positions.entry(repo.to_owned()).or_insert_with(|| {
                    groups.push((repo.to_owned(), Vec::new()));
                    groups.len() - 1
                });
                let path = path.to_owned();
                groups[index].1.push((skill, path));
            }
        }
    }
    for (repo, skills) in groups {
        let downloaded = download(state, owner, &repo).await;
        for (skill, path) in skills {
            let error = match &downloaded {
                Err(e) => format!(
                    "Failed to download repository: {}",
                    e.detail_message().unwrap_or("Repository download failed")
                ),
                Ok(data) => match apply(state, skill, &repo, &path, data).await {
                    Ok(value) => {
                        success.push(value);
                        continue;
                    }
                    Err(e) => e
                        .detail_message()
                        .unwrap_or("Skill update failed")
                        .to_owned(),
                },
            };
            failed.push(json!({"id":skill.kinds_id,"name":skill.kinds_name,"error":error}));
        }
    }
    Ok(
        json!({"total_success":success.len(),"total_skipped":skipped.len(),"total_failed":failed.len(),
        "success":success,"skipped":skipped,"failed":failed}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selected_location_reuses_only_the_matching_saved_url() {
        let saved = json!({"type":"git","repo_url":"https://example:placeholder@git.example.org/a/b?ref=1","skill_path":"old/demo"});
        let mut input = super::super::Selected {
            repo_url: "https://git.example.org/a/b".into(),
            skill_path: "new/demo".into(),
        };
        assert_eq!(
            location(&saved, Some(&input), "demo").unwrap(),
            (saved["repo_url"].as_str().unwrap(), "new/demo")
        );
        input.repo_url.push_str("-other");
        assert_eq!(
            location(&saved, Some(&input), "demo").unwrap().0,
            input.repo_url
        );
        assert!(location(&saved, Some(&input), "other").is_err());
        assert!(
            location(
                &json!({"type":"git","repo_url":"a","skill_path":" "}),
                None,
                "demo"
            )
            .is_err()
        );
        assert!(location(&Value::Null, None, "demo").is_err());
    }
}
