# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Synchronization metadata for native Wework transcript segments."""

import base64
import binascii
import hashlib
import logging
import tempfile
from datetime import UTC, datetime, timedelta
from typing import BinaryIO

from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.models.wework_transcript import (
    EPOCH_TIME,
    WeworkTranscript,
    WeworkTranscriptArchive,
    WeworkTranscriptTurn,
)
from app.schemas.wework_transcript import (
    PORTABLE_TURN_FORMAT,
    TranscriptArchiveRequest,
    TranscriptLeaseReleaseRequest,
    TranscriptLeaseRequest,
    TranscriptSegmentCommitRequest,
)
from app.services.wework_transcript_storage import (
    WeworkTranscriptStorageError,
    wework_transcript_storage,
)

logger = logging.getLogger(__name__)
MAX_SEGMENTS_PRUNED_PER_COMMIT = 20


class WeworkTranscriptError(RuntimeError):
    """Stable transcript synchronization failure."""

    def __init__(self, code: str, message: str, *, status_code: int = 409) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def utcnow() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def get_transcript(
    db: Session,
    *,
    user_id: int,
    transcript_id: str,
    for_update: bool = False,
) -> WeworkTranscript:
    query = db.query(WeworkTranscript).filter(
        WeworkTranscript.user_id == user_id,
        WeworkTranscript.transcript_id == transcript_id,
    )
    if for_update:
        query = query.with_for_update()
    transcript = query.first()
    if transcript is None:
        raise WeworkTranscriptError(
            "transcript_not_found",
            "Wework transcript not found",
            status_code=404,
        )
    return transcript


def acquire_lease(
    db: Session,
    *,
    user_id: int,
    transcript_id: str,
    request: TranscriptLeaseRequest,
) -> WeworkTranscript:
    _validate_fork_request(request)
    parent_transcript_id = request.parent_transcript_id or ""
    forked_at_sequence = request.forked_at_sequence or 0
    transcript = (
        db.query(WeworkTranscript)
        .filter(
            WeworkTranscript.user_id == user_id,
            WeworkTranscript.transcript_id == transcript_id,
        )
        .with_for_update()
        .first()
    )
    now = utcnow()
    if request.parent_transcript_id is not None:
        parent = get_transcript(
            db,
            user_id=user_id,
            transcript_id=request.parent_transcript_id,
            for_update=True,
        )
        forked_at_sequence = min(forked_at_sequence, parent.current_sequence)
    if transcript is None:
        transcript = WeworkTranscript(
            user_id=user_id,
            transcript_id=transcript_id,
            parent_transcript_id=parent_transcript_id,
            forked_at_sequence=forked_at_sequence,
            title=request.title or "",
        )
        db.add(transcript)
        try:
            db.flush()
        except IntegrityError:
            db.rollback()
            transcript = (
                db.query(WeworkTranscript)
                .filter(
                    WeworkTranscript.user_id == user_id,
                    WeworkTranscript.transcript_id == transcript_id,
                )
                .with_for_update()
                .one()
            )
    if (
        transcript.parent_transcript_id != parent_transcript_id
        or transcript.forked_at_sequence != forked_at_sequence
    ):
        raise WeworkTranscriptError(
            "fork_identity_conflict",
            "Wework transcript already exists with a different parent",
        )
    lease_active = transcript.writer_lease_expires_at > now
    if lease_active and transcript.writer_client_id != request.client_id:
        raise WeworkTranscriptError(
            "lease_held",
            "Wework transcript is being edited on another device",
        )
    if transcript.writer_client_id != request.client_id or not lease_active:
        transcript.writer_fencing_token += 1
    transcript.writer_client_id = request.client_id
    transcript.writer_lease_expires_at = now + timedelta(seconds=request.ttl_seconds)
    if request.title is not None:
        transcript.title = request.title
    transcript.updated_at = now
    db.commit()
    db.refresh(transcript)
    return transcript


def renew_lease(
    db: Session,
    *,
    user_id: int,
    transcript_id: str,
    request: TranscriptLeaseRequest,
    fencing_token: int,
) -> WeworkTranscript:
    transcript = get_transcript(
        db,
        user_id=user_id,
        transcript_id=transcript_id,
        for_update=True,
    )
    _require_lease(transcript, request.client_id, fencing_token)
    transcript.writer_lease_expires_at = utcnow() + timedelta(
        seconds=request.ttl_seconds
    )
    transcript.updated_at = utcnow()
    db.commit()
    db.refresh(transcript)
    return transcript


