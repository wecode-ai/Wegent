# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Persistent PR/MR identities stored on active Issue task bindings."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping
from urllib.parse import urlparse

from fastapi import HTTPException, status
from sqlalchemy import BigInteger, case, cast, func, or_
from sqlalchemy.orm import Session

from app.models.delivery import (
    LoopItemTaskBinding,
    ProjectIncomingEvent,
    loop_datetime_is_unset,
    loop_datetime_value_is_unset,
    loop_unset_datetime_for_connection,
)
from app.schemas.project_incoming_hook import ChangeRequestBindingInput
from app.services import project_change_request_index as pr_index
from app.services.project_automation_domain import utcnow
from app.services.project_change_request_index import ChangeRequestKey
from app.services.project_event_queue import PYTHON_READY_PREFIX
from app.services.project_event_wakeup import (
    NATIVE_QUEUED,
    READY_RECEIPT_PREFIX,
    wake_after_commit,
)


@dataclass(frozen=True)
class ChangeRequestResolution:
    binding: LoopItemTaskBinding | None
    reason: str | None = None


class ProjectChangeRequestBindingService:
    def upsert(
        self,
        db: Session,
        *,
        binding: LoopItemTaskBinding,
        values: ChangeRequestBindingInput,
        commit: bool = True,
    ) -> dict[str, Any]:
        instance_url, repository = self._identity_from_url(
            values.provider,
            values.url,
            values.number,
        )
        stored = {
            "provider": values.provider,
            "instance_url": instance_url,
            "repository": repository,
            "number": values.number,
            "url": values.url,
            "head_branch": values.head_branch,
            "base_branch": values.base_branch,
            "head_commit": values.head_commit,
            "source": values.source,
        }
        identity = self.identity(stored)
        index = None
        if values.provider == "github" and binding.cloud_project_id:
            key = pr_index.index_key(str(binding.cloud_project_id), identity)
            index = pr_index.lock_index(db, binding, key, self.identity)
        self._lock_active_tasks(
            db, binding, identity, pr_index.owners(index) if index is not None else None
        )
        now = utcnow().isoformat()
        current = self.change_requests(binding)
        positions = [
            i for i, item in enumerate(current) if self.identity(item) == identity
        ]
        if len(positions) > 1:
            raise HTTPException(status.HTTP_409_CONFLICT, "Ambiguous change request")
        position = positions[0] if positions else len(current)
        existing = current[position] if positions else None
        stored["bound_at"] = existing.get("bound_at") if existing else now
        stored["last_confirmed_at"] = now
        current[position : position + 1] = [stored]
        metadata = (
            dict(binding.metadata_json)
            if isinstance(binding.metadata_json, dict)
            else {}
        )
        metadata["change_requests"] = current
        binding.metadata_json = metadata
        binding.version += 1
        if index is not None:
            pr_index.point_to_binding(db, index, binding, position)
            path = pr_index.receipt_path(index.public_id, values.head_commit)
            if path is not None:
                self._resume_indexed_receipts(db, str(binding.cloud_project_id), path)
        self._mark_matching_unresolved_events(
            db,
            project_id=str(binding.cloud_project_id),
            identity=identity,
            head_commit=values.head_commit,
        )
        if commit:
            db.commit()
            db.refresh(binding)
        else:
            db.flush()
        return stored

    def _lock_active_tasks(
        self,
        db: Session,
        binding: LoopItemTaskBinding,
        identity: ChangeRequestKey,
        previous_owners: set[str] | None,
    ) -> None:
        candidates = (
            db.query(LoopItemTaskBinding)
            .filter(
                LoopItemTaskBinding.cloud_project_id == binding.cloud_project_id,
                loop_datetime_is_unset(LoopItemTaskBinding.unlinked_at),
                loop_datetime_is_unset(LoopItemTaskBinding.deleted_at),
            )
            .populate_existing()
            .with_for_update()
        )
        if previous_owners is not None:
            # Project GitHub claims probe only the requester and the previously
            # indexed owner(s). Other providers retain their existing semantics.
            candidates = candidates.filter(
                LoopItemTaskBinding.id.in_(previous_owners | {binding.id})
            ).order_by(LoopItemTaskBinding.id)
        active = False
        for candidate in candidates.all():
            if candidate.id == binding.id:
                active = True
                continue
            if any(
                self.identity(item) == identity
                for item in self.change_requests(candidate)
            ):
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    "Change request is already bound to another active task",
                )

        if not active or not binding.loop_item_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Task binding not found")

    @staticmethod
    def _resume_indexed_receipts(db: Session, project: str, path: str) -> None:
        # A locking read sees the latest InnoDB state even if permissions
        # opened a REPEATABLE READ snapshot before receipt registration.
        incoming = ProjectIncomingEvent
        waiting = (
            db.query(incoming.id)
            .with_hint(incoming, "FORCE INDEX (idx_loop_items_project_path)", "mysql")
            .filter(
                incoming.cloud_project_id == project,
                incoming.path == path,
                incoming.source == "github",
                incoming.status.in_(("unresolved", "processing")),
                loop_datetime_is_unset(incoming.deleted_at),
            )
            .with_for_update()
            .all()
        )
        if not waiting:
            return

        # Incrementing the version fences the in-flight worker's finish.
        attempts = incoming.metadata_json["attempt_count"].as_integer()
        db.query(incoming).filter(
            incoming.id.in_([receipt.id for receipt in waiting]),
            incoming.cloud_project_id == project,
        ).update(
            {
                incoming.path: "",
                incoming.status: NATIVE_QUEUED,
                incoming.storage_prefix: READY_RECEIPT_PREFIX + incoming.id,
                incoming.version: incoming.version + 1,
                incoming.description: "",
                incoming.due_at: loop_unset_datetime_for_connection(
                    db.connection(), "due_at"
                ),
                incoming.metadata_json: func.json_set(
                    func.json_remove(
                        incoming.metadata_json,
                        "$.processed_at",
                        "$.processing_started_at",
                    ),
                    "$.reason",
                    "Change request binding added; pending reprocessing",
                    "$.attempt_count",
                    case((attempts > 0, attempts - 1), else_=0),
                ),
            },
            synchronize_session=False,
        )
        for receipt in waiting:
            wake_after_commit(db, str(receipt.id))

    def _mark_matching_unresolved_events(
        self,
        db: Session,
        *,
        project_id: str,
        identity: ChangeRequestKey,
        head_commit: str | None,
    ) -> None:
        def matches(normalized: object) -> bool:
            return isinstance(normalized, list) and any(
                isinstance(item, dict)
                and isinstance(item.get("subject"), dict)
                and self.identity(item["subject"]) == identity
                and (
                    item.get("event_type") != "change_request.checks_completed"
                    or (
                        head_commit
                        and self._text(item["subject"].get("head_commit")).lower()
                        == head_commit.lower()
                    )
                )
                for item in normalized
            )

        # Older deliveries do not carry an indexed revision. Keep their bounded
        # recovery path separate from new, exact GitHub receipts.
        incoming = ProjectIncomingEvent
        filters = (
            incoming.cloud_project_id == project_id,
            incoming.status == "unresolved",
            or_(
                incoming.source == identity[0],
                incoming.source.is_(None),
                incoming.source == "",
            ),
            or_(incoming.path.is_(None), incoming.path == ""),
            loop_datetime_is_unset(incoming.deleted_at),
        )
        # Bound the legacy window before matching JSON. Most receipts have
        # one subject, so unrelated PRs need not cross the database boundary.
        recent = (
            db.query(
                incoming.id,
                incoming.metadata_json["normalized_events"].label("events"),
            )
            .filter(*filters)
            .order_by(incoming.created_at.desc())
            .limit(200)
            .subquery()
        )
        candidates = db.query(recent.c.id, recent.c.events)
        if identity[3] is not None:
            number = recent.c.events[(0, "subject", "number")]
            candidates = candidates.filter(
                or_(
                    cast(number.as_string(), BigInteger) == identity[3],
                    func.json_extract(recent.c.events, "$[1]").isnot(None),
                )
            )
        ids = [key for key, normalized in candidates if matches(normalized)]
        if not ids:
            return
        receipts = (
            db.query(incoming)
            .filter(*filters, incoming.id.in_(ids))
            .populate_existing()
            .with_for_update()
        )
        for event in receipts:
            metadata = dict(event.metadata_json or {})
            if not matches(metadata.get("normalized_events")):
                continue
            metadata["reason"] = "Change request binding added; pending reprocessing"
            metadata.pop("processed_at", None)
            event.metadata_json = metadata
            event.description = ""
            if (
                event.source == "github"
                and metadata.get("collection_mode") == "webhook"
            ):
                event.status = NATIVE_QUEUED
                event.storage_prefix = READY_RECEIPT_PREFIX + str(event.id)
                wake_after_commit(db, str(event.id))
            else:
                event.status = "received"
                event.storage_prefix = PYTHON_READY_PREFIX + str(
                    event.public_id or event.id
                )
            if not loop_datetime_value_is_unset(event.due_at):
                event.due_at = loop_unset_datetime_for_connection(
                    db.connection(), "due_at"
                )
            event.version += 1

    def resolve(
        self,
        db: Session,
        *,
        project_id: str,
        subject: Mapping[str, Any],
    ) -> ChangeRequestResolution:
        provider, instance_url, repository, number = self.identity(subject)
        head_commit = self._text(subject.get("head_commit"))
        head_branch = self._text(subject.get("head_branch"))

        matches: list[LoopItemTaskBinding] = []
        bindings = (
            db.query(LoopItemTaskBinding)
            .filter(
                LoopItemTaskBinding.cloud_project_id == project_id,
                LoopItemTaskBinding.loop_item_id.isnot(None),
                loop_datetime_is_unset(LoopItemTaskBinding.unlinked_at),
                loop_datetime_is_unset(LoopItemTaskBinding.deleted_at),
            )
            .all()
        )
        for binding in bindings:
            for candidate in self.change_requests(binding):
                source, origin, path, candidate_number = self.identity(candidate)
                if provider and source != provider:
                    continue
                if instance_url and origin != instance_url:
                    continue
                if repository and path != repository:
                    continue
                if number is not None and candidate_number == number:
                    matches.append(binding)
                    break
                if (
                    number is None
                    and head_commit
                    and self._text(candidate.get("head_commit")) == head_commit
                ):
                    matches.append(binding)
                    break
                if (
                    number is None
                    and not head_commit
                    and head_branch
                    and self._text(candidate.get("head_branch")) == head_branch
                ):
                    matches.append(binding)
                    break
        unique = {str(binding.id): binding for binding in matches}
        if not unique:
            return ChangeRequestResolution(None, "No active task binding was found")
        if len(unique) > 1:
            return ChangeRequestResolution(
                None,
                "Multiple active task bindings matched the change request",
            )
        return ChangeRequestResolution(next(iter(unique.values())))

    @staticmethod
    def change_requests(binding: LoopItemTaskBinding) -> list[dict[str, Any]]:
        metadata = (
            binding.metadata_json if isinstance(binding.metadata_json, dict) else {}
        )
        values = metadata.get("change_requests")
        if not isinstance(values, list):
            return []
        return [dict(item) for item in values if isinstance(item, dict)]

    def identity(self, value: Mapping[str, Any]) -> ChangeRequestKey:
        provider = self._text(value.get("provider"))
        repository = self._normalized_repository(value.get("repository"))
        return (
            provider,
            self._normalized_instance(value.get("instance_url")),
            repository.lower() if provider == "github" else repository,
            self._integer(value.get("number")),
        )

    def _identity_from_url(
        self,
        provider: str,
        url: str,
        number: int,
    ) -> tuple[str, str]:
        parsed = urlparse(url.strip())
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "Change request URL must use HTTP or HTTPS",
            )
        parts = [part for part in parsed.path.split("/") if part]
        if provider == "github":
            if len(parts) < 4 or parts[-2] != "pull":
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_CONTENT,
                    "GitHub pull request URL is invalid",
                )
            repository = "/".join(parts[:-2])
        else:
            marker = parts[-3:-1]
            if len(parts) < 4 or marker != ["-", "merge_requests"]:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_CONTENT,
                    "GitLab merge request URL is invalid",
                )
            repository = "/".join(parts[:-3])
        if self._integer(parts[-1]) != number:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "Change request number does not match its URL",
            )
        return (
            f"{parsed.scheme.lower()}://{parsed.netloc.lower()}",
            self._normalized_repository(repository),
        )

    @staticmethod
    def _normalized_instance(value: object) -> str:
        return str(value).strip().rstrip("/").lower() if isinstance(value, str) else ""

    @staticmethod
    def _normalized_repository(value: object) -> str:
        if not isinstance(value, str):
            return ""
        normalized = value.strip().strip("/")
        return normalized[:-4] if normalized[-4:].lower() == ".git" else normalized

    @staticmethod
    def _text(value: object) -> str:
        return value.strip() if isinstance(value, str) else ""

    @staticmethod
    def _integer(value: object) -> int | None:
        try:
            return int(value) if value is not None else None
        except (TypeError, ValueError):
            return None


project_change_request_binding_service = ProjectChangeRequestBindingService()
