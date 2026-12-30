// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

#[derive(Default, serde::Deserialize)]
#[serde(default)]
pub(crate) struct RuntimeCapacityInput {
    active: Option<i64>,
    limit: Option<i64>,
    active_task_ids: Option<Vec<String>>,
}

pub(crate) fn active_capacity(value: &serde_json::Value) -> i64 {
    let capacity = serde_json::from_value::<RuntimeCapacityInput>(value.clone()).ok();
    validated_slots(capacity.as_ref()).0
}
pub(crate) fn validated_slots(capacity: Option<&RuntimeCapacityInput>) -> (i64, i64) {
    let slots = || {
        let capacity = capacity?;
        let active = capacity.active?;
        let limit = capacity.limit?;
        let ids = capacity.active_task_ids.as_ref()?;
        if active < 0
            || !(1..=60).contains(&limit)
            || ids.len() as i64 != active
            || ids.iter().any(|id| id.is_empty())
        {
            return None;
        }
        if ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len() {
            return None;
        }
        Some((active, limit))
    };
    slots().unwrap_or((0, 0))
}
