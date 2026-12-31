// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

use super::*;
use crate::runtime_work::handler::acp_providers::{AcpProvider, Discovery};

#[test]
fn parses_grouped_antigravity_usage_json_and_rfc3339_reset_times() {
    let raw = r#"{
        "status": "SUCCESS",
        "command": {
            "name": "usage",
            "data": {
                "groups": [
                    {
                        "name": "Gemini Models",
                        "buckets": [
                            {
                                "id": "gemini-weekly",
                                "name": "Weekly Limit Remaining",
                                "window": "weekly",
                                "remaining_fraction": 0.8584,
                                "reset_time": "2026-12-19T21:59:31Z"
                            },
                            {
                                "id": "gemini-5h",
                                "name": "Five Hour Limit Remaining",
                                "window": "5h",
                                "remaining_fraction": 1.2,
                                "reset_time": "2026-12-14T07:30:21Z"
                            }
                        ]
                    },
                    {
                        "name": "Claude and GPT models",
                        "buckets": [
                            {
                                "id": "3p-weekly",
                                "name": "Weekly Limit Remaining",
                                "window": "weekly",
                                "remaining_fraction": 1
                            },
                            {
                                "id": "3p-5h",
                                "name": "Five Hour Limit Remaining",
                                "window": "5h",
                                "remaining_fraction": -0.1
                            }
                        ]
                    }
                ]
            }
        }
    }"#;

    let parsed = parse_usage_output(raw).expect("valid usage JSON");
    let groups = parsed["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 2);
    assert_eq!(groups[0]["name"], "Gemini Models");
    assert_eq!(groups[0]["buckets"][0]["window"], "weekly");
    assert_eq!(groups[0]["buckets"][0]["resetsAt"], 1_797_717_571);
    assert_eq!(groups[0]["buckets"][1]["remainingFraction"], 1.0);
    assert_eq!(groups[1]["name"], "Claude and GPT models");
    assert_eq!(groups[1]["buckets"][1]["remainingFraction"], 0.0);
    assert!(groups[1]["buckets"][0]["resetsAt"].is_null());
}

