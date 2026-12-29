// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Current-user response with public preference defaults and an optional
//! application-supplied profile extension and the initial-password handshake.
use brz_mysql::MysqlService;
use serde::Deserialize;
#[cfg(test)]
use serde_json::json;
use std::sync::Arc;

use crate::auth::{AppAuthenticator, RuntimeAccount, UserRow, bearer_credential, get_current_user};
use crate::http_compat::FastApiError;

#[derive(serde::Serialize)]
pub(crate) struct ManagedPlugins {
    pub(crate) user_id: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) revision: Option<String>,
    pub(crate) plugins: Option<Vec<Arc<crate::user_profile::ManagedPlugin>>>,
}

#[derive(Deserialize)]
struct ModuleQuery {
    revision: Option<String>,
}

#[brz_http_server::get("/api/users/me/managed-plugins")]
async fn managed_plugins(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_profile)] user_profile: &Arc<dyn crate::user_profile::UserViewExtension>,
    #[auth] user: crate::auth::SessionUser,
    query: brz_http_server::Query<ModuleQuery>,
) -> Result<ManagedPlugins, FastApiError> {
    // Re-evaluate access even on a cache hit. An empty list always revokes.
    if crate::managed_plugins::enabled() {
        return crate::managed_plugins::deliver(mysql, user.id, query.revision.as_deref()).await;
    }
    let plugins = user_profile.managed_plugins(&user.0).await;
    let unchanged = !plugins.is_empty()
        && query.revision.as_deref().is_some_and(|known| {
            known
                .split(',')
                .eq(plugins.iter().map(|plugin| plugin.digest.as_str()))
        });
    Ok(ManagedPlugins {
        user_id: user.0.id,
        revision: None,
        plugins: (!unchanged).then_some(plugins),
    })
}

/// GET /api/users/me.
#[brz_http_server::get("/api/users/me")]
async fn read_current_user(
    #[inject(mysql)] mysql: &MysqlService,
    #[inject(user_profile)] user_profile: &Arc<dyn crate::user_profile::UserViewExtension>,
    #[inject(user_git_info)] user_git_info: &Arc<dyn crate::user_profile::UserGitInfoProvider>,
    #[auth] user: UsersMeUser,
) -> Result<UsersMeResponse, FastApiError> {
    match user {
        UsersMeUser::Authenticated(user) => users_me(mysql, user_profile, user_git_info, user)
            .await
            .map(|view| UsersMeResponse::Profile(Box::new(view))),
        UsersMeUser::DeviceOwner(owner) => Ok(UsersMeResponse::DeviceOwner(owner)),
        UsersMeUser::PasswordSetupRequired => Err(super::users_me_bootstrap::setup_required()),
    }
}

/// The bootstrap state can only return the setup error, never a user profile.
/// Credential failures retain the endpoint's missing-credentials response.
enum UsersMeUser {
    Authenticated(UserRow),
    DeviceOwner(DeviceOwner),
    PasswordSetupRequired,
}

#[derive(serde::Serialize)]
#[serde(untagged)]
enum UsersMeResponse {
    Profile(Box<UserView>),
    DeviceOwner(DeviceOwner),
}

#[derive(serde::Serialize)]
struct DeviceOwner {
    id: i32,
    user_name: String,
}

impl brz_http_server::Authenticator<UsersMeUser> for AppAuthenticator {
    async fn authenticate<'a>(
        &'a self,
        request: brz_http_server::AuthRequest<'a>,
    ) -> Result<UsersMeUser, brz_http_server::AuthFailure> {
        let header = request.header("authorization");
        let authorization = header.and_then(|value| std::str::from_utf8(value).ok());
        // Legacy Executors use this route only to resolve their device key owner.
        if bearer_credential(authorization).is_some_and(|key| key.starts_with("wg-")) {
            let account = <Self as brz_http_server::Authenticator<RuntimeAccount>>::authenticate(
                self, request,
            )
            .await?;
            return Ok(UsersMeUser::DeviceOwner(DeviceOwner {
                id: account.id,
                user_name: account.user_name.clone(),
            }));
        }
        let user = get_current_user(&self.state().auth, &self.state().mysql, authorization)
            .await
            .ok();
        users_me_principal(
            user,
            header.is_none(),
            super::users_me_bootstrap::is_required(
                &self.state().mysql,
                self.state().admin_password_setup_required_at_startup,
            ),
        )
        .await
    }

    fn api_log_id<'a>(&'a self, principal: &'a UsersMeUser) -> Option<&'a dyn std::fmt::Display> {
        match principal {
            UsersMeUser::Authenticated(user) => Some(&user.user_name),
            UsersMeUser::DeviceOwner(owner) => Some(&owner.user_name),
            UsersMeUser::PasswordSetupRequired => None,
        }
    }

    fn reject(
        &self,
        _request: brz_http_server::AuthRequest<'_>,
        failure: brz_http_server::AuthFailure,
        arena: &brz_http_server::EphemeralBytesArena,
    ) -> brz_http_server::Response {
        use brz_http_server::IntoHttpError as _;

        match failure {
            brz_http_server::AuthFailure::Internal => FastApiError::internal(),
            _ => missing_credentials(),
        }
        .into_http_error(arena)
    }
}

