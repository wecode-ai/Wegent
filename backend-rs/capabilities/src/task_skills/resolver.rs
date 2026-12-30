// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Skill resolution chain for `GET /api/tasks/{task_id}/skills`, mirroring
//! `app.services.adapters.task_kinds.task_skills_resolver.resolve_task_skills`
//! (task -> team -> bots -> ghosts -> skills) and the helpers it composes:
//! `skill_resolution.find_skill_by_name` / `find_skill_by_ref`,
//! `skill_binding_service.list_user_default_skill_ids` /
//! `list_user_default_skill_refs`, and the subscription skillRefs load.
use std::collections::{HashMap, HashSet};

use super::kinds::KindCacheStore;
use super::repository as repo;
use crate::crd::{CrdDocument, CrdLabels, SkillRefMetaInput, reference_parts};
use crate::kind_store::KindStore;
use brz_json::JsonProjection;
mod bindings;
use bindings::{Bindings, Defaults};
use brz_mysql::Mysql;

/// A resolved skill reference (`build_skill_ref_meta`): `content_hash` is
/// `null` when the Skill CRD carries no `status.fileHash`.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SkillRefMeta {
    pub skill_id: i64,
    pub namespace: String,
    pub is_public: bool,
    pub content_hash: Option<String>,
}

impl SkillRefMeta {
    /// `build_skill_ref_meta`.
    pub fn from_kind(row: &repo::KindRow) -> Self {
        let crd = CrdDocument::project_opaque(&row.kinds_json.0);
        let file_hash = crd
            .status
            .as_ref()
            .and_then(|status| status.file_hash.as_deref());
        Self {
            skill_id: row.kinds_id,
            namespace: if row.kinds_namespace.is_empty() {
                "default".to_string()
            } else {
                row.kinds_namespace.clone()
            },
            is_public: row.kinds_user_id == 0,
            content_hash: file_hash.map(|hash| format!("sha256:{hash}")),
        }
    }
}

pub use crate::resource_refs::RequestedSkillRef;
use crate::resource_refs::{EmptyNamespace, parse_requested_skill_refs};

/// The assembled `TaskSkillsResponse`.
#[derive(serde::Serialize)]
pub struct TaskSkills {
    pub task_id: i64,
    pub team_id: Option<i64>,
    pub team_namespace: String,
    /// Sorted name list (`sorted(...)` in source).
    pub skills: Vec<String>,
    pub preload_skills: Vec<String>,
    /// Skill names are dynamic keys; JSON object key order is not contractual.
    pub skill_refs: HashMap<String, SkillRefMeta>,
    pub preload_skill_refs: HashMap<String, SkillRefMeta>,
}

/// `parse_requested_skill_refs_from_labels` (`normalize_requested_skill_refs`
/// semantics: last entry per name wins).
pub fn parse_requested_skill_refs_from_labels(
    labels: Option<&CrdLabels>,
) -> Vec<RequestedSkillRef> {
    let Some(raw) = labels.and_then(|labels| labels.requested_skill_refs.as_deref()) else {
        return Vec::new();
    };
    parse_requested_skill_refs(raw, EmptyNamespace::UseDefault)
}

/// `parse_additional_skill_names_from_labels`.
pub fn parse_additional_skill_names_from_labels(labels: Option<&CrdLabels>) -> Vec<String> {
    let Some(raw) = labels.and_then(|labels| labels.additional_skills.as_deref()) else {
        return Vec::new();
    };
    let Ok(JsonProjection { value: Some(items) }) =
        serde_json::from_str::<JsonProjection<Vec<Option<String>>>>(raw)
    else {
        return Vec::new();
    };
    items
        .into_iter()
        .flatten()
        .filter(|name| !name.is_empty())
        .collect()
}

/// The task CRD fields the chain reads.
pub struct TaskContext {
    pub task_id: i64,
    pub owner_user_id: i64,
    pub project_id: Option<i64>,
    pub team_name: String,
    pub team_namespace: String,
    /// `task_crd.spec.teamRef.user_id` when set.
    pub team_ref_user_id: Option<i64>,
    pub labels: Option<CrdLabels>,
    pub external_knowledge_providers: Vec<String>,
}

