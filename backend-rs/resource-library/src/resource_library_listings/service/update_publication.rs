// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Editing a publication updates the capability on its source Kind. Bindings,
//! the discovery index and the Kind must commit or roll back together.

use super::{
    KindRow, Listing, ListingContext, Source, detail, format_datetime, internal_error,
    internal_error_body, project_listing, require_publish_permission, resource_type_for_kind,
};
use crate::{
    ResourceLibraryState,
    auth::SessionUser,
    http_compat::FastApiError,
    resource_library_listings::{
        agent_bindings::normalize_group_names,
        repository::{PublishedRow, quote_literal},
    },
    skills::{invalidate_kind, skill_bindings},
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use serde_json::{Value, json};
use wegent_access::group_membership::ErpContext;
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_python_compat::json_compat::python_json_value;

mod create;
pub(super) use create::{Lookup, validate_agent_dependencies};
mod request;
use request::Update;
pub(crate) use request::validate_tags;

#[brz_http_server::put("/api/resource-library/listings/:listing_id/publication")]
async fn update_resource_library_publication(
    #[inject(state)] state: &ResourceLibraryState,
    listing_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Listing, FastApiError> {
    mutate(state, Some(listing_id), user, body).await
}

#[brz_http_server::post("/api/resource-library/listings/:listing_id/archive")]
async fn archive_listing(
    #[inject(state)] state: &ResourceLibraryState,
    listing_id: &str,
    #[auth] user: SessionUser,
) -> Result<Listing, FastApiError> {
    mutate(state, Some(listing_id), user, json!({"status":"archived"})).await
}

#[brz_http_server::post("/api/resource-library/listings")]
async fn publish_listing(
    #[inject(state)] state: &ResourceLibraryState,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Listing, FastApiError> {
    mutate(state, None, user, body).await
}

async fn mutate(
    state: &ResourceLibraryState,
    listing_id: Option<&str>,
    user: SessionUser,
    body: Value,
) -> Result<Listing, FastApiError> {
    mutate_inner(state, listing_id, user, body, false).await
}

pub(crate) async fn publish_uploaded_skill(
    state: &ResourceLibraryState,
    id: i64,
    user: SessionUser,
    body: Value,
) -> Result<Listing, FastApiError> {
    mutate_inner(state, Some(&id.to_string()), user, body, true).await
}

async fn mutate_inner(
    state: &ResourceLibraryState,
    listing_id: Option<&str>,
    user: SessionUser,
    mut body: Value,
    after_upload: bool,
) -> Result<Listing, FastApiError> {
    let publish = listing_id.is_none();
    // FastAPI validates `ResourceLibraryPublicationUpdateRequest` before the
    // endpoint body runs, so an invalid body wins over the source lookup.
    let prepared_update = if publish {
        create::validate(&body)?;
        None
    } else {
        Some(Update::parse(body.clone())?)
    };
    let query = match listing_id {
        Some(id) => detail::source_statement(
            id.parse::<i64>()
                .map_err(|_| detail::validation_error(id))?,
        ),
        None => create::source_query(&body, &user)?,
    };
    let uid = i64::from(user.id);
    // Keep the entire CRD for a read-modify-write. The listing projection
    // alone intentionally omits fields such as a Skill's runtime config.
    let raw: MysqlRow = state
        .mysql
        .fetch_optional(query, ())
        .await
        .map_err(internal_error)?
        .ok_or_else(|| FastApiError::not_found("Capability resource not found"))?;
    let Json(mut document) = raw
        .get_required::<Json<Value>>("kinds_json")
        .map_err(internal_error)?;
    let source = KindRow::from_mysql_row(raw).map_err(internal_error)?;
    // `_get_source` rejects a non-collaboration Template before the publish
    // permission check.
    if !detail::is_capability_source(&source) {
        return Err(FastApiError::not_found("Capability resource not found"));
    }
    // Skill creation committed in a separate transaction. Recheck the current
    // role before allowing publication of the newly created public resource.
    let role = if after_upload {
        wegent_identity::user_reader::get_by_id_refresh(&state.mysql, uid)
            .await
            .map_err(internal_error)?
            .ok_or_else(internal_error_body)?
            .role
    } else {
        user.role.clone()
    };
    require_publish_permission(state, &source, uid, &role).await?;
    if !document.is_object() || document.get("spec").is_some_and(|spec| !spec.is_object()) {
        return Err(internal_error_body());
    }
    let id = source.kinds_id;
    let mut capability = if publish {
        create::prepare(state, &source, &document, &mut body, uid).await?
    } else {
        document["spec"]["capability"].take()
    };
    let update = match prepared_update {
        Some(update) => update,
        None => Update::parse(body)?,
    };
    if capability.as_object().is_none_or(|c| c.is_empty()) {
        capability = default_capability(&source, &document);
    }
    let previous = normalize_group_names(request::strings(&capability["targetGroups"])?);
    let groups = update
        .apply(&state.mysql, &source.kinds_kind, &document, &mut capability)
        .await?;
    let groups = if publish && matches!(source.kinds_kind.as_str(), "Team" | "Skill") {
        None
    } else {
        groups
    };
    transaction_outcome::run(
        &state.mysql,
        async |tx| {
            if let Some(desired) = groups.as_deref() {
                if source.kinds_kind == "Skill" {
                    sync_skills(tx, state, uid, id, desired, &previous).await?;
                } else {
                    super::super::agent_bindings_sync::sync_publication_groups(
                        tx, state, &source, desired, uid,
                    )
                    .await?;
                }
            }
            if publish {
                let published = chrono::Utc::now();
                capability["publishedAt"] =
                    json!(format!("{}+00:00", format_datetime(published.naive_utc())));
            }
            let now = chrono::Utc::now();
            capability["updatedBy"] = json!(uid);
            capability["updatedAt"] = json!(format!("{}+00:00", format_datetime(now.naive_utc())));
            let public = source.kinds_user_id != 0
                && capability["visibility"] == "public"
                && capability["publishStatus"] == "published";
            document["spec"]["capability"] = capability;
            let existing: Option<PublishedRow> = tx
                .fetch_optional(detail::install_count_statement(id), ())
                .await
                .map_err(internal_error)?;
            if public {
                sync_index(tx, &source, true, existing.as_ref()).await?;
            }
            let payload = quote_literal(&python_json_value(&document)).replace('"', "\\\"");
            tx.execute(
                format!("UPDATE kinds SET json={payload}, updated_at=now() WHERE kinds.id = {id}"),
                (),
            )
            .await
            .map_err(internal_error)?;
            invalidate_kind(
                state,
                &source.kinds_kind,
                id,
                source.kinds_user_id,
                &source.kinds_namespace,
                &source.kinds_name,
            )
            .await;
            if !public {
                sync_index(tx, &source, false, existing.as_ref()).await?;
            }
            Ok(Completion::Commit(()))
        },
        internal_error_body,
    )
    .await?;
    refreshed_listing(state, id, uid).await
}

fn default_capability(row: &KindRow, doc: &Value) -> Value {
    let system = row.kinds_user_id == 0;
    let mut cap = json!({
        "visibility": if system {"public"} else if row.kinds_namespace=="default" {"private"} else {"group"},
        "publishStatus": if system {"published"} else {"draft"},
        "version":super::source_version(&Source::from(row))
    });
    if system {
        cap["allowPersonalInstall"] = json!(true);
        cap["allowGroupInstall"] = json!(true);
    }
    cap["displayName"] = json!(super::spec_display_name(&Source::from(row)));
    cap["description"] = doc["spec"]["description"].clone();
    cap["icon"] = doc["spec"]["icon"].clone();
    cap["tags"] = json!([]);
    cap["publishedAt"] = json!(format!("{}+00:00", format_datetime(row.kinds_created_at)));
    cap["publishedBy"] = json!(row.kinds_user_id);
    cap
}

async fn sync_skills(
    tx: &mut brz_mysql::MysqlTransactionService,
    state: &ResourceLibraryState,
    uid: i64,
    id: i64,
    desired: &[String],
    previous: &[String],
) -> Result<(), FastApiError> {
    for group in desired {
        require_group(tx, state, uid, group, "add a group Skill").await?;
        let skill = skill_bindings::accessible_skill_on(Some(tx), state, uid, id).await?;
        skill_bindings::upsert_group(tx, &skill, uid, group)
            .await
            .map_err(internal_error)?;
    }
    let previous = previous
        .iter()
        .cloned()
        .collect::<brz_collections::BrzHashSet<_>>();
    let current = desired
        .iter()
        .cloned()
        .collect::<brz_collections::BrzHashSet<_>>();
    for group in &previous - &current {
        require_group(tx, state, uid, &group, "remove a group Skill").await?;
        skill_bindings::remove_group(tx, id, &group)
            .await
            .map_err(internal_error)?;
    }
    Ok(())
}

async fn require_group(
    tx: &mut brz_mysql::MysqlTransactionService,
    state: &ResourceLibraryState,
    uid: i64,
    group: &str,
    action: &str,
) -> Result<(), FastApiError> {
    if !crate::permissions::check_group_permission_on(
        tx,
        &state.entity_resolvers,
        state.redis.as_ref(),
        uid,
        group,
        "Developer",
    )
    .await
    .map_err(internal_error)?
    {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            format!("Developer role is required to {action}"),
        ));
    }
    Ok(())
}

