# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Path resolution shared by device-side credential writers and CLI readers."""

import shlex

# Executed on the device, never against the backend's HOME.
GIT_CREDENTIAL_PATHS_SCRIPT = r"""
import os
from pathlib import Path


def credential_paths():
    home = Path.home().resolve()
    explicit = os.environ.get("WEGENT_WORKBENCH_HOME", "")
    executor = os.environ.get("WEGENT_EXECUTOR_HOME", "")
    workbench = (
        Path(explicit) if explicit.strip() else
        Path(executor) / "workbench" if executor.strip() else
        home / ".wegent" / "workbench"
    )
    if not workbench.is_absolute() or ".." in workbench.parts:
        raise ValueError("invalid_workbench_home")
    isolated = workbench != home / ".wegent" / "workbench"
    return home, workbench, workbench / "git-auth", isolated
""".strip()


def managed_git_cli_command(command: str) -> str:
    """Resolve credentials on every invocation, including after a live sync."""

    script = (
        GIT_CREDENTIAL_PATHS_SCRIPT
        + r"""

import sys

home, workbench, root, isolated = credential_paths()
managed_device = os.environ.get("DEVICE_TYPE") in {"cloud", "remote"}
if isolated and not managed_device and not (root / "current").is_dir():
    os.execvp(sys.argv[1], sys.argv[1:])
legacy_fallback = False
if isolated:
    os.environ["GIT_CONFIG_GLOBAL"] = str(root / "current" / "gitconfig")
elif not (root / "current").is_dir():
    root = home / ".wecode" / "git-auth"
    legacy_fallback = True
current = root / "current"
if isolated or current.is_dir():
    # Provider-specific fallback only applies to the legacy shared store.
    # Existing synchronized stores and managed devices stay pinned to both.
    for key, directory in (
        ("GH_CONFIG_DIR", "gh"),
        ("GLAB_CONFIG_DIR", "glab"),
    ):
        config_dir = current / directory
        if not legacy_fallback or managed_device or config_dir.is_dir():
            os.environ[key] = str(config_dir)
os.execvp(sys.argv[1], sys.argv[1:])
"""
    )
    return " ".join(
        shlex.quote(part) for part in ["python3", "-c", script, *shlex.split(command)]
    )
