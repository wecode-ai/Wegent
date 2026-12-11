"""Request-local owned-device identities for plugin response projection."""

from collections.abc import Iterable

from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.services.device.identity import (
    device_identity_ids,
    record_id_from_route,
    resolve_device_alias,
)
from app.services.plugin_device_identity import canonical_plugin_device_id


class PluginDeviceSnapshot:
    """Resolve aliases once without retaining state across writes or requests."""

    def __init__(self, devices: list[Kind]):
        self._identities: dict[tuple[int, str], str] = {}
        self._canonical_ids: set[tuple[int, str]] = set()
        aliases: dict[tuple[int, str], list[Kind]] = {}
        for device in devices:
            canonical = canonical_plugin_device_id(device, device.name)
            self._canonical_ids.add((device.user_id, canonical))
            for alias in device_identity_ids(device):
                aliases.setdefault((device.user_id, alias), []).append(device)
        for key, candidates in aliases.items():
            device = resolve_device_alias(candidates, key[1])
            self._identities[key] = canonical_plugin_device_id(device, key[1])

    @classmethod
    def load(
        cls, db: Session, identities: Iterable[tuple[int, str]]
    ) -> "PluginDeviceSnapshot":
        scopes: dict[int, set[int] | None] = {}
        for user_id, submitted in identities:
            submitted = submitted.strip()
            if not submitted:
                continue
            ids = scopes.setdefault(user_id, set())
            if ids is not None:
                record_id = record_id_from_route(submitted)
                if record_id is None:
                    scopes[user_id] = None
                else:
                    ids.add(record_id)
        if not scopes:
            return cls([])
        owners = [
            (
                Kind.user_id == user_id
                if ids is None
                else and_(Kind.user_id == user_id, Kind.id.in_(sorted(ids)))
            )
            for user_id, ids in sorted(scopes.items())
        ]
        devices = (
            db.query(Kind)
            .filter(
                or_(*owners),
                Kind.kind == "Device",
                Kind.namespace == "default",
                Kind.is_active.is_(True),
            )
            .all()
        )
        return cls(devices)

    def resolve(self, user_id: int, submitted: str) -> str:
        submitted = submitted.strip()
        return self._identities.get((user_id, submitted), submitted)

    def resolve_persisted(self, user_id: int, submitted: str) -> str:
        """Preserve canonical receipt keys before resolving legacy aliases."""
        submitted = submitted.strip()
        if (user_id, submitted) in self._canonical_ids:
            return submitted
        return self.resolve(user_id, submitted)