#[cfg(unix)]
#[test]
fn stages_isolated_profile_coalesces_concurrent_reads_and_drains_large_stderr() {
    use std::os::unix::fs::PermissionsExt;

    crate::test_env::run_with_executor_home(async {
        let cli_dir = tempfile::tempdir().unwrap();
        let invocations = cli_dir.path().join("invocations.log");
        let cli = cli_dir.path().join("fake-agy");
        fs::write(
            &cli,
            format!(
                r#"#!/bin/sh
if [ "$1" != "usage" ] || [ "$2" != "--json" ]; then
  exit 2
fi
if [ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" != "1" ] || [ "$XDG_CONFIG_HOME" != "$HOME/.config" ] || [ "$XDG_DATA_HOME" != "$HOME/.local/share" ] || [ "$XDG_CACHE_HOME" != "$HOME/.cache" ]; then
  echo "Error: Isolation env mismatch" >&2
  exit 4
fi
printf 'x\n' >> '{}'
sleep 0.15
token_file="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
if [ ! -f "$token_file" ]; then
  token_file="$HOME/.gemini/antigravity-cli/authstore.enc"
fi
if [ ! -f "$token_file" ]; then
  echo "Error: Please sign in to view account usage." >&2
  exit 1
fi
if [ -e "$HOME/.gemini/antigravity-cli/escaped.txt" ] || [ -e "$HOME/.gemini/antigravity-cli/conversation_summaries.db" ] || [ -e "$HOME/.gemini/antigravity-cli/unlisted.txt" ]; then
  echo "Error: Unexpected non-allowlisted file staged" >&2
  exit 3
fi
# Emit >64 KiB on stderr to verify pipe draining never deadlocks child exit.
dd if=/dev/zero bs=1024 count=96 2>/dev/null | tr '\0' 'w' >&2
token_marker=$(cat "$token_file")
printf '{{"status":"SUCCESS","command":{{"name":"usage","data":{{"groups":[{{"name":"%s","buckets":[{{"id":"g-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.64,"reset_time":"2026-12-14T07:30:21Z"}}]}}]}}}}}}\n' "$token_marker"
"#,
                invocations.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();

        let handler = RuntimeWorkRpcHandler::new("mac", "unused");
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": false, "scope": null})
        );
        assert_eq!(
            handler.read_antigravity_usage(true).await.unwrap_err().code,
            "provider_unavailable"
        );

        let profile_root = antigravity_profile_root();
        let profile_app_dir = profile_root.join("profile-quota/antigravity-acp");
        fs::create_dir_all(&profile_app_dir).unwrap();
        fs::write(profile_app_dir.join("authstore.enc"), "Gemini Models").unwrap();
        fs::write(profile_app_dir.join("conversation_summaries.db"), "sqlite").unwrap();
        fs::write(profile_app_dir.join("unlisted.txt"), "extra").unwrap();
        let outside = cli_dir.path().join("outside-secret.txt");
        fs::write(&outside, "secret").unwrap();
        std::os::unix::fs::symlink(&outside, profile_app_dir.join("escaped.txt")).unwrap();

        let mut provider = AcpProvider::antigravity();
        provider.executable = cli.to_string_lossy().into_owned();
        provider.profile_directory = Some("profile-quota".into());

        handler
            .persist_acp_provider(&provider, &Discovery::authentication_required(), None)
            .unwrap();
        let generation =
            crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                .unwrap();
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": false, "scope": null})
        );
        assert_eq!(
            handler.read_antigravity_usage(true).await.unwrap_err().code,
            "authentication_required"
        );

        handler
            .persist_acp_provider(
                &provider,
                &Discovery::available_for_test(),
                generation.as_deref(),
            )
            .unwrap();
        let active_generation =
            crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                .unwrap()
                .unwrap();
        let expected_scope = provider_scope(&provider.revision(), &active_generation);
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": true, "scope": expected_scope})
        );

        // Availability checks must rely on the indexed `provider_models` table without
        // reading or parsing `providers.snapshot`.
        {
            let db = Connection::open(provider_db_path()).unwrap();
            db.execute(
                "UPDATE providers SET snapshot = 'not-valid-json' WHERE id = ?1",
                [ANTIGRAVITY_ID],
            )
            .unwrap();
        }
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": true, "scope": expected_scope})
        );

        let (first, second, third) = tokio::join!(
            handler.antigravity_usage_rpc(json!({"readOnly": true})),
            handler.read_antigravity_usage(true),
            handler.read_antigravity_usage(true),
        );
        let usage = first.unwrap();
        assert_eq!(usage, second.unwrap());
        assert_eq!(usage, third.unwrap());
        assert_eq!(usage["scope"], expected_scope);
        assert_eq!(usage["groups"][0]["name"], "Gemini Models");
        assert_eq!(usage["groups"][0]["buckets"][0]["remainingFraction"], 0.64);
        let spawn_count = fs::read_to_string(&invocations).unwrap().lines().count();
        assert_eq!(
            spawn_count, 1,
            "Concurrent usage reads must coalesce into one CLI execution"
        );

        // A slow read from Account A finishing after switching to Account B must neither
        // return Account A's quota nor overwrite Account B's auth state.
        let profile_b_app_dir = profile_root.join("profile-b/antigravity-acp");
        fs::create_dir_all(&profile_b_app_dir).unwrap();
        fs::write(profile_b_app_dir.join("authstore.enc"), "Account B Models").unwrap();
        let mut provider_b = provider.clone();
        provider_b.profile_directory = Some("profile-b".into());

        // 1) Stale Account A Ok finishing after switching to Account B -> configuration_changed
        let slow_ok_handler = handler.clone();
        let slow_ok_task =
            tokio::spawn(async move { slow_ok_handler.read_antigravity_usage(true).await });
        tokio::time::sleep(Duration::from_millis(40)).await;
        handler
            .persist_acp_provider(
                &provider_b,
                &Discovery::available_for_test(),
                Some(active_generation.as_str()),
            )
            .unwrap();
        let gen_b =
            crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                .unwrap()
                .unwrap();
        let scope_b = provider_scope(&provider_b.revision(), &gen_b);
        assert_eq!(
            slow_ok_task.await.unwrap().unwrap_err().code,
            "configuration_changed"
        );
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": true, "scope": scope_b})
        );

        // 2) Stale Account B authentication_required finishing after switching to Account C
        // must leave Account C available.
        let profile_c_app_dir = profile_root.join("profile-c/antigravity-acp");
        fs::create_dir_all(&profile_c_app_dir).unwrap();
        fs::write(profile_c_app_dir.join("authstore.enc"), "Account C Models").unwrap();
        let mut provider_c = provider.clone();
        provider_c.profile_directory = Some("profile-c".into());

        fs::remove_file(profile_b_app_dir.join("authstore.enc")).unwrap();
        let slow_auth_fail_handler = handler.clone();
        let slow_auth_fail_task =
            tokio::spawn(async move { slow_auth_fail_handler.read_antigravity_usage(true).await });
        tokio::time::sleep(Duration::from_millis(40)).await;
        handler
            .persist_acp_provider(
                &provider_c,
                &Discovery::available_for_test(),
                Some(gen_b.as_str()),
            )
            .unwrap();
        let gen_c =
            crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                .unwrap()
                .unwrap();
        let scope_c = provider_scope(&provider_c.revision(), &gen_c);
        assert_eq!(
            slow_auth_fail_task.await.unwrap().unwrap_err().code,
            "authentication_required"
        );
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": true, "scope": scope_c})
        );

        // Oversized or symlinked credential files must fail with usage_unavailable without
        // misclassifying the healthy account as authentication_required or clearing its models.
        let oversized_token = vec![b'a'; (STATE_FILE_LIMIT + 1) as usize];
        fs::write(profile_c_app_dir.join("authstore.enc"), oversized_token).unwrap();
        assert_eq!(
            handler.read_antigravity_usage(true).await.unwrap_err().code,
            "antigravity_usage_unavailable"
        );
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": true, "scope": scope_c})
        );
        let (_, models_after_oversized) =
            crate::runtime_work::handler::acp_providers::read_catalog(false, true).unwrap();
        assert_eq!(
            models_after_oversized.len(),
            1,
            "Oversized credential file must not clear the healthy account's model index"
        );

        fs::remove_file(profile_c_app_dir.join("authstore.enc")).unwrap();
        std::os::unix::fs::symlink(&outside, profile_c_app_dir.join("authstore.enc")).unwrap();
        assert_eq!(
            handler.read_antigravity_usage(true).await.unwrap_err().code,
            "antigravity_usage_unavailable"
        );
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": true, "scope": scope_c})
        );
        let (_, models_after_symlink) =
            crate::runtime_work::handler::acp_providers::read_catalog(false, true).unwrap();
        assert_eq!(
            models_after_symlink.len(),
            1,
            "Symlinked credential file must not clear the healthy account's model index"
        );

        fs::remove_file(profile_c_app_dir.join("authstore.enc")).unwrap();
        // A passive read reports the failure without removing selectable models.
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"readOnly": true}))
                .await
                .unwrap_err()
                .code,
            "authentication_required"
        );
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": true, "scope": scope_c})
        );

        // A shared failure updates sign-in state if any reader requested an explicit refresh.
        let (passive, active) = tokio::join!(
            handler.antigravity_usage_rpc(json!({"readOnly": true})),
            handler.antigravity_usage_rpc(json!({})),
        );
        assert_eq!(passive.unwrap_err().code, "authentication_required");
        assert_eq!(active.unwrap_err().code, "authentication_required");
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": false, "scope": null})
        );
        fs::write(profile_c_app_dir.join("authstore.enc"), "Account C Models").unwrap();
        let current_generation =
            crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                .unwrap();
        handler
            .persist_acp_provider(
                &provider_c,
                &Discovery::available_for_test(),
                current_generation.as_deref(),
            )
            .unwrap();
        let reauth_generation =
            crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                .unwrap()
                .unwrap();
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({
                "available": true,
                "scope": provider_scope(&provider_c.revision(), &reauth_generation),
            })
        );

        // Gateway-only profiles without Google sign-in must not report account quota.
        let config_dir = profile_root.join("profile-c/config");
        fs::create_dir_all(&config_dir).unwrap();
        fs::write(
            config_dir.join("config.json"),
            r#"{"gateway":{"enabled":true}}"#,
        )
        .unwrap();
        assert!(!supports_account_quota(Some("profile-c")));
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap(),
            json!({"available": false, "scope": null})
        );
        assert_eq!(
            handler.read_antigravity_usage(true).await.unwrap_err().code,
            "quota_unavailable"
        );
    });
}

