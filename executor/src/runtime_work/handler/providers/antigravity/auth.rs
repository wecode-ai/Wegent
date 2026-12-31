// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use std::{sync::LazyLock, time::Duration};

use tokio::sync::oneshot;
use url::Url;
use wegent_acp_harness::AntigravityLogin;

use crate::runtime_work::handler::acp_providers::{
    antigravity_profile_root, discover, provider_generation, AcpProvider, Discovery, ANTIGRAVITY_ID,
};
use crate::runtime_work::handler::*;

const FLOW_TIMEOUT: Duration = Duration::from_secs(300);
const AUTHORIZATION_HOST: &str = "accounts.google.com";
const AUTHORIZATION_PATH: &str = "/o/oauth2/auth";
const CALLBACK_URL: &str = "https://antigravity.google/oauth-callback";
const URL_MAX_LEN: usize = 8192;

static AUTH_FLOW: LazyLock<Mutex<Option<AuthFlow>>> = LazyLock::new(|| Mutex::new(None));

#[derive(Clone, Copy, PartialEq, Eq)]
enum Status {
    Starting,
    AwaitingCode,
    Verifying,
    SignedIn,
    Failed,
    Cancelled,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::AwaitingCode => "awaiting_code",
            Self::Verifying => "verifying",
            Self::SignedIn => "signed_in",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

struct Authorization {
    url: Url,
    state: String,
}

struct AuthFlow {
    id: String,
    status: Status,
    authorization: Option<Authorization>,
    code: Option<oneshot::Sender<String>>,
    cancel: Option<oneshot::Sender<()>>,
    error: Option<&'static str>,
}

impl AuthFlow {
    fn snapshot(&self) -> Value {
        let mut snapshot = json!({"flowId":self.id, "status":self.status.as_str()});
        if let Some(link) = &self.authorization {
            snapshot["authorizationUrl"] = json!(link.url.as_str());
        }
        if let Some(error) = self.error {
            snapshot["error"] = json!(error);
        }
        snapshot
    }

