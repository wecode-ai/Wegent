// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Public Shells exposed through the legacy Agent read API.
use super::{
    KIND_COLUMNS, ResourceReadinessState, SessionUser, ShellKindRow, dependency_error,
    parse_shell_document, pydantic_datetime,
};
use brz_mysql::FromMysqlRow;
use serde::{Deserialize, Serialize};
use wegent_http_compat::FastApiError;

#[derive(Serialize)]
struct Agent {
    id: i64,
    name: String,
    config: Config,
    created_at: String,
    updated_at: String,
}

#[derive(Serialize)]
struct Config {
    mode_filter: Vec<String>,
}

fn agent(row: ShellKindRow) -> Result<Agent, FastApiError> {
    let shell = parse_shell_document(&row)
        .filter(|doc| doc.spec.shell_type().is_some())
        .ok_or_else(FastApiError::unhandled)?;
    Ok(Agent {
        id: row.kinds_id,
        name: row.kinds_name,
        config: Config {
            mode_filter: shell.spec.support_model.unwrap_or_default(),
        },
        created_at: pydantic_datetime(row.kinds_created_at),
        updated_at: pydantic_datetime(row.kinds_updated_at),
    })
}

#[derive(Deserialize, Default)]
struct Pagination {
    page: Option<String>,
    limit: Option<String>,
}

impl Pagination {
    fn bounds(&self) -> Result<(u128, u64), FastApiError> {
        let number = |value: &str, field: &str| {
            let (kind, msg, ctx) = match value.trim().parse::<i64>() {
                Ok(n) if n < 1 => (
                    "greater_than_equal",
                    "Input should be greater than or equal to 1".to_string(),
                    Some(serde_json::json!({"ge": 1})),
                ),
                Ok(n) if field == "limit" && n > 100 => (
                    "less_than_equal",
                    "Input should be less than or equal to 100".to_string(),
                    Some(serde_json::json!({"le": 100})),
                ),
                Ok(n) => return Ok(n as u64),
                Err(_) => (
                    "int_parsing",
                    "Input should be a valid integer, unable to parse string as an integer"
                        .to_string(),
                    None,
                ),
            };
            let mut entry = serde_json::json!({
                "loc": ["query", field], "type": kind, "msg": msg, "input": value
            });
            if let Some(ctx) = ctx {
                entry["ctx"] = ctx;
            }
            Err(FastApiError::request_validation(serde_json::json!([entry])))
        };
        let page = number(self.page.as_deref().unwrap_or("1"), "page")?;
        let limit = number(self.limit.as_deref().unwrap_or("10"), "limit")?;
        Ok((u128::from(page - 1) * u128::from(limit), limit))
    }
}

#[derive(Serialize)]
struct AgentList {
    total: i64,
    items: Vec<Agent>,
}

#[derive(FromMysqlRow)]
struct Count {
    count_1: i64,
}

const PUBLIC: &str = "kinds.user_id = 0 AND kinds.kind = 'Shell'";
const ACTIVE: &str = "kinds.namespace = 'default' AND kinds.is_active = true";

#[brz_http_server::get("/api/agents")]
async fn list_agents(
    #[inject(state)] state: &ResourceReadinessState,
    #[auth] _user: SessionUser,
    query: brz_http_server::Query<Pagination>,
) -> Result<AgentList, FastApiError> {
    let (skip, limit) = query.bounds()?;
    let selection = format!("SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE {PUBLIC} AND {ACTIVE}");
    let sql = format!("{selection} ORDER BY kinds.created_at DESC \n LIMIT {skip}, {limit}");
    let rows: Vec<ShellKindRow> = state
        .mysql
        .fetch_all(sql.as_str(), ())
        .await
        .map_err(dependency_error)?;
    let items = rows.into_iter().map(agent).collect::<Result<_, _>>()?;
    let count = format!("SELECT count(*) AS count_1 \nFROM ({selection}) AS anon_1");
    let total: Count = state
        .mysql
        .fetch_optional(count.as_str(), ())
        .await
        .map_err(dependency_error)?
        .ok_or_else(FastApiError::unhandled)?;
    Ok(AgentList {
        total: total.count_1,
        items,
    })
}

#[brz_http_server::get("/api/agents/:agent_id")]
async fn get_agent(
    #[inject(state)] state: &ResourceReadinessState,
    #[auth] _user: SessionUser,
    agent_id: i64,
) -> Result<Agent, FastApiError> {
    let sql = format!(
        "SELECT {KIND_COLUMNS} \nFROM kinds \nWHERE {PUBLIC} AND kinds.id = {agent_id} AND {ACTIVE} \n LIMIT 1"
    );
    let row = state
        .mysql
        .fetch_optional(sql.as_str(), ())
        .await
        .map_err(dependency_error)?
        .ok_or_else(|| FastApiError::not_found("Agent not found"))?;
    agent(row)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_agent_routes_allow_get_and_leave_options_to_the_method_fallback() {
        for path in ["/api/agents", "/api/agents/:agent_id"] {
            let bits = crate::registered_routes()
                .into_iter()
                .filter(|(p, _)| *p == path)
                .fold(0, |mask, (_, bits)| mask | bits);
            assert_eq!(bits, 1 << 1);
        }
    }

    #[test]
    fn pagination_uses_source_defaults_and_limits() {
        let mut query = Pagination::default();
        assert_eq!(query.bounds().unwrap(), (0, 10));
        query.page = Some("3".into());
        query.limit = Some("100".into());
        assert_eq!(query.bounds().unwrap(), (200, 100));
        query.limit = Some("101".into());
        assert!(query.bounds().is_err());
    }
}