impl TaskContext {
    pub fn from_task_row(task_id: i64, row: &repo::TaskRow) -> Self {
        let crd = CrdDocument::project_opaque(&row.json);
        let spec = crd.spec.as_ref();
        let team_ref = spec.and_then(|spec| spec.team_ref.as_ref());
        // `_resolve_team_owner_id` treats a `teamRef.user_id` of 0 as unset
        // (Python truthiness) and falls through to the task owner.
        let team_ref_user_id = team_ref
            .and_then(|reference| reference.user_id.as_ref())
            .and_then(|id| id.json_integer())
            .filter(|id| *id != 0);
        let external_knowledge_providers = spec
            .and_then(|spec| spec.external_knowledge_refs.as_ref())
            .map(|refs| {
                refs.iter()
                    .filter_map(|reference| reference.as_ref())
                    .filter_map(|reference| reference.provider.clone())
                    .collect()
            })
            .unwrap_or_default();
        Self {
            task_id,
            owner_user_id: row.user_id,
            project_id: row.project_id,
            team_name: team_ref
                .map(|reference| reference.name())
                .unwrap_or("")
                .to_owned(),
            team_namespace: team_ref
                .map(|reference| reference.namespace())
                .unwrap_or("default")
                .to_owned(),
            team_ref_user_id,
            labels: crd.metadata.and_then(|metadata| metadata.labels),
            external_knowledge_providers,
        }
    }
}

/// The task mode derived for the skill-binding context
/// (`_derive_task_mode`).
fn task_mode(labels: Option<&CrdLabels>) -> String {
    labels
        .and_then(|labels| {
            if labels.task_type.is_some() {
                labels.task_type.as_deref()
            } else {
                labels.legacy_type.as_deref()
            }
        })
        .unwrap_or("chat")
        .to_string()
}

