# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Crawl4AI-backed web scraper strategy."""

import asyncio
import logging
from collections.abc import Awaitable
from contextlib import suppress
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Callable

import httpx

from app.services.web_scraper.classifier import ScrapeResultClassifier
from app.services.web_scraper.models import (
    ERROR_SSRF_BLOCKED,
    InternalScrapeResult,
    ScrapeDecision,
    ScrapeStatus,
)
from app.services.web_scraper.policy import ScrapePolicy
from app.services.web_scraper.profiles import BrowserProfile
from app.services.web_scraper.proxy import ProxyPlan
from app.services.web_scraper.quality import MarkdownQualityEvaluator
from app.services.web_scraper.security import (
    WebScraperSecurityError,
    WebScraperUrlGuard,
    admit_fetch_domain,
    browser_domain_admission,
    install_page_domain_admission,
    redact_url_for_logging,
)
from shared.telemetry.decorators import trace_async

logger = logging.getLogger(__name__)

CRAWL4AI_REDIRECT_PREFLIGHT_TIMEOUT = 10
CRAWL4AI_MAX_REDIRECTS = 10
REDIRECT_STATUS_CODES = {301, 302, 303, 307, 308}

PROXY_RETRY_STATUSES = {
    ScrapeStatus.NETWORK_FAILED,
    ScrapeStatus.TIMEOUT,
    ScrapeStatus.BLOCKED,
    ScrapeStatus.EMPTY,
    ScrapeStatus.LOW_QUALITY,
}

# Statuses that mean the page was fetched (2xx) but the primary strategy could
# not extract usable content. These are recoverable by Playwright at the service
# layer, so a hard proxy failure must not overwrite them.
REACHABLE_EXTRACTION_FAILURES = {
    ScrapeStatus.EMPTY,
    ScrapeStatus.LOW_QUALITY,
}


@dataclass
class _CrawlDocumentResponses:
    merge_iframes: Callable[[Any], Awaitable[Any]] | None
    page: Any = None
    statuses: dict[Any, int] = field(default_factory=dict)
    failed_responses: dict[Any, int] = field(default_factory=dict)
    iframes_changed_during_merge: bool = False
    extracted_url: str | None = None
    extracted_status: int | None = None

    def record(self, response):
        from playwright.async_api import Error as PlaywrightError

        request = response.request
        if request.resource_type != "document" or not request.is_navigation_request():
            return
        status = response.status
        if status in REDIRECT_STATUS_CODES and response.headers.get("location"):
            return
        try:
            frame = request.frame
        except PlaywrightError:
            return
        self.statuses[frame] = status
        if not 200 <= status < 300:
            self.failed_responses[frame] = self.failed_responses.get(frame, 0) + 1

    def status_for(self, frame) -> int | None:
        # A newly created iframe can receive its response before committing its URL.
        # A paused frame target keeps the URL empty until the response commits.
        if frame.url in ("", "about:blank") or frame.url.startswith(
            ("http://", "https://")
        ):
            return self.statuses.get(frame)
        return None


_document_responses: ContextVar[_CrawlDocumentResponses | None] = ContextVar(
    "crawl4ai_document_responses", default=None
)


async def prepare_crawl4ai_page(page, **kwargs):
    if responses := _document_responses.get():
        responses.page = page
        page.on("response", responses.record)
    return await install_page_domain_admission(page, **kwargs)


async def merge_crawl4ai_refresh_iframes(page, **kwargs):
    responses = _document_responses.get()
    if responses is None or responses.merge_iframes is None:
        return page

    failed_responses = responses.failed_responses.copy()
    removed_frames = set()
    for iframe in await page.query_selector_all("iframe"):
        frame = await iframe.content_frame()
        if frame is None:
            continue
        status = responses.status_for(frame)
        if status is not None and not 200 <= status < 300:
            await iframe.evaluate("element => element.remove()")
            removed_frames.add(frame)

    await responses.merge_iframes(page)
    # Only frames removed before the native merge are known to be absent from its HTML.
    responses.iframes_changed_during_merge = any(
        frame not in removed_frames and count != failed_responses.get(frame, 0)
        for frame, count in responses.failed_responses.items()
    )
    return page


async def capture_crawl4ai_extracted_document(page, **kwargs):
    if responses := _document_responses.get():
        responses.extracted_url = page.url
        responses.extracted_status = responses.status_for(page.main_frame)
    return page


