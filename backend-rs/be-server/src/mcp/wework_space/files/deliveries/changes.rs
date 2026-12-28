// SPDX-License-Identifier: Apache-2.0
//! Bind draft PR results to their execution and resume receipts that arrived
//! before the branch revision was known.
use super::*;
const INVALID: &str = "Invalid change request URL or number";
const LIVE: &str =
    "(deleted_at IS NULL OR deleted_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))";
#[derive(FromMysqlRow)]
struct Candidate {
    id: String,
    metadata: Option<Json<Value>>,
}
fn normalized(path: &str) -> &str {
    let path = path.trim().trim_matches('/');
    if path.to_ascii_lowercase().ends_with(".git") {
        &path[..path.len() - 4]
    } else {
        path
    }
}
fn identity(v: &Value) -> Value {
    let provider = arg(v, "provider");
    let repo = normalized(arg(v, "repository"));
    let repo = if provider == "github" {
        repo.to_lowercase()
    } else {
        repo.to_owned()
    };
    let number = v["number"]
        .as_i64()
        .or_else(|| arg(v, "number").parse().ok());
    json!([
        provider,
        arg(v, "instance_url")
            .trim()
            .trim_end_matches('/')
            .to_lowercase(),
        repo,
        number
    ])
}
fn binding_value(v: &Value) -> ToolResult<Value> {
    let url = url::Url::parse(arg(v, "url")).map_err(|_| INVALID)?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(INVALID);
    }
    let parts = url
        .path()
        .split('/')
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>();
    let repo = match (arg(v, "provider"), &parts[..]) {
        ("github", [path @ .., "pull", _]) if path.len() >= 2 => path.join("/"),
        ("gitlab", [path @ .., "-", "merge_requests", _]) if !path.is_empty() => path.join("/"),
        _ => return Err(INVALID),
    };
    if parts.last().and_then(|n| n.parse::<i64>().ok()) != v["number"].as_i64() {
        return Err(INVALID);
    }
    let now = chrono::Utc::now().naive_utc();
    Ok(
        json!({"provider":v["provider"],"instance_url":url.origin().ascii_serialization(),"repository":normalized(&repo),"number":v["number"],"url":v["url"],"head_branch":v["head_branch"],"base_branch":v["base_branch"],"head_commit":v["head_commit"],"source":"delivery","bound_at":now,"last_confirmed_at":now}),
    )
}
fn requests(meta: &Value) -> Vec<Value> {
    meta["change_requests"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v.is_object())
        .cloned()
        .collect()
}
fn index_key(project: &str, key: &Value) -> String {
    let parts = json!([
        "project-change-request-v1",
        project,
        key[0],
        key[1],
        key[2],
        key[3]
    ]);
    format!("{:x}", Sha256::digest(parts.to_string()))[..36].to_owned()
}
#[derive(Default)]
struct Owners {
    all: bool,
    rows: std::collections::HashMap<String, Candidate>,
}

