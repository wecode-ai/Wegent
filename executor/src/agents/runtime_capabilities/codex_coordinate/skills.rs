// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;
use wegent_plugin_packages::services::skill_deployer::{
    collect_skill_names_for_deployment, resolve_request_skill_references,
};

struct RoleSkills {
    own: Vec<String>,
    hidden_leader: Vec<String>,
}

fn selection(request: &ExecutionRequest, bot: &Value) -> RoleSkills {
    let leader = &request.bot[0];
    let member = member_skill_request(request);
    let member_names = collect_skill_names_for_deployment(bot, &member);
    let leader_names = collect_skill_names_for_deployment(leader, request);
    let member_refs = resolve_request_skill_references(bot, &member, &member_names);
    let leader_refs = resolve_request_skill_references(leader, request, &leader_names);
    let shared = |name: &str| {
        leader_refs.get(name).is_some_and(|reference| {
            value_i64(reference.get("skill_id")).is_some_and(|id| id > 0)
                && member_refs.get(name) == Some(reference)
        })
    };
    let member_names = member_names.into_iter().collect::<BTreeSet<_>>();
    let leader_names = leader_names.into_iter().collect::<BTreeSet<_>>();
    RoleSkills {
        own: member_names
            .iter()
            .filter(|name| !leader_names.contains(*name) || !shared(name))
            .cloned()
            .collect(),
        hidden_leader: leader_names
            .into_iter()
            .filter(|name| !member_names.contains(name) || !shared(name))
            .collect(),
    }
}

fn role_skill_request(request: &ExecutionRequest, bot: &Value) -> ExecutionRequest {
    let mut member = member_skill_request(request);
    let Some(additional) = request
        .extra
        .get("additional_skills")
        .and_then(Value::as_array)
    else {
        return member;
    };
    let names = collect_skill_names_for_deployment(bot, &member);
    let references = resolve_request_skill_references(bot, &member, &names);
    let names: BTreeSet<_> = names.iter().map(String::as_str).collect();
    // A task-level selection supplies the local namespace for a Skill already
    // granted to this role. An explicit Bot reference keeps its identity.
    let local: Vec<_> = additional
        .iter()
        .filter(|skill| {
            skill["namespace"].as_str().map(str::trim) == Some("codex")
                && skill["name"].as_str().map(str::trim).is_some_and(|name| {
                    names.contains(name)
                        && references.get(name).is_none_or(|reference| {
                            value_i64(reference.get("skill_id")).is_none_or(|id| id <= 0)
                                && reference["namespace"]
                                    .as_str()
                                    .is_none_or(|ns| ns == "codex")
                        })
                })
        })
        .cloned()
        .collect();
    if !local.is_empty() {
        member
            .extra
            .insert("additional_skills".into(), json!(local));
    }
    member
}

fn role_home(request: &ExecutionRequest, home: &Path, bot: &Value) -> PathBuf {
    let identity = json!([
        request.task_id,
        request.team_namespace,
        native_role_name(bot),
        bot["skill_refs"],
        bot["preload_skill_refs"]
    ]);
    super::super::super::instance_home::request_home(request)
        .as_deref()
        .unwrap_or(home)
        .join("wegent-role-skills")
        .join(format!("{:x}", Sha256::digest(identity.to_string())))
}

pub(crate) async fn prepare(request: &ExecutionRequest) -> Result<(), String> {
    if !enabled(request)? {
        return Ok(());
    }
    coordinate_roles(request, "Codex")?;
    let home = wegent_runtime_config::paths::wework_codex_home();
    for bot in request.bot.as_array().into_iter().flatten().skip(1) {
        prepare_role(request, bot, &home).await?;
    }
    Ok(())
}

async fn prepare_role(request: &ExecutionRequest, bot: &Value, home: &Path) -> Result<(), String> {
    let selected = selection(request, bot);
    if selected.own.is_empty() {
        return Ok(());
    }
    let member = role_skill_request(request, bot);
    let target = role_home(request, home, bot);
    let staged = HomeSkillsStage::prepare(&target)?;
    if let Some(mut plan) = build_skill_deployment_plan(
        bot,
        &member,
        SkillDeploymentOptions {
            skills_dir: staged.skills_dir(),
            clear_cache: true,
            skip_existing: false,
        },
    ) {
        plan.skills = selected.own;
        staged.reuse(&plan.skills)?;
        deploy_skills(&plan, &request_api_base_url(request)).await?;
    }
    staged.activate()
}

