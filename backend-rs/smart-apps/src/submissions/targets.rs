// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::smart_apps_download::db::find_namespace_ids;
use std::collections::BTreeSet;

pub(super) async fn normalize(
    state: &SmartAppsState,
    uid: i64,
    targets: &[Value],
) -> Result<Vec<Value>, FastApiError> {
    let mut seen = BTreeSet::new();
    let mut values = vec![];
    for target in targets {
        let kind = target["entityType"].as_str().unwrap_or_default();
        let id = target["entityId"].as_str().unwrap_or_default().trim();
        if id.is_empty() || id.chars().count() > 100 {
            return Err(invalid("Invalid Smart app target"));
        }
        if !seen.insert((kind, id)) {
            continue;
        }
        let (entity, name) = match kind {
            "user" => {
                let err = || invalid("Invalid Smart app share user");
                let user = id.parse::<i64>().map_err(|_| err())?;
                if user == uid {
                    continue;
                }
                let row: MysqlRow = state
                    .mysql
                    .fetch_optional(crate::user_reader::USER_ENTITY_BY_ID_QUERY, (user,))
                    .await
                    .map_err(db)?
                    .ok_or_else(err)?;
                if !row.get_at::<bool>(5).map_err(db)? {
                    return Err(err());
                }
                (user.to_string(), row.get_at::<String>(1).map_err(db)?)
            }
            "org_department" => {
                let name = target["displayName"].as_str().unwrap_or_default().trim();
                if !state.entity_resolvers.contains(kind) || name.is_empty() {
                    return Err(invalid("Invalid Smart app share department"));
                }
                (id.to_owned(), name.to_owned())
            }
            "namespace" => {
                let err = || invalid("Invalid Smart app share department");
                let namespace = id.parse::<i64>().map_err(|_| err())?;
                let row:MysqlRow=state.mysql.fetch_optional("SELECT namespace.id, namespace.name, namespace.display_name, namespace.owner_user_id, namespace.visibility, namespace.description, namespace.level, namespace.is_active, namespace.created_at, namespace.updated_at FROM namespace WHERE namespace.id = ?",(namespace,)).await.map_err(db)?.ok_or_else(err)?;
                if !row.get_at::<bool>(7).map_err(db)? {
                    return Err(err());
                }
                let id = namespace.to_string();
                if !find_namespace_ids(&state.mysql, uid)
                    .await
                    .map_err(db)?
                    .contains(&id)
                {
                    return Err(FastApiError::forbidden("Department is not accessible"));
                }
                let display: Option<String> = row.get_at(2).map_err(db)?;
                (
                    id,
                    display
                        .filter(|s| !s.is_empty())
                        .unwrap_or(row.get_at(1).map_err(db)?),
                )
            }
            _ => return Err(invalid("Invalid Smart app target type")),
        };
        values.push(json!({"entityType":kind,"entityId":entity,"displayName":name}));
    }
    if values.is_empty() {
        return Err(invalid("Restricted sharing requires at least one target"));
    }
    Ok(values)
}
