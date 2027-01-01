"""Dependency-free test plugin exercising the live knowledge MCP transport."""

import base64
import json
import os
import sys
import time
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args: object) -> None:
        return None


client = build_opener(ProxyHandler({}), NoRedirect())
origin, actor, username, mode, *pause = sys.argv[1:]


def credential() -> str:
    request = Request(
        os.environ["WEGENT_TURN_BROKER"],
        json.dumps(os.environ["WEGENT_TASK_ID"]).encode(),
        {
            "Authorization": "Bearer " + os.environ["WEGENT_TURN_BROKER_TOKEN"],
            "Content-Type": "application/json",
        },
    )
    with client.open(request, timeout=9) as response:
        return response.read().decode()


def list_bases(token: str) -> None:
    headers = {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }

    def rpc(method: str, params: dict, index: int | None) -> dict:
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if index is not None:
            body["id"] = index
        req = Request(
            origin + "/api/mcp/knowledge/sse", json.dumps(body).encode(), headers
        )
        with client.open(req, timeout=5) as response:
            if session := response.headers.get("mcp-session-id"):
                headers["Mcp-Session-Id"] = session
            if index is None:
                return {}
            if response.headers.get_content_type() == "text/event-stream":
                for line in response:
                    if line.startswith(b"data:"):
                        message = json.loads(line[5:])
                        if message.get("id") == index:
                            return message["result"]
                raise ValueError("Missing MCP response")
            message = json.load(response)
            assert message["id"] == index
            return message["result"]

    version = "2025-03-26"
    init = rpc(
        "initialize",
        {
            "protocolVersion": version,
            "capabilities": {},
            "clientInfo": {"name": "runtime-renewal", "version": "1"},
        },
        1,
    )
    assert init["protocolVersion"] == version
    headers["MCP-Protocol-Version"] = version
    rpc("notifications/initialized", {}, None)
    result = rpc(
        "tools/call", {"name": "wegent_kb_list_knowledge_bases", "arguments": {}}, 2
    )
    assert not result.get("isError")
    value = result.get("structuredContent") or result["content"][0]["text"]
    for _ in range(8):
        if isinstance(value, str):
            value = json.loads(value)
        elif isinstance(value, dict) and set(value) == {"result"}:
            value = value["result"]
        else:
            break
    assert isinstance(value, dict)
    assert "error" not in value and isinstance(value["items"], list)


def verify_denial() -> None:
    # Task cancellation can close the model stream before another tool result.
    # The fixture receives only state transitions, never bearer material.
    def signal(stage: str) -> None:
        with client.open(mode + "/" + stage, timeout=4) as response:
            assert response.read() == b"ok"

    signal("verified")
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            token = credential()
        except HTTPError as error:
            if error.code != 403 or error.read() != b"renewal_denied":
                raise
            signal("denied")
            return
        claims = json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "==="))
        assert claims["user_id"] == int(actor) and claims["user_name"] == username
        time.sleep(0.2)
    raise TimeoutError("Renewal was not denied")


def main() -> None:
    previous = 0
    for step in range(3 if mode == "resident" else 1):
        if previous:
            time.sleep(max(0, previous + 0.15 - time.time()))
        if pause and not step:
            initial = os.environ["WEGENT_RUNTIME_AUTH_TOKEN"]
            injected = json.loads(
                base64.urlsafe_b64decode(initial.split(".")[1] + "===")
            )
            assert (
                injected["user_id"] == int(actor) and injected["user_name"] == username
            )
            assert time.time() < injected["exp"] <= time.time() + 8
            list_bases(initial)
            print("Verified launcher identity before renderer pause", flush=True)
            # Do not suspend the producer while the broker is waiting for rotation.
            if injected["exp"] - time.time() <= 4:
                time.sleep(max(0, injected["exp"] - 2 - time.time()))
                fresh = credential()
                rotated = json.loads(
                    base64.urlsafe_b64decode(fresh.split(".")[1] + "===")
                )
                assert rotated["exp"] > injected["exp"]
            with client.open(pause[0], timeout=4) as response:
                assert response.read() == b"paused"
        # Sample the broker after the producer stops, including any completed rotation.
        token = (
            credential() if step or pause else os.environ["WEGENT_RUNTIME_AUTH_TOKEN"]
        )
        claims = json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "==="))
        assert claims["user_id"] == int(actor) and claims["user_name"] == username
        if mode in ("private", "renewed-private"):
            binding = claims["runtime_binding"]
            assert binding["execution"] is None
            if mode == "renewed-private":
                assert binding["task"] == os.environ["WEGENT_TASK_ID"]
                assert not binding.get("private_conversation")
        expiry = claims["exp"]
        assert previous < expiry and time.time() < expiry <= time.time() + 8
        if pause and step == 1:
            assert (
                time.time() > previous + 1
            ), "Refresh did not wait for renderer recovery"
        list_bases(token)
        print("VERIFIED", expiry, flush=True)
        previous = expiry
        if mode.startswith("http://127.0.0.1:"):
            verify_denial()


if __name__ == "__main__":
    main()
