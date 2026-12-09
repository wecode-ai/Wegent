# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Exercise exact shared Skill selection and deployment on a real sandbox."""

import asyncio
import json
import os
from contextlib import AsyncExitStack
from io import BytesIO
from time import monotonic
from typing import Any
from uuid import uuid4
from zipfile import ZipFile

import httpx
import socketio
from e2b_code_interpreter import AsyncSandbox

from chat_shell.tools.sandbox import patch_e2b_sdk

API = os.getenv("E2E_API_URL", "http://localhost:8000").rstrip("/")
MODEL = os.getenv("MOCK_MODEL_SERVER_URL", "http://localhost:9999").rstrip("/")
KINDS = "/api/v1/namespaces/default"
SKILLS = "/api/v1/kinds/skills"


async def request(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    status: int | tuple[int, ...],
    **kwargs: Any,
) -> httpx.Response:
    response = await client.request(method, url, **kwargs)
    expected = (status,) if isinstance(status, int) else status
    assert (
        response.status_code in expected
    ), f"{method} {url}: expected {expected}, got {response.status_code}"
    return response


async def login(client: httpx.AsyncClient, name: str, password: str) -> str:
    response = await request(
        client,
        "POST",
        "/api/auth/login",
        200,
        json={"user_name": name, "password": password},
    )
    token = response.json()["access_token"]
    client.headers["Authorization"] = f"Bearer {token}"
    return token


async def create_team(
    actor: httpx.AsyncClient, cleanup: AsyncExitStack, name: str
) -> int:
    await request(
        actor,
        "POST",
        f"{KINDS}/models",
        201,
        json={
            "kind": "Model",
            "metadata": {"name": name, "namespace": "default"},
            "spec": {
                "modelConfig": {
                    "env": {
                        "model": "openai",
                        "model_id": "sandbox-shared-skill-e2e",
                        "api_key": "mock-api-key",
                        "base_url": f"{MODEL}/v1",
                    }
                }
            },
        },
    )
    cleanup.push_async_callback(request, actor, "DELETE", f"{KINDS}/models/{name}", 200)
    bot = await request(
        actor,
        "POST",
        "/api/bots",
        201,
        json={
            "name": name,
            "namespace": "default",
            "shell_name": "Chat",
            "agent_config": {"bind_model": name, "bind_model_type": "user"},
            "system_prompt": "Run the requested sandbox probe.",
            "skills": ["sandbox"],
            "preload_skills": ["sandbox"],
        },
    )
    cleanup.push_async_callback(
        request, actor, "DELETE", f"/api/bots/{bot.json()['id']}", 200
    )
    team = await request(
        actor,
        "POST",
        "/api/teams",
        201,
        json={
            "name": name,
            "namespace": "default",
            "bots": [{"bot_id": bot.json()["id"], "role": "worker", "bot_prompt": ""}],
            "bind_mode": ["chat"],
            "requires_workspace": False,
        },
    )
    cleanup.push_async_callback(request, actor, "DELETE", f"{KINDS}/teams/{name}", 200)
    return team.json()["id"]


async def upload_skill(
    owner: httpx.AsyncClient, cleanup: AsyncExitStack, name: str, marker: str
) -> int:
    package = BytesIO()
    with ZipFile(package, "w") as archive:
        archive.writestr(
            f"{name}/SKILL.md",
            "---\ndescription: Shared Skill E2E probe\nbindShells: [ClaudeCode]\n---\n"
            "\nRun the archive's probe script in the sandbox.\n",
        )
        archive.writestr(f"{name}/probe.sh", f"printf '%s\\n' {marker}\n")
    upload = await request(
        owner,
        "POST",
        f"{SKILLS}/upload",
        201,
        data={"name": name, "namespace": "default"},
        files={"file": (f"{name}.zip", package.getvalue(), "application/zip")},
    )
    skill_id = int(upload.json()["metadata"]["labels"]["id"])
    assert skill_id > 0
    cleanup.push_async_callback(request, owner, "DELETE", f"{SKILLS}/{skill_id}", 204)
    await request(owner, "DELETE", f"{SKILLS}/{skill_id}/bindings/me", 204)
    return skill_id