    fn finish(&mut self, status: Status, error: Option<&'static str>) {
        self.status = status;
        self.error = error;
        self.authorization = None;
        self.code = None;
        self.cancel = None;
    }
}

impl RuntimeWorkRpcHandler {
    fn start_antigravity_auth(&self, payload: Value) -> Result<Value, AppIpcError> {
        let mut provider = AcpProvider::antigravity();
        if let Some(executable) = payload.get("executable") {
            let executable = executable
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty() && !value.contains('\0'))
                .ok_or_else(|| {
                    AppIpcError::new("bad_request", "Antigravity executable is required")
                })?;
            provider.executable = executable.to_owned();
        } else if let Ok(saved) = self.resolve_acp_provider(ANTIGRAVITY_ID) {
            provider.executable = saved.executable;
        }
        let mut registry = lock_flow();
        if registry.as_ref().is_some_and(|flow| flow.cancel.is_some()) {
            return Err(AppIpcError::new(
                "auth_busy",
                "Antigravity sign-in is already in progress",
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (code, response) = oneshot::channel();
        let (cancel, cancellation) = oneshot::channel();
        let flow = AuthFlow {
            id: id.clone(),
            status: Status::Starting,
            authorization: None,
            code: Some(code),
            cancel: Some(cancel),
            error: None,
        };
        let snapshot = flow.snapshot();
        *registry = Some(flow);
        tokio::spawn(run_flow(self.clone(), id, provider, response, cancellation));
        Ok(snapshot)
    }

    fn antigravity_auth_status(&self, payload: Value) -> Result<Value, AppIpcError> {
        Ok(required_flow(&mut lock_flow(), &payload)?.snapshot())
    }

    fn complete_antigravity_auth(&self, payload: Value) -> Result<Value, AppIpcError> {
        let mut registry = lock_flow();
        let flow = required_flow(&mut registry, &payload)?;
        let authorization = flow.authorization.as_ref().ok_or_else(flow_error)?;
        let code = payload["code"]
            .as_str()
            .and_then(|code| login_response(authorization, code))
            .ok_or_else(|| {
                AppIpcError::new(
                    "invalid_auth_code",
                    "Enter the code on the Antigravity page",
                )
            })?;
        let sender = flow.code.take().ok_or_else(flow_error)?;
        sender.send(code).map_err(|_| flow_error())?;
        flow.authorization = None;
        flow.status = Status::Verifying;
        Ok(flow.snapshot())
    }

    fn cancel_antigravity_auth(&self, payload: Value) -> Result<Value, AppIpcError> {
        let mut registry = lock_flow();
        let flow = required_flow(&mut registry, &payload)?;
        if let Some(cancel) = flow.cancel.take() {
            let _ = cancel.send(());
            flow.finish(Status::Cancelled, None);
        }
        Ok(flow.snapshot())
    }
}

fn lock_flow() -> std::sync::MutexGuard<'static, Option<AuthFlow>> {
    AUTH_FLOW
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn required_flow<'a>(
    registry: &'a mut Option<AuthFlow>,
    payload: &Value,
) -> Result<&'a mut AuthFlow, AppIpcError> {
    let id = payload["flowId"].as_str().ok_or_else(flow_error)?;
    registry
        .as_mut()
        .filter(|flow| flow.id == id)
        .ok_or_else(flow_error)
}

fn flow_error() -> AppIpcError {
    AppIpcError::new(
        "invalid_auth_flow",
        "This Antigravity sign-in is no longer active",
    )
}

async fn run_flow(
    handler: RuntimeWorkRpcHandler,
    id: String,
    mut provider: AcpProvider,
    response: oneshot::Receiver<String>,
    mut cancellation: oneshot::Receiver<()>,
) {
    let result = tokio::select! {
        biased;
        _ = &mut cancellation => return,
        result = tokio::time::timeout(FLOW_TIMEOUT, authenticate(&id, &mut provider, response)) =>
            result.unwrap_or(Err("connection_timed_out")),
    };
    let mut registry = lock_flow();
    let Some(flow) = registry
        .as_mut()
        .filter(|flow| flow.id == id && flow.cancel.is_some())
    else {
        return;
    };
    match result {
        Ok((discovery, previous, profile)) => {
            if handler
                .persist_acp_provider(&provider, &discovery, previous.as_deref())
                .is_ok()
            {
                let _profile_path = profile.keep();
                flow.finish(Status::SignedIn, None);
            } else {
                flow.finish(Status::Failed, Some("configuration_changed"));
            }
        }
        Err(error) => flow.finish(Status::Failed, Some(error)),
    }
}

async fn authenticate(
    id: &str,
    provider: &mut AcpProvider,
    response: oneshot::Receiver<String>,
) -> Result<(Discovery, Option<String>, tempfile::TempDir), &'static str> {
    let previous = provider_generation(ANTIGRAVITY_ID).map_err(|_| "configuration_changed")?;
    let root = antigravity_profile_root();
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|_| "connection_failed")?;
    let profile = tempfile::Builder::new()
        .prefix("profile-")
        .tempdir_in(root)
        .map_err(|_| "connection_failed")?;
    provider.profile_directory = profile
        .path()
        .file_name()
        .and_then(|part| part.to_str())
        .map(str::to_owned);
    let workspace = tempfile::tempdir().map_err(|_| "connection_failed")?;
    // Use the same installation for login and discovery without pinning the saved command.
    let candidate = provider.clone();
    let cwd = workspace.path().to_owned();
    let launch = tokio::task::spawn_blocking(move || candidate.launch(cwd))
        .await
        .map_err(|_| "connection_failed")?
        .map_err(|_| "connection_failed")?;
    let program = launch.program.clone();
    let mut login = AntigravityLogin::spawn(launch).map_err(|_| "connection_failed")?;
    let authorization = receive_authorization(&mut login).await?;
    {
        let mut registry = lock_flow();
        let flow = registry
            .as_mut()
            .filter(|flow| flow.id == id && flow.cancel.is_some())
            .ok_or("sign_in_failed")?;
        flow.authorization = Some(authorization);
        flow.status = Status::AwaitingCode;
    }
    let code = response.await.map_err(|_| "sign_in_failed")?;
    let signed_in = login
        .submit_code(&code)
        .await
        .map_err(|_| "sign_in_failed")?;
    if !signed_in {
        return Err("sign_in_failed");
    }
    let discovery = discover(&super::launch(
        &program,
        provider.profile_directory.as_deref(),
        workspace.path().to_owned(),
    ))
    .await;
    if let Some(error) = discovery.error.as_deref() {
        return Err(if error == "connection_timed_out" {
            "connection_timed_out"
        } else {
            "sign_in_failed"
        });
    }
    Ok((discovery, previous, profile))
}

