# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Model the Rust result callback when a Python unit test fakes Runtime."""

from sqlalchemy.orm import Session

from app.services.knowledge.index_state_machine import (
    mark_document_index_failed,
    mark_document_index_succeeded,
)
from shared.models import RemoteIndexFailure, RemoteIndexRequest, RemoteIndexSuccess


def deliver_index_success(db: Session, request: RemoteIndexRequest) -> None:
    deliver_index_result(db, request, RemoteIndexSuccess(indexed_count=1))


def deliver_index_result(
    db: Session,
    request: RemoteIndexRequest,
    result: RemoteIndexSuccess | RemoteIndexFailure,
) -> None:
    assert request.document_id is not None and request.attempt is not None
    args = db, request.document_id, request.attempt.generation
    if isinstance(result, RemoteIndexSuccess):
        assert mark_document_index_succeeded(*args, chunks=result.chunks_data)
    else:
        assert mark_document_index_failed(*args)
