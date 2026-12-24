# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Internal API endpoints for service-to-service communication."""

from app.core.config import settings

# from .callback import router as callback_router
from .conversion_callback import router as conversion_callback_router
from .knowledge import router as knowledge_router
from .model_config import router as model_config_router
from .rag_content import router as rag_content_router

# RAG router is conditionally imported based on STANDALONE_MODE
# RAG module is heavy (llama_index, scipy, pandas, grpc) - skip in standalone mode
if not settings.STANDALONE_MODE:
    from .rag import router as rag_router  # noqa: F401

__all__ = [
    # "callback_router",
    "conversion_callback_router",
    "knowledge_router",
    "model_config_router",
    "rag_content_router",
]

# Conditionally add rag_router to __all__
if not settings.STANDALONE_MODE:
    __all__.append("rag_router")
