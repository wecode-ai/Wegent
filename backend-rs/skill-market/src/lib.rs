// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! `GET /api/skill-market/search` and `GET /api/skill-market/providers` —
//! the configured skill market endpoints.
//!
//! Mirrors `app.api.endpoints.skill_market.search_skills` and
//! `app.api.endpoints.skill_market.list_providers` together with
//! `app.services.skill_market.provider` (`SearchParams`, `MarketSkill`,
//! `SearchResult`, `ISkillMarketProvider`, `SkillMarketProviderRegistry`). The
//! endpoints and the registry are public; a deployment registers its concrete
//! market provider before route construction. With no provider registered the
//! search endpoint renders the source's
//! `503` "Skill market not available"; an unknown `provider` renders the `404`
//! "Skill market provider not found".
#![forbid(unsafe_code)]

use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use brz_http_server::{Query, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::json;

use wegent_http_compat::FastApiError;
use wegent_identity::auth::{AppAuthenticator, SessionUser};

/// `SearchParams`: the arguments the endpoint hands to a provider.
#[derive(Debug, Clone, Default)]
pub struct SearchParams {
    /// Keyword search (`app.services.skill_market.provider.SearchParams.keyword`).
    pub keyword: Option<String>,
    /// Tag filter.
    pub tags: Option<String>,
    /// Page number (1-based).
    pub page: i64,
    /// Page size.
    pub page_size: i64,
    /// Authenticated user name used by the provider's permission lookup.
    pub user: Option<String>,
}

/// `MarketSkill`: one skill entry, serialized with the API field names.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketSkill {
    pub skill_key: String,
    pub original_skill_key: String,
    pub name: String,
    pub description: String,
    pub author: String,
    pub visibility: String,
    pub tags: Vec<String>,
    pub version: String,
    pub download_count: i64,
    pub created_at: String,
    pub has_download_permission: bool,
    pub permission_url: String,
}

/// `SearchResult` / `SearchResultResponse`: the search page.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
    pub skills: Vec<MarketSkill>,
}

/// `ISkillMarketProvider`: a skill market backend.
///
/// `search` returns the provider's error text on failure; the endpoint renders
/// it as the source's `500 {"detail": {"error": <message>}}`.
#[async_trait]
pub trait SkillMarketProvider: Send + Sync {
    /// Stable provider identifier used by API clients.
    fn key(&self) -> &str;
    /// Provider name for display.
    fn name(&self) -> &str;
    /// Market URL for navigation.
    fn market_url(&self) -> &str;
    /// Download one package using the authenticated caller's identity.
    async fn download(&self, _key: &str, _user: &str) -> Result<Download, String> {
        Err("Skill downloads are unavailable".to_owned())
    }
    /// Search the market (`ISkillMarketProvider.search`).
    async fn search(&self, params: &SearchParams) -> Result<SearchResult, String>;
}

/// `SkillMarketProviderRegistry`: providers keyed by their stable key.
///
/// `register` replaces a provider with the same key in place, matching the
/// source dict's insertion-order semantics.
#[derive(Clone, Default)]
pub struct SkillMarketRegistry {
    providers: Arc<RwLock<Vec<Arc<dyn SkillMarketProvider>>>>,
}

impl SkillMarketRegistry {
    /// Register a provider, replacing an existing entry with the same key.
    pub fn register(&self, provider: Arc<dyn SkillMarketProvider>) {
        let mut providers = self
            .providers
            .write()
            .expect("skill market registry lock poisoned");
        if let Some(existing) = providers
            .iter_mut()
            .find(|candidate| candidate.key() == provider.key())
        {
            *existing = provider;
        } else {
            providers.push(provider);
        }
    }

    /// `get_provider`: the provider registered under `key`.
    fn get_provider(&self, key: &str) -> Option<Arc<dyn SkillMarketProvider>> {
        self.providers
            .read()
            .expect("skill market registry lock poisoned")
            .iter()
            .find(|provider| provider.key() == key)
            .cloned()
    }

