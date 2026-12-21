// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/resource-library/listings/{listing_id}/publication` — the
//! editable publication settings for an owned capability.
//!
//! Source: `app.api.endpoints.resource_library.get_resource_library_publication`
//! and
//! `app.services.resource_library_service.ResourceLibraryService.get_manageable_publication`.
//! The endpoint authenticates the session (`security.get_current_user`),
//! loads the capability Kind by id through `_get_source` (answering `404
//! "Capability resource not found"` otherwise), gates on
//! `_require_publish_permission` (`403 "Publish permission denied"`), and
//! renders the same `ResourceLibraryListing` body as the detail endpoint
//! through the shared `to_listing` projection with the publication's
//! `install_count`.
//!
//! The publishing permission check also governs Team binding management.

use brz_http_server::StatusCode;

use crate::ResourceLibraryState;
use crate::auth::SessionUser;
use crate::http_compat::FastApiError;

use wegent_access::group_membership::ErpContext;

use super::super::models::Listing;
use super::super::repository::KindRow;
use super::detail::{fetch_source, validation_error};
use super::{ListingContext, Source, internal_error, project_listing};

/// `_can_publish`'s required group role: `GroupRole.Developer` for a Team
/// Kind, `GroupRole.Maintainer` for every other capability Kind.
fn required_role(kind: &str) -> &'static str {
    if kind == "Team" {
        "Developer"
    } else {
        "Maintainer"
    }
}

/// `_require_publish_permission` / `_can_publish` for the supported capability
/// kinds: the admin bypass, the `default`-namespace owner, then the group
/// role check against the kind-specific required role.
pub(in crate::resource_library_listings) async fn require_publish_permission(
    state: &ResourceLibraryState,
    source: &KindRow,
    user_id: i64,
    user_role: &str,
) -> Result<(), FastApiError> {
    // Admin bypass, then a `default`-namespace owner.
    if user_role == "admin"
        || (source.kinds_user_id == user_id && source.kinds_namespace == "default")
    {
        return Ok(());
    }
    if source.kinds_namespace != "default" {
        let decisions = crate::permissions::check_group_permission_for_names(
            &state.mysql,
            &state.entity_resolvers,
            state.redis.as_ref(),
            user_id,
            std::slice::from_ref(&source.kinds_namespace),
            required_role(&source.kinds_kind),
        )
        .await
        .map_err(internal_error)?;
        if decisions.get(&source.kinds_namespace) == Some(&true) {
            return Ok(());
        }
    }
    Err(FastApiError::detail(
        StatusCode::FORBIDDEN,
        "Publish permission denied",
    ))
}

/// `get_manageable_publication`.
async fn get_manageable_publication(
    state: &ResourceLibraryState,
    erp: &ErpContext<'_, impl brz_redis::Redis>,
    listing_id: i64,
    user: &SessionUser,
) -> Result<Listing, FastApiError> {
    let user_id = i64::from(user.id);
    let mysql = &state.mysql;
    let row = fetch_source(mysql, listing_id)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::NOT_FOUND, "Capability resource not found")
        })?;
    require_publish_permission(state, &row, user_id, &user.role).await?;
    project_listing(
        mysql,
        erp,
        &Source::from(&row),
        user_id,
        ListingContext::CurrentUser {
            current_user_name: &user.user_name,
        },
    )
    .await
    .map_err(internal_error)
}

/// GET /api/resource-library/listings/{listing_id}/publication: the
/// publication free function, injecting the process-lifetime state.
#[brz_http_server::get("/api/resource-library/listings/:listing_id/publication")]
async fn get_resource_library_publication(
    #[inject(state)] state: &ResourceLibraryState,
    listing_id: &str,
    #[auth] user: SessionUser,
) -> Result<Listing, FastApiError> {
    let listing_id = listing_id
        .parse::<i64>()
        .map_err(|_| validation_error(listing_id))?;
    let erp = ErpContext {
        erp: state.erp.as_ref(),
        redis: state.redis.as_ref(),
    };
    get_manageable_publication(state, &erp, listing_id, &user).await
}

#[derive(serde::Deserialize)]
struct SourceQuery {
    resource_type: Option<String>,
    source_name: Option<String>,
    source_namespace: Option<String>,
}

