# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Exercise real image execution through the public Socket.IO and MCP listeners."""

import asyncio
import json
import time
import uuid

import socketio
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client
from mcp.types import CallToolResult

from app.db.session import SessionLocal
from app.models import Kind, Subtask, SubtaskContext
from app.services.auth.task_token import create_task_token


class ImageCases:
    def test_chat_send_and_retry_store_generated_images(self) -> None:
        asyncio.run(self._send_and_retry_images(self._create_image_team()))

    def test_chat_retries_image_immediately_after_cancellation(self) -> None:
        asyncio.run(self._cancel_and_retry_image(self._create_image_team("cancel")))

    def test_mcp_image_default_and_aliases_use_seedream(self) -> None:
        variants = (
            ("omitted", None, "seedream-default-e2e"),
            ("openai", "openai", "seedream-openai-e2e"),
            ("doubao", "doubao", "seedream-doubao-e2e"),
        )
        for label, protocol, model_id in variants:
            with self.subTest(protocol=label):
                team_id = self._create_image_team(
                    f"seedream-{label}", protocol=protocol, model_id=model_id
                )
                task_id, subtask_id = self._mcp_task(team_id, f"Bootstrap {label}")
                prompt = f"MCP seedream {label} {uuid.uuid4().hex}"
                result = self._call_image(
                    task_id,
                    subtask_id,
                    {"prompt": prompt, "max_images": 1},
                )
                self._assert_persisted_mcp_image(result, subtask_id)

                request = self._image_request(prompt)
                self.assertEqual(request["path"], "/v1/images/generations")
                self.assertEqual(
                    request["json"],
                    {
                        "model": model_id,
                        "prompt": prompt,
                        "size": "1024x1024",
                        "response_format": "url",
                        "watermark": False,
                        "sequential_image_generation": "disabled",
                        "output_format": "png",
                    },
                )
                self.assertEqual(request["authorization"], "Bearer e2e-model-key")
                self.assertEqual(request["fields"], {})
                self.assertEqual(request["files"], [])

    def test_mcp_gpt_image_generation_and_edit_persist_attachments(self) -> None:
        team_id = self._create_image_team("gpt")
        task_id, subtask_id = self._mcp_task(team_id, "Bootstrap GPT image")

        generation_prompt = f"MCP GPT generation {uuid.uuid4().hex}"
        generated = self._call_image(
            task_id,
            subtask_id,
            {"prompt": generation_prompt, "max_images": 1},
        )
        generated_id = self._assert_persisted_mcp_image(generated, subtask_id)
        generation = self._image_request(generation_prompt)
        self.assertEqual(generation["path"], "/v1/images/generations")
        self.assertEqual(
            generation["json"],
            {
                "model": "gpt-image-e2e",
                "prompt": generation_prompt,
                "n": 1,
                "size": "1024x1024",
                "output_format": "png",
            },
        )

        upload = self.upload(
            f"edit-reference-{uuid.uuid4().hex}.png", self.media["image"]
        )
        self.assertEqual(upload.status_code, 200, upload.text)
        input_id = upload.json()["id"]
        edit_prompt = f"MCP GPT edit {uuid.uuid4().hex}"
        edited = self._call_image(
            task_id,
            subtask_id,
            {"prompt": edit_prompt, "reference_images": [str(input_id)]},
        )
        edited_id = self._assert_persisted_mcp_image(edited, subtask_id)
        self.assertNotEqual(generated_id, edited_id)

        edit = self._image_request(edit_prompt)
        self.assertEqual(edit["path"], "/v1/images/edits")
        self.assertTrue(edit["content_type"].startswith("multipart/form-data"))
        self.assertEqual(
            edit["fields"],
            {
                "model": "gpt-image-e2e",
                "prompt": edit_prompt,
                "n": "1",
                "size": "1024x1024",
                "output_format": "png",
            },
        )
        self.assertEqual(len(edit["files"]), 1)
        image_part = edit["files"][0]
        self.assertEqual(image_part["field"], "image[]")
        self.assertEqual(image_part["filename"], "reference-1.png")
        self.assertEqual(image_part["mime_type"], "image/png")
        self.assertEqual(image_part["content"], self.media["image"])

    def test_mcp_image_rejects_internal_reference_url(self) -> None:
        team_id = self._create_image_team("ssrf")
        task_id, subtask_id = self._mcp_task(team_id, "Bootstrap SSRF image")
        prompt = f"MCP internal URL {uuid.uuid4().hex}"
        private_url = f"http://127.0.0.1:{self.model.server_port}/private-reference.png"
        gets_before = list(self.model.remote_gets)
        attachments_before = self._task_attachment_ids(subtask_id)
        objects_before = self.objects()

        result = self._call_image(
            task_id,
            subtask_id,
            {"prompt": prompt, "reference_images": [private_url]},
        )

        self.assertIn("error", result, result)
        self.assertIn("url", result["error"].lower())
        self.assertEqual(self.model.remote_gets, gets_before)
        self.assertFalse(
            any(
                (request["json"] or request["fields"]).get("prompt") == prompt
                for request in self.model.image_requests
            )
        )
        self.assertEqual(self._task_attachment_ids(subtask_id), attachments_before)
        self.assertEqual(self.objects(), objects_before)

    def test_mcp_image_provider_failure_does_not_persist_attachment(self) -> None:
        team_id = self._create_image_team("failure")
        task_id, subtask_id = self._mcp_task(team_id, "Bootstrap failing image")
        attachments_before = self._task_attachment_ids(subtask_id)
        objects_before = self.objects()

        result = self._call_image(
            task_id,
            subtask_id,
            {"prompt": "MCP image provider failure", "max_images": 1},
        )

        self.assertIn("MCP image provider failure", result.get("error", ""), result)
        self.assertEqual(self._task_attachment_ids(subtask_id), attachments_before)
        self.assertEqual(self.objects(), objects_before)
        request = self._image_request("MCP image provider failure")
        self.assertEqual(request["path"], "/v1/images/generations")

    def _create_image_team(
        self,
        scenario: str = "generate",
        *,
        protocol: str | None = "gpt-image",
        model_id: str = "gpt-image-e2e",
    ) -> int:
        name = f"{self.suffix}-image-{scenario}-{uuid.uuid4().hex[:8]}"
        model_spec = {
            "modelType": "image",
            "modelConfig": {
                "env": {
                    "model": "gpt-image",
                    "model_id": model_id,
                    "base_url": f"http://127.0.0.1:{self.model.server_port}/v1",
                    "api_key": "" if protocol == "gpt-image" else "e2e-model-key",
                }
            },
            "imageConfig": {"output_format": "png", "size": "1024x1024"},
        }
        if protocol is not None:
            model_spec["protocol"] = protocol
        specs = {
            "Model": model_spec,
            "Bot": {
                "ghostRef": {"name": self.suffix},
                "shellRef": {"name": self.suffix},
                "modelRef": {"name": name},
            },
            "Team": {
                "collaborationModel": "solo",
                "members": [{"botRef": {"name": name}}],
                "requiresWorkspace": False,
                "bind_mode": ["image"],
            },
        }
        with SessionLocal() as db:
            for kind, spec in specs.items():
                resource = Kind(
                    kind=kind,
                    name=name,
                    namespace="default",
                    user_id=self.user_id,
                    is_active=True,
                    json={
                        "apiVersion": "agent.wecode.io/v1",
                        "kind": kind,
                        "metadata": {"name": name, "namespace": "default"},
                        "spec": spec,
                    },
                )
                db.add(resource)
            db.flush()
            team_id = resource.id
            db.commit()
        return team_id

    async def _create_image_task(self, team_id: int, prompt: str) -> tuple[int, int]:
        client = socketio.AsyncClient(reconnection=False)
        done: asyncio.Queue[dict] = asyncio.Queue()
        client.on("chat:done", handler=done.put_nowait, namespace="/chat")
        try:
            await client.connect(
                self.url,
                auth={"token": self.jwt},
                namespaces=["/chat"],
                transports=["websocket"],
            )
            ack = await self._send_image(client, team_id, prompt)
            subtask_id = self.chat_assistant_id(ack)
            await self._assert_completed_image(subtask_id, done)
            return ack["task_id"], subtask_id
        finally:
            await client.disconnect()

    def _mcp_task(self, team_id: int, prompt: str) -> tuple[int, int]:
        return asyncio.run(self._create_image_task(team_id, prompt))

    async def _call_image_tool(
        self, task_id: int, subtask_id: int, arguments: dict
    ) -> CallToolResult:
        token = create_task_token(task_id, subtask_id, self.user_id, self.user_name)
        async with streamablehttp_client(
            self.url + "/api/mcp/image/sse",
            headers={"Authorization": f"Bearer {token}"},
        ) as (read, write, _):
            async with ClientSession(read, write) as session:
                await session.initialize()
                return await session.call_tool("generate_image", arguments)

    def _call_image(self, task_id: int, subtask_id: int, arguments: dict) -> dict:
        result = asyncio.run(self._call_image_tool(task_id, subtask_id, arguments))
        self.assertFalse(result.isError, str(result))
        return json.loads(result.content[0].text)

    def _image_request(self, prompt: str) -> dict:
        matches = [
            request
            for request in self.model.image_requests
            if (request["json"] or request["fields"]).get("prompt") == prompt
        ]
        self.assertEqual(len(matches), 1, matches)
        return matches[0]

    def _assert_persisted_mcp_image(self, result: dict, subtask_id: int) -> int:
        self.assertEqual(result["type"], "images", result)
        self.assertEqual(result["status"], "completed", result)
        self.assertTrue(result["persisted"], result)
        (image,) = result["images"]
        attachment_id = image["attachment_id"]
        block = result["result_data"]["blocks"][0]
        self.assertEqual(block["type"], "image")
        self.assertEqual(block["status"], "done")
        self.assertEqual(block["image_attachment_ids"], [attachment_id])

        attachment = self.attachment(attachment_id)
        self.assertEqual(attachment.user_id, self.user_id)
        self.assertEqual(attachment.subtask_id, subtask_id)
        self.assertEqual(attachment.status, "ready")
        self.assertEqual(attachment.mime_type, "image/png")
        stored = self.store.get_object(self.bucket, attachment.storage_key)
        try:
            self.assertEqual(stored.read(), self.model.image)
        finally:
            stored.close()
            stored.release_conn()
        return attachment_id

    def _task_attachment_ids(self, subtask_id: int) -> set[int]:
        with SessionLocal() as db:
            return {
                row.id
                for row in db.query(SubtaskContext)
                .filter_by(
                    user_id=self.user_id,
                    subtask_id=subtask_id,
                    context_type="attachment",
                )
                .all()
            }

    async def _send_and_retry_images(self, team_id: int) -> None:
        client = socketio.AsyncClient(reconnection=False)
        done: asyncio.Queue[dict] = asyncio.Queue()
        errors: asyncio.Queue[dict] = asyncio.Queue()
        client.on("chat:done", handler=done.put_nowait, namespace="/chat")
        client.on("chat:error", handler=errors.put_nowait, namespace="/chat")
        try:
            await client.connect(
                self.url,
                auth={"token": self.jwt},
                namespaces=["/chat"],
                transports=["websocket"],
            )
            first = await self._send_image(client, team_id, "Draw a blue square")
            first_id = self.chat_assistant_id(first)
            await self._assert_completed_image(first_id, done)

            selected_size = "1536x1024"
            second = await self._send_image(
                client, team_id, "Retry the blue square", size=selected_size
            )
            retry_id = self.chat_assistant_id(second)
            with SessionLocal() as db:
                user_subtask = db.get(Subtask, second["subtask_id"])
                self.assertEqual(
                    user_subtask.result["image_config"]["size"], selected_size
                )
            failed = await self._wait_image_turn(retry_id)
            self.assertEqual(failed.status.value, "FAILED")
            self.assertIn("Image model test failure", failed.error_message)
            error_event = await asyncio.wait_for(errors.get(), timeout=10)
            self.assertEqual(error_event["subtask_id"], retry_id)
            retry = await client.call(
                "chat:retry",
                {"task_id": second["task_id"], "subtask_id": retry_id},
                namespace="/chat",
                timeout=15,
            )
            self.assertTrue(retry.get("success"), retry)
            await self._assert_completed_image(retry_id, done)
        finally:
            await client.disconnect()
        self.assertEqual(
            [
                (request["json"]["prompt"], request["json"].get("size"))
                for request in self.model.image_requests
                if request["json"]["prompt"] != "Cancel the blue square"
            ],
            [
                ("Draw a blue square", "1024x1024"),
                ("Retry the blue square", selected_size),
                ("Retry the blue square", selected_size),
            ],
        )

    async def _cancel_and_retry_image(self, team_id: int) -> None:
        client = socketio.AsyncClient(reconnection=False)
        cancelled: asyncio.Queue[dict] = asyncio.Queue()
        done: asyncio.Queue[dict] = asyncio.Queue()
        client.on("chat:cancelled", handler=cancelled.put_nowait, namespace="/chat")
        client.on("chat:done", handler=done.put_nowait, namespace="/chat")
        prompt = "Cancel the blue square"
        try:
            await client.connect(
                self.url,
                auth={"token": self.jwt},
                namespaces=["/chat"],
                transports=["websocket"],
            )
            ack = await self._send_image(client, team_id, prompt)
            subtask_id = self.chat_assistant_id(ack)
            self.assertTrue(
                await asyncio.to_thread(self.model.image_request_blocked.wait, 10),
                "The provider never received the first image attempt",
            )
            cancel = await client.call(
                "chat:cancel", {"subtask_id": subtask_id}, namespace="/chat", timeout=10
            )
            self.assertTrue(cancel.get("success"), cancel)
            event = await asyncio.wait_for(cancelled.get(), timeout=10)
            self.assertEqual(event["subtask_id"], subtask_id)
            self.assertIsNone(self.redis.get(f"chat:cancel:{subtask_id}"))
            retry = await client.call(
                "chat:retry",
                {"task_id": ack["task_id"], "subtask_id": subtask_id},
                namespace="/chat",
                timeout=15,
            )
            self.assertTrue(retry.get("success"), retry)
            await self._assert_completed_image(subtask_id, done)
            self.assertEqual(
                sum(
                    request["json"]["prompt"] == prompt
                    and request["json"].get("size") == "1024x1024"
                    for request in self.model.image_requests
                ),
                2,
            )
        finally:
            self.model.release_image_request.set()
            await client.disconnect()

    async def _send_image(
        self, client, team_id: int, prompt: str, *, size: str | None = None
    ) -> dict:
        payload: dict = {"team_id": team_id, "task_type": "image", "message": prompt}
        if size is not None:
            payload["generate_params"] = {"size": size}
        ack = await client.call(
            "chat:send",
            payload,
            namespace="/chat",
            timeout=15,
        )
        self.assertFalse(ack.get("error"), ack)
        return ack

    async def _wait_image_turn(self, subtask_id: int) -> Subtask:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            with SessionLocal() as db:
                subtask = db.get(Subtask, subtask_id)
                if subtask.status.value in {"COMPLETED", "FAILED", "CANCELLED"}:
                    db.expunge(subtask)
                    return subtask
            await asyncio.sleep(0.05)
        self.fail(f"Image turn {subtask_id} did not finish")

    async def _assert_completed_image(
        self, subtask_id: int, done: asyncio.Queue[dict]
    ) -> None:
        subtask = await self._wait_image_turn(subtask_id)
        self.assertEqual(subtask.status.value, "COMPLETED", subtask.error_message)
        (block,) = [
            block for block in subtask.result["blocks"] if block["type"] == "image"
        ]
        self.assertEqual(block["status"], "done")
        self.assertTrue(block["image_download_urls"])
        (attachment_id,) = block["image_attachment_ids"]
        event = await asyncio.wait_for(done.get(), timeout=10)
        self.assertEqual(event["subtask_id"], subtask_id)
        self.assertIn(block, event["result"]["blocks"])
        attachment = self.attachment(attachment_id)
        self.assertEqual(attachment.user_id, self.user_id)
        self.assertEqual(attachment.subtask_id, subtask_id)
        stored = self.store.get_object(self.bucket, attachment.storage_key)
        try:
            self.assertEqual(stored.read(), self.model.image)
        finally:
            stored.close()
            stored.release_conn()