/// The full resolution chain. `resolve_task_skills` in source.
#[allow(clippy::too_many_arguments)]
pub async fn resolve_task_skills<M: Mysql>(
    mysql: &M,
    kinds_cache: &KindCacheStore<'_, M, impl brz_redis::Redis>,
    raw_kinds: &KindStore<'_, M, impl brz_redis::Redis>,
    task: &TaskContext,
    user_id: i64,
) -> Result<TaskSkills, brz_mysql::MysqlError> {
    // Team resolution: personal index, shared list, share-permission
    // candidates, public fallback (`kindReader.get_by_name_and_namespace`
    // Team branch). Returns None on the not-found path.
    let team = kinds_cache
        .resolve_team(task.owner_user_id, &task.team_namespace, &task.team_name)
        .await?;

    // `_resolve_team_owner_id`.
    let team_owner_id = match &team {
        Some(team) if team.kinds_user_id != 0 => team.kinds_user_id,
        _ => task.team_ref_user_id.unwrap_or(task.owner_user_id),
    };
    let requested_refs = parse_requested_skill_refs_from_labels(task.labels.as_ref());

    let mut defaults = Defaults::default();
    let Some(team) = team else {
        // Team-not-found fallback: user-selected labels + user defaults +
        // requested refs + provider skills, no team id.
        let mut skills: HashSet<String> = HashSet::new();
        let mut skill_refs: HashMap<String, SkillRefMeta> = HashMap::new();
        let mut preload_skills: HashSet<String> = HashSet::new();
        let mut preload_skill_refs: HashMap<String, SkillRefMeta> = HashMap::new();
        let exact_names: HashSet<&str> = requested_refs
            .iter()
            .filter(|reference| reference.skill_id.is_some())
            .map(|reference| reference.name.as_str())
            .collect();
        for name in parse_additional_skill_names_from_labels(task.labels.as_ref()) {
            if exact_names.contains(name.as_str()) {
                continue;
            }
            skills.insert(name.clone());
            preload_skills.insert(name);
        }
        merge_user_default_skill_refs(
            kinds_cache,
            &mut defaults,
            user_id,
            None,
            None,
            // The team is absent, so the binding context carries no group
            // namespace.
            None,
            task,
            &mut skills,
            &mut skill_refs,
            &mut preload_skills,
            &mut preload_skill_refs,
        )
        .await?;
        let mut resolved_exact_names = HashSet::new();
        for requested in requested_refs {
            if let Some(row) =
                find_requested_skill(kinds_cache, &requested, user_id, team_owner_id).await?
            {
                let meta = SkillRefMeta::from_kind(&row);
                if requested.skill_id.is_some() {
                    resolved_exact_names.insert(requested.name.clone());
                }
                skills.insert(requested.name.clone());
                skill_refs.insert(requested.name.clone(), meta.clone());
                preload_skills.insert(requested.name.clone());
                preload_skill_refs.insert(requested.name, meta);
            } else if requested.skill_id.is_none() {
                skills.insert(requested.name);
            }
        }
        merge_provider_skill_refs(
            mysql,
            task,
            team_owner_id,
            &resolved_exact_names,
            &mut skills,
            &mut skill_refs,
            &mut preload_skills,
            &mut preload_skill_refs,
        )
        .await?;
        return Ok(finish(TaskSkills {
            task_id: task.task_id,
            team_id: None,
            team_namespace: task.team_namespace.clone(),
            skills: skills.into_iter().collect(),
            preload_skills: preload_skills.into_iter().collect(),
            skill_refs,
            preload_skill_refs,
        }));
    };

    let team_id = team.kinds_id;
    let team_namespace = if team.kinds_namespace.is_empty() {
        "default".to_string()
    } else {
        team.kinds_namespace.clone()
    };

    let mut skills: HashSet<String> = HashSet::new();
    let mut skill_refs: HashMap<String, SkillRefMeta> = HashMap::new();
    let mut preload_skills: HashSet<String> = HashSet::new();
    let mut preload_skill_refs: HashMap<String, SkillRefMeta> = HashMap::new();

    // Team members -> bots -> ghosts (`_batch_load_kinds_by_refs` personal
    // then public, then the ghost loop).
    let team_crd = CrdDocument::project_opaque(&team.kinds_json.0);
    let bot_refs = team_crd
        .spec
        .as_ref()
        .and_then(|spec| spec.members.as_ref())
        .map(|members| {
            members
                .iter()
                .filter_map(|member| member.as_ref())
                .filter_map(|member| reference_parts(&member.bot_ref))
                .map(|(name, namespace)| (namespace, name))
                .filter(|(_, name)| !name.is_empty())
                .collect::<Vec<(String, String)>>()
        })
        .unwrap_or_default();
    let bots = kinds_cache
        .batch_load_kinds_by_refs(team_owner_id, "Bot", &bot_refs)
        .await?;
    let mut ghost_refs: Vec<(String, String)> = Vec::new();
    for bot in &bots {
        let crd = CrdDocument::project_opaque(&bot.kinds_json.0);
        if let Some((name, namespace)) = crd
            .spec
            .as_ref()
            .and_then(|spec| reference_parts(&spec.ghost_ref))
        {
            ghost_refs.push((namespace, name));
        }
    }
    let ghosts = kinds_cache
        .batch_load_kinds_by_refs(team_owner_id, "Ghost", &ghost_refs)
        .await?;

    let ghosts: Vec<_> = ghosts
        .into_iter()
        .map(|ghost| CrdDocument::project_opaque(&ghost.kinds_json.0))
        .collect();
    let names = ghosts
        .iter()
        .filter_map(|ghost| ghost.spec.as_ref())
        .flat_map(|spec| {
            spec.skills.iter().flatten().flatten().filter(|name| {
                spec.skill_refs
                    .as_ref()
                    .and_then(|refs| refs.get(*name))
                    .and_then(Option::as_ref)
                    .and_then(|reference| reference.content_hash.as_ref())
                    .is_none()
            })
        });
    let ghost_rows = find_skills_by_name(
        kinds_cache,
        &mut defaults,
        names.cloned().collect(),
        team_owner_id,
        &team_namespace,
        true,
    )
    .await?;
    for crd in &ghosts {
        let spec = crd.spec.as_ref();
        let ghost_skills = spec
            .and_then(|spec| spec.skills.as_ref())
            .map(|names| {
                names
                    .iter()
                    .filter_map(|name| name.clone())
                    .collect::<Vec<String>>()
            })
            .unwrap_or_default();
        let ghost_skill_refs = spec.and_then(|spec| spec.skill_refs.as_ref());
        for skill_name in &ghost_skills {
            skills.insert(skill_name.clone());
            if let Some(ref_meta) = ghost_skill_refs.and_then(|refs| refs.get(skill_name)) {
                let mut resolved = ref_meta_from_crd(ref_meta.as_ref());
                if resolved.content_hash.is_none()
                    && let Some(skill) = ghost_rows.get(skill_name)
                {
                    resolved.content_hash = SkillRefMeta::from_kind(skill).content_hash;
                }
                skill_refs.insert(skill_name.clone(), resolved);
            } else if let Some(skill) = ghost_rows.get(skill_name) {
                skill_refs.insert(skill_name.clone(), SkillRefMeta::from_kind(skill));
            }
        }
        let ghost_preload = spec
            .and_then(|spec| spec.preload_skills.as_ref())
            .map(|names| {
                names
                    .iter()
                    .filter_map(|name| name.clone())
                    .collect::<Vec<String>>()
            })
            .unwrap_or_default();
        let ghost_preload_refs = spec.and_then(|spec| spec.preload_skill_refs.as_ref());
        for skill_name in &ghost_preload {
            preload_skills.insert(skill_name.clone());
            if let Some(preload_ref) = ghost_preload_refs.and_then(|refs| refs.get(skill_name)) {
                let mut resolved = ref_meta_from_crd(preload_ref.as_ref());
                if resolved.content_hash.is_none() {
                    resolved.content_hash = skill_refs
                        .get(skill_name)
                        .and_then(|meta| meta.content_hash.clone());
                }
                preload_skill_refs.insert(skill_name.clone(), resolved);
            } else if let Some(meta) = skill_refs.get(skill_name) {
                preload_skill_refs.insert(skill_name.clone(), meta.clone());
            }
        }
    }

    // Subscription skillRefs (`_get_subscription_skill_refs_for_task`).
    let subscription_refs = subscription_skill_refs(mysql, task.task_id).await?;
    for requested in subscription_refs {
        skills.insert(requested.name.clone());
        preload_skills.insert(requested.name.clone());
        if let Some(row) = find_skill_by_ref(
            mysql,
            &requested.name,
            &requested.namespace,
            requested.is_public,
            team_owner_id,
        )
        .await?
        {
            let meta = SkillRefMeta::from_kind(&row);
            skill_refs.insert(requested.name.clone(), meta.clone());
            preload_skill_refs.insert(requested.name, meta);
        }
    }

    // User default skill bindings (`_merge_user_default_skill_refs`), with
    // the task-derived binding context (mode/agent/project/group). The group
    // namespace is the resolved team's namespace when it is not `default`.
    merge_user_default_skill_refs(
        kinds_cache,
        &mut defaults,
        user_id,
        Some(team_id),
        task.project_id,
        (team_namespace != "default").then_some(team_namespace.as_str()),
        task,
        &mut skills,
        &mut skill_refs,
        &mut preload_skills,
        &mut preload_skill_refs,
    )
    .await?;

    // Requested task refs (labels) or legacy additional skills.
    let user_selected = parse_additional_skill_names_from_labels(task.labels.as_ref());
    let mut resolved_exact_names = HashSet::new();
    if !requested_refs.is_empty() {
        for requested in requested_refs {
            let row = find_requested_skill(kinds_cache, &requested, user_id, team_owner_id).await?;
            if row.is_some() || requested.skill_id.is_none() {
                skills.insert(requested.name.clone());
                preload_skills.insert(requested.name.clone());
            }
            if let Some(row) = row {
                let meta = SkillRefMeta::from_kind(&row);
                if requested.skill_id.is_some() {
                    resolved_exact_names.insert(requested.name.clone());
                }
                skill_refs.insert(requested.name.clone(), meta.clone());
                preload_skill_refs.insert(requested.name, meta);
            }
        }
    } else if !user_selected.is_empty() {
        for name in &user_selected {
            skills.insert(name.clone());
            preload_skills.insert(name.clone());
        }
        for (name, row) in find_skills_by_name(
            kinds_cache,
            &mut defaults,
            user_selected.into_iter().collect(),
            team_owner_id,
            &team_namespace,
            false,
        )
        .await?
        {
            let meta = SkillRefMeta::from_kind(&row);
            skill_refs.insert(name.clone(), meta.clone());
            preload_skill_refs.insert(name, meta);
        }
    }

    // Provider skills from persisted knowledge providers.
    merge_provider_skill_refs(
        mysql,
        task,
        team_owner_id,
        &resolved_exact_names,
        &mut skills,
        &mut skill_refs,
        &mut preload_skills,
        &mut preload_skill_refs,
    )
    .await?;

    // Preload fallback: preloaded skills inherit their resolved ref.
    let preload_names: Vec<String> = preload_skills.iter().cloned().collect();
    for name in preload_names {
        if !preload_skill_refs.contains_key(&name)
            && let Some(meta) = skill_refs.get(&name)
        {
            preload_skill_refs.insert(name, meta.clone());
        }
    }

    let _ = raw_kinds;
    Ok(finish(TaskSkills {
        task_id: task.task_id,
        team_id: Some(team_id),
        team_namespace,
        skills: skills.into_iter().collect(),
        preload_skills: preload_skills.into_iter().collect(),
        skill_refs,
        preload_skill_refs,
    }))
}

