// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Team access and the member identities needed by Code Wiki. Never expose
//! the Team document, Bot prompts, tool settings, or credentials over IPC.
use super::{ApiError, ApiResult, Deserialize, Serialize, StatusCode};
use crate::erp_provider::ErpProvider;
use crate::permissions::EntityResolvers;
use brz_mysql::MysqlService;
use brz_redis::RedisService;
use std::collections::BTreeMap;
use std::sync::Arc;
use wegent_capabilities::task_skills::kinds::KindCacheStore;

#[derive(Deserialize)]
struct Request {
    user_id: i64,
    teams: Vec<Reference>,
}

#[derive(Deserialize)]
struct Reference {
    namespace: String,
    name: String,
}

#[derive(Serialize)]
struct Team {
    id: i64,
    name: String,
    collaboration_model: String,
    members: BTreeMap<String, Option<Bot>>,
}

#[derive(Serialize)]
struct Bot {
    id: i64,
    name: String,
}

fn unavailable(_: brz_mysql::MysqlError) -> ApiError {
    ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "team lookup failed")
}

fn member_refs(spec: &serde_json::Value) -> BTreeMap<String, Reference> {
    let mut refs = BTreeMap::new();
    for member in spec["members"].as_array().into_iter().flatten() {
        let Some(role @ ("reviewer" | "writer")) = member["role"].as_str() else {
            continue;
        };
        let bot = &member["botRef"];
        refs.entry(role.to_owned()).or_insert_with(|| Reference {
            namespace: bot["namespace"].as_str().unwrap_or("default").to_owned(),
            name: bot["name"].as_str().unwrap_or_default().to_owned(),
        });
    }
    refs
}

#[brz_http_server::post("/uds/teams/resolve", group = ipc, access = public)]
async fn resolve_teams(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(redis)] redis: &Option<RedisService>,
    #[inject(resolvers)] resolvers: &EntityResolvers,
    #[inject(erp)] erp: &Arc<dyn ErpProvider + Send + Sync>,
    input: Request,
) -> ApiResult<Vec<Option<Team>>> {
    let store = KindCacheStore::new(mysql, redis.as_ref(), erp.as_ref(), resolvers);
    let mut teams = Vec::with_capacity(input.teams.len());
    for reference in input.teams {
        let Some(team) = store
            .resolve_team(input.user_id, &reference.namespace, &reference.name)
            .await
            .map_err(unavailable)?
        else {
            teams.push(None);
            continue;
        };
        let doc = team.kinds_json.0.to_value();
        let spec = &doc["spec"];
        let mut members = BTreeMap::new();
        for (role, bot) in member_refs(spec) {
            let row = store
                .get_by_name_and_namespace_row(team.kinds_user_id, "Bot", &bot.namespace, &bot.name)
                .await
                .map_err(unavailable)?;
            members.insert(
                role,
                row.map(|row| Bot {
                    id: row.kinds_id,
                    name: row.kinds_name,
                }),
            );
        }
        teams.push(Some(Team {
            id: team.kinds_id,
            name: team.kinds_name,
            collaboration_model: spec["collaborationModel"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            members,
        }));
    }
    Ok(teams)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_matching_member_wins_and_missing_reference_is_distinct_from_missing_role() {
        let refs = member_refs(&serde_json::json!({"members":[
            {"role":"reviewer", "botRef":{"name":"first"}},
            {"role":"reviewer", "botRef":{"name":"second"}},
            {"role":"writer"},
            {"role":"leader", "botRef":{"name":"other"}}
        ]}));
        assert_eq!(refs.len(), 2);
        assert_eq!(refs["reviewer"].name, "first");
        assert_eq!(refs["reviewer"].namespace, "default");
        assert!(refs["writer"].name.is_empty());
    }
}