async def select_shared_skill(
    cleanup: AsyncExitStack,
    token: str,
    team_id: int,
    name: str,
    skill_id: int,
    prompt: str,
) -> int:
    socket = socketio.AsyncClient(reconnection=False)
    cleanup.push_async_callback(socket.disconnect)
    await socket.connect(
        API,
        auth={"token": token},
        namespaces=["/chat"],
        transports=["websocket"],
        wait_timeout=10,
    )
    ack = await socket.call(
        "chat:send",
        {
            "team_id": team_id,
            "task_type": "chat",
            "message": prompt,
            "additional_skills": [{"name": name, **skill_ref(skill_id)}],
        },
        namespace="/chat",
        timeout=10,
    )
    assert (
        isinstance(ack, dict) and "error" not in ack
    ), f"chat:send rejected the shared Skill selection: {ack}"
    return ack["task_id"]


def skill_ref(skill_id: int) -> dict[str, Any]:
    return {"skill_id": skill_id, "namespace": "default", "is_public": False}


async def wait_for_turn(actor: httpx.AsyncClient, task_id: int) -> None:
    deadline = monotonic() + 45
    status = ""
    while monotonic() < deadline:
        response = await request(
            actor, "GET", f"/api/tasks/{task_id}/runtime-check", 200
        )
        status = response.json()["task_status"].upper()
        if status == "COMPLETED":
            return
        assert status not in {"FAILED", "CANCELLED"}, f"Skill turn ended as {status}"
        await asyncio.sleep(0.25)
    raise AssertionError(f"Skill turn did not complete (last task status: {status})")


async def verify_turn(
    model: httpx.AsyncClient,
    actor: httpx.AsyncClient,
    task_id: int,
    prompt: str,
    marker: str,
) -> None:
    await wait_for_turn(actor, task_id)
    captured = await request(
        model, "GET", "/tool-scenarios", 200, params={"matchText": prompt}
    )
    for body in captured.json()["capturedRequests"]:
        for message in body.get("messages", []):
            if message.get("role") == "tool" and marker in json.dumps(
                message["content"]
            ):
                return
    raise AssertionError(
        "The real Chat exec tool did not return the selected archive's marker"
    )


async def verify_warm_activation(
    metadata: dict[str, str], name: str, marker: str, stage: str
) -> None:
    sandbox = await asyncio.wait_for(
        AsyncSandbox.create(
            template="ClaudeCode", timeout=180, request_timeout=20, metadata=metadata
        ),
        timeout=24,
    )
    assert sandbox.sandbox_id == metadata["task_id"], stage
    result = await asyncio.wait_for(
        sandbox.commands.run(
            f'test -f /tmp/{name} && bash "$HOME/.claude/skills/{name}/probe.sh"',
            timeout=8,
            request_timeout=10,
        ),
        timeout=12,
    )
    assert (
        result.exit_code == 0 and result.stdout == f"{marker}\n"
    ), f"{stage}: expected {marker} in the existing container, got {result!r}"


