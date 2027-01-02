// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

use super::*;

pub struct AccountConnection {
    transport: Transport,
    capabilities: Value,
    methods: BTreeMap<String, Method>,
    status: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Method {
    id: String,
    name: String,
    #[serde(default = "agent", rename = "type")]
    kind: String,
    #[serde(flatten)]
    terminal: TerminalLogin,
}

#[derive(Default, Deserialize)]
pub struct TerminalLogin {
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
}

impl Method {
    fn summary(&self) -> Value {
        let args: Vec<_> = self
            .terminal
            .args
            .iter()
            .map(|arg| match arg.as_str() {
                "auth" | "login" | "sign-in" | "signin" | "--login" | "--auth"
                | "--device-code" | "--device-auth" | "--no-browser" => arg.as_str(),
                _ => "…",
            })
            .collect();
        json!({
            "id":self.id, "name":self.name, "type":self.kind,
            "args":args, "environment":self.terminal.env.keys().collect::<Vec<_>>()
        })
    }
}

fn agent() -> String {
    "agent".into()
}

pub(super) fn supports_terminal_login(launch: &Launch) -> bool {
    let (target, _) = wegent_subprocess::spawn_program_parts(&launch.program);
    let name = target
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let extension = target
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    launch.read_only.is_none()
        && !launch.gemini_proxy
        && !matches!(extension.as_str(), "bat" | "cmd" | "ps1")
        && !matches!(
            name.as_str(),
            "cmd" | "powershell" | "pwsh" | "sh" | "bash" | "zsh" | "fish" | "dash" | "ssh" | "env"
        )
}

impl Transport {
    pub(crate) fn update_auth_status(&mut self, params: Value) {
        self.signed_out = params["state"] == "unauthenticated";
    }
}

impl AcpSession {
    pub(crate) fn update_auth_status(&mut self, params: Value) {
        if self.agent_capabilities()["auth"]["status"].is_object() {
            self.transport.update_auth_status(params);
        }
    }
}

impl AccountConnection {
    pub async fn connect(launch: &Launch) -> Result<Self, AcpError> {
        let (transport, mut initialization) = initialize(launch).await?;
        let mut methods = BTreeMap::new();
        for raw in initialization["authMethods"]
            .as_array_mut()
            .into_iter()
            .flatten()
        {
            let Ok(mut method) = serde_json::from_value::<Method>(raw.take()) else {
                continue;
            };
            match method.kind.as_str() {
                "agent" => method.terminal = TerminalLogin::default(),
                "terminal" if supports_terminal_login(launch) && method.terminal.safe() => (),
                _ => continue,
            }
            if method.id.is_empty() || methods.insert(method.id.clone(), method).is_some() {
                return Err(AcpError::InvalidResponse(
                    "invalid authentication method ID",
                ));
            }
        }
        let mut connection = Self {
            transport,
            capabilities: initialization["agentCapabilities"]["auth"].clone(),
            methods,
            status: json!({"state":"unknown"}),
        };
        connection.refresh().await?;
        Ok(connection)
    }

    /// A successful interactive login is authoritative for agents without auth/status.
    pub async fn after_terminal_login(launch: &Launch) -> Result<Self, AcpError> {
        let mut connection = Self::connect(launch).await?;
        if !connection.supports("status") {
            connection.status = json!({"state":"authenticated"});
        }
        Ok(connection)
    }

    fn supports(&self, capability: &str) -> bool {
        self.capabilities[capability].is_object()
    }

    pub fn can_login(&self, method_id: &str) -> bool {
        self.methods.contains_key(method_id)
    }

    pub fn can_logout(&self) -> bool {
        self.supports("logout")
    }

    pub fn snapshot(&self) -> Value {
        let methods: Vec<_> = self.methods.values().map(Method::summary).collect();
        json!({"methods":methods,"logout":self.can_logout(),"status":self.status})
    }

    pub async fn refresh(&mut self) -> Result<(), AcpError> {
        if !self.supports("status") {
            return Ok(());
        }
        let response =
            complete_request(&mut self.transport, "auth/status", json!({}), |_| {}).await?;
        self.status = status(&response);
        Ok(())
    }

    async fn change(&mut self, method: &'static str, params: Value) -> Result<(), AcpError> {
        complete_request_with_timeout(
            &mut self.transport,
            method,
            params,
            |_| {},
            Duration::from_secs(300),
        )
        .await?;
        // The caller must revoke the old account's sessions before a follow-up
        // status request can block, fail, or be cancelled.
        self.status =
            json!({"state": if method=="logout" {"unauthenticated"} else {"authenticated"}});
        Ok(())
    }

    pub async fn logout(&mut self) -> Result<(), AcpError> {
        if !self.can_logout() {
            return Err(AcpError::InvalidResponse("unsupported logout"));
        }
        self.change("logout", json!({})).await
    }

    pub async fn login(&mut self, method_id: &str) -> Result<Option<&TerminalLogin>, AcpError> {
        if self
            .methods
            .get(method_id)
            .ok_or(AcpError::InvalidResponse("unknown authentication method"))?
            .kind
            == "terminal"
        {
            return Ok(Some(&self.methods[method_id].terminal));
        }
        self.change("authenticate", json!({"methodId":method_id}))
            .await?;
        Ok(None)
    }

    pub async fn read(&mut self) -> Result<Value, AcpError> {
        self.transport.read().await
    }

