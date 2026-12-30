# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Simulated video and image models used by the real hybrid Backend."""

import base64
import hashlib
import json
import threading
import uuid
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO

import httpx
from PIL import Image


class ModelServer(ThreadingHTTPServer):
    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), ModelHandler)
        self.jobs: dict[str, dict] = {}
        self.failures: list[str] = []
        self.image_requests: list[dict] = []
        self.remote_gets: list[str] = []
        self.image_models = {
            "gpt-image-e2e",
            "seedream-default-e2e",
            "seedream-openai-e2e",
            "seedream-doubao-e2e",
        }
        self.image_request_blocked = threading.Event()
        self.release_image_request = threading.Event()
        image = BytesIO()
        Image.new("RGB", (8, 8), "blue").save(image, format="PNG")
        self.image = image.getvalue()
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.shutdown()
        self.server_close()
        self.thread.join(timeout=10)


class ModelHandler(BaseHTTPRequestHandler):
    server: ModelServer

    def do_POST(self) -> None:
        if self.path in {"/v1/images/generations", "/v1/images/edits"}:
            self.generate_image()
            return
        try:
            assert self.path == "/contents/generations/tasks"
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            media = []
            for block in payload["content"]:
                if block["type"] not in {"video_url", "audio_url"}:
                    continue
                response = httpx.get(block[block["type"]]["url"], trust_env=False)
                response.raise_for_status()
                assert response.content, "Model received an empty media object"
                media.append(
                    {
                        "type": block["type"],
                        "sha256": hashlib.sha256(response.content).hexdigest(),
                    }
                )
            assert media, "The provider request lost its media references"
            job_id = uuid.uuid4().hex
            self.server.jobs[job_id] = {
                "media": media,
                "prompt": payload["content"][0]["text"],
                "options": {
                    key: payload.get(key) for key in ("resolution", "ratio", "duration")
                },
            }
            body = json.dumps({"id": job_id}).encode()
            self.send_response(200)
        except Exception as exc:
            self.server.failures.append(str(exc))
            body = json.dumps({"error": str(exc)}).encode()
            self.send_response(400)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        self.server.remote_gets.append(self.path)
        body = json.dumps({"error": "Not found"}).encode()
        self.send_response(404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def generate_image(self) -> None:
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        content_type = self.headers.get("Content-Type", "")
        json_payload = None
        fields: dict[str, str] = {}
        files: list[dict] = []
        if content_type.startswith("multipart/form-data"):
            fields, files = self.parse_multipart(raw, content_type)
            payload = fields
        else:
            json_payload = json.loads(raw)
            payload = json_payload

        prompt = payload["prompt"]
        request = {
            "method": "POST",
            "path": self.path,
            "content_type": content_type,
            "authorization": self.headers.get("Authorization"),
            "user_agent": self.headers.get("User-Agent"),
            "json": json_payload,
            "fields": fields,
            "files": files,
        }
        first_attempt = not any(
            (
                previous["json"]["prompt"]
                if previous["json"] is not None
                else previous["fields"]["prompt"]
            )
            == prompt
            for previous in self.server.image_requests
        )
        self.server.image_requests.append(request)
        if prompt == "Cancel the blue square" and first_attempt:
            self.server.image_request_blocked.set()
            self.server.release_image_request.wait(timeout=20)
        model = payload["model"]
        if model not in self.server.image_models:
            status, result = 400, {"error": {"message": "Unexpected image model"}}
        elif prompt == "Retry the blue square" and first_attempt:
            status, result = 503, {"error": {"message": "Image model test failure"}}
        elif prompt == "MCP image provider failure":
            status, result = 503, {"error": {"message": "MCP image provider failure"}}
        else:
            status = 200
            result = {
                "created": 0,
                "data": [{"b64_json": base64.b64encode(self.server.image).decode()}],
                "model": model,
                "size": payload.get("size"),
            }
        body = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            if prompt != "Cancel the blue square" or not first_attempt:
                raise

    @staticmethod
    def parse_multipart(raw: bytes, content_type: str) -> tuple[dict, list[dict]]:
        message = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: "
            + content_type.encode()
            + b"\r\nMIME-Version: 1.0\r\n\r\n"
            + raw
        )
        fields: dict[str, str] = {}
        files: list[dict] = []
        for part in message.iter_parts():
            field = part.get_param("name", header="content-disposition")
            filename = part.get_filename()
            content = part.get_payload(decode=True) or b""
            if filename is None:
                fields[field] = content.decode(part.get_content_charset() or "utf-8")
                continue
            files.append(
                {
                    "field": field,
                    "filename": filename,
                    "mime_type": part.get_content_type(),
                    "content": content,
                    "sha256": hashlib.sha256(content).hexdigest(),
                }
            )
        return fields, files

    def log_message(self, format: str, *args: object) -> None:
        pass