async def exercise() -> None:
    name = f"e2e-shared-skill-{uuid4().hex[:10]}"
    actor_name = f"{name}-reader"
    marker_shared, marker_personal = f"{name}-shared", f"{name}-personal"
    prompt = f"Execute shared skill fixture {name}"
    async with AsyncExitStack() as cleanup:
        admin = await cleanup.enter_async_context(
            httpx.AsyncClient(base_url=API, timeout=10)
        )
        actor = await cleanup.enter_async_context(
            httpx.AsyncClient(base_url=API, timeout=10)
        )
        model = await cleanup.enter_async_context(
            httpx.AsyncClient(base_url=MODEL, timeout=10)
        )
        manager = await cleanup.enter_async_context(
            httpx.AsyncClient(
                base_url=os.environ["E2B_API_URL"],
                timeout=15,
                headers={"X-API-KEY": os.environ["E2B_API_KEY"]},
            )
        )
        await login(
            admin,
            os.getenv("E2E_BOOTSTRAP_ADMIN_USER", "admin"),
            os.environ["E2E_BOOTSTRAP_ADMIN_PASSWORD"],
        )
        password = uuid4().hex
        user = await request(
            admin,
            "POST",
            "/api/admin/users",
            201,
            json={
                "user_name": actor_name,
                "password": password,
                "role": "user",
                "auth_source": "password",
            },
        )
        user_id = user.json()["id"]
        cleanup.push_async_callback(
            request, admin, "DELETE", f"/api/admin/users/{user_id}", (200, 204)
        )
        token = await login(actor, actor_name, password)
        await request(admin, "POST", "/api/groups", 201, json={"name": name})
        cleanup.push_async_callback(
            request, admin, "DELETE", f"/api/groups/{name}", (200, 204)
        )
        await request(
            admin,
            "POST",
            f"/api/groups/{name}/members",
            (200, 201),
            json={"user_id": user_id, "role": "Reporter"},
        )
        shared = await upload_skill(admin, cleanup, name, marker_shared)
        personal = await upload_skill(actor, cleanup, name, marker_personal)
        assert shared != personal
        group_binding = f"{SKILLS}/{shared}/bindings/groups"
        await request(admin, "POST", group_binding, 200, json={"group_names": [name]})

        team_id = await create_team(actor, cleanup, name)
        command = f'bash "$HOME/.claude/skills/{name}/probe.sh" && touch /tmp/{name}'
        await request(
            model,
            "POST",
            "/tool-scenarios",
            200,
            json={
                "matchText": prompt,
                "steps": [
                    {
                        "toolCalls": [
                            {
                                "toolName": "exec",
                                "arguments": {
                                    "command": command,
                                    "working_dir": "/tmp",
                                    "timeout_seconds": 10,
                                },
                            }
                        ]
                    },
                    {"responseContent": "Sandbox probe finished"},
                ],
            },
        )
        cleanup.push_async_callback(
            request,
            model,
            "DELETE",
            "/tool-scenarios",
            (200, 204),
            params={"matchText": prompt},
        )
        task_id = await select_shared_skill(
            cleanup, token, team_id, name, shared, prompt
        )
        task = f"/api/tasks/{task_id}"
        cleanup.push_async_callback(request, actor, "DELETE", task, 200)
        cleanup.push_async_callback(
            request, manager, "DELETE", f"/sandboxes/{task_id}", (204, 404)
        )
        plan = (await request(actor, "GET", f"{task}/skills", 200)).json()
        assert plan["skill_refs"][name]["skill_id"] == shared, plan
        assert plan["preload_skill_refs"][name]["skill_id"] == shared, plan
        await verify_turn(model, actor, task_id, prompt, marker_shared)
        print("Cross-user exact Skill selection ran the shared package", flush=True)

        metadata = {
            "task_id": str(task_id),
            "user_id": str(user_id),
            "user_name": actor_name,
            "auth_token": token,
            "required_skills": json.dumps([name]),
        }
        current_plan = json.dumps(
            [
                {
                    "skills": [name],
                    "preload_skills": [name],
                    "skill_refs": {name: skill_ref(personal)},
                    "preload_skill_refs": {name: skill_ref(personal)},
                }
            ]
        )
        await verify_warm_activation(
            {**metadata, "bot_config": current_plan},
            name,
            marker_personal,
            "switch to the same-name personal Skill",
        )
        await verify_warm_activation(
            metadata, name, marker_shared, "clear the previous activation's Skill ref"
        )
        print(
            "Warm sandbox changed IDs and discarded the prior activation ref",
            flush=True,
        )

        await request(admin, "DELETE", group_binding, 204, params={"group_name": name})
        revoked = (await request(actor, "GET", f"{task}/skills", 200)).json()
        assert (
            name not in revoked["skills"] and name not in revoked["preload_skills"]
        ), revoked
        assert (
            name not in revoked["skill_refs"]
            and name not in revoked["preload_skill_refs"]
        ), revoked
        await request(
            actor,
            "GET",
            f"{SKILLS}/{shared}/download",
            404,
            params={"namespace": "default", "task_id": task_id},
        )
        denied = await request(
            manager,
            "POST",
            "/sandboxes",
            503,
            json={"templateId": "ClaudeCode", "timeout": 60, "metadata": metadata},
        )
        assert denied.json()["detail"] == {
            "code": "sandbox_not_ready",
            "message": f"Required task Skills are unavailable: {name}",
        }
        print(
            "Revoked share was rejected by resolution, download, and deployment",
            flush=True,
        )


if __name__ == "__main__":
    assert patch_e2b_sdk(), "Wegent SDK routing could not be initialized"
    os.environ.pop("E2B_DEBUG", None)
    asyncio.run(exercise())