/// Collect the sorted name lists (`skills` and `preload_skills` are
/// `sorted(...)` in source).
fn finish(mut resolved: TaskSkills) -> TaskSkills {
    resolved.skills.sort();
    resolved.preload_skills.sort();
    resolved
}

/// A ghost/preload CRD `skill_refs` entry (`SkillRefMeta.model_dump()`).
fn ref_meta_from_crd(value: Option<&SkillRefMetaInput>) -> SkillRefMeta {
    SkillRefMeta {
        skill_id: value.and_then(|value| value.skill_id).unwrap_or_default(),
        namespace: value
            .and_then(|value| value.namespace.as_deref())
            .unwrap_or("default")
            .to_string(),
        is_public: value.and_then(|value| value.is_public).unwrap_or(false),
        content_hash: value
            .and_then(|value| value.content_hash.as_deref())
            .map(str::to_string),
    }
}

/// Resolve a single name for execution preparation.
pub async fn find_skill_by_name<M: Mysql, R: brz_redis::Redis>(
    kinds: &KindCacheStore<'_, M, R>,
    skill_name: &str,
    owner_user_id: i64,
    team_namespace: &str,
) -> Result<Option<repo::KindRow>, brz_mysql::MysqlError> {
    let mut rows = find_skills_by_name(
        kinds,
        &mut Defaults::default(),
        HashSet::from([skill_name.to_owned()]),
        owner_user_id,
        team_namespace,
        true,
    )
    .await?;
    Ok(rows.remove(skill_name))
}

