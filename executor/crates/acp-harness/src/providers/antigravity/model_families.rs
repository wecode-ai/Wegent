// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use std::collections::HashSet;

use crate::models::{Choices, SessionModelEffort, SessionModelFamily};

const ORCHESTRATOR_MODEL_ID: &str = "gemini-pro-orchestrator";
const ORCHESTRATOR_MODEL_PREFIX: &str = "gemini-pro-orchestrator-";
const MAX_INDEXED_WORDS: usize = 12;
const MAX_SPAN_WORDS: usize = 4;

pub fn is_antigravity_orchestrator_model_id(id: &str) -> bool {
    id.eq_ignore_ascii_case(ORCHESTRATOR_MODEL_ID)
        || (id.len() > ORCHESTRATOR_MODEL_PREFIX.len()
            && id.as_bytes()[..ORCHESTRATOR_MODEL_PREFIX.len()]
                .eq_ignore_ascii_case(ORCHESTRATOR_MODEL_PREFIX.as_bytes()))
}

fn normalized_words(text: &str) -> Vec<String> {
    text.split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .take(MAX_INDEXED_WORDS)
        .map(str::to_ascii_lowercase)
        .collect()
}

pub fn antigravity_orchestrator_planner_key(id: &str, label: &str) -> Option<String> {
    if !is_antigravity_orchestrator_model_id(id) {
        return None;
    }
    let raw = if id.len() > ORCHESTRATOR_MODEL_PREFIX.len() {
        id[ORCHESTRATOR_MODEL_PREFIX.len()..].trim()
    } else {
        let start = label.rfind('(')?;
        let end = label.rfind(')')?;
        if end <= start + 1 {
            return None;
        }
        label[start + 1..end].trim()
    };
    let words = normalized_words(raw);
    if words.is_empty() {
        return None;
    }
    Some(words.join("-"))
}

fn text_contains_planner_span(text: &str, planner_words: &[&str]) -> bool {
    if planner_words.is_empty() || planner_words.len() > MAX_SPAN_WORDS {
        return false;
    }
    let words = normalized_words(text);
    words.windows(planner_words.len()).any(|window| {
        window
            .iter()
            .map(String::as_str)
            .eq(planner_words.iter().copied())
    })
}

/// Returns true when a standalone Antigravity model (ID or label) backs the
/// normalized planner key produced by `antigravity_orchestrator_planner_key`.
pub fn antigravity_model_matches_planner(id: &str, label: &str, planner_key: &str) -> bool {
    if is_antigravity_orchestrator_model_id(id) {
        return false;
    }
    let planner_words: Vec<&str> = planner_key
        .split('-')
        .filter(|word| !word.is_empty())
        .collect();
    text_contains_planner_span(id, &planner_words)
        || text_contains_planner_span(label, &planner_words)
}

fn index_word_spans(text: &str, spans: &mut HashSet<String>) {
    let words = normalized_words(text);
    for start in 0..words.len() {
        let max_end = (start + MAX_SPAN_WORDS).min(words.len());
        let mut span = words[start].clone();
        spans.insert(span.clone());
        for word in &words[start + 1..max_end] {
            span.push('-');
            span.push_str(word);
            spans.insert(span.clone());
        }
    }
}

/// Drops legacy flat Antigravity Orchestrator rows whose planner model is not
/// offered as a standalone model on the current account, while retaining them
/// whenever the backing planner is present (e.g. Enterprise Argon) or when no
/// standalone models exist to compare against.
pub fn retain_available_antigravity_models<T>(
    models: &mut Vec<T>,
    id: impl Fn(&T) -> &str,
    label: impl Fn(&T) -> &str,
) -> Vec<String> {
    if !models
        .iter()
        .any(|model| is_antigravity_orchestrator_model_id(id(model)))
    {
        return Vec::new();
    }
    let mut standalone_spans = HashSet::new();
    let mut has_standalone = false;
    for model in models.iter() {
        let model_id = id(model);
        if is_antigravity_orchestrator_model_id(model_id) {
            continue;
        }
        has_standalone = true;
        index_word_spans(model_id, &mut standalone_spans);
        index_word_spans(label(model), &mut standalone_spans);
    }
    if !has_standalone {
        return Vec::new();
    }

    let mut removed = Vec::new();
    models.retain(|model| {
        let Some(planner) = antigravity_orchestrator_planner_key(id(model), label(model)) else {
            return true;
        };
        if standalone_spans.contains(&planner) {
            return true;
        }
        removed.push(id(model).to_owned());
        false
    });
    removed
}

pub(super) fn project_families(legacy: &mut Choices, families: &Choices, thoughts: &Choices) {
    if let Some((family, effort)) = families
        .current
        .as_ref()
        .filter(|id| families.by_id.contains_key(*id))
        .zip(thoughts.current.as_ref())
    {
        let active = format!("{family}-{effort}");
        if legacy.by_id.contains_key(&active) {
            legacy.set_current(&active);
        }
    }

    let mut counts = vec![0; families.entries.len()];
    let variants: Vec<_> = legacy
        .entries
        .iter()
        .map(|model| {
            let (family, effort) = match_variant(&model.id, families, thoughts)?;
            counts[family] += 1;
            Some((family, effort))
        })
        .collect();
    for (model, variant) in legacy.entries.iter_mut().zip(variants) {
        if let Some((family, effort)) = variant.filter(|(family, _)| counts[*family] >= 2) {
            let family = &families.entries[family];
            let thought = &thoughts.entries[effort];
            model.family = Some(SessionModelFamily {
                id: family.id.clone(),
                label: family.name.clone(),
                effort: SessionModelEffort {
                    id: thought.id.clone(),
                    label: thought.name.clone(),
                    order: effort,
                },
            });
        }
    }
}

fn match_variant(model_id: &str, families: &Choices, thoughts: &Choices) -> Option<(usize, usize)> {
    if families.by_id.contains_key(model_id) {
        return None;
    }
    let mut matches = model_id.match_indices('-').filter_map(|(split, _)| {
        let family = families.by_id.get(&model_id[..split])?;
        let effort = thoughts.by_id.get(&model_id[split + 1..])?;
        Some((*family, *effort))
    });
    let choice = matches.next()?;
    matches.next().is_none().then_some(choice)
}