impl SourceQuery {
    /// `resource_type`/`source_name`/`source_namespace` are FastAPI
    /// `Query(...)` parameters: a missing or out-of-range value renders the
    /// application's request-validation body before any dependency traffic.
    fn validated(&self) -> Result<(String, String, String), FastApiError> {
        let resource_type = required_query(
            self.resource_type.as_deref(),
            "resource_type",
            "Field required",
        )?;
        if !matches!(
            resource_type,
            "agent" | "skill" | "model" | "shell" | "retriever" | "template"
        ) {
            return Err(FastApiError::request_validation([serde_json::json!({
                "type":"string_pattern_mismatch",
                "loc":["query","resource_type"],
                "msg":"String should match pattern '^(agent|skill|model|shell|retriever|template)$'",
                "input":resource_type,
                "ctx":{"pattern":"^(agent|skill|model|shell|retriever|template)$"}
            })]));
        }
        let source_name =
            required_query(self.source_name.as_deref(), "source_name", "Field required")?;
        validate_query_length("source_name", source_name, 1, 100)?;
        let source_namespace = self.source_namespace.as_deref().unwrap_or("default");
        validate_query_length("source_namespace", source_namespace, 1, 100)?;
        Ok((
            resource_type.to_string(),
            source_name.to_string(),
            source_namespace.to_string(),
        ))
    }
}

fn required_query<'a>(
    value: Option<&'a str>,
    field: &str,
    message: &str,
) -> Result<&'a str, FastApiError> {
    value.ok_or_else(|| {
        FastApiError::request_validation([serde_json::json!({
            "type":"missing","loc":["query",field],"msg":message,"input":null
        })])
    })
}

fn validate_query_length(
    field: &str,
    value: &str,
    min: usize,
    max: usize,
) -> Result<(), FastApiError> {
    let length = value.chars().count();
    if length < min {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type":"string_too_short","loc":["query",field],
            "msg":format!("String should have at least {min} character"),
            "input":value,"ctx":{"min_length":min}
        })]));
    }
    if length > max {
        return Err(FastApiError::request_validation([serde_json::json!({
            "type":"string_too_long","loc":["query",field],
            "msg":format!("String should have at most {max} characters"),
            "input":value,"ctx":{"max_length":max}
        })]));
    }
    Ok(())
}

pub(super) fn identity_sql(kind: &str, name: &str, ns: &str, uid: i64, admin: bool) -> String {
    use super::super::repository::{KIND_COLUMNS, quote_literal};
    let owner = if ns == "default" && (!admin || kind == "Template") {
        format!(" AND kinds.user_id = {uid}")
    } else {
        String::new()
    };
    format!(
        "SELECT {KIND_COLUMNS} FROM kinds WHERE kinds.kind = {} AND kinds.name = {} AND kinds.namespace = {} AND kinds.is_active = true{owner} ORDER BY kinds.id DESC LIMIT 1",
        quote_literal(kind),
        quote_literal(name),
        quote_literal(ns)
    )
}

#[brz_http_server::get("/api/resource-library/publications/source")]
async fn publication_by_source(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    query: brz_http_server::Query<SourceQuery>,
) -> Result<Listing, FastApiError> {
    let (resource_type, source_name, source_namespace) = query.validated()?;
    let ns = source_namespace.as_str();
    let (_, kind) = super::super::models::resource_type_entry(&resource_type).ok_or_else(|| {
        FastApiError::detail(StatusCode::UNPROCESSABLE_ENTITY, "Invalid resource type")
    })?;
    let uid = i64::from(user.id);
    let row: KindRow = state
        .mysql
        .fetch_optional(
            identity_sql(kind, &source_name, ns, uid, user.role == "admin"),
            (),
        )
        .await
        .map_err(internal_error)?
        .ok_or_else(|| {
            FastApiError::detail(StatusCode::NOT_FOUND, "Capability resource not found")
        })?;
    require_publish_permission(state, &row, uid, &user.role).await?;
    let erp = ErpContext {
        erp: state.erp.as_ref(),
        redis: state.redis.as_ref(),
    };
    project_listing(
        &state.mysql,
        &erp,
        &Source::from(&row),
        uid,
        ListingContext::CurrentUser {
            current_user_name: &user.user_name,
        },
    )
    .await
    .map_err(internal_error)
}

