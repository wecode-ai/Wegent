// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use crate::http_compat::FastApiError;
use brz_http_server::StatusCode;
use serde_json::{Value, json};
use url::Url;
use wegent_backend_config::{env_or_dotenv, optional_env_or_dotenv};

pub const DEFAULT_INSTALLER: &str = "https://raw.githubusercontent.com/wecode-ai/Wegent/main/executor/scripts/local_executor_install.sh";

pub trait Provider: Send + Sync {
    fn image(&self) -> Result<String, &'static str>;
    fn installer(&self) -> String;
    fn host_network(&self) -> bool {
        false
    }
    fn validate_decoded_urls(&self) -> bool {
        false
    }
}

pub struct DefaultProvider;

impl Provider for DefaultProvider {
    fn image(&self) -> Result<String, &'static str> {
        let image = std::env::var("REMOTE_DEVICE_DOCKER_IMAGE")
            .unwrap_or_else(|_| "ghcr.io/wecode-ai/wegent-device:latest".into());
        let image = image.trim();
        if image.is_empty() || image.starts_with('-') || invalid_char(image) {
            return Err("REMOTE_DEVICE_DOCKER_IMAGE must be a valid image reference");
        }
        Ok(image.into())
    }
    fn installer(&self) -> String {
        std::env::var("REMOTE_DEVICE_EXECUTOR_INSTALL_URL")
            .unwrap_or_else(|_| DEFAULT_INSTALLER.into())
    }
}

fn invalid_char(value: &str) -> bool {
    value.contains(['<', '>', '{', '}']) || value.contains(char::is_whitespace)
}

fn validate_url(value: &str, socket: bool, decode: bool) -> Result<&str, FastApiError> {
    let value = value.trim();
    let field = if socket { "socket_url" } else { "backend_url" };
    let error = |msg: &str| FastApiError::detail(StatusCode::BAD_REQUEST, format!("{field} {msg}"));
    if value.is_empty()
        || invalid_char(value)
        || (decode
            && value.contains('%')
            && url::form_urlencoded::parse(value.replace('+', "%2B").as_bytes())
                .any(|(k, v)| invalid_char(&k) || invalid_char(&v)))
    {
        return Err(error("must be a concrete URL, not a placeholder"));
    }
    let schemes = if socket {
        "http, https, ws, wss"
    } else {
        "http, https"
    };
    let absolute = || error(&format!("must be an absolute URL using {schemes}"));
    if !value.contains("://") {
        return Err(absolute());
    }
    let parsed = Url::parse(value).map_err(|e| match e {
        url::ParseError::EmptyHost => absolute(),
        _ => error("is not a valid URL"),
    })?;
    if parsed.host().is_none() || !schemes.split(", ").any(|s| s == parsed.scheme()) {
        return Err(absolute());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(error("must not contain user information"));
    }
    if parsed.query().is_some()
        || parsed.fragment().is_some()
        || !matches!(parsed.path(), "" | "/")
        || value.contains('\\')
    {
        return Err(error("must not contain a path, query, or fragment"));
    }
    Ok(value.trim_end_matches('/'))
}