def release_lease(
    db: Session,
    *,
    user_id: int,
    transcript_id: str,
    request: TranscriptLeaseReleaseRequest,
) -> WeworkTranscript:
    transcript = get_transcript(
        db,
        user_id=user_id,
        transcript_id=transcript_id,
        for_update=True,
    )
    _require_lease(transcript, request.client_id, request.fencing_token)
    transcript.writer_lease_expires_at = EPOCH_TIME
    transcript.updated_at = utcnow()
    db.commit()
    db.refresh(transcript)
    return transcript


def upload_segment(
    db: Session,
    *,
    user_id: int,
    transcript_id: str,
    request: TranscriptSegmentCommitRequest,
    source: BinaryIO,
) -> tuple[WeworkTranscript, bool]:
    transcript = get_transcript(
        db,
        user_id=user_id,
        transcript_id=transcript_id,
        for_update=True,
    )
    _require_lease(transcript, request.client_id, request.fencing_token)
    portable = request.format == PORTABLE_TURN_FORMAT
    if portable and (request.summary or request.title is not None):
        raise WeworkTranscriptError(
            "portable_plaintext_metadata",
            "Portable transcript content must stay inside the encrypted segment",
            status_code=422,
        )
    first_portable_turn = portable and request.sequence == 1
    if request.encrypted_preview is not None:
        _validate_encrypted_preview(request.encrypted_preview, first_portable_turn)
    existing_archive_query = db.query(WeworkTranscriptArchive).filter(
        WeworkTranscriptArchive.transcript_db_id == transcript.id,
        WeworkTranscriptArchive.to_sequence == request.sequence,
    )
    if portable:
        existing_archive_query = existing_archive_query.filter(
            WeworkTranscriptArchive.from_sequence == request.sequence
        )
    existing_archive = existing_archive_query.first()
    existing_turn = _find_segment_turn(db, transcript.id, request)
    from_sequence = 0 if "snapshot" in request.format else request.sequence
    object_key = _segment_object_key(user_id, transcript_id, request)
    if existing_archive is not None or existing_turn is not None:
        archive_matches = _segment_matches(
            existing_archive,
            from_sequence=from_sequence,
            object_key=object_key,
            request=request,
        )
        if existing_archive is not None and not archive_matches:
            raise WeworkTranscriptError(
                "segment_conflict",
                "A different native segment already exists at this sequence",
            )
        if existing_archive is None or not _turn_matches(existing_turn, request):
            raise WeworkTranscriptError(
                "turn_conflict",
                "A different transcript summary already exists for this turn or sequence",
            )
        if first_portable_turn and (transcript.encrypted_preview or "") != (
            request.encrypted_preview or ""
        ):
            raise WeworkTranscriptError(
                "segment_conflict",
                "A different encrypted preview already exists for this turn",
            )
        _store_segment(source, object_key, request)
        return transcript, False
    _validate_segment_write(transcript, request)
    _validate_segment_family(db, transcript, portable)
    if not portable:
        _require_restorable_base(db, transcript, request)
    _store_segment(source, object_key, request)
    db.add(
        WeworkTranscriptArchive(
            transcript_db_id=transcript.id,
            from_sequence=from_sequence,
            to_sequence=request.sequence,
            storage_key=object_key,
            sha256=request.sha256,
            size_bytes=request.size_bytes,
            format=request.format,
        )
    )
    db.add(
        WeworkTranscriptTurn(
            transcript_db_id=transcript.id,
            sequence=request.sequence,
            turn_id=request.turn_id,
            payload=request.summary,
        )
    )
    transcript.current_sequence = request.sequence
    if portable:
        transcript.portable_history = 1
    if first_portable_turn:
        transcript.encrypted_preview = request.encrypted_preview or ""
    if from_sequence == 0:
        transcript.archived_through_sequence = request.sequence
    transcript.state = "active"
    transcript.archived_at = EPOCH_TIME
    if request.title is not None:
        transcript.title = request.title
    transcript.updated_at = utcnow()
    try:
        db.commit()
    except SQLAlchemyError:
        db.rollback()
        try:
            wework_transcript_storage.delete(object_key)
        except WeworkTranscriptStorageError:
            logger.warning(
                "Failed to remove uncommitted Wework transcript segment",
                extra={
                    "transcript_db_id": transcript.id,
                    "sequence": request.sequence,
                },
                exc_info=True,
            )
        raise
    db.refresh(transcript)
    if not portable:
        _prune_obsolete_segments(db, transcript.id)
    return transcript, True


