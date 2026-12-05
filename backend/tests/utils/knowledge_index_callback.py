# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Let HTTP Runtime doubles deliver a real index result to Backend."""

from sqlalchemy.orm import Session

from app.services.knowledge.index_result import commit_runtime_index_result
from shared.models import (
    RemoteIndexFailure,
    RemoteIndexRequest,
    RemoteIndexResult,
    RemoteIndexSuccess,
)


def deliver_index_success(db: Session, request: RemoteIndexRequest) -> None:
    deliver_index_result(db, request, RemoteIndexSuccess(indexed_count=1))


def deliver_index_result(
    db: Session,
    request: RemoteIndexRequest,
    result: RemoteIndexSuccess | RemoteIndexFailure,
) -> None:
    assert request.document_id is not None
    assert request.attempt is not None
    assert (
        commit_runtime_index_result(
            db,
            RemoteIndexResult(
                knowledge_base_id=request.knowledge_base_id,
                document_id=request.document_id,
                generation=request.attempt.generation,
                result=result,
            ),
        )
        == "applied"
    )
