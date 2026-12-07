# SPDX-License-Identifier: Apache-2.0
"""Delegate cloud business commands to the local native credential broker."""

from __future__ import annotations

import contextlib
import json
import os
import sys
from contextvars import ContextVar
from pathlib import Path
from typing import Iterator, Optional, Sequence

from .diagnostics import PUBLIC_AUTH_CODES
from .transport import AuthError

MAX_RESPONSE_BYTES = 8 * 1024 * 1024
_INSTALLATION_CACHE: dict[tuple[str, str], tuple[tuple[int, int, int], int]] = {}
# Match the desktop transport envelope: 16m preparation, 5m native request
# headroom, and 5s transport overhead. Individual action deadlines stay unchanged.
BROKER_REQUEST_TIMEOUT_SECONDS = 21 * 60 + 5
_NATIVE_EXECUTION: ContextVar[bool] = ContextVar(
    "wegent_native_execution", default=False
)


@contextlib.contextmanager
def native_execution_scope():
    token = _NATIVE_EXECUTION.set(True)
    try:
        yield
    finally:
        _NATIVE_EXECUTION.reset(token)


PUBLIC_ERRORS = PUBLIC_AUTH_CODES | frozenset(
    {
        "plugin_auth_device_not_granted",
        "plugin_auth_refresh_in_progress",
        "plugin_auth_reconnect_required",
        "plugin_auth_account_selection_required",
        "plugin_auth_backend_unavailable",
        "plugin_auth_revision_conflict",
        "plugin_auth_package_sync_required",
        "plugin_auth_definition_changed",
        "plugin_auth_sync_disabled",
        "plugin_auth_recovery_pending",
        "plugin_auth_recovery_not_completed",
        "plugin_auth_recovery_expired",
        "plugin_auth_source_retry_pending",
        "plugin_auth_connection_mismatch",
        "plugin_auth_broker_busy",
        "plugin_auth_invalid_command",
        "plugin_auth_exchange_rejected",
        "python_runtime_unavailable",
    }
)


def _broker_opener():
    from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener

    class NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            raise AuthError("plugin_auth_broker_unavailable")

    return build_opener(ProxyHandler({}), NoRedirect())


def _entry_roots(entry: dict, capabilities: Path) -> Iterator[Path]:
    """Use only paths recorded by the host, including its runtime copies."""
    paths = [entry.get("store_path")]
    runtime_paths = entry.get("runtime")
    if isinstance(runtime_paths, dict):
        paths.extend(runtime_paths.get(key) for key in ("codex_link", "claude_link"))
    for value in paths:
        if not isinstance(value, str) or not value:
            continue
        path = Path(value)
        path = path if path.is_absolute() else capabilities / path
        yield path.resolve()


def _installed_id(plugin_root: Path) -> int:
    from .authorization import _root_installation

    projected = _root_installation(plugin_root)
    if projected is not None:
        return projected
    home = os.environ.get("WEGENT_EXECUTOR_HOME", "")
    if not home:
        raise AuthError("plugin_auth_package_sync_required")
    capabilities = Path(home) / "capabilities"
    manifest = capabilities / "manifest-v2.json"
    if manifest.is_symlink() or manifest.stat().st_size > 8 * 1024 * 1024:
        raise AuthError("plugin_auth_package_sync_required")
    root = plugin_root.resolve(strict=True)
    info = manifest.stat()
    signature = (info.st_mtime_ns, info.st_size, info.st_ino)
    key = (str(manifest), str(root))
    cached = _INSTALLATION_CACHE.get(key)
    if cached is not None and cached[0] == signature:
        return cached[1]
    entries = json.loads(manifest.read_text(encoding="utf-8"))["plugins"]
    matches = []
    for entry in entries.values():
        if entry.get("managed") is not True or entry.get("enabled") is not True:
            continue
        if root in _entry_roots(entry, capabilities):
            matches.append(entry["installed_plugin_id"])
    if len(matches) != 1 or type(matches[0]) is not int or matches[0] <= 0:
        raise AuthError("plugin_auth_package_sync_required")
    if len(_INSTALLATION_CACHE) >= 64:
        _INSTALLATION_CACHE.pop(next(iter(_INSTALLATION_CACHE)))
    _INSTALLATION_CACHE[key] = (signature, matches[0])
    return matches[0]


def run_account_command(
    plugin_root: Path,
    connector_slug: str,
    arguments: Sequence[str],
    *,
    account_id: Optional[str] = None,
) -> str:
    """Return business stdout, never credentials or native provider errors."""
    if os.environ.get("WEGENT_PLUGIN_AUTH_MODE") == "project":
        raise AuthError("plugin_auth_device_not_granted")
    try:
        from urllib.parse import urlsplit

        url = os.environ.get("WEGENT_PLUGIN_AUTH_BROKER", "")
        token = os.environ.get("WEGENT_PLUGIN_AUTH_BROKER_TOKEN", "")
        parsed = urlsplit(url)
        if (
            parsed.scheme != "http"
            or parsed.hostname != "127.0.0.1"
            or not parsed.port
            or parsed.username
            or parsed.password
            or parsed.path != "/v1/run"
            or parsed.query
            or parsed.fragment
            or len(token) != 64
            or any(c not in "0123456789abcdef" for c in token)
        ):
            raise AuthError("plugin_auth_broker_unavailable")
        payload = json.dumps(
            {
                "installed_plugin_id": _installed_id(Path(plugin_root)),
                "connector_slug": connector_slug,
                "account_id": account_id,
                "args": list(arguments),
                "working_directory": str(Path.cwd()),
            }
        ).encode("utf-8")
        if len(payload) > 65_536:
            raise AuthError("plugin_auth_invalid_command")
        from urllib.error import HTTPError
        from urllib.request import Request

        request = Request(
            url,
            data=payload,
            headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
            },
            method="POST",
        )
        opener = _broker_opener()
        try:
            response = opener.open(request, timeout=BROKER_REQUEST_TIMEOUT_SECONDS)
        except HTTPError as error:
            response = error
        with response:
            data = response.read(MAX_RESPONSE_BYTES + 1)
            if len(data) > MAX_RESPONSE_BYTES:
                raise AuthError("plugin_auth_invalid_output")
            result = json.loads(data)
            if not isinstance(result, dict):
                raise AuthError("plugin_auth_invalid_output")
            if response.status != 200:
                code = result.get("error")
                raise AuthError(
                    code if code in PUBLIC_ERRORS else "plugin_auth_execution_failed"
                )
            if set(result) != {"stdout"} or not isinstance(result["stdout"], str):
                raise AuthError("plugin_auth_invalid_output")
            return result["stdout"]
    except AuthError:
        raise
    except Exception:
        raise AuthError("plugin_auth_broker_unavailable") from None


def delegate_cloud_command(
    plugin_root: Path,
    connector_slug: str,
    arguments: Sequence[str],
    *,
    account_id: Optional[str] = None,
) -> Optional[int]:
    """Call before local auth access. None means this is an ordinary local run."""
    mode = os.environ.get("WEGENT_PLUGIN_AUTH_MODE")
    if mode != "project" and (
        _NATIVE_EXECUTION.get() or (mode != "cloud" and account_id is None)
    ):
        return None
    try:
        sys.stdout.write(
            run_account_command(
                plugin_root, connector_slug, arguments, account_id=account_id
            )
        )
        return 0
    except AuthError as error:
        print(json.dumps({"error": str(error)}))
        return 1