async fn sync_index(
    tx: &mut impl MysqlTransaction,
    source: &KindRow,
    public: bool,
    existing: Option<&PublishedRow>,
) -> Result<(), FastApiError> {
    let id = source.kinds_id;
    let owner = source.kinds_user_id;
    let kind = resource_type_for_kind(&source.kinds_kind).ok_or_else(internal_error_body)?;
    if !public {
        if existing.is_some() {
            tx.execute(
                format!(
                    "DELETE FROM marketplace_resources WHERE marketplace_resources.kind_id = {id}"
                ),
                (),
            )
            .await
            .map_err(internal_error)?;
        }
    } else {
        let now = chrono::Utc::now().naive_utc();
        let stamp = quote_literal(&format_datetime(now).replace('T', " "));
        let sql = if let Some(row) = existing {
            let mut changes = Vec::new();
            if row.marketplace_resources_owner_user_id != owner {
                changes.push(format!("owner_user_id={owner}"));
            }
            if row.marketplace_resources_resource_type != kind {
                changes.push(format!("resource_type={}", quote_literal(kind)));
            }
            if row.marketplace_resources_updated_at != now {
                changes.push(format!("updated_at={stamp}"));
            }
            if changes.is_empty() {
                return Ok(());
            }
            format!(
                "UPDATE marketplace_resources SET {} WHERE marketplace_resources.kind_id = {id}",
                changes.join(", ")
            )
        } else {
            format!(
                "INSERT INTO marketplace_resources (kind_id, owner_user_id, resource_type, \
                        recommendation_score, install_count, published_at, updated_at) \
                        VALUES ({id}, {owner}, {}, 0, 0, {stamp}, {stamp})",
                quote_literal(kind)
            )
        };
        tx.execute(sql, ()).await.map_err(internal_error)?;
    }
    Ok(())
}

