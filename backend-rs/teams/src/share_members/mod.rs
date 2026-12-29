// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Unified share member API for Teams and Tasks.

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
}

#[derive(Clone, Copy)]
struct Resource {
    kind: Kind,
    id: i64,
    actor: i64,
}

impl Resource {
    fn new(kind: Kind, id: i64, actor: i32) -> Self {
        Self {
            kind,
            id,
            actor: actor.into(),
        }
    }

    fn name(self) -> &'static str {
        match self.kind {
            Kind::Team => "Team",
            Kind::Task => "Task",
        }
    }

    // All predicates use fixed resource types. Only numeric IDs are interpolated.
    fn predicate(self) -> String {
        format!(
            "resource_type = '{}' AND resource_id = {}",
            self.name(),
            self.id
        )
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

// The gateway forwards unmatched paths to Python. Breeze matches literals
// case-sensitively, so register only the spellings of the two Rust resources.
macro_rules! member_routes {
    ($kind:ident, $module:ident, $collection:literal, $item:literal) => {
        mod $module {
            use super::*;

            #[brz_http_server::get($collection, group = teams)]
            async fn members(
                #[inject(state)] state: &TeamsState,
                #[auth] user: SessionUser,
                resource_id: &str,
            ) -> Result<list::Members, Error> {
                let id = path_id("resource_id", resource_id).map_err(Error::request_validation)?;
                Resource::new(Kind::$kind, id, user.id)
                    .list_authorized(state)
                    .await
            }

            #[brz_http_server::post($collection, group = teams)]
            async fn add_member(
                #[inject(state)] state: &TeamsState,
                #[auth] user: SessionUser,
                resource_id: &str,
                #[header("content-type")] content_type: Option<&str>,
                body: &[u8],
            ) -> Result<list::Member, Error> {
                add(state, Kind::$kind, user.id, resource_id, content_type, body).await
            }

            #[brz_http_server::delete($item, group = teams)]
            async fn remove_member(
                #[inject(state)] state: &TeamsState,
                #[auth] user: SessionUser,
                resource_id: &str,
                member_id: &str,
            ) -> Result<Value, Error> {
                remove(state, Kind::$kind, user.id, resource_id, member_id).await
            }
        }
    };
}

impl Resource {
    async fn list_authorized(self, state: &TeamsState) -> Result<list::Members, Error> {
        self.authorize(state, None).await?;
        self.members(state).await
    }
}

async fn add(
    state: &TeamsState,
    kind: Kind,
    actor: i32,
    resource_id: &str,
    content_type: Option<&str>,
    body: &[u8],
) -> Result<list::Member, Error> {
    let body = request::decode(body, content_type)?;
    let (id, request) = validated_pair(resource_id, request::Create::parse(body))?;
    let resource = Resource::new(kind, id, actor);
    let access = resource.authorize(state, Some("add")).await?;
    resource.add(state, access, request).await
}

async fn remove(
    state: &TeamsState,
    kind: Kind,
    actor: i32,
    resource_id: &str,
    member_id: &str,
) -> Result<Value, Error> {
    let (id, member_id) = validated_pair(resource_id, path_id("member_id", member_id))?;
    let resource = Resource::new(kind, id, actor);
    let access = resource.authorize(state, Some("remove")).await?;
    resource.remove(state, access, member_id).await?;
    Ok(json!({"message":"Member removed successfully"}))
}

mod routes;
