// SPDX-License-Identifier: Apache-2.0

use super::{
    ResourceReadinessState, SessionUser, ShellDocument, UnifiedShell, dependency_error,
    pydantic_datetime,
};
use brz_http_server::{HttpResponse, Query, StatusCode};
use brz_mysql::{FromMysqlRow, Json, MysqlTransaction};
use brz_redis::Redis;
use chrono::NaiveDateTime;
use regex::Regex;
use serde::Deserialize;
use serde_json::json;
use std::sync::LazyLock;
use wegent_access::permissions::check_group_permission_on;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_http_compat::{
    FastApiError,
    validation::{Rule::Text, optional, required, required_json, validate},
};

#[derive(Default, Deserialize)]
struct Scope {
    group_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Create {
    name: String,
    display_name: Option<String>,
    base_shell_ref: String,
    base_image: String,
}

#[derive(FromMysqlRow)]
struct Prerequisites {
    duplicate: i64,
    base: Option<Json<ShellDocument>>,
    created: NaiveDateTime,
}

// The duplicate check intentionally spans all owners in the namespace.
// Use the writer's clock for both the insert and its response.
const LOOKUP: &str = "SELECT EXISTS(SELECT 1 FROM kinds WHERE kind='Shell' AND name=? \
    AND namespace=? AND is_active=1) AS duplicate, (SELECT json FROM kinds WHERE user_id=0 \
    AND kind='Shell' AND name=? AND namespace='default' AND is_active=1 LIMIT 1) AS base, NOW() AS created";

static NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?\n?$").unwrap());
static IMAGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)^([a-z0-9.-]+(:[0-9]+)?/)?[a-z0-9._-]+(/[a-z0-9._-]+)*(:[a-z0-9._-]+)?(@sha256:[a-f0-9]+)?\n?$"
).unwrap()
});

fn invalid(message: impl Into<String>) -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, message)
}

fn inherit(
    request: Create,
    namespace: &str,
    data: Prerequisites,
) -> Result<UnifiedShell, FastApiError> {
    if data.duplicate != 0 {
        return Err(invalid(format!(
            "Shell '{}' already exists in namespace '{namespace}'",
            request.name
        )));
    }
    let Json(base) = data
        .base
        .ok_or_else(|| invalid(format!("Base shell '{}' not found", request.base_shell_ref)))?;
    let shell_type = base
        .spec
        .shell_type()
        .ok_or_else(FastApiError::unhandled)?
        .to_owned();
    if base
        .metadata
        .labels
        .as_ref()
        .and_then(|l| l.get("type"))
        .map(String::as_str)
        != Some("local_engine")
    {
        return Err(invalid(
            "Base shell must be a local_engine type (not external_api)",
        ));
    }
    if !IMAGE.is_match(&request.base_image) {
        return Err(invalid(
            "Invalid base image format. Expected formats: image, image:tag, registry/image:tag, or registry:port/image:tag",
        ));
    }
    let timestamp = pydantic_datetime(data.created);
    Ok(UnifiedShell {
        display_name: request
            .display_name
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| request.name.clone()),
        name: request.name,
        namespace: namespace.to_owned(),
        resource_type: if namespace == "default" {
            "user"
        } else {
            "group"
        }
        .to_owned(),
        shell_type,
        support_model: Some(base.spec.support_model.unwrap_or_default()),
        base_shell_ref: Some(request.base_shell_ref),
        base_image: Some(request.base_image),
        execution_type: Some("local_engine".into()),
        requires_workspace: None,
        created_at: timestamp.clone(),
        updated_at: timestamp,
        is_reference: false,
        listing_id: None,
    })
}

