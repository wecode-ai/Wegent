# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from datetime import datetime, timezone
from typing import Any, Dict, Optional

from app.schemas.subscription import (
    Subscription,
)


def _fix_invalid_trigger_config_for_read(json_data: Dict[str, Any]) -> Dict[str, Any]:
    """Fix invalid trigger config in subscription JSON for reading.

    This is used when loading existing data that may have invalid intervals.
    We fix the interval to minimum SUBSCRIPTION_MIN_INTERVAL_MINUTES (default 15) for display purposes.
    """
    import copy

    from app.core.config import settings

    min_interval = settings.SUBSCRIPTION_MIN_INTERVAL_MINUTES

    fixed = copy.deepcopy(json_data)
    spec = fixed.get("spec", {})
    trigger = spec.get("trigger", {})

    if trigger.get("type") == "interval":
        interval = trigger.get("interval", {})
        if (
            interval.get("unit") == "minutes"
            and interval.get("value", 0) < min_interval
        ):
            # Fix to minimum valid interval
            interval["value"] = min_interval
            trigger["interval"] = interval
            spec["trigger"] = trigger
            fixed["spec"] = spec
    elif trigger.get("type") == "cron":
        cron_config = trigger.get("cron", {})
        expression = cron_config.get("expression", "")
        if expression:
            parts = expression.strip().split()
            if len(parts) == 5:
                minute_part = parts[0]
                if minute_part.startswith("*/"):
                    try:
                        interval = int(minute_part[2:])
                        if interval < min_interval:
                            # Fix to minimum valid interval
                            parts[0] = f"*/{min_interval}"
                            cron_config["expression"] = " ".join(parts)
                            trigger["cron"] = cron_config
                            spec["trigger"] = trigger
                            fixed["spec"] = spec
                    except ValueError:
                        pass

    return fixed


def validate_subscription_for_read(subscription_json: Dict[str, Any]) -> Subscription:
    """Validate subscription JSON for read paths with legacy trigger compatibility."""
    try:
        return Subscription.model_validate(subscription_json)
    except Exception as e:
        error_str = str(e)
        if (
            "Interval must be at least" in error_str
            or "Cron interval must be at least" in error_str
        ):
            fixed_json = _fix_invalid_trigger_config_for_read(subscription_json)
            return Subscription.model_validate(fixed_json)
        raise


def is_subscription_expired(
    expires_at: Optional[datetime],
    current_time: Optional[datetime] = None,
) -> bool:
    """Check if a subscription has expired.

    Args:
        expires_at: The expiration timestamp (stored in _internal.expires_at)
        current_time: Optional current time (defaults to UTC now)

    Returns:
        True if expired, False otherwise
    """
    if not expires_at:
        return False

    if current_time is None:
        current_time = datetime.now(timezone.utc).replace(tzinfo=None)

    # Handle timezone-aware comparison
    if expires_at.tzinfo and not current_time.tzinfo:
        current_time = current_time.replace(tzinfo=timezone.utc)
    elif not expires_at.tzinfo and current_time.tzinfo:
        expires_at = expires_at.replace(tzinfo=timezone.utc)

    return current_time >= expires_at
