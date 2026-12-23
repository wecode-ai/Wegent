// SPDX-License-Identifier: Apache-2.0
use super::*;
use crate::socketio::project_chat_messages::{
    HistoryPage, MESSAGE_COLUMNS, fetch_history, message_views,
};
use crate::sql_support::StatementArg;
#[derive(Deserialize, serde::Serialize)]
struct Selection {
    mode: String,
    count: Option<i64>,
    #[serde(default)]
    message_ids: Vec<String>,
}
impl Board<'_> {
    pub(super) async fn select_chat(&self, args: &Value) -> ToolResult<Option<Value>> {
        if !args["chat"].is_null() {
            if !args["chat_selection"].is_null() {
                return Err("chat and chat_selection are mutually exclusive");
            }
            if !args["chat"].is_object() {
                return Err("chat must be an object");
            }
            return Ok(Some(args["chat"].clone()));
        }
        if args["chat_selection"].is_null() {
            return Ok(None);
        }
        let selection: Selection = serde_json::from_value(args["chat_selection"].clone())
            .map_err(|_| "Invalid chat selection")?;
        let mut mysql = &self.state.mysql;
        let ids = &selection.message_ids;
        let rows = match (selection.mode.as_str(), selection.count, ids.len()) {
            ("all", None, 0) => fetch_history(
                &mut mysql,
                self.project,
                Some(self.item),
                None,
                HistoryPage::All,
            )
            .await
            .map_err(unavailable)?,
            ("latest", Some(limit @ 1..=500), 0) => fetch_history(
                &mut mysql,
                self.project,
                Some(self.item),
                None,
                HistoryPage::Latest { limit },
            )
            .await
            .map_err(unavailable)?,
            ("message_ids", None, 1..=500) => {
                let mut params = vec![
                    StatementArg::Str(self.project.into()),
                    StatementArg::Str(self.item.into()),
                ];
                params.extend(ids.iter().cloned().map(StatementArg::Str));
                let rows:Vec<crate::socketio::project_chat_messages::MessageRow>=mysql.fetch_all(format!(
                    "SELECT {MESSAGE_COLUMNS} FROM project_chat_messages WHERE project_id=? AND task_id=? AND (deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01')) AND message_id IN ({}) ORDER BY id ASC",vec!["?";ids.len()].join(",")),params).await.map_err(unavailable)?;
                if ids
                    .iter()
                    .any(|id| !rows.iter().any(|row| row.message_id == *id))
                {
                    return Err("Chat messages not found");
                }
                rows
            }
            _ => return Err("Invalid chat selection"),
        };
        let mut messages = Vec::new();
        for chunk in rows.chunks(500) {
            messages.extend(
                message_views(mysql, i64::from(self.user), chunk)
                    .await
                    .map_err(unavailable)?,
            );
        }
        Ok(Some(json!({"selection":selection,"messages":messages})))
    }
}
pub(super) fn relative_path(raw: &str) -> ToolResult<String> {
    let normalized = raw.replace('\\', "/");
    let path = normalized.trim_matches('/');
    let key = path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/");
    if path.chars().count() > 700 || !delivery_update::safe_path(&key) {
        return Err("Invalid asset path");
    }
    Ok(key)
}
const INVALID: &str = "Invalid delivery fulfillment";
fn text<'a>(v: &'a Value, key: &str, min: usize, max: usize) -> ToolResult<&'a str> {
    v[key]
        .as_str()
        .filter(|v| (min..=max).contains(&v.chars().count()))
        .ok_or(INVALID)
}
pub(super) fn fulfillments(args: &Value, assets: &[Asset]) -> ToolResult<Vec<Value>> {
    if args["fulfillments"].is_null() {
        return Ok(vec![]);
    }
    let values = args["fulfillments"].as_array().ok_or(INVALID)?;
    if values.len() > 100 {
        return Err("A Delivery can fulfill at most 100 requirements");
    }
    let mut results = Vec::new();
    let mut requirements = std::collections::HashSet::new();
    for v in values {
        let kind = arg(v, "kind");
        let requirement_id = text(v, "requirement_id", 1, 64)?;
        if !requirements.insert(requirement_id) {
            return Err("a Delivery can fulfill each requirement only once");
        }
        let mut out = json!({"requirement_id":requirement_id,"kind":kind});
        match kind {
            "text" => out["text"] = json!(text(v, "text", 1, 100000)?),
            "file" => {
                let ids = v["asset_ids"].as_array().ok_or(INVALID)?;
                if ids.len() != 1 || !assets.iter().any(|a| a.id == ids[0]) {
                    return Err("File fulfillment must reference one asset in this Delivery");
                }
                out["asset_ids"] = json!(ids);
            }
            "code_snapshot" => {
                let id = text(v, "asset_id", 1, 64)?;
                let sha = text(v, "sha256", 64, 64)?;
                if !assets.iter().any(|a| a.id == id && a.sha256 == sha) {
                    return Err("Code snapshot does not match this Delivery asset");
                }
                out["asset_id"] = json!(id);
                out["sha256"] = json!(sha);
                for key in ["base_revision", "head_revision"] {
                    if !v[key].is_null() {
                        text(v, key, 0, 255)?;
                    }
                    out[key] = v[key].clone();
                }
                let files = v.get("changed_files").cloned().unwrap_or_else(|| json!([]));
                if !files
                    .as_array()
                    .is_some_and(|a| a.len() <= 5000 && a.iter().all(Value::is_string))
                {
                    return Err(INVALID);
                }
                out["changed_files"] = files;
            }
            "git_branch" => {
                let remote = text(v, "remote_url", 1, 2000)?.trim();
                if !["https://", "ssh://", "git@"]
                    .iter()
                    .any(|s| remote.starts_with(s))
                    && !remote.ends_with(".git")
                {
                    return Err(INVALID);
                }
                out["remote_url"] = json!(remote);
                out["branch"] = json!(text(v, "branch", 1, 255)?);
                out["commit_sha"] = json!(text(v, "commit_sha", 7, 64)?);
            }
            "url" | "pull_request" => {
                let url = text(v, "url", 1, 2000)?.trim();
                if !url.starts_with("https://") && !url.starts_with("http://") {
                    return Err(INVALID);
                }
                out["url"] = json!(url);
                if kind == "url" {
                    if v.get("title").is_some() {
                        text(v, "title", 0, 255)?;
                    }
                    out["title"] = json!(arg(v, "title"));
                } else {
                    if !matches!(arg(v, "provider"), "github" | "gitlab")
                        || v["number"].as_i64().unwrap_or(0) < 1
                        || v.get("state").is_some_and(|s| s != "draft")
                    {
                        return Err(INVALID);
                    }
                    out["provider"] = v["provider"].clone();
                    out["number"] = v["number"].clone();
                    out["state"] = json!("draft");
                    for key in ["head_branch", "base_branch"] {
                        out[key] = json!(text(v, key, 1, 255)?);
                    }
                    out["head_commit"] = json!(text(v, "head_commit", 7, 64)?);
                }
            }
            _ => return Err(INVALID),
        }
        results.push(out);
    }
    Ok(results)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalize_asset_paths() {
        assert_eq!(relative_path("/a//./b\\c").unwrap(), "a/b/c");
        assert!(relative_path("../a").is_err());
        assert!(relative_path("a/../b").is_err());
    }
    #[test]
    fn typed_results_reject_foreign_assets_and_invalid_urls() {
        let result = |v: Value| fulfillments(&json!({"fulfillments":[v]}), &[]);
        assert!(
            result(json!({"kind":"file","requirement_id":"r","asset_ids":["foreign"]})).is_err()
        );
        assert!(result(json!({"kind":"url","requirement_id":"r","url":"file:///x"})).is_err());
        assert_eq!(
            result(json!({"kind":"url","requirement_id":"r","url":"https://example.org"})).unwrap()
                [0]["title"],
            ""
        );
    }

    #[test]
    fn fulfillments_reject_more_than_one_hundred_and_duplicate_requirements() {
        let items: Vec<Value> = (0..101)
            .map(|index| {
                json!({
                    "kind": "url",
                    "requirement_id": format!("r{index}"),
                    "url": "https://example.org"
                })
            })
            .collect();
        assert_eq!(
            fulfillments(&json!({"fulfillments": items}), &[]).unwrap_err(),
            "A Delivery can fulfill at most 100 requirements"
        );
        let duplicate = json!({"fulfillments": [
            {"kind": "url", "requirement_id": "r", "url": "https://example.org"},
            {"kind": "url", "requirement_id": "r", "url": "https://example.org"}
        ]});
        assert_eq!(
            fulfillments(&duplicate, &[]).unwrap_err(),
            "a Delivery can fulfill each requirement only once"
        );
    }
}