async fn refreshed_listing(
    state: &ResourceLibraryState,
    id: i64,
    uid: i64,
) -> Result<Listing, FastApiError> {
    let query = format!(
        "SELECT kinds.id, kinds.user_id, kinds.kind, kinds.name, kinds.namespace, \
         kinds.json, kinds.is_active, kinds.created_at, kinds.updated_at \nFROM kinds \nWHERE kinds.id = {id}"
    );
    let row: MysqlRow = state
        .mysql
        .fetch_one(query, ())
        .await
        .map_err(internal_error)?;
    let current = KindRow {
        kinds_id: row.get_required("id").map_err(internal_error)?,
        kinds_user_id: row.get_required("user_id").map_err(internal_error)?,
        kinds_kind: row.get_required("kind").map_err(internal_error)?,
        kinds_name: row.get_required("name").map_err(internal_error)?,
        kinds_namespace: row.get_required("namespace").map_err(internal_error)?,
        kinds_json: row.get("json").map_err(internal_error)?,
        kinds_is_active: row.get_required("is_active").map_err(internal_error)?,
        kinds_created_at: row.get_required("created_at").map_err(internal_error)?,
        kinds_updated_at: row.get_required("updated_at").map_err(internal_error)?,
    };
    let sql =
        wegent_identity::user_reader::USER_BY_ID_REFRESH_QUERY.replacen('?', &uid.to_string(), 1);
    let caller: MysqlRow = state
        .mysql
        .fetch_one(sql, ())
        .await
        .map_err(internal_error)?;
    let name: String = caller
        .get_required("users_user_name")
        .map_err(internal_error)?;
    let erp = ErpContext {
        erp: state.erp.as_ref(),
        redis: state.redis.as_ref(),
    };
    project_listing(
        &state.mysql,
        &erp,
        &Source::from(&current),
        uid,
        ListingContext::CurrentUser {
            current_user_name: &name,
        },
    )
    .await
    .map_err(internal_error)
}
