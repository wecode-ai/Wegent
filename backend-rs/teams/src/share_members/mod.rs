// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Unified share member API for Teams, Tasks and KnowledgeBases.

use crate::{TeamsState, auth::SessionUser, http_compat::FastApiError as Error};
use brz_http_server::StatusCode;
use brz_mysql::FromMysqlRow;
use serde_json::{Value, json};

mod access;
mod list;
mod mutation;
mod request;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Team,
    Task,
    KnowledgeBase,
}

#[derive(Clone, Copy)]
struct Resource {
    kind: Kind,
    id: i64,
    actor: i64,
}

impl Resource {
    fn new(name: &str, id: i64, actor: i32) -> Result<Self, Error> {
        let kind = match name.to_ascii_uppercase().as_str() {
            "TEAM" => Kind::Team,
            "TASK" => Kind::Task,
            "KNOWLEDGEBASE" | "KNOWLEDGE_BASE" => Kind::KnowledgeBase,
            _ => {
                return Err(bad(format!(
                    "Invalid resource type: {name}. Supported types: Team, Task, KnowledgeBase"
                )));
            }
        };
        Ok(Self {
            kind,
            id,
            actor: actor.into(),
        })
    }

    fn name(self) -> &'static str {
        match self.kind {
            Kind::Team => "Team",
            Kind::Task => "Task",
            Kind::KnowledgeBase => "KnowledgeBase",
        }
    }

    // All predicates use fixed resource types. Only numeric IDs are interpolated.
    fn predicate(self) -> String {
        let types = match self.kind {
            Kind::Team => "'Team'",
            Kind::Task => "'Task'",
            Kind::KnowledgeBase => "'KnowledgeBase','KNOWLEDGE_BASE'",
        };
        format!("resource_type IN ({types}) AND resource_id = {}", self.id)
    }
}

fn bad(message: impl Into<String>) -> Error {
    Error::detail(StatusCode::BAD_REQUEST, message)
}

fn dependency(_: impl std::fmt::Debug) -> Error {
    Error::unhandled()
}

fn path_id(field: &'static str, raw: &str) -> Result<i64, Vec<Value>> {
    crate::http_compat::validation::lax_i64(raw).map_err(|_| {
        vec![json!({
            "type": "int_parsing",
            "loc": ["path", field],
            "msg": "Input should be a valid integer, unable to parse string as an integer",
            "input": raw
        })]
    })
}

// FastAPI accumulates path errors before reporting the remaining fields.
fn validated_pair<T>(resource_id: &str, other: Result<T, Vec<Value>>) -> Result<(i64, T), Error> {
    match (path_id("resource_id", resource_id), other) {
        (Ok(id), Ok(value)) => Ok((id, value)),
        (Err(mut errors), Err(more)) => {
            errors.extend(more);
            Err(Error::request_validation(errors))
        }
        (Err(errors), _) | (_, Err(errors)) => Err(Error::request_validation(errors)),
    }
}

#[brz_http_server::get("/api/share/:resource_type/:resource_id/members", group = teams)]
async fn members(
    #[inject(state)] state: &TeamsState,
    #[auth] user: SessionUser,
    resource_type: &str,
    resource_id: &str,
) -> Result<list::Members, Error> {
    let id = path_id("resource_id", resource_id).map_err(Error::request_validation)?;
    let resource = Resource::new(resource_type, id, user.id)?;
    let access = resource.authorize(state, None, None).await?;
    resource.members(state, access).await
}

#[brz_http_server::post("/api/share/:resource_type/:resource_id/members", group = teams)]
async fn add_member(
    #[inject(state)] state: &TeamsState,
    #[auth] user: SessionUser,
    resource_type: &str,
    resource_id: &str,
    #[header("content-type")] content_type: Option<&str>,
    body: &[u8],
) -> Result<list::Member, Error> {
    let body = request::decode(body, content_type)?;
    let (resource_id, request) = validated_pair(resource_id, request::Create::parse(body))?;
    let resource = Resource::new(resource_type, resource_id, user.id)?;
    let access = resource
        .authorize(state, Some("add"), Some(&request))
        .await?;
    resource.add(state, access, request).await
}

#[brz_http_server::delete("/api/share/:resource_type/:resource_id/members/:member_id", group = teams)]
async fn remove_member(
    #[inject(state)] state: &TeamsState,
    #[auth] user: SessionUser,
    resource_type: &str,
    resource_id: &str,
    member_id: &str,
) -> Result<Value, Error> {
    let (resource_id, member_id) = validated_pair(resource_id, path_id("member_id", member_id))?;
    let resource = Resource::new(resource_type, resource_id, user.id)?;
    let access = resource.authorize(state, Some("remove"), None).await?;
    resource.remove(state, access, member_id).await?;
    Ok(json!({"message":"Member removed successfully"}))
}