    /// `get_single_provider`: the only registered provider, if exactly one.
    fn get_single_provider(&self) -> Option<Arc<dyn SkillMarketProvider>> {
        let providers = self
            .providers
            .read()
            .expect("skill market registry lock poisoned");
        if providers.len() == 1 {
            providers.first().cloned()
        } else {
            None
        }
    }

    /// `count`: the number of registered providers.
    fn count(&self) -> usize {
        self.providers
            .read()
            .expect("skill market registry lock poisoned")
            .len()
    }

    /// `list_providers`: registered providers in registration order.
    fn list_providers(&self) -> Vec<Arc<dyn SkillMarketProvider>> {
        self.providers
            .read()
            .expect("skill market registry lock poisoned")
            .clone()
    }

    /// Registered provider keys in registration order (tests only).
    #[cfg(test)]
    fn keys(&self) -> Vec<String> {
        self.providers
            .read()
            .expect("skill market registry lock poisoned")
            .iter()
            .map(|provider| provider.key().to_string())
            .collect()
    }
}

/// `_resolve_provider`: select the provider for the request.
fn resolve_provider(
    registry: &SkillMarketRegistry,
    provider_key: Option<&str>,
) -> Result<Arc<dyn SkillMarketProvider>, FastApiError> {
    if let Some(key) = provider_key {
        if let Some(provider) = registry.get_provider(key) {
            return Ok(provider);
        }
        return Err(provider_not_found(key));
    }
    if let Some(provider) = registry.get_single_provider() {
        return Ok(provider);
    }
    if registry.count() > 1 {
        return Err(provider_required());
    }
    Err(market_not_available())
}

/// `404` "Skill market provider not found".
fn provider_not_found(key: &str) -> FastApiError {
    FastApiError::json_body(
        StatusCode::NOT_FOUND,
        json!({
            "detail": {
                "error": "Skill market provider not found",
                "details": { "provider": key },
            }
        }),
    )
}

/// `400` "Skill market provider is required".
fn provider_required() -> FastApiError {
    FastApiError::json_body(
        StatusCode::BAD_REQUEST,
        json!({
            "detail": {
                "error": "Skill market provider is required",
                "message": "Specify the provider query parameter.",
            }
        }),
    )
}

/// `503` "Skill market not available".
fn market_not_available() -> FastApiError {
    FastApiError::json_body(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({
            "detail": {
                "error": "Skill market not available",
                "message": "No skill market provider is configured.",
            }
        }),
    )
}

/// `500 {"detail": {"error": <message>}}` for a provider failure.
fn search_failed(message: impl Into<String>) -> FastApiError {
    FastApiError::json_body(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({ "detail": { "error": message.into() } }),
    )
}

/// The endpoint's query parameters, captured as raw strings so binding never
/// fails; the FastAPI-compatible contract is validated in the handler.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    provider: Option<String>,
    keyword: Option<String>,
    tags: Option<String>,
    page: Option<String>,
    page_size: Option<String>,
}

/// The validated query contract.
#[derive(Debug, PartialEq, Eq)]
struct SearchQueryParams {
    provider: Option<String>,
    keyword: Option<String>,
    tags: Option<String>,
    page: i64,
    page_size: i64,
}

/// One FastAPI query-validation entry.
#[derive(Debug, Serialize)]
struct QueryValidationError<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    loc: [&'static str; 2],
    msg: String,
    input: &'a str,
}

impl SearchQuery {
    /// Validate the FastAPI query contract: `page >= 1` (default 1) and
    /// `1 <= pageSize <= 100` (default 20). `provider`, `keyword` and `tags`
    /// are optional strings; an empty value behaves like the source's
    /// truthiness checks.
    fn validated(&self) -> Result<SearchQueryParams, FastApiError> {
        let mut errors: Vec<QueryValidationError<'_>> = Vec::new();
        let page = parse_int(&self.page, "page", 1, 1, i64::MAX, &mut errors);
        let page_size = parse_int(&self.page_size, "pageSize", 20, 1, 100, &mut errors);
        if !errors.is_empty() {
            // FastAPI's `RequestValidationError` is reformatted by the app's
            // own `validation_exception_handler`.
            return Err(FastApiError::request_validation(errors));
        }
        Ok(SearchQueryParams {
            // `_resolve_provider` tests `if provider_key:`, but the source
            // passes `keyword`/`tags` through to the provider unchanged,
            // including a present empty string.
            provider: self.provider.clone().filter(|value| !value.is_empty()),
            keyword: self.keyword.clone(),
            tags: self.tags.clone(),
            page,
            page_size,
        })
    }
}

