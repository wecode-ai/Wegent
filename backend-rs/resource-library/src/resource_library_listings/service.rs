// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/resource-library/listings` service.
//!
//! Port of `app.services.resource_library_service.ResourceLibraryService.list_public`
//! plus the `to_listing` projection it delegates to. Query order and shape
//! follow the source: the default-binding probe, the system and published
//! discovery scans, and the per-item listing projection (which re-runs the
//! default-binding probe for every Skill and reads Team group grants).

use brz_http_server::StatusCode;
use brz_mysql::{Mysql, MysqlResult};
use chrono::NaiveDateTime;

use crate::http_compat::FastApiError;
use wegent_access::group_membership::ErpContext;

use super::models::{
    ALL_KINDS, Capability, CursorPayload, DiscoveryList, DiscoveryParams, JsonScalar, KindPayload,
    Listing, Version, format_datetime, resource_type_for_kind, scalar_to_int,
};
use super::repository::{
    CursorPosition, KindPayloadRow, KindRow, ListingRow, QueryParts, build_discovery_query,
    fetch_discovery_rows, fetch_namespaces, fetch_team_group_members, fetch_user_name,
};
use super::skill_bindings::{is_personally_installed, user_default_skill_ids};

mod detail;
mod examples;
mod group_installs;
mod install;
mod publication;
pub(crate) mod update_publication;
pub(super) use publication::require_publish_permission;
mod published;

/// The rows a listing projection reads.
pub(super) struct Source<'a> {
    pub(super) id: i64,
    pub(super) user_id: i64,
    pub(super) kind: &'a str,
    name: &'a str,
    pub(super) namespace: &'a str,
    payload: Option<&'a KindPayload>,
    created_at: NaiveDateTime,
    updated_at: NaiveDateTime,
}

impl<'a> From<&'a ListingRow> for Source<'a> {
    fn from(row: &'a ListingRow) -> Self {
        Self {
            id: row.kinds_id,
            user_id: row.kinds_user_id,
            kind: row.kinds_kind.as_str(),
            name: row.kinds_name.as_str(),
            namespace: row.kinds_namespace.as_str(),
            payload: row.payload(),
            created_at: row.kinds_created_at,
            updated_at: row.kinds_updated_at,
        }
    }
}

/// The single-Kind lookup `_get_source` performs for the item endpoint.
impl<'a> From<&'a KindRow> for Source<'a> {
    fn from(row: &'a KindRow) -> Self {
        Self {
            id: row.kinds_id,
            user_id: row.kinds_user_id,
            kind: row.kinds_kind.as_str(),
            name: row.kinds_name.as_str(),
            namespace: row.kinds_namespace.as_str(),
            payload: row.payload(),
            created_at: row.kinds_created_at,
            updated_at: row.kinds_updated_at,
        }
    }
}