def _validate_encrypted_preview(value: str, first_portable_turn: bool) -> None:
    if not first_portable_turn:
        raise WeworkTranscriptError(
            "invalid_portable_preview",
            "An encrypted preview can only accompany the first portable turn",
            status_code=422,
        )
    try:
        envelope = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        envelope = b""
    if (
        len(envelope) <= 33
        or not envelope.startswith(b"WTRN\x01")
        or base64.b64encode(envelope).decode("ascii") != value
    ):
        raise WeworkTranscriptError(
            "invalid_portable_preview",
            "The encrypted preview must use the version 1 encrypted envelope",
            status_code=422,
        )


def _find_segment_turn(
    db: Session, transcript_db_id: int, request: TranscriptSegmentCommitRequest
) -> WeworkTranscriptTurn | None:
    turns = db.query(WeworkTranscriptTurn).filter(
        WeworkTranscriptTurn.transcript_db_id == transcript_db_id,
    )
    sequence_match = WeworkTranscriptTurn.sequence == request.sequence
    turn_match = WeworkTranscriptTurn.turn_id == request.turn_id
    if request.format == PORTABLE_TURN_FORMAT:
        return turns.filter(sequence_match).first() or turns.filter(turn_match).first()
    return turns.filter(sequence_match | turn_match).first()


def _store_segment(
    source: BinaryIO,
    object_key: str,
    request: TranscriptSegmentCommitRequest,
) -> None:
    with tempfile.SpooledTemporaryFile(max_size=8 * 1024 * 1024) as staged:
        stored_size, stored_sha256 = _stage_segment(source, staged, request.size_bytes)
        if stored_size != request.size_bytes:
            raise WeworkTranscriptError(
                "segment_size_mismatch",
                "Uploaded transcript segment size does not match its manifest",
                status_code=422,
            )
        if stored_sha256 != request.sha256:
            raise WeworkTranscriptError(
                "segment_digest_mismatch",
                "Uploaded transcript segment digest does not match its manifest",
                status_code=422,
            )
        staged.seek(0)
        if request.format == PORTABLE_TURN_FORMAT:
            if stored_size <= 33 or staged.read(5) != b"WTRN\x01":
                raise WeworkTranscriptError(
                    "invalid_portable_envelope",
                    "Portable transcript segments must use the version 1 encrypted envelope",
                    status_code=422,
                )
            staged.seek(0)
        wework_transcript_storage.put_stream(object_key, staged, stored_size)


def list_archives(
    db: Session,
    *,
    transcript_db_id: int,
) -> list[WeworkTranscriptArchive]:
    retained_floor = _retained_archive_floor(db, transcript_db_id)
    return (
        db.query(WeworkTranscriptArchive)
        .filter(
            WeworkTranscriptArchive.transcript_db_id == transcript_db_id,
            WeworkTranscriptArchive.to_sequence >= retained_floor,
        )
        .order_by(WeworkTranscriptArchive.to_sequence)
        .all()
    )


def list_turns(
    db: Session,
    *,
    transcript_db_id: int,
    after_sequence: int,
    limit: int,
) -> list[WeworkTranscriptTurn]:
    return (
        db.query(WeworkTranscriptTurn)
        .filter(
            WeworkTranscriptTurn.transcript_db_id == transcript_db_id,
            WeworkTranscriptTurn.sequence > after_sequence,
        )
        .order_by(WeworkTranscriptTurn.sequence)
        .limit(limit)
        .all()
    )


def list_portable_archive_at(
    db: Session, *, transcript_db_id: int, sequence: int
) -> list[WeworkTranscriptArchive]:
    return (
        db.query(WeworkTranscriptArchive)
        .filter(
            WeworkTranscriptArchive.transcript_db_id == transcript_db_id,
            WeworkTranscriptArchive.from_sequence == sequence,
            WeworkTranscriptArchive.to_sequence == sequence,
            WeworkTranscriptArchive.format == PORTABLE_TURN_FORMAT,
        )
        .all()
    )


