# SPDX-License-Identifier: Apache-2.0
"""Dependency-free native plugin credential transport (protocol draft 1)."""

from .adapter import AccountAuthAdapter, AuthError, SourceChanged
from .authorization import authorization_context, managed_binding
from .configuration import local_configuration
from .diagnostics import emit_diagnostic, error_result
from .runtime import delegate_cloud_command, run_account_command

__version__ = "0.8.0"
__all__ = [
    "AccountAuthAdapter",
    "AuthError",
    "SourceChanged",
    "authorization_context",
    "managed_binding",
    "emit_diagnostic",
    "error_result",
    "local_configuration",
    "delegate_cloud_command",
    "run_account_command",
]