async fn users_me_principal(
    user: Option<UserRow>,
    anonymous: bool,
    bootstrap: impl std::future::Future<Output = brz_mysql::MysqlResult<bool>>,
) -> Result<UsersMeUser, brz_http_server::AuthFailure> {
    if let Some(user) = user {
        return Ok(UsersMeUser::Authenticated(user));
    }
    if !anonymous {
        return Err(brz_http_server::AuthFailure::invalid_credentials("Bearer"));
    }
    if bootstrap.await.map_err(|error| {
        tracing::error!(%error, "admin password bootstrap read failed");
        brz_http_server::AuthFailure::Internal
    })? {
        Ok(UsersMeUser::PasswordSetupRequired)
    } else {
        Err(brz_http_server::AuthFailure::invalid_credentials("Bearer"))
    }
}

/// Handler body for `GET /api/users/me`. The source declares
/// `response_model=UserInDB`, so FastAPI renders the model as
/// `application/json`; returning the serializable view keeps that content
/// type instead of the raw-bytes `application/octet-stream` default.
async fn users_me(
    mysql: &MysqlService,
    user_profile: &Arc<dyn crate::user_profile::UserViewExtension>,
    user_git_info: &Arc<dyn crate::user_profile::UserGitInfoProvider>,
    user: UserRow,
) -> Result<UserView, FastApiError> {
    // The application resolves the current user's stored Git credentials
    // before the response is rendered; the public default renders the stored
    // column and reads no external service.
    let (git_info, eligible) = tokio::join!(
        user_git_info.resolved_git_info(&user),
        crate::managed_plugins::eligible(mysql, user.id)
    );

    // `admin_setup_completed` is only read for the initial `admin` user
    // (`current_user.user_name == "admin"`); every other user keeps the
    // model default `None`.
    let mut profile = current_user_response(&user, user_profile.current_user_ext(&user), git_info);
    profile.has_managed_plugins = eligible.then_some(true);
    Ok(profile)
}

/// The handler's 401 for a `None` current user: `HTTPException(401,
/// "Missing authentication credentials", WWW-Authenticate: Bearer)`.
fn missing_credentials() -> FastApiError {
    FastApiError::unauthorized("Missing authentication credentials")
}

/// `_build_user_response` + pydantic `UserInDB` serialization: field order
/// follows the model declaration (`UserBase` then `UserInDB`).
#[derive(serde::Serialize)]
pub struct UserView {
    user_name: String,
    email: Option<String>,
    is_active: bool,
    id: i32,
    git_info: Option<Vec<GitInfoEntry>>,
    preferences: Option<PreferencesResponse>,
    role: String,
    auth_source: String,
    #[serde(flatten)]
    extra: crate::user_profile::ErasedFields,
    created_at: String,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    has_managed_plugins: Option<bool>,
    admin_setup_completed: Option<bool>,
}

pub(crate) fn user_in_db_response(user: &UserRow) -> UserView {
    current_user_response(
        user,
        crate::user_profile::UserViewExt::empty(),
        stored_git_info(user),
    )
}

pub(crate) fn user_in_db_response_with_extra(
    user: &UserRow,
    extra: crate::user_profile::UserViewExt,
) -> UserView {
    current_user_response(user, extra, stored_git_info(user))
}

/// `_build_user_response` + pydantic `UserInDB` serialization with the
/// application-resolved `git_info` list.
pub(crate) fn current_user_response(
    user: &UserRow,
    extra: crate::user_profile::UserViewExt,
    git_info: Option<Vec<GitInfoEntry>>,
) -> UserView {
    let (top_level_extra, preference_extra) = extra.into_parts();
    UserView {
        user_name: user.user_name.clone(),
        email: user.email.clone(),
        is_active: user.is_active != 0,
        id: user.id,
        git_info,
        preferences: preferences_view(&user.preferences, preference_extra),
        role: user.role.clone(),
        auth_source: user.auth_source.clone(),
        extra: top_level_extra,
        created_at: pydantic_datetime(user.created_at),
        updated_at: pydantic_datetime(user.updated_at),
        has_managed_plugins: None,
        admin_setup_completed: None,
    }
}

