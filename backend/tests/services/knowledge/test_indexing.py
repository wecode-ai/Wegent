# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from app.core.config import settings
from app.services.knowledge.indexing import run_document_indexing
from app.services.rag.remote_gateway import RemoteRagGateway


def test_index_gateway_executes_remotely() -> None:
    from app.services.rag.gateway_factory import get_rag_gateway

    assert isinstance(get_rag_gateway(), RemoteRagGateway)