/// `list_public`.
pub async fn list_public<M>(
    mysql: &M,
    erp: &ErpContext<'_, impl brz_redis::Redis>,
    user_id: i64,
    params: &DiscoveryParams,
) -> Result<DiscoveryList, FastApiError>
where
    M: Mysql,
{
    let kinds: Vec<&str> = match params.resource_kind {
        Some(kind) => vec![kind],
        None => ALL_KINDS.to_vec(),
    };
    let system_kinds: Vec<&str> = if params.target_namespace == "default" {
        kinds.clone()
    } else {
        kinds
            .iter()
            .copied()
            .filter(|kind| *kind != "Team")
            .collect()
    };
    let normalized_keyword = params
        .keyword
        .as_deref()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let keyword = (!normalized_keyword.is_empty()).then_some(normalized_keyword.as_str());
    let should_hide_installed_skills =
        params.target_namespace == "default" && params.tags.is_empty() && keyword.is_none();
    let installed_skill_ids = if should_hide_installed_skills {
        user_default_skill_ids(mysql, erp, user_id)
            .await
            .map_err(internal_error)?
    } else {
        Vec::new()
    };

    let cursor = match params.cursor.as_deref() {
        Some(value) if !value.is_empty() => Some(decode_cursor(value)?),
        _ => None,
    };
    let filters = DiscoveryFilters {
        kinds: &system_kinds,
        // `MarketplaceResource.resource_type == resource_type`: the published
        // scan compares the endpoint's own value, not the CRD Kind.
        resource_type: params.resource_type,
        featured_only: params.featured_only,
        installed_skill_ids: &installed_skill_ids,
        keyword,
        tags: &params.tags,
        limit: params.limit,
    };
    let mut rows = fetch_visible_rows(mysql, &filters, false, cursor.as_ref())
        .await
        .map_err(internal_error)?;
    if !params.system_only {
        let filters = DiscoveryFilters {
            kinds: &kinds,
            ..filters
        };
        rows.extend(
            fetch_visible_rows(mysql, &filters, true, cursor.as_ref())
                .await
                .map_err(internal_error)?,
        );
    }

    rows.sort_by(|left, right| {
        (right.recommendation_score, right.sort_time, right.kinds_id).cmp(&(
            left.recommendation_score,
            left.sort_time,
            left.kinds_id,
        ))
    });

    let has_more = rows.len() as i64 > params.limit;
    let page: Vec<ListingRow> = rows.into_iter().take(params.limit as usize).collect();
    // `uses_legacy_cursor = scan_position is not None and scan_position[0] is
    // None`: only a cursor that carried no recommendation score omits the
    // score from the next cursor; a fresh scan keeps it.
    let uses_legacy_cursor = cursor
        .as_ref()
        .is_some_and(|position| position.recommendation_score.is_none());
    let next_cursor = if has_more {
        page.last().and_then(|row| {
            encode_cursor(&CursorPosition {
                recommendation_score: (!uses_legacy_cursor).then_some(row.recommendation_score),
                updated_at: row.sort_time,
                kind_id: row.kinds_id,
            })
        })
    } else {
        None
    };

    let mut items = Vec::with_capacity(page.len());
    for row in &page {
        items.push(
            to_listing(mysql, erp, &Source::from(row), user_id, row.install_count)
                .await
                .map_err(internal_error)?,
        );
    }
    Ok(DiscoveryList {
        items,
        has_more,
        next_cursor,
        limit: params.limit,
    })
}

/// The shared discovery scan filters.
#[derive(Clone, Copy)]
struct DiscoveryFilters<'a> {
    kinds: &'a [&'a str],
    /// The endpoint's `resource_type` value, compared against
    /// `marketplace_resources.resource_type` by the published scan.
    resource_type: Option<&'a str>,
    featured_only: bool,
    installed_skill_ids: &'a [i64],
    keyword: Option<&'a str>,
    tags: &'a [String],
    limit: i64,
}

/// `fetch_visible_rows`: page through one discovery query until the requested
/// page is full or the source batch shrinks below the batch size.
async fn fetch_visible_rows<M>(
    mysql: &M,
    filters: &DiscoveryFilters<'_>,
    published: bool,
    initial_cursor: Option<&CursorPosition>,
) -> MysqlResult<Vec<ListingRow>>
where
    M: Mysql,
{
    let batch_size = filters.limit + 1;
    let uses_legacy_cursor =
        initial_cursor.is_some_and(|cursor| cursor.recommendation_score.is_none());
    let mut rows: Vec<ListingRow> = Vec::new();
    let mut position: Option<CursorPosition> = initial_cursor.cloned();
    loop {
        let sql = build_discovery_query(&QueryParts {
            kinds: filters.kinds,
            published,
            resource_type: filters.resource_type,
            score_floor: filters.featured_only,
            installed_skill_ids: filters.installed_skill_ids,
            keyword: filters.keyword,
            tags: filters.tags,
            cursor: position.as_ref(),
            batch_size,
        });
        let batch = fetch_discovery_rows(mysql, &sql).await?;
        if batch.is_empty() {
            break;
        }
        let batch_len = batch.len();
        let last = batch
            .last()
            .map(|row| (row.recommendation_score, row.sort_time, row.kinds_id));
        for row in batch {
            if is_visible_discovery_resource(&row) {
                rows.push(row);
                if rows.len() as i64 > filters.limit {
                    break;
                }
            }
        }
        if rows.len() as i64 > filters.limit || batch_len < batch_size as usize {
            break;
        }
        if let Some((score, time, id)) = last {
            position = Some(CursorPosition {
                recommendation_score: (!uses_legacy_cursor).then_some(score),
                updated_at: time,
                kind_id: id,
            });
        }
    }
    Ok(rows)
}