/// Personal > group > group bindings (ghosts only) > default bindings > public.
/// Resolve each tier once, then apply rows in the original ghost order.
async fn find_skills_by_name<M: Mysql, R: brz_redis::Redis>(
    kinds: &KindCacheStore<'_, M, R>,
    defaults: &mut Defaults,
    names: HashSet<String>,
    owner: i64,
    namespace: &str,
    include_group_bindings: bool,
) -> brz_mysql::MysqlResult<HashMap<String, repo::KindRow>> {
    use repo::{SkillScope, named_skills};
    let mysql = kinds.mysql;
    let mut remaining: Vec<_> = names.into_iter().collect();
    let mut found: HashMap<_, _> = named_skills(mysql, &remaining, SkillScope::Personal(owner))
        .await?
        .into_iter()
        .collect();
    remaining.retain(|name| !found.contains_key(name));
    if !remaining.is_empty() && namespace != "default" {
        found.extend(named_skills(mysql, &remaining, SkillScope::Group(namespace)).await?);
        remaining.retain(|name| !found.contains_key(name));
        if include_group_bindings && !remaining.is_empty() {
            let ids = kinds.list_group_skill_ids(namespace, owner).await?;
            found.extend(named_skills(mysql, &remaining, SkillScope::Bound(&ids)).await?);
            remaining.retain(|name| !found.contains_key(name));
        }
    }
    if !remaining.is_empty() {
        let bound = defaults.get(kinds, owner).await?;
        let ids: Vec<_> = bound.iter().map(|(_, skill)| skill.kinds_id).collect();
        found.extend(named_skills(mysql, &remaining, SkillScope::Bound(&ids)).await?);
        remaining.retain(|name| !found.contains_key(name));
    }
    found.extend(named_skills(mysql, &remaining, SkillScope::Personal(0)).await?);
    Ok(found)
}

