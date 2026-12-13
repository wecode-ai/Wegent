# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Persist device-level materialization of account plugin desired state."""

import logging
import time
from datetime import datetime
from functools import partial

from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.core.constants import PLUGIN_AUTO_UPDATE_FAILURE_LIMIT
from app.db.mysql_errors import is_mysql_deadlock
from app.models.kind import Kind
from app.models.plugin_marketplace import PluginDeviceInstallation
from app.schemas.device import (
    DeviceCapabilityItemResult,
    DeviceCapabilitySyncResponse,
    DeviceCapabilitySyncResult,
    DeviceType,
)
from app.schemas.installed_plugin import PluginDeviceReportItem
from app.services.device.identity import owned_device_target_id
from app.services.device.plugin_sync_protocol import lock_plugin_sync_state
from app.services.device.plugin_targets import (
    builtin_cloud_target_ids,
    is_builtin_cloud_install,
    project_plugin_installs,
)
from app.services.device_service import device_service
from app.services.plugin_device_identity import (
    persisted_plugin_device_id,
    plugin_device_id,
    reconcile_plugin_device_rows,
    sync_result_device_id,
)
from app.services.plugin_device_snapshot import PluginDeviceSnapshot
from app.services.plugin_kind_revision import kind_revision
from app.services.plugin_personal_source import owns_personal_plugin
from app.services.plugin_write_coordination import (
    acquire_plugin_write_lock,
    acquire_plugin_write_locks,
)
from app.services.plugin_write_errors import PluginWriteError
from app.services.plugin_write_operations import run_plugin_operation
from shared.telemetry.decorators import trace_sync

logger = logging.getLogger(__name__)

DEVICE_SYNC_WRITE_ATTEMPTS = 3