#[cfg(unix)]
#[test]
fn stages_file_backed_oauth_tokens_without_expiring_signed_in_account() {
    use std::os::unix::fs::PermissionsExt;

    crate::test_env::run_with_executor_home(async {
        let cli_dir = tempfile::tempdir().unwrap();
        let cli = cli_dir.path().join("fake-agy-oauth");
        fs::write(
            &cli,
            r#"#!/bin/sh
if [ "$1" != "usage" ] || [ "$2" != "--json" ]; then
  exit 2
fi
cli_dir="$HOME/.gemini/antigravity-cli"
if [ -f "$cli_dir/antigravity-oauth-token-unified-session" ]; then
  token_file="$cli_dir/antigravity-oauth-token-unified"
else
  token_file="$cli_dir/antigravity-oauth-token"
fi
if [ ! -f "$token_file" ]; then
  echo "Error: Please sign in to view account usage." >&2
  exit 1
fi
token_marker=$(cat "$token_file")
printf '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"%s","buckets":[{"id":"g-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.91}]}]}}}\n' "$token_marker"
"#,
        )
        .unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();

        let profile_root = antigravity_profile_root();
        let profile_app_dir = profile_root.join("profile-oauth/antigravity-acp");
        fs::create_dir_all(&profile_app_dir).unwrap();
        for (name, content) in [
            ("antigravity-oauth-token", "Gemini Models"),
            ("antigravity-oauth-token-unified", "Unified Models"),
            ("antigravity-oauth-token-unified-session", "1"),
            ("jetski-standalone-oauth-token", "standalone-marker"),
            (
                "jetski-standalone-oauth-token-unified",
                "standalone-unified-marker",
            ),
            ("jetski-standalone-oauth-token-unified-session", "1"),
        ] {
            fs::write(profile_app_dir.join(name), content).unwrap();
        }

        let staged_home = prepare_isolated_usage_home(Some("profile-oauth")).unwrap();
        let staged_cli_dir = staged_home.path().join(".gemini/antigravity-cli");
        for (name, expected) in [
            ("antigravity-oauth-token", "Gemini Models"),
            ("antigravity-oauth-token-unified", "Unified Models"),
            ("antigravity-oauth-token-unified-session", "1"),
            ("jetski-standalone-oauth-token", "standalone-marker"),
            (
                "jetski-standalone-oauth-token-unified",
                "standalone-unified-marker",
            ),
            ("jetski-standalone-oauth-token-unified-session", "1"),
        ] {
            assert_eq!(
                fs::read_to_string(staged_cli_dir.join(name)).unwrap(),
                expected
            );
        }

        // Standard OAuth profile (without unified session marker) reads antigravity-oauth-token.
        fs::remove_file(profile_app_dir.join("antigravity-oauth-token-unified-session")).unwrap();
        let handler = RuntimeWorkRpcHandler::new("mac", "unused");
        let mut provider = AcpProvider::antigravity();
        provider.executable = cli.to_string_lossy().into_owned();
        provider.profile_directory = Some("profile-oauth".into());
        handler
            .persist_acp_provider(&provider, &Discovery::available_for_test(), None)
            .unwrap();

        let usage = handler.read_antigravity_usage(true).await.unwrap();
        assert_eq!(usage["groups"][0]["name"], "Gemini Models");
        assert_eq!(usage["groups"][0]["buckets"][0]["remainingFraction"], 0.91);
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap()["available"],
            true
        );

        // Unified OAuth profile (only unified token + unified session marker, no standard token)
        // must select antigravity-oauth-token-unified without losing the signed-in account.
        let unified_app_dir = profile_root.join("profile-unified/antigravity-acp");
        fs::create_dir_all(&unified_app_dir).unwrap();
        fs::write(
            unified_app_dir.join("antigravity-oauth-token-unified"),
            "Unified Models",
        )
        .unwrap();
        fs::write(
            unified_app_dir.join("antigravity-oauth-token-unified-session"),
            "",
        )
        .unwrap();
        let current_generation =
            crate::runtime_work::handler::acp_providers::provider_generation(ANTIGRAVITY_ID)
                .unwrap();
        let mut unified_provider = provider.clone();
        unified_provider.profile_directory = Some("profile-unified".into());
        handler
            .persist_acp_provider(
                &unified_provider,
                &Discovery::available_for_test(),
                current_generation.as_deref(),
            )
            .unwrap();

        let unified_usage = handler.read_antigravity_usage(true).await.unwrap();
        assert_eq!(unified_usage["groups"][0]["name"], "Unified Models");
        assert_eq!(
            unified_usage["groups"][0]["buckets"][0]["remainingFraction"],
            0.91
        );
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap()["available"],
            true
        );

        let outside = cli_dir.path().join("outside-oauth-token");
        fs::write(&outside, "secret").unwrap();
        fs::remove_file(unified_app_dir.join("antigravity-oauth-token-unified-session")).unwrap();
        std::os::unix::fs::symlink(
            &outside,
            unified_app_dir.join("antigravity-oauth-token-unified-session"),
        )
        .unwrap();
        assert_eq!(
            handler.read_antigravity_usage(true).await.unwrap_err().code,
            "antigravity_usage_unavailable"
        );
        assert_eq!(
            handler
                .antigravity_usage_rpc(json!({"checkOnly": true}))
                .await
                .unwrap()["available"],
            true
        );
    });
}
