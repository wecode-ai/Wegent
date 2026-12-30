# SPDX-License-Identifier: Apache-2.0
"""Dependency-free native plugin credential transport (protocol draft 1)."""

from .adapter import AccountAuthAdapter, AuthError, SourceChanged
from .authorization import authorization_context, managed_binding
from .configuration import local_configuration
from .diagnostics import LoginRequired, emit_diagnostic, error_result, require_login
from .runtime import delegate_cloud_command, run_account_command

__version__ = "0.9.0"
__all__ = [
    "AccountAuthAdapter",
    "AuthError",
    "LoginRequired",
    "require_login",
    "SourceChanged",
    "authorization_context",
    "managed_binding",
    "emit_diagnostic",
    "error_result",
    "local_configuration",
    "delegate_cloud_command",
    "run_account_command",
]