/// Parse an optional integer query parameter, recording one FastAPI-style
/// validation error and returning the default on failure.
fn parse_int<'a>(
    raw: &'a Option<String>,
    field: &'static str,
    default: i64,
    min: i64,
    max: i64,
    errors: &mut Vec<QueryValidationError<'a>>,
) -> i64 {
    let Some(value) = raw else {
        return default;
    };
    let Some(parsed) = parse_pydantic_int(value) else {
        errors.push(QueryValidationError {
            kind: "int_parsing",
            loc: ["query", field],
            msg: "Input should be a valid integer, unable to parse string as an integer"
                .to_string(),
            input: value,
        });
        return default;
    };
    if parsed < i128::from(min) {
        errors.push(QueryValidationError {
            kind: "greater_than_equal",
            loc: ["query", field],
            msg: format!("Input should be greater than or equal to {min}"),
            input: value,
        });
        return default;
    }
    if parsed > i128::from(max) {
        errors.push(QueryValidationError {
            kind: "less_than_equal",
            loc: ["query", field],
            msg: format!("Input should be less than or equal to {max}"),
            input: value,
        });
        return default;
    }
    i64::try_from(parsed).unwrap_or(default)
}

/// Pydantic's lax `int` parsing of a query string: surrounding whitespace,
/// digit-separating underscores, a sign, and an all-zero fractional part.
/// Values outside `i128` keep their sign's extreme sentinel, which the
/// bounds comparisons classify correctly.
fn parse_pydantic_int(raw: &str) -> Option<i128> {
    let normalized = strip_digit_underscores(raw.trim())?;
    let (negative, unsigned) = match normalized.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (
            false,
            normalized.strip_prefix('+').unwrap_or(normalized.as_str()),
        ),
    };
    let whole = match unsigned.split_once('.') {
        Some((whole, fraction)) if !fraction.is_empty() && fraction.bytes().all(|b| b == b'0') => {
            whole
        }
        Some(_) => return None,
        None => unsigned,
    };
    if whole.is_empty() || !whole.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    match whole.parse::<i128>() {
        Ok(value) if negative => Some(-value),
        Ok(value) => Some(value),
        Err(_) if negative => Some(i128::MIN),
        Err(_) => Some(i128::MAX),
    }
}

/// Python's single underscores between digits; any other placement is not an
/// integer.
fn strip_digit_underscores(text: &str) -> Option<String> {
    if !text.contains('_') {
        return Some(text.to_owned());
    }
    let bytes = text.as_bytes();
    let mut normalized = String::with_capacity(text.len());
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'_' {
            let previous_is_digit = index > 0 && bytes[index - 1].is_ascii_digit();
            let next_is_digit = index + 1 < bytes.len() && bytes[index + 1].is_ascii_digit();
            if !previous_is_digit || !next_is_digit {
                return None;
            }
        } else {
            normalized.push(*byte as char);
        }
    }
    Some(normalized)
}

pub struct Download {
    pub filename: String,
    pub content_type: String,
    pub content: Vec<u8>,
}

fn disposition(filename: &str) -> String {
    let name = if filename.is_empty() {
        "download.zip"
    } else {
        filename
    };
    let name = name.replace(['\r', '\n'], "").replace('"', "'");
    let fallback: String = name
        .chars()
        .map(|ch| if ch.is_ascii() { ch } else { '_' })
        .collect();
    let mut header = format!("attachment; filename=\"{fallback}\"");
    if !name.is_ascii() {
        use std::fmt::Write;
        header.push_str("; filename*=UTF-8''");
        for b in name.bytes() {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
                header.push(char::from(b));
            } else {
                let _ = write!(header, "%{b:02X}");
            }
        }
    }
    header
}