/// Resolve a persisted selection under the requesting user's current skill grants.
async fn find_requested_skill<M: Mysql, R: brz_redis::Redis>(
    kinds: &KindCacheStore<'_, M, R>,
    requested: &RequestedSkillRef,
    user_id: i64,
    team_owner_id: i64,
) -> Result<Option<repo::KindRow>, brz_mysql::MysqlError> {
    let Some(skill_id) = requested.skill_id else {
        return find_skill_by_ref(
            kinds.mysql,
            &requested.name,
            &requested.namespace,
            requested.is_public,
            team_owner_id,
        )
        .await;
    };
    let Some(skill) = repo::active_skill_by_id(kinds.mysql, skill_id).await? else {
        return Ok(None);
    };
    if skill.kinds_name != requested.name || skill.kinds_namespace != requested.namespace {
        return Ok(None);
    }
    if can_user_access_skill(kinds, &skill, user_id).await?
        || crate::skills_unified::can_resolve_group_bound_skill(
            kinds.mysql,
            &kinds.erp_context(),
            user_id,
            skill_id,
        )
        .await?
    {
        return Ok(Some(skill));
    }
    Ok(None)
}

/// `skill_resolution.find_skill_by_ref` (no `skill_id`): public -> personal
/// -> group namespace -> team namespace -> personal default. Like
/// `find_skill_by_name`, every step queries `kinds` directly.
async fn find_skill_by_ref<M: Mysql>(
    mysql: &M,
    skill_name: &str,
    namespace: &str,
    is_public: bool,
    team_owner_id: i64,
) -> Result<Option<repo::KindRow>, brz_mysql::MysqlError> {
    if is_public {
        return repo::kinds_public(mysql, "Skill", "default", skill_name).await;
    }
    if let Some(skill) =
        repo::kinds_personal(mysql, team_owner_id, "Skill", namespace, skill_name).await?
    {
        return Ok(Some(skill));
    }
    if namespace != "default"
        && let Some(skill) = repo::kinds_group(mysql, "Skill", namespace, skill_name).await?
    {
        return Ok(Some(skill));
    }
    let _ = team_owner_id;
    Ok(None)
}

/// `skill_binding_service.can_user_access_skill`: the bound Skill is
/// accessible when it is the user's own or public (`user_id = 0`), when its
/// CRD marks it as a published public capability, or when the requester holds
/// a Reporter-or-above role in the Skill's group namespace. The last branch is
/// the shared group-role check (`skill_binding_service` uses the same
/// `get_effective_role_in_group` for it).
async fn can_user_access_skill<M, R: brz_redis::Redis>(
    kinds: &KindCacheStore<'_, M, R>,
    skill: &repo::KindRow,
    user_id: i64,
) -> Result<bool, brz_mysql::MysqlError>
where
    M: Mysql,
{
    if bindings::direct_access(skill, user_id) {
        return Ok(true);
    }
    if skill.kinds_namespace == "default" {
        return Ok(false);
    }
    kinds
        .has_group_reporter_role(&skill.kinds_namespace, user_id)
        .await
}

