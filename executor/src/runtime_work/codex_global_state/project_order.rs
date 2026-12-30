// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

use super::{
    normalize_path_or_raw, normalized_text_list, PROJECT_ORDER_KEY, SAVED_WORKSPACE_ROOTS_KEY,
};

pub(super) fn include_workspace(payload: &mut Map<String, Value>, workspace_path: &str) {
    let mut roots = normalized_text_list(payload.get(SAVED_WORKSPACE_ROOTS_KEY));
    include_with_roots(payload, [workspace_path], &roots);
    if !roots.iter().any(|root| root == workspace_path) {
        roots.insert(0, workspace_path.to_owned());
        payload.insert(
            SAVED_WORKSPACE_ROOTS_KEY.to_owned(),
            Value::Array(roots.into_iter().map(Value::String).collect()),
        );
    }
}

pub(super) fn include<'a>(
    payload: &mut Map<String, Value>,
    ids: impl IntoIterator<Item = &'a str>,
) {
    let roots = normalized_text_list(payload.get(SAVED_WORKSPACE_ROOTS_KEY));
    include_with_roots(payload, ids, &roots);
}

// Opening, editing and synchronizing projects only establish membership.
// Only an explicit reorder can move a project already in the sidebar.
fn include_with_roots<'a>(
    payload: &mut Map<String, Value>,
    ids: impl IntoIterator<Item = &'a str>,
    roots: &[String],
) {
    let mut order = reconciled(payload, roots);
    let mut seen = HashSet::with_capacity(order.len());
    order.retain(|id| seen.insert(id.clone()));
    let added = ids
        .into_iter()
        .map(normalize_path_or_raw)
        .filter(|id| !id.is_empty() && seen.insert(id.clone()))
        .collect::<Vec<_>>();
    let previous_len = payload
        .get(PROJECT_ORDER_KEY)
        .and_then(Value::as_array)
        .map(Vec::len);
    if added.is_empty() && previous_len == Some(order.len()) {
        return;
    }
    payload.insert(
        PROJECT_ORDER_KEY.to_owned(),
        Value::Array(added.into_iter().chain(order).map(Value::String).collect()),
    );
}

pub(super) fn reorder(
    payload: &mut Map<String, Value>,
    value: &str,
    before_value: Option<&str>,
    insert_at_end: bool,
) {
    let roots = normalized_text_list(payload.get(SAVED_WORKSPACE_ROOTS_KEY));
    let mut values = reconciled(payload, &roots);
    values.retain(|item| item != value);
    let index = if insert_at_end {
        values.len()
    } else {
        before_value
            .and_then(|before| values.iter().position(|item| item == before))
            .unwrap_or(0)
    };
    values.insert(index, value.to_owned());
    payload.insert(
        PROJECT_ORDER_KEY.to_owned(),
        Value::Array(values.into_iter().map(Value::String).collect()),
    );
}

// Legacy workspaces can be missing from project-order. Insert each after the
// previous saved root, using a successor index to splice roots in constant time.
pub(super) fn reconciled(payload: &Map<String, Value>, roots: &[String]) -> Vec<String> {
    let order = normalized_text_list(payload.get(PROJECT_ORDER_KEY));
    if roots.is_empty() {
        return order;
    }
    let mut next = HashMap::with_capacity(order.len());
    let mut seen = HashSet::with_capacity(order.len());
    let mut previous = None;
    for id in &order {
        if seen.insert(id) {
            next.insert(previous, id);
            previous = Some(id);
        }
    }
    previous = None;
    for root in roots {
        if seen.insert(root) {
            if let Some(successor) = next.insert(previous, root) {
                next.insert(Some(root), successor);
            }
        }
        previous = Some(root);
    }
    let mut result = Vec::with_capacity(seen.len());
    let mut previous = None;
    while let Some(&id) = next.get(&previous) {
        result.push(id.clone());
        previous = Some(id);
    }
    result
}