/// The `UserPreferences`-modeled preference keys the response echoes.
/// Dynamic-keyed objects (`wework_project_work_preferences`, `options`) echo
/// their stored JSON verbatim through [`brz_json::RawJson`];
/// `runtime_configs` is re-materialized from its declared nested model.
#[derive(Debug, Default, Deserialize)]
struct EchoedPreferences {
    #[serde(default)]
    employee_id: Option<String>,
    #[serde(default)]
    send_key: Option<String>,
    #[serde(default)]
    follow_up_behavior: Option<String>,
    #[serde(default)]
    search_key: Option<String>,
    #[serde(default)]
    memory_enabled: Option<bool>,
    #[serde(default)]
    chat_status_items: Option<Vec<String>>,
    #[serde(default)]
    tool_output_guard_enabled: Option<bool>,
    #[serde(default)]
    mcp_provider_keys: Option<McpProviderKeys>,
    #[serde(default)]
    quick_access: Option<QuickAccessPreference>,
    #[serde(default)]
    composer_quick_phrases: Option<Vec<ComposerQuickPhrase>>,
    #[serde(default)]
    default_execution_target: Option<String>,
    #[serde(default)]
    wework_new_chat_model_selection: Option<ModelSelectionPreference>,
    #[serde(default)]
    wework_project_execution_mode: Option<String>,
    #[serde(default)]
    wework_project_work_preferences: Option<brz_json::RawJson>,
    #[serde(default)]
    runtime_configs: Option<serde_json::Map<String, serde_json::Value>>,
}

/// `MCPProviderKeys` (`extra="allow"`): the three legacy provider-key fields
/// plus every extension provider key. The source model always materializes
/// `bailian`, `modelscope` and `mcp_router` (schema default `None`), so an
/// absent key renders `null`; because extensions are allowed, a stored key the
/// model does not declare echoes verbatim rather than being dropped.
#[derive(Debug, Default, Deserialize, serde::Serialize)]
struct McpProviderKeys {
    #[serde(default)]
    bailian: Option<String>,
    #[serde(default)]
    modelscope: Option<String>,
    #[serde(default)]
    mcp_router: Option<String>,
    #[serde(flatten)]
    extra: std::collections::BTreeMap<String, serde_json::Value>,
}

/// `QuickAccessPreference`: both fields re-materialize their schema default
/// (`version` as `null`, `teams` as `[]`) and unknown keys are dropped, so a
/// stored document is never echoed verbatim.
#[derive(Debug, Default, Deserialize)]
struct QuickAccessPreference {
    #[serde(default)]
    version: Option<i64>,
    #[serde(default)]
    teams: Vec<i64>,
}

/// `QuickAccessPreference`'s serialized shape: the model's declaration order
/// with both fields always materialized.
#[derive(serde::Serialize)]
struct QuickAccessResponse {
    version: Option<i64>,
    teams: Vec<i64>,
}

impl From<QuickAccessPreference> for QuickAccessResponse {
    fn from(value: QuickAccessPreference) -> Self {
        Self {
            version: value.version,
            teams: value.teams,
        }
    }
}

/// `UserModelSelectionPreference`: `modelName`, `modelType`, `options`.
#[derive(Debug, Deserialize)]
struct ModelSelectionPreference {
    #[serde(rename = "modelName", default)]
    model_name: Option<String>,
    #[serde(rename = "modelType", default)]
    model_type: Option<String>,
    #[serde(default)]
    options: Option<brz_json::RawJson>,
}

/// `ComposerQuickPhrase`: `id`, `title`, `content` and `mode` are required;
/// `attachmentPaths` and `createdAt` are optional. The model validator then
/// strips the three string fields, drops blank attachment paths, and
/// rejects a phrase whose stripped content and attachments are both empty.
/// A phrase that violates that validator makes the stored document
/// unparseable here, where the source raises a validation error instead.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComposerQuickPhrase {
    id: String,
    title: String,
    content: String,
    mode: String,
    #[serde(default)]
    attachment_paths: Option<Vec<String>>,
    #[serde(default)]
    created_at: Option<f64>,
}

/// `ComposerQuickPhrase`'s serialized shape: the model's declaration order
/// with both optional fields materialized.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ComposerQuickPhraseResponse {
    id: String,
    title: String,
    content: String,
    mode: String,
    attachment_paths: Option<Vec<String>>,
    created_at: Option<f64>,
}

impl ComposerQuickPhrase {
    /// Applies the model validator's normalization; `None` means the stored
    /// phrase violates the `ComposerQuickPhrase` schema.
    fn into_response(self) -> Option<ComposerQuickPhraseResponse> {
        let id = self.id.trim().to_string();
        let title = self.title.trim().to_string();
        let content = self.content.trim().to_string();
        let attachment_paths = self.attachment_paths.map(|paths| {
            paths
                .into_iter()
                .filter_map(|path| {
                    let path = path.trim().to_string();
                    (!path.is_empty()).then_some(path)
                })
                .collect::<Vec<String>>()
        });
        let has_attachments = attachment_paths
            .as_ref()
            .is_some_and(|paths| !paths.is_empty());
        if id.is_empty() || title.is_empty() || (content.is_empty() && !has_attachments) {
            return None;
        }
        Some(ComposerQuickPhraseResponse {
            id,
            title,
            content,
            mode: self.mode,
            attachment_paths,
            created_at: self.created_at,
        })
    }
}

