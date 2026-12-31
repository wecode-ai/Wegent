// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

//! Install a published listing by reference. Lock the source before checking
//! its membership so concurrent installs only increment the counter once.

use super::super::{
    agent_bindings_sync as grants,
    models::{Listing, format_datetime, resource_type_for_kind},
    repository::{KindRow, RESOURCE_MEMBER_COLUMNS, ResourceMemberRow, quote_literal},
    skill_bindings::user_default_skill_ids,
};
use super::{
    ListingContext, Source, detail, effective_capability, internal_error, internal_error_body,
    project_listing, update_publication,
};
use crate::{
    ResourceLibraryState,
    auth::SessionUser,
    http_compat::FastApiError,
    skills::{
        entity_resolution::EntityResolution, skill_bindings,
        skill_download::SkillDownloadRepository,
    },
};
use brz_http_server::StatusCode;
use brz_mysql::{FromMysqlRow, Json, MysqlRow, MysqlTransaction};
use chrono::NaiveDateTime;
use serde::Serialize;
use serde_json::Value;
use wegent_access::{group_membership::ErpContext, namespace_projection::NAMESPACE_COLUMNS};
use wegent_backend_persistence::transaction_outcome::{self, Completion};
use wegent_backend_persistence::transaction_view::TransactionView;

#[derive(Serialize)]
struct Installation {
    id: i64,
    listing_id: i64,
    version_id: i64,
    user_id: i64,
    resource_type: &'static str,
    listing: Listing,
    installed_kind_id: i64,
    installed_reference: Reference,
    install_status: &'static str,
    error_message: Option<String>,
    installed_at: String,
    updated_at: String,
}

#[derive(Serialize)]
struct Reference {
    namespace: String,
    name: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    team_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    skill_id: Option<i64>,
    resource_type: &'static str,
}

#[derive(FromMysqlRow)]
struct Binding {
    id: i64,
    user_id: i64,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
    install_count: i64,
}

fn namespace(body: &Value) -> Result<&str, FastApiError> {
    let invalid = || {
        FastApiError::detail(
            StatusCode::UNPROCESSABLE_ENTITY,
            "Invalid installation request",
        )
    };
    let fields = body.as_object().ok_or_else(invalid)?;
    if fields
        .get("install_options")
        .is_some_and(|v| !v.is_object())
        || fields.get("version_id").is_some_and(|v| {
            !v.is_null()
                && v.as_i64().is_none()
                && v.as_str().and_then(|s| s.parse::<i64>().ok()).is_none()
        })
    {
        return Err(invalid());
    }
    match fields.get("target_namespace") {
        None => Ok("default"),
        Some(value) => value
            .as_str()
            .filter(|s| (1..=100).contains(&s.chars().count()))
            .ok_or_else(invalid),
    }
}

#[brz_http_server::post("/api/resource-library/listings/:listing_id/install")]
async fn install_resource_library_listing(
    #[inject(state)] state: &ResourceLibraryState,
    listing_id: &str,
    #[auth] user: SessionUser,
    body: Value,
) -> Result<Installation, FastApiError> {
    let id = listing_id
        .parse::<i64>()
        .map_err(|_| detail::validation_error(listing_id))?;
    let target = namespace(&body)?;
    install(state, id, user.id, &user.user_name, target).await
}

async fn install(
    state: &ResourceLibraryState,
    id: i64,
    user_id: i32,
    current_user_name: &str,
    target: &str,
) -> Result<Installation, FastApiError> {
    let uid = i64::from(user_id);
    let erp = ErpContext {
        erp: state.erp.as_ref(),
        redis: state.redis.as_ref(),
    };
    let (binding, current) = transaction_outcome::run(
        &state.mysql,
        async |tx| install_locked(tx, state, id, user_id, target).await,
        internal_error_body,
    )
    .await?;
    let skill = current.kinds_kind == "Skill";
    let listing = project_listing(
        &state.mysql,
        &erp,
        &Source::from(&current),
        uid,
        ListingContext::Installed {
            current_user_name,
            install_count: binding.install_count,
            personal: target == "default",
        },
    )
    .await
    .map_err(internal_error)?;
    let resource_type =
        resource_type_for_kind(&current.kinds_kind).ok_or_else(internal_error_body)?;
    let team_id = (current.kinds_kind == "Team").then_some(id);
    Ok(Installation {
        id: binding.id,
        listing_id: id,
        version_id: id,
        user_id: if skill || team_id.is_some() {
            binding.user_id
        } else {
            uid
        },
        resource_type,
        listing,
        installed_kind_id: if skill { binding.id } else { id },
        installed_reference: Reference {
            namespace: target.to_owned(),
            name: current.kinds_name,
            kind: if skill {
                "SkillBinding".into()
            } else {
                current.kinds_kind
            },
            team_id,
            skill_id: skill.then_some(id),
            resource_type,
        },
        install_status: "installed",
        error_message: None,
        installed_at: format_datetime(binding.created_at),
        updated_at: format_datetime(binding.updated_at),
    })
}

