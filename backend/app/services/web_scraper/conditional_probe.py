# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Headers-only webpage probe using the scraper's URL and proxy policy."""

import asyncio
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

from app.core.config import settings
from app.services.web_scraper.proxy import ProxyResolver
from app.services.web_scraper.security import WebScraperUrlGuard

_REDIRECTS = {301, 302, 303, 307, 308}


@dataclass(frozen=True)
class WebProbe:
    status: int | None = None
    validators: dict | None = None


async def probe_web_page(url: str, validators: dict) -> WebProbe:
    """Read response headers with a deadline, without downloading the body."""
    try:
        return await asyncio.wait_for(_probe(url, validators), timeout=5)
    except (TimeoutError, httpx.HTTPError, httpx.InvalidURL):
        return WebProbe()


async def _probe(url: str, validators: dict) -> WebProbe:
    guard = WebScraperUrlGuard()
    await asyncio.to_thread(guard.validate_initial_url, url)
    proxy = ProxyResolver().resolve(
        mode=settings.WEBSCRAPER_PROXY_MODE, raw_url=settings.WEBSCRAPER_PROXY
    )
    async with httpx.AsyncClient(
        follow_redirects=False, trust_env=False, **proxy.httpx_client_kwargs()
    ) as client:
        current = url
        for _ in range(6):
            headers = _conditional_headers(current, validators)
            async with client.stream("GET", current, headers=headers) as response:
                status = response.status_code
                location = response.headers.get("location")
                if status in _REDIRECTS and location:
                    current = await asyncio.to_thread(
                        guard.validate_redirect_target, url, current, location
                    )
                    if urlsplit(current).scheme not in {"http", "https"}:
                        return WebProbe()
                    continue
                if status == 304 and not headers:
                    return WebProbe()
                if status != 200:
                    return WebProbe(status)
                return WebProbe(
                    status,
                    {
                        "url": current,
                        "etag": response.headers.get("etag"),
                        "last_modified": response.headers.get("last-modified"),
                    },
                )
    return WebProbe()


def _conditional_headers(url: str, validators: dict) -> dict[str, str]:
    if validators.get("url") != url:
        return {}
    return {
        header: validators[key]
        for key, header in (
            ("etag", "If-None-Match"),
            ("last_modified", "If-Modified-Since"),
        )
        if validators.get(key)
    }