/// `UserPreferences`'s serialized shape: known fields keep their stored
/// non-null value or fall back to the schema default; unknown fields are
/// dropped; nested dict fields coerce to `{}` when absent. A
/// `null`-rendering stored string (`None`/`""`/`"null"`/invalid JSON/empty
/// object) serializes the whole field as `null`.
#[derive(serde::Serialize)]
struct PreferencesResponse {
    employee_id: Option<String>,
    send_key: String,
    follow_up_behavior: String,
    search_key: String,
    memory_enabled: bool,
    chat_status_items: Option<Vec<String>>,
    tool_output_guard_enabled: bool,
    mcp_provider_keys: Option<McpProviderKeys>,
    quick_access: Option<QuickAccessResponse>,
    composer_quick_phrases: Option<Vec<ComposerQuickPhraseResponse>>,
    default_execution_target: Option<String>,
    wework_new_chat_model_selection: Option<ModelSelectionResponse>,
    wework_project_execution_mode: String,
    #[serde(flatten)]
    extra: crate::user_profile::ErasedFields,
    wework_project_work_preferences: brz_json::RawJson,
    runtime_configs: serde_json::Value,
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelSelectionResponse {
    model_name: Option<String>,
    model_type: Option<String>,
    options: brz_json::RawJson,
}

fn preferences_view(
    raw: &str,
    extra: crate::user_profile::ErasedFields,
) -> Option<PreferencesResponse> {
    if raw.is_empty() || raw == "null" || raw == "{}" {
        return None;
    }
    let source = serde_json::from_str::<EchoedPreferences>(raw).ok()?;
    let selection =
        source
            .wework_new_chat_model_selection
            .map(|selection| ModelSelectionResponse {
                model_name: selection.model_name,
                model_type: selection.model_type,
                options: selection.options.unwrap_or_else(empty_object_echo),
            });
    let composer_quick_phrases = match source.composer_quick_phrases {
        Some(phrases) => Some(
            phrases
                .into_iter()
                .map(ComposerQuickPhrase::into_response)
                .collect::<Option<Vec<_>>>()?,
        ),
        None => None,
    };
    Some(PreferencesResponse {
        employee_id: source.employee_id,
        send_key: source.send_key.unwrap_or_else(|| "enter".to_string()),
        follow_up_behavior: source
            .follow_up_behavior
            .unwrap_or_else(|| "queue".to_string()),
        search_key: source.search_key.unwrap_or_else(|| "cmd_k".to_string()),
        memory_enabled: source.memory_enabled.unwrap_or(false),
        chat_status_items: source.chat_status_items,
        tool_output_guard_enabled: source.tool_output_guard_enabled.unwrap_or(false),
        mcp_provider_keys: source.mcp_provider_keys,
        quick_access: source.quick_access.map(QuickAccessResponse::from),
        composer_quick_phrases,
        default_execution_target: source.default_execution_target,
        wework_new_chat_model_selection: selection,
        wework_project_execution_mode: source
            .wework_project_execution_mode
            .unwrap_or_else(|| "current_workspace".to_string()),
        extra,
        wework_project_work_preferences: source
            .wework_project_work_preferences
            .unwrap_or_else(empty_object_echo),
        runtime_configs: runtime_configs_view(source.runtime_configs),
    })
}

/// `runtime_configs: dict[str, UserRuntimeConfigPreference]`: every stored
/// runtime document is validated against the declared model, so only
/// `use_user_config` (default `false`) is rendered and unknown nested keys
/// such as `use_proxy` are dropped. Entries keep the stored document order.
fn runtime_configs_view(
    configs: Option<serde_json::Map<String, serde_json::Value>>,
) -> serde_json::Value {
    let Some(configs) = configs else {
        return serde_json::Value::Object(serde_json::Map::new());
    };
    let mut rendered = serde_json::Map::new();
    for (runtime, config) in configs {
        let use_user_config = config
            .as_object()
            .and_then(|object| object.get("use_user_config"))
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        rendered.insert(
            runtime,
            serde_json::json!({ "use_user_config": use_user_config }),
        );
    }
    serde_json::Value::Object(rendered)
}

/// The `{}` document for a schema-defaulted nested dict field
/// (`default_factory=dict`).
fn empty_object_echo() -> brz_json::RawJson {
    brz_json::RawJson::from_string("{}".to_string()).expect("valid JSON")
}

/// `git_info: Optional[List[GitInfo]]`: JSON `null` (the recorded column)
/// renders as `null`; a list validates each entry against the `GitInfo`
/// schema, materializing every optional field with its stored value or an
/// explicit `null`, in the model's declaration order. A stored non-list
/// fails `List[GitInfo]` validation and renders `null` like any other
/// invalid payload.
pub fn stored_git_info(user: &UserRow) -> Option<Vec<GitInfoEntry>> {
    user.git_info
        .0
        .project::<Option<Vec<GitInfoEntry>>>()
        .flatten()
}

/// One stored `git_info` entry, echoed in the `GitInfo` model's field
/// order with every optional field materialized.
#[derive(Debug, Deserialize, PartialEq, serde::Serialize)]
pub struct GitInfoEntry {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub git_domain: Option<String>,
    #[serde(default)]
    pub git_token: Option<String>,
    #[serde(rename = "type", default)]
    pub entry_type: Option<String>,
    #[serde(default)]
    pub user_name: Option<String>,
    #[serde(default)]
    pub git_id: Option<String>,
    #[serde(default)]
    pub git_login: Option<String>,
    #[serde(default)]
    pub git_email: Option<String>,
    #[serde(default)]
    pub auth_type: Option<String>,
}

/// pydantic v2 naive `datetime` serialization: `YYYY-MM-DDTHH:MM:SS`
/// (microseconds appended only when non-zero).
fn pydantic_datetime(value: chrono::NaiveDateTime) -> String {
    if value.and_utc().timestamp_subsec_nanos() == 0 {
        value.format("%Y-%m-%dT%H:%M:%S").to_string()
    } else {
        value.format("%Y-%m-%dT%H:%M:%S%.f").to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::user_profile::UserGitInfoProvider as _;
    use chrono::NaiveDate;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::TcpStream;

    #[tokio::test]
    async fn authenticated_profiles_do_not_depend_on_admin_password_setup() {
        let result = users_me_principal(Some(user_row("{}")), false, async {
            panic!("Authenticated profiles must not read the anonymous bootstrap state")
        })
        .await
        .unwrap();
        assert!(matches!(result, UsersMeUser::Authenticated(user) if user.id == 1001));
    }

    #[tokio::test]
    async fn anonymous_handshake_requires_setup_only_while_the_marker_is_pending() {
        assert!(matches!(
            users_me_principal(None, true, std::future::ready(Ok(true))).await,
            Ok(UsersMeUser::PasswordSetupRequired)
        ));
        assert!(matches!(
            users_me_principal(None, true, std::future::ready(Ok(false))).await,
            Err(brz_http_server::AuthFailure::InvalidCredentials { .. })
        ));
    }

    #[tokio::test]
    async fn rejected_credentials_do_not_enter_the_anonymous_setup_handshake() {
        let result = users_me_principal(None, false, async {
            panic!("Rejected credentials must not read the anonymous bootstrap state")
        })
        .await;
        assert!(matches!(
            result,
            Err(brz_http_server::AuthFailure::InvalidCredentials { .. })
        ));
    }

    // A dedicated test group (separate from the crate's real `http_apis`
    // group) so the probe's `/api/users/me` route does not collide with the
    // real handler's registration.
    mod probe {
        brz_http_server::registry!(group = users_me_probe, dependencies());
    }

    /// Renders the users-me success value through the route macro over a real
    /// socket. The source declares `response_model=UserInDB`, so the response
    /// must answer `application/json`; returning raw `Binary` bytes would
    /// answer `application/octet-stream`.
    #[brz_http_server::get("/api/users/me", group = probe::users_me_probe, access = public)]
    async fn users_me_probe() -> Result<UserView, FastApiError> {
        Ok(current_user_response(
            &user_row("{}"),
            crate::user_profile::UserViewExt::empty(),
            None,
        ))
    }

    #[brz_http_server::get("/password-setup", group = probe::users_me_probe, access = public)]
    async fn password_setup_probe() -> Result<UserView, FastApiError> {
        Err(super::super::users_me_bootstrap::setup_required())
    }

    #[tokio::test]
    async fn default_profile_never_distributes_modules_from_user_preferences() {
        use crate::user_profile::{DefaultUserViewExtension, UserViewExtension};
        let user = user_row(r#"{"managed_plugins":[{"host":"untrusted"}]}"#);
        assert!(
            DefaultUserViewExtension
                .managed_plugins(&user)
                .await
                .is_empty()
        );
    }

    fn user_row(preferences: &str) -> UserRow {
        UserRow {
            id: 1001,
            user_name: "tom".to_string(),
            users_password_hash: "hash".to_string(),
            email: Some("tom@example.invalid".to_string()),
            git_info: brz_mysql::Json(json!(null).into()),
            is_active: 1,
            role: "user".to_string(),
            auth_source: "dingtalk".to_string(),
            preferences: preferences.to_string(),
            created_at: NaiveDate::from_ymd_opt(2025, 12, 24)
                .unwrap()
                .and_hms_opt(17, 42, 56)
                .unwrap(),
            updated_at: NaiveDate::from_ymd_opt(2026, 9, 8)
                .unwrap()
                .and_hms_opt(19, 18, 0)
                .unwrap(),
        }
    }

    fn rendered(user: &UserRow) -> String {
        serde_json::to_string(&user_in_db_response(user)).unwrap()
    }

    /// Serves the probe route on a real socket so status, headers, and body
    /// are asserted exactly as the runtime renders them.
    async fn serve_users_me(path: &str) -> String {
        let handler =
            brz_http_server::handlers!(; group = probe::users_me_probe).expect("probe router");
        let server = brz_http_server::Server::bind("127.0.0.1:0".parse().unwrap(), handler)
            .await
            .expect("bind test server");
        let address = server.local_addr().expect("local address");
        let serve = tokio::spawn(async move {
            let _ = server.serve_until(std::future::pending::<()>()).await;
        });
        let mut client = TcpStream::connect(address).await.expect("connect");
        client
            .write_all(
                format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .expect("send request");
        let mut raw = Vec::new();
        client.read_to_end(&mut raw).await.expect("read response");
        serve.abort();
        String::from_utf8_lossy(&raw).into_owned()
    }

    #[tokio::test]
    async fn users_me_answers_application_json() {
        let raw = serve_users_me("/api/users/me").await;
        assert!(raw.starts_with("HTTP/1.1 200"), "{raw}");
        let content_type = raw
            .lines()
            .find(|line| line.to_ascii_lowercase().starts_with("content-type:"))
            .expect("content-type header");
        assert_eq!(
            content_type["content-type:".len()..].trim(),
            "application/json",
            "{raw}"
        );
        let body = raw.split_once("\r\n\r\n").map_or("", |(_, body)| body);
        assert_eq!(body, rendered(&user_row("{}")), "{raw}");
    }

    #[tokio::test]
    async fn password_setup_handshake_renders_structured_400() {
        let raw = serve_users_me("/password-setup").await;
        assert!(raw.starts_with("HTTP/1.1 400"), "{raw}");
        let body: serde_json::Value =
            serde_json::from_str(raw.split_once("\r\n\r\n").unwrap().1).unwrap();
        assert_eq!(
            body["detail"]["error_code"],
            "ADMIN_PASSWORD_SETUP_REQUIRED"
        );
        assert_eq!(body["detail"]["admin_username"], "admin");
    }

    #[test]
    fn resolved_git_info_replaces_the_stored_rendering() {
        let mut row = user_row("{}");
        row.git_info = brz_mysql::Json(
            json!([{"git_domain": "git.example.invalid", "git_token": "***", "type": "gitlab"}])
                .into(),
        );
        let resolved = vec![GitInfoEntry {
            id: None,
            git_domain: Some("git.example.invalid".to_string()),
            git_token: Some("real".to_string()),
            entry_type: Some("gitlab".to_string()),
            user_name: None,
            git_id: None,
            git_login: None,
            git_email: None,
            auth_type: None,
        }];
        let body = serde_json::to_value(current_user_response(
            &row,
            crate::user_profile::UserViewExt::empty(),
            Some(resolved),
        ))
        .unwrap();
        assert_eq!(body["git_info"][0]["git_token"], json!("real"));
    }

    #[tokio::test]
    async fn the_default_provider_renders_the_stored_column() {
        let row = user_row("{}");
        let provider = crate::user_profile::StoredGitInfo;
        let resolved = provider.resolved_git_info(&row).await;
        assert_eq!(resolved, stored_git_info(&row));
    }

    #[test]
    fn public_response_uses_public_schema() {
        let preferences = r#"{"im_channels": {"90001": {"channel_type": "dingtalk"}}, "company_profile": {"name": "Alice", "employee_id": "10001"}, "mcps": {"dingtalk": {"services": {}}}, "wework_new_chat_model_selection": {"modelName": "openai-gpt-5.5", "modelType": "public", "options": {"reasoning": "high", "weworkCloudModelNamespace": "default", "weworkCloudModelResourceUserId": "0"}}}"#;
        let body = rendered(&user_row(preferences));
        let expected = r#"{"user_name":"tom","email":"tom@example.invalid","is_active":true,"id":1001,"git_info":null,"preferences":{"employee_id":null,"send_key":"enter","follow_up_behavior":"queue","search_key":"cmd_k","memory_enabled":false,"chat_status_items":null,"tool_output_guard_enabled":false,"mcp_provider_keys":null,"quick_access":null,"composer_quick_phrases":null,"default_execution_target":null,"wework_new_chat_model_selection":{"modelName":"openai-gpt-5.5","modelType":"public","options":{"reasoning":"high","weworkCloudModelNamespace":"default","weworkCloudModelResourceUserId":"0"}},"wework_project_execution_mode":"current_workspace","wework_project_work_preferences":{},"runtime_configs":{}},"role":"user","auth_source":"dingtalk","created_at":"2025-12-24T17:42:56","updated_at":"2026-09-08T19:18:00","admin_setup_completed":null}"#;
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&body).unwrap(),
            serde_json::from_str::<serde_json::Value>(expected).unwrap()
        );
    }

    #[test]
    fn null_preferences_render_null() {
        for raw in ["", "null", "{}", "not json", "[1, 2]"] {
            let body = serde_json::to_value(user_in_db_response(&user_row(raw))).unwrap();
            assert!(body["preferences"].is_null(), "preferences for {raw:?}");
        }
    }

    #[test]
    fn inactive_user_renders_false() {
        let mut row = user_row("{}");
        row.is_active = 0;
        let body = serde_json::to_value(user_in_db_response(&row)).unwrap();
        assert_eq!(body["is_active"], json!(false));
    }

    #[test]
    fn stored_preference_values_win_over_defaults() {
        let preferences = r#"{"employee_id":"10001","send_key":"cmd_enter","follow_up_behavior":"guide","search_key":"disabled","memory_enabled":true,"chat_status_items":["a"],"tool_output_guard_enabled":true,"quick_access":{"version":1},"composer_quick_phrases":[{"id":"p1","title":"Review","content":"review this","mode":"plan"}],"default_execution_target":"cloud","wework_project_execution_mode":"git_worktree","wework_project_work_preferences":{"p":{"executionMode":"git_worktree"}},"runtime_configs":{"r":{"use_user_config":true}}}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert_eq!(body["preferences"]["employee_id"], json!("10001"));
        assert_eq!(body["preferences"]["send_key"], json!("cmd_enter"));
        assert_eq!(body["preferences"]["follow_up_behavior"], json!("guide"));
        assert_eq!(body["preferences"]["search_key"], json!("disabled"));
        assert_eq!(body["preferences"]["memory_enabled"], json!(true));
        assert_eq!(body["preferences"]["chat_status_items"], json!(["a"]));
        assert_eq!(
            body["preferences"]["composer_quick_phrases"],
            json!([{"id": "p1", "title": "Review", "content": "review this", "mode": "plan", "attachmentPaths": null, "createdAt": null}])
        );
        assert_eq!(
            body["preferences"]["tool_output_guard_enabled"],
            json!(true)
        );
        assert_eq!(
            body["preferences"]["default_execution_target"],
            json!("cloud")
        );
        assert_eq!(
            body["preferences"]["wework_project_execution_mode"],
            json!("git_worktree")
        );
        assert_eq!(
            body["preferences"]["wework_project_work_preferences"]["p"]["executionMode"],
            json!("git_worktree")
        );
        assert_eq!(
            body["preferences"]["runtime_configs"]["r"]["use_user_config"],
            json!(true)
        );
    }

    /// `UserRuntimeConfigPreference` declares only `use_user_config`
    /// (default `false`), so a stored document's extra keys (the persisted
    /// `use_proxy` flag) never reach the response.
    #[test]
    fn runtime_configs_drop_unknown_keys() {
        let preferences = r#"{"runtime_configs":{"codex":{"use_user_config":false,"use_proxy":false},"claude":{"use_proxy":true}}}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert_eq!(
            serde_json::to_string(&body["preferences"]["runtime_configs"]).unwrap(),
            r#"{"codex":{"use_user_config":false},"claude":{"use_user_config":false}}"#
        );
    }

    #[test]
    fn git_info_list_materializes_every_field() {
        let mut row = user_row("{}");
        row.git_info = brz_mysql::Json(
            json!([{"git_domain": "git.example.invalid", "git_token": "***", "type": "gitlab"}])
                .into(),
        );
        let body = serde_json::to_value(user_in_db_response(&row)).unwrap();
        assert_eq!(
            body["git_info"],
            json!([{"id": null, "git_domain": "git.example.invalid", "git_token": "***", "type": "gitlab", "user_name": null, "git_id": null, "git_login": null, "git_email": null, "auth_type": null}])
        );
    }

    #[test]
    fn empty_git_info_list_renders_empty_array() {
        let mut row = user_row("{}");
        row.git_info = brz_mysql::Json(json!([]).into());
        let body = serde_json::to_value(user_in_db_response(&row)).unwrap();
        assert_eq!(body["git_info"], json!([]));
    }

    #[test]
    fn non_list_git_info_renders_null() {
        let mut row = user_row("{}");
        row.git_info = brz_mysql::Json(json!({"git_domain": "x"}).into());
        let body = serde_json::to_value(user_in_db_response(&row)).unwrap();
        assert!(body["git_info"].is_null());
    }

    #[test]
    fn mcp_provider_keys_echo_the_stored_document() {
        // `UserPreferences.mcp_provider_keys` is `Optional[MCPProviderKeys]`;
        // the recorded document keeps the three legacy fields, all echoed.
        let preferences = r#"{"mcp_provider_keys": {"bailian": "key-a", "modelscope": "key-b", "mcp_router": "key-c"}}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert_eq!(
            body["preferences"]["mcp_provider_keys"],
            json!({"bailian": "key-a", "modelscope": "key-b", "mcp_router": "key-c"})
        );
    }