impl Board<'_> {
    // A ready pointer lets GitHub claims lock only the previous and proposed
    // owners. Legacy projects and GitLab still require the active binding scan.
    async fn check_owners(
        &self,
        tx: &mut impl MysqlTransaction,
        binding: &Binding,
        key: &Value,
        owners: Option<Vec<String>>,
        cached: &mut Owners,
    ) -> MysqlResult<()> {
        use crate::sql_support::StatementArg;
        let full = owners.is_none();
        let owners = owners.map(|mut ids| {
            ids.sort();
            ids.dedup();
            ids.retain(|id| !cached.rows.contains_key(id));
            ids
        });
        if !cached.all && !owners.as_ref().is_some_and(Vec::is_empty) {
            let mut args = vec![StatementArg::Str(self.project.to_owned())];
            let filter = if let Some(owners) = owners {
                let slots = vec!["?"; owners.len()].join(",");
                args.extend(owners.into_iter().map(StatementArg::Str));
                format!("AND id IN ({slots})")
            } else {
                String::new()
            };
            let fresh:Vec<Candidate>=tx.fetch_all(format!(
            "SELECT id,JSON_EXTRACT(metadata,'$.change_requests') AS metadata
             FROM loop_items WHERE cloud_project_id=? AND resource_type='execution' AND {LIVE}
             AND (unlinked_at IS NULL OR unlinked_at IN ('1970-01-01 00:00:00','1970-01-01 00:00:01'))
             {filter} ORDER BY id FOR UPDATE"),args).await?;
            cached.all = full;
            for candidate in fresh {
                cached.rows.insert(candidate.id.clone(), candidate);
            }
        }
        if !cached.rows.contains_key(&binding.id) {
            return Err(denied(UNBOUND));
        }
        if cached.rows.values().any(|e| {
            e.id != binding.id
                && e.metadata
                    .as_ref()
                    .and_then(|m| m.0.as_array())
                    .is_some_and(|a| a.iter().any(|v| identity(v) == *key))
        }) {
            return Err(denied(
                "Change request is already bound to another active task",
            ));
        }
        Ok(())
    }

    pub(super) async fn bind_changes(
        &self,
        tx: &mut impl MysqlTransaction,
        binding: &Binding,
        results: &[Value],
    ) -> MysqlResult<()> {
        self.store_changes(tx, binding, results, "delivery")
            .await
            .map(|_| ())
    }

    pub(super) async fn store_changes(
        &self,
        tx: &mut impl MysqlTransaction,
        binding: &Binding,
        results: &[Value],
        source: &str,
    ) -> MysqlResult<Option<Value>> {
        let prs = results
            .iter()
            .filter(|r| r["kind"] == "pull_request")
            .collect::<Vec<_>>();
        if prs.is_empty() {
            return Ok(None);
        }
        let mut meta = metadata(&binding.metadata);
        let mut entries = requests(&meta);
        let required = loop_node_storage::required_columns(tx).await?;
        let unset = if required.contains("due_at") {
            "'1970-01-01 00:00:01'"
        } else {
            "NULL"
        };
        let mut cached = Owners::default();
        let mut last = None;
        for result in prs {
            let mut value = binding_value(result).map_err(denied)?;
            value["source"] = json!(source);
            let key = identity(&value);
            if key[0] != "github" {
                self.check_owners(tx, binding, &key, None, &mut cached)
                    .await?;
            }
            let mut positions = entries
                .iter()
                .enumerate()
                .filter_map(|(i, e)| (identity(e) == key).then_some(i));
            let pos = positions.next().unwrap_or(entries.len());
            if positions.next().is_some() {
                return Err(denied("Ambiguous change request"));
            }
            if let Some(old) = entries.get_mut(pos) {
                value["bound_at"] = old["bound_at"].clone();
                *old = value;
            } else {
                entries.push(value)
            }
            last = Some(pos);
            let head = arg(result, "head_commit").to_lowercase();
            if result["provider"] == "github" {
                let digest = index_key(self.project, &key);
                let sql = loop_node_storage::insert_sql(
                    &[
                        "id",
                        "resource_type",
                        "project_space",
                        "cloud_project_id",
                        "public_id",
                        "parent_id",
                        "sort_order",
                        "description",
                        "assignee_agent_id",
                        "next_item_number",
                        "version",
                        "created_at",
                        "updated_at",
                    ],
                    &[
                        "?",
                        "'change_request_index'",
                        "'default'",
                        "?",
                        "?",
                        "?",
                        "?",
                        "''",
                        "''",
                        "1",
                        "1",
                        "UTC_TIMESTAMP()",
                        "UTC_TIMESTAMP()",
                    ],
                    &required,
                );
                let deleted = if required.contains("deleted_at") {
                    "'1970-01-01 00:00:01'"
                } else {
                    "NULL"
                };
                tx.execute(
                    format!("{sql} ON DUPLICATE KEY UPDATE id=id"),
                    (
                        format!("pr:{digest}"),
                        self.project,
                        digest.as_str(),
                        binding.id.as_str(),
                        pos as i64,
                    ),
                )
                .await?;
                #[derive(FromMysqlRow)]
                struct Pointer {
                    parent_id: String,
                    metadata: Option<Json<Value>>,
                }
                let pointer:Pointer=tx.fetch_optional(
                    "SELECT parent_id,metadata FROM loop_items WHERE resource_type='change_request_index'
                     AND public_id=? AND cloud_project_id=? FOR UPDATE",
                    (digest.as_str(),self.project)
                ).await?.ok_or_else(||denied("Invalid change request index"))?;
                let marker = index_key(self.project, &json!(["github", "", "", null]));
                let ready:Option<(String,)>=tx.fetch_optional(format!(
                    "SELECT id FROM loop_items WHERE resource_type='change_request_index' AND public_id=?
                     AND cloud_project_id=? AND sort_order=-2 AND {LIVE}"
                ),(marker,self.project)).await?;
                let mut owners = vec![binding.id.clone()];
                if pointer.parent_id == self.project {
                    owners.extend(
                        metadata(&pointer.metadata)["candidates"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .map(str::to_owned),
                    );
                } else {
                    owners.push(pointer.parent_id)
                }
                self.check_owners(
                    tx,
                    binding,
                    &key,
                    ready.is_some().then_some(owners),
                    &mut cached,
                )
                .await?;
                tx.execute(format!("UPDATE loop_items SET version=version+1,parent_id=?,sort_order=?,deleted_at={deleted},metadata=JSON_OBJECT(),updated_at=UTC_TIMESTAMP() WHERE resource_type='change_request_index' AND public_id=? AND cloud_project_id=?"),(binding.id.as_str(),pos as i64,digest.as_str(),self.project)).await?;
                if matches!(head.len(), 40 | 64) {
                    tx.execute(format!("UPDATE loop_items SET path='',status='queued',storage_prefix=CONCAT('evt:due:0:id:',id),version=version+1,description='',due_at={unset},
                        metadata=JSON_SET(JSON_REMOVE(metadata,'$.processed_at','$.processing_started_at'),'$.reason','Change request binding added; pending reprocessing','$.attempt_count',GREATEST(COALESCE(CAST(JSON_EXTRACT(metadata,'$.attempt_count') AS SIGNED),0)-1,0))
                        WHERE cloud_project_id=? AND path=? AND source='github' AND resource_type='incoming_event' AND status IN ('unresolved','processing') AND {LIVE}"),(self.project,format!("pr-wait:{digest}:{head}"))).await?;
                }
            }
            let recent:Vec<Candidate>=tx.fetch_all(format!("SELECT id,metadata FROM loop_items WHERE cloud_project_id=? AND resource_type='incoming_event' AND status='unresolved' AND (source=? OR source IS NULL OR source='') AND (path IS NULL OR path='') AND {LIVE} ORDER BY created_at DESC LIMIT 200 FOR UPDATE"),(self.project,arg(result,"provider"))).await?;
            for event in recent {
                let mut doc = metadata(&event.metadata);
                if !doc["normalized_events"].as_array().is_some_and(|items| {
                    items.iter().any(|e| {
                        identity(&e["subject"]) == key
                            && (e["event_type"] != "change_request.checks_completed"
                                || arg(&e["subject"], "head_commit").eq_ignore_ascii_case(&head))
                    })
                }) {
                    continue;
                }
                doc.as_object_mut().unwrap().remove("processed_at");
                doc["reason"] = json!("Change request binding added; pending reprocessing");
                tx.execute(format!("UPDATE loop_items SET version=version+1,description='',due_at={unset},metadata=?,status=IF(source='github' AND ?,'queued','received'),storage_prefix=IF(status='queued',CONCAT('evt:due:0:id:',id),CONCAT('evt:py:0:',COALESCE(NULLIF(public_id,''),id))) WHERE id=? AND resource_type='incoming_event' AND status='unresolved'"),(doc.to_string(),doc["collection_mode"]=="webhook",event.id)).await?;
            }
        }
        let stored = last.and_then(|pos| entries.get(pos).cloned());
        meta["change_requests"] = Value::Array(entries);
        tx.execute("UPDATE loop_items SET metadata=?,version=version+1,updated_at=UTC_TIMESTAMP() WHERE resource_type='execution' AND id=?",(meta.to_string(),binding.id.as_str())).await?;
        Ok(stored)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn github_identities_are_case_insensitive_but_numbers_are_verified() {
        let mut pr =
            json!({"provider":"github","url":"https://github.com/Org/Repo/pull/3","number":3});
        assert_eq!(
            identity(&binding_value(&pr).unwrap()),
            json!(["github", "https://github.com", "org/repo", 3])
        );
        pr["number"] = json!(4);
        assert!(binding_value(&pr).is_err());
    }
}
