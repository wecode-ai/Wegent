// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! ACP v1 client for Executor-owned Harness processes.

mod account;
mod children;
mod configuration;
pub use account::{AccountConnection, TerminalLogin};
pub use configuration::valid_config_value;
mod host;
pub use host::open_regular_attachment;
mod models;
mod modes;
mod prompt;
mod requests;
mod reverse;
use requests::complete_request_with_timeout;
mod sessions;
pub use sessions::{CatalogPage, SessionCatalog, SessionCommand};

mod providers;
pub use providers::{
    antigravity_model_matches_planner, antigravity_orchestrator_planner_key,
    is_antigravity_orchestrator_model_id, retain_available_antigravity_models, AntigravityLogin,
    ApprovalMetadata, ApprovalMode,
};
mod transport;

use std::{collections::BTreeMap, fs::File, io, path::PathBuf, sync::Arc, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::{
    sync::mpsc,
    time::{timeout_at, Instant},
};

use models::{config_options, Models};
pub use models::{SessionModel, SessionModelEffort, SessionModelFamily};
use modes::SessionModes;
use providers::SessionProfile;
use transport::Transport;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(35);

/// Device-owned executable configuration. Environment overrides must come from trusted settings.
pub struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    /// Host-owned ACP extensions for servers with out-of-session model catalogs.
    pub model_list_method: Option<&'static str>,
    pub client_meta: Option<Value>,
    profile: SessionProfile,
    gemini_proxy: bool,
    mcp_servers: Arc<Vec<ConfiguredMcpServer>>,
    system_prompt_append: Option<String>,
    read_only: Option<ReadOnlyProcess>,
    host_tools: bool,
    additional_directories: Arc<Vec<PathBuf>>,
    input_handler: Option<Arc<requests::Handler>>,
}

struct ReadOnlyProcess {
    private_state_root: PathBuf,
    workspace_directory: Arc<File>,
    profile: ReadOnlyProfile,
}

enum ReadOnlyProfile {
    Generic(BTreeMap<String, String>),
    OpenCode { executable: PathBuf },
}

impl Launch {
    pub fn stdio(program: String, args: Vec<String>, cwd: PathBuf) -> Self {
        Self {
            program,
            args,
            cwd,
            env: BTreeMap::new(),
            model_list_method: None,
            client_meta: None,
            profile: SessionProfile::Standard,
            gemini_proxy: false,
            mcp_servers: Arc::default(),
            system_prompt_append: None,
            read_only: None,
            host_tools: false,
            additional_directories: Arc::default(),
            input_handler: None,
        }
    }

    /// Only interactive turns with a trusted one-shot approval handler may opt in.
    pub fn enable_host_tools(&mut self) {
        self.host_tools = true;
    }

    /// Use the ordered, executor-owned workspace grant, never agent-reported roots.
    pub fn set_workspace_roots(&mut self, roots: &[String]) -> Result<(), AcpError> {
        let mut paths = Vec::new();
        let mut seen = std::collections::BTreeSet::new();
        for root in roots {
            let path = std::path::Path::new(root);
            if !path.is_absolute()
                || path
                    .components()
                    .any(|part| part == std::path::Component::ParentDir)
            {
                return Err(AcpError::InvalidResponse("invalid ACP workspace root"));
            }
            if path != self.cwd && seen.insert(path) {
                paths.push(path.to_owned());
            }
        }
        self.additional_directories = Arc::new(paths);
        Ok(())
    }

    fn allows_host_tools(&self) -> bool {
        self.host_tools && self.read_only.is_none()
    }

    /// Append session-level instructions when the ACP server advertises support.
    pub fn set_system_prompt_append(&mut self, prompt: impl Into<String>) {
        let prompt = prompt.into();
        self.system_prompt_append = (!prompt.trim().is_empty()).then_some(prompt);
    }

