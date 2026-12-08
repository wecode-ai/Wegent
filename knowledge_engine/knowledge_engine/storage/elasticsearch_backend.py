# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Elasticsearch storage backend implementation.

Supported retrieval modes:
- vector: Pure vector similarity search using embeddings
- keyword: Pure BM25 keyword search (full-text search)
- hybrid: Combined vector + BM25 search with configurable weights
"""

import asyncio
import logging
from typing import Any, Callable, ClassVar, Dict, List, Optional

from elasticsearch import AsyncElasticsearch, Elasticsearch, helpers
from elasticsearch.helpers.vectorstore._async.strategies import (
    AsyncBM25Strategy,
    AsyncDenseVectorStrategy,
)
from llama_index.core import StorageContext
from llama_index.core.schema import BaseNode
from llama_index.core.vector_stores import ExactMatchFilter, MetadataFilters
from llama_index.core.vector_stores.types import (
    VectorStoreQuery,
    VectorStoreQueryMode,
)
from llama_index.vector_stores.elasticsearch import ElasticsearchStore

from knowledge_engine.retrieval.filters import (
    build_elasticsearch_filters,
    filter_chunk_records,
)
from knowledge_engine.retrieval.search_hints import (
    ResolvedSearchQueries,
    format_sparse_query_for_elasticsearch,
    resolve_search_queries,
)
from knowledge_engine.storage.base import BaseStorageBackend
from knowledge_engine.storage.base import CheckedVectorStoreIndex as VectorStoreIndex
from knowledge_engine.storage.capabilities import STORAGE_BACKEND_SPECS
from knowledge_engine.storage.chunk_metadata import ChunkMetadata
from knowledge_engine.storage.elasticsearch_cleanup import delete_matching_chunks
from knowledge_engine.storage.elasticsearch_clients import managed_es_client
from knowledge_engine.storage.index_writes import (
    check_index_write,
    index_write_guarded,
)
from shared.event_reporting.operations import storage_fact
from shared.knowledge_contracts import RetrievalScope
from shared.telemetry.decorators import add_span_event

logger = logging.getLogger(__name__)


class ElasticsearchBackend(BaseStorageBackend):
    """Elasticsearch vector, keyword and hybrid retrieval operations."""

    # Class-level constant defining supported retrieval methods
    event_storage_type: ClassVar[str] = "elasticsearch"
    SUPPORTED_RETRIEVAL_METHODS: ClassVar[List[str]] = list(
        STORAGE_BACKEND_SPECS["elasticsearch"].retrieval_methods
    )
    TEXT_FIELD: ClassVar[str] = "content"
    PHRASE_HINT_BOOST: ClassVar[float] = 3.0
    KEYWORD_HINT_BOOST: ClassVar[float] = 1.0
    supports_retrieval_scope: ClassVar[bool] = True

    # Uses default INDEX_PREFIX = "index" from base class

    def __init__(self, config: Dict):
        """Initialize Elasticsearch backend."""
        super().__init__(config)

        # Build connection kwargs for native Elasticsearch client
        # (used in list_documents and test_connection)
        self.es_kwargs = {}
        if "request_timeout" in config:
            self.es_kwargs.update(
                request_timeout=config["request_timeout"], max_retries=0
            )
        if self.username and self.password:
            self.es_kwargs["basic_auth"] = (self.username, self.password)
        elif self.api_key:
            self.es_kwargs["api_key"] = self.api_key

    def create_vector_store(
        self, index_name: str, retrieval_mode: str = "vector"
    ) -> ElasticsearchStore:
        """Create Elasticsearch vector store with appropriate retrieval strategy."""
        # Select retrieval strategy based on mode
        if retrieval_mode == "keyword":
            # Pure BM25 keyword search
            retrieval_strategy = AsyncBM25Strategy()
        elif retrieval_mode == "hybrid":
            # Hybrid search: vector + BM25 with linear combination
            # Note: rrf=False uses linear combination instead of RRF fusion
            # RRF requires Elasticsearch paid license (Platinum/Enterprise)
            retrieval_strategy = AsyncDenseVectorStrategy(
                hybrid=True, rrf=False, text_field="content"
            )
        else:
            # Default: Pure vector search
            retrieval_strategy = AsyncDenseVectorStrategy(hybrid=False)

        # Preserve the connection check while owning its temporary sync client.
        with managed_es_client(
            Elasticsearch(self.url, **self.es_kwargs)
        ) as sync_client:
            sync_client.info()

        async_client = AsyncElasticsearch(self.url, **self.es_kwargs)
        try:
            return ElasticsearchStore(
                index_name=index_name,
                es_client=async_client,
                es_url=self.url,
                retrieval_strategy=retrieval_strategy,
            )
        except BaseException:
            try:
                asyncio.get_event_loop().run_until_complete(async_client.close())
            except BaseException as error:
                logger.error(
                    "Elasticsearch constructor cleanup failed: error_type=%s",
                    type(error).__name__,
                )
            raise

    @storage_fact("elasticsearch", "index")
    def index_with_metadata(
        self,
        nodes: List[BaseNode],
        chunk_metadata: ChunkMetadata,
        embed_model,
        **kwargs,
    ) -> Dict:
        """Index nodes into Elasticsearch."""
        add_span_event(
            "elasticsearch.index_with_metadata.started",
            {
                "knowledge_id": chunk_metadata.knowledge_id,
                "doc_ref": chunk_metadata.doc_ref,
                "source_file": chunk_metadata.source_file,
                "node_count": len(nodes),
            },
        )

        # Get index name
        index_name = self.get_index_name(chunk_metadata.knowledge_id, **kwargs)

        add_span_event(
            "elasticsearch.index_name_resolved",
            {
                "index_name": index_name,
                "knowledge_id": chunk_metadata.knowledge_id,
            },
        )

        # Index nodes
        with managed_es_client(self.create_vector_store(index_name)) as vector_store:
            storage_context = StorageContext.from_defaults(vector_store=vector_store)

            add_span_event(
                "elasticsearch.vector_store_created",
                {
                    "index_name": index_name,
                },
            )

            nodes_for_embedding = self.prepare_nodes_for_embedding(nodes)
            VectorStoreIndex(
                nodes_for_embedding,
                storage_context=storage_context,
                embed_model=embed_model,
                show_progress=True,
                **({"insert_batch_size": 64} if index_write_guarded() else {}),
            )

            add_span_event(
                "elasticsearch.index_with_metadata.completed",
                {
                    "indexed_count": len(nodes),
                    "index_name": index_name,
                    "doc_ref": chunk_metadata.doc_ref,
                    "status": "success",
                },
            )

            return {
                "indexed_count": len(nodes),
                "index_name": index_name,
                "status": "success",
            }

    def publication_nodes(
        self, knowledge_id: str, node_ids: list[str], **kwargs
    ) -> dict[str, dict]:
        with managed_es_client(
            self.create_vector_store(self.get_index_name(knowledge_id, **kwargs))
        ) as store:
            return {
                node.node_id: node.metadata
                for node in store.get_nodes(node_ids=node_ids)
            }

    def prepare_document_publication(self, **kwargs) -> None:
        knowledge_id = kwargs["knowledge_id"]
        owner = {"user_id": kwargs.get("user_id")}
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as client:
            for index in (
                self.get_index_name(knowledge_id, **owner),
                self.get_parent_store_name(knowledge_id, **owner),
            ):
                if client.indices.exists(index=index):
                    result = client.indices.refresh(index=index)
                    if result.get("_shards", {}).get("failed", 0):
                        raise RuntimeError("Candidate refresh failed on a shard")
        super().prepare_document_publication(**kwargs)

    @storage_fact("elasticsearch", "retrieve")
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
        """Retrieve nodes from Elasticsearch (Dify-style API)."""
        index_name = self.get_index_name(knowledge_id, **kwargs)
        # Increased default top_k from 5 to 20 for better RAG coverage
        top_k = retrieval_setting.get("top_k", 20)
        score_threshold = retrieval_setting.get("score_threshold", 0.7)
        retrieval_mode = retrieval_setting.get("retrieval_mode", "vector")

        metadata_filter_clauses = build_elasticsearch_filters(
            knowledge_id,
            metadata_condition,
        )
        scope_filter_clauses = self._build_scope_filters(scope)
        native_filter_clauses = [*metadata_filter_clauses, *scope_filter_clauses]

        with managed_es_client(
            self.create_vector_store(index_name, retrieval_mode)
        ) as vector_store:
            # Determine query mode and parameters
            resolved_queries = resolve_search_queries(query, retrieval_setting)
            custom_query = self._build_custom_query(
                resolved_queries=resolved_queries,
                retrieval_mode=retrieval_mode,
                native_filter_clauses=native_filter_clauses,
            )
            if retrieval_mode == "keyword":
                # Pure BM25 keyword search - no embedding needed
                query_mode = VectorStoreQueryMode.TEXT_SEARCH
                query_embedding = None
                query_str = format_sparse_query_for_elasticsearch(resolved_queries)
                alpha = None
            elif retrieval_mode == "hybrid":
                # Hybrid search - needs embedding
                # alpha: 0 = pure keyword, 1 = pure vector, default 0.7 (70% vector)
                query_mode = VectorStoreQueryMode.HYBRID
                query_embedding = embed_model.get_query_embedding(
                    resolved_queries.dense_query
                )
                query_str = format_sparse_query_for_elasticsearch(resolved_queries)
                alpha = self._resolve_hybrid_alpha(retrieval_setting)
            else:
                # Default: Pure vector search
                query_mode = VectorStoreQueryMode.DEFAULT
                query_embedding = embed_model.get_query_embedding(
                    resolved_queries.dense_query
                )
                query_str = resolved_queries.dense_query
                alpha = None

            # Create VectorStoreQuery
            vs_query = VectorStoreQuery(
                query_str=query_str,
                query_embedding=query_embedding,
                similarity_top_k=top_k,
                mode=query_mode,
                filters=None,
                alpha=alpha,
            )

            logger.info(
                "[Elasticsearch] retrieve: index=%s, mode=%s, query_mode=%s, top_k=%s, score_threshold=%s, alpha=%s, hints_applied=%s, scope_filter_count=%s, phrase_count=%s, keyword_count=%s, dense_query=%s, sparse_query=%s",
                index_name,
                retrieval_mode,
                query_mode,
                top_k,
                score_threshold,
                alpha,
                custom_query is not None,
                len(scope_filter_clauses),
                len(resolved_queries.phrases),
                len(resolved_queries.keywords),
                resolved_queries.dense_query,
                query_str,
            )

            # Execute query
            result = vector_store.query(vs_query, custom_query=custom_query)

            logger.info(
                "[Elasticsearch] query result: index=%s, nodes_count=%d, top_scores=%s",
                index_name,
                len(result.nodes) if result.nodes else 0,
                result.similarities[:5] if result.similarities else None,
            )

            # Process results
            return self._process_query_results(result, score_threshold)

    def _resolve_hybrid_alpha(self, retrieval_setting: Dict[str, Any]) -> float:
        """Resolve the hybrid alpha from the configured retrieval weights."""
        vector_weight = retrieval_setting.get("vector_weight")
        keyword_weight = retrieval_setting.get("keyword_weight")

        if vector_weight is not None and keyword_weight is not None:
            total = vector_weight + keyword_weight
            if total > 0:
                return vector_weight / total

        if vector_weight is not None:
            return float(vector_weight)

        if keyword_weight is not None:
            return max(0.0, 1.0 - float(keyword_weight))

        return float(retrieval_setting.get("alpha", 0.7))

    def _build_scope_filters(
        self,
        scope: Optional[RetrievalScope],
    ) -> List[Dict[str, Any]]:
        if not scope or not scope.document_ids:
            return []

        doc_refs = scope.document_refs()
        return [{"terms": {"metadata.doc_ref.keyword": doc_refs}}]

    def _build_custom_query(
        self,
        *,
        resolved_queries: ResolvedSearchQueries,
        retrieval_mode: str,
        native_filter_clauses: List[Dict[str, Any]],
    ) -> Callable[[Dict[str, Any], Any], Dict[str, Any]] | None:
        should_clauses = (
            self._build_search_hint_should_clauses(resolved_queries)
            if retrieval_mode in {"keyword", "hybrid"}
            else []
        )
        if not should_clauses and not native_filter_clauses:
            return None

        def custom_query(
            query_body: Dict[str, Any],
            _: Any,
        ) -> Dict[str, Any]:
            self._append_knn_filter_clauses(query_body, native_filter_clauses)

            original_query = query_body.get("query")
            if not original_query and not should_clauses:
                return query_body

            if isinstance(original_query, dict) and "bool" in original_query:
                bool_query = dict(original_query["bool"])
            elif original_query:
                bool_query = {"must": [original_query]}
            else:
                bool_query = {}

            if should_clauses:
                bool_query["should"] = should_clauses
                bool_query["minimum_should_match"] = 1

            if native_filter_clauses:
                bool_query["filter"] = self._merge_filter_clauses(
                    bool_query.get("filter"),
                    native_filter_clauses,
                )

            query_body["query"] = {"bool": bool_query}
            return query_body

        return custom_query

    def _append_knn_filter_clauses(
        self,
        query_body: Dict[str, Any],
        native_filter_clauses: List[Dict[str, Any]],
    ) -> None:
        if not native_filter_clauses:
            return

        knn_query = query_body.get("knn")
        if isinstance(knn_query, dict):
            knn_query["filter"] = self._merge_filter_clauses(
                knn_query.get("filter"),
                native_filter_clauses,
            )
            return

        if isinstance(knn_query, list):
            for item in knn_query:
                if not isinstance(item, dict):
                    continue
                item["filter"] = self._merge_filter_clauses(
                    item.get("filter"),
                    native_filter_clauses,
                )

    @staticmethod
    def _merge_filter_clauses(
        existing_filter: Any,
        native_filter_clauses: List[Dict[str, Any]],
    ) -> List[Dict[str, Any]]:
        if existing_filter is None:
            return list(native_filter_clauses)
        if isinstance(existing_filter, list):
            return [*existing_filter, *native_filter_clauses]
        return [existing_filter, *native_filter_clauses]

    def _build_search_hint_should_clauses(
        self, resolved_queries: ResolvedSearchQueries
    ) -> List[Dict[str, Any]]:
        should_clauses: List[Dict[str, Any]] = []

        for phrase in resolved_queries.phrases:
            should_clauses.append(
                {
                    "match_phrase": {
                        self.TEXT_FIELD: {
                            "query": phrase,
                            "boost": self.PHRASE_HINT_BOOST,
                        }
                    }
                }
            )

        for keyword in resolved_queries.keywords:
            should_clauses.append(
                {
                    "match": {
                        self.TEXT_FIELD: {
                            "query": keyword,
                            "boost": self.KEYWORD_HINT_BOOST,
                        }
                    }
                }
            )

        return should_clauses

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

        # Get max score for normalization (for keyword search scores may not be normalized)
        similarities = result.similarities or []
        if similarities:
            max_score = max((s for s in similarities if s is not None), default=1.0)
            if max_score == 0:
                max_score = 1.0
        else:
            max_score = 1.0

        # Process results (Dify-compatible format)
        results = []
        for i, node in enumerate(result.nodes):
            score = (
                similarities[i]
                if i < len(similarities) and similarities[i] is not None
                else 0.0
            )

            # Normalize score to 0-1 range if needed
            # For vector search, scores are already normalized (cosine similarity)
            # For keyword search, scores may need normalization
            if max_score > 1.0:
                normalized_score = score / max_score
            else:
                normalized_score = score

            if normalized_score >= score_threshold:
                results.append(
                    {
                        "content": self.get_node_display_text(node),
                        "score": float(normalized_score),
                        "title": node.metadata.get("source_file", ""),
                        "metadata": node.metadata,
                    }
                )

        return {"records": results}

    @storage_fact("elasticsearch", "delete_document")
    def delete_document(self, knowledge_id: str, doc_ref: str, **kwargs) -> Dict:
        """Delete one document and its parents through scoped native SDK calls."""
        index_name = self.get_index_name(knowledge_id, **kwargs)
        parent_index_name = self.get_parent_store_name(knowledge_id, **kwargs)
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as es_client:
            deleted_count = delete_matching_chunks(
                es_client,
                index_name=index_name,
                filters=[
                    {"term": {"metadata.knowledge_id.keyword": knowledge_id}},
                    {"term": {"metadata.doc_ref.keyword": doc_ref}},
                ],
            )
            deleted_parent_nodes = delete_matching_chunks(
                es_client,
                index_name=parent_index_name,
                filters=[
                    {"term": {"knowledge_id.keyword": knowledge_id}},
                    {"term": {"doc_ref.keyword": doc_ref}},
                ],
            )
            return {
                "doc_ref": doc_ref,
                "knowledge_id": knowledge_id,
                "index_name": index_name,
                "deleted_chunks": deleted_count,
                "deleted_parent_nodes": deleted_parent_nodes,
                "status": "deleted",
            }

    def delete_knowledge(self, knowledge_id: str, **kwargs) -> Dict:
        """Delete all chunks and parent nodes for a knowledge base."""
        index_name = self.get_index_name(knowledge_id, **kwargs)
        parent_index_name = self.get_parent_store_name(knowledge_id, **kwargs)
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as es_client:

            deleted_chunks = self._delete_by_knowledge_id(
                es_client,
                index_name=index_name,
                knowledge_id=knowledge_id,
                knowledge_field="metadata.knowledge_id.keyword",
            )
            deleted_parent_nodes = self._delete_by_knowledge_id(
                es_client,
                index_name=parent_index_name,
                knowledge_id=knowledge_id,
                knowledge_field="knowledge_id.keyword",
            )

            return {
                "knowledge_id": knowledge_id,
                "deleted_chunks": deleted_chunks,
                "deleted_parent_nodes": deleted_parent_nodes,
                "status": "deleted",
            }

    def drop_knowledge_index(self, knowledge_id: str, **kwargs) -> Dict:
        """Physically drop the backing index for a dedicated KB strategy."""
        self._ensure_can_drop_physical_index()
        index_name = self.get_index_name(knowledge_id, **kwargs)
        parent_index_name = self.get_parent_store_name(knowledge_id, **kwargs)
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as es_client:

            if es_client.indices.exists(index=index_name):
                es_client.indices.delete(index=index_name)

            dropped_parent_index = False
            if es_client.indices.exists(index=parent_index_name):
                es_client.indices.delete(index=parent_index_name)
                dropped_parent_index = True

            return {
                "knowledge_id": knowledge_id,
                "index_name": index_name,
                "dropped_parent_index": dropped_parent_index,
                "status": "dropped",
            }

    def delete_parent_nodes(self, knowledge_id: str, doc_ref: str, **kwargs) -> int:
        index_name = self.get_parent_store_name(knowledge_id, **kwargs)
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as es_client:
            return delete_matching_chunks(
                es_client,
                index_name=index_name,
                filters=[
                    {"term": {"knowledge_id.keyword": knowledge_id}},
                    {"term": {"doc_ref.keyword": doc_ref}},
                ],
            )

    def _delete_by_knowledge_id(
        self,
        es_client: Elasticsearch,
        *,
        index_name: str,
        knowledge_id: str,
        knowledge_field: str,
    ) -> int:
        return delete_matching_chunks(
            es_client,
            index_name=index_name,
            filters=[{"term": {knowledge_field: knowledge_id}}],
        )

    def get_document(self, knowledge_id: str, doc_ref: str, **kwargs) -> Dict:
        """Get document details from Elasticsearch using LlamaIndex API."""
        index_name = self.get_index_name(knowledge_id, **kwargs)
        with managed_es_client(self.create_vector_store(index_name)) as vector_store:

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
        List documents in knowledge base.

        Uses metadata.doc_ref (our custom doc_xxx format) for aggregation
        to match the doc_ref returned in retrieve API metadata.
        """
        index_name = self.get_index_name(knowledge_id, **kwargs)
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as es_client:

            if not es_client.indices.exists(index=index_name):
                return {
                    "documents": [],
                    "total": 0,
                    "page": page,
                    "page_size": page_size,
                    "knowledge_id": knowledge_id,
                }

            # Aggregate by doc_ref (our custom document ID), filtered by knowledge_id
            search_body = {
                "size": 0,
                "query": {"term": {"metadata.knowledge_id.keyword": knowledge_id}},
                "aggs": {
                    "documents": {
                        "terms": {
                            "field": "metadata.doc_ref.keyword",  # Our custom doc_xxx ID
                            "size": 10000,
                        },
                        "aggs": {
                            "source_file": {
                                "terms": {
                                    "field": "metadata.source_file.keyword",
                                    "size": 1,
                                }
                            },
                            "created_at": {
                                "min": {
                                    "field": "metadata.created_at"  # date field, no .keyword
                                }
                            },
                        },
                    }
                },
            }

            response = es_client.search(index=index_name, body=search_body)

            # Process results
            all_docs = []
            for bucket in response["aggregations"]["documents"]["buckets"]:
                doc_id = bucket["key"]
                chunk_count = bucket["doc_count"]
                source_file = (
                    bucket["source_file"]["buckets"][0]["key"]
                    if bucket["source_file"]["buckets"]
                    else None
                )
                created_at = bucket.get("created_at", {}).get("value_as_string")

                all_docs.append(
                    {
                        "doc_ref": doc_id,
                        "source_file": source_file,
                        "chunk_count": chunk_count,
                        "created_at": created_at,
                    }
                )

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
        """Test connection to Elasticsearch."""
        try:
            with managed_es_client(
                Elasticsearch(self.url, **self.es_kwargs)
            ) as es_client:
                return es_client.ping()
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
        """Read and normalize chunks from one knowledge base."""
        index_name = self.get_index_name(knowledge_id, **kwargs)
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as es_client:
            user_id = kwargs.get("user_id")

            # Query all chunks for this knowledge base
            search_body: Dict[str, Any] = {
                "size": min(max_chunks, 10000),  # ES limit per request
                "query": {"term": {"metadata.knowledge_id.keyword": knowledge_id}},
                "sort": [
                    {"metadata.doc_ref.keyword": "asc"},
                    {"metadata.chunk_index": "asc"},
                ],
            }
            if scope is not None and scope.document_ids is not None:
                doc_refs = [
                    reference
                    for document_id in scope.document_refs()
                    for reference in (str(document_id), f"doc_{document_id}")
                ]
                search_body["query"] = {
                    "bool": {
                        "filter": [
                            search_body["query"],
                            {"terms": {"metadata.doc_ref.keyword": doc_refs}},
                        ]
                    }
                }

            try:
                # Check if index exists
                if not es_client.indices.exists(index=index_name):
                    return []

                response = es_client.search(index=index_name, body=search_body)

                chunks = []
                for hit in response["hits"]["hits"]:
                    source = hit.get("_source", {})
                    metadata = source.get("metadata", {})

                    # Normalize content to plain text. In most cases Elasticsearch
                    # stores human-readable text in the "content" field. However,
                    # for robustness we still pass it through extract_chunk_text
                    # to handle potential serialized node payloads.
                    raw_content = source.get("content", "")
                    fallback_content = self.extract_chunk_text(raw_content)

                    chunks.append(
                        {
                            "content": self.get_display_text_from_metadata(
                                metadata,
                                fallback=fallback_content,
                            ),
                            "title": metadata.get("source_file", ""),
                            "chunk_id": metadata.get("chunk_index", 0),
                            "doc_ref": metadata.get("doc_ref", ""),
                            "metadata": metadata,
                        }
                    )

                    if len(chunks) >= max_chunks:
                        break

                return filter_chunk_records(chunks, metadata_condition)

            except Exception as e:
                logger.warning(
                    "[Elasticsearch] Failed to get all chunks: knowledge_id=%s, "
                    "index_name=%s, search_body=%s, error=%s",
                    knowledge_id,
                    index_name,
                    search_body,
                    e,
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

        index_name = self.get_parent_store_name(knowledge_id, **kwargs)
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as es_client:
            doc_ref = parent_nodes[0].metadata.get("doc_ref")

            if (
                not index_write_guarded()
                and es_client.indices.exists(index=index_name)
                and doc_ref
            ):
                self.delete_parent_nodes(
                    knowledge_id=knowledge_id,
                    doc_ref=doc_ref,
                    **kwargs,
                )

            actions = [
                {
                    "_op_type": "index",
                    "_index": index_name,
                    "_id": node.node_id,
                    "_source": {
                        "parent_node_id": node.node_id,
                        "knowledge_id": knowledge_id,
                        "doc_ref": node.metadata.get("doc_ref"),
                        "source_file": node.metadata.get("source_file"),
                        "content": self.get_node_display_text(node),
                        "title": node.metadata.get("source_file", ""),
                        "metadata": node.metadata,
                    },
                }
                for node in parent_nodes
            ]

            batch_size = 64 if index_write_guarded() else len(actions)
            for start in range(0, len(actions), batch_size):
                check_index_write()
                helpers.bulk(
                    es_client, actions[start : start + batch_size], refresh="wait_for"
                )

            return {"stored_count": len(parent_nodes)}

    def get_parent_nodes(
        self,
        knowledge_id: str,
        parent_node_ids: List[str],
        **kwargs,
    ) -> Dict[str, Dict[str, Any]]:
        if not parent_node_ids:
            return {}

        index_name = self.get_parent_store_name(knowledge_id, **kwargs)
        with managed_es_client(Elasticsearch(self.url, **self.es_kwargs)) as es_client:
            if not es_client.indices.exists(index=index_name):
                return {}

            response = es_client.search(
                index=index_name,
                query={
                    "bool": {
                        "filter": [
                            {"term": {"knowledge_id.keyword": knowledge_id}},
                            {"terms": {"parent_node_id.keyword": parent_node_ids}},
                        ]
                    }
                },
                size=len(parent_node_ids),
            )

            parent_records: Dict[str, Dict[str, Any]] = {}
            for hit in response["hits"]["hits"]:
                source = hit.get("_source", {})
                parent_node_id = source.get("parent_node_id")
                if not parent_node_id:
                    continue
                parent_records[parent_node_id] = {
                    "content": source.get("content", ""),
                    "title": source.get("title", ""),
                    "metadata": source.get("metadata", {}),
                }

            return parent_records
