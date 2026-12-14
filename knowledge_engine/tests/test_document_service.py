# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from dataclasses import replace
from unittest.mock import MagicMock, patch

import pytest

from knowledge_engine.ingestion.pipeline import IngestionPreparation
from knowledge_engine.splitter.config import normalize_splitter_config


@pytest.mark.asyncio
@pytest.mark.parametrize("embedding_fails", [False, True])
@pytest.mark.parametrize("generation", [None, 5])
async def test_index_replacement_embeds_before_deleting_old_index(
    embedding_fails, generation
):
    from knowledge_engine.services.document_service import DocumentService
    from knowledge_engine.storage.base import BaseStorageBackend
    from knowledge_engine.storage.index_writes import (
        IndexReplacement,
        check_index_write,
    )
    from shared.knowledge_module import build_document_chunk_metadata

    events = []
    storage = MagicMock()
    storage.prepare_nodes_for_embedding.side_effect = lambda nodes: nodes
    storage.prepare_index_vectors.side_effect = (
        BaseStorageBackend.prepare_index_vectors.__get__(storage)
    )
    embed_model = MagicMock(embed_batch_size=1)

    def embed(texts):
        events.append("embed")
        if embedding_fails:
            raise TimeoutError("embedding request timed out")
        return [[0.1, 0.2] for _ in texts]

    def store(*, nodes, **kwargs):
        check_index_write()
        events.append("write")
        assert all(node.get_embedding() == [0.1, 0.2] for node in nodes)
        return {"status": "success"}

    embed_model.get_text_embedding_batch.side_effect = embed
    storage.delete_document.side_effect = lambda **kwargs: events.append("delete")
    storage.index_with_metadata.side_effect = store
    replacement = IndexReplacement(
        begin=lambda: events.append("mark"),
        before_write=lambda: events.append("check"),
        check_running=lambda: None,
    )
    service = DocumentService(storage_backend=storage)
    metadata = build_document_chunk_metadata(
        knowledge_id="1", document_id=2, source_file="notes.md"
    )
    if generation is not None:
        metadata = replace(metadata, doc_ref=f"2@{generation}")
    operation = service.index_with_metadata(
        metadata=metadata,
        binary_data=b"# Release notes\n\nKeep every supported document indexed.",
        file_extension=".md",
        embed_model=embed_model,
        user_id=1,
        replacement=replacement,
    )
    if embedding_fails:
        with pytest.raises(TimeoutError, match="embedding request"):
            await operation
        assert events == ["embed"]
    else:
        await operation
        expected = ["embed", "mark"]
        if generation is None:
            expected.append("delete")
            storage.prepare_document_publication.assert_not_called()
        else:
            storage.prepare_document_publication.assert_called_once()
        assert events == [*expected, "check", "write"]