/// `_is_visible_discovery_resource`: a system Skill hides itself when
/// `spec.visible` is explicitly `false`.
fn is_visible_discovery_resource(row: &ListingRow) -> bool {
    is_visible_payload(row.payload(), row.kinds_user_id, &row.kinds_kind)
}

/// The predicate `_is_visible_discovery_resource` applies to one payload.
fn is_visible_payload(payload: Option<&KindPayload>, user_id: i64, kind: &str) -> bool {
    if kind == "Template" {
        return payload
            .and_then(|payload| payload.spec.category.as_ref())
            .is_some_and(|category| category.text() == "collaboration");
    }
    if user_id != 0 || kind != "Skill" {
        return true;
    }
    !matches!(
        payload.and_then(|payload| payload.spec.visible.as_ref()),
        Some(JsonScalar::Bool(false))
    )
}

/// `to_listing`.
async fn to_listing<M>(
    mysql: &M,
    erp: &ErpContext<'_, impl brz_redis::Redis>,
    source: &Source<'_>,
    user_id: i64,
    install_count: i64,
) -> MysqlResult<Listing>
where
    M: Mysql,
{
    project_listing(
        mysql,
        erp,
        source,
        user_id,
        ListingContext::KnownCount(install_count),
    )
    .await
}

enum ListingContext<'a> {
    KnownCount(i64),
    CurrentUser {
        current_user_name: &'a str,
    },
    Installed {
        current_user_name: &'a str,
        install_count: i64,
        personal: bool,
    },
    GroupSkill {
        publisher_name: Option<&'a str>,
        install_count: i64,
        is_installed: bool,
    },
}

fn listing_publisher_id(source: &Source<'_>, capability: &Capability) -> i64 {
    capability
        .published_by
        .as_ref()
        .and_then(publisher_id)
        .unwrap_or(source.user_id)
}

