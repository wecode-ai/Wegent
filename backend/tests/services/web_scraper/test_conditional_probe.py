# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest

from app.services.web_scraper import conditional_probe
from app.services.web_scraper.security import WebScraperSecurityError

SOURCE = "https://example.com/page"
DESTINATION = "https://docs.example.com/page"


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [304, 403, 405, 404, 410, 200])
async def test_probe_sends_validators_only_to_the_recorded_redirect_target(
    monkeypatch, status
):
    requested = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        requested.append(url)
        if url == SOURCE:
            assert "if-none-match" not in request.headers
            return httpx.Response(302, headers={"location": DESTINATION})
        assert url == DESTINATION
        assert request.headers["if-none-match"] == '"existing"'
        return httpx.Response(status, headers={"etag": '"latest"'})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(conditional_probe.httpx, "AsyncClient", lambda **_: client)
    monkeypatch.setattr(
        "app.services.web_scraper.security._validate_url_for_ssrf",
        lambda url: url in {SOURCE, DESTINATION},
    )

    result = await conditional_probe.probe_web_page(
        SOURCE, {"url": DESTINATION, "etag": '"existing"'}
    )

    assert result.status == status
    assert requested == [SOURCE, DESTINATION]


@pytest.mark.asyncio
async def test_probe_does_not_request_blocked_redirect(monkeypatch):
    requested = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested.append(str(request.url))
        return httpx.Response(302, headers={"location": DESTINATION})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(conditional_probe.httpx, "AsyncClient", lambda **_: client)
    monkeypatch.setattr(
        "app.services.web_scraper.security._validate_url_for_ssrf",
        lambda url: url == SOURCE,
    )

    with pytest.raises(WebScraperSecurityError):
        await conditional_probe.probe_web_page(SOURCE, {})

    assert requested == [SOURCE]


@pytest.mark.asyncio
async def test_probe_deadline_allows_scraper_to_continue(monkeypatch):
    monkeypatch.setattr(
        conditional_probe, "_probe", AsyncMock(side_effect=asyncio.TimeoutError)
    )
    assert (await conditional_probe.probe_web_page(SOURCE, {})).status is None


@pytest.mark.parametrize("etag", ['"donné"', '"bad\nheader"', ' "trailing-space" '])
def test_unsafe_validator_is_omitted_from_probe_headers(etag):
    assert (
        conditional_probe._conditional_headers(SOURCE, {"url": SOURCE, "etag": etag})
        == {}
    )
