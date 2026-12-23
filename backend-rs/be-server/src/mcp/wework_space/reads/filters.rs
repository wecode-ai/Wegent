// SPDX-License-Identifier: Apache-2.0

//! Materialized board filter, projection and grouping semantics.
use super::*;
use chrono::{DateTime, NaiveDateTime};
use std::collections::{BTreeMap, HashSet};

const DATES: [&str; 3] = ["created_at", "updated_at", "due_at"];

fn timestamp(value: &Value) -> Option<DateTime<Utc>> {
    let value = value.as_str()?.to_ascii_uppercase();
    DateTime::parse_from_rfc3339(&value)
        .map(|dt| dt.to_utc())
        .or_else(|_| value.parse::<NaiveDateTime>().map(|dt| dt.and_utc()))
        .ok()
}

pub(super) fn validate(args: &Value) -> ToolResult<()> {
    if args.get("statuses").is_some() && args.get("exclude_statuses").is_some() {
        return Err("Status inclusion and exclusion are exclusive");
    }
    if args.get("assignees").is_some() && args["unassigned"] == true {
        return Err("Assignees and unassigned are exclusive");
    }
    for field in DATES {
        let interval = &args[field];
        for bound in ["from", "to"] {
            if interval.get(bound).is_some() && timestamp(&interval[bound]).is_none() {
                return Err("Invalid timestamp");
            }
        }
        if let (Some(start), Some(end)) = (timestamp(&interval["from"]), timestamp(&interval["to"]))
            && start >= end
        {
            return Err("Invalid time interval");
        }
    }
    if (args.get("query_id").is_some()
        || args.get("cursor").is_some()
        || args.get("continuation_cursor").is_some())
        && args.as_object().is_some_and(|obj| {
            obj.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "cursor" | "continuation_cursor" | "query_id" | "limit"
                )
            })
        })
    {
        return Err("A query ID or cursor cannot change query filters");
    }
    Ok(())
}
fn assignee(item: &Value) -> Value {
    for kind in ["user", "agent", "group", "team"] {
        let id = &item[format!("assignee_{kind}_id")];
        if !id.is_null() {
            return json!({"type":kind,"id":crate::json_compat::python_str(id)});
        }
    }
    for group in [
        &item["collaboration_group"],
        &item["metadata"]["collaboration_group"],
    ] {
        if crate::json_compat::python_truthy(&group["id"]) {
            return json!({"type":"group","id":crate::json_compat::python_str(&group["id"])});
        }
    }
    Value::Null
}

fn matches(item: &Value, filters: &Value, parents: &HashSet<&str>) -> bool {
    let query = casefold(text_field(filters, "query").trim());
    if !query.is_empty() {
        let fields = [&item["id"], &item["title"], &item["description"]]
            .into_iter()
            .chain(array(&item["tags"]))
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        if !casefold(&fields).contains(&query) {
            return false;
        }
    }
    for (key, field) in [
        ("statuses", "status"),
        ("priorities", "priority"),
        ("creator_user_ids", "created_by_user_id"),
    ] {
        if let Some(values) = filters.get(key)
            && !array(values).contains(&json!(crate::json_compat::python_str(&item[field])))
        {
            return false;
        }
    }
    if array(&filters["exclude_statuses"]).contains(&item["status"])
        || filters
            .get("assignees")
            .is_some_and(|values| !array(values).contains(&item["assignee"]))
        || (filters["unassigned"] == true && !item["assignee"].is_null())
        || filters.get("parent").is_some_and(|parent| {
            item["parent_id"] != parent["item_id"] || item["target"]["space"] != parent["space"]
        })
        || filters["has_children"]
            .as_bool()
            .is_some_and(|has| has != parents.contains(text_field(item, "id")))
    {
        return false;
    }
    if let Some(tags) = filters.get("tags") {
        let contains = |v: &Value| array(&item["tags"]).contains(v);
        let mut selected = array(&tags["values"]).iter();
        if !(if tags["mode"] == "any" {
            selected.any(contains)
        } else {
            selected.all(contains)
        }) {
            return false;
        }
    }
    for field in DATES {
        if let Some(interval) = filters.get(field) {
            let Some(stamp) = timestamp(&item[field]) else {
                return false;
            };
            if timestamp(&interval["from"]).is_some_and(|start| stamp < start)
                || timestamp(&interval["to"]).is_some_and(|end| stamp >= end)
            {
                return false;
            }
        }
    }
    true
}

pub(super) fn select(
    space: &Value,
    items: &[Value],
    board: &[Value],
    filters: &Value,
) -> Vec<Value> {
    let parents = board
        .iter()
        .filter_map(|v| v["parent_id"].as_str())
        .collect();
    items
        .iter()
        .filter_map(|item| {
            let mut row = item.clone();
            row["target"] = json!({"space":space,"item_id":item["id"]});
            row["assignee"] = assignee(item);
            matches(&row, filters, &parents).then_some(row)
        })
        .collect()
}

fn sort_values<K: Ord>(items: &mut [Value], descending: bool, key: impl Fn(&Value) -> K) {
    if descending {
        items.sort_by_cached_key(|item| std::cmp::Reverse(key(item)));
    } else {
        items.sort_by_cached_key(|item| key(item));
    }
}

