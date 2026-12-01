# SPDX-License-Identifier: Apache-2.0
"""No provider or keychain access. Exercise public cloud dispatch boundaries."""

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from wegent_plugin_auth import (
    AuthError,
    delegate_cloud_command,
    run_account_command,
    runtime,
)


class RuntimeTests(unittest.TestCase):
    def test_native_sdk_import_and_export_do_not_load_the_http_transport(self):
        script = textwrap.dedent(
            """
            import io, json, sys
            sys.path.insert(0, sys.argv[1])
            def reject_http_import(event, arguments):
                if event == "import" and arguments[0] == "urllib.request":
                    raise AssertionError("Native export must not load HTTP transport")
            sys.addaudithook(reject_http_import)
            from pathlib import Path
            from wegent_plugin_auth import (
                AccountAuthAdapter, delegate_cloud_command, local_configuration, runtime,
            )
            def export():
                assert local_configuration() == {"CACHE_DIR": "synthetic-config"}
                return {"username": "alice", "password": "synthetic-private-secret"}
            adapter = AccountAuthAdapter(
                connector_slug="mail", credential_type="password", export=export,
                account_id=lambda credential: credential["username"],
                execute=lambda credential, arguments: 0, allowed_commands=("read",),
            )
            metadata = adapter.export_credential(io.BytesIO())
            with runtime.native_execution_scope():
                assert delegate_cloud_command(Path("/missing"), "mail", ["read"],
                                              account_id="alice") is None
            assert "urllib.request" not in sys.modules
            print(json.dumps({"accountId": metadata["accountId"]}))
        """
        )
        completed = subprocess.run(
            [
                sys.executable,
                "-I",
                "-c",
                script,
                str(Path(__file__).resolve().parents[1]),
            ],
            env={
                **os.environ,
                "WEGENT_PLUGIN_AUTH_LOCAL_CONFIGURATION": '{"CACHE_DIR":"synthetic-config"}',
            },
            capture_output=True,
            text=True,
            check=True,
            timeout=10,
        )
        self.assertEqual(json.loads(completed.stdout), {"accountId": "alice"})

    def test_local_command_does_not_require_a_broker_or_managed_package(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(
                delegate_cloud_command(Path("/missing"), "mail", ["read"])
            )

    def test_project_member_cannot_use_personal_local_or_explicit_account(self):
        with (
            patch.dict(os.environ, {"WEGENT_PLUGIN_AUTH_MODE": "project"}, clear=True),
            contextlib.redirect_stdout(io.StringIO()) as output,
        ):
            self.assertEqual(
                delegate_cloud_command(Path("/unused"), "mail", ["read"]), 1
            )
            self.assertEqual(
                json.loads(output.getvalue()),
                {"error": "plugin_auth_device_not_granted"},
            )
            with self.assertRaisesRegex(AuthError, "plugin_auth_device_not_granted"):
                run_account_command(
                    Path("/unused"), "mail", ["read"], account_id="owner"
                )

    def test_cloud_failure_never_downgrades_to_local_auth(self):
        output = io.StringIO()
        with (
            patch.dict(os.environ, {"WEGENT_PLUGIN_AUTH_MODE": "cloud"}, clear=True),
            contextlib.redirect_stdout(output),
        ):
            self.assertEqual(
                delegate_cloud_command(Path("/missing"), "mail", ["read"]), 1
            )
        self.assertEqual(
            json.loads(output.getvalue()), {"error": "plugin_auth_broker_unavailable"}
        )

    def test_explicit_account_requires_broker_even_in_local_mode(self):
        with (
            patch.dict(os.environ, {}, clear=True),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(
                delegate_cloud_command(
                    Path("/missing"), "mail", ["read"], account_id="alice"
                ),
                1,
            )

    def test_native_execution_context_prevents_recursion_and_is_reset(self):
        with patch.dict(os.environ, {"WEGENT_PLUGIN_AUTH_MODE": "cloud"}, clear=True):
            with runtime.native_execution_scope():
                self.assertIsNone(
                    delegate_cloud_command(
                        Path("/missing"), "mail", ["read"], account_id="alice"
                    )
                )
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(
                    delegate_cloud_command(Path("/missing"), "mail", ["read"]), 1
                )

    def test_only_literal_loopback_broker_addresses_are_allowed(self):
        for url in (
            "https://example.com/v1/run",
            "http://localhost:123/v1/run",
            "http://127.0.0.1:123/v1/run?token=private",
            "http://user@127.0.0.1:123/v1/run",
        ):
            with (
                self.subTest(url=url),
                patch.dict(
                    os.environ,
                    {
                        "WEGENT_PLUGIN_AUTH_BROKER": url,
                        "WEGENT_PLUGIN_AUTH_BROKER_TOKEN": "a" * 64,
                    },
                    clear=True,
                ),
            ):
                with self.assertRaisesRegex(
                    AuthError, "^plugin_auth_broker_unavailable$"
                ):
                    run_account_command(Path("/missing"), "mail", ["read"])

    def test_resolves_only_one_enabled_managed_installation(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            capabilities = home / "capabilities"
            root = capabilities / "store/plugins/mail"
            root.mkdir(parents=True)
            manifest = capabilities / "manifest-v2.json"
            entry = {
                "installed_plugin_id": 42,
                "enabled": True,
                "managed": True,
                "store_path": "store/plugins/mail",
            }
            (capabilities / "manifest.json").write_text(
                json.dumps({"plugins": {"mail": {**entry, "installed_plugin_id": 99}}})
            )
            with patch.dict(os.environ, {"WEGENT_EXECUTOR_HOME": str(home)}):
                manifest.write_text(json.dumps({"plugins": {"mail": entry}}))
                self.assertEqual(runtime._installed_id(root), 42)
                manifest.write_text(
                    json.dumps({"plugins": {"mail": entry, "duplicate": entry}})
                )
                with self.assertRaises(AuthError):
                    runtime._installed_id(root)
                entry["enabled"] = False
                manifest.write_text(json.dumps({"plugins": {"mail": entry}}))
                with self.assertRaises(AuthError):
                    runtime._installed_id(root)

    def test_runtime_copies_use_host_mapping_and_reject_unregistered_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            capabilities = home / "capabilities"
            store = capabilities / "store/plugins/42-mail-1.0"
            codex = home / "codex/plugins/cache/market/mail/1.0"
            claude = home / "claude/plugins/cache/market/mail/1.0"
            old = home / "codex/plugins/cache/market/mail/0.9"
            arbitrary = home / "workspace/mail/1.0"
            for root in (store, codex, claude, old, arbitrary):
                root.mkdir(parents=True)
            entry = {
                "installed_plugin_id": 42,
                "enabled": True,
                "managed": True,
                "store_path": str(store),
                "runtime": {"codex_link": str(codex), "claude_link": str(claude)},
            }
            manifest = capabilities / "manifest-v2.json"
            with patch.dict(os.environ, {"WEGENT_EXECUTOR_HOME": str(home)}):
                manifest.write_text(json.dumps({"plugins": {"mail": entry}}))
                for root in (store, codex, claude):
                    with self.subTest(root=root):
                        self.assertEqual(runtime._installed_id(root), 42)
                for root in (old, arbitrary):
                    with self.subTest(root=root), self.assertRaises(AuthError):
                        runtime._installed_id(root)
                for field in ("enabled", "managed"):
                    changed = {**entry, field: False}
                    manifest.write_text(json.dumps({"plugins": {"mail": changed}}))
                    with self.subTest(field=field), self.assertRaises(AuthError):
                        runtime._installed_id(codex)
                manifest.write_text(
                    json.dumps({"plugins": {"mail": entry, "other": entry}})
                )
                with self.assertRaises(AuthError):
                    runtime._installed_id(codex)

    def test_runtime_copy_dispatches_managed_id_to_broker(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            capabilities = home / "capabilities"
            root = home / "codex/plugins/cache/market/mail/1.0"
            root.mkdir(parents=True)
            capabilities.mkdir()
            (capabilities / "manifest-v2.json").write_text(
                json.dumps(
                    {
                        "plugins": {
                            "mail": {
                                "installed_plugin_id": 42,
                                "managed": True,
                                "enabled": True,
                                "store_path": "store/plugins/mail",
                                "runtime": {"codex_link": str(root)},
                            }
                        }
                    }
                )
            )
            response = io.BytesIO(b'{"stdout":"synthetic mailbox result"}')
            response.status = 200
            with (
                patch.dict(
                    os.environ,
                    {
                        "WEGENT_EXECUTOR_HOME": str(home),
                        "WEGENT_PLUGIN_AUTH_BROKER": "http://127.0.0.1:1234/v1/run",
                        "WEGENT_PLUGIN_AUTH_BROKER_TOKEN": "a" * 64,
                    },
                    clear=True,
                ),
                patch.object(runtime, "_broker_opener") as build,
            ):
                build.return_value.open.return_value = response
                result = run_account_command(root, "mail", ["list", "--limit", "1"])
            request = build.return_value.open.call_args.args[0]
            payload = json.loads(request.data)
            self.assertEqual(payload["installed_plugin_id"], 42)
            self.assertEqual(payload["args"], ["list", "--limit", "1"])
            self.assertEqual(result, "synthetic mailbox result")
