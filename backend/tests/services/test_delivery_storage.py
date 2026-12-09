# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for the delivery object-storage boundary."""

from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
from unittest.mock import Mock

import pytest
from minio.error import S3Error

from app.services.delivery.storage import (
    DeliveryObjectNotFoundError,
    DeliveryStorage,
    DeliveryStorageUnavailableError,
)


def test_get_bytes_translates_missing_minio_object() -> None:
    client = Mock()
    client.get_object.side_effect = S3Error(
        None,
        "NoSuchKey",
        "The specified key does not exist",
        "/deliveries/markdown.md",
        "request-id",
        "host-id",
        bucket_name="deliveries",
        object_name="deliveries/markdown.md",
    )
    storage = DeliveryStorage()
    storage._client = client

    with pytest.raises(
        DeliveryObjectNotFoundError,
        match="deliveries/markdown.md",
    ):
        storage.get_bytes("deliveries/markdown.md")

    assert client.get_object.call_count == 2


def test_get_bytes_retries_a_transient_missing_minio_object() -> None:
    response = Mock()
    response.read.return_value = b"delivery"
    client = Mock()
    client.get_object.side_effect = [
        S3Error(
            None,
            "NoSuchKey",
            "The specified key does not exist",
            "/deliveries/markdown.md",
            "request-id",
            "host-id",
            bucket_name="deliveries",
            object_name="deliveries/markdown.md",
        ),
        response,
    ]
    storage = DeliveryStorage()
    storage._client = client

    assert storage.get_bytes("deliveries/markdown.md") == b"delivery"
    assert client.get_object.call_count == 2
    response.close.assert_called_once_with()
    response.release_conn.assert_called_once_with()


def test_unconfigured_delivery_storage_is_service_unavailable(monkeypatch) -> None:
    from app.core.config import settings

    monkeypatch.setattr(settings, "ATTACHMENT_S3_ACCESS_KEY", "")
    monkeypatch.setattr(settings, "ATTACHMENT_S3_SECRET_KEY", "")
    with pytest.raises(DeliveryStorageUnavailableError, match="not configured"):
        DeliveryStorage().put_bytes("report.md", b"report", "text/markdown")


def test_get_bytes_recovers_when_storage_closes_before_response(monkeypatch) -> None:
    from app.core.config import settings

    requests = []

    class StorageHandler(BaseHTTPRequestHandler):
        def do_HEAD(self) -> None:
            self.send_response(200)
            self.end_headers()

        def do_GET(self) -> None:
            requests.append(self.path)
            if len(requests) == 1:
                self.close_connection = True
                return
            self.send_response(200)
            self.send_header("Content-Length", "8")
            self.end_headers()
            self.wfile.write(b"delivery")

    with HTTPServer(("127.0.0.1", 0), StorageHandler) as server:
        monkeypatch.setattr(
            settings, "ATTACHMENT_S3_ENDPOINT", f"127.0.0.1:{server.server_port}"
        )
        monkeypatch.setattr(settings, "ATTACHMENT_S3_ACCESS_KEY", "test-access")
        monkeypatch.setattr(settings, "ATTACHMENT_S3_SECRET_KEY", "test-secret")
        monkeypatch.setattr(settings, "ATTACHMENT_S3_USE_SSL", False)
        monkeypatch.setattr(settings, "ATTACHMENT_S3_REGION", "us-east-1")
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            storage = DeliveryStorage()
            assert storage.get_bytes("report.md") == b"delivery"
            assert requests == [f"/{storage.bucket}/report.md"] * 2
        finally:
            server.shutdown()
            thread.join()