#[test]
fn source_identity_limits_default_namespace_and_admin_templates() {
    for (kind, ns, admin, restricted) in [
        ("Shell", "default", false, true),
        ("Shell", "group", false, false),
        ("Template", "default", true, true),
        ("Model", "default", true, false),
    ] {
        let q = identity_sql(kind, "example", ns, 7, admin);
        assert_eq!(q.contains("AND kinds.user_id = 7"), restricted);
        assert!(q.ends_with("ORDER BY kinds.id DESC LIMIT 1"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Before this migration the route was selected for Rust without a
    /// registered handler, so the gateway answered the recorded request with
    /// the 404 fallback; the route is registered exactly once now.
    #[test]
    fn publication_is_registered_in_the_public_group() {
        use brz_http_server::__private::inventory;

        // Bit 1 in the route method mask is GET (see the `METHODS` order in
        // `hybrid::routes`).
        const GET_BIT: u16 = 1 << 1;
        const PUT_BIT: u16 = 1 << 6;
        let routes: Vec<_> = inventory::iter::<crate::__http_registry_http_apis::Entry>()
            .flat_map(|entry| (entry.0.routes)())
            .filter(|route| route.path == "/api/resource-library/listings/:listing_id/publication")
            .collect();
        for method in [GET_BIT, PUT_BIT] {
            assert_eq!(
                routes
                    .iter()
                    .filter(|route| route.methods & method != 0)
                    .count(),
                1
            );
        }
    }

    #[test]
    fn required_role_follows_the_source_kind() {
        assert_eq!(required_role("Team"), "Developer");
        for kind in ["Skill", "Model", "Shell", "Retriever"] {
            assert_eq!(required_role(kind), "Maintainer");
        }
    }

    #[test]
    fn source_query_renders_the_request_validation_contract() {
        let missing = SourceQuery {
            resource_type: None,
            source_name: Some("a".to_owned()),
            source_namespace: None,
        }
        .validated()
        .unwrap_err();
        assert_eq!(missing.body_json()["errors"][0]["type"], "missing");
        assert_eq!(
            missing.body_json()["errors"][0]["loc"],
            serde_json::json!(["query", "resource_type"])
        );

        let pattern = SourceQuery {
            resource_type: Some("unknown".to_owned()),
            source_name: Some("a".to_owned()),
            source_namespace: None,
        }
        .validated()
        .unwrap_err();
        assert_eq!(
            pattern.body_json()["errors"][0]["type"],
            "string_pattern_mismatch"
        );

        let (kind, name, ns) = SourceQuery {
            resource_type: Some("agent".to_owned()),
            source_name: Some("example".to_owned()),
            source_namespace: None,
        }
        .validated()
        .unwrap();
        assert_eq!(
            (kind.as_str(), name.as_str(), ns.as_str()),
            ("agent", "example", "default")
        );
    }

    #[test]
    fn invalid_path_parameter_reports_fastapi_int_parsing() {
        let error = validation_error("abc");
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let detail = error.validation_detail();
        assert!(detail.contains("\"type\":\"int_parsing\""), "{detail}");
        assert!(detail.contains("[\"path\",\"listing_id\"]"), "{detail}");
        assert!(detail.contains("\"input\":\"abc\""), "{detail}");
    }

    /// The publication body is the same `ResourceLibraryListing` projection
    /// as the detail endpoint; keep the recorded field order.
    #[test]
    fn listing_serializes_with_the_pydantic_field_order() {
        use crate::resource_library_listings::models::Version;

        let listing = Listing {
            id: 262_629,
            resource_type: "agent".to_owned(),
            name: "示例 Example".to_owned(),
            display_name: "示例 Example".to_owned(),
            description: None,
            icon: None,
            tags: Vec::new(),
            feature_tags: Vec::new(),
            publisher_user_id: 3101,
            publisher_user_name: Some("example-publisher".to_owned()),
            publisher_namespace: "AI_agent-pro".to_owned(),
            status: "archived".to_owned(),
            current_version_id: 262_629,
            current_version: Version {
                id: 262_629,
                listing_id: 262_629,
                version: "1.0.0".to_owned(),
                changelog: None,
                package_url: None,
                created_at: "2026-07-15T06:44:46".to_owned(),
                updated_at: "2026-08-10T12:05:54".to_owned(),
            },
            install_count: 0,
            is_installed: false,
            example_conversations: Vec::new(),
            bind_modes: vec!["chat".to_owned()],
            allow_personal_install: true,
            allow_group_install: true,
            target_groups: vec!["AI_agent-pro".to_owned()],
            created_at: "2026-07-15T06:44:46".to_owned(),
            updated_at: "2026-08-10T12:05:54".to_owned(),
        };
        let body = serde_json::to_string(&listing).unwrap();
        assert!(body.starts_with(
            "{\"id\":262629,\"resource_type\":\"agent\",\"name\":\"示例 Example\",\
             \"display_name\":\"示例 Example\",\"description\":null,\"icon\":null,\"tags\":[],\
             \"feature_tags\":[],\"publisher_user_id\":3101,\
             \"publisher_user_name\":\"example-publisher\",\
             \"publisher_namespace\":\"AI_agent-pro\",\"status\":\"archived\","
        ));
        assert!(body.ends_with(
            "\"bind_modes\":[\"chat\"],\"allow_personal_install\":true,\
             \"allow_group_install\":true,\"target_groups\":[\"AI_agent-pro\"],\
             \"created_at\":\"2026-07-15T06:44:46\",\"updated_at\":\"2026-08-10T12:05:54\"}"
        ));
    }
}
