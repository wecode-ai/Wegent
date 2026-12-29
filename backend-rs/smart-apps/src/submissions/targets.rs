// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::sql_support::{
    StatementArg::{Int, Str},
    id_in_clause,
};
use brz_mysql::MysqlExecutor;
use std::collections::{HashMap, HashSet};

pub(super) async fn normalize(
    state: &SmartAppsState,
    uid: i64,
    targets: &[Value],
) -> Result<Vec<Value>, FastApiError> {
    let values = resolve(&state.mysql, state, uid, Input::Submission(targets)).await?;
    if values.is_empty() {
        return Err(invalid("Restricted sharing requires at least one target"));
    }
    Ok(values)
}

#[derive(Default)]
struct Recipients {
    users: HashMap<i64, String>,
    namespaces: HashMap<i64, (String, bool)>,
}

pub(super) enum Input<'a> {
    Submission(&'a [Value]),
    Access(&'a [Value]),
}

impl Input<'_> {
    fn targets(&self) -> &[Value] {
        match self {
            Self::Submission(items) | Self::Access(items) => items,
        }
    }

    // Draft submissions trim IDs before deduplication. Legacy access edits
    // deduplicate the exact strings and only trim external departments later.
    fn id<'a>(&self, target: &'a Value) -> &'a str {
        let id = target["entityId"].as_str().unwrap_or_default();
        match self {
            Self::Submission(_) => id.trim(),
            Self::Access(_) => id,
        }
    }

    fn numeric(&self, id: &str) -> Option<i64> {
        if matches!(self, Self::Access(_)) && !id.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        id.parse().ok()
    }
}

impl Recipients {
    async fn load(
        mut query: impl MysqlExecutor,
        uid: i64,
        input: &Input<'_>,
    ) -> Result<Self, FastApiError> {
        let mut users = HashSet::new();
        let mut groups = HashSet::new();
        let owner = uid.to_string();
        for t in input.targets() {
            let id = input.id(t);
            let Some(number) = input.numeric(id) else {
                continue;
            };
            match t["entityType"].as_str() {
                Some("user") if id != owner => {
                    users.insert(number);
                }
                Some("namespace") => {
                    groups.insert(number);
                }
                _ => {}
            }
        }
        let mut recipients = Self::default();
        for ids in users.into_iter().collect::<Vec<_>>().chunks(1000) {
            let (filter, args) = id_in_clause("id", ids);
            let rows: Vec<(i64, String)> = query
                .fetch_all(
                    format!("SELECT id,user_name FROM users WHERE is_active=true AND {filter}"),
                    args,
                )
                .await
                .map_err(db)?;
            recipients.users.extend(rows);
        }
        for ids in groups.into_iter().collect::<Vec<_>>().chunks(1000) {
            let (filter, mut args) = id_in_clause("n.id", ids);
            args.splice(..0, [Int(uid), Str(owner.clone())]);
            let sql = format!(
                "SELECT n.id,COALESCE(NULLIF(n.display_name,''),n.name), \
                (n.owner_user_id=? OR EXISTS(SELECT 1 FROM resource_members m \
                 WHERE m.resource_type IN ('Namespace','NAMESPACE') AND m.resource_id=n.id \
                 AND m.entity_type='user' AND m.entity_id=? AND m.status IN ('approved','APPROVED'))) \
                 FROM namespace n WHERE n.is_active=true AND {filter}"
            );
            let rows: Vec<(i64, String, bool)> = query.fetch_all(sql, args).await.map_err(db)?;
            recipients.namespaces.extend(
                rows.into_iter()
                    .map(|(id, name, allowed)| (id, (name, allowed))),
            );
        }
        Ok(recipients)
    }
}

pub(super) async fn resolve(
    query: impl MysqlExecutor,
    state: &SmartAppsState,
    uid: i64,
    input: Input<'_>,
) -> Result<Vec<Value>, FastApiError> {
    let recipients = Recipients::load(query, uid, &input).await?;
    recipients.normalize(
        uid,
        &input,
        state.entity_resolvers.contains("org_department"),
    )
}

impl Recipients {
    // Check failures in request order even though directory reads are batched.
    fn normalize(
        &self,
        uid: i64,
        input: &Input<'_>,
        departments: bool,
    ) -> Result<Vec<Value>, FastApiError> {
        let mut seen = HashSet::new();
        let mut values = vec![];
        let owner = uid.to_string();
        for target in input.targets() {
            let kind = target["entityType"].as_str().unwrap_or_default();
            let id = input.id(target);
            if id.is_empty() {
                return Err(invalid("Invalid Smart app target"));
            }
            if !seen.insert((kind, id)) || (kind == "user" && id == owner) {
                continue;
            }
            let department = || invalid("Invalid Smart app share department");
            let (entity, name) = match kind {
                "user" => {
                    let err = || invalid("Invalid Smart app share user");
                    let user = input.numeric(id).ok_or_else(err)?;
                    if matches!(input, Input::Submission(_)) && user == uid {
                        continue;
                    }
                    (
                        user.to_string(),
                        self.users.get(&user).ok_or_else(err)?.as_str(),
                    )
                }
                "org_department" => {
                    let name = target["displayName"].as_str().unwrap_or_default().trim();
                    if !departments || name.is_empty() || id.trim().is_empty() {
                        return Err(department());
                    }
                    (id.trim().to_owned(), name)
                }
                "namespace" => {
                    let namespace = input.numeric(id).ok_or_else(department)?;
                    let (name, allowed) = self.namespaces.get(&namespace).ok_or_else(department)?;
                    if !allowed {
                        return Err(FastApiError::forbidden("Department is not accessible"));
                    }
                    (namespace.to_string(), name.as_str())
                }
                _ => return Err(invalid("Invalid Smart app target type")),
            };
            values.push(json!({"entityType":kind,"entityId":entity,"displayName":name}));
        }
        Ok(values)
    }
}