    /// Require an OS read-only process with private writable state and a pinned workspace.
    ///
    /// The caller must select a trusted canonical executable and provide only the
    /// environment values the provider needs in this mode. Ordinary launch
    /// environment overrides are unavailable to the protected process.
    pub fn protect_read_only(
        &mut self,
        private_state_root: PathBuf,
        workspace_directory: Arc<File>,
        trusted_env: BTreeMap<String, String>,
    ) {
        self.read_only = Some(ReadOnlyProcess {
            private_state_root,
            workspace_directory,
            profile: ReadOnlyProfile::Generic(trusted_env),
        });
    }

    /// Run the trusted OpenCode binary with an isolated host-owned configuration.
    ///
    /// Place the configuration in the private state's XDG configuration directory first.
    pub fn protected_opencode(
        program: PathBuf,
        cwd: PathBuf,
        private_state_root: PathBuf,
        workspace_directory: Arc<File>,
    ) -> io::Result<Self> {
        let executable = program.canonicalize()?;
        let mut launch = Self::stdio(String::new(), Vec::new(), cwd);
        launch.read_only = Some(ReadOnlyProcess {
            private_state_root,
            workspace_directory,
            profile: ReadOnlyProfile::OpenCode { executable },
        });
        Ok(launch)
    }

    pub fn add_mcp_server(&mut self, server: McpServer) {
        Arc::make_mut(&mut self.mcp_servers).push(ConfiguredMcpServer::Managed(server));
    }

    pub fn add_http_mcp_server(
        &mut self,
        name: impl Into<String>,
        url: String,
        headers: BTreeMap<String, String>,
    ) {
        Arc::make_mut(&mut self.mcp_servers).push(ConfiguredMcpServer::Http {
            name: name.into(),
            url,
            headers,
        });
    }

    pub fn add_sse_mcp_server(
        &mut self,
        name: String,
        url: String,
        headers: BTreeMap<String, String>,
    ) {
        Arc::make_mut(&mut self.mcp_servers).push(ConfiguredMcpServer::Sse { name, url, headers });
    }

    pub fn add_stdio_mcp_server(&mut self, name: impl Into<String>, server: StdioMcpServer) {
        Arc::make_mut(&mut self.mcp_servers).push(ConfiguredMcpServer::Stdio {
            name: name.into(),
            server,
        });
    }
}

#[derive(Clone, PartialEq)]
enum ConfiguredMcpServer {
    Managed(McpServer),
    Sse {
        name: String,
        url: String,
        headers: BTreeMap<String, String>,
    },
    Http {
        name: String,
        url: String,
        headers: BTreeMap<String, String>,
    },
    Stdio {
        name: String,
        server: StdioMcpServer,
    },
}

impl ConfiguredMcpServer {
    fn descriptor(
        &self,
        capabilities: &Value,
        protected_opencode: bool,
    ) -> Result<Value, AcpError> {
        let http = capabilities["http"] == true;
        match self {
            Self::Sse { name, url, headers }
                if capabilities["sse"] == true && !protected_opencode =>
            {
                Ok(remote_mcp_descriptor("sse", name, url, headers))
            }
            Self::Sse { .. } => Err(AcpError::InvalidResponse(
                "the configured MCP server requires ACP SSE support",
            )),
            Self::Managed(server) if http => Ok(remote_mcp_descriptor(
                "http",
                server.name,
                &server.url,
                &server.headers,
            )),
            Self::Managed(server) if !protected_opencode => {
                Ok(server.stdio.descriptor(server.name))
            }
            Self::Http { name, url, headers } if http => {
                Ok(remote_mcp_descriptor("http", name, url, headers))
            }
            Self::Stdio { name, server } if !protected_opencode => Ok(server.descriptor(name)),
            Self::Stdio { .. } => Err(AcpError::InvalidResponse(
                "protected OpenCode requires HTTP MCP transport",
            )),
            _ => Err(AcpError::InvalidResponse(
                "the configured MCP server requires ACP HTTP support",
            )),
        }
    }
}

fn remote_mcp_descriptor(
    transport: &str,
    name: &str,
    url: &str,
    headers: &BTreeMap<String, String>,
) -> Value {
    json!({
        "type": transport, "name": name, "url": url,
        "headers": named_values(headers),
    })
}

#[derive(Clone, PartialEq)]
pub struct McpServer {
    pub name: &'static str,
    pub url: String,
    pub headers: BTreeMap<String, String>,
    pub stdio: StdioMcpServer,
}