/// `_merge_user_default_skill_refs`: `list_user_default_skill_refs` merges
/// the user's automatic bindings (plus the group bindings of a group-namespace
/// context), skipping context-excluded bindings.
#[allow(clippy::too_many_arguments)]
async fn merge_user_default_skill_refs<M: Mysql, R: brz_redis::Redis>(
    kinds: &KindCacheStore<'_, M, R>,
    defaults: &mut Defaults,
    user_id: i64,
    agent_id: Option<i64>,
    project_id: Option<i64>,
    group_namespace: Option<&str>,
    task: &TaskContext,
    skills: &mut HashSet<String>,
    skill_refs: &mut HashMap<String, SkillRefMeta>,
    preload_skills: &mut HashSet<String>,
    preload_skill_refs: &mut HashMap<String, SkillRefMeta>,
) -> Result<(), brz_mysql::MysqlError> {
    let mysql = kinds.mysql;
    let mode = task_mode(task.labels.as_ref());
    let personal = defaults.get(kinds, user_id).await?;
    let group = if let Some(namespace) = group_namespace {
        let rows = kinds.list_group_bindings(namespace, user_id).await?;
        Some(Bindings::load(mysql, rows, "group", namespace).await?)
    } else {
        None
    };
    let mut seen_skill_ids = HashSet::new();
    for (binding_crd, skill) in personal.iter().chain(group.iter().flat_map(Bindings::iter)) {
        if !seen_skill_ids.insert(skill.kinds_id)
            || is_excluded_by_context(binding_crd, &mode, agent_id, project_id)
        {
            continue;
        }
        let force_preload = binding_crd.spec.as_ref().is_some_and(|spec| {
            if spec.force_preload.is_some() {
                spec.force_preload.unwrap_or(false)
            } else {
                spec.legacy_force_preload.unwrap_or(false)
            }
        });
        merge_user_default_skill_ref(
            skill,
            force_preload,
            skills,
            skill_refs,
            preload_skills,
            preload_skill_refs,
        );
    }
    Ok(())
}

/// One `_merge_user_default_skill_refs` entry, split out so its map semantics
/// stay testable without a database.
fn merge_user_default_skill_ref(
    skill: &repo::KindRow,
    force_preload: bool,
    skills: &mut HashSet<String>,
    skill_refs: &mut HashMap<String, SkillRefMeta>,
    preload_skills: &mut HashSet<String>,
    preload_skill_refs: &mut HashMap<String, SkillRefMeta>,
) {
    let skill_name = skill.kinds_name.clone();
    // `_merge_user_default_skill_refs` writes only skill_id/namespace/
    // is_public into the ref dict; the response model's `content_hash`
    // default then renders null even when the bound Skill row carries a
    // `status.fileHash` (unlike the ghost-loop refs, which resolve the
    // hash explicitly).
    let mut meta = SkillRefMeta::from_kind(skill);
    meta.content_hash = None;
    skills.insert(skill_name.clone());
    let resolved = skill_refs.entry(skill_name.clone()).or_insert(meta);
    if force_preload {
        preload_skills.insert(skill_name.clone());
        // The source assigns `skill_refs[skill_name]`, so a name the ghost
        // loop already resolved keeps its `content_hash` here.
        preload_skill_refs.insert(skill_name, resolved.clone());
    }
}

