// SPDX-License-Identifier: Apache-2.0
//! Authenticated reads of a single personal skill, public listings and prompts.
use super::{API_VERSION, FullRow, FullSpec, Labels, Metadata, Skill, SkillSpec, database_error};
use crate::resource_library_listings::{
    handler::parse_bool_query,
    models::format_datetime,
    repository::{KIND_COLUMNS, quote_literal},
    skill_bindings::default_skill_ids_for_user,
};
use crate::skills::{sanitize_source, update::require_manageable};
use crate::{ResourceLibraryState, auth::SessionUser, http_compat::FastApiError};
use brz_http_server::{Query, StatusCode};
use brz_mysql::{FromMysqlRow, Json};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Deserialize)]
struct SkillQuery {
    for_edit: Option<String>,
}

#[brz_http_server::get("/api/v1/kinds/skills/:skill_id")]
async fn get_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    skill_id: i64,
    query: Query<SkillQuery>,
) -> Result<Skill, FastApiError> {
    if parse_bool_query(query.for_edit.as_deref(), "for_edit")? {
        return get_skill_for_edit(state, user, skill_id).await;
    }
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.id = {skill_id} AND kinds.user_id = {} AND kinds.kind = 'Skill' AND kinds.is_active = true LIMIT 1",
        user.id
    );
    let row: Option<FullRow> = state
        .mysql
        .fetch_optional(sql, ())
        .await
        .map_err(database_error)?;
    row.map(Skill::from)
        .ok_or_else(|| FastApiError::not_found("Skill not found"))
}

#[derive(FromMysqlRow)]
struct EditorRow {
    id: i64,
    user_id: i64,
    name: String,
    namespace: String,
    description: Option<Json<Value>>,
    source: Option<Json<Value>>,
}

async fn get_skill_for_edit(
    state: &ResourceLibraryState,
    user: SessionUser,
    skill_id: i64,
) -> Result<Skill, FastApiError> {
    let row: EditorRow = state.mysql.fetch_optional(
        "SELECT id, user_id, name, namespace, JSON_EXTRACT(json, '$.spec.description') AS description, JSON_EXTRACT(json, '$.spec.source') AS source FROM kinds WHERE id = ? AND kind = 'Skill' AND is_active = true LIMIT 1",
        (skill_id,),
    ).await.map_err(database_error)?
        .ok_or_else(|| FastApiError::not_found("Skill not found"))?;
    require_manageable(
        state,
        row.user_id,
        &row.namespace,
        i64::from(user.id),
        &user.role,
        "You don't have permission to update this skill",
    )
    .await?;
    if row.user_id == 0 {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            "System skills use public management",
        ));
    }
    Ok(edit_metadata(row))
}

fn edit_metadata(row: EditorRow) -> Skill {
    let description = row
        .description
        .as_ref()
        .and_then(|value| value.0.as_str())
        .unwrap_or_default()
        .to_owned();
    let source = row
        .source
        .as_ref()
        .map(|value| &value.0)
        .and_then(Value::as_object)
        .map(|source| {
            Value::Object(
                source
                    .iter()
                    .filter(|(_, value)| value.is_string())
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect(),
            )
        })
        .and_then(|source| serde_json::from_value(sanitize_source(source)).ok());
    Skill {
        api_version: API_VERSION.to_owned(),
        kind: "Skill",
        metadata: Metadata {
            name: row.name,
            namespace: row.namespace,
            display_name: (),
            labels: Labels {
                id: row.id.to_string(),
                user_id: row.user_id.to_string(),
            },
        },
        spec: SkillSpec::Full(Box::new(FullSpec {
            description,
            source,
            visible: Some(true),
            ..FullSpec::default()
        })),
        status: None,
    }
}

#[derive(Deserialize)]
struct InvokeSkillRequest {
    skill_name: String,
}

#[derive(Serialize)]
struct InvokeSkillResponse {
    prompt: String,
}

#[derive(FromMysqlRow)]
struct PromptRow {
    kinds_json: Json<PromptDocument>,
}

#[derive(Deserialize)]
struct PromptDocument {
    spec: PromptSpec,
}

#[derive(Deserialize)]
struct PromptSpec {
    prompt: Option<String>,
}

#[brz_http_server::post("/api/v1/kinds/skills/invoke")]
async fn invoke_skill(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    body: InvokeSkillRequest,
) -> Result<InvokeSkillResponse, FastApiError> {
    let name = quote_literal(&body.skill_name);
    for owner in [user.id, 0] {
        let sql = format!(
            "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = {owner} AND kinds.kind = 'Skill' AND kinds.name = {name} AND kinds.is_active = true LIMIT 1"
        );
        let row: Option<PromptRow> = state
            .mysql
            .fetch_optional(sql, ())
            .await
            .map_err(database_error)?;
        if let Some(row) = row {
            let prompt = row
                .kinds_json
                .0
                .spec
                .prompt
                .filter(|p| !p.is_empty())
                .ok_or_else(|| {
                    FastApiError::detail(
                        StatusCode::BAD_REQUEST,
                        format!("Skill '{}' has no prompt content", body.skill_name),
                    )
                })?;
            return Ok(InvokeSkillResponse { prompt });
        }
    }
    Err(FastApiError::not_found(format!(
        "Skill '{}' not found",
        body.skill_name
    )))
}

