# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Negotiate and order fresh plugin snapshots without holding locks across RPC."""

from __future__ import annotations

import logging
import time
from collections.abc import Callable, Iterable, Iterator
from contextlib import AbstractContextManager, contextmanager
from copy import deepcopy
from typing import Any

from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.services.plugin_sync_revision import (
    materialize_sync_state,
    remember_sync_revision,
)
from app.services.plugin_write_coordination import configure_plugin_session
from shared.telemetry.decorators import trace_sync

PLUGIN_SYNC_VERSION = 2
PLUGIN_SYNC_STATE_KIND = "PluginSyncState"
PLUGIN_SYNC_STATE_NAMESPACE = "plugin-sync"
PLUGIN_SYNC_STATE_NAME = "account"
logger = logging.getLogger(__name__)


@contextmanager
def _snapshot_stage(db: Session, user_id: int, stage: str) -> Iterator[None]:
    """Identify the snapshot transaction phase without logging payloads."""
    started = time.monotonic()
    try:
        yield
    except Exception:
        logger.exception(
            "Plugin snapshot stage failed user_id=%s session_id=%s "
            "operation=%s stage=%s elapsed_ms=%d",
            user_id,
            id(db),
            db.info.get("plugin_write_operation"),
            stage,
            int((time.monotonic() - started) * 1000),
        )
        raise
    else:
        elapsed_ms = int((time.monotonic() - started) * 1000)
        if elapsed_ms >= 500:
            logger.warning(
                "Plugin snapshot stage slow user_id=%s session_id=%s "
                "operation=%s stage=%s elapsed_ms=%d",
                user_id,
                id(db),
                db.info.get("plugin_write_operation"),
                stage,
                elapsed_ms,
            )


def supports_plugin_sync_v2(runtime_features: Any) -> bool:
    """Require an explicit supported protocol, never infer it from app versions."""
    if not isinstance(runtime_features, dict):
        return False
    advertisement = runtime_features.get("pluginSync")
    if not isinstance(advertisement, dict):
        return False
    version = advertisement.get("protocolVersion")
    return type(version) is int and version == PLUGIN_SYNC_VERSION


@trace_sync("device.plugin_sync.snapshot", "backend.device")
def load_versioned_plugin_payload(
    session_factory: Callable[[], AbstractContextManager[Session]],
    *,
    user_id: int,
    load_payload: Callable[[Session], dict[str, Any]],
    complete: bool,
) -> dict[str, Any]:
    """Commit a snapshot's sequence before dispatch, using a fresh DB session.

    The loader must resolve committed desired state inside this transaction,
    rather than reuse an earlier request's ORM objects or payload. Metadata CAS
    retries ensure a higher generation cannot describe an older committed state.
    """
    from app.services.plugin_write_operations import run_plugin_transaction

    def build(db: Session) -> tuple[dict[str, Any], int]:
        db.info["plugin_write_operation"] = "plugin_sync.snapshot"
        state = lock_plugin_sync_state(db, user_id)
        generation = _next_generation(state)
        with _snapshot_stage(db, user_id, "payload"):
            payload = dict(load_payload(db))
        document = deepcopy(state.json)
        document.setdefault("spec", {})["generation"] = generation
        state.json = document
        with _snapshot_stage(db, user_id, "commit"):
            db.commit()
        return payload, generation

    payload, generation = run_plugin_transaction(
        build, session_factory, retry_conflicts=True
    )
    payload["plugin_sync"] = {
        "version": PLUGIN_SYNC_VERSION,
        "generation": generation,
        "complete": complete,
    }
    return payload