/// `_merge_provider_skill_refs`: `PROVIDER_SKILLS` (wegent ->
/// wegent-knowledge, dingtalk -> dingtalk-docs) for the task's persisted
/// external knowledge providers, resolved as public skills.
#[allow(clippy::too_many_arguments)]
async fn merge_provider_skill_refs<M: Mysql>(
    mysql: &M,
    task: &TaskContext,
    team_owner_id: i64,
    resolved_exact_names: &HashSet<String>,
    skills: &mut HashSet<String>,
    skill_refs: &mut HashMap<String, SkillRefMeta>,
    preload_skills: &mut HashSet<String>,
    preload_skill_refs: &mut HashMap<String, SkillRefMeta>,
) -> Result<(), brz_mysql::MysqlError> {
    let mut providers: Vec<&str> = task
        .external_knowledge_providers
        .iter()
        .map(String::as_str)
        .collect();
    providers.sort_unstable();
    providers.dedup();
    for provider_id in providers {
        let Some(skill_name) = provider_skill_name(provider_id) else {
            continue;
        };
        if resolved_exact_names.contains(skill_name) {
            continue;
        }
        let Some(skill) =
            find_skill_by_ref(mysql, skill_name, "default", true, team_owner_id).await?
        else {
            continue;
        };
        let meta = SkillRefMeta::from_kind(&skill);
        skills.insert(skill_name.to_string());
        preload_skills.insert(skill_name.to_string());
        skill_refs.insert(skill_name.to_string(), meta.clone());
        preload_skill_refs.insert(skill_name.to_string(), meta);
    }
    Ok(())
}

/// `get_provider_skill_name` (`PROVIDER_SKILLS`).
fn provider_skill_name(provider_id: &str) -> Option<&'static str> {
    match provider_id {
        "wegent" => Some("wegent-knowledge"),
        "dingtalk" => Some("dingtalk-docs"),
        _ => None,
    }
}

/// `_get_subscription_skill_refs_for_task`.
async fn subscription_skill_refs<M: Mysql>(
    mysql: &M,
    task_id: i64,
) -> Result<Vec<RequestedSkillRef>, brz_mysql::MysqlError> {
    let Some(execution) = repo::latest_background_execution(mysql, task_id).await? else {
        return Ok(Vec::new());
    };
    if execution.background_executions_subscription_id == 0 {
        return Ok(Vec::new());
    }
    let Some(subscription) =
        repo::subscription_by_id(mysql, execution.background_executions_subscription_id).await?
    else {
        return Ok(Vec::new());
    };
    let crd = CrdDocument::project_opaque(&subscription.kinds_json.0);
    Ok(crd
        .spec
        .as_ref()
        .and_then(|spec| spec.subscription_skill_refs.as_ref())
        .map(|refs| {
            refs.iter()
                .filter_map(|reference| reference.as_ref())
                .filter_map(|reference| {
                    (!reference.name().is_empty()).then_some(RequestedSkillRef {
                        // `spec.skillRefs` holds `SubscriptionSkillRef`
                        // documents (`app/schemas/subscription.py:199-206`),
                        // which carry name, namespace and is_public only. The
                        // skills response renders `SkillRefMeta` values and
                        // never this type, so no id is projected here.
                        skill_id: None,
                        name: reference.name().to_owned(),
                        namespace: if reference.namespace().is_empty() {
                            "default".to_owned()
                        } else {
                            reference.namespace().to_owned()
                        },
                        is_public: reference.is_public.unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default())
}

/// `_is_excluded_by_context`: any binding exception matching the derived
/// mode, agent, or project context.
fn is_excluded_by_context(
    crd: &CrdDocument,
    mode: &str,
    agent_id: Option<i64>,
    project_id: Option<i64>,
) -> bool {
    let Some(exceptions) = crd.spec.as_ref().and_then(|spec| spec.exceptions.as_ref()) else {
        return false;
    };
    for exception in exceptions {
        let exception_type = exception
            .as_ref()
            .and_then(|exception| exception.kind.as_deref());
        let value = exception
            .as_ref()
            .and_then(|exception| exception.value.as_deref());
        let (Some(exception_type), Some(value)) = (exception_type, value) else {
            continue;
        };
        let matches = match exception_type {
            "mode" => value == mode,
            "agent" => agent_id.is_some_and(|id| value == id.to_string()),
            "project" => project_id.is_some_and(|id| value == id.to_string()),
            _ => false,
        };
        if matches {
            return true;
        }
    }
    false
}

#[cfg(test)]
#[path = "resolver_tests.rs"]
mod tests;
