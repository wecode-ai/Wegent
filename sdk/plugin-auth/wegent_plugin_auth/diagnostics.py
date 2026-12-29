# SPDX-License-Identifier: Apache-2.0
"""Fixed public failures and bounded diagnostics for native authentication."""

from __future__ import annotations

import contextlib
import json
import sys
from contextvars import ContextVar
from typing import NoReturn

from .transport import AuthError

PUBLIC_AUTH_CODES = frozenset(
    "plugin_auth_" + name
    for name in (
        "adapter_failed",
        "source_missing",
        "source_unavailable",
        "source_busy",
        "source_changed",
        "source_detach_failed",
        "oauth_source_unavailable",
        "invalid_credential",
        "invalid_output",
        "invalid_local_configuration",
        "health_failed",
        "permission_denied",
        "invalid_expiry",
        "invalid_provider_response",
        "account_mismatch",
        "account_unverified",
        "login_failed",
        "provider_unavailable",
        "reconnect_required",
        "oauth_failed",
        "user_cancelled",
        "invalid_command",
        "operation_unsupported",
        "broker_unavailable",
        "backend_unavailable",
        "device_not_granted",
        "refresh_in_progress",
    )
)
PUBLIC_AUTH_STAGES = frozenset(
    {
        "command",
        "source_probe",
        "source_read",
        "source_validate",
        "authorize",
        "browser_start",
        "browser_callback",
        "account_verify",
        "export",
        "detach",
        "refresh",
        "revoke",
        "run",
        "health",
        "login",
        "logout",
    }
)
CREDENTIAL_EFFECTS = frozenset({"none", "unchanged", "unknown"})
_EVENTS: ContextVar[list[dict] | None] = ContextVar("plugin_auth_events", default=None)
_MAX_EVENTS = 32


class LoginRequired(AuthError):
    """Provider-specific details stay within the plugin process."""

    def __init__(self, reason_code: str | None, message: str | None) -> None:
        super().__init__(
            "connector_auth_required", stage="run", credential_effect="none"
        )
        self.reason_code = reason_code
        self.message = message


def require_login(
    *, reason_code: str | None = None, message: str | None = None
) -> NoReturn:
    """Stop execute when the provider confirms this credential needs sign-in."""
    raise LoginRequired(reason_code, message) from None


def public_failure(error: BaseException, stage: str, effect: str) -> dict:
    """Never expose arbitrary exception text or provider response bodies."""
    code = str(error) if isinstance(error, AuthError) else ""
    if isinstance(error, LoginRequired) and stage == "run":
        code = "connector_auth_required"
    elif code not in PUBLIC_AUTH_CODES:
        code = "plugin_auth_adapter_failed"
    if isinstance(error, AuthError) and code != "plugin_auth_adapter_failed":
        stage = error.stage or stage
        effect = error.credential_effect or effect
    return {
        "status": "error",
        "code": code,
        "stage": (
            stage
            if isinstance(stage, str) and stage in PUBLIC_AUTH_STAGES
            else "command"
        ),
        "credentialEffect": (
            effect
            if isinstance(effect, str) and effect in CREDENTIAL_EFFECTS
            else "unknown"
        ),
    }


def error_result(
    error: BaseException,
    *,
    stage: str = "command",
    credential_effect: str = "unknown",
) -> dict:
    return public_failure(error, stage, credential_effect)


def emit_diagnostic(
    stage: str,
    code: str,
    *,
    status: str = "failed",
    credential_effect: str = "unknown",
) -> None:
    """Emit only fixed identifiers, including when callback output is suppressed."""
    if (
        not isinstance(stage, str)
        or not isinstance(code, str)
        or stage not in PUBLIC_AUTH_STAGES
        or code not in PUBLIC_AUTH_CODES
    ):
        return
    if not isinstance(status, str) or status not in {"started", "ok", "failed"}:
        return
    event = {
        "stage": stage,
        "status": status,
        "error_code": code,
        "reason": (
            credential_effect
            if isinstance(credential_effect, str)
            and credential_effect in CREDENTIAL_EFFECTS
            else "unknown"
        ),
    }
    events = _EVENTS.get()
    if events is None:
        _write_event(event)
    elif len(events) < _MAX_EVENTS:
        events.append(event)


def _write_event(event: dict) -> None:
    print("WEWORK_PLUGIN_AUTH_DIAGNOSTIC:" + json.dumps(event), file=sys.stderr)


@contextlib.contextmanager
def collect_diagnostics():
    events: list[dict] = []
    token = _EVENTS.set(events)
    try:
        yield
    finally:
        _EVENTS.reset(token)
        for event in events:
            _write_event(event)