#[derive(Clone, PartialEq)]
pub struct StdioMcpServer {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

impl StdioMcpServer {
    fn descriptor(&self, name: &str) -> Value {
        json!({
            "name": name, "command": self.command, "args": self.args,
            "env": named_values(&self.env),
        })
    }
}

#[derive(Serialize)]
struct NamedValue<'a> {
    name: &'a str,
    value: &'a str,
}

fn named_values(values: &BTreeMap<String, String>) -> Vec<NamedValue<'_>> {
    values
        .iter()
        .map(|(name, value)| NamedValue { name, value })
        .collect()
}

#[derive(Debug, Error)]
pub enum AcpError {
    #[error("Could not launch the ACP executable: {0}")]
    Launch(io::Error),
    #[error("ACP transport failed: {0}")]
    Io(#[from] io::Error),
    #[error("Invalid ACP JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("ACP agent returned an invalid response: {0}")]
    InvalidResponse(&'static str),
    #[error("ACP agent rejected {method} (code {code})")]
    Rpc { method: &'static str, code: i64 },
    #[error("ACP session requires authentication")]
    AuthenticationRequired,
    #[error("Timed out {0}")]
    Timeout(&'static str),
    #[error("Unsupported ACP protocol version")]
    UnsupportedProtocol,
    #[error("This ACP agent cannot restore an existing session")]
    ResumeUnavailable,
    #[error("This ACP agent does not support session forks. Update the agent to use side chat.")]
    ForkUnavailable,
    #[error("The source conversation changed. Open a new side chat.")]
    ForkSourceChanged,
    #[error("The selected model was not advertised by the ACP session")]
    ModelUnavailable,
    #[error("The ACP connection is closed")]
    Closed,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

#[derive(Debug)]
pub enum Control {
    Approve { request_id: u64, option_id: String },
    Dismiss { request_id: u64 },
    Elicitation { request_id: u64, result: Value },
    Cancel,
}

#[derive(Debug)]
pub enum Event {
    PromptStage(PromptStage),
    Update(Value),
    Elicitation {
        request_id: u64,
        params: Value,
    },
    ElicitationComplete {
        elicitation_id: String,
    },
    Permission {
        host_request: bool,
        request_id: u64,
        tool_call: Value,
        options: Vec<PermissionOption>,
        approval_metadata: Option<ApprovalMetadata>,
    },
    InputSettled {
        request_id: u64,
    },
}

#[derive(Debug)]
pub enum PromptStage {
    Sent,
    FirstFrame,
    FirstAssistantText,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptOutcome {
    pub stop_reason: String,
}

pub struct AcpSession {
    transport: Transport,
    initialization: Value,
    metadata: Value,
    models: Models,
    modes: SessionModes,
    profile: SessionProfile,
    session_id: String,
    live_mcp: Option<Arc<Vec<ConfiguredMcpServer>>>,
    live_system_prompt_append: Option<String>,
    additional_directories: Arc<Vec<PathBuf>>,
    system_prompt_appended: bool,
    children: children::ChildSessions,
    ready: bool,
}

#[derive(Clone, Copy)]
pub enum SessionStart<'a> {
    New,
    Resume(&'a str),
    Fork {
        parent: &'a str,
        is_current: &'a (dyn Fn(&str) -> bool + Sync),
    },
}

impl AcpSession {
    fn reports_prompt_progress(&self) -> bool {
        self.profile.reports_prompt_progress()
    }

    pub async fn launch(
        launch: &Launch,
        resume_session_id: Option<&str>,
    ) -> Result<Self, AcpError> {
        Self::open(
            launch,
            resume_session_id.map_or(SessionStart::New, SessionStart::Resume),
        )
        .await
    }

    /// Only discovery needs the full account catalog. Opening a turn uses the
    /// session's native selector and the model pinned by the executor.
    pub async fn discover(launch: &Launch) -> Result<Self, AcpError> {
        let mut session = Self::open_session(launch, SessionStart::New, false).await?;
        if let Some(method) = launch
            .model_list_method
            .filter(|_| session.models().is_empty())
        {
            session
                .models
                .load_catalog(&mut session.transport, &session.initialization, method)
                .await?;
        }
        Ok(session)
    }

    pub async fn open(launch: &Launch, start: SessionStart<'_>) -> Result<Self, AcpError> {
        Self::open_session(launch, start, launch.allows_host_tools()).await
    }

    async fn open_session(
        launch: &Launch,
        start: SessionStart<'_>,
        interactive: bool,
    ) -> Result<Self, AcpError> {
        let host = if interactive {
            Some(host::Host::new(&launch.cwd, &launch.additional_directories).await?)
        } else {
            None
        };
        let (mut transport, initialization) = initialize_with_host(launch, interactive).await?;
        transport.host = host;
        if launch.gemini_proxy {
            providers::authenticate_gemini(&mut transport, &initialization).await?;
        }
        if launch
            .read_only
            .as_ref()
            .is_some_and(|state| matches!(state.profile, ReadOnlyProfile::OpenCode { .. }))
            && (initialization["agentInfo"]["name"] != "OpenCode"
                || initialization["agentInfo"]["version"] != "1.18.16")
        {
            return Err(AcpError::InvalidResponse(
                "protected execution requires the verified OpenCode 1.18.16 release",
            ));
        }
        let capabilities = &initialization["agentCapabilities"];

        let protected_opencode = matches!(
            launch
                .read_only
                .as_ref()
                .map(|protection| &protection.profile),
            Some(ReadOnlyProfile::OpenCode { .. })
        );
        let mcp_servers = launch
            .mcp_servers
            .iter()
            .map(|server| server.descriptor(&capabilities["mcpCapabilities"], protected_opencode))
            .collect::<Result<Vec<_>, _>>()?;
        let cwd = launch
            .cwd
            .to_str()
            .ok_or(AcpError::InvalidResponse("workspace path must be UTF-8"))?;
        let mut params = json!({"cwd": cwd, "mcpServers": mcp_servers});
        if !launch.additional_directories.is_empty()
            && capabilities["sessionCapabilities"]["additionalDirectories"].is_object()
            && !matches!(start, SessionStart::Fork { .. })
        {
            params["additionalDirectories"] = json!(launch.additional_directories.as_ref());
        }
        let supports_prompt_append = supports_system_prompt_append(capabilities);
        let system_prompt_appended = if supports_prompt_append {
            if let Some(append) = launch.system_prompt_append.as_deref() {
                if capabilities["sessionCapabilities"]["systemPrompt"].is_object() {
                    params["systemPrompt"] =
                        json!({"mode":"append","content":[{"type":"text","text":append}]});
                } else {
                    params["_meta"] = json!({
                        "antigravity": {
                            "systemPrompt": {
                                "append": append,
                            }
                        }
                    });
                }
                true
            } else {
                false
            }
        } else {
            false
        };
        let method = match start {
            SessionStart::New => "session/new",
            SessionStart::Resume(id) => {
                params["sessionId"] = json!(id);
                resume_method(capabilities).ok_or(AcpError::ResumeUnavailable)?
            }
            SessionStart::Fork { parent, is_current } => {
                if !capabilities["sessionCapabilities"]["fork"].is_object() {
                    return Err(AcpError::ForkUnavailable);
                }
                // Keychain access and ACP initialization may have suspended this operation.
                if !is_current(cwd) {
                    return Err(AcpError::ForkSourceChanged);
                }
                params["sessionId"] = json!(parent);
                "session/fork"
            }
        };
        let mut updates = Value::Null;
        let mut metadata = complete_request(&mut transport, method, params, |frame| {
            remember_setup_update(&mut updates, frame);
        })
        .await?;
        let returned = metadata.get("sessionId");
        let session_id = match start {
            SessionStart::Resume(expected) => {
                if returned.is_some_and(|actual| actual.as_str() != Some(expected)) {
                    return Err(AcpError::InvalidResponse(
                        "provider returned a different session ID",
                    ));
                }
                Some(expected)
            }
            SessionStart::Fork { parent, .. } => Some(
                returned
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty() && *id == id.trim() && *id != parent)
                    .ok_or(AcpError::InvalidResponse("invalid fork session ID"))?,
            ),
            SessionStart::New => returned.and_then(Value::as_str),
        }
        .filter(|value| !value.is_empty())
        .ok_or(AcpError::InvalidResponse("missing session ID"))?
        .to_owned();
        apply_setup_updates(&mut metadata, updates, &session_id);
        let models = launch.profile.models(&metadata);
        let modes = SessionModes::from_metadata(&metadata);
        Ok(Self {
            live_mcp: resume_method(capabilities)
                .is_none()
                .then(|| launch.mcp_servers.clone()),
            additional_directories: launch.additional_directories.clone(),
            live_system_prompt_append: supports_prompt_append
                .then(|| launch.system_prompt_append.clone())
                .flatten(),
            system_prompt_appended,
            transport,
            initialization,
            metadata,
            models,
            modes,
            profile: launch.profile,
            session_id,
            children: children::ChildSessions::default(),
            ready: true,
        })
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn initialization(&self) -> &Value {
        &self.initialization
    }

    pub fn agent_capabilities(&self) -> &Value {
        &self.initialization["agentCapabilities"]
    }

    /// A live process cannot replace or revoke any of its original MCP grants.
    pub fn can_reuse_for(&self, launch: &Launch) -> bool {
        self.additional_directories == launch.additional_directories
            && self.transport.is_open()
            && !self.transport.signed_out
            && self.transport.host.is_some() == launch.allows_host_tools()
            && self
                .transport
                .host
                .as_ref()
                .is_none_or(|h| h.cwd == launch.cwd)
            && self.live_mcp.as_ref() == Some(&launch.mcp_servers)
            && (!supports_system_prompt_append(self.agent_capabilities())
                || self.live_system_prompt_append == launch.system_prompt_append)
    }

    pub fn system_prompt_appended(&self) -> bool {
        self.system_prompt_appended
    }

    pub fn can_resume(&self) -> bool {
        resume_method(self.agent_capabilities()).is_some()
    }

    pub fn models(&self) -> &[SessionModel] {
        self.models.entries()
    }

    /// Native IDs that existing sessions can still select outside the model catalog.
    pub fn compatible_model_ids(&self) -> impl Iterator<Item = &str> {
        self.models.compatible_model_ids()
    }

    pub fn session_metadata(&self) -> &Value {
        &self.metadata
    }

    pub fn supports_auto_review(&self) -> bool {
        self.profile
            .supports_auto_review(self.agent_capabilities(), &self.modes)
    }

    /// Translate a Wework approval mode into the provider's native ACP session mode.
    pub async fn configure_approval_mode(&mut self, mode: ApprovalMode) -> Result<(), AcpError> {
        if !self.ready {
            return Err(AcpError::Closed);
        }
        let Some(target) =
            self.profile
                .approval_mode_id(mode, self.agent_capabilities(), &self.modes)
        else {
            return Ok(());
        };
        if self.modes.current_mode_id() == Some(target) {
            return Ok(());
        }
        let (method, params) = self.modes.select_request(target);
        let response = match self.config_request(method, params).await {
            Ok(response) => response,
            Err(error) => {
                self.close();
                return Err(error);
            }
        };
        if method == "session/set_config_option" {
            if let Some(options) = config_options(&response) {
                self.refresh_config_options_for_mode_change(options.clone(), target);
            } else {
                self.modes.set_config_current_mode(target);
            }
        } else {
            self.metadata["modes"]["currentModeId"] = json!(target);
            self.modes.set_current_mode(target);
        }
        Ok(())
    }

    pub async fn select_model(&mut self, model_id: &str) -> Result<(), AcpError> {
        self.apply_model(model_id, false).await
    }

    /// For an ID verified against this provider's account catalog. An explicit
    /// list of choices returned by the live session always takes precedence.
    pub async fn select_pinned_model(&mut self, model_id: &str) -> Result<(), AcpError> {
        self.apply_model(model_id, true).await
    }

    async fn apply_model(&mut self, model_id: &str, catalog_pin: bool) -> Result<(), AcpError> {
        if !self.ready {
            return Err(AcpError::Closed);
        }
        let selection = if catalog_pin && self.models().is_empty() {
            self.models.advertised.change_request(model_id)
        } else {
            self.models.select(model_id)?
        };
        let Some((method, params)) = selection else {
            return Ok(());
        };
        let result = self.config_request(method, params).await;
        match result {
            Ok(response) => {
                if method == "session/set_config_option" {
                    if let Some(options) = config_options(&response) {
                        self.refresh_config_options(options.clone());
                    } else {
                        self.models.set_current(model_id);
                    }
                } else {
                    self.metadata["models"]["currentModelId"] = json!(model_id);
                    self.models.set_current(model_id);
                }
                Ok(())
            }
            Err(error) => {
                self.close();
                Err(error)
            }
        }
    }

    pub async fn prompt(
        &mut self,
        content: Vec<Value>,
        controls: mpsc::Receiver<Control>,
        emit: impl FnMut(Event),
    ) -> Result<PromptOutcome, AcpError> {
        if !self.ready {
            return Err(AcpError::Closed);
        }
        self.ready = false;
        let result = prompt::run(self, content, controls, emit).await;
        if result.is_ok() {
            self.ready = true;
        } else {
            self.close();
        }
        result
    }

    pub fn close(&mut self) {
        self.ready = false;
        self.transport.close();
    }

    /// Let a resumable server flush its transcript before dropping its process.
    /// Context usage can arrive between the prompt response and the close receipt.
    pub async fn close_for_resume(
        &mut self,
        deadline: Instant,
        mut on_usage: impl FnMut(&Value),
    ) -> Result<(), AcpError> {
        if !self.can_resume()
            || !self.agent_capabilities()["sessionCapabilities"]["close"].is_object()
        {
            return Ok(());
        }
        let session_id = &self.session_id;
        let receipt = timeout_at(
            deadline,
            complete_request(
                &mut self.transport,
                "session/close",
                json!({"sessionId": session_id}),
                |params| {
                    if params["sessionId"] == *session_id
                        && params["update"]["sessionUpdate"] == "usage_update"
                    {
                        on_usage(&params["update"]);
                    }
                },
            ),
        )
        .await;
        self.close();
        receipt.map_err(|_| AcpError::Timeout("session/close"))??;
        Ok(())
    }

    fn refresh_config_options(&mut self, options: Value) {
        if let Some(metadata) = self.metadata.as_object_mut() {
            metadata.remove("config_options");
        }
        self.metadata["configOptions"] = options;
        self.models = self.profile.models(&self.metadata);
        self.modes.refresh_config(&self.metadata);
    }

    fn refresh_config_options_for_mode_change(&mut self, options: Value, target_mode: &str) {
        if let Some(metadata) = self.metadata.as_object_mut() {
            metadata.remove("config_options");
        }
        self.metadata["configOptions"] = options;
        self.models = self.profile.models(&self.metadata);
        self.modes
            .refresh_config_for_mode_change(&self.metadata, target_mode);
    }

    fn set_current_mode(&mut self, mode_id: &str) {
        self.metadata["modes"]["currentModeId"] = json!(mode_id);
        self.modes.set_current_mode(mode_id);
    }
}

fn supports_system_prompt_append(capabilities: &Value) -> bool {
    capabilities["sessionCapabilities"]["systemPrompt"].is_object()
        || capabilities
            .pointer("/_meta/antigravity/systemPrompt/append")
            .and_then(Value::as_bool)
            == Some(true)
}

fn resume_method(capabilities: &Value) -> Option<&'static str> {
    if capabilities["sessionCapabilities"]["resume"].is_object() {
        Some("session/resume")
    } else if capabilities["loadSession"] == true {
        Some("session/load")
    } else {
        None
    }
}

/// Initialize the device executable without creating a session.
pub async fn probe(launch: &Launch) -> Result<Value, AcpError> {
    let (_, initialization) = initialize(launch).await?;
    Ok(initialization)
}

async fn initialize(launch: &Launch) -> Result<(Transport, Value), AcpError> {
    initialize_with_host(launch, false).await
}

async fn initialize_with_host(
    launch: &Launch,
    interactive: bool,
) -> Result<(Transport, Value), AcpError> {
    if !launch.cwd.is_absolute() {
        return Err(AcpError::InvalidResponse("workspace path must be absolute"));
    }
    let mut transport = Transport::spawn(launch)?;
    let mut capabilities = json!({
        "fs":{"readTextFile":interactive,"writeTextFile":interactive},
        "terminal":interactive,
        "elicitation":{"form":{},"url":{}},
        "plan":{},
        "session":{"compaction": {}, "notices": {}, "configOptions":{"boolean":{}}},
        "subagents":{}
    });
    if account::supports_terminal_login(launch) {
        capabilities["auth"] = json!({"terminal":true});
    }
    if let Some(metadata) = &launch.client_meta {
        capabilities["_meta"] = metadata.clone();
    }
    let result = complete_request(
        &mut transport,
        "initialize",
        json!({
            "protocolVersion":1,
            "clientInfo":{"name":"wework","title":"Wework","version":env!("CARGO_PKG_VERSION")},
            "clientCapabilities":capabilities
        }),
        |_| {},
    )
    .await?;
    if result["protocolVersion"].as_u64() != Some(1) {
        return Err(AcpError::UnsupportedProtocol);
    }
    Ok((transport, result))
}

async fn complete_request(
    transport: &mut Transport,
    method: &'static str,
    params: Value,
    on_update: impl FnMut(Value),
) -> Result<Value, AcpError> {
    complete_request_with_timeout(transport, method, params, on_update, STARTUP_TIMEOUT).await
}

fn frame_is_request(frame: &Value) -> bool {
    frame["id"].is_number() || frame["id"].is_string()
}

fn response(method: &'static str, mut frame: Value) -> Result<Value, AcpError> {
    if let Some(code) = frame["error"]["code"].as_i64() {
        if matches!(
            method,
            "session/new" | "session/resume" | "session/load" | "session/fork"
        ) && code == -32000
            && frame["error"]["message"].as_str() == Some("Authentication required")
        {
            return Err(AcpError::AuthenticationRequired);
        }
        return Err(AcpError::Rpc { method, code });
    }
    frame
        .as_object_mut()
        .and_then(|frame| frame.remove("result"))
        .ok_or(AcpError::InvalidResponse("missing result"))
}

fn remember_setup_update(updates: &mut Value, mut params: Value) {
    let Some(session_id) = params["sessionId"].as_str().map(str::to_owned) else {
        return;
    };
    if !updates.is_null() && updates["sessionId"] != session_id {
        return;
    }
    match params["update"]["sessionUpdate"].as_str() {
        Some("config_option_update") => {
            updates["sessionId"] = json!(session_id);
            if let Some(options) = config_options(&params["update"]) {
                updates["configOptions"] = options.clone();
            }
        }
        Some("available_commands_update") => {
            updates["sessionId"] = json!(session_id);
            updates["availableCommands"] = params["update"]["availableCommands"].take();
        }
        Some("session_info_update") => {
            updates["sessionId"] = json!(session_id);
            children::patch_info(updates, &params["update"]);
        }
        Some("current_mode_update") => {
            if let Some(mode_id) = params["update"]["currentModeId"].as_str() {
                updates["sessionId"] = json!(session_id);
                updates["currentModeId"] = json!(mode_id);
            }
        }
        _ => {}
    }
}

fn apply_setup_updates(metadata: &mut Value, mut updates: Value, session_id: &str) {
    if updates["sessionId"] != session_id {
        return;
    }
    for key in ["configOptions", "availableCommands", "sessionInfo"] {
        let missing = if key == "configOptions" {
            config_options(metadata)
                .is_none_or(|options| options.as_array().is_some_and(Vec::is_empty))
        } else {
            metadata[key].is_null()
        };
        if !updates[key].is_null() && missing {
            metadata[key] = updates[key].take();
        }
    }
    if let Some(mode_id) = updates["currentModeId"].as_str() {
        if metadata["modes"]["currentModeId"].is_null() {
            metadata["modes"]["currentModeId"] = json!(mode_id);
        }
    }
}

#[cfg(all(test, unix))]
mod tests;
