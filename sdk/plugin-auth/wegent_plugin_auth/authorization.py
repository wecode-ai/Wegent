# SPDX-License-Identifier: Apache-2.0
"""Read bounded host-owned authorization intent without exposing credentials."""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

from .transport import AuthError, _unique_object


def authorization_context() -> dict:
    raw = os.environ.get("WEGENT_PLUGIN_AUTH_CONTEXT")
    if raw is None:
        return {}
    try:
        if len(raw.encode("utf-8")) > 16384:
            raise ValueError
        value = json.loads(raw, object_pairs_hook=_unique_object)
        allowed = {
            "purpose",
            "attempt_id",
            "account_id",
            "connection_id",
            "source_configuration",
            "use_keyring",
            "action_scope",
        }
        if not isinstance(value, dict) or set(value) - allowed:
            raise ValueError
        if value.get("purpose", "local") not in {"local", "managed_recovery"}:
            raise ValueError
        if value.get("action_scope", "local") not in {"local", "managed"}:
            raise ValueError
        if "attempt_id" in value and not re.fullmatch(
            "[0-9a-f]{64}", value["attempt_id"]
        ):
            raise ValueError
        for key in ("account_id", "connection_id"):
            if key in value and (
                not isinstance(value[key], str)
                or not 0 < len(value[key]) <= 256
                or any(ord(char) < 32 for char in value[key])
            ):
                raise ValueError
        source = value.get("source_configuration", {})
        if not isinstance(source, dict) or len(source) > 16:
            raise ValueError
        for name, setting in source.items():
            if (
                not re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", name)
                or not isinstance(setting, str)
                or len(setting) > 4096
                or "\x00" in setting
                or not Path(setting).is_absolute()
            ):
                raise ValueError
        if "use_keyring" in value and type(value["use_keyring"]) is not bool:
            raise ValueError
        return value
    except (ValueError, TypeError, RecursionError):
        raise AuthError(
            "plugin_auth_invalid_credential", credential_effect="none"
        ) from None


def managed_binding(plugin_root: Path, connector_slug: str) -> dict | None:
    """Read the broker's account-scoped public binding, never source receipts."""
    home = os.environ.get("WEGENT_PLUGIN_AUTH_BINDING_HOME")
    if not home:
        return None
    try:
        directory = Path(home)
        if not directory.is_absolute() or directory.is_symlink():
            raise ValueError
        if not re.fullmatch(r"[a-z0-9_-]{1,100}", connector_slug):
            raise ValueError
        installed_id = _root_installation(Path(plugin_root))
        if installed_id is None:
            return None
        path = directory / f"{installed_id}-{connector_slug}.json"
        if path.is_symlink():
            raise ValueError
        if not path.exists():
            return None
        if path.stat().st_size > 4096:
            raise ValueError
        binding = json.loads(path.read_text(), object_pairs_hook=_unique_object)
        if not isinstance(binding, dict) or set(binding) != {
            "account_id",
            "connection_id",
        }:
            raise ValueError
        if any(
            not isinstance(value, str)
            or not 0 < len(value) <= 256
            or any(ord(char) < 32 for char in value)
            for value in binding.values()
        ):
            raise ValueError
        return binding
    except AuthError:
        raise
    except (OSError, ValueError, TypeError, RecursionError):
        raise AuthError("plugin_auth_invalid_output") from None


def _root_installation(plugin_root: Path) -> int | None:
    """Resolve one public host projection without reading the plugin inventory."""
    home = os.environ.get("WEGENT_PLUGIN_AUTH_BINDING_HOME")
    if not home:
        return None
    try:
        directory = Path(home)
        if not directory.is_absolute() or directory.is_symlink():
            raise ValueError
        root = plugin_root.resolve(strict=True).as_posix()
        # Match the Host projection key for canonical Windows drive and UNC roots.
        if root.startswith("//?/UNC/"):
            root = "//" + root[len("//?/UNC/") :]
        elif root.startswith("//?/"):
            root = root[len("//?/") :]
        name = hashlib.sha256(root.encode("utf-8")).hexdigest() + ".json"
        path = directory / "roots" / name
        if path.parent.is_symlink() or path.is_symlink():
            raise ValueError
        if not path.exists():
            return None
        if not path.is_file() or path.stat().st_size > 4096:
            raise ValueError
        value = json.loads(path.read_text(), object_pairs_hook=_unique_object)
        if not isinstance(value, dict) or set(value) != {"installed_plugin_id"}:
            raise ValueError
        installed_id = value["installed_plugin_id"]
        if type(installed_id) is not int or installed_id <= 0:
            raise ValueError
        return installed_id
    except (OSError, ValueError, TypeError, RecursionError):
        raise AuthError("plugin_auth_invalid_output") from None