async fn install_locked(
    tx: &mut brz_mysql::MysqlTransactionService,
    state: &ResourceLibraryState,
    id: i64,
    user_id: i32,
    target: &str,
) -> Result<Completion<(Binding, KindRow)>, FastApiError> {
    let uid = i64::from(user_id);
    let erp = ErpContext {
        erp: state.erp.as_ref(),
        redis: state.redis.as_ref(),
    };
    let raw: MysqlRow = tx
        .fetch_optional(format!("{} FOR UPDATE", detail::source_statement(id)), ())
        .await
        .map_err(internal_error)?
        .ok_or_else(|| FastApiError::not_found("Capability resource not found"))?;
    let Json(document) = raw
        .get_required::<Json<Value>>("kinds_json")
        .map_err(internal_error)?;
    let source = KindRow::from_mysql_row(raw).map_err(internal_error)?;
    if !detail::is_public(&Source::from(&source)) {
        return Err(FastApiError::not_found("Capability not found"));
    }
    let team = source.kinds_kind == "Team";
    let skill = source.kinds_kind == "Skill";
    if !skill && source.kinds_user_id == 0 {
        return Err(FastApiError::detail(
            StatusCode::CONFLICT,
            if team {
                "System agents are globally available and cannot be installed"
            } else {
                "System capabilities are globally available and cannot be installed"
            },
        ));
    }
    let capability = effective_capability(&Source::from(&source));
    let personal = target == "default";
    let allowed = if personal {
        capability.allow_personal_install
    } else {
        capability.allow_group_install
    };
    if allowed.is_some_and(|v| v.is_falsy()) {
        return Err(FastApiError::detail(
            StatusCode::FORBIDDEN,
            if personal {
                "Personal install disabled"
            } else {
                "Group install disabled"
            },
        ));
    }
    grants::require_target_namespace_permission(&state.mysql, &erp, target, uid).await?;
    if team {
        update_publication::validate_agent_dependencies(
            update_publication::Lookup::Locked(tx),
            &source,
            &document,
        )
        .await?;
    }
    let binding_id = if skill {
        let active = if personal {
            let view = TransactionView::new(tx, &state.mysql);
            user_default_skill_ids(&view, &erp, uid)
                .await
                .map_err(internal_error)?
                .contains(&id)
        } else {
            let resolution = EntityResolution { state, user_id };
            SkillDownloadRepository::new(&state.mysql, &*state.task_store)
                .is_skill_available_to_group(
                    &resolution,
                    target,
                    id.try_into().map_err(|_| internal_error_body())?,
                )
                .await
                .map_err(internal_error)?
        };
        let binding = if personal {
            let accessible = skill_bindings::accessible_skill_on(Some(tx), state, uid, id).await?;
            skill_bindings::upsert_personal(tx, uid, &accessible).await
        } else {
            skill_bindings::upsert_group(tx, &source, uid, target).await
        }
        .map_err(internal_error)?;
        if !active {
            increment_install_count(tx, id).await?;
        }
        binding
    } else {
        bind_member(tx, &source, uid, target).await?
    };
    // Insert results only contain the id. Read database-generated timestamps
    // and the counter on the writer before a lagging replica can hide the grant.
    let binding: Binding = tx
        .fetch_one(binding_sql(binding_id, skill, id), ())
        .await
        .map_err(internal_error)?;
    Ok(Completion::Commit((binding, source)))
}

async fn increment_install_count(
    tx: &mut impl MysqlTransaction,
    id: i64,
) -> Result<(), FastApiError> {
    let statement = format!(
        "UPDATE marketplace_resources SET install_count=(marketplace_resources.install_count + 1), updated_at=now() WHERE marketplace_resources.kind_id = {id}"
    );
    tx.execute(statement, ()).await.map_err(internal_error)?;
    Ok(())
}

fn binding_sql(binding_id: i64, skill: bool, listing_id: i64) -> String {
    let table = if skill { "kinds" } else { "resource_members" };
    format!(
        "SELECT id, user_id, created_at, updated_at, \
         COALESCE((SELECT install_count FROM marketplace_resources WHERE kind_id = {listing_id}), 0) AS install_count \
         FROM {table} WHERE id = {binding_id}"
    )
}