async fn receive_authorization(
    login: &mut AntigravityLogin,
) -> Result<Authorization, &'static str> {
    while let Some(line) = login.next_line().await.map_err(|_| "sign_in_failed")? {
        let text = line.trim();
        if text.starts_with("https://") || text.starts_with("http://") {
            return parse_authorization(text).ok_or("invalid_authorization_url");
        }
    }
    Err("sign_in_failed")
}

fn parse_authorization(text: &str) -> Option<Authorization> {
    if text.len() > URL_MAX_LEN || text.chars().any(char::is_whitespace) {
        return None;
    }
    let url = Url::parse(text).ok()?;
    if !official_https(&url, AUTHORIZATION_HOST, AUTHORIZATION_PATH) {
        return None;
    }
    let state = one_parameter(&url, "state")?;
    if state.len() > 512 || one_parameter(&url, "redirect_uri")? != CALLBACK_URL {
        return None;
    }
    Some(Authorization { url, state })
}

fn login_response(authorization: &Authorization, text: &str) -> Option<String> {
    let text = text.trim();
    if !text.is_empty()
        && text.len() <= 2048
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_./~-".contains(&byte))
    {
        return Some(text.to_owned());
    }
    if text.len() > URL_MAX_LEN || text.chars().any(char::is_whitespace) {
        return None;
    }
    let url = Url::parse(text).ok()?;
    if !official_https(&url, "antigravity.google", "/oauth-callback")
        || one_parameter(&url, "state")? != authorization.state
    {
        return None;
    }
    one_parameter(&url, "code")?;
    Some(url.as_str().to_owned())
}

fn official_https(url: &Url, host: &str, path: &str) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(host)
        && url.path() == path
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none()
}

fn one_parameter(url: &Url, name: &str) -> Option<String> {
    let mut values = url
        .query_pairs()
        .filter(|(key, _)| key == name)
        .map(|(_, value)| value);
    let value = values.next().filter(|value| !value.is_empty())?;
    values.next().is_none().then(|| value.into_owned())
}

impl RuntimeWorkRpcHandler {
    pub(in crate::runtime_work::handler) async fn provider_account_rpc(
        &self,
        method: &str,
        payload: Value,
    ) -> Result<Value, AppIpcError> {
        match method {
            "runtime.runner.acp_provider.auth.start" => self.start_antigravity_auth(payload),
            "runtime.runner.acp_provider.auth.verify_account" => {
                self.check_antigravity_account().await
            }
            "runtime.runner.acp_provider.auth.status" => self.antigravity_auth_status(payload),
            "runtime.runner.acp_provider.auth.complete" => self.complete_antigravity_auth(payload),
            "runtime.runner.acp_provider.auth.cancel" => self.cancel_antigravity_auth(payload),
            "runtime.runner.acp_provider.usage" => self.antigravity_usage_rpc(payload).await,
            _ => Err(AppIpcError::new(
                "unsupported_method",
                format!("Unsupported runtime RPC method: {method}"),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_link() -> &'static str {
        "https://accounts.google.com/o/oauth2/auth?state=synthetic&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback"
    }

    #[test]
    fn browser_link_requires_the_official_oauth_host_and_redirect() {
        assert!(parse_authorization(valid_link()).is_some());
        for link in [
            valid_link().replace("https:", "http:"),
            valid_link().replace("accounts.google.com", "accounts.google.com.example"),
            valid_link().replace("/o/oauth2/auth", "/o/oauth2/v2/auth"),
            valid_link().replace("/o/oauth2/auth", "/other"),
            valid_link().replace("antigravity.google", "other.example"),
            format!("{}&state=duplicate", valid_link()),
        ] {
            assert!(parse_authorization(&link).is_none());
        }
    }

    #[test]
    fn submitted_callback_matches_the_live_flow() {
        let authorization = parse_authorization(valid_link()).unwrap();
        assert_eq!(
            login_response(&authorization, "4/synthetic-code").as_deref(),
            Some("4/synthetic-code")
        );
        assert!(login_response(
            &authorization,
            "https://antigravity.google/oauth-callback?state=synthetic&code=4%2Ftest"
        )
        .is_some());
        assert!(login_response(
            &authorization,
            "https://antigravity.google/oauth-callback?state=stale&code=4%2Ftest"
        )
        .is_none());
        assert!(login_response(&authorization, "synthetic\nother-command").is_none());
    }
}