    pub async fn handle(&mut self, mut frame: Value) -> Result<bool, AcpError> {
        if frame["method"].is_string() && frame_is_request(&frame) {
            self.transport.reject(frame["id"].take(), -32601).await?;
        } else if frame["method"] == "auth/status_update" && self.supports("status") {
            let next = status(&frame["params"]);
            if next == self.status {
                return Ok(false);
            }
            self.status = next;
            return Ok(true);
        }
        Ok(false)
    }
}
fn status(input: &Value) -> Value {
    let state = input["state"]
        .as_str()
        .filter(|s| matches!(*s, "authenticated" | "unauthenticated" | "not_required"))
        .unwrap_or("unknown");
    let accounts: Vec<_> = input["accounts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|account| {
            Some(json!({"label":account["label"].as_str()?,"active":account["active"]==true}))
        })
        .collect();
    json!({"state":state,"accounts":accounts})
}

impl TerminalLogin {
    fn safe(&self) -> bool {
        host::valid_environment(
            self.env
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        ) && self.env.keys().all(|key| {
            let key = key.to_ascii_uppercase();
            !key.ends_with("_PROXY")
                && !key.starts_with("SSL_")
                && !key.starts_with("CURL_")
                && !key.starts_with("REQUESTS_CA_")
        }) && self.args.iter().all(|arg| !arg.contains('\0'))
    }

    pub fn process(
        &self,
        launch: &Launch,
    ) -> Result<(Vec<String>, BTreeMap<String, String>), AcpError> {
        if !supports_terminal_login(launch) || !self.safe() {
            return Err(AcpError::InvalidResponse("unsafe terminal launch"));
        }
        let mut command = transport::ordinary_command(launch);
        command.args(&self.args).envs(&self.env);
        let spec = command.as_std();
        let text = |v: &std::ffi::OsStr| {
            v.to_str()
                .map(str::to_owned)
                .ok_or(AcpError::InvalidResponse("invalid terminal command"))
        };
        let argv = std::iter::once(spec.get_program())
            .chain(spec.get_args())
            .map(text)
            .collect::<Result<_, _>>()?;
        let env = spec
            .get_envs()
            .filter_map(|(key, value)| value.map(|v| (key, v)))
            .map(|(k, v)| Ok::<_, AcpError>((text(k)?, text(v)?)))
            .collect::<Result<_, _>>()?;
        Ok((argv, env))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::PermissionsExt};

    #[tokio::test]
    async fn account_negotiates_methods_and_keeps_terminal_secrets_inside_the_executor() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("test-agent");
        fs::write(&path,r#"#!/bin/sh
expect(){
    IFS= read -r line || exit 1
    case "$line" in *"$1"*) ;; *) exit 2 ;; esac
}
expect '"method":"initialize"'
echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1,"agentCapabilities":{"auth":{"status":{},"logout":{}}},"authMethods":[{"id":"agent","name":"Browser"},{"id":"tty","name":"Terminal","type":"terminal","args":["login","private-flag"],"env":{"CHOICE":"private-value"}},{"id":"unsafe","name":"Unsafe","type":"terminal","env":{"PATH":"bad"}}]}}'
expect '"method":"auth/status"'
echo '{"jsonrpc":"2.0","id":1,"result":{"state":"_checking","accounts":[{"label":"sample","email":"private-email"}]}}'
echo '{"jsonrpc":"2.0","method":"auth/status_update","params":{"state":"unauthenticated"}}'
expect '"method":"authenticate"'
echo '{"jsonrpc":"2.0","id":"challenge","method":"elicitation/create","params":{"mode":"form","requestId":2,"message":"Continue?","requestedSchema":{"type":"object","properties":{"agree":{"type":"boolean"}},"required":["agree"]}}}'
expect '"action":"accept"'
echo '{"jsonrpc":"2.0","id":2,"result":{}}'
expect '"method":"auth/status"'
echo '{"jsonrpc":"2.0","id":3,"result":{"state":"authenticated"}}'
expect '"method":"logout"'
echo '{"jsonrpc":"2.0","id":4,"result":{}}'
expect '"method":"auth/status"'
echo '{"jsonrpc":"2.0","id":5,"result":{"state":"unauthenticated"}}'
"#).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        let mut launch = Launch::stdio(
            path.to_string_lossy().into_owned(),
            vec!["acp".into()],
            root.path().to_owned(),
        );
        launch.set_elicitation_handler(|_| async {
            json!({"action":"accept","content":{"agree":true}})
        });
        let mut account = AccountConnection::connect(&launch).await.unwrap();
        assert_eq!(account.snapshot()["status"]["state"], "unknown");
        assert!(!account.snapshot().to_string().contains("private-"));
        let update = account.read().await.unwrap();
        assert!(account.handle(update).await.unwrap());
        assert_eq!(account.snapshot()["status"]["state"], "unauthenticated");
        assert!(account.login("unsafe").await.is_err());
        let (argv, env) = account
            .login("tty")
            .await
            .unwrap()
            .unwrap()
            .process(&launch)
            .unwrap();
        assert_eq!(argv[1..], ["acp", "login", "private-flag"]);
        assert_eq!(env["CHOICE"], "private-value");
        assert!(account.login("agent").await.unwrap().is_none());
        account.refresh().await.unwrap();
        assert_eq!(account.snapshot()["status"]["state"], "authenticated");
        account.logout().await.unwrap();
        account.refresh().await.unwrap();
        assert_eq!(account.snapshot()["status"]["state"], "unauthenticated");
    }
}