#[derive(Deserialize)]
struct Page {
    skip: Option<i64>,
    limit: Option<i64>,
}

#[derive(FromMysqlRow)]
pub(in crate::skills) struct PublicSkill {
    kinds_id: i64,
    kinds_name: String,
    kinds_namespace: String,
    kinds_json: Json<Value>,
    kinds_created_at: NaiveDateTime,
    kinds_updated_at: NaiveDateTime,
}

impl PublicSkill {
    pub(in crate::skills) fn refreshed(row: brz_mysql::MysqlRow) -> brz_mysql::MysqlResult<Self> {
        Ok(Self {
            kinds_id: row.get_required("id")?,
            kinds_name: row.get_required("name")?,
            kinds_namespace: row.get_required("namespace")?,
            kinds_json: row.get_required("json")?,
            kinds_created_at: row.get_required("created_at")?,
            kinds_updated_at: row.get_required("updated_at")?,
        })
    }

    pub(in crate::skills) fn detail(self) -> Value {
        let mut detail = self.render(false);
        detail.as_object_mut().unwrap().shift_remove("availability");
        detail
    }
    fn render(self, enabled: bool) -> Value {
        let mut doc = self.kinds_json.0;
        let mut spec = doc.get_mut("spec").map(Value::take).unwrap_or_default();
        let source = sanitize_source(spec.get_mut("source").map(Value::take).unwrap_or_default());
        json!({
            "id": self.kinds_id, "name":self.kinds_name, "namespace":self.kinds_namespace,
            "description":spec.get("description").unwrap_or(&json!("")),
            "displayName":spec["displayName"], "prompt":spec["prompt"],
            "version":spec["version"], "author":spec["author"], "tags":spec["tags"],
            "marketplaceTags":spec["capability"].get("tags").unwrap_or(&json!([])),
            "bindShells":spec["bindShells"], "visible":spec.get("visible").unwrap_or(&Value::Bool(true)),
            "is_active":true, "is_public": true, "user_id":0, "source":source,
            "created_at":format_datetime(self.kinds_created_at), "updated_at":format_datetime(self.kinds_updated_at),
            "availability":{"in_my_default": enabled, "agent_builtin":false}
        })
    }
}

#[brz_http_server::get("/api/v1/kinds/skills/public/list")]
async fn list_public_skills(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    query: Query<Page>,
) -> Result<Vec<Value>, FastApiError> {
    let skip = query.skip.unwrap_or(0);
    let limit = query.limit.unwrap_or(100);
    if skip < 0 || !(1..=100).contains(&limit) {
        return Err(FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid pagination",
        ));
    }
    let defaults = default_skill_ids_for_user(state, i64::from(user.id))
        .await
        .map_err(database_error)?;
    let sql = format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.user_id = 0 AND kinds.kind = 'Skill' AND kinds.namespace = 'default' AND kinds.is_active = true ORDER BY kinds.created_at DESC LIMIT {skip}, {limit}"
    );
    let rows: Vec<PublicSkill> = state
        .mysql
        .fetch_all(sql, ())
        .await
        .map_err(database_error)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let enabled = defaults.contains(&row.kinds_id);
            row.render(enabled)
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authenticated_skill_routes_are_registered() {
        let routes = crate::registered_routes();
        const GET: u16 = 1 << 1;
        const POST: u16 = 1 << 5;
        for (path, method) in [
            ("/api/v1/kinds/skills/:skill_id", GET),
            ("/api/v1/kinds/skills/public/list", GET),
            ("/api/v1/kinds/skills/invoke", POST),
            ("/api/v1/kinds/skills/git/batch-update", POST),
            ("/api/v1/kinds/skills/git/update/:skill_id", POST),
            ("/api/v1/kinds/skills/:skill_id/update-from-git", POST),
        ] {
            assert!(
                routes
                    .iter()
                    .any(|&(route, bits)| path == route && method & bits != 0),
                "{path}"
            );
        }
    }

    #[test]
    fn public_source_removes_credentials_and_preserves_the_repository_path() {
        assert!(
            sanitize_source(json!({"repo_url":"https://[invalid/repo"}))
                .get("repo_url")
                .is_none()
        );
        for prefix in ["https://", ""] {
            let source = json!({"repo_url":format!("{prefix}u:p@host:8443/team/a@b?x=@")});
            assert_eq!(
                sanitize_source(source)["repo_url"],
                format!("{prefix}host:8443/team/a@b")
            );
        }
    }
}
