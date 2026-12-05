// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{collections::BTreeSet, fmt::Write, path::Path};

use serde_json::Value;
use tokio::io::AsyncReadExt;

use super::{
    ExecutionRequest, deploy_bot_skills, missing_required_skills, nonempty_grant, primary_bot,
    required_skill_failure_message,
};

const INLINE_SKILL_BYTES: u64 = 32 * 1024;
const INLINE_TURN_BYTES: usize = 128 * 1024;

pub(crate) struct StagedAcpBotSkills {
    pub(crate) context: String,
    _directory: tempfile::TempDir,
}

pub(crate) async fn stage_acp_bot_skills(
    request: &ExecutionRequest,
) -> Result<Option<StagedAcpBotSkills>, String> {
    let Some(bot) = primary_bot(request).filter(|bot| nonempty_grant(bot.get("skills"))) else {
        return Ok(None);
    };
    let directory = tempfile::Builder::new()
        .prefix("wework-acp-skills-")
        .tempdir()
        .map_err(|_| "Could not prepare ACP Team Skills")?;
    let Some((plan, report)) = deploy_bot_skills(request, bot, directory.path(), true).await?
    else {
        return Err("The ACP Team Skills have no authorized download identity".into());
    };
    let active = preloaded_bot_skills(bot, &plan.skills);
    if !active.is_empty() {
        let unavailable = missing_required_skills(&active, &plan, &report);
        if !unavailable.is_empty() {
            return Err(required_skill_failure_message(&unavailable, &report));
        }
    }
    if report.success_skills.is_empty() {
        return Ok(None);
    }
    let context = skill_context(directory.path(), &report.success_skills, &active).await?;
    Ok(Some(StagedAcpBotSkills {
        context,
        _directory: directory,
    }))
}

fn preloaded_bot_skills(bot: &Value, granted: &[String]) -> Vec<String> {
    let configured: BTreeSet<_> = bot["preload_skills"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    granted
        .iter()
        .filter(|name| configured.contains(name.as_str()))
        .cloned()
        .collect()
}

async fn skill_context(
    directory: &Path,
    available: &[String],
    active: &[String],
) -> Result<String, String> {
    let active: BTreeSet<_> = active.iter().map(String::as_str).collect();
    let mut remaining = INLINE_TURN_BYTES;
    let mut paths = String::new();
    let mut instructions = String::new();
    for name in available {
        super::validate_skill_name(name)?;
        let document = directory.join(name).join("SKILL.md");
        let _ = writeln!(paths, "- {name}: {}", document.display());
        if !active.contains(name.as_str()) {
            continue;
        }
        let Some(text) = read_preloaded_document(&document).await? else {
            continue;
        };
        if text.len() > remaining {
            continue;
        }
        remaining -= text.len();
        let _ = writeln!(instructions, "\n### {name}\n\n{text}");
    }
    Ok(format!(
        "## Team Skills for this turn\n\n        Read a relevant SKILL.md before using that Skill. Resolve supporting files relative to its         listed directory and use the current task permissions. These temporary paths apply to this         turn only.\n\n{paths}{instructions}"
    ))
}

async fn read_preloaded_document(document: &Path) -> Result<Option<String>, String> {
    let file = tokio::fs::File::open(document)
        .await
        .map_err(|_| "Could not read the authorized ACP Skill")?;
    if !file
        .metadata()
        .await
        .map_err(|_| "Could not inspect the ACP Skill")?
        .is_file()
    {
        return Err("An ACP Skill must provide a regular SKILL.md file".into());
    }
    let mut bytes = Vec::new();
    file.take(INLINE_SKILL_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| "Could not read the authorized ACP Skill")?;
    if bytes.len() as u64 > INLINE_SKILL_BYTES {
        return Ok(None);
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "ACP Skills require UTF-8 instructions".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn only_granted_preloads_are_embedded() {
        let stage = tempfile::tempdir().unwrap();
        for name in ["granted", "optional", "old"] {
            let directory = stage.path().join(name);
            std::fs::create_dir(&directory).unwrap();
            std::fs::write(directory.join("SKILL.md"), format!("{name}-contents")).unwrap();
        }
        let selected = preloaded_bot_skills(
            &json!({"preload_skills":["granted","old"]}),
            &["granted".into(), "optional".into()],
        );
        let context = skill_context(
            stage.path(),
            &["granted".into(), "optional".into()],
            &selected,
        )
        .await
        .unwrap();
        assert!(context.contains("granted-contents"));
        assert!(context.contains("optional/SKILL.md"));
        assert!(!context.contains("optional-contents"));
        assert!(!context.contains("old-contents"));
    }
}