async fn bind_member(
    tx: &mut impl MysqlTransaction,
    source: &KindRow,
    uid: i64,
    target: &str,
) -> Result<i64, FastApiError> {
    let (entity, key, display) = if target == "default" {
        ("user", uid.to_string(), String::new())
    } else {
        let statement = format!(
            "SELECT {NAMESPACE_COLUMNS} \nFROM namespace \nWHERE namespace.name = {} AND namespace.is_active IS true \n LIMIT 1",
            quote_literal(target)
        );
        let row: MysqlRow = tx
            .fetch_optional(statement, ())
            .await
            .map_err(internal_error)?
            .ok_or_else(|| FastApiError::not_found("Target group not found"))?;
        let id: i64 = row.get_required("namespace_id").map_err(internal_error)?;
        let display: Option<String> = row.get("namespace_display_name").map_err(internal_error)?;
        (
            "namespace",
            id.to_string(),
            display
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| target.to_owned()),
        )
    };
    let id = source.kinds_id;
    let query = format!(
        "SELECT {RESOURCE_MEMBER_COLUMNS} \nFROM resource_members \nWHERE resource_members.resource_type = {} AND resource_members.resource_id = {id} AND resource_members.entity_type = '{entity}' AND resource_members.entity_id = {} \n LIMIT 1",
        quote_literal(&source.kinds_kind),
        quote_literal(&key)
    );
    let existing: Option<ResourceMemberRow> =
        tx.fetch_optional(query, ()).await.map_err(internal_error)?;
    let reviewed = grants::utc_now_literal("resource_member.reviewed_at").await?;
    let team = source.kinds_kind == "Team";
    if let Some(member) = existing {
        let updated = grants::utc_now_literal("resource_member.updated_at").await?;
        let active = member.resource_members_status == "approved";
        let sql = grants::namespace_grant_update(&member, uid, &reviewed, &updated);
        if !active {
            increment_install_count(tx, id).await?;
        }
        // SQLAlchemy defers the dirty UPDATE until commit, after the legacy scan.
        if team {
            grants::delete_legacy_agent_installations(tx, id).await?;
        }
        tx.execute(sql, ()).await.map_err(internal_error)?;
        Ok(member.resource_members_id)
    } else {
        let requested = grants::utc_now_literal("resource_member.requested_at").await?;
        let sql = grants::grant_insert(
            (&source.kinds_kind, id),
            entity,
            &key,
            &display,
            uid,
            &reviewed,
            &requested,
        );
        let inserted = tx.execute(sql, ()).await.map_err(internal_error)?;
        increment_install_count(tx, id).await?;
        if team {
            grants::delete_legacy_agent_installations(tx, id).await?;
        }
        Ok(inserted.last_insert_id as i64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn default_and_group_namespaces() {
        assert!(
            crate::registered_routes()
                .iter()
                .any(|(path, methods)| *path
                    == "/api/resource-library/listings/:listing_id/install"
                    && methods & (1 << 5) != 0)
        );
        assert_eq!(namespace(&serde_json::json!({})).unwrap(), "default");
        assert_eq!(
            namespace(&serde_json::json!({"target_namespace":"group"})).unwrap(),
            "group"
        );
        assert!(namespace(&serde_json::json!({"target_namespace":""})).is_err());
    }

    #[tokio::test]
    async fn personal_install_returns_the_new_grant_before_replication() {
        use super::super::group_installs::tests::kind;
        use std::sync::Arc;
        use wegent_backend_test_support::mysql_rows::{MysqlRows, TextWriteReply, Value as Cell};
        use wegent_directory::erp_provider::NoopErpProvider;
        use wegent_git_repositories::repository_tokens::StoredRepositoryTokens;
        use wegent_identity::user_reader::PublicUserReader;
        use wegent_task_store::task_store::DefaultTaskStore;

        let writer = MysqlRows::start_results_with_text_writes(
            |sql| {
                let row = if sql.contains("FROM kinds") {
                    kind(42, "Model", "demo", r#"{"spec":{"capability":{"visibility":"public","publishStatus":"published"}}}"#)
                } else if sql.contains("FROM resource_members WHERE id = 1") {
                    vec![
                        ("id", Cell::I64(1)),
                        ("user_id", Cell::I64(7)),
                        ("created_at", Cell::DateTime),
                        ("updated_at", Cell::DateTime),
                        ("install_count", Cell::I64(3)),
                    ]
                } else {
                    return (vec![("id", Cell::I64(0))], vec![]);
                };
                (row.clone(), vec![row])
            },
            |sql| sql.starts_with("INSERT INTO resource_members").then_some(TextWriteReply::Inserted),
        ).await;
        let replica = MysqlRows::start_results(|_| (vec![("id", Cell::I64(0))], vec![])).await;
        let mysql = wegent_backend_persistence::connection::connect_read_write(
            &writer.url,
            Some(&replica.url),
        )
        .unwrap();
        let state = ResourceLibraryState {
            git_http: brz_http::Client::builder().build().unwrap(),
            user_reader: Arc::new(PublicUserReader::new(mysql.clone())),
            repository_tokens: Arc::new(StoredRepositoryTokens),
            task_store: Arc::new(DefaultTaskStore::new(mysql.clone())),
            erp: Arc::new(NoopErpProvider),
            redis: None,
            entity_resolvers: crate::permissions::EntityResolvers::public(mysql.clone()),
            mysql,
        };
        let installed = install(&state, 42, 7, "caller", "default").await.unwrap();
        assert_eq!((installed.id, installed.listing_id), (1, 42));
        assert_eq!(installed.installed_reference.name, "demo");
        assert_eq!(installed.listing.install_count, 3);
        assert!(installed.listing.is_installed);
    }

    #[test]
    fn binding_query_uses_distinct_binding_and_listing_keys() {
        for (skill, table) in [(true, "kinds"), (false, "resource_members")] {
            let sql = binding_sql(3, skill, 42);
            assert!(sql.contains("WHERE kind_id = 42"));
            assert!(sql.ends_with(&format!("FROM {table} WHERE id = 3")));
        }
    }
}
