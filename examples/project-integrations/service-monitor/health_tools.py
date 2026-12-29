"""Expose one live, read-only startup check to a local collector."""

import os
from datetime import datetime, timezone

import httpx
from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

server = FastMCP(
    "Service health",
    host="127.0.0.1",
    port=47644,
    json_response=True,
    stateless_http=True,
)
STARTUP_URL = os.getenv("STARTUP_URL", "http://127.0.0.1:8000/api/startup")


@server.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False))
async def system_health() -> dict[str, str]:
    """Read the configured service. The caller cannot choose a URL or headers."""
    async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
        response = await client.get(STARTUP_URL)
    response.raise_for_status()
    status = response.json()["status"]
    if not isinstance(status, str) or not 0 < len(status) <= 80:
        raise ValueError("Invalid service status")
    return {"status": status, "at": datetime.now(timezone.utc).isoformat()}


if __name__ == "__main__":
    server.run(transport="streamable-http")
