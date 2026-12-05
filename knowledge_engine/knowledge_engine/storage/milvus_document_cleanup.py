# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Delete one Milvus document, paging primary keys after broker rejection."""

import logging
from collections.abc import Iterator

from pymilvus import MilvusClient
from pymilvus.exceptions import MilvusException

from knowledge_engine.storage.milvus_readiness import load_for_document_cleanup

logger = logging.getLogger(__name__)

DELETE_BATCH_SIZE = 10_000
BROKER_MESSAGE_TOO_LARGE = "broker: message size too large"


def _iter_primary_key_batches(
    rows: list[dict], primary_field: str, byte_budget: int
) -> Iterator[list[str | int]]:
    ids: list[str | int] = []
    size = 0
    for row in rows:
        value = row[primary_field]
        if type(value) not in (str, int):
            raise TypeError("Unexpected Milvus primary key type")
        # PyMilvus interpolates string IDs into a single-quoted expression.
        if isinstance(value, str) and ("'" in value or "\\" in value):
            raise ValueError(
                "Milvus primary key cannot be safely passed to delete(ids=...)"
            )
        # Leave room for protobuf framing and per-key Milvus message metadata.
        key_bytes = len(value.encode("utf-8")) if isinstance(value, str) else 10
        estimated_bytes = key_bytes + 16
        if estimated_bytes > byte_budget:
            raise ValueError("Milvus delete primary key exceeds the batch byte budget")
        if size + estimated_bytes > byte_budget:
            yield ids
            ids = []
            size = 0
        ids.append(value)
        size += estimated_bytes
    if ids:
        yield ids


def _delete_by_primary_key(
    client: MilvusClient, collection: str, condition: str, byte_budget: int
) -> int:
    schema = client.describe_collection(collection_name=collection)
    primary_field = next(
        field["name"] for field in schema["fields"] if field.get("is_primary")
    )
    deleted = 0
    previous: set[str | int] = set()
    while True:
        rows = client.query(
            collection_name=collection,
            filter=condition,
            output_fields=[primary_field],
            limit=DELETE_BATCH_SIZE,
            consistency_level="Strong",
        )
        if not rows:
            return deleted
        page_ids: set[str | int] = set()
        for ids in _iter_primary_key_batches(rows, primary_field, byte_budget):
            if previous.intersection(ids):
                raise RuntimeError(
                    "Milvus delete left primary keys from the previous page"
                )
            result = client.delete(
                collection_name=collection, ids=ids, primary_schema=schema
            )
            if result["delete_count"] != len(ids):
                raise RuntimeError(
                    "Milvus did not acknowledge the complete delete batch"
                )
            deleted += result["delete_count"]
            page_ids.update(ids)
        previous = page_ids


def delete_document_rows(
    client: MilvusClient,
    collection: str,
    condition: str,
    *,
    byte_budget: int,
    load_collection: bool,
) -> int:
    if not client.has_collection(collection):
        return 0
    if load_collection:
        load_for_document_cleanup(client, collection)
    try:
        return client.delete(collection_name=collection, filter=condition)[
            "delete_count"
        ]
    except MilvusException as error:
        if BROKER_MESSAGE_TOO_LARGE not in error.message.lower():
            raise
        logger.info(
            "Milvus document delete exceeded broker limit: collection=%s", collection
        )
        return _delete_by_primary_key(client, collection, condition, byte_budget)
