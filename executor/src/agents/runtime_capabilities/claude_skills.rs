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
    pub(super) fn prepare(request: &ExecutionRequest) -> Result<Self, String> {
        let stage = tempfile::tempdir().map_err(|e| e.to_string())?;
        let options = SkillDeploymentOptions {
            skills_dir: stage.path().to_owned(),
            clear_cache: false,
            skip_existing: false,
        };
        let member = member_skill_request(request);
        let mut selection = Self {
            _stage: Some(stage),
            ..Default::default()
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
            selection.add(role, Arc::new(plan))?;
        }
        Ok(selection)
    }

    fn add(&mut self, role: String, plan: Arc<SkillDeploymentPlan>) -> Result<(), String> {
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
            let alias = format!("wegent-role-{}", &digest[..24]);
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
