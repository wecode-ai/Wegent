// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Creation shares the project config validator and refreshed response with PUT.
use super::{Field, ProjectUpdateRequest, dump_config, refresh_project, response};
use crate::{
    ProjectsState, flexible_auth::SessionOrApiKeyUser, http_compat::FastApiError,
    json_compat::python_json_value,
};
use brz_http_server::{Response, StatusCode};
use brz_mysql::{MysqlResult, MysqlTransaction};
use serde_json::{Value, json};
use wegent_backend_persistence::sql_support::{StatementArg, render_source_text};
use wegent_backend_persistence::transaction_outcome::{self, Completion};

mod reuse;

struct Create {
    name: String,
    description: String,
    color: String,
    origin: String,
    config: Value,
}

impl Create {
    fn decode(mut body: Value) -> Result<Self, FastApiError> {
        // ProjectCreate ignores update-only fields.
        if let Some(fields) = body.as_object_mut() {
            fields.remove("sort_order");
            fields.remove("is_expanded");
        }
        let request = ProjectUpdateRequest::decode(&body)?;
        let invalid = |field: &str| {
            FastApiError::validation(json!([{
                "type":"string_type","loc":["body",field],"msg":"Input should be a valid string","input":body[field]
            }]))
        };
        let name = match request.name {
            Field::Unset => {
                return Err(FastApiError::validation(json!([{
                    "type":"missing","loc":["body","name"],"msg":"Field required","input":body
                }])));
            }
            Field::Set(None) => return Err(invalid("name")),
            Field::Set(Some(name)) => name,
        };
        let description = match request.description {
            Field::Unset => String::new(),
            Field::Set(None) => return Err(invalid("description")),
            Field::Set(Some(value)) => value,
        };
        let color = match request.color {
            Field::Set(Some(value)) => value,
            _ => String::new(),
        };
        let origin = match body.get("client_origin") {
            None => "frontend",
            Some(Value::String(value)) if matches!(value.as_str(), "frontend" | "wework") => value,
            Some(Value::String(_)) => {
                return Err(FastApiError::validation(json!([{
                    "type":"value_error","loc":["body"],"msg":"Value error, Unsupported client_origin","input":body
                }])));
            }
            _ => return Err(invalid("client_origin")),
        };
        let mut config = match request.config {
            Field::Set(Some(config)) => dump_config(&config),
            _ => Value::Null,
        };
        if origin == "wework" {
            reuse::normalize(&mut config);
        }
        Ok(Self {
            name,
            description,
            color,
            origin: origin.to_owned(),
            config,
        })
    }
}

const MAX_ORDER: &str = "SELECT max(projects.sort_order) AS max_1 FROM projects WHERE projects.user_id = ? AND projects.client_origin = ? AND projects.is_active = true";
const INSERT: &str = "INSERT INTO projects (user_id, name, description, color, client_origin, config, sort_order, is_expanded, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, now(), now())";

impl Create {
    fn insert_statement(self, owner: i64, next: i64) -> MysqlResult<String> {
        render_source_text(
            INSERT,
            &[
                StatementArg::Int(owner),
                StatementArg::Str(self.name),
                StatementArg::Str(self.description),
                StatementArg::Str(self.color),
                StatementArg::Str(self.origin),
                StatementArg::Str(python_json_value(&self.config)),
                StatementArg::Int(next),
            ],
        )
    }
}

/// `POST /api/projects`: the create free function. Dual authentication (JWT
/// session or personal API key); both credentials resolve the same owner row.
#[brz_http_server::post("/api/projects")]
async fn create_project(
    #[inject(state)] state: &ProjectsState,
    #[auth] current_user: SessionOrApiKeyUser,
    body: Value,
) -> Result<Response, FastApiError> {
    let input = Create::decode(body)?;
    let owner = i64::from(current_user.id);
    let (project, reused) = transaction_outcome::run(
        &state.mysql,
        async |tx| {
            if let Some(id) = reuse::restore(state, tx, owner, &input)
                .await
                .map_err(super::super::dependency_error)?
            {
                return Ok(Completion::Commit((
                    refresh_project(tx, id)
                        .await
                        .map_err(super::super::dependency_error)?
                        .ok_or_else(FastApiError::internal)?,
                    true,
                )));
            }
            let max: Option<(Option<i64>,)> = tx
                .fetch_optional(
                    render_source_text(
                        MAX_ORDER,
                        &[
                            StatementArg::Int(owner),
                            StatementArg::Str(input.origin.clone()),
                        ],
                    )
                    .map_err(super::super::dependency_error)?,
                    (),
                )
                .await
                .map_err(super::super::dependency_error)?;
            let next = max
                .and_then(|(value,)| value)
                .unwrap_or_default()
                .checked_add(1)
                .ok_or_else(FastApiError::internal)?;
            let inserted = tx
                .execute(
                    input
                        .insert_statement(owner, next)
                        .map_err(super::super::dependency_error)?,
                    (),
                )
                .await
                .map_err(super::super::dependency_error)?;
            let id =
                i64::try_from(inserted.last_insert_id).map_err(|_| FastApiError::internal())?;
            Ok(Completion::Commit((
                refresh_project(tx, id)
                    .await
                    .map_err(super::super::dependency_error)?
                    .ok_or_else(FastApiError::internal)?,
                false,
            )))
        },
        FastApiError::internal,
    )
    .await?;
    let count = if reused {
        state
            .task_store
            .count_active_project_tasks(project.id, Some(owner), Some("wework"), None, false)
            .await
            .map_err(super::super::dependency_error)?
    } else {
        0
    };
    response(project, Some(count), StatusCode::CREATED)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creation_defaults_match_project_base() {
        let input =
            Create::decode(json!({"name":"Demo","color":"blue","sort_order":"ignored"})).unwrap();
        assert_eq!(input.name, "Demo");
        assert_eq!(input.description, "");
        assert_eq!(input.color, "blue");
        assert_eq!(input.origin, "frontend");
        assert!(input.config.is_null());
        assert_eq!(python_json_value(&input.config), "null");
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(p, m)| *p == "/api/projects" && m & (1 << 5) != 0)
        );
    }
    #[test]
    fn creation_uses_text_insert_with_escaped_name_and_json_null() {
        let input = Create::decode(json!({"name":"O'Brien?"})).unwrap();
        let sql = input.insert_statement(42, 3).unwrap();
        assert!(sql.ends_with(
            r"VALUES (42, 'O\'Brien?', '', '', 'frontend', 'null', 3, 1, 1, now(), now())"
        ));
    }
    #[test]
    fn creation_requires_valid_name_and_origin() {
        for body in [
            json!({}),
            json!({"name":null}),
            json!({"name":""}),
            json!({"name":"x","client_origin":"unknown"}),
            json!({"name":"x","description":null}),
        ] {
            assert!(Create::decode(body).is_err());
        }
    }
}