pub(in crate::agents) fn apply_role(
    request: &ExecutionRequest,
    home: &Path,
    bot: &Value,
    layer: &mut toml_edit::DocumentMut,
    instructions: &mut String,
) -> Result<(), String> {
    let selected = selection(request, bot);
    let root = role_home(request, home, bot).join("skills");
    for name in selected.own {
        validate_skill_name(&name)?;
        let path = root.join(&name).join("SKILL.md");
        if path.is_file() {
            instructions.push_str(&format!(
                "\n\nFor the configured Skill {name}, read and follow {} when it is relevant to your assignment.",
                json!(path)
            ));
        } else {
            instructions.push_str(&format!(
                "\n\nThe configured Skill {name} is unavailable. Report any work blocked by it to the lead."
            ));
        }
    }
    let leader_dir = leader_skill_dir(request, home);
    let mut disabled = toml_edit::ArrayOfTables::new();
    for name in selected.hidden_leader {
        validate_skill_name(&name)?;
        let mut entry = toml_edit::Table::new();
        let path = leader_dir.join(name).join("SKILL.md");
        entry["path"] = toml_edit::value(path.to_str().ok_or("Invalid Codex Skill path")?);
        entry["enabled"] = toml_edit::value(false);
        disabled.push(entry);
    }
    if !disabled.is_empty() {
        layer["skills"]["config"] = toml_edit::Item::ArrayOfTables(disabled);
    }
    Ok(())
}

fn leader_skill_dir(request: &ExecutionRequest, home: &Path) -> PathBuf {
    // Managed Agent Homes own deployed Skills. Otherwise selected task Skills
    // are deployed in the project, or discovered in the effective Codex home.
    super::super::super::instance_home::request_home(request)
        .map(|home| home.join("skills"))
        .or_else(|| project_workspace_path(request).map(|path| path.join(".codex/skills")))
        .unwrap_or_else(|| home.join("skills"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordinate_role_selects_its_own_version_of_a_same_named_skill() {
        let home = tempfile::tempdir().unwrap();
        let mut request = ExecutionRequest {
            task_id: "123".into(),
            project_workspace_path: Some(home.path().display().to_string()),
            bot: json!([
                {"native_capability_scope":"bot","skills":["plan","shared"],
                 "skill_refs":{"plan":{"skill_id":1},"shared":{"skill_id":3}}},
                {"name":"reviewer","skills":["plan","shared"],
                 "skill_refs":{"plan":{"skill_id":1},"shared":{"skill_id":3}},
                 "preload_skill_refs":{"plan":{"skill_id":2}}}
            ]),
            ..Default::default()
        };
        let bot = &request.bot[1];
        let path = role_home(&request, home.path(), bot).join("skills/plan");
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("SKILL.md"), "Member plan").unwrap();
        let mut layer = toml_edit::DocumentMut::new();
        let mut instructions = String::new();
        apply_role(&request, home.path(), bot, &mut layer, &mut instructions).unwrap();

        assert!(instructions.contains(path.to_str().unwrap()));
        assert!(!instructions.contains("shared"));
        let disabled = layer["skills"]["config"].as_array_of_tables().unwrap();
        assert_eq!(disabled.len(), 1);
        assert!(
            Path::new(disabled.get(0).unwrap()["path"].as_str().unwrap())
                .ends_with(".codex/skills/plan/SKILL.md")
        );
        assert_eq!(disabled.get(0).unwrap()["enabled"].as_bool(), Some(false));

        request.project_workspace_path = None;
        apply_role(
            &request,
            home.path(),
            &request.bot[1],
            &mut layer,
            &mut instructions,
        )
        .unwrap();
        let disabled = layer["skills"]["config"].as_array_of_tables().unwrap();
        let path = Path::new(disabled.get(0).unwrap()["path"].as_str().unwrap());
        assert_eq!(path, home.path().join("skills/plan/SKILL.md"));
        assert_eq!(disabled.get(0).unwrap()["enabled"].as_bool(), Some(false));
    }

    #[test]
    fn coordinate_role_resolves_a_name_only_skill_for_itself() {
        let request = ExecutionRequest {
            bot: json!([
                {"skills":["plan"]},
                {"skills":["plan", "remote"], "skill_refs":{"remote":{"skill_id":42,"namespace":"default"}}}
            ]),
            extra: Map::from_iter([(
                "additional_skills".into(),
                json!([
                    {"name":"plan","namespace":"codex"},
                    {"name":"remote","namespace":"codex"},
                    {"name":"lead-only","namespace":"codex"}
                ]),
            )]),
            ..Default::default()
        };
        let selected = selection(&request, &request.bot[1]);
        assert_eq!(selected.hidden_leader, ["lead-only", "plan", "remote"]);
        assert_eq!(selected.own, ["plan", "remote"]);
        let member = role_skill_request(&request, &request.bot[1]);
        let plan = build_skill_deployment_plan(
            &request.bot[1],
            &member,
            SkillDeploymentOptions {
                skills_dir: PathBuf::from("skills"),
                clear_cache: false,
                skip_existing: false,
            },
        )
        .unwrap();
        assert!(plan.auth_token.is_empty());
        assert_eq!(
            plan.skill_namespaces,
            BTreeMap::from([("plan".into(), "codex".into())])
        );
        assert_eq!(plan.resolved_skill_map["remote"].skill_id, 42);
    }
}
