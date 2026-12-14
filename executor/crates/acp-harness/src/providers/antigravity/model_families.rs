// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::models::{Choices, SessionModelEffort, SessionModelFamily};

pub(super) fn project_families(legacy: &mut Choices, families: &Choices, thoughts: &Choices) {
    if let Some((family, effort)) = families.current.as_ref().zip(thoughts.current.as_ref()) {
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