async fn project_listing<M: Mysql>(
    mysql: &M,
    erp: &ErpContext<'_, impl brz_redis::Redis>,
    source: &Source<'_>,
    user_id: i64,
    context: ListingContext<'_>,
) -> MysqlResult<Listing> {
    let capability = effective_capability(source);
    let resource_type = resource_type_for_kind(source.kind).unwrap_or_default();
    let version = listing_version(source, &capability);
    let status = capability
        .publish_status
        .as_ref()
        .map_or_else(|| "published".to_owned(), JsonScalar::text);
    let publisher_user_id = listing_publisher_id(source, &capability);
    let publisher_user_name = match context {
        _ if publisher_user_id <= 0 => None,
        ListingContext::KnownCount(_) => fetch_user_name(mysql, publisher_user_id)
            .await?
            .map(|row| row.user_name),
        ListingContext::CurrentUser { current_user_name }
        | ListingContext::Installed {
            current_user_name, ..
        } if publisher_user_id == user_id => Some(current_user_name.to_owned()),
        ListingContext::CurrentUser { .. } | ListingContext::Installed { .. } => {
            group_installs::publisher_name(mysql, publisher_user_id).await?
        }
        ListingContext::GroupSkill { publisher_name, .. } => publisher_name.map(str::to_owned),
    };
    let system = source.user_id == 0;
    let display_name = if system {
        spec_display_name(source)
    } else {
        non_falsy_text(capability.display_name.clone()).unwrap_or_else(|| spec_display_name(source))
    };
    // `description`: a Skill always reads `spec.description`; other kinds
    // prefer the system spec value or the capability value depending on
    // ownership.
    let description = listing_description(source, &capability, system);
    let icon = if system {
        non_falsy_text(source_field(source, |spec| spec.icon.clone()))
            .or(first_text(capability.icon.clone()))
    } else {
        non_falsy_text(capability.icon.clone())
            .or(first_text(source_field(source, |spec| spec.icon.clone())))
    };
    let tags = capability
        .tags
        .as_ref()
        .map(|values| values.iter().map(JsonScalar::text).collect())
        .unwrap_or_default();
    let feature_tags = if source.kind == "Skill" {
        source_list(source, |spec| spec.tags.clone())
            .unwrap_or_default()
            .iter()
            .map(JsonScalar::text)
            .collect()
    } else {
        Vec::new()
    };
    let bind_modes = if source.kind == "Team" {
        source_list(source, |spec| spec.bind_mode.clone())
            .unwrap_or_default()
            .iter()
            .map(JsonScalar::text)
            .collect()
    } else {
        Vec::new()
    };
    // Authenticated listings fetch the publication after the publisher, then probe
    // personal installation before resolving the Team's target groups.
    let (install_count, installed) = match context {
        ListingContext::KnownCount(count) => (count, None),
        ListingContext::CurrentUser { .. } => (
            detail::fetch_install_count(mysql, source.id).await?,
            Some(is_personally_installed(mysql, erp, source, user_id).await?),
        ),
        ListingContext::Installed {
            install_count,
            personal,
            ..
        } => (install_count, personal.then_some(true)),
        ListingContext::GroupSkill {
            install_count,
            is_installed,
            ..
        } => (install_count, Some(is_installed)),
    };
    let target_groups = if source.kind == "Team" {
        agent_group_names(mysql, source).await?
    } else {
        normalize_group_names(
            capability
                .target_groups
                .as_ref()
                .map(|values| values.iter().map(JsonScalar::text).collect())
                .unwrap_or_default(),
        )
    };
    let is_installed = match installed {
        Some(installed) => installed,
        None => is_personally_installed(mysql, erp, source, user_id).await?,
    };
    Ok(Listing {
        id: source.id,
        resource_type: resource_type.to_owned(),
        name: source.name.to_owned(),
        display_name,
        description,
        icon,
        tags,
        feature_tags,
        publisher_user_id,
        publisher_user_name,
        publisher_namespace: source.namespace.to_owned(),
        status: if status == "published" {
            "published".to_owned()
        } else {
            "archived".to_owned()
        },
        current_version_id: source.id,
        current_version: Version {
            id: source.id,
            listing_id: source.id,
            version,
            changelog: None,
            package_url: None,
            created_at: format_datetime(source.created_at),
            updated_at: format_datetime(source.updated_at),
        },
        install_count,
        is_installed,
        example_conversations: examples::stored(source)?,
        bind_modes,
        allow_personal_install: capability
            .allow_personal_install
            .as_ref()
            .is_none_or(|value| !value.is_falsy()),
        allow_group_install: capability
            .allow_group_install
            .as_ref()
            .is_none_or(|value| !value.is_falsy()),
        target_groups,
        created_at: format_datetime(source.created_at),
        updated_at: format_datetime(source.updated_at),
    })
}

/// `_effective_capability`.
fn effective_capability(source: &Source<'_>) -> Capability {
    if let Some(capability) = source
        .payload
        .and_then(|payload| payload.spec.capability.as_ref())
        && !capability.is_empty()
    {
        return capability.clone();
    }
    let version = Some(JsonScalar::Text(source_version(source)));
    if source.user_id == 0 {
        Capability {
            visibility: Some(JsonScalar::Text("public".to_owned())),
            publish_status: Some(JsonScalar::Text("published".to_owned())),
            version,
            allow_personal_install: Some(JsonScalar::Bool(true)),
            allow_group_install: Some(JsonScalar::Bool(true)),
            ..Capability::default()
        }
    } else {
        Capability {
            visibility: Some(JsonScalar::Text(
                if source.namespace == "default" {
                    "private"
                } else {
                    "group"
                }
                .to_owned(),
            )),
            publish_status: Some(JsonScalar::Text("draft".to_owned())),
            version,
            ..Capability::default()
        }
    }
}