#[brz_http_server::get("/api/skill-market/download/*skill_key")]
async fn download_skill(
    #[inject(registry)] registry: &SkillMarketRegistry,
    #[auth] user: SessionUser,
    skill_key: &str,
    query: Query<SearchQuery>,
) -> Result<brz_http_server::HttpResponse<brz_http_server::Binary>, FastApiError> {
    let provider = resolve_provider(registry, query.provider.as_deref())?;
    let result = provider
        .download(skill_key, &user.user_name)
        .await
        .map_err(|message| {
            FastApiError::json_body(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"detail":{"error":message,"details":{"skillKey":skill_key}}}),
            )
        })?;
    brz_http_server::HttpResponse::new(brz_http_server::Binary::new(result.content))
        .header("content-disposition", &disposition(&result.filename))
        .and_then(|res| res.header("content-type", &result.content_type))
        .map_err(|_| FastApiError::internal())
}
#[test]
fn download_disposition_sanitizes_filename() {
    assert_eq!(
        disposition("a\r\n\".zip"),
        "attachment; filename=\"a'.zip\""
    );
    assert!(disposition("包.zip").ends_with("UTF-8''%E5%8C%85.zip"));
}

/// GET /api/skill-market/search: the endpoint free function, injecting the
/// shared application state and the standard session principal.
#[brz_http_server::get("/api/skill-market/search")]
async fn search_skills(
    #[inject(registry)] registry: &SkillMarketRegistry,
    #[auth] user: SessionUser,
    query: Query<SearchQuery>,
) -> Result<SearchResult, FastApiError> {
    let params = query.validated()?;
    let provider = resolve_provider(registry, params.provider.as_deref())?;
    let search = SearchParams {
        keyword: params.keyword,
        tags: params.tags,
        page: params.page,
        page_size: params.page_size,
        user: Some(user.user_name.clone()),
    };
    provider.search(&search).await.map_err(search_failed)
}

/// `ProviderResponse`: one listed skill market provider. `market_url` is
/// `None` when the provider's URL is empty, mirroring the source's
/// `provider.market_url or None`.
#[derive(Debug, Clone, Serialize)]
pub struct ProviderResponse {
    /// Stable provider identifier used by API clients.
    pub key: String,
    /// Provider name for display.
    pub name: String,
    /// Market URL for navigation.
    pub market_url: Option<String>,
}

/// `ProvidersResponse`: the `GET /api/skill-market/providers` body.
#[derive(Debug, Serialize)]
pub struct ProvidersResponse {
    /// Registered providers in registration order.
    pub providers: Vec<ProviderResponse>,
}

/// Render one registered provider as the endpoint's response item.
fn provider_response(provider: &dyn SkillMarketProvider) -> ProviderResponse {
    ProviderResponse {
        key: provider.key().to_string(),
        name: provider.name().to_string(),
        market_url: match provider.market_url() {
            "" => None,
            url => Some(url.to_string()),
        },
    }
}

