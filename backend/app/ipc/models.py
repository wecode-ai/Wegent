# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Model operations on already authorized knowledge resources."""

import json
import os
import re
from typing import Any

import httpx
from pydantic import BaseModel, TypeAdapter

from app.ipc.client import post, socket_path


class ModelRef(BaseModel):
    name: str
    namespace: str
    type: str


def available_models(user, namespace: str, category: str) -> list[dict]:
    path = socket_path()
    response = post(
        path,
        "/uds/models/list",
        {
            "user_id": user.id,
            "user_name": user.user_name,
            "namespace": namespace,
            "category": category,
        },
    )
    return [
        ref.model_dump() for ref in TypeAdapter(list[ModelRef]).validate_json(response)
    ]


def extract_and_process_model_config(
    model_spec: dict[str, Any], user_id: int, user_name: str
) -> dict[str, Any]:
    path = socket_path()
    from app.services.model_capabilities import normalize_model_capabilities
    from shared.codex_model_catalog import codex_catalog_model_id_from_config

    # Job workers may have provider-specific environment variables that are
    # unavailable to the server. Never mutate the ORM's JSON or log its values.
    config = model_spec.get("modelConfig") or {}
    env = config.get("env") or {}
    key = env.get("api_key")
    if isinstance(key, str) and "${" in key:
        resolved = re.sub(r"\$\{([^}]+)\}", lambda m: os.environ.get(m[1], m[0]), key)
        model_spec = {
            **model_spec,
            "modelConfig": {**config, "env": {**env, "api_key": resolved}},
        }

    result = json.loads(
        post(
            path,
            "/uds/models/config",
            {
                "user_id": user_id,
                "user_name": user_name or "",
                "model_spec": model_spec,
            },
        )
    )
    if not isinstance(result, dict) or "api_key" not in result:
        raise ValueError("Invalid model configuration response")
    raw = model_spec.get("modelCapabilities")
    if raw is None:
        raw = config.get("modelCapabilities")
    result.pop("modelCapabilities", None)
    if capabilities := normalize_model_capabilities(raw):
        result["modelCapabilities"] = capabilities
    if catalog_id := codex_catalog_model_id_from_config(env):
        result["codex_catalog_model_id"] = catalog_id
    return result


class SummaryResponse(BaseModel):
    task_id: int
    subtask_id: int
    raw_content: str
    parsed_content: dict | None


class SummaryExecutor:
    def __init__(self, user_id: int):
        self.path = socket_path()
        self.user_id = user_id

    async def execute(
        self, *, system_prompt: str, user_message: str, config, parse_json: bool
    ):
        from app.ipc.client import post_async
        from app.schemas.background_task import BackgroundTaskResult
        from app.services.knowledge.generation_reporting import report_generation

        try:
            raw = await post_async(
                self.path,
                "/uds/models/summary",
                {
                    "user_id": self.user_id,
                    "document_id": config.document_id,
                    "knowledge_base_id": config.knowledge_base_id,
                    "system_prompt": system_prompt,
                    "user_message": user_message,
                    "model_config": config.model_config,
                },
                timeout=600,
            )
            response = SummaryResponse.model_validate_json(raw)
            result = BackgroundTaskResult(
                success=True,
                task_id=response.task_id,
                subtask_id=response.subtask_id,
                raw_content=response.raw_content,
                parsed_content=response.parsed_content if parse_json else None,
            )
        except Exception as exc:
            # A timeout may occur after task creation. Never dispatch again.
            result = BackgroundTaskResult(
                success=False,
                task_id=0,
                subtask_id=0,
                raw_content="",
                error=(
                    "Summary stream timed out"
                    if isinstance(exc, httpx.HTTPStatusError)
                    and exc.response.status_code == 504
                    else "Summary execution failed"
                ),
            )
        return report_generation(
            result, config=config, model_config=config.model_config
        )
