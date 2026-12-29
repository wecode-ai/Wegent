//! Fixed public adapter failures; raw callback text never crosses this boundary.
use super::super::AuthError;
use serde::Deserialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CredentialEffect {
    None,
    Unchanged,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct AdapterFailure {
    pub error: AuthError,
    pub credential_effect: CredentialEffect,
    pub stage: &'static str,
}

impl From<AuthError> for AdapterFailure {
    fn from(error: AuthError) -> Self {
        Self {
            error,
            credential_effect: CredentialEffect::Unknown,
            stage: "command",
        }
    }
}

impl AdapterFailure {
    pub(crate) fn before_provider(error: AuthError) -> Self {
        Self {
            credential_effect: CredentialEffect::None,
            ..error.into()
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublicFailure {
    status: String,
    code: String,
    stage: Option<String>,
    credential_effect: Option<String>,
}

pub(super) fn parse(bytes: &[u8]) -> Option<AdapterFailure> {
    // A business command may write output before its final SDK failure result.
    let bytes = bytes
        .trim_ascii_end()
        .rsplit(|byte| *byte == b'\n')
        .next()?;
    if bytes.len() > 4096 {
        return None;
    }
    let result: PublicFailure = serde_json::from_slice(bytes).ok()?;
    if result.status != "error" {
        return None;
    }
    // Only the SDK's exact business rejection can request a chat login. In
    // particular the adapter cannot supply a plugin, account or connector.
    let error = if result.code == super::super::broker::chat::AUTH_REQUIRED {
        if result.stage.as_deref() != Some("run")
            || result.credential_effect.as_deref() != Some("none")
        {
            return None;
        }
        AuthError(super::super::broker::chat::AUTH_REQUIRED)
    } else {
        public_code(&result.code)?
    };
    let stage = match result.stage.as_deref() {
        Some("source_probe") => "source_probe",
        Some("source_read") => "source_read",
        Some("source_validate") => "source_validate",
        Some("authorize") => "authorize",
        Some("browser_start") => "browser_start",
        Some("browser_callback") => "browser_callback",
        Some("account_verify") => "account_verify",
        Some("export") => "export",
        Some("detach") => "detach",
        Some("refresh") => "refresh",
        Some("revoke") => "revoke",
        Some("run") => "run",
        Some("health") => "health",
        Some("login") => "login",
        Some("logout") => "logout",
        _ => "command",
    };
    Some(AdapterFailure {
        error,
        stage,
        credential_effect: match result.credential_effect.as_deref() {
            Some("none") => CredentialEffect::None,
            Some("unchanged") => CredentialEffect::Unchanged,
            _ => CredentialEffect::Unknown,
        },
    })
}

pub(crate) fn public_code(value: &str) -> Option<AuthError> {
    const CODES: &[&str] = &[
        "plugin_auth_adapter_failed",
        "plugin_auth_source_missing",
        "plugin_auth_source_unavailable",
        "plugin_auth_source_busy",
        "plugin_auth_source_changed",
        "plugin_auth_source_detach_failed",
        "plugin_auth_oauth_source_unavailable",
        "plugin_auth_invalid_credential",
        "plugin_auth_invalid_output",
        "plugin_auth_invalid_local_configuration",
        "plugin_auth_health_failed",
        "plugin_auth_permission_denied",
        "plugin_auth_invalid_expiry",
        "plugin_auth_invalid_provider_response",
        "plugin_auth_account_mismatch",
        "plugin_auth_account_unverified",
        "plugin_auth_login_failed",
        "plugin_auth_provider_unavailable",
        "plugin_auth_reconnect_required",
        "plugin_auth_oauth_failed",
        "plugin_auth_user_cancelled",
        "plugin_auth_invalid_command",
        "plugin_auth_operation_unsupported",
        "plugin_auth_broker_unavailable",
        "plugin_auth_backend_unavailable",
        "plugin_auth_device_not_granted",
        "plugin_auth_refresh_in_progress",
    ];
    CODES
        .iter()
        .find(|code| **code == value)
        .map(|code| AuthError(code))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter_fixture() -> (tempfile::TempDir, super::super::super::NativeAdapter) {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join(".codex-plugin")).unwrap();
        let definition = serde_json::json!({"protocolVersion":1,"credentialType":"oauth2","adapter":"auth.sh","oauth2":["refresh"]});
        std::fs::write(
            root.path().join(".codex-plugin/plugin.json"),
            serde_json::json!({"connectors":[{"slug":"sample","accountAuth":definition}]})
                .to_string(),
        )
        .unwrap();
        std::fs::write(
            root.path().join("auth.sh"),
            "printf started > provider-started\nexit 97\n",
        )
        .unwrap();
        let adapter =
            super::super::super::NativeAdapter::load(root.path(), "sample", &definition).unwrap();
        (root, adapter)
    }

    #[tokio::test]
    async fn a_process_that_never_starts_cannot_consume_a_refresh_token() {
        let (root, adapter) = adapter_fixture();
        let failure = super::super::invoke_detailed(
            &adapter,
            &root.path().join("missing-interpreter"),
            &["refresh".into()],
            None,
            None,
            std::time::Duration::from_secs(1),
            super::super::InvocationPolicy {
                output_limit: super::super::MAX_STDOUT_BYTES,
                admit: &|| Ok(()),
            },
        )
        .await
        .err()
        .expect("the missing interpreter must not launch");
        assert_eq!(failure.error, AuthError("plugin_auth_launch_failed"));
        assert_eq!(failure.credential_effect, CredentialEffect::None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn admission_denial_never_launches_the_provider_or_marks_credentials_uncertain() {
        let (root, adapter) = adapter_fixture();
        for admitted in [false, true] {
            let failure = super::super::invoke_detailed(
                &adapter,
                std::path::Path::new("/bin/sh"),
                &["refresh".into()],
                None,
                None,
                std::time::Duration::from_secs(1),
                super::super::InvocationPolicy {
                    output_limit: super::super::MAX_STDOUT_BYTES,
                    admit: &|| {
                        if admitted {
                            Ok(())
                        } else {
                            Err(AuthError("plugin_auth_permission_denied"))
                        }
                    },
                },
            )
            .await
            .err()
            .expect("the provider must be denied or exit unsuccessfully");
            assert_eq!(root.path().join("provider-started").exists(), admitted);
            assert_eq!(
                failure.credential_effect,
                if admitted {
                    CredentialEffect::Unknown
                } else {
                    CredentialEffect::None
                }
            );
            if !admitted {
                assert_eq!(failure.error, AuthError("plugin_auth_permission_denied"));
            }
        }
    }

    #[test]
    fn accepts_fixed_failures_and_defaults_old_or_unknown_effects_to_unknown() {
        let login = br#"{"status":"error","code":"connector_auth_required","stage":"run","credentialEffect":"none"}"#;
        assert_eq!(
            parse(login).unwrap().error,
            AuthError("connector_auth_required")
        );
        assert!(parse(br#"{"status":"error","code":"connector_auth_required","stage":"run","credentialEffect":"none","connectorSlug":"other"}"#).is_none());
        assert!(parse(br#"{"status":"error","code":"connector_auth_required","stage":"refresh","credentialEffect":"none"}"#).is_none());
        let failure = parse(br#"{"status":"error","code":"plugin_auth_oauth_source_unavailable","stage":"export","credentialEffect":"none"}"#).unwrap();
        assert_eq!(failure.error.0, "plugin_auth_oauth_source_unavailable");
        assert_eq!(failure.credential_effect, CredentialEffect::None);
        let old = parse(br#"{"status":"error","code":"plugin_auth_adapter_failed"}"#).unwrap();
        assert_eq!(old.credential_effect, CredentialEffect::Unknown);
        let after_output = parse(
            br#"partial business output
{"status":"error","code":"plugin_auth_permission_denied","stage":"run"}
"#,
        )
        .unwrap();
        assert_eq!(
            after_output.error,
            AuthError("plugin_auth_permission_denied")
        );
        assert!(parse(br#"{"status":"error","code":"synthetic-private-secret"}"#).is_none());
        assert!(parse(br#"{"status":"error","code":"plugin_auth_adapter_failed","secret":"synthetic-private-secret"}"#).is_none());
    }
}