/// `to_listing`'s version selection:
/// `_source_version(source) if source.kind == "Skill" else
/// str(capability.get("version") or _source_version(source))`. A Skill's
/// version always comes from `spec.version`, never the capability block.
fn listing_version(source: &Source<'_>, capability: &Capability) -> String {
    if matches!(source.kind, "Skill" | "Template") {
        return source_version(source);
    }
    capability
        .version
        .as_ref()
        .filter(|value| !value.is_falsy())
        .map(JsonScalar::text)
        .unwrap_or_else(|| source_version(source))
}

/// `to_listing`'s description selection. A Skill always reads
/// `spec.description`; other kinds prefer the system spec value or the
/// capability value depending on ownership.
fn listing_description(
    source: &Source<'_>,
    capability: &Capability,
    system: bool,
) -> Option<String> {
    if source.kind == "Skill" {
        return first_text(source_field(source, |spec| spec.description.clone()));
    }
    if system {
        non_falsy_text(source_field(source, |spec| spec.description.clone()))
            .or(first_text(capability.description.clone()))
    } else {
        non_falsy_text(capability.description.clone())
            .or(first_text(source_field(source, |spec| {
                spec.description.clone()
            })))
    }
}

/// `_source_version`: `str(spec.version or "1.0.0")`.
fn source_version(source: &Source<'_>) -> String {
    non_falsy_text(source_field(source, |spec| spec.version.clone()))
        .unwrap_or_else(|| "1.0.0".to_owned())
}

/// `_display_name` for a Skill: `spec.displayName or metadata.displayName or
/// name`; other kinds read `metadata.displayName or name`.
fn spec_display_name(source: &Source<'_>) -> String {
    let spec_value = first_non_falsy(source_field(source, |spec| spec.display_name.clone()));
    let metadata_value = source
        .payload
        .and_then(|payload| payload.metadata.display_name.clone());
    let chosen = if matches!(source.kind, "Skill" | "Template") {
        spec_value.or(first_non_falsy(metadata_value))
    } else {
        first_non_falsy(metadata_value)
    };
    chosen.map_or_else(|| source.name.to_owned(), |value| value.text())
}

/// Read one `kinds.json.spec` member.
fn source_field(
    source: &Source<'_>,
    field: impl FnOnce(&super::models::KindSpec) -> Option<JsonScalar>,
) -> Option<JsonScalar> {
    source.payload.and_then(|payload| field(&payload.spec))
}

/// Read one `kinds.json.spec` list member.
fn source_list(
    source: &Source<'_>,
    field: impl FnOnce(&super::models::KindSpec) -> Option<Vec<JsonScalar>>,
) -> Option<Vec<JsonScalar>> {
    source.payload.and_then(|payload| field(&payload.spec))
}

/// `_description`, `_icon`, `_tags`, `_bind_modes`: the value is kept as-is
/// and rendered with Python `str` semantics.
fn first_text(value: Option<JsonScalar>) -> Option<String> {
    value.map(|scalar| scalar.text())
}

/// The left side of a Python `or` expression: falsy scalars fall through.
fn non_falsy_text(value: Option<JsonScalar>) -> Option<String> {
    first_non_falsy(value).map(|scalar| scalar.text())
}

/// `value or fallback` for scalars: empty strings, `0` and `false` fall
/// through.
fn first_non_falsy(value: Option<JsonScalar>) -> Option<JsonScalar> {
    value.filter(|scalar| !scalar.is_falsy())
}

/// `_agent_group_names`.
async fn agent_group_names<M>(mysql: &M, source: &Source<'_>) -> MysqlResult<Vec<String>>
where
    M: Mysql,
{
    let mut group_names: Vec<String> = if source.namespace == "default" {
        Vec::new()
    } else {
        vec![source.namespace.to_owned()]
    };
    let member_group_ids: Vec<String> = fetch_team_group_members(mysql, source.id)
        .await?
        .into_iter()
        .map(|member| member.resource_members_entity_id)
        .collect();
    if !member_group_ids.is_empty() {
        let namespace_ids: Vec<i64> = member_group_ids
            .iter()
            .filter_map(|value| value.trim().parse().ok())
            .collect();
        group_names.extend(
            fetch_namespaces(mysql, &namespace_ids)
                .await?
                .into_iter()
                .map(|namespace| namespace.namespace_name),
        );
    }
    Ok(normalize_group_names(group_names))
}

/// `_normalize_group_names`.
fn normalize_group_names(values: Vec<String>) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    for value in values {
        let name = value.trim();
        if name.is_empty() || name == "default" || result.iter().any(|existing| existing == name) {
            continue;
        }
        result.push(name.to_owned());
    }
    result
}