@trace_sync("device.plugin_sync.intent", "backend.device")
def register_plugin_snapshot_intent(
    session_factory: Callable[[], AbstractContextManager[Session]],
    *,
    user_id: int,
    device_id: str,
    payload: dict[str, Any],
) -> None:
    """Fence older acknowledgements before emitting this snapshot's RPC."""
    from app.services.plugin_device_identity import persisted_plugin_device_id

    metadata = payload["plugin_sync"]
    from app.services.plugin_write_operations import run_plugin_transaction

    def register(db: Session) -> None:
        db.info["plugin_write_operation"] = "plugin_sync.intent"
        state = lock_plugin_sync_state(db, user_id, merge=True)
        canonical_device_id = persisted_plugin_device_id(db, user_id, device_id)
        advance_plugin_snapshot_watermark(
            state,
            canonical_device_id,
            generation=metadata["generation"],
            complete=metadata["complete"],
            installed_plugin_ids=[
                item["installed_plugin_id"]
                for field in ("plugins", "removed_plugins")
                for item in payload.get(field) or []
            ],
        )
        db.commit()

    run_plugin_transaction(register, session_factory, retry_conflicts=True)


def lock_plugin_sync_state(db: Session, user_id: int, *, merge: bool = False) -> Kind:
    """Read the protocol CAS fence before any desired-state snapshot reads."""
    configure_plugin_session(db)
    db.info.setdefault("plugin_write_operation", "plugin_sync.record")
    pending = [
        row
        for row in set(db.new) | set(db.dirty)
        if isinstance(row, Kind)
        and row.user_id == user_id
        and row.kind == PLUGIN_SYNC_STATE_KIND
        and row.namespace == PLUGIN_SYNC_STATE_NAMESPACE
        and row.name == PLUGIN_SYNC_STATE_NAME
    ]
    if pending:
        # Batch recording re-enters with autoflush disabled. Preserve earlier
        # devices' changes before the locking read refreshes this identity.
        db.flush(pending)
    row = _sync_state(db, user_id)
    remember_sync_revision(db, row, merge=merge)
    return row


def plugin_snapshot_watermark(state: Kind, device_id: str, installed_id: int) -> int:
    device = (state.json.get("spec") or {}).get("devices", {}).get(device_id, {})
    return max(
        _generation(device.get("complete_generation", 0)),
        _generation(device.get("plugins", {}).get(str(installed_id), 0)),
    )


def advance_plugin_snapshot_watermark(
    state: Kind,
    device_id: str,
    *,
    generation: int,
    complete: bool,
    installed_plugin_ids: Iterable[int],
) -> None:
    """Retain per-plugin ordering while independent plugin requests overlap."""
    generation = _generation(generation)
    document = deepcopy(state.json)
    spec = document.setdefault("spec", {})
    spec["generation"] = max(_generation(spec.get("generation", 0)), generation)
    device = spec.setdefault("devices", {}).setdefault(device_id, {})
    if complete:
        device["complete_generation"] = max(
            _generation(device.get("complete_generation", 0)), generation
        )
    plugins = device.setdefault("plugins", {})
    for installed_id in installed_plugin_ids:
        key = str(installed_id)
        plugins[key] = max(_generation(plugins.get(key, 0)), generation)
    state.json = document


def _sync_state(db: Session, user_id: int) -> Kind:
    state = (
        db.query(Kind)
        .filter(
            Kind.user_id == user_id,
            Kind.kind == PLUGIN_SYNC_STATE_KIND,
            Kind.namespace == PLUGIN_SYNC_STATE_NAMESPACE,
            Kind.name == PLUGIN_SYNC_STATE_NAME,
            Kind.is_active.is_(True),
        )
        .populate_existing()
        .one_or_none()
    )
    if state is None:
        materialize_sync_state(
            db,
            user_id,
            {
                "apiVersion": "agent.wecode.io/v1",
                "kind": PLUGIN_SYNC_STATE_KIND,
                "metadata": {
                    "name": PLUGIN_SYNC_STATE_NAME,
                    "namespace": PLUGIN_SYNC_STATE_NAMESPACE,
                },
                "spec": {"generation": 0},
            },
        )
        return _sync_state(db, user_id)
    return state


def _next_generation(state: Kind) -> int:
    spec = (state.json or {}).get("spec") or {}
    return _generation(spec.get("generation", 0)) + 1


def _generation(value: Any) -> int:
    if type(value) is not int or value < 0:
        raise ValueError("Invalid plugin sync generation")
    return value
