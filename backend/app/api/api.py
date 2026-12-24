# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0


from fastapi import APIRouter

from app.api.endpoints import (
    admin,
    dingtalk_docs,
    knowledge,
    knowledge_artifacts,
    knowledge_open,
    knowledge_transfer,
    knowledge_video_upload,
    share,
    web_scraper,
    wiki,
)
from app.api.endpoints.dingtalk_wikispace import router as dingtalk_wikispace_router
from app.api.endpoints.external_wiki import router as external_wiki_router
from app.core.config import settings

if not settings.STANDALONE_MODE:
    from app.api.endpoints import rag

from app.api.endpoints.adapter import (
    retrievers,
)
from app.api.endpoints.internal import (
    conversion_callback_router,
    index_callback,
    knowledge_router,
)
from app.api.endpoints.internal import (
    model_config_router as internal_model_config_router,
)
from app.api.endpoints.internal import (
    rag_content_router,
)

if not settings.STANDALONE_MODE:
    from app.api.endpoints.internal import rag_router

from app.api.router import api_router

api_router.include_router(admin.router, prefix="/admin", tags=["admin"])
api_router.include_router(retrievers.router, prefix="/retrievers", tags=["retrievers"])
api_router.include_router(
    wiki.internal_router, prefix="/internal/wiki", tags=["wiki-internal"]
)
api_router.include_router(
    knowledge.router, prefix="/knowledge-bases", tags=["knowledge"]
)
api_router.include_router(
    knowledge_artifacts.router,
    prefix="/knowledge-bases",
    tags=["knowledge-artifacts"],
)
api_router.include_router(
    knowledge_transfer.router, prefix="/knowledge-bases", tags=["knowledge-transfer"]
)
api_router.include_router(
    knowledge_transfer.document_router,
    prefix="/knowledge-documents",
    tags=["knowledge-transfer"],
)
api_router.include_router(
    knowledge.document_router, prefix="/knowledge-documents", tags=["knowledge"]
)
api_router.include_router(
    knowledge_video_upload.router,
    prefix="/knowledge-documents/attachments/video-upload",
    tags=["knowledge-video-upload"],
)
api_router.include_router(
    knowledge.qa_history_router,
    prefix="/v1/knowledge-base/qa-history",
    tags=["knowledge-qa-history"],
)
api_router.include_router(
    knowledge.summary_router,
    prefix="/knowledge-bases",
    tags=["knowledge-summary"],
)
api_router.include_router(
    knowledge_open.router,
    prefix="/knowledge",
    tags=["knowledge-open"],
)
api_router.include_router(share.router, prefix="/share", tags=["share"])
api_router.include_router(
    dingtalk_docs.router, prefix="/dingtalk-docs", tags=["dingtalk-docs"]
)
api_router.include_router(
    dingtalk_wikispace_router,
    prefix="/dingtalk-wikispace",
    tags=["dingtalk-wikispace"],
)
if not settings.STANDALONE_MODE:
    api_router.include_router(rag.router, prefix="/rag", tags=["rag"])
api_router.include_router(
    web_scraper.router, prefix="/web-scraper", tags=["web-scraper"]
)
api_router.include_router(
    rag_content_router, prefix="/internal", tags=["internal-rag-content"]
)
if not settings.STANDALONE_MODE:
    api_router.include_router(rag_router, prefix="/internal", tags=["internal-rag"])
api_router.include_router(external_wiki_router, tags=["external-wiki"])
api_router.include_router(
    knowledge_router, prefix="/internal", tags=["internal-knowledge"]
)
api_router.include_router(
    conversion_callback_router,
    prefix="/internal",
    tags=["internal-conversion-callback"],
)
api_router.include_router(
    index_callback.router, prefix="/internal", tags=["internal-index-callback"]
)
api_router.include_router(
    internal_model_config_router,
    prefix="/internal",
    tags=["internal-model-config"],
)