fn publisher_id(value: &JsonScalar) -> Option<i64> {
    match value {
        JsonScalar::Bool(_) => None,
        other => scalar_to_int(other),
    }
}

/// Python `int(value)` for a JSON scalar.
/// `_decode_discovery_cursor`: base64url JSON with `updated_at` and
/// `kind_id`. Invalid cursors raise `HTTPException(400, "Invalid discovery
/// cursor")`.
fn decode_cursor(value: &str) -> Result<CursorPosition, FastApiError> {
    use base64::Engine as _;
    let padding = "=".repeat((4 - value.len() % 4) % 4);
    let padded = format!("{value}{padding}");
    let decoded = base64::engine::general_purpose::URL_SAFE
        .decode(padded.as_bytes())
        .map_err(|_| invalid_cursor())?;
    let payload: CursorPayload = serde_json::from_slice(&decoded).map_err(|_| invalid_cursor())?;
    let updated_at = parse_cursor_time(&payload.updated_at).ok_or_else(invalid_cursor)?;
    let kind_id = payload.kind_id.to_i64().ok_or_else(invalid_cursor)?;
    let recommendation_score = payload
        .recommendation_score
        .as_ref()
        .map(|score| score.to_i64().ok_or_else(invalid_cursor))
        .transpose()?;
    if kind_id <= 0 || recommendation_score.is_some_and(|score| !(0..=100).contains(&score)) {
        return Err(invalid_cursor());
    }
    Ok(CursorPosition {
        recommendation_score,
        updated_at,
        kind_id,
    })
}

/// Parse one cursor `updated_at`, normalizing an offset timestamp to UTC
/// naive time like the source. `datetime.fromisoformat` accepts an optional
/// fractional part, so both a plain and a fractional local time are parsed.
fn parse_cursor_time(value: &str) -> Option<NaiveDateTime> {
    for format in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M:%S"] {
        if let Ok(parsed) = NaiveDateTime::parse_from_str(value, format) {
            return Some(parsed);
        }
    }
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|parsed| parsed.naive_utc())
}

/// `_encode_discovery_cursor`: base64url JSON without padding.
fn encode_cursor(position: &CursorPosition) -> Option<String> {
    use base64::Engine as _;
    #[derive(serde::Serialize)]
    struct CursorOut<'a> {
        updated_at: &'a str,
        kind_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        recommendation_score: Option<i64>,
    }
    // `updated_at.isoformat()`: microseconds are emitted only when nonzero.
    let updated_at = format_datetime(position.updated_at);
    let payload = serde_json::to_vec(&CursorOut {
        updated_at: &updated_at,
        kind_id: position.kind_id,
        recommendation_score: position.recommendation_score,
    })
    .ok()?;
    Some(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload))
}

/// `HTTPException(400, "Invalid discovery cursor")`.
fn invalid_cursor() -> FastApiError {
    FastApiError::detail(StatusCode::BAD_REQUEST, "Invalid discovery cursor")
}

/// The source's `python_exception_handler` 500 body.
pub(super) fn internal_error(error: brz_mysql::MysqlError) -> FastApiError {
    tracing::error!(%error, "resource-library listings dependency failed");
    internal_error_body()
}