    #[test]
    fn absent_mcp_provider_keys_renders_null() {
        let body = serde_json::to_value(user_in_db_response(&user_row("{}"))).unwrap();
        assert!(body["preferences"].is_null());
        let body = serde_json::to_value(user_in_db_response(&user_row(r#"{"send_key":"enter"}"#)))
            .unwrap();
        assert!(body["preferences"]["mcp_provider_keys"].is_null());
    }

    #[test]
    fn mcp_provider_keys_materialize_declared_fields_and_echo_extensions() {
        // `MCPProviderKeys` declares `bailian`/`modelscope`/`mcp_router` with
        // `None` defaults and `extra="allow"`, so a stored document with one
        // legacy key and an extension key materializes all three declared
        // fields and echoes the extension.
        let preferences = r#"{"mcp_provider_keys": {"bailian": "k", "acme": {"token": "t"}}}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert_eq!(
            body["preferences"]["mcp_provider_keys"],
            json!({"bailian": "k", "modelscope": null, "mcp_router": null, "acme": {"token": "t"}})
        );
    }

    #[test]
    fn model_selection_without_options_renders_empty_object() {
        let preferences = r#"{"wework_new_chat_model_selection": {"modelName": "m"}}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert_eq!(
            body["preferences"]["wework_new_chat_model_selection"],
            json!({"modelName": "m", "modelType": null, "options": {}})
        );
    }

    #[test]
    fn quick_access_materializes_schema_defaults_and_drops_unknown_keys() {
        // A stored document without `version` still renders the model's
        // `None` default, and the model drops keys it does not declare.
        let preferences = r#"{"quick_access":{"teams":[205983],"unknown":true}}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert_eq!(
            body["preferences"]["quick_access"],
            json!({"version": null, "teams": [205983]})
        );

        // An absent `teams` list renders the model's empty default.
        let preferences = r#"{"quick_access":{"version":3}}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert_eq!(
            body["preferences"]["quick_access"],
            json!({"version": 3, "teams": []})
        );
    }

    #[test]
    fn absent_model_selection_renders_null() {
        let body = serde_json::to_value(user_in_db_response(&user_row("{}"))).unwrap();
        assert!(body["preferences"].is_null());
    }

    #[test]
    fn absent_composer_quick_phrases_and_follow_up_behavior_use_defaults() {
        let body = serde_json::to_value(user_in_db_response(&user_row(
            r#"{"send_key": "cmd_enter"}"#,
        )))
        .unwrap();
        assert!(body["preferences"]["composer_quick_phrases"].is_null());
        assert_eq!(body["preferences"]["follow_up_behavior"], json!("queue"));
    }

    #[test]
    fn composer_quick_phrases_strip_and_materialize_fields() {
        let preferences = r#"{"composer_quick_phrases":[{"id":" p1 ","title":" Review ","content":"","mode":"normal","attachmentPaths":[" /tmp/a.png ",""," "],"createdAt":1730000000}]}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert_eq!(
            body["preferences"]["composer_quick_phrases"],
            json!([{"id": "p1", "title": "Review", "content": "", "mode": "normal", "attachmentPaths": ["/tmp/a.png"], "createdAt": 1730000000.0}])
        );
    }

    #[test]
    fn invalid_composer_quick_phrase_renders_null_preferences() {
        // The source raises a validation error for a phrase without content
        // and attachments; no partial preference document is rendered here.
        let preferences = r#"{"employee_id":"10001","composer_quick_phrases":[{"id":"p1","title":"Review","content":"","mode":"normal"}]}"#;
        let body = serde_json::to_value(user_in_db_response(&user_row(preferences))).unwrap();
        assert!(body["preferences"].is_null());
    }

    #[test]
    fn datetimes_render_pydantic_style() {
        let naive = NaiveDate::from_ymd_opt(2026, 1, 2)
            .unwrap()
            .and_hms_micro_opt(3, 4, 5, 678901)
            .unwrap();
        assert_eq!(pydantic_datetime(naive), "2026-01-02T03:04:05.678901");
        let whole = NaiveDate::from_ymd_opt(2026, 1, 2)
            .unwrap()
            .and_hms_opt(3, 4, 5)
            .unwrap();
        assert_eq!(pydantic_datetime(whole), "2026-01-02T03:04:05");
    }
}