pub(super) fn sort(sorted: &mut [Value], filters: &Value) -> ToolResult<()> {
    sorted.sort_by_cached_key(|item| digest(item["target"].clone()));
    for order in array(&filters["sort"]).iter().rev() {
        let field = text_field(order, "field");
        let desc = order["direction"] == "desc";
        if DATES.contains(&field) {
            if sorted
                .iter()
                .any(|v| !v[field].is_null() && timestamp(&v[field]).is_none())
            {
                return Err("Invalid source timestamp");
            }
            sort_values(sorted, desc, |v| timestamp(&v[field]));
        } else {
            sort_values(sorted, desc, |v| casefold(text_field(v, field)));
        }
    }
    Ok(())
}

pub(super) fn page(sorted: &[Value], filters: &Value, offset: usize, limit: usize) -> Vec<Value> {
    let mut page = sorted
        .iter()
        .skip(offset)
        .take(limit)
        .cloned()
        .collect::<Vec<_>>();
    if filters["projection"] != "detail" {
        for item in &mut page {
            if let Some(obj) = item.as_object_mut() {
                obj.retain(|key, _| {
                    matches!(
                        key.as_str(),
                        "id" | "target"
                            | "title"
                            | "status"
                            | "priority"
                            | "assignee"
                            | "version"
                            | "updated_at"
                            | "created_by_user_id"
                    )
                });
            }
        }
    }
    page
}

pub(super) fn buckets(items: &[Value], dimensions: &[Value]) -> Vec<Value> {
    let mut groups: BTreeMap<String, (Value, usize)> = BTreeMap::new();
    for item in items {
        let mut group = json!({});
        let mut by_tag = false;
        for field in dimensions.iter().filter_map(Value::as_str) {
            group[field] = match field {
                "space" => item["target"]["space"].clone(),
                "creator" => item["created_by_user_id"].clone(),
                "tag" => {
                    by_tag = true;
                    Value::Null
                }
                _ => item[field].clone(),
            };
        }
        let tags = array(&item["tags"]);
        if by_tag && !tags.is_empty() {
            for tag in tags {
                group["tag"] = tag.clone();
                groups
                    .entry(digest(group.clone()))
                    .or_insert_with(|| (group.clone(), 0))
                    .1 += 1;
            }
        } else {
            groups.entry(digest(group.clone())).or_insert((group, 0)).1 += 1;
        }
    }
    groups
        .into_values()
        .map(|(group, count)| json!({"group":group,"count":count}))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn server_filters_apply_board_wide_hierarchy_tags_and_half_open_utc_intervals() {
        let space = json!({"project_store":"backend","space_id":"9"});
        let items = [
            json!({"id":"p","tags":["red","green"],"assignee_user_id":4,"title":"A Test","created_by_user_id":7,"created_at":"2026-01-02T08:00:00+08:00"}),
        ];
        let board = [json!({"id":"c","parent_id":"p"})];
        let mut filters = json!({"query":"test","creator_user_ids":["7"],"has_children":true,"tags":{"mode":"all","values":["red","green"]},"assignees":[{"type":"user","id":"4"}],"created_at":{"from":"2026-01-02T00:00:00Z","to":"2026-01-03T00:00:00Z"}});
        let rows = select(&space, &items, &board, &filters);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["target"]["space"], space);
        assert!(select(&space, &items, &[], &filters).is_empty());
        filters["created_at"] = json!({"to":"2026-01-02T00:00:00Z"});
        assert!(select(&space, &items, &board, &filters).is_empty());
    }

    #[test]
    fn invalid_combinations_never_change_a_saved_scan() {
        for filters in [
            json!({"statuses":[],"exclude_statuses":[]}),
            json!({"unassigned":true,"assignees":[]}),
            json!({"created_at":{"from":"2026-01-03T00:00:00Z","to":"2026-01-02T00:00:00Z"}}),
            json!({"query_id":"a","query":"updated"}),
            json!({"cursor":"a","scope":{"kind":"accessible"}}),
        ] {
            assert!(validate(&filters).is_err());
        }
    }

    #[test]
    fn text_matching_and_ordering_use_unicode_case_folding() {
        let space = json!({"project_store":"backend","space_id":"9"});
        let items = [
            json!({"id":"a","title":"Straße","created_by_user_id":1}),
            json!({"id":"b","title":"STRASSE","created_by_user_id":1}),
        ];
        let rows = select(&space, &items, &[], &json!({"query":"STRASSE"}));
        assert_eq!(rows.len(), 2);
        let mut sorted = select(&space, &items, &[], &json!({}));
        sorted.sort_by_cached_key(|item| digest(item["target"].clone()));
        sort(
            &mut sorted,
            &json!({"sort":[{"field":"title","direction":"asc"}]}),
        )
        .unwrap();
        assert_eq!(
            sorted
                .iter()
                .map(|row| text_field(row, "id"))
                .collect::<Vec<_>>(),
            vec!["a", "b"]
        );
    }
}
