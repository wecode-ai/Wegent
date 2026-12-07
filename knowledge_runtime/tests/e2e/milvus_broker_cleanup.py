# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Exercise document cleanup against a real Kafka size limit in the Milvus E2E."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path
from typing import Any

import httpx
from pymilvus import MilvusClient
from pymilvus.exceptions import MilvusException

BROKER_LIMIT = 8192
BROKER_ERROR = "broker: message size too large"
ROW_COUNT = 1600


def kafka_config(*args: str) -> str:
    result = subprocess.run(
        [
            "docker",
            "exec",
            os.environ["E2E_KAFKA_CONTAINER"],
            "/opt/kafka/bin/kafka-configs.sh",
            "--bootstrap-server",
            "kafka:9092",
            "--entity-type",
            "brokers",
            *args,
        ],
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert result.returncode == 0, f"Kafka configuration failed: {result.stderr}"
    return result.stdout


def doc_filter(knowledge_id: int, doc_ref: str) -> str:
    return f'knowledge_id == "{knowledge_id}" and doc_ref == "{doc_ref}"'


def seed(
    client: MilvusClient, collection: str, knowledge_id: int, *, parents: bool
) -> None:
    client.create_collection(
        collection,
        dimension=2,
        id_type="int" if parents else "string",
        auto_id=parents,
        max_length=128,
        num_shards=1,
        timeout=25,
    )
    for doc_ref, count in (
        ("target", ROW_COUNT),
        ("resume", ROW_COUNT if parents else 16),
        ("sibling", 2),
    ):
        rows = []
        for index in range(count):
            row = {
                "knowledge_id": str(knowledge_id),
                "doc_ref": doc_ref,
                "vector": [1.0, 0.0],
                "marker": f"{doc_ref}-{index}",
            }
            if not parents:
                row["id"] = f"{doc_ref}-{index:080d}"
            rows.append(row)
        client.insert(collection, rows, timeout=15)


def count(client: MilvusClient, collection: str, condition: str) -> int:
    return client.query(
        collection,
        filter=condition,
        output_fields=["count(*)"],
        consistency_level="Strong",
        timeout=10,
    )[0]["count(*)"]


def sibling_rows(
    client: MilvusClient, collection: str, condition: str
) -> dict[str | int, str]:
    return {
        row["id"]: row["marker"]
        for row in client.query(
            collection,
            filter=condition,
            output_fields=["id", "marker"],
            consistency_level="Strong",
            timeout=10,
        )
    }


def assert_broker_rejects(
    client: MilvusClient, collection: str, condition: str
) -> None:
    try:
        result = client.delete(collection, filter=condition, timeout=10)
    except MilvusException as error:
        assert (
            BROKER_ERROR in error.message.lower()
        ), f"{collection}: expected a Kafka size rejection, got {error}"
        print(f"Confirmed Kafka size rejection for {collection}: {error.message}")
    else:
        raise AssertionError(
            f"{collection}: broker accepted oversized delete: {result}"
        )
    assert (
        count(client, collection, condition) == ROW_COUNT
    ), f"{collection}: oversized probe changed the fixture"


def set_budget(request: dict[str, Any], budget: int) -> None:
    payload = request["retriever"]
    payload["spec"]["storageConfig"]["ext"] = {
        "max_batch_bytes": budget,
        "batch_headroom_bytes": 0,
    }
    response = httpx.put(
        request["retriever_url"],
        headers=request["backend_headers"],
        json=payload,
        timeout=10,
    )
    assert response.is_success, f"Setting Milvus cleanup budget failed: {response.text}"


def cleanup_document(request: dict[str, Any], doc_ref: str) -> httpx.Response:
    return httpx.post(
        f"{request['runtime_url']}/internal/rag/delete-document-index",
        headers={"Authorization": f"Bearer {request['runtime_token']}"},
        json={
            "knowledge_base_id": request["knowledge_id"],
            "user_id": request["user_id"],
            "authorized_resources": request["authorized_resources"],
            "document_ref": doc_ref,
        },
        timeout=30,
    )


def log_since(path: Path, offset: int) -> str:
    with path.open(encoding="utf-8") as stream:
        stream.seek(offset)
        return stream.read()


def verify_cleanup(client: MilvusClient, request: dict[str, Any]) -> None:
    knowledge_id = request["knowledge_id"]
    chunks = f"wegent_kb_{knowledge_id}"
    parents = f"{chunks}__parents"
    target = doc_filter(knowledge_id, "target")
    resume = doc_filter(knowledge_id, "resume")
    sibling = doc_filter(knowledge_id, "sibling")
    survivors = {
        name: sibling_rows(client, name, sibling) for name in (chunks, parents)
    }
    for name, rows in survivors.items():
        assert len(rows) == 2, f"{name}: sibling fixture is incomplete"
        assert (
            count(client, name, target) == ROW_COUNT
        ), f"{name}: target fixture is incomplete"
        assert_broker_rejects(client, name, target)

    runtime_log = Path(os.environ["E2E_KNOWLEDGE_RUNTIME_LOG"])
    offset = runtime_log.stat().st_size
    set_budget(request, 4096)
    response = cleanup_document(request, "target")
    assert (
        response.is_success
    ), f"Cleanup after broker rejection failed: {response.text}"
    lines = log_since(runtime_log, offset).splitlines()
    for name in (chunks, parents):
        assert any(
            line.endswith(f"broker limit: collection={name}") for line in lines
        ), f"{name}: Runtime did not report the broker fallback"
        assert count(client, name, target) == 0, f"{name}: target rows remain"

    # The small chunk delete succeeds, while both parent deletes exceed Kafka's limit.
    assert count(client, chunks, resume) == 16, "Retry fixture is missing chunks"
    assert (
        count(client, parents, resume) == ROW_COUNT
    ), "Retry fixture is missing parents"
    set_budget(request, 1024 * 1024)
    offset = runtime_log.stat().st_size
    response = cleanup_document(request, "resume")
    assert response.status_code == 500 and response.json()["details"] == {
        "exception_type": "MilvusException"
    }, f"Expected a failed parent delete after partial cleanup: {response.text}"
    assert (
        BROKER_ERROR in log_since(runtime_log, offset).lower()
    ), "Partial cleanup did not report the expected Kafka size rejection"
    assert count(client, chunks, resume) == 0, "First cleanup did not remove chunks"
    assert count(client, parents, resume) == ROW_COUNT, "First cleanup changed parents"

    set_budget(request, 4096)
    response = cleanup_document(request, "resume")
    assert response.is_success, f"Retry after partial cleanup failed: {response.text}"
    for name in (chunks, parents):
        assert count(client, name, resume) == 0, f"{name}: retry left target rows"
        assert (
            sibling_rows(client, name, sibling) == survivors[name]
        ), f"{name}: cleanup changed another document"
    print(
        "Milvus Kafka cleanup and retry removed the target rows and preserved siblings"
    )


def main() -> None:
    request = json.load(sys.stdin)
    knowledge_id = request["knowledge_id"]
    chunks = f"wegent_kb_{knowledge_id}"
    client = MilvusClient(uri=request["milvus_url"], timeout=10)
    with ExitStack() as cleanup:
        cleanup.callback(client.close)
        for parents, name in ((False, chunks), (True, f"{chunks}__parents")):
            cleanup.callback(client.drop_collection, name, timeout=10)
            seed(client, name, knowledge_id, parents=parents)
        kafka_config(
            "--entity-default",
            "--alter",
            "--add-config",
            f"message.max.bytes={BROKER_LIMIT}",
        )
        cleanup.callback(
            kafka_config,
            "--entity-default",
            "--alter",
            "--delete-config",
            "message.max.bytes",
        )
        effective = kafka_config("--entity-name", "1", "--describe", "--all")
        assert (
            f"message.max.bytes={BROKER_LIMIT} " in effective
        ), "Kafka did not apply the test message limit"
        verify_cleanup(client, request)


if __name__ == "__main__":
    main()