async fn write(
    state: &ResourceReadinessState,
    owner: i64,
    group: Option<&str>,
    request: Create,
) -> Result<UnifiedShell, FastApiError> {
    let namespace = group.unwrap_or("default");
    let (shell, id) = transaction_outcome::run(&state.mysql, async |tx| {
        if let Some(group) = group && !check_group_permission_on(
            tx, &state.entity_resolvers, state.redis.as_ref(), owner, group, "Developer",
        ).await.map_err(dependency_error)? {
            return Err(FastApiError::forbidden(format!("You need at least Developer role in group '{group}' to create shells")));
        }
        if !NAME.is_match(&request.name) {
            return Err(invalid("Shell name must contain only lowercase letters, numbers, and hyphens"));
        }
        let data: Prerequisites = tx.fetch_one(LOOKUP, (request.name.as_str(), namespace, request.base_shell_ref.as_str()))
            .await.map_err(dependency_error)?;
        let created = data.created;
        let display = request.display_name.clone();
        let shell = inherit(request, namespace, data)?;
        let doc = json!({
            "apiVersion":"agent.wecode.io/v1", "kind":"Shell",
            "metadata":{"name":shell.name, "namespace":namespace, "displayName":display, "labels":{"type":"local_engine"}},
            "spec":{"shellType":shell.shell_type,"supportModel":shell.support_model,
                "baseImage":shell.base_image,"baseShellRef":shell.base_shell_ref},
            "status":{"state":"Available"}
        });
        let result = tx.execute("INSERT INTO kinds (user_id,kind,name,namespace,json,is_active,created_at,updated_at) \
            VALUES (?, 'Shell', ?, ?, ?, 1, ?, ?)", (owner, shell.name.as_str(), namespace, doc.to_string(), created, created))
            .await.map_err(dependency_error)?;
        Ok(Completion::Commit((shell, result.last_insert_id)))
    }, FastApiError::unhandled).await?;
    if let Some(redis) = &state.redis {
        let mut keys = vec![
            format!("kind:v2:data:Shell:{id}"),
            format!(
                "kind:v2:idx:personal:Shell:{owner}:{namespace}:{}",
                shell.name
            ),
        ];
        if namespace != "default" {
            keys.push(format!(
                "kind:v2:idx:group:Shell:{namespace}:{}",
                shell.name
            ));
        }
        if let Err(error) = redis.del_many(keys).await {
            tracing::warn!(%error, "shell cache invalidation failed");
        }
    }
    Ok(shell)
}

#[brz_http_server::post("/api/shells")]
async fn create_shell(
    #[inject(state)] state: &ResourceReadinessState,
    #[auth] user: SessionUser,
    query: Query<Scope>,
    body: &[u8],
) -> Result<HttpResponse<UnifiedShell>, FastApiError> {
    let mut body = required_json(body)?;
    validate(
        &mut body,
        &[
            required("name", Text),
            optional("displayName", Text),
            required("baseShellRef", Text),
            required("baseImage", Text),
        ],
    )?;
    let request = serde_json::from_value(body).map_err(dependency_error)?;
    let group = query.group_name.as_deref().filter(|g| !g.is_empty());
    let shell = write(state, i64::from(user.id), group, request).await?;
    Ok(HttpResponse::new(shell).status(StatusCode::CREATED))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_creation_checks_scope_before_base_and_only_inherits_execution_fields() {
        let request = || Create {
            name: "my-shell".into(),
            display_name: Some(String::new()),
            base_shell_ref: "agent".into(),
            base_image: "localhost:5000/dev/runner:v2@sha256:ABC".into(),
        };
        let data = Prerequisites {
            duplicate: 1,
            base: None,
            created: NaiveDateTime::default(),
        };
        assert_eq!(
            inherit(request(), "team", data)
                .unwrap_err()
                .detail_message(),
            Some("Shell 'my-shell' already exists in namespace 'team'")
        );
        let data = Prerequisites {
            duplicate: 0,
            base: Some(Json(
                serde_json::from_value(json!({
                  "metadata":{"name":"agent","labels":{"type":"local_engine"}},
                  "spec":{"runtime":"ClaudeCode","supportModel":["claude"],"requiresWorkspace":true}
                }))
                .unwrap(),
            )),
            created: NaiveDateTime::default(),
        };
        let shell = inherit(request(), "team", data).unwrap();
        assert_eq!(shell.resource_type, "group");
        assert_eq!(shell.display_name, "my-shell");
        assert_eq!(shell.shell_type, "ClaudeCode");
        assert_eq!(shell.support_model.unwrap(), ["claude"]);
        assert_eq!(shell.requires_workspace, None);
        assert!(!IMAGE.is_match("https://host/not-an-image"));
        assert!(NAME.is_match("a") && !NAME.is_match("a-") && !NAME.is_match("Ab"));
    }
}