fn quote(value: &str) -> String {
    if !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&c))
    {
        return value.into();
    }
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub(super) fn build(
    provider: &dyn Provider,
    container: &str,
    origin: &str,
    id: &str,
    name: &str,
    token: &str,
) -> Result<Value, FastApiError> {
    let image = provider
        .image()
        .map_err(|msg| FastApiError::detail(StatusCode::BAD_REQUEST, msg))?;
    let configured = std::env::var("REMOTE_DEVICE_BACKEND_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            std::env::var("WEGENT_BACKEND_PUBLIC_URL")
                .ok()
                .or_else(|| env_or_dotenv("WEGENT_BACKEND_PUBLIC_URL"))
                .unwrap_or_else(|| "http://localhost:8000".into())
        });
    let backend = if configured.trim().is_empty() {
        origin
    } else {
        configured.trim()
    };
    let backend = backend
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim_end_matches('/');
    let backend = validate_url(
        backend
            .strip_suffix("/api")
            .unwrap_or(backend)
            .trim_end_matches('/'),
        false,
        provider.validate_decoded_urls(),
    )?;
    let socket = optional_env_or_dotenv("WEGENT_SOCKET_URL");
    let socket = validate_url(
        socket.as_deref().unwrap_or(backend),
        true,
        provider.validate_decoded_urls(),
    )?;
    let mut env = vec![
        ("DEVICE_TYPE", "remote"),
        ("DEVICE_ID", id),
        ("DEVICE_NAME", name),
        ("EXECUTOR_MODE", "local"),
        ("DEVICE_CODE_SERVER_ENABLED", "true"),
        ("DEVICE_TERMINAL_ENABLED", "true"),
    ];
    let storage = [
        ("WEGENT_EXECUTOR_HOME_ID", id),
        ("WEGENT_WORKBENCH_HOME", "/home/wegent/.wegent/workbench"),
        ("WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED", "true"),
    ];
    let connection = [
        ("WEGENT_BACKEND_URL", backend),
        ("WEGENT_SOCKET_URL", socket),
        ("WEGENT_AUTH_TOKEN", token),
    ];
    if provider.host_network() {
        env.extend(connection);
        env.extend(storage);
        env.push(("DEVICE_SESSION_GATEWAY_HOST", "0.0.0.0"));
    } else {
        env.extend(storage);
        env.extend(connection);
    }
    let container = quote(container);
    let mut lines = vec![
        r#"DEVICE_SESSION_GATEWAY_PORT="${DEVICE_SESSION_GATEWAY_PORT:-17888}""#.into(),
        "docker run -d \\".into(),
        format!("  --name {container} \\"),
        "  --restart unless-stopped \\".into(),
    ];
    if provider.host_network() {
        lines.extend(["  --pull always \\".into(), "  --network host \\".into()]);
    } else if Url::parse(backend).is_ok_and(|u| u.host_str() == Some("host.docker.internal")) {
        lines.push("  --add-host host.docker.internal:host-gateway \\".into());
    }
    let mut exports = Vec::new();
    for &(k, v) in &env {
        let assignment = format!("{k}={}", quote(v));
        lines.push(format!("  -e {assignment} \\"));
        if !matches!(k, "WEGENT_EXECUTOR_HOME_ID" | "WEGENT_WORKBENCH_HOME") {
            exports.push(format!("export {assignment}"));
        }
    }
    lines.push(r#"  -e DEVICE_SESSION_GATEWAY_PORT="$DEVICE_SESSION_GATEWAY_PORT" \"#.into());
    if !provider.host_network() {
        lines.push(r#"  -p "$DEVICE_SESSION_GATEWAY_PORT:$DEVICE_SESSION_GATEWAY_PORT" \"#.into());
    }
    lines.push(format!(
        "  -v {container}-home:/home/wegent/.wecode/wegent-executor \\"
    ));
    lines.push(format!("  -v {container}-data:/home/wegent/.wegent \\"));
    lines.push(format!("  {}", quote(&image)));
    let command = lines.join("\n");
    let (prefix, suffix) = include_str!("process.sh")
        .trim_end()
        .split_once("__EXPORTS__")
        .expect("embedded executor script has an exports section");
    let process = format!(
        "{}{}{suffix}",
        prefix.replace("__INSTALL_URL__", &quote(provider.installer().trim())),
        exports.join("\n")
    );
    env.push(("DEVICE_SESSION_GATEWAY_PORT", "17888"));
    let env: serde_json::Map<String, Value> = env
        .into_iter()
        .map(|(k, v)| (k.to_owned(), Value::from(v)))
        .collect();
    Ok(
        json!({"device_id":id,"name":name,"image":image,"env":env,"command":command,"commands":[
            {"kind":"docker","label":"Docker","description":"Run a managed container with the executor and session gateway.","command":command},
            {"kind":"process","label":"Process","description":"Run an installed wegent-executor process directly on this machine.","command":process}
        ]}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origin_and_shell_validation() {
        assert_eq!(quote("a'b"), "'a'\"'\"'b'");
        assert!(validate_url("wss://example.org/", true, false).is_ok());
        for value in [
            "http://name@host",
            "https://host/path",
            "https://host?q",
            "http://%7Bhost%7D",
            "ws://host",
        ] {
            assert!(validate_url(value, false, true).is_err());
        }
    }
}