class Crawl4AIScrapeStrategy:
    """Scrape pages through Crawl4AI."""

    def __init__(
        self,
        crawler_provider: Callable[[], Any],
        classifier: ScrapeResultClassifier,
        quality_evaluator: MarkdownQualityEvaluator,
    ) -> None:
        self._crawler_provider = crawler_provider
        self._classifier = classifier
        self._quality_evaluator = quality_evaluator

    @trace_async(
        span_name="web_scraper.crawl4ai.scrape",
        tracer_name="web_scraper",
        extract_attributes=lambda self, url, *args, **kwargs: {
            "url": redact_url_for_logging(url)
        },
    )
    async def scrape(
        self,
        url: str,
        policy: ScrapePolicy,
        profile: BrowserProfile,
        proxy_plan: ProxyPlan,
        guard: WebScraperUrlGuard,
    ) -> InternalScrapeResult:
        """Scrape a URL using the configured proxy strategy."""
        if proxy_plan.force_proxy and proxy_plan.has_proxy:
            return await self._crawl_once(
                url,
                policy,
                profile,
                proxy_plan.crawl4ai_proxy_config(),
                proxy_plan,
                True,
                guard,
            )

        if proxy_plan.fallback:
            direct_result = await self._crawl_once(
                url, policy, profile, None, proxy_plan, False, guard
            )
            direct_quality = self._quality_evaluator.evaluate(
                direct_result.markdown, policy, direct_result.quality_level
            )
            direct_decision = self._classifier.classify(direct_result, direct_quality)
            if (
                direct_decision.status not in PROXY_RETRY_STATUSES
                or not proxy_plan.has_proxy
            ):
                return direct_result
            proxy_result = await self._crawl_once(
                url,
                policy,
                profile,
                proxy_plan.crawl4ai_proxy_config(),
                proxy_plan,
                True,
                guard,
            )
            return self._select_fallback_result(
                direct_result, direct_decision, proxy_result, policy
            )

        return await self._crawl_once(
            url, policy, profile, None, proxy_plan, False, guard
        )

    def _select_fallback_result(
        self,
        direct_result: InternalScrapeResult,
        direct_decision: ScrapeDecision,
        proxy_result: InternalScrapeResult,
        policy: ScrapePolicy,
    ) -> InternalScrapeResult:
        """Pick the result that gives the best downstream recovery chance.

        Proxy retry exists to recover the page when the direct attempt could not
        reach or extract it. If the proxy attempt produced a clean success, use
        it. Otherwise, when the direct attempt reached the page (2xx) but the
        primary strategy extracted nothing, keep that reachable-but-empty result
        for ANY non-success proxy status (network failure, timeout, auth, rate
        limit, block, or even a proxy-path SSRF block). This preserves the signal
        the service layer needs to trigger the Playwright fallback instead of
        surfacing a proxy-attempt error that would fail an otherwise reachable
        page.

        This does not weaken SSRF protection: a direct result can only be in
        REACHABLE_EXTRACTION_FAILURES when it had no security error (the
        classifier maps any security_error_code to SSRF_BLOCKED first), so the
        direct result we keep was already validated. The Playwright fallback then
        re-validates redirects, the final URL, and frame URLs through the same
        guard (and the same proxy), so a proxy-path SSRF is re-enforced there
        rather than silently bypassed.
        """
        proxy_quality = self._quality_evaluator.evaluate(
            proxy_result.markdown, policy, proxy_result.quality_level
        )
        proxy_decision = self._classifier.classify(proxy_result, proxy_quality)
        if proxy_decision.status == ScrapeStatus.OK:
            return proxy_result
        if direct_decision.status in REACHABLE_EXTRACTION_FAILURES:
            return direct_result
        return proxy_result

    @trace_async(
        span_name="web_scraper.crawl4ai.crawl_once",
        tracer_name="web_scraper",
        extract_attributes=lambda self, url, *args, **kwargs: {
            "url": redact_url_for_logging(url)
        },
    )
    async def _crawl_once(
        self,
        url: str,
        policy: ScrapePolicy,
        profile: BrowserProfile,
        proxy_config: dict[str, str] | None,
        proxy_plan: ProxyPlan,
        use_proxy: bool,
        guard: WebScraperUrlGuard,
    ) -> InternalScrapeResult:
        try:
            await self._validate_redirect_chain(url, proxy_plan, guard, use_proxy)
            crawler = await self._crawler_provider()
            run_config = self._build_run_config(policy, profile, proxy_config)
            responses = None
            if policy.allow_short_content:
                merge_iframes = (
                    crawler.crawler_strategy.process_iframes
                    if policy.process_iframes
                    else None
                )
                responses = _CrawlDocumentResponses(merge_iframes)
            token = _document_responses.set(responses)
            try:
                async with browser_domain_admission():
                    result = await crawler.arun(url=url, config=run_config)
            finally:
                _document_responses.reset(token)
                if responses is not None and responses.page is not None:
                    with suppress(Exception):
                        responses.page.remove_listener("response", responses.record)

            internal = self._to_internal_result(
                url,
                result,
                guard,
                final_url=responses.extracted_url if responses else None,
            )
            if responses is not None and responses.extracted_status is not None:
                internal.status_code = responses.extracted_status
            status_code = internal.status_code
            if (
                policy.allow_short_content
                and status_code is not None
                and not 200 <= status_code < 300
            ):
                return InternalScrapeResult(
                    url=url,
                    final_url=internal.final_url,
                    status_code=status_code,
                    success=False,
                    error_message=f"HTTP {status_code} while fetching the web document",
                )
            if responses is not None and responses.iframes_changed_during_merge:
                return InternalScrapeResult(
                    url=url,
                    final_url=internal.final_url,
                    status_code=status_code,
                    success=False,
                    error_message="A frame response failed during HTML extraction",
                )
            return internal
        except WebScraperSecurityError as exc:
            return InternalScrapeResult(
                url=url,
                success=False,
                error_message=exc.message,
                security_error_code=exc.error_code,
            )
        except asyncio.TimeoutError:
            return InternalScrapeResult(
                url=url,
                success=False,
                error_message="Crawl4AI request timed out",
            )
        except Exception as exc:
            logger.warning(
                "Crawl4AI scrape failed for %s: %s", redact_url_for_logging(url), exc
            )
            return InternalScrapeResult(url=url, success=False, error_message=str(exc))

    async def _validate_redirect_chain(
        self,
        url: str,
        proxy_plan: ProxyPlan,
        guard: WebScraperUrlGuard,
        use_proxy: bool,
    ) -> None:
        async with httpx.AsyncClient(
            timeout=CRAWL4AI_REDIRECT_PREFLIGHT_TIMEOUT,
            follow_redirects=False,
            **proxy_plan.httpx_client_kwargs(use_proxy=use_proxy),
        ) as client:
            current_url = url
            for _ in range(CRAWL4AI_MAX_REDIRECTS + 1):
                await admit_fetch_domain(current_url)
                async with client.stream(
                    "GET",
                    current_url,
                    headers={"Range": "bytes=0-0"},
                ) as response:
                    if response.status_code not in REDIRECT_STATUS_CODES:
                        guard.validate_final_url(url, str(response.url))
                        return

                    location = response.headers.get("location")
                    if not location:
                        guard.validate_final_url(url, str(response.url))
                        return

                    current_url = guard.validate_redirect_target(
                        url,
                        str(response.url),
                        location,
                    )

            raise WebScraperSecurityError(
                ERROR_SSRF_BLOCKED,
                f"Redirect chain exceeded {CRAWL4AI_MAX_REDIRECTS} hops",
            )

    def _build_run_config(
        self,
        policy: ScrapePolicy,
        profile: BrowserProfile,
        proxy_config: dict[str, str] | None,
    ) -> Any:
        from crawl4ai import CacheMode, CrawlerRunConfig

        config_kwargs = {
            "wait_until": policy.wait_until,
            "wait_for": policy.wait_for,
            "delay_before_return_html": policy.delay_before_return_html,
            "page_timeout": policy.page_timeout_ms,
            "process_iframes": policy.process_iframes
            and not policy.allow_short_content,
            "cache_mode": CacheMode.BYPASS,
            "remove_overlay_elements": False,
            "locale": profile.locale,
            "timezone_id": profile.timezone_id,
            "user_agent": profile.user_agent,
            "user_agent_mode": profile.user_agent_mode,
        }

        if proxy_config:
            config_kwargs["proxy_config"] = proxy_config

        return CrawlerRunConfig(**config_kwargs)

    def _to_internal_result(
        self,
        original_url: str,
        result: Any,
        guard: WebScraperUrlGuard,
        *,
        final_url: str | None = None,
    ) -> InternalScrapeResult:
        metadata = result.metadata or {}
        headers = getattr(result, "response_headers", None) or {}
        if final_url is None:
            final_url = (
                str(result.url) if getattr(result, "url", None) else original_url
            )
        guard.validate_final_url(original_url, final_url)

        return InternalScrapeResult(
            url=original_url,
            final_url=final_url,
            title=metadata.get("title") or None,
            description=metadata.get("description") or None,
            markdown=getattr(result, "markdown", None) or "",
            content_type=self._get_content_type(headers),
            status_code=getattr(result, "status_code", None),
            success=bool(getattr(result, "success", False)),
            error_message=getattr(result, "error_message", None),
            response_headers=headers,
            extraction_method="crawl4ai",
            quality_level="structured",
        )

    def _get_content_type(self, headers: dict) -> str | None:
        for key, value in headers.items():
            if key.lower() == "content-type":
                return value
        return None