class PluginDeviceInstallationService:
    """Translate capability sync acknowledgements into queryable device state."""

    async def ensure_pending_for_all_devices(
        self,
        db: Session,
        *,
        user_id: int,
        installed_kind_id: int,
        desired_release_id: int,
        reset_failures: bool = False,
        exclude_device_id: str | None = None,
    ) -> None:
        """Materialize devices after the authoritative install has committed."""
        # Device enumeration may await online-status providers. Keep it outside
        # the write lease, then re-read the account's desired state under it.
        devices = await device_service.get_all_devices(db, user_id)
        device_ids = [
            device_id for device in devices if (device_id := self._device_id(device))
        ]
        if exclude_device_id:
            excluded = plugin_device_id(db, user_id, exclude_device_id)
            targets = PluginDeviceSnapshot.load(
                db, ((user_id, item) for item in device_ids)
            )
            device_ids = [
                target
                for target in device_ids
                if targets.resolve_persisted(user_id, target) != excluded
            ]
        # Enumeration must not leave a request transaction open during the write.
        db.close()
        if not device_ids:
            return
        await run_plugin_operation(
            partial(
                self._ensure_pending_for_devices,
                user_id=user_id,
                installed_kind_id=installed_kind_id,
                desired_release_id=desired_release_id,
                device_ids=device_ids,
                reset_failures=reset_failures,
            ),
            retry_busy=True,
            retry_conflicts=True,
        )

    def _ensure_pending_for_devices(
        self,
        db: Session,
        *,
        user_id: int,
        installed_kind_id: int,
        desired_release_id: int,
        device_ids: list[str],
        reset_failures: bool,
    ) -> None:
        """Revalidate and materialize desired state inside one worker transaction."""
        started = time.monotonic()
        acquire_plugin_write_lock(db, user_id, installed_id=installed_kind_id)
        acquired = time.monotonic()
        installed = (
            db.query(Kind)
            .filter_by(
                id=installed_kind_id,
                user_id=user_id,
                kind="InstalledPlugin",
                namespace="default",
                is_active=True,
            )
            .populate_existing()
            .first()
        )
        if installed is None:
            db.commit()
            return
        current_release_id = installed.json.get("spec", {}).get("releaseId")
        if current_release_id != desired_release_id:
            db.commit()
            return
        if is_builtin_cloud_install(installed):
            eligible = builtin_cloud_target_ids(
                db, user_id=user_id, device_ids=device_ids
            )
            device_ids = [target for target in device_ids if target in eligible]
            if not device_ids:
                db.commit()
                return
        reconcile_plugin_device_rows(db, user_id, installed_ids=[installed_kind_id])
        reconciled = time.monotonic()
        devices = PluginDeviceSnapshot.load(
            db, ((user_id, item) for item in device_ids)
        )
        seen_device_ids: set[str] = set()
        for submitted_device_id in device_ids:
            device_id = devices.resolve_persisted(user_id, submitted_device_id)
            if not device_id or device_id in seen_device_ids:
                continue
            seen_device_ids.add(device_id)
            row = self._device_row(db, installed_kind_id, device_id)
            if not row:
                row = PluginDeviceInstallation(
                    installed_kind_id=installed_kind_id,
                    user_id=user_id,
                    device_id=device_id,
                    desired_release_id=desired_release_id,
                )
                db.add(row)
            desired_changed = row.desired_release_id != desired_release_id
            reinstalling = row.state == "uninstalling" or (
                row.state == "failed" and row.actual_release_id == desired_release_id
            )
            row.desired_release_id = desired_release_id
            if desired_changed or reset_failures or reinstalling:
                row.attempt_count = 0
            # The active Kind was re-read under the write lease. Its new install
            # intent supersedes removal even when the release has not changed.
            if (
                row.state == "source"
                and not desired_changed
                and owns_personal_plugin(db, installed, user_id)
            ):
                continue
            if row.actual_release_id != desired_release_id or reinstalling:
                if self._auto_update_blocked(row) and not reset_failures:
                    continue
                row.state = "pending"
                row.error_code = ""
                row.error_message = ""
        prepared = time.monotonic()
        db.commit()
        logger.info(
            "plugin_sync.pending user_id=%s installed_id=%s targets=%s "
            "wait_ms=%.0f reconcile_ms=%.0f prepare_ms=%.0f commit_ms=%.0f",
            user_id,
            installed_kind_id,
            len(seen_device_ids),
            (acquired - started) * 1000,
            (reconciled - acquired) * 1000,
            (prepared - reconciled) * 1000,
            (time.monotonic() - prepared) * 1000,
        )

    def mark_uninstalling(
        self, db: Session, *, user_id: int, installed_kind_id: int, commit: bool = True
    ) -> None:
        acquire_plugin_write_lock(db, user_id, installed_id=installed_kind_id)
        rows = (
            db.query(PluginDeviceInstallation)
            .filter(
                PluginDeviceInstallation.user_id == user_id,
                PluginDeviceInstallation.installed_kind_id == installed_kind_id,
            )
            .all()
        )
        for row in rows:
            row.state = "uninstalling"
            row.error_code = ""
            row.error_message = ""
        if commit:
            db.commit()

    def record_uninstall_response(
        self,
        db: Session,
        *,
        user_id: int,
        installed_kind_id: int,
        response: DeviceCapabilitySyncResponse,
    ) -> None:
        """Remove materialized rows only for devices that confirmed uninstall."""
        if any(item.desired_plugin_snapshot is not None for item in response.results):
            self.record_sync_response(
                db,
                user_id=user_id,
                response=response,
            )
            return
        acquire_plugin_write_lock(db, user_id, installed_id=installed_kind_id)
        installed = (
            db.query(Kind)
            .filter_by(
                id=installed_kind_id,
                user_id=user_id,
                kind="InstalledPlugin",
                namespace="default",
                is_active=True,
            )
            .first()
        )
        if installed is not None:
            # A reinstall committed during the remote uninstall round trip.
            db.commit()
            return
        successful_device_ids = {
            item.device_id for item in response.results if item.success
        }
        if successful_device_ids:
            (
                db.query(PluginDeviceInstallation)
                .filter(
                    PluginDeviceInstallation.user_id == user_id,
                    PluginDeviceInstallation.installed_kind_id == installed_kind_id,
                    PluginDeviceInstallation.device_id.in_(successful_device_ids),
                )
                .delete(synchronize_session=False)
            )
        db.commit()

    @trace_sync("plugin_sync.record_receipts", "backend.plugins")
    def record_sync_response(
        self,
        db: Session,
        *,
        user_id: int,
        response: DeviceCapabilitySyncResponse,
        installed_ids: list[int] | None = None,
    ) -> None:
        scopes = self._response_scopes(db, user_id, response, installed_ids)
        # Device receipts are independent materializations. A blocked row must
        # retain only its installation's lease, not every plugin in a snapshot.
        for scope in ([item] for item in scopes) if scopes else [[]]:
            self._record_sync_scope(db, user_id, response, scope)

    def _record_sync_scope(
        self,
        db: Session,
        user_id: int,
        response: DeviceCapabilitySyncResponse,
        installed_ids: list[int],
    ) -> None:
        for attempt in range(1, DEVICE_SYNC_WRITE_ATTEMPTS + 1):
            try:
                scopes = self._response_scopes(db, user_id, response, installed_ids)
                acquire_plugin_write_locks(db, ((user_id, item) for item in scopes))
                if any(
                    item.desired_plugin_snapshot is not None
                    for item in response.results
                ):
                    if scopes:
                        # Acquire the installation rows before the account sync
                        # fence so a blocked row cannot stall another plugin.
                        (
                            db.query(Kind.id)
                            .filter(
                                Kind.id.in_(scopes),
                                Kind.user_id == user_id,
                                Kind.kind == "InstalledPlugin",
                                Kind.namespace == "default",
                            )
                            .order_by(Kind.id)
                            .with_for_update()
                            .all()
                        )
                    lock_plugin_sync_state(db, user_id, merge=True)
                reconcile_plugin_device_rows(db, user_id, installed_ids=scopes)
                for device_result in response.results:
                    self._record_device_sync_result(
                        db,
                        user_id,
                        device_result,
                        reconcile=False,
                        installed_ids=scopes,
                    )
                db.commit()
                return
            except (OperationalError, PluginWriteError) as exc:
                db.rollback()
                retryable = (
                    isinstance(exc, PluginWriteError)
                    and exc.code == "plugin_write_conflict"
                ) or (isinstance(exc, OperationalError) and is_mysql_deadlock(exc))
                if not retryable or attempt == DEVICE_SYNC_WRITE_ATTEMPTS:
                    raise
                logger.warning(
                    "Retrying plugin device sync persistence after transaction conflict: "
                    "user_id=%s attempt=%s reason=%s",
                    user_id,
                    attempt,
                    exc.code if isinstance(exc, PluginWriteError) else "mysql_deadlock",
                )
                time.sleep(0.05 * attempt)

    def record_plugin_sync_response(
        self,
        db: Session,
        *,
        user_id: int,
        installed_kind_id: int,
        response: DeviceCapabilitySyncResponse,
    ) -> None:
        """Persist one plugin sync without changing unrelated device rows."""
        if any(item.desired_plugin_snapshot is not None for item in response.results):
            self.record_sync_response(db, user_id=user_id, response=response)
            return
        acquire_plugin_write_lock(db, user_id, installed_id=installed_kind_id)
        reconcile_plugin_device_rows(db, user_id, installed_ids=[installed_kind_id])
        installed = next(
            (
                item
                for item in self._desired_installs(db, user_id)
                if item.id == installed_kind_id
            ),
            None,
        )
        if installed is None:
            db.commit()
            return
        for result in response.results:
            result = result.model_copy(
                update={"device_id": sync_result_device_id(db, user_id, result)}
            )
            item_result = next(
                (
                    item
                    for item in result.plugins
                    if str(item.id) == str(installed_kind_id)
                ),
                None,
            )
            self._record_desired_install(
                db,
                user_id=user_id,
                installed=installed,
                result=result,
                item_result=item_result,
            )
        db.commit()

    def record_device_sync_result(
        self,
        db: Session,
        *,
        user_id: int,
        result: DeviceCapabilitySyncResult,
    ) -> None:
        """Persist a reconnect-time sync result for one device."""
        self.record_sync_response(
            db,
            user_id=user_id,
            response=DeviceCapabilitySyncResponse(
                success=result.success, results=[result]
            ),
        )

    def record_scoped_device_result(
        self,
        db: Session,
        *,
        user_id: int,
        result: DeviceCapabilitySyncResult,
        installed_id: int,
        revision: int,
        desired: bool,
    ) -> None:
        try:
            acquire_plugin_write_lock(
                db, user_id, installed_id=installed_id, blocking_timeout=0
            )
            installed = db.get(Kind, installed_id)
            if (
                installed is not None
                and (desired or not installed.is_active)
                and kind_revision(installed) == revision
            ):
                self._record_device_sync_result(
                    db, user_id, result, installed_ids=[installed_id]
                )
            db.commit()
        except OperationalError as error:
            if not is_mysql_deadlock(error):
                raise
            raise PluginWriteError("plugin_write_conflict") from error

    def acknowledge_local_installs(
        self,
        db: Session,
        *,
        user_id: int,
        device_id: str,
        reported_plugins: list[PluginDeviceReportItem],
    ) -> list[int]:
        """Mark locally present plugins as installed without pushing packages."""
        normalized_device_id = plugin_device_id(db, user_id, device_id)
        reports_by_id = {
            report.installedPluginId: report for report in reported_plugins
        }
        if not normalized_device_id or not reports_by_id:
            db.commit()
            return []
        scopes = [
            row.id
            for row in self._desired_installs(db, user_id)
            if row.id in reports_by_id
        ]
        acquire_plugin_write_locks(db, ((user_id, item) for item in scopes))
        reconcile_plugin_device_rows(db, user_id, installed_ids=scopes)
        acknowledged_ids: list[int] = []
        for installed in self._desired_installs(db, user_id):
            if installed.id not in scopes:
                continue
            report = reports_by_id.get(installed.id)
            if report is None:
                continue
            if self._acknowledge_local_install(
                db,
                user_id=user_id,
                device_id=normalized_device_id,
                installed=installed,
                reported_release_id=report.releaseId,
                reported_version=report.version,
            ):
                acknowledged_ids.append(installed.id)
        db.commit()
        return acknowledged_ids

    def _record_device_sync_result(
        self,
        db: Session,
        user_id: int,
        result: DeviceCapabilitySyncResult,
        *,
        reconcile: bool = True,
        installed_ids: list[int] | None = None,
    ) -> None:
        if installed_ids is None:
            installed_ids = self._response_scopes(
                db,
                user_id,
                DeviceCapabilitySyncResponse(success=result.success, results=[result]),
                None,
            )
        if reconcile and result.desired_plugin_snapshot is not None:
            lock_plugin_sync_state(db, user_id, merge=True)
        if reconcile:
            acquire_plugin_write_locks(db, ((user_id, item) for item in installed_ids))
            reconcile_plugin_device_rows(db, user_id, installed_ids=installed_ids)
        result = result.model_copy(
            update={"device_id": sync_result_device_id(db, user_id, result)}
        )
        snapshot = result.desired_plugin_snapshot
        if snapshot is not None and snapshot.get("plugin_sync"):
            from app.services.device.plugin_sync_recording import (
                record_versioned_result,
            )

            record_versioned_result(
                self, db, user_id, result, installed_ids=installed_ids
            )
            return
        installs = self._desired_installs(db, user_id, installed_ids=installed_ids)
        if snapshot is not None:
            from app.services.device.plugin_sync_recording import (
                current_legacy_plugin_ids,
            )

            confirmed = current_legacy_plugin_ids(
                db, user_id, result, installed_ids=installed_ids
            )
        else:
            confirmed = None
        desired_ids = {installed.id for installed in installs}
        plugin_results = {
            int(item.id): item
            for item in result.plugins
            if item.id is not None and str(item.id).isdigit()
        }
        if snapshot is None or snapshot.get("mode") == "replace":
            self._record_removed_installs(
                db,
                user_id,
                result,
                desired_ids,
                set(plugin_results),
                installed_ids=installed_ids,
            )
        for installed in installs:
            if confirmed is not None and installed.id not in confirmed:
                continue
            self._record_desired_install(
                db,
                user_id=user_id,
                installed=installed,
                result=result,
                item_result=plugin_results.get(installed.id),
            )

    def _acknowledge_local_install(
        self,
        db: Session,
        *,
        user_id: int,
        device_id: str,
        installed: Kind,
        reported_release_id: int,
        reported_version: str,
    ) -> bool:
        spec = installed.json.get("spec", {})
        release_id = spec.get("releaseId")
        desired_version = str(spec.get("version") or "").strip()
        if (
            not isinstance(release_id, int)
            or reported_release_id != release_id
            or not desired_version
            or reported_version.strip() != desired_version
        ):
            return False
        row = self._device_row(db, installed.id, device_id)
        if row and row.state == "uninstalling":
            return False
        if row and self._auto_update_blocked(row, desired_release_id=release_id):
            return False
        if not row:
            row = PluginDeviceInstallation(
                installed_kind_id=installed.id,
                user_id=user_id,
                device_id=device_id,
                desired_release_id=release_id,
            )
            db.add(row)
        row.desired_release_id = release_id
        row.actual_release_id = release_id
        row.state = "installed"
        row.error_code = ""
        row.error_message = ""
        row.attempt_count = 0
        row.last_sync_at = datetime.now()
        return True

    def _record_removed_installs(
        self,
        db: Session,
        user_id: int,
        result: DeviceCapabilitySyncResult,
        desired_ids: set[int],
        reported_ids: set[int],
        *,
        installed_ids: list[int] | None = None,
    ) -> None:
        rows = db.query(PluginDeviceInstallation).filter(
            PluginDeviceInstallation.user_id == user_id,
            PluginDeviceInstallation.device_id == result.device_id,
        )
        if installed_ids is not None:
            rows = rows.filter(
                PluginDeviceInstallation.installed_kind_id.in_(installed_ids)
            )
        for row in rows:
            if (
                row.installed_kind_id in desired_ids
                or row.installed_kind_id in reported_ids
            ):
                # A reported item acknowledges an install attempt, including
                # one sent before a newer uninstall created this cleanup row.
                continue
            if result.success:
                db.delete(row)
                continue
            row.state = "failed"
            row.error_code = "PLUGIN_SYNC_FAILED"
            row.error_message = result.error or "Device rejected plugin removal"
            row.attempt_count = (row.attempt_count or 0) + 1
            row.last_sync_at = datetime.now()

    def _record_desired_install(
        self,
        db: Session,
        *,
        user_id: int,
        installed: Kind,
        result: DeviceCapabilitySyncResult,
        item_result: DeviceCapabilityItemResult | None,
    ) -> None:
        release_id = installed.json.get("spec", {}).get("releaseId")
        if not isinstance(release_id, int):
            return
        source_preserved = (
            item_result is not None and item_result.status == "source_preserved"
        )
        if item_result is not None and source_preserved:
            if item_result.source is None or not owns_personal_plugin(
                db, installed, user_id
            ):
                raise ValueError("INVALID_PERSONAL_SOURCE_RECEIPT")
        row = self._device_row(db, installed.id, result.device_id)
        if (
            row
            and not source_preserved
            and self._auto_update_blocked(row, desired_release_id=release_id)
        ):
            return
        state, error_message = self._device_install_state(result, item_result)
        if (
            item_result is None
            and result.success
            and row
            and (
                (row.state == "installed" and row.actual_release_id == release_id)
                or (
                    row.state == "source"
                    and row.desired_release_id == release_id
                    and row.actual_release_id == 0
                    and owns_personal_plugin(db, installed, user_id)
                )
            )
        ):
            # Omission cannot invalidate an unchanged, confirmed device state.
            return
        if not row:
            row = PluginDeviceInstallation(
                installed_kind_id=installed.id,
                user_id=user_id,
                device_id=result.device_id,
                desired_release_id=release_id,
            )
            db.add(row)
        desired_changed = row.desired_release_id != release_id
        row.desired_release_id = release_id
        if state == "installed":
            row.actual_release_id = release_id
            row.attempt_count = 0
        elif state == "source":
            row.actual_release_id = 0
            row.attempt_count = 0
        elif state == "failed":
            row.attempt_count = 1 if desired_changed else (row.attempt_count or 0) + 1
        elif desired_changed:
            row.attempt_count = 0
        row.state = state
        if state == "failed":
            row.error_code = (
                item_result.error_code
                if item_result and item_result.error_code
                else "PLUGIN_SYNC_FAILED"
            )
        else:
            row.error_code = ""
        row.error_message = error_message or ""
        row.last_sync_at = datetime.now()

    def ensure_pending_for_device(
        self,
        db: Session,
        *,
        user_id: int,
        device_id: str,
        manual_retry: bool = False,
        device_type: DeviceType | None = None,
    ) -> int:
        """Ensure account desired plugins are pending on one device until synced.

        Creates missing rows and retries failed updates until their per-release
        circuit breaker opens. Manual retries reset that breaker.
        """
        installs = project_plugin_installs(
            db,
            user_id=user_id,
            device_id=device_id,
            installed_rows=self._desired_installs(db, user_id),
            device_type=device_type,
        )
        scopes = [item.id for item in installs]
        if not scopes:
            db.commit()
            return 0
        builtin_cloud_allowed = any(is_builtin_cloud_install(item) for item in installs)
        # A blocked device row must not hold the lease for a different plugin.
        return sum(
            self.ensure_plugin_pending_for_device(
                db,
                user_id=user_id,
                device_id=device_id,
                installed_kind_id=installed_id,
                manual_retry=manual_retry,
                builtin_cloud_allowed=builtin_cloud_allowed,
            )
            for installed_id in scopes
        )

    def ensure_plugin_pending_for_device(
        self,
        db: Session,
        *,
        user_id: int,
        device_id: str,
        installed_kind_id: int,
        manual_retry: bool = False,
        builtin_cloud_allowed: bool | None = None,
    ) -> int:
        """Prepare one plugin device row without changing unrelated plugins."""
        scope = [installed_kind_id]
        acquire_plugin_write_lock(db, user_id, installed_id=installed_kind_id)
        reconcile_plugin_device_rows(db, user_id, installed_ids=scope)
        normalized_device_id = persisted_plugin_device_id(db, user_id, device_id)
        installs = self._desired_installs(db, user_id, installed_ids=scope)
        if builtin_cloud_allowed is None:
            installs = project_plugin_installs(
                db,
                user_id=user_id,
                device_id=device_id,
                installed_rows=installs,
            )
        elif not builtin_cloud_allowed:
            installs = [item for item in installs if not is_builtin_cloud_install(item)]
        if not normalized_device_id or not installs:
            db.commit()
            return 0
        changed = self._ensure_desired_install_pending(
            db,
            user_id=user_id,
            device_id=normalized_device_id,
            installed=installs[0],
            manual_retry=manual_retry,
        )
        db.commit()
        return changed

    def _ensure_desired_install_pending(
        self,
        db: Session,
        *,
        user_id: int,
        device_id: str,
        installed: Kind,
        manual_retry: bool,
    ) -> int:
        release_id = installed.json.get("spec", {}).get("releaseId")
        if not isinstance(release_id, int):
            return 0
        row = self._device_row(db, installed.id, device_id)
        if not row:
            db.add(
                PluginDeviceInstallation(
                    installed_kind_id=installed.id,
                    user_id=user_id,
                    device_id=device_id,
                    desired_release_id=release_id,
                    state="pending",
                )
            )
            return 1
        desired_changed = row.desired_release_id != release_id
        row.desired_release_id = release_id
        if desired_changed or manual_retry:
            row.attempt_count = 0
        if row.state == "installed" and row.actual_release_id == release_id:
            return 0
        if (
            row.state == "source"
            and not desired_changed
            and owns_personal_plugin(db, installed, user_id)
        ):
            return 0
        # Never interrupt an in-flight uninstall; the Kind may still be
        # active for a brief window before account uninstall completes.
        if row.state == "uninstalling":
            return 0
        if self._auto_update_blocked(row) and not manual_retry:
            return 0
        if (
            row.state == "pending"
            and not row.error_code
            and not row.error_message
            and row.actual_release_id in {0, release_id}
        ):
            return 0
        row.state = "pending"
        row.error_code = ""
        row.error_message = ""
        return 1

    def auto_update_blocked_release_id(
        self,
        row: PluginDeviceInstallation | None,
        *,
        desired_release_id: int,
    ) -> int | None:
        """Return the preserved release when automatic retries are exhausted."""
        if not row or not self._auto_update_blocked(
            row, desired_release_id=desired_release_id
        ):
            return None
        return row.actual_release_id

    def _auto_update_blocked(
        self,
        row: PluginDeviceInstallation,
        *,
        desired_release_id: int | None = None,
    ) -> bool:
        expected_release_id = desired_release_id or row.desired_release_id
        return bool(
            row.state == "failed"
            and row.attempt_count >= PLUGIN_AUTO_UPDATE_FAILURE_LIMIT
            and row.actual_release_id
            and row.actual_release_id != expected_release_id
            and row.desired_release_id == expected_release_id
        )

    def _device_install_state(
        self,
        result: DeviceCapabilitySyncResult,
        item_result: DeviceCapabilityItemResult | None,
    ) -> tuple[str, str | None]:
        if item_result is not None:
            if item_result.status in {"failed", "error"}:
                return "failed", item_result.error or "Device rejected plugin install"
            if item_result.status == "source_preserved":
                return "source", None
            if item_result.status == "synced":
                return "installed", None
        if not result.success:
            return "failed", item_result.error if item_result else result.error
        if item_result is None:
            # Overall ack succeeded but this plugin was not reported yet — keep
            # waiting instead of marking a hard failure that surfaces as retry.
            return "pending", None
        return "installed", None

    def _device_row(
        self, db: Session, installed_kind_id: int, device_id: str
    ) -> PluginDeviceInstallation | None:
        return (
            db.query(PluginDeviceInstallation)
            .filter(
                PluginDeviceInstallation.installed_kind_id == installed_kind_id,
                PluginDeviceInstallation.device_id == device_id,
            )
            .first()
        )

    def _device_id(self, device: dict) -> str | None:
        return owned_device_target_id(device)

    def _response_scopes(
        self,
        db: Session,
        user_id: int,
        response: DeviceCapabilitySyncResponse,
        installed_ids: list[int] | None,
    ) -> list[int]:
        if not response.results:
            return []
        query = db.query(Kind.id).filter_by(
            user_id=user_id,
            kind="InstalledPlugin",
            namespace="default",
        )
        if installed_ids is not None:
            query = query.filter(Kind.id.in_(installed_ids))
        owned = {row.id for row in query.all()}
        if installed_ids is not None:
            return sorted(owned.intersection(installed_ids))
        selected: set[int] = set()
        for result in response.results:
            snapshot = result.desired_plugin_snapshot
            if (
                snapshot is None
                or snapshot.get("mode") == "replace"
                or (snapshot.get("plugin_sync") or {}).get("complete")
            ):
                return sorted(owned)
            selected.update(
                item["installed_plugin_id"] for item in snapshot.get("plugins") or []
            )
            selected.update(
                item["installed_plugin_id"]
                for item in snapshot.get("removed_plugins") or []
            )
        return sorted(owned.intersection(selected))

    def _desired_installs(
        self, db: Session, user_id: int, *, installed_ids: list[int] | None = None
    ) -> list[Kind]:
        query = db.query(Kind).filter(
            Kind.user_id == user_id,
            Kind.kind == "InstalledPlugin",
            Kind.namespace == "default",
            Kind.is_active,
        )
        if installed_ids is not None:
            query = query.filter(Kind.id.in_(installed_ids))
        return query.all()


plugin_device_installation_service = PluginDeviceInstallationService()