/// GET /api/skill-market/providers: the endpoint free function. The source
/// requires `get_current_user` but never reads the resolved user, so only the
/// session marker is bound.
#[brz_http_server::get("/api/skill-market/providers")]
async fn list_providers(
    #[inject(registry)] registry: &SkillMarketRegistry,
    #[auth] _current_user: SessionUser,
) -> Result<ProvidersResponse, FastApiError> {
    Ok(ProvidersResponse {
        providers: registry
            .list_providers()
            .iter()
            .map(|provider| provider_response(provider.as_ref()))
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StubProvider {
        key: &'static str,
        result: Result<SearchResult, String>,
    }

    #[async_trait]
    impl SkillMarketProvider for StubProvider {
        fn key(&self) -> &str {
            self.key
        }
        fn name(&self) -> &str {
            "Stub"
        }
        fn market_url(&self) -> &str {
            "https://market.invalid"
        }
        async fn search(&self, _params: &SearchParams) -> Result<SearchResult, String> {
            self.result.clone()
        }
    }

    fn stub(key: &'static str) -> Arc<StubProvider> {
        Arc::new(StubProvider {
            key,
            result: Ok(SearchResult {
                total: 2542,
                page: 1,
                page_size: 20,
                skills: vec![],
            }),
        })
    }

    fn detail(error: &FastApiError) -> serde_json::Value {
        serde_json::from_str(&error.validation_detail()).expect("detail is JSON")
    }

    #[test]
    fn an_empty_registry_is_not_available() {
        let registry = SkillMarketRegistry::default();
        let error = resolve_provider(&registry, None).map(|_| ()).unwrap_err();
        assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            detail(&error),
            json!({
                "error": "Skill market not available",
                "message": "No skill market provider is configured.",
            })
        );
    }

    #[test]
    fn an_unknown_provider_is_not_found() {
        let registry = SkillMarketRegistry::default();
        registry.register(stub("primary"));
        let error = resolve_provider(&registry, Some("github"))
            .map(|_| ())
            .unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            detail(&error),
            json!({
                "error": "Skill market provider not found",
                "details": { "provider": "github" },
            })
        );
    }

    #[test]
    fn a_single_provider_resolves_without_a_key() {
        let registry = SkillMarketRegistry::default();
        registry.register(stub("primary"));
        assert!(resolve_provider(&registry, None).is_ok());
    }

    #[test]
    fn multiple_providers_require_a_key() {
        let registry = SkillMarketRegistry::default();
        registry.register(stub("primary"));
        registry.register(stub("github"));
        let error = resolve_provider(&registry, None).map(|_| ()).unwrap_err();
        assert_eq!(error.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            detail(&error),
            json!({
                "error": "Skill market provider is required",
                "message": "Specify the provider query parameter.",
            })
        );
    }

    #[test]
    fn a_provider_failure_is_a_500_with_the_error_text() {
        let error = search_failed("HTTP 500: boom");
        assert_eq!(error.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(detail(&error), json!({ "error": "HTTP 500: boom" }));
    }

    #[test]
    fn registering_the_same_key_replaces_in_place() {
        let registry = SkillMarketRegistry::default();
        registry.register(stub("primary"));
        registry.register(stub("github"));
        registry.register(stub("primary"));
        assert_eq!(registry.count(), 2);
        // The replacement keeps the original insertion position.
        assert_eq!(registry.keys(), ["primary", "github"]);
    }

    #[test]
    fn page_size_defaults_and_bounds_are_enforced() {
        let ok = SearchQuery {
            page: None,
            page_size: Some("20".to_string()),
            ..Default::default()
        }
        .validated()
        .unwrap();
        assert_eq!((ok.page, ok.page_size), (1, 20));

        for invalid in ["0", "101"] {
            let error = SearchQuery {
                page_size: Some(invalid.to_string()),
                ..Default::default()
            }
            .validated()
            .unwrap_err();
            assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        }
    }

    #[test]
    fn a_non_integer_page_is_rejected() {
        let error = SearchQuery {
            page: Some("abc".to_string()),
            ..Default::default()
        }
        .validated()
        .unwrap_err();
        assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);
        // The app's `validation_exception_handler` replaces FastAPI's default
        // `{"detail": [...]}` body.
        let body = error.body_json();
        assert_eq!(body["error_code"], 422);
        assert_eq!(body["detail"], "Request parameter validation failed");
        assert_eq!(body["errors"][0]["type"], "int_parsing");
        assert_eq!(body["errors"][0]["loc"], json!(["query", "page"]));
    }

    /// Pydantic reads an `int` query with surrounding whitespace, a sign, a
    /// zero fractional part and digit-separating underscores.
    #[test]
    fn pydantic_int_forms_are_accepted() {
        for (raw, expected) in [(" 2 ", 2), ("+2", 2), ("2.0", 2), ("1_0", 10)] {
            let params = SearchQuery {
                page: Some(raw.to_string()),
                page_size: None,
                ..Default::default()
            }
            .validated()
            .unwrap();
            assert_eq!(params.page, expected, "{raw}");
        }
    }

    #[test]
    fn empty_provider_behaves_like_absent_but_filters_are_passed_through() {
        let params = SearchQuery {
            provider: Some(String::new()),
            keyword: Some(String::new()),
            tags: Some(String::new()),
            ..Default::default()
        }
        .validated()
        .unwrap();
        // `_resolve_provider` tests `if provider_key:`; the source hands the
        // other two strings to the provider unchanged.
        assert_eq!(params.provider, None);
        assert_eq!(params.keyword, Some(String::new()));
        assert_eq!(params.tags, Some(String::new()));
    }

    #[test]
    fn an_empty_url_is_omitted_from_the_provider_list() {
        struct EmptyUrlProvider;
        #[async_trait]
        impl SkillMarketProvider for EmptyUrlProvider {
            fn key(&self) -> &str {
                "local"
            }
            fn name(&self) -> &str {
                "Local"
            }
            fn market_url(&self) -> &str {
                ""
            }
            async fn search(&self, _params: &SearchParams) -> Result<SearchResult, String> {
                Ok(SearchResult::default())
            }
        }

        let registry = SkillMarketRegistry::default();
        registry.register(Arc::new(EmptyUrlProvider));

        let response = ProvidersResponse {
            providers: registry
                .list_providers()
                .iter()
                .map(|provider| provider_response(provider.as_ref()))
                .collect(),
        };
        assert_eq!(
            serde_json::to_value(&response).unwrap(),
            json!({
                "providers": [
                    {"key": "local", "name": "Local", "market_url": null}
                ]
            })
        );
    }

    #[test]
    fn a_listed_provider_renders_the_recorded_body_shape() {
        let registry = SkillMarketRegistry::default();
        registry.register(stub("primary"));

        let response = ProvidersResponse {
            providers: registry
                .list_providers()
                .iter()
                .map(|provider| provider_response(provider.as_ref()))
                .collect(),
        };
        assert_eq!(
            serde_json::to_value(&response).unwrap(),
            json!({
                "providers": [
                    {
                        "key": "primary",
                        "name": "Stub",
                        "market_url": "https://market.invalid"
                    }
                ]
            })
        );
    }

    #[test]
    fn providers_are_listed_in_registration_order() {
        let registry = SkillMarketRegistry::default();
        registry.register(stub("primary"));
        registry.register(stub("github"));

        let keys: Vec<_> = registry
            .list_providers()
            .iter()
            .map(|provider| provider.key().to_string())
            .collect();
        assert_eq!(keys, ["primary", "github"]);
    }

    #[test]
    fn the_response_uses_the_api_field_names() {
        let result = SearchResult {
            total: 1,
            page: 1,
            page_size: 20,
            skills: vec![MarketSkill {
                skill_key: "a_b".to_string(),
                original_skill_key: "b".to_string(),
                name: "n".to_string(),
                description: "d".to_string(),
                author: "u".to_string(),
                visibility: "public".to_string(),
                tags: vec!["t".to_string()],
                version: "v".to_string(),
                download_count: 3,
                created_at: "1".to_string(),
                has_download_permission: true,
                permission_url: "https://m/pages/skills/a_b".to_string(),
            }],
        };
        assert_eq!(
            serde_json::to_string(&result).unwrap(),
            "{\"total\":1,\"page\":1,\"pageSize\":20,\"skills\":[{\"skillKey\":\"a_b\",\
             \"originalSkillKey\":\"b\",\"name\":\"n\",\"description\":\"d\",\"author\":\"u\",\
             \"visibility\":\"public\",\"tags\":[\"t\"],\"version\":\"v\",\"downloadCount\":3,\
             \"createdAt\":\"1\",\"hasDownloadPermission\":true,\
             \"permissionUrl\":\"https://m/pages/skills/a_b\"}]}"
        );
    }
}

brz_http_server::registry!(
    dependencies(registry: SkillMarketRegistry),
    auth = AppAuthenticator
);

pub fn routes(
    registry: SkillMarketRegistry,
) -> Result<brz_http_server::Router<AppAuthenticator>, brz_http_server::RegistryError> {
    brz_http_server::handlers!(registry = registry)
}

pub fn registered_routes() -> Vec<(&'static str, u16)> {
    brz_http_server::__private::inventory::iter::<__http_registry_http_apis::Entry>
        .into_iter()
        .flat_map(|entry| {
            (entry.0.routes)()
                .iter()
                .map(|route| (route.path, route.methods))
        })
        .collect()
}