/// The source's `python_exception_handler` 500 body without a dependency
/// error.
pub(super) fn internal_error_body() -> FastApiError {
    #[derive(serde::Serialize)]
    struct Body {
        error_code: u16,
        detail: &'static str,
    }
    FastApiError::json_body(
        StatusCode::INTERNAL_SERVER_ERROR,
        Body {
            error_code: 500,
            detail: "Internal server error",
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn naive(hour: u32) -> NaiveDateTime {
        chrono::NaiveDate::from_ymd_opt(2026, 7, 2)
            .unwrap()
            .and_hms_opt(hour, 57, 54)
            .unwrap()
    }

    fn kind_payload(json: serde_json::Value) -> KindPayload {
        serde_json::from_value(json).expect("test payload projects")
    }

    fn source<'a>(payload: &'a KindPayload, kind: &'a str) -> Source<'a> {
        Source {
            id: 41,
            user_id: 0,
            kind,
            name: "alpha",
            namespace: "default",
            payload: Some(payload),
            created_at: naive(11),
            updated_at: naive(12),
        }
    }

    #[test]
    fn datetime_serialization_matches_pydantic() {
        assert_eq!(format_datetime(naive(11)), "2026-07-02T11:57:54");
        let with_micros = naive(11) + chrono::Duration::microseconds(123_000);
        assert_eq!(format_datetime(with_micros), "2026-07-02T11:57:54.123000");
    }

    #[test]
    fn capability_defaults_when_absent_or_empty() {
        for json in [
            serde_json::json!({"spec": {}}),
            serde_json::json!({"spec": {"capability": {}}}),
        ] {
            let payload = kind_payload(json);
            let capability = effective_capability(&source(&payload, "Skill"));
            assert_eq!(
                capability
                    .visibility
                    .as_ref()
                    .map(JsonScalar::text)
                    .as_deref(),
                Some("public")
            );
            assert_eq!(
                capability
                    .publish_status
                    .as_ref()
                    .map(JsonScalar::text)
                    .as_deref(),
                Some("published")
            );
            assert_eq!(source_version(&source(&payload, "Skill")), "1.0.0");
        }
    }

    #[test]
    fn capability_members_win_over_defaults() {
        let payload = kind_payload(serde_json::json!({
            "spec": {"capability": {
                "visibility": "public",
                "publishStatus": "archived",
                "version": "2.1.0",
                "displayName": "Alpha",
                "tags": ["daily_work"],
                "allowPersonalInstall": false,
                "marketplace": {"recommendationScore": 90}
            }}
        }));
        let capability = effective_capability(&source(&payload, "Skill"));
        assert_eq!(
            capability.version.as_ref().map(JsonScalar::text).as_deref(),
            Some("2.1.0")
        );
        assert!(!capability.is_empty());
    }

    #[test]
    fn empty_capability_scalars_fall_through_to_source_values() {
        let payload = kind_payload(serde_json::json!({
            "metadata": {"displayName": "Meta"},
            "spec": {
                "displayName": "",
                "version": "",
                "capability": {"displayName": "Cap"}
            }
        }));
        let skill = source(&payload, "Skill");
        assert_eq!(spec_display_name(&skill), "Meta");
        assert_eq!(source_version(&skill), "1.0.0");
    }

    #[test]
    fn non_system_capability_is_private_by_default() {
        let payload = kind_payload(serde_json::json!({"spec": {}}));
        let mut skill = source(&payload, "Team");
        skill.user_id = 9;
        let capability = effective_capability(&skill);
        assert_eq!(
            capability
                .visibility
                .as_ref()
                .map(JsonScalar::text)
                .as_deref(),
            Some("private")
        );
        assert_eq!(
            capability
                .publish_status
                .as_ref()
                .map(JsonScalar::text)
                .as_deref(),
            Some("draft")
        );
    }

    #[test]
    fn agent_group_names_drop_default_and_duplicates() {
        assert_eq!(
            normalize_group_names(vec![
                "default".to_owned(),
                " team-a ".to_owned(),
                "team-a".to_owned(),
                String::new(),
                "team-b".to_owned(),
            ]),
            vec!["team-a".to_owned(), "team-b".to_owned()]
        );
    }

    #[test]
    fn cursor_round_trips_through_base64url() {
        let encoded = encode_cursor(&CursorPosition {
            recommendation_score: Some(80),
            updated_at: naive(11),
            kind_id: 259_748,
        })
        .unwrap();
        let decoded = decode_cursor(&encoded).unwrap();
        assert_eq!(decoded.recommendation_score, Some(80));
        assert_eq!(decoded.updated_at, naive(11));
        assert_eq!(decoded.kind_id, 259_748);
    }

    #[test]
    fn invalid_cursors_report_http_400() {
        let error = decode_cursor("not-base64!!").unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
        assert!(
            error
                .validation_detail()
                .contains("Invalid discovery cursor")
        );
    }

    #[test]
    fn publisher_id_ignores_booleans() {
        assert_eq!(publisher_id(&JsonScalar::Bool(true)), None);
        assert_eq!(publisher_id(&JsonScalar::Int(7)), Some(7));
        assert_eq!(publisher_id(&JsonScalar::Text(" 7 ".to_owned())), Some(7));
        assert_eq!(publisher_id(&JsonScalar::Text("7.5".to_owned())), None);
    }

    #[test]
    fn hidden_system_skills_are_filtered_out() {
        let hidden = kind_payload(serde_json::json!({"spec": {"visible": false}}));
        let visible = kind_payload(serde_json::json!({"spec": {}}));
        assert!(!is_visible_payload(Some(&hidden), 0, "Skill"));
        assert!(is_visible_payload(Some(&visible), 0, "Skill"));
        assert!(is_visible_payload(Some(&hidden), 7, "Skill"));
        assert!(is_visible_payload(Some(&hidden), 0, "Team"));
    }

    #[test]
    fn skill_version_reads_spec_version_not_the_capability_block() {
        let payload = kind_payload(serde_json::json!({
            "spec": {"version": "1.3.2", "capability": {"version": "1.3.1"}}
        }));
        let skill = source(&payload, "Skill");
        let capability = effective_capability(&skill);
        assert_eq!(listing_version(&skill, &capability), "1.3.2");
    }

    #[test]
    fn non_skill_version_prefers_the_capability_block() {
        let payload = kind_payload(serde_json::json!({
            "spec": {"version": "1.3.2", "capability": {"version": "1.3.1"}}
        }));
        let team = source(&payload, "Team");
        let capability = effective_capability(&team);
        assert_eq!(listing_version(&team, &capability), "1.3.1");
    }

    #[test]
    fn skill_description_reads_spec_description() {
        let payload = kind_payload(serde_json::json!({
            "spec": {"description": "spec desc", "capability": {"description": "cap desc"}}
        }));
        let skill = source(&payload, "Skill");
        let capability = effective_capability(&skill);
        assert_eq!(
            listing_description(&skill, &capability, true).as_deref(),
            Some("spec desc")
        );
        assert_eq!(
            listing_description(&skill, &capability, false).as_deref(),
            Some("spec desc")
        );
    }

    #[test]
    fn next_cursor_omits_zero_microseconds_and_keeps_the_score() {
        use base64::Engine as _;
        let encoded = encode_cursor(&CursorPosition {
            recommendation_score: Some(0),
            updated_at: naive(11),
            kind_id: 127_444,
        })
        .unwrap();
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(encoded.as_bytes())
            .unwrap();
        assert_eq!(
            String::from_utf8(decoded).unwrap(),
            "{\"updated_at\":\"2026-07-02T11:57:54\",\"kind_id\":127444,\
             \"recommendation_score\":0}"
        );
    }

    #[test]
    fn decodes_a_cursor_without_a_fractional_part() {
        // base64url of
        // {"updated_at":"2026-09-04T10:08:42","kind_id":127444,"recommendation_score":0}
        let cursor = "eyJ1cGRhdGVkX2F0IjoiMjAyNi0wOS0wNFQxMDowODo0MiIsImtpbmRfaWQiOjEyNzQ0NCwicmVjb21tZW5kYXRpb25fc2NvcmUiOjB9";
        let decoded = decode_cursor(cursor).unwrap();
        assert_eq!(decoded.recommendation_score, Some(0));
        assert_eq!(decoded.kind_id, 127_444);
    }
}
