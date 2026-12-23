use crate::local::app_ipc::AppIpcError;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
    time::Duration,
};
type DependencySource = (String, String);
type DependencyKey = (String, String, String, String);

struct ConnectionHost {
    url: String,
    token: String,
    registered_at: Option<i64>,
    guidance: Vec<Value>,
    references: Vec<Value>,
    dependencies: BTreeMap<DependencyKey, usize>,
    dependency_sources: BTreeSet<DependencySource>,
    uninstall_guard: BTreeMap<String, usize>,
    review_readers: BTreeMap<(String, String), Option<ReviewReader>>,
}

static HOST: Mutex<Option<Arc<ConnectionHost>>> = Mutex::new(None);

impl ConnectionHost {
    fn new(mut value: Value) -> Self {
        let references = take_array(&mut value["dependencyReferences"]);
        let dependency_sources = references.iter().filter_map(dependency_source).collect();
        let mut dependencies = BTreeMap::new();
        let mut uninstall_guard = BTreeMap::new();
        for (index, reference) in references.iter().enumerate() {
            let Some(plugin) = reference["pluginId"].as_str() else {
                continue;
            };
            uninstall_guard.entry(plugin.to_owned()).or_insert(index);
            let (Some(provider), Some(alias), Some(marketplace)) = (
                reference["providerId"].as_str(),
                reference["alias"].as_str(),
                reference["marketplaceId"].as_str(),
            ) else {
                continue;
            };
            dependencies
                .entry((
                    provider.into(),
                    alias.into(),
                    marketplace.into(),
                    plugin.into(),
                ))
                .or_insert(index);
        }
        let mut review_readers = BTreeMap::new();
        for (field, reader) in [
            ("reviewHistoryProviders", ReviewReader::Native),
            ("observationOnlyProviders", ReviewReader::Collected),
        ] {
            for declaration in take_array(&mut value[field]) {
                let Some(provider) = declaration["providerId"].as_str() else {
                    continue;
                };
                for kind in declaration["resourceKinds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    review_readers
                        .entry((provider.to_owned(), kind.to_owned()))
                        .and_modify(|existing| {
                            if *existing != Some(reader) {
                                *existing = None;
                            }
                        })
                        .or_insert(Some(reader));
                }
            }
        }
        Self {
            url: value["url"].as_str().unwrap_or_default().to_owned(),
            token: value["token"].as_str().unwrap_or_default().to_owned(),
            registered_at: value["registeredAt"].as_i64(),
            guidance: take_array(&mut value["providerGuidance"]),
            references,
            dependencies,
            dependency_sources,
            uninstall_guard,
            review_readers,
        }
    }
}

fn take_array(value: &mut Value) -> Vec<Value> {
    match value.take() {
        Value::Array(entries) => entries,
        _ => Vec::new(),
    }
}

fn unavailable() -> AppIpcError {
    AppIpcError::new(
        "connection_host_unavailable",
        "The Wework connection runtime is unavailable on this device",
    )
}
pub(crate) fn configure(mut value: Value) -> Result<(), AppIpcError> {
    validate_host(&value)?;
    value["registeredAt"] = json!(chrono::Utc::now().timestamp());
    let host = Arc::new(ConnectionHost::new(value));
    *HOST.lock().map_err(|_| unavailable())? = Some(host);
    Ok(())
}

pub(super) fn validate_host(payload: &Value) -> Result<(), AppIpcError> {
    let valid = payload["url"]
        .as_str()
        .and_then(|url| url::Url::parse(url).ok())
        .is_some_and(|url| {
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port().is_some()
                && url.path() == "/wework/connections/v1/rpc"
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        });
    let token = payload["token"].as_str().unwrap_or_default();
    if !valid || token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(AppIpcError::new(
            "invalid_connection_host",
            "Invalid connection runtime endpoint",
        ));
    }
    Ok(())
}

