// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use futures_util::TryStreamExt;
use sha2::{Digest, Sha256};
use std::sync::Arc;

use super::*;

/// All selections in a turn use the same authorized identity and Team namespace.
/// A matching name alone does not identify a resolved Skill.
#[derive(Ord, PartialOrd, Eq, PartialEq)]
struct Grant {
    name: String,
    reference: Option<(i64, String, bool, Option<String>)>,
}

struct Download {
    plan: Arc<SkillDeploymentPlan>,
    role: String,
    aliases: Vec<String>,
}

#[derive(Default)]
pub(super) struct Selection {
    pub aliases: BTreeMap<String, BTreeMap<String, String>>,
    downloads: BTreeMap<Grant, Download>,
    // No per-member manifest or previous turn's ETag in this staging area.
    _stage: Option<tempfile::TempDir>,
}

impl Selection {
    pub(super) fn prepare(
        request: &ExecutionRequest,
        destination: &Path,
        workspace_skills: &Path,
    ) -> Result<Self, String> {
        let stage = tempfile::tempdir().map_err(|e| e.to_string())?;
        let options = SkillDeploymentOptions {
            skills_dir: stage.path().to_owned(),
            clear_cache: false,
            skip_existing: false,
        };
        let member = member_skill_request(request);
        let mut occupied = primary_bot(request)
            .map(|bot| collect_skill_names_for_deployment(bot, request))
            .unwrap_or_default()
            .into_iter()
            .map(|name| name.to_ascii_lowercase())
            .collect::<BTreeSet<_>>();
        let mut selection = Self {
            _stage: Some(stage),
            ..Default::default()
        };
        let roots = if destination == workspace_skills {
            &[destination][..]
        } else {
            &[destination, workspace_skills][..]
        };
        for bot in request.bot.as_array().into_iter().flatten().skip(1) {
            if !nonempty_grant(bot.get("skills")) {
                continue;
            }
            let role = native_role_name(bot);
            let plan =
                build_skill_deployment_plan(bot, &member, options.clone()).ok_or_else(|| {
                    format!("Missing shared Skill download credentials for member {role}")
                })?;
            selection.add(role, Arc::new(plan), &mut occupied, roots)?;
        }
        Ok(selection)
    }

    fn add(
        &mut self,
        role: String,
        plan: Arc<SkillDeploymentPlan>,
        occupied: &mut BTreeSet<String>,
        roots: &[&Path],
    ) -> Result<(), String> {
        let mut names = BTreeMap::new();
        for name in &plan.skills {
            validate_skill_name(name)?;
            let reference = plan.resolved_skill_map.get(name);
            let input = json!([
                role,
                name,
                reference.map(|r| (r.skill_id, &r.namespace, &r.content_hash))
            ]);
            let digest = format!("{:x}", Sha256::digest(input.to_string().as_bytes()));
            let alias = reserve_alias(&digest, occupied, roots)?;
            let grant = Grant {
                name: name.clone(),
                reference: reference.map(|r| {
                    (
                        r.skill_id,
                        r.namespace.clone(),
                        r.is_public,
                        r.content_hash.clone(),
                    )
                }),
            };
            self.downloads
                .entry(grant)
                .or_insert_with(|| Download {
                    plan: Arc::clone(&plan),
                    role: role.clone(),
                    aliases: Vec::new(),
                })
                .aliases
                .push(alias.clone());
            names.insert(name.clone(), alias);
        }
        self.aliases.insert(role, names);
        Ok(())
    }

    pub(super) async fn deploy(
        self,
        request: &ExecutionRequest,
        directory: &Path,
    ) -> Result<(), String> {
        if self.downloads.is_empty() {
            return Ok(());
        }
        let client = backend_http_client()?;
        let api = request_api_base_url(request);
        stream::iter(self.downloads)
            .map(|(grant, job)| {
                let client = &client;
                let api = &api;
                async move {
                    let name = &grant.name;
                    let reference = job.plan.resolved_skill_map.get(name);
                    let result =
                        download_skill(client, &job.plan, name, reference, api, false).await;
                    let installed = result
                        .map_err(|error| safe_skill_deployment_reason(&error))
                        .and_then(|result| {
                            result.installed.ok_or_else(|| {
                                result
                                    .failure_reason
                                    .unwrap_or_else(|| "Missing Skill archive".into())
                            })
                        })
                        .map_err(|reason| {
                            format!(
                                "Member {}: required Skill deployment failed: {name} ({reason})",
                                job.role
                            )
                        })?;
                    let source = installed.staging.path().join(name);
                    for alias in job.aliases {
                        crate::services::workbench::link_package(&source, &directory.join(alias))?;
                    }
                    Ok::<(), String>(())
                }
            })
            .buffer_unordered(skill_download_concurrency())
            .try_collect()
            .await
    }
}

fn reserve_alias(
    digest: &str,
    occupied: &mut BTreeSet<String>,
    roots: &[&Path],
) -> Result<String, String> {
    'candidate: for length in (24..=digest.len()).step_by(8) {
        let alias = format!("wegent-role-{}", &digest[..length]);
        if occupied.contains(&alias) {
            continue;
        }
        for root in roots {
            match fs::symlink_metadata(root.join(&alias)) {
                Ok(_) => continue 'candidate,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(format!("failed to check member Skill alias: {error}")),
            }
        }
        occupied.insert(alias.clone());
        return Ok(alias);
    }
    Err("member Skill alias conflicts with existing Skills".into())
}

#[cfg(test)]
#[test]
fn alias_preserves_primary_home_and_workspace_skill_entries() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let digest = "0123456789abcdef".repeat(4);
    let primary = format!("wegent-role-{}", &digest[..24]);
    let existing = format!("wegent-role-{}", &digest[..32]);
    let workspace_alias = format!("wegent-role-{}", &digest[..40]);
    fs::create_dir(home.path().join(&existing)).unwrap();
    fs::create_dir(workspace.path().join(&workspace_alias)).unwrap();
    let mut occupied = BTreeSet::from([primary]);
    assert_eq!(
        reserve_alias(&digest, &mut occupied, &[home.path(), workspace.path()]).unwrap(),
        format!("wegent-role-{}", &digest[..48])
    );
    assert!(home.path().join(existing).is_dir());
    assert!(workspace.path().join(workspace_alias).is_dir());
}