@pytest.mark.asyncio
async def test_index_document_from_binary_delegates_to_indexer() -> None:
    from knowledge_engine.services.document_service import DocumentService

    storage_backend = MagicMock()
    embed_model = object()
    indexer = MagicMock()
    indexer.index_from_binary.return_value = {
        "indexed_count": 2,
        "index_name": "wegent_kb_1",
        "status": "success",
        "chunks_data": [{"chunk_index": 0}, {"chunk_index": 1}],
    }

    service = DocumentService(storage_backend=storage_backend)
    ingestion_preparation = IngestionPreparation(
        normalized_splitter_config=normalize_splitter_config({"type": "smart"}),
        ingestion_metadata={
            "chunk_strategy": "flat",
            "format_enhancement": "file_aware",
        },
    )

    with (
        patch(
            "knowledge_engine.services.document_service.prepare_ingestion",
            return_value=ingestion_preparation,
        ) as prepare_ingestion,
        patch(
            "knowledge_engine.services.document_service.DocumentIndexer",
            return_value=indexer,
        ),
    ):
        result = await service.index_document_from_binary(
            knowledge_id="1",
            binary_data=b"hello world",
            source_file="report.pdf",
            file_extension=".pdf",
            embed_model=embed_model,
            user_id=7,
            splitter_config={
                "type": "sentence",
                "chunk_size": 256,
                "chunk_overlap": 32,
            },
            document_id=9,
        )

    prepare_ingestion.assert_called_once_with(
        {
            "type": "sentence",
            "chunk_size": 256,
            "chunk_overlap": 32,
        },
        file_extension=".pdf",
    )
    assert result == {
        "doc_ref": "9",
        "knowledge_id": "1",
        "source_file": "report.pdf",
        "chunk_count": 2,
        "index_name": "wegent_kb_1",
        "status": "success",
        "created_at": result["created_at"],
        "chunks_data": [{"chunk_index": 0}, {"chunk_index": 1}],
        "indexed_count": 2,
    }
    indexer.index_from_binary.assert_called_once()
    call_kwargs = indexer.index_from_binary.call_args.kwargs
    chunk_metadata = call_kwargs["chunk_metadata"]
    assert chunk_metadata.knowledge_id == "1"
    assert chunk_metadata.doc_ref == "9"
    assert chunk_metadata.source_file == "report.pdf"
    assert call_kwargs["binary_data"] == b"hello world"
    assert call_kwargs["file_extension"] == ".pdf"
    assert call_kwargs["user_id"] == 7


@pytest.mark.asyncio
async def test_index_document_from_binary_uses_normalized_splitter_contract() -> None:
    from knowledge_engine.services.document_service import DocumentService

    storage_backend = MagicMock()
    embed_model = object()
    indexer = MagicMock()
    indexer.index_from_binary.return_value = {
        "indexed_count": 1,
        "index_name": "wegent_kb_1",
        "status": "success",
        "chunks_data": [{"chunk_index": 0}],
    }

    service = DocumentService(storage_backend=storage_backend)

    with (
        patch(
            "knowledge_engine.services.document_service.prepare_ingestion",
            return_value=IngestionPreparation(
                normalized_splitter_config=normalize_splitter_config({"type": "smart"}),
                ingestion_metadata={
                    "chunk_strategy": "flat",
                    "format_enhancement": "file_aware",
                },
            ),
        ) as prepare_ingestion,
        patch(
            "knowledge_engine.services.document_service.DocumentIndexer",
            return_value=indexer,
        ) as document_indexer_cls,
    ):
        await service.index_document_from_binary(
            knowledge_id="1",
            binary_data=b"hello world",
            source_file="notes.md",
            file_extension=".md",
            embed_model=embed_model,
            user_id=7,
            splitter_config={"type": "smart"},
            document_id=9,
        )

    prepare_ingestion.assert_called_once_with(
        {"type": "smart"},
        file_extension=".md",
    )
    assert document_indexer_cls.call_args.kwargs["splitter_config"] == {
        "chunk_strategy": "flat",
        "format_enhancement": "file_aware",
        "flat_config": {
            "chunk_size": 1024,
            "chunk_overlap": 50,
            "separator": "\n\n",
        },
        "markdown_enhancement": {"enabled": True},
        "legacy_type": "smart",
    }


@pytest.mark.asyncio
async def test_delete_document_delegates_to_storage_backend() -> None:
    from knowledge_engine.services.document_service import DocumentService

    storage_backend = MagicMock()
    storage_backend.delete_document.return_value = {
        "doc_ref": "doc-1",
        "knowledge_id": "1",
        "deleted_chunks": 3,
        "status": "success",
    }
    service = DocumentService(storage_backend=storage_backend)

    result = await service.delete_document(
        knowledge_id="1",
        doc_ref="doc-1",
        user_id=5,
    )

    assert result == {
        "doc_ref": "doc-1",
        "knowledge_id": "1",
        "deleted_chunks": 3,
        "status": "success",
    }
    storage_backend.delete_document.assert_called_once_with(
        knowledge_id="1",
        doc_ref="doc-1",
        user_id=5,
    )