pub(crate) fn assert_dependency_unused(plugin_id: &str) -> Result<(), AppIpcError> {
    let guard = HOST.lock().map_err(|_| unavailable())?;
    if let Some(host) = guard.as_ref() {
        assert_host_dependency_unused(host, plugin_id)?;
    }
    Ok(())
}

fn assert_host_dependency_unused(
    host: &ConnectionHost,
    plugin_id: &str,
) -> Result<(), AppIpcError> {
    if !host_is_live(host) {
        return Ok(());
    }
    if let Some(index) = host.uninstall_guard.get(plugin_id) {
        let reference = &host.references[*index];
        return Err(AppIpcError::new(
            "connection_dependency_in_use",
            format!(
                "Disable connection plugin {} before removing its Codex dependency",
                reference["providerId"].as_str().unwrap_or_default()
            ),
        ));
    }
    Ok(())
}

fn host_is_live(host: &ConnectionHost) -> bool {
    host.registered_at
        .is_some_and(|at| chrono::Utc::now().timestamp() - at <= 15)
}

pub(crate) fn available() -> bool {
    HOST.lock()
        .is_ok_and(|host| host.as_deref().is_some_and(host_is_live))
}

pub(crate) fn provider_guidance() -> Vec<Value> {
    HOST.lock()
        .ok()
        .and_then(|host| host.as_deref().map(live_provider_guidance))
        .unwrap_or_default()
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ReviewReader {
    Native,
    Collected,
}

/// The live plugin declaration only selects a reader. The role's current source grant
/// must still authorize the concrete resource on every page.
pub(crate) fn review_reader(provider: &str, kind: &str) -> Option<ReviewReader> {
    let guard = HOST.lock().ok()?;
    live_review_reader(guard.as_ref()?, provider, kind)
}

fn live_review_reader(host: &ConnectionHost, provider: &str, kind: &str) -> Option<ReviewReader> {
    if !host_is_live(host) {
        return None;
    }
    host.review_readers
        .get(&(provider.to_owned(), kind.to_owned()))
        .copied()
        .flatten()
}

fn live_provider_guidance(host: &ConnectionHost) -> Vec<Value> {
    if !host_is_live(host) {
        return Vec::new();
    }
    host.guidance.clone()
}

fn dependency_source(source: &Value) -> Option<DependencySource> {
    Some((
        source["marketplaceId"].as_str()?.to_owned(),
        source["pluginId"].as_str()?.to_owned(),
    ))
}

pub(super) fn declared_dependency_sources(
    requested: &Value,
) -> Result<BTreeSet<DependencySource>, AppIpcError> {
    let guard = HOST.lock().map_err(|_| unavailable())?;
    let host = guard
        .as_ref()
        .filter(|host| host_is_live(host))
        .ok_or_else(unavailable)?;
    let Some(requested) = requested.as_array() else {
        return Ok(host.dependency_sources.clone());
    };
    Ok(requested
        .iter()
        .filter_map(dependency_source)
        .filter(|source| host.dependency_sources.contains(source))
        .collect())
}

pub(crate) fn declared_dependency(
    provider: &str,
    source: &Value,
    alias: Option<&str>,
) -> Result<Value, AppIpcError> {
    let guard = HOST.lock().map_err(|_| unavailable())?;
    let host = guard
        .as_ref()
        .filter(|host| host_is_live(host))
        .ok_or_else(unavailable)?;
    find_declared_dependency(host, provider, source, alias)
}

fn find_declared_dependency(
    host: &ConnectionHost,
    provider: &str,
    source: &Value,
    alias: Option<&str>,
) -> Result<Value, AppIpcError> {
    let lookup = || {
        let key = (
            provider.to_owned(),
            alias?.to_owned(),
            source["marketplaceId"].as_str()?.to_owned(),
            source["pluginId"].as_str()?.to_owned(),
        );
        host.dependencies
            .get(&key)
            .map(|index| host.references[*index].clone())
    };
    lookup().ok_or_else(|| {
        AppIpcError::new(
            "connection_dependency_denied",
            "Connection dependency is not registered",
        )
    })
}

pub(crate) async fn call(
    method: &str,
    provider: Option<&str>,
    input: Value,
) -> Result<Value, AppIpcError> {
    call_scoped(method, provider, input, None).await
}

pub(crate) fn is_temporary_provider(id: &str) -> bool {
    id.starts_with("temporary-connection:")
}

pub(crate) fn task_scope(task: &str) -> String {
    format!("task:{task}")
}

pub(crate) fn assistant_scope(user: i64, role: &str) -> String {
    format!("assistant:{user}:{role}")
}

pub(crate) async fn call_scoped(
    method: &str,
    provider: Option<&str>,
    input: Value,
    scope: Option<&str>,
) -> Result<Value, AppIpcError> {
    let host = HOST
        .lock()
        .map_err(|_| unavailable())?
        .clone()
        .ok_or_else(unavailable)?;
    if !host_is_live(&host) {
        return Err(unavailable());
    }
    let timeout_secs = match method {
        "stageTemporary" => 920,
        "collectCloudObservation" => 420,
        _ => 60,
    };
    let mut payload = json!({
        "method": method,
        "providerId": provider,
        "input": input,
    });
    if method == "manageEmailAccounts" {
        payload["timeoutMs"] = json!(timeout_secs * 1000);
    }
    if let Some(scope) = scope {
        payload["scope"] = json!(scope);
    }
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|_| unavailable())?
        .post(host.url.as_str())
        .bearer_auth(&host.token)
        .json(&payload)
        .send()
        .await
        .map_err(transport_error)?;
    let body: Value = response.json().await.map_err(transport_error)?;
    if body["ok"] != true {
        return Err(response_error(method, &body["error"]));
    }
    Ok(body["result"].clone())
}