def get_archive(
    db: Session,
    *,
    user_id: int,
    transcript_id: str,
    archive_id: int,
) -> WeworkTranscriptArchive:
    transcript = get_transcript(db, user_id=user_id, transcript_id=transcript_id)
    archive = (
        db.query(WeworkTranscriptArchive)
        .filter(
            WeworkTranscriptArchive.id == archive_id,
            WeworkTranscriptArchive.transcript_db_id == transcript.id,
        )
        .first()
    )
    if archive is None:
        raise WeworkTranscriptError(
            "archive_not_found",
            "Wework transcript segment not found",
            status_code=404,
        )
    if archive.to_sequence < _retained_archive_floor(db, transcript.id):
        raise WeworkTranscriptError(
            "archive_not_found",
            "Wework transcript segment not found",
            status_code=404,
        )
    return archive


def archive_transcript(
    db: Session,
    *,
    user_id: int,
    transcript_id: str,
    request: TranscriptArchiveRequest,
) -> WeworkTranscript:
    transcript = get_transcript(
        db,
        user_id=user_id,
        transcript_id=transcript_id,
        for_update=True,
    )
    _require_lease(transcript, request.client_id, request.fencing_token)
    transcript.state = "archived"
    transcript.archived_at = utcnow()
    transcript.writer_lease_expires_at = EPOCH_TIME
    transcript.updated_at = utcnow()
    db.commit()
    db.refresh(transcript)
    return transcript


def _validate_fork_request(request: TranscriptLeaseRequest) -> None:
    has_parent = request.parent_transcript_id is not None
    has_fork_point = request.forked_at_sequence is not None
    if has_parent != has_fork_point:
        raise WeworkTranscriptError(
            "invalid_fork",
            "Wework transcript parent and fork point must be provided together",
            status_code=422,
        )


def _validate_segment_write(
    transcript: WeworkTranscript,
    request: TranscriptSegmentCommitRequest,
) -> None:
    _require_lease(transcript, request.client_id, request.fencing_token)
    if request.sequence != request.base_sequence + 1:
        raise WeworkTranscriptError(
            "invalid_sequence",
            "A transcript segment must advance exactly one sequence",
            status_code=422,
        )
    if transcript.current_sequence != request.base_sequence:
        raise WeworkTranscriptError(
            "sequence_conflict",
            "Transcript sequence has changed; create a full snapshot branch",
        )


def _segment_object_key(
    user_id: int,
    transcript_id: str,
    request: TranscriptSegmentCommitRequest,
) -> str:
    transcript_key = hashlib.sha256(transcript_id.encode()).hexdigest()
    if request.format == PORTABLE_TURN_FORMAT:
        return (
            f"users/{user_id}/transcripts/{transcript_key}/"
            f"{request.sequence}-history-turn-{request.sha256}.json.aes256gcm"
        )
    kind = "snapshot" if "snapshot" in request.format else "delta"
    return (
        f"users/{user_id}/transcripts/{transcript_key}/"
        f"{request.sequence}-{kind}-{request.sha256}.tgz.aes256gcm"
    )


def _validate_segment_family(
    db: Session, transcript: WeworkTranscript, portable: bool
) -> None:
    if portable and transcript.parent_transcript_id:
        raise WeworkTranscriptError(
            "portable_fork_unsupported",
            "Portable transcript turns require a standalone transcript",
        )
    if transcript.current_sequence == 0:
        return
    head_query = db.query(WeworkTranscriptArchive.format).filter(
        WeworkTranscriptArchive.transcript_db_id == transcript.id,
        WeworkTranscriptArchive.to_sequence == transcript.current_sequence,
    )
    if portable:
        head_query = head_query.filter(
            WeworkTranscriptArchive.from_sequence == transcript.current_sequence
        )
    head = head_query.first()
    # Keep native snapshot repair available if an old transcript lost its head.
    if (head is None and portable) or (
        head is not None and (head.format == PORTABLE_TURN_FORMAT) != portable
    ):
        raise WeworkTranscriptError(
            "segment_format_conflict",
            "Native and portable transcript segments cannot share a transcript",
        )


