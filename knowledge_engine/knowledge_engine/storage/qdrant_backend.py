# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Qdrant storage backend implementation.

Supported retrieval modes:
- vector: Pure vector similarity search using embeddings

Note on non-vector retrieval support:
- Current implementation only supports vector search
- Qdrant's newer versions (1.7+) do support full-text search via BM42 algorithm
  and hybrid search capabilities, but this implementation does not yet utilize them
- For keyword or hybrid search needs, use Elasticsearch backend instead
- Future enhancement: Add BM42/hybrid search support when upgrading Qdrant integration
"""

import logging
from typing import Any, ClassVar, Dict, List, Optional

from llama_index.core import StorageContext, VectorStoreIndex
from llama_index.core.schema import BaseNode
from llama_index.core.vector_stores import ExactMatchFilter, MetadataFilters
from llama_index.core.vector_stores.types import (
    VectorStoreQuery,
    VectorStoreQueryMode,
)
from qdrant_client import QdrantClient
from qdrant_client.http import models as qdrant_models

from knowledge_engine.retrieval.filters import (
    filter_chunk_records,
    group_scoped_document_refs,
    parse_metadata_filters,
)
from knowledge_engine.retrieval.search_hints import resolve_search_queries
from knowledge_engine.storage.base import BaseStorageBackend
from knowledge_engine.storage.capabilities import STORAGE_BACKEND_SPECS
from knowledge_engine.storage.chunk_metadata import ChunkMetadata
from knowledge_engine.storage.index_writes import (
    INDEX_GENERATION_METADATA_KEY,
    check_index_write,
    index_replacement_generation,
    index_write_guarded,
)
from knowledge_engine.storage.qdrant_vector_store import (
    ReadyQdrantVectorStore as QdrantVectorStore,
)
from shared.event_reporting.operations import storage_fact
from shared.knowledge_contracts import RetrievalScope

logger = logging.getLogger(__name__)


class QdrantBackend(BaseStorageBackend):
    """
    Qdrant storage backend implementation.

    Supported retrieval modes:
    - vector: Pure vector similarity search (default and only mode)

    Note on non-vector retrieval support:
    - Current implementation only supports vector search
    - Qdrant's newer versions (1.7+) do support full-text search via BM42 algorithm
      and hybrid search capabilities, but this implementation does not yet utilize them
    - For keyword or hybrid search needs, use Elasticsearch backend instead
    - Future enhancement: Add BM42/hybrid search support when upgrading Qdrant integration

    Class Attributes:
        SUPPORTED_RETRIEVAL_METHODS: List of supported retrieval method names
        INDEX_PREFIX: Prefix for rolling collection names
    """

    # Qdrant only supports vector search
    SUPPORTED_RETRIEVAL_METHODS: ClassVar[List[str]] = list(
        STORAGE_BACKEND_SPECS["qdrant"].retrieval_methods
    )
    supports_retrieval_scope: ClassVar[bool] = True
    event_storage_type: ClassVar[str] = "qdrant"

    # Override INDEX_PREFIX for Qdrant collections
    INDEX_PREFIX: ClassVar[str] = "collection"

    def __init__(self, config: Dict):
        """
        Initialize Qdrant backend.

        Args:
            config: Storage configuration dict containing:
                - url: Qdrant server URL (e.g., "http://localhost:6333")
                - apiKey: Optional API key for Qdrant Cloud
                - indexStrategy: Index/collection naming strategy
                - ext: Additional config (e.g., vector_size, distance)
        """
        super().__init__(config)

        # Get vector configuration from ext (used by QdrantVectorStore for auto-creation)
        self.vector_size = self.ext.get("vector_size", 1536)  # Default for OpenAI
        self.distance = self.ext.get("distance", "Cosine")  # Cosine, Euclid, Dot

        # Initialize Qdrant client
        if self.api_key:
            # Qdrant Cloud connection
            self.client = QdrantClient(
                url=self.url,
                api_key=self.api_key,
                **(
                    {"timeout": config["request_timeout"]}
                    if "request_timeout" in config
                    else {}
                ),
            )
        else:
            # Local Qdrant connection
            self.client = QdrantClient(
                url=self.url,
                **(
                    {"timeout": config["request_timeout"]}
                    if "request_timeout" in config
                    else {}
                ),
            )

    def create_vector_store(self, collection_name: str):
        """
        Create Qdrant vector store.

        LlamaIndex's QdrantVectorStore automatically creates the collection
        if it doesn't exist when adding nodes.

        Args:
            collection_name: Name of the collection

        Returns:
            QdrantVectorStore instance
        """
        return QdrantVectorStore(
            client=self.client,
            collection_name=collection_name,
        )

    @storage_fact("qdrant", "index")
    def index_with_metadata(
        self,
        nodes: List[BaseNode],
        chunk_metadata: ChunkMetadata,
        embed_model,
        **kwargs,
    ) -> Dict:
        """
        Index nodes into Qdrant.

        Note: Metadata is already applied to nodes by the indexer layer via
        chunk_metadata.apply_to_nodes() before calling this method.

        Args:
            nodes: List of nodes to index (metadata already applied)
            chunk_metadata: ChunkMetadata instance containing document metadata
            embed_model: Embedding model
            **kwargs: Additional parameters (e.g., user_id for per_user strategy)

        Returns:
            Indexing result dict
        """
        # Get collection name
        collection_name = self.get_index_name(chunk_metadata.knowledge_id, **kwargs)

        # Index nodes (LlamaIndex auto-creates collection if needed)
        vector_store = self.create_vector_store(collection_name)
        storage_context = StorageContext.from_defaults(vector_store=vector_store)

        nodes_for_embedding = self.prepare_nodes_for_embedding(nodes)
        VectorStoreIndex(
            nodes_for_embedding,
            storage_context=storage_context,
            embed_model=embed_model,
            show_progress=True,
            **({"insert_batch_size": 64} if index_write_guarded() else {}),
        )

        return {
            "indexed_count": len(nodes),
            "index_name": collection_name,
            "status": "success",
        }

    @storage_fact("qdrant", "retrieve")
    def retrieve(
        self,
        knowledge_id: str,
        query: str,
        embed_model,
        retrieval_setting: Dict[str, Any],
        scope: Optional[RetrievalScope] = None,
        metadata_condition: Optional[Dict[str, Any]] = None,
        **kwargs,
    ) -> Dict:
        """
        Retrieve nodes from Qdrant (Dify-style API).

        Uses LlamaIndex's VectorStoreQuery with DEFAULT mode (vector search only).

        Args:
            knowledge_id: Knowledge base ID
            query: Search query
            embed_model: Embedding model
            retrieval_setting: Dict with:
                - top_k: Maximum number of results
                - score_threshold: Minimum similarity score (0-1)
                - retrieval_mode: Only 'vector' is supported
            metadata_condition: Optional metadata filtering
            **kwargs: Additional parameters

        Returns:
            Retrieval result dict

        Raises:
            ValueError: If retrieval_mode is not 'vector'
        """
        collection_name = self.get_index_name(knowledge_id, **kwargs)
        # Increased default top_k from 5 to 20 for better RAG coverage
        top_k = retrieval_setting.get("top_k", 20)
        score_threshold = retrieval_setting.get("score_threshold", 0.7)
        retrieval_mode = retrieval_setting.get("retrieval_mode", "vector")

        # Validate retrieval mode - Qdrant only supports vector search
        if retrieval_mode not in self.SUPPORTED_RETRIEVAL_METHODS:
            raise ValueError(
                f"Qdrant does not support '{retrieval_mode}' retrieval mode. "
                f"Supported modes: {self.SUPPORTED_RETRIEVAL_METHODS}. "
                f"For keyword or hybrid search, use Elasticsearch backend."
            )

        # Create vector store
        vector_store = self.create_vector_store(collection_name)

        # Build metadata filters
        filters = self._build_metadata_filters(knowledge_id, metadata_condition)

        resolved_queries = resolve_search_queries(query, retrieval_setting)

        # Generate query embedding
        query_embedding = embed_model.get_query_embedding(resolved_queries.dense_query)

        # Create VectorStoreQuery (vector mode only)
        vs_query = VectorStoreQuery(
            query_str=resolved_queries.dense_query,
            query_embedding=query_embedding,
            similarity_top_k=top_k,
            mode=VectorStoreQueryMode.DEFAULT,
            filters=filters,
        )
        native_filter = self._build_scoped_native_filter(
            vector_store=vector_store,
            query=vs_query,
            scope=scope,
        )

        logger.info(
            "[Qdrant] retrieve: collection=%s, mode=%s, top_k=%s, score_threshold=%s, dense_query=%s",
            collection_name,
            retrieval_mode,
            top_k,
            score_threshold,
            resolved_queries.dense_query,
        )

        # Execute query
        query_kwargs = {"qdrant_filters": native_filter} if native_filter else {}
        result = vector_store.query(vs_query, **query_kwargs)

        # Process results
        return self._process_query_results(result, score_threshold)

    def _build_metadata_filters(
        self, knowledge_id: str, metadata_condition: Optional[Dict[str, Any]] = None
    ):
        """
        Build metadata filters from condition dict.

        Args:
            knowledge_id: Knowledge base ID (always filtered)
            metadata_condition: Optional additional metadata conditions

        Returns:
            MetadataFilters object
        """
        return parse_metadata_filters(knowledge_id, metadata_condition)

    def _build_scoped_native_filter(
        self,
        *,
        vector_store: QdrantVectorStore,
        query: VectorStoreQuery,
        scope: Optional[RetrievalScope],
    ) -> qdrant_models.Filter | None:
        if not scope or not scope.document_ids:
            return None

        base_filter = vector_store._build_query_filter(query)
        must: List[Any] = [self._scope_condition(scope)]
        if base_filter is not None:
            must.insert(0, base_filter)

        return qdrant_models.Filter(must=must)

    @staticmethod
    def _scope_condition(scope: RetrievalScope, *, include_legacy_ref: bool = False):
        groups = group_scoped_document_refs(
            scope, include_legacy_ref=include_legacy_ref
        )
        conditions = []
        for generation, refs in groups.items():
            match = qdrant_models.FieldCondition(
                key="doc_ref", match=qdrant_models.MatchAny(any=refs)
            )
            if generation is None:
                conditions.append(match)
            else:
                conditions.append(
                    qdrant_models.Filter(
                        must=[
                            match,
                            qdrant_models.FieldCondition(
                                key=INDEX_GENERATION_METADATA_KEY,
                                match=qdrant_models.MatchValue(value=generation),
                            ),
                        ]
                    )
                )
        return (
            conditions[0]
            if len(conditions) == 1
            else qdrant_models.Filter(should=conditions)
        )

    def _process_query_results(
        self,
        result,
        score_threshold: float,
    ) -> Dict:
        """
        Process VectorStoreQueryResult into Dify-compatible format.

        Args:
            result: VectorStoreQueryResult from LlamaIndex
            score_threshold: Minimum relevance score (0-1)

        Returns:
            Dict with 'records' list in Dify-compatible format
        """
        # Handle empty results
        if not result.nodes:
            return {"records": []}

        # Process results (Dify-compatible format)
        results = []
        similarities = result.similarities or []

        for i, node in enumerate(result.nodes):
            score = (
                similarities[i]
                if i < len(similarities) and similarities[i] is not None
                else 0.0
            )

            # Qdrant with cosine similarity returns scores in 0-1 range
            if score >= score_threshold:
                results.append(
                    {
                        "content": self.get_node_display_text(node),
                        "score": float(score),
                        "title": node.metadata.get("source_file", ""),
                        "metadata": node.metadata,
                    }
                )

        return {"records": results}

    @storage_fact("qdrant", "delete_document")
    def delete_document(self, knowledge_id: str, doc_ref: str, **kwargs) -> Dict:
        """
        Delete document from Qdrant using LlamaIndex API.

        Uses delete_nodes with metadata filters to remove all chunks
        with matching doc_ref.

        Args:
            knowledge_id: Knowledge base ID
            doc_ref: Document reference ID (doc_xxx format)
            **kwargs: Additional parameters

        Returns:
            Deletion result dict
        """
        collection_name = self.get_index_name(knowledge_id, **kwargs)

        # A knowledge base that was never written has no collection yet, and a
        # repeated delete finds nothing left. Both mean "no chunks to remove",
        # so report the idempotent result instead of a missing-collection error.
        if not self.client.collection_exists(collection_name):
            self.delete_parent_nodes(knowledge_id, doc_ref, **kwargs)
            return {
                "doc_ref": doc_ref,
                "knowledge_id": knowledge_id,
                "deleted_chunks": 0,
                "status": "deleted",
            }

        if index_replacement_generation() is not None:
            filters = self._replacement_delete_filter(knowledge_id, doc_ref)
            deleted_count = self.client.count(
                collection_name, count_filter=filters
            ).count
            check_index_write()
            self.client.delete(collection_name, points_selector=filters, wait=True)
        else:
            vector_store = self.create_vector_store(collection_name)
            metadata_filters = self._build_doc_ref_filters(knowledge_id, doc_ref)
            deleted_count = len(vector_store.get_nodes(filters=metadata_filters))
            check_index_write()
            vector_store.delete_nodes(filters=metadata_filters)
        self.delete_parent_nodes(knowledge_id, doc_ref, **kwargs)

        return {
            "doc_ref": doc_ref,
            "knowledge_id": knowledge_id,
            "deleted_chunks": deleted_count,
            "status": "deleted",
        }

    def delete_knowledge(self, knowledge_id: str, **kwargs) -> Dict:
        """Delete all chunks and parent nodes for a knowledge base."""
        collection_name = self.get_index_name(knowledge_id, **kwargs)
        parent_collection_name = self.get_parent_store_name(knowledge_id, **kwargs)

        deleted_chunks = self._delete_collection_by_knowledge_id(
            collection_name,
            knowledge_id,
        )
        deleted_parent_nodes = self._delete_collection_by_knowledge_id(
            parent_collection_name,
            knowledge_id,
        )

        return {
            "knowledge_id": knowledge_id,
            "deleted_chunks": deleted_chunks,
            "deleted_parent_nodes": deleted_parent_nodes,
            "status": "deleted",
        }

    def drop_knowledge_index(self, knowledge_id: str, **kwargs) -> Dict:
        """Physically drop the backing collection for a dedicated KB strategy."""
        self._ensure_can_drop_physical_index()
        collection_name = self.get_index_name(knowledge_id, **kwargs)
        parent_collection_name = self.get_parent_store_name(knowledge_id, **kwargs)

        if self.client.collection_exists(collection_name):
            self.client.delete_collection(collection_name=collection_name)

        dropped_parent_collection = False
        if self.client.collection_exists(parent_collection_name):
            self.client.delete_collection(collection_name=parent_collection_name)
            dropped_parent_collection = True

        return {
            "knowledge_id": knowledge_id,
            "collection_name": collection_name,
            "dropped_parent_collection": dropped_parent_collection,
            "status": "dropped",
        }

    def delete_parent_nodes(self, knowledge_id: str, doc_ref: str, **kwargs) -> int:
        collection_name = self.get_parent_store_name(knowledge_id, **kwargs)
        if not self.client.collection_exists(collection_name):
            return 0

        scroll_filter = self._replacement_delete_filter(
            knowledge_id, doc_ref, parents=True
        )
        check_index_write()
        self.client.delete(
            collection_name=collection_name,
            points_selector=qdrant_models.FilterSelector(filter=scroll_filter),
            wait=True,
        )
        return 0

    @staticmethod
    def _replacement_delete_filter(
        knowledge_id: str, doc_ref: str, *, parents: bool = False
    ):
        filters = qdrant_models.Filter(
            must=[
                qdrant_models.FieldCondition(
                    key="knowledge_id",
                    match=qdrant_models.MatchValue(value=knowledge_id),
                ),
                qdrant_models.FieldCondition(
                    key="doc_ref",
                    match=qdrant_models.MatchValue(value=doc_ref),
                ),
            ]
        )
        if (generation := index_replacement_generation()) is not None:
            key = (
                f"metadata.{INDEX_GENERATION_METADATA_KEY}"
                if parents
                else INDEX_GENERATION_METADATA_KEY
            )
            filters.must_not = [
                qdrant_models.FieldCondition(
                    key=key, range=qdrant_models.Range(gt=generation)
                )
            ]
        return filters

    def _delete_collection_by_knowledge_id(
        self,
        collection_name: str,
        knowledge_id: str,
    ) -> int:
        if not self.client.collection_exists(collection_name):
            return 0

        scroll_filter = qdrant_models.Filter(
            must=[
                qdrant_models.FieldCondition(
                    key="knowledge_id",
                    match=qdrant_models.MatchValue(value=knowledge_id),
                )
            ]
        )

        all_points = []
        offset = None
        while True:
            results, offset = self.client.scroll(
                collection_name=collection_name,
                scroll_filter=scroll_filter,
                limit=1000,
                offset=offset,
                with_payload=True,
                with_vectors=False,
            )
            all_points.extend(results)
            if offset is None or len(results) == 0:
                break

        check_index_write()
        self.client.delete(
            collection_name=collection_name,
            points_selector=qdrant_models.FilterSelector(filter=scroll_filter),
            wait=True,
        )
        return len(all_points)

    def get_document(self, knowledge_id: str, doc_ref: str, **kwargs) -> Dict:
        """
        Get document details from Qdrant using LlamaIndex API.

        Uses get_nodes with metadata filters to retrieve all chunks
        with matching doc_ref.

        Args:
            knowledge_id: Knowledge base ID
            doc_ref: Document reference ID (doc_xxx format)
            **kwargs: Additional parameters

        Returns:
            Document details dict with chunks
        """
        collection_name = self.get_index_name(knowledge_id, **kwargs)
        vector_store = self.create_vector_store(collection_name)

        # Build filters to match the document
        filters = self._build_doc_ref_filters(knowledge_id, doc_ref)

        # Get nodes using LlamaIndex API
        nodes = vector_store.get_nodes(filters=filters)

        if not nodes:
            raise ValueError(f"Document {doc_ref} not found")

        # Extract chunks and sort by chunk_index
        chunks = []
        source_file = None
        for node in nodes:
            metadata = node.metadata

            if source_file is None:
                source_file = metadata.get("source_file")

            chunks.append(
                {
                    "chunk_index": metadata.get("chunk_index"),
                    "content": self.get_node_display_text(node),
                    "metadata": metadata,
                }
            )

        # Sort by chunk_index
        chunks.sort(key=lambda x: x.get("chunk_index", 0))

        return {
            "doc_ref": doc_ref,
            "knowledge_id": knowledge_id,
            "source_file": source_file,
            "chunk_count": len(chunks),
            "chunks": chunks,
        }

    def _build_doc_ref_filters(self, knowledge_id: str, doc_ref: str):
        """
        Build metadata filters for document reference lookup.

        Args:
            knowledge_id: Knowledge base ID
            doc_ref: Document reference ID (doc_xxx format)

        Returns:
            MetadataFilters object for filtering by knowledge_id and doc_ref
        """
        return MetadataFilters(
            filters=[
                ExactMatchFilter(key="knowledge_id", value=knowledge_id),
                ExactMatchFilter(key="doc_ref", value=doc_ref),
            ],
            condition="and",
        )

    def list_documents(
        self, knowledge_id: str, page: int = 1, page_size: int = 20, **kwargs
    ) -> Dict:
        """
        List documents in Qdrant collection.

        Uses Qdrant's scroll API to aggregate documents by doc_ref.
        Note: This uses native Qdrant API as LlamaIndex doesn't provide
        aggregation functionality.

        Args:
            knowledge_id: Knowledge base ID
            page: Page number
            page_size: Page size
            **kwargs: Additional parameters

        Returns:
            Document list dict
        """
        collection_name = self.get_index_name(knowledge_id, **kwargs)

        # Use Qdrant scroll to get all points with matching knowledge_id
        # Then aggregate by doc_ref in Python
        scroll_filter = qdrant_models.Filter(
            must=[
                qdrant_models.FieldCondition(
                    key="knowledge_id",
                    match=qdrant_models.MatchValue(value=knowledge_id),
                )
            ]
        )

        # Scroll through all matching points
        all_points = []
        offset = None
        while True:
            results, offset = self.client.scroll(
                collection_name=collection_name,
                scroll_filter=scroll_filter,
                limit=1000,
                offset=offset,
                with_payload=True,
                with_vectors=False,
            )
            all_points.extend(results)
            if offset is None:
                break

        # Aggregate by doc_ref
        doc_map: Dict[str, Dict] = {}
        for point in all_points:
            payload = point.payload or {}
            doc_ref = payload.get("doc_ref")
            if not doc_ref:
                continue

            if doc_ref not in doc_map:
                doc_map[doc_ref] = {
                    "doc_ref": doc_ref,
                    "source_file": payload.get("source_file"),
                    "chunk_count": 0,
                    "created_at": payload.get("created_at"),
                }
            doc_map[doc_ref]["chunk_count"] += 1

        # Convert to list and sort by created_at
        all_docs = list(doc_map.values())
        all_docs.sort(key=lambda x: x.get("created_at") or "", reverse=True)

        # Pagination
        total = len(all_docs)
        start = (page - 1) * page_size
        end = start + page_size
        documents = all_docs[start:end]

        return {
            "documents": documents,
            "total": total,
            "page": page,
            "page_size": page_size,
            "knowledge_id": knowledge_id,
        }

    def test_connection(self) -> bool:
        """
        Test connection to Qdrant.

        Returns:
            True if connection successful, False otherwise
        """
        try:
            # Try to get collections list as a connection test
            self.client.get_collections()
            return True
        except Exception:
            return False

    def get_all_chunks(
        self,
        knowledge_id: str,
        max_chunks: int = 10000,
        metadata_condition: Optional[Dict[str, Any]] = None,
        scope: Optional[RetrievalScope] = None,
        **kwargs,
    ) -> List[Dict[str, Any]]:
        """
        Get all chunks from a knowledge base in Qdrant.

        Uses scroll API to efficiently retrieve all chunks for a knowledge base.

        Args:
            knowledge_id: Knowledge base ID
            max_chunks: Maximum number of chunks to retrieve (safety limit)
            **kwargs: Additional parameters (e.g., user_id for per_user strategy)

        Returns:
            List of chunk dicts with content, title, chunk_id, doc_ref, metadata
        """
        collection_name = self.get_index_name(knowledge_id, **kwargs)

        # Build filter for knowledge_id
        must: List[Any] = [
            qdrant_models.FieldCondition(
                key="knowledge_id",
                match=qdrant_models.MatchValue(value=knowledge_id),
            )
        ]
        if scope is not None and scope.document_ids is not None:
            must.append(self._scope_condition(scope, include_legacy_ref=True))

        scroll_filter = qdrant_models.Filter(must=must)

        try:
            # Check if collection exists
            try:
                self.client.get_collection(collection_name)
            except Exception:
                return []

            # Scroll through all matching points
            all_points = []
            offset = None
            batch_size = min(1000, max_chunks)

            while len(all_points) < max_chunks:
                results, offset = self.client.scroll(
                    collection_name=collection_name,
                    scroll_filter=scroll_filter,
                    limit=batch_size,
                    offset=offset,
                    with_payload=True,
                    with_vectors=False,
                )
                all_points.extend(results)
                if offset is None or len(results) == 0:
                    break

            # Convert to chunk format
            chunks = []
            for point in all_points[:max_chunks]:
                payload = point.payload or {}

                # Normalize content to plain text. Qdrant stores the original
                # LlamaIndex node payload in `_node_content`, which may be a
                # serialized TextNode JSON. We use extract_chunk_text to
                # extract the human-readable `text` field and drop internal
                # fields (id_, relationships, embeddings, etc.).
                raw_content = payload.get("_node_content", "")
                fallback_content = self.extract_chunk_text(raw_content)

                chunks.append(
                    {
                        "content": self.get_display_text_from_metadata(
                            payload,
                            fallback=fallback_content,
                        ),
                        "title": payload.get("source_file", ""),
                        "chunk_id": payload.get("chunk_index", 0),
                        "doc_ref": payload.get("doc_ref", ""),
                        "metadata": payload,
                    }
                )

            # Sort by doc_ref and chunk_index
            chunks.sort(key=lambda x: (x.get("doc_ref", ""), x.get("chunk_id", 0)))

            return filter_chunk_records(chunks, metadata_condition)

        except Exception as e:
            # Log error but return empty list to allow fallback to RAG
            import logging

            logger = logging.getLogger(__name__)
            logger.warning(
                f"[Qdrant] Failed to get all chunks for KB {knowledge_id}: {e}"
            )
            return []

    def save_parent_nodes(
        self,
        knowledge_id: str,
        parent_nodes: List[BaseNode],
        **kwargs,
    ) -> Dict[str, Any]:
        if not parent_nodes:
            return {"stored_count": 0}

        collection_name = self.get_parent_store_name(knowledge_id, **kwargs)
        if not self.client.collection_exists(collection_name):
            check_index_write()
            self.client.create_collection(
                collection_name=collection_name,
                vectors_config=qdrant_models.VectorParams(
                    size=1,
                    distance=qdrant_models.Distance.COSINE,
                ),
            )
        elif not index_write_guarded():
            doc_ref = parent_nodes[0].metadata.get("doc_ref")
            if doc_ref:
                self.delete_parent_nodes(
                    knowledge_id=knowledge_id,
                    doc_ref=doc_ref,
                    **kwargs,
                )

        points = [
            qdrant_models.PointStruct(
                id=node.node_id,
                vector=[0.0],
                payload={
                    "parent_node_id": node.node_id,
                    "knowledge_id": knowledge_id,
                    "doc_ref": node.metadata.get("doc_ref"),
                    "source_file": node.metadata.get("source_file"),
                    "content": self.get_node_display_text(node),
                    "title": node.metadata.get("source_file", ""),
                    "metadata": node.metadata,
                },
            )
            for node in parent_nodes
        ]
        batch_size = 64 if index_write_guarded() else len(points)
        for start in range(0, len(points), batch_size):
            check_index_write()
            self.client.upsert(
                collection_name=collection_name,
                points=points[start : start + batch_size],
                wait=True,
            )
        return {"stored_count": len(parent_nodes)}

    def get_parent_nodes(
        self,
        knowledge_id: str,
        parent_node_ids: List[str],
        **kwargs,
    ) -> Dict[str, Dict[str, Any]]:
        collection_name = self.get_parent_store_name(knowledge_id, **kwargs)
        if not parent_node_ids or not self.client.collection_exists(collection_name):
            return {}

        parent_records: Dict[str, Dict[str, Any]] = {}
        for parent_node_id in parent_node_ids:
            scroll_filter = qdrant_models.Filter(
                must=[
                    qdrant_models.FieldCondition(
                        key="knowledge_id",
                        match=qdrant_models.MatchValue(value=knowledge_id),
                    ),
                    qdrant_models.FieldCondition(
                        key="parent_node_id",
                        match=qdrant_models.MatchValue(value=parent_node_id),
                    ),
                ]
            )
            records, _ = self.client.scroll(
                collection_name=collection_name,
                scroll_filter=scroll_filter,
                limit=1,
                with_payload=True,
                with_vectors=False,
            )
            if not records:
                continue
            payload = records[0].payload or {}
            parent_records[parent_node_id] = {
                "content": payload.get("content", ""),
                "title": payload.get("title", ""),
                "metadata": payload.get("metadata", {}),
            }

        return parent_records