fn transport_error(error: reqwest::Error) -> AppIpcError {
    if error.is_timeout() {
        AppIpcError::new("request_timeout", "Connection request timed out")
    } else {
        unavailable()
    }
}

pub(super) fn collection_runtime_retry_after_ms(code: &str) -> Option<u64> {
    // A runtime read timeout is not a provider rejection or an action outcome.
    matches!(
        code,
        "request_timeout" | "connection_timeout" | "connection_host_unavailable"
    )
    .then_some(30_000)
}

fn response_error(method: &str, error: &Value) -> AppIpcError {
    let mut failure = AppIpcError::new(
        error["code"].as_str().unwrap_or("connection_failed"),
        error["message"].as_str().unwrap_or("Connection failed"),
    );
    failure.provider_code = error["providerCode"]
        .as_str()
        .filter(|code| {
            !code.is_empty()
                && code.len() <= 64
                && code
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_-.:".contains(&byte))
        })
        .map(str::to_owned);
    if method == "collectObservation"
        && !matches!(
            failure.code.as_str(),
            "connector_auth_required"
                | "connection_response_invalid"
                | "invalid_connection"
                | "forbidden"
                | "connection_tool_denied"
                | "connection_cli_request_failed"
                | "connection_cli_response_invalid"
        )
    {
        if let Some(delay) = error["retryAfterMs"]
            .as_u64()
            .filter(|delay| (1..=3_600_000).contains(delay))
            .or_else(|| collection_runtime_retry_after_ms(&failure.code))
        {
            return failure.with_retry_after_ms(delay);
        }
    }
    failure
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_readers_are_current_and_exclusive_per_provider_and_kind() {
        let mut host = json!({
            "registeredAt":chrono::Utc::now().timestamp(),
            "reviewHistoryProviders":[{"providerId":"mail","resourceKinds":["thread"]}],
            "observationOnlyProviders":[{"providerId":"mail","resourceKinds":["inbox"]}]
        });
        let snapshot = ConnectionHost::new(host.clone());
        assert_eq!(
            live_review_reader(&snapshot, "mail", "thread"),
            Some(ReviewReader::Native)
        );
        assert_eq!(
            live_review_reader(&snapshot, "mail", "inbox"),
            Some(ReviewReader::Collected)
        );
        assert_eq!(live_review_reader(&snapshot, "other", "thread"), None);
        assert_eq!(live_review_reader(&snapshot, "mail", "other"), None);
        host["observationOnlyProviders"][0]["resourceKinds"] = json!(["thread", "inbox"]);
        assert_eq!(
            live_review_reader(&ConnectionHost::new(host.clone()), "mail", "thread"),
            None
        );
        host["registeredAt"] = json!(chrono::Utc::now().timestamp() - 30);
        assert_eq!(
            live_review_reader(&ConnectionHost::new(host.clone()), "mail", "inbox"),
            None
        );
    }

    #[test]
    fn connection_guidance_expires_with_the_registered_host() {
        let mut host = json!({"registeredAt":chrono::Utc::now().timestamp(),"providerGuidance":[{"providerId":"mail","assistance":{"observe":["new mail"]}}]});
        assert_eq!(
            live_provider_guidance(&ConnectionHost::new(host.clone())).len(),
            1
        );
        host["providerGuidance"] = json!([]);
        assert!(live_provider_guidance(&ConnectionHost::new(host.clone())).is_empty());
        host["providerGuidance"] = json!([{"providerId":"mail"}]);
        host["registeredAt"] = json!(chrono::Utc::now().timestamp() - 30);
        assert!(live_provider_guidance(&ConnectionHost::new(host.clone())).is_empty());
    }

    #[test]
    fn collection_retry_metadata_is_bounded_and_never_authorizes_action_replay() {
        let error =
            json!({"code":"plugin_transport_failed","message":"Offline","retryAfterMs":45000});
        assert_eq!(
            response_error("collectObservation", &error).retry_after_ms,
            Some(45000)
        );
        for code in [
            "connector_auth_required",
            "connection_response_invalid",
            "invalid_connection",
            "forbidden",
            "connection_tool_denied",
            "connection_cli_request_failed",
            "connection_cli_response_invalid",
        ] {
            let mut permanent = error.clone();
            permanent["code"] = json!(code);
            assert_eq!(
                response_error("collectObservation", &permanent).retry_after_ms,
                None
            );
        }
        for method in ["executeAction", "readSource", "initialize", "validate"] {
            assert_eq!(response_error(method, &error).retry_after_ms, None);
        }
        for delay in [
            json!(0),
            json!(-1),
            json!(3600001),
            json!("45000"),
            json!(1.5),
        ] {
            let mut invalid = error.clone();
            invalid["retryAfterMs"] = delay;
            assert_eq!(
                response_error("collectObservation", &invalid).retry_after_ms,
                None
            );
        }
    }

    #[test]
    fn cli_request_cause_survives_host_rpc_and_only_collection_can_back_off() {
        let error = json!({"code":"connection_cli_request_unavailable","message":"Plugin tool request failed (request_failed)","providerCode":"request_failed","retryAfterMs":30000});
        let failure = response_error("collectObservation", &error);
        assert_eq!(failure.retry_after_ms, Some(30000));
        assert_eq!(failure.provider_code.as_deref(), Some("request_failed"));
        for method in ["executeAction", "readSource", "initialize", "validate"] {
            assert_eq!(response_error(method, &error).retry_after_ms, None);
        }
        for code in ["", "private token", "invalid\ncode"] {
            let mut invalid = error.clone();
            invalid["providerCode"] = json!(code);
            assert_eq!(
                response_error("collectObservation", &invalid).provider_code,
                None
            );
        }
    }

    #[test]
    fn runtime_timeouts_retry_collection_only_without_provider_retry_metadata() {
        let error = json!({"code":"request_timeout","message":"Executor read timed out"});
        assert_eq!(
            response_error("collectObservation", &error).retry_after_ms,
            Some(30_000)
        );
        for method in ["executeAction", "readSource", "initialize", "validate"] {
            assert_eq!(response_error(method, &error).retry_after_ms, None);
        }
    }

    #[test]
    fn connection_mcp_dependency_grants_are_exact_and_read_tools_come_from_the_host() {
        let host = json!({"dependencyReferences":[{"providerId":"@test/mail/inbox","alias":"mail","marketplaceId":"company","pluginId":"mail@company","readTools":[{"server":"mail","tool":"read"}]}]});
        let host = ConnectionHost::new(host);
        let source = json!({"marketplaceId":"company","pluginId":"mail@company"});
        let granted =
            find_declared_dependency(&host, "@test/mail/inbox", &source, Some("mail")).unwrap();
        assert_eq!(
            granted["readTools"],
            json!([{"server":"mail","tool":"read"}])
        );
        assert!(
            find_declared_dependency(&host, "@other/mail/inbox", &source, Some("mail")).is_err()
        );
        assert!(find_declared_dependency(
            &host,
            "@test/mail/inbox",
            &json!({"marketplaceId":"other","pluginId":"mail@company"}),
            Some("mail")
        )
        .is_err());
        assert!(
            find_declared_dependency(&host, "@test/mail/inbox", &json!({}), Some("mail")).is_err()
        );
        assert!(find_declared_dependency(&host, "@test/mail/inbox", &source, None).is_err());
        assert!(
            find_declared_dependency(&host, "@test/mail/inbox", &source, Some("unknown")).is_err()
        );
    }

    #[test]
    fn connection_dependency_alias_selects_its_own_read_contract_for_the_same_plugin() {
        let host = json!({"dependencyReferences":[
            {"providerId":"@test/mail/inbox","alias":"mail","marketplaceId":"company","pluginId":"mail@company","cliReadTools":{"operations":{"list":{}}}},
            {"providerId":"@test/mail/inbox","alias":"archive","marketplaceId":"company","pluginId":"mail@company","cliReadTools":{"operations":{"search":{}}}},
            {"providerId":"@test/mail/inbox","alias":"mail","marketplaceId":"company","pluginId":"mail@company","cliReadTools":{"operations":{"delete":{}}}}
        ]});
        let host = ConnectionHost::new(host);
        let source = json!({"marketplaceId":"company","pluginId":"mail@company"});
        let first =
            find_declared_dependency(&host, "@test/mail/inbox", &source, Some("mail")).unwrap();
        let second =
            find_declared_dependency(&host, "@test/mail/inbox", &source, Some("archive")).unwrap();
        assert!(first["cliReadTools"]["operations"].get("list").is_some());
        assert!(first["cliReadTools"]["operations"].get("search").is_none());
        assert!(first["cliReadTools"]["operations"].get("delete").is_none());
        assert!(second["cliReadTools"]["operations"].get("search").is_some());
        assert!(second["cliReadTools"]["operations"].get("list").is_none());
    }

    #[test]
    fn stand_in_connection_dependencies_block_only_exact_live_references() {
        let mut host = json!({"registeredAt":chrono::Utc::now().timestamp(),"dependencyReferences":[{"providerId":"@test/mail/inbox","pluginId":"mail@company"}]});
        let snapshot = ConnectionHost::new(host.clone());
        assert_eq!(
            assert_host_dependency_unused(&snapshot, "mail@company")
                .unwrap_err()
                .code,
            "connection_dependency_in_use"
        );
        assert!(assert_host_dependency_unused(&snapshot, "mail@other").is_ok());
        host["dependencyReferences"][0]["pluginId"] = json!("mail@wework-personal");
        let snapshot = ConnectionHost::new(host.clone());
        assert_eq!(
            assert_host_dependency_unused(&snapshot, "mail@wework-personal")
                .unwrap_err()
                .code,
            "connection_dependency_in_use"
        );
        assert!(assert_host_dependency_unused(&snapshot, "mail@company").is_ok());
        host["registeredAt"] = json!(chrono::Utc::now().timestamp() - 30);
        let snapshot = ConnectionHost::new(host);
        assert!(assert_host_dependency_unused(&snapshot, "mail@wework-personal").is_ok());
    }
}