def _require_restorable_base(
    db: Session,
    transcript: WeworkTranscript,
    request: TranscriptSegmentCommitRequest,
) -> None:
    if "snapshot" in request.format or transcript.current_sequence == 0:
        return
    archives = list_archives(db, transcript_db_id=transcript.id)
    snapshots = [
        archive
        for archive in archives
        if archive.from_sequence == 0
        and archive.to_sequence <= transcript.current_sequence
    ]
    if not snapshots:
        raise WeworkTranscriptError(
            "snapshot_required",
            "The cloud transcript recovery chain is incomplete; upload a full snapshot",
        )
    snapshot = max(snapshots, key=lambda archive: archive.to_sequence)
    chain = [
        archive
        for archive in archives
        if snapshot.to_sequence <= archive.to_sequence <= transcript.current_sequence
    ]
    chain.sort(key=lambda archive: archive.to_sequence)
    expected_sequence = snapshot.to_sequence
    for archive in chain:
        if archive.to_sequence != expected_sequence:
            break
        if not wework_transcript_storage.exists(archive.storage_key):
            break
        expected_sequence += 1
    if expected_sequence <= transcript.current_sequence:
        raise WeworkTranscriptError(
            "snapshot_required",
            "The cloud transcript recovery chain is incomplete; upload a full snapshot",
        )


def _stage_segment(
    source: BinaryIO,
    target: BinaryIO,
    declared_size: int,
) -> tuple[int, str]:
    digest = hashlib.sha256()
    size = 0
    while chunk := source.read(1024 * 1024):
        size += len(chunk)
        if size > declared_size:
            return size, ""
        digest.update(chunk)
        target.write(chunk)
    return size, digest.hexdigest()


def _segment_matches(
    archive: WeworkTranscriptArchive | None,
    *,
    from_sequence: int,
    object_key: str,
    request: TranscriptSegmentCommitRequest,
) -> bool:
    return archive is not None and (
        archive.from_sequence == from_sequence
        and archive.storage_key == object_key
        and archive.sha256 == request.sha256
        and archive.size_bytes == request.size_bytes
        and archive.format == request.format
    )


def _turn_matches(
    turn: WeworkTranscriptTurn | None,
    request: TranscriptSegmentCommitRequest,
) -> bool:
    return turn is not None and (
        turn.sequence == request.sequence
        and turn.turn_id == request.turn_id
        and turn.payload == request.summary
    )


def _prune_obsolete_segments(db: Session, transcript_db_id: int) -> None:
    snapshots = (
        db.query(WeworkTranscriptArchive)
        .filter(
            WeworkTranscriptArchive.transcript_db_id == transcript_db_id,
            WeworkTranscriptArchive.from_sequence == 0,
        )
        .order_by(WeworkTranscriptArchive.to_sequence.desc())
        .all()
    )
    if len(snapshots) < 2:
        return
    retained_snapshot_sequence = snapshots[1].to_sequence
    obsolete = (
        db.query(WeworkTranscriptArchive)
        .filter(
            WeworkTranscriptArchive.transcript_db_id == transcript_db_id,
            WeworkTranscriptArchive.to_sequence < retained_snapshot_sequence,
        )
        .order_by(WeworkTranscriptArchive.to_sequence)
        .limit(MAX_SEGMENTS_PRUNED_PER_COMMIT)
        .all()
    )
    for segment in obsolete:
        try:
            wework_transcript_storage.delete(segment.storage_key)
        except WeworkTranscriptStorageError:
            logger.warning(
                "Failed to prune obsolete Wework transcript segment",
                extra={
                    "transcript_db_id": transcript_db_id,
                    "sequence": segment.to_sequence,
                },
                exc_info=True,
            )
            continue
        try:
            db.delete(segment)
            db.commit()
        except SQLAlchemyError:
            db.rollback()
            logger.warning(
                "Failed to remove pruned Wework transcript metadata",
                extra={
                    "transcript_db_id": transcript_db_id,
                    "sequence": segment.to_sequence,
                },
                exc_info=True,
            )


def _retained_archive_floor(db: Session, transcript_db_id: int) -> int:
    snapshots = (
        db.query(WeworkTranscriptArchive.to_sequence)
        .filter(
            WeworkTranscriptArchive.transcript_db_id == transcript_db_id,
            WeworkTranscriptArchive.from_sequence == 0,
        )
        .order_by(WeworkTranscriptArchive.to_sequence.desc())
        .limit(2)
        .all()
    )
    return snapshots[1][0] if len(snapshots) == 2 else 0


def _require_lease(
    transcript: WeworkTranscript,
    client_id: str,
    fencing_token: int,
) -> None:
    if (
        transcript.writer_client_id != client_id
        or transcript.writer_fencing_token != fencing_token
        or transcript.writer_lease_expires_at <= utcnow()
    ):
        raise WeworkTranscriptError(
            "lease_invalid",
            "Wework transcript write lease is missing, expired, or stale",
        )
