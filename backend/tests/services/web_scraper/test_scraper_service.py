import asyncio
from io import BytesIO
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

import app.services.web_scraper.pdf_extractor as pdf_extractor_module
import app.services.web_scraper.security as security_module
from app.services.web_scraper.models import ERROR_INVALID_URL, InternalScrapeResult
from app.services.web_scraper.pdf_extractor import PdfExtractor
from app.services.web_scraper.policy import ScrapePolicy
from app.services.web_scraper.proxy import ProxyMode, ProxyPlan
from app.services.web_scraper.scraper_service import ScrapedContent, WebScraperService
from app.services.web_scraper.security import WebScraperUrlGuard


class FakeCrawlStrategy:
    def __init__(self, result: InternalScrapeResult) -> None:
        self.result = result

    async def scrape(self, **kwargs: Any) -> InternalScrapeResult:
        return self.result


class FakePdfExtractor:
    def __init__(self, result: InternalScrapeResult) -> None:
        self.result = result
        self.seen_url = None

    async def extract(self, pdf_url: str, **kwargs: Any) -> InternalScrapeResult:
        self.seen_url = pdf_url
        return self.result


class FakePlaywrightStrategy:
    def __init__(self, result: InternalScrapeResult) -> None:
        self.result = result
        self.called = False

    async def scrape(self, **kwargs: Any) -> InternalScrapeResult:
        self.called = True
        return self.result


class RecordingPdfExtractor(PdfExtractor):
    def __init__(self, fail_direct: bool = False) -> None:
        self.fail_direct = fail_direct
        self.attempts: list[bool] = []

    async def _download_once(
        self,
        pdf_url: str,
        proxy_plan: ProxyPlan,
        guard: WebScraperUrlGuard,
        use_proxy: bool,
    ) -> httpx.Response:
        self.attempts.append(use_proxy)
        if self.fail_direct and not use_proxy:
            raise httpx.TimeoutException("direct timed out")
        return httpx.Response(
            200,
            request=httpx.Request("GET", pdf_url),
            content=b"%PDF",
        )


class FakeRedirectingAsyncClient:
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self.follow_redirects = kwargs.get("follow_redirects")

    async def __aenter__(self) -> "FakeRedirectingAsyncClient":
        return self

    async def __aexit__(self, *args: Any) -> None:
        return None

    async def get(self, url: str) -> httpx.Response:
        if url == "https://example.com/start.pdf":
            return httpx.Response(
                302,
                headers={"location": "/final.pdf"},
                request=httpx.Request("GET", url),
            )
        return httpx.Response(
            200,
            request=httpx.Request("GET", url),
            content=b"%PDF",
        )


class RecordingRedirectGuard(WebScraperUrlGuard):
    def __init__(self) -> None:
        self.redirects: list[tuple[str, str, str]] = []
        self.final_urls: list[tuple[str, str]] = []

    def validate_redirect_target(
        self, original_url: str, current_url: str, location: str
    ) -> str:
        self.redirects.append((original_url, current_url, location))
        return super().validate_redirect_target(original_url, current_url, location)

    def validate_final_url(self, original_url: str, final_url: str) -> None:
        self.final_urls.append((original_url, final_url))
        super().validate_final_url(original_url, final_url)


def prepare_service(monkeypatch: pytest.MonkeyPatch) -> WebScraperService:
    service = WebScraperService()
    monkeypatch.setattr(service, "_check_crawl4ai", lambda: True)
    monkeypatch.setattr(service._guard, "validate_initial_url", lambda url: None)
    return service


@pytest.mark.parametrize(
    ("first_status", "final_status"), [(302, 200), (302, 500), (500, 500)]
)
async def test_refresh_checks_crawl4ai_final_http_response(
    monkeypatch, first_status, final_status
):
    service = prepare_service(monkeypatch)
    start_url = "https://example.com/start"
    final_url = "https://example.com/hours" if first_status == 302 else start_url
    body = "Open 9am–6pm."
    hooks = {}
    listeners = {}
    page = SimpleNamespace(
        url=final_url,
        main_frame=MagicMock(url=final_url),
        on=listeners.__setitem__,
        remove_listener=MagicMock(),
    )

    async def arun(**kwargs):
        await hooks["on_page_context_created"](
            page, context=SimpleNamespace(), config=SimpleNamespace()
        )
        listeners["response"](
            SimpleNamespace(
                status=final_status,
                request=SimpleNamespace(
                    frame=page.main_frame,
                    resource_type="document",
                    is_navigation_request=lambda: True,
                ),
            )
        )
        await asyncio.create_task(hooks["before_return_html"](page))
        return SimpleNamespace(
            status_code=first_status,
            url=final_url,
            metadata={},
            success=True,
            markdown=body,
        )

    crawler = SimpleNamespace(
        crawler_strategy=SimpleNamespace(
            set_hook=hooks.__setitem__, process_iframes=AsyncMock()
        ),
        start=AsyncMock(),
        arun=arun,
    )
    monkeypatch.setattr("crawl4ai.AsyncWebCrawler", lambda **kwargs: crawler)
    monkeypatch.setattr(
        service._crawl4ai_strategy, "_validate_redirect_chain", AsyncMock()
    )
    monkeypatch.setattr(service._guard, "validate_final_url", lambda *urls: None)
    fallback = AsyncMock()
    monkeypatch.setattr(service._playwright_strategy, "scrape", fallback)

    result = await service.scrape_url(start_url, allow_short_content=True)

    assert result.success == (final_status == 200)
    if final_status == 200:
        assert result.content == body
        assert result.url == final_url
    else:
        assert result.error_code == "FETCH_FAILED"
        assert body not in (result.content or "")
    fallback.assert_not_awaited()


@pytest.mark.parametrize("fails_during_merge", [False, True])
async def test_refresh_only_rejects_iframe_failures_that_can_enter_crawl4ai_html(
    monkeypatch, fails_during_merge
):
    service = prepare_service(monkeypatch)
    url = "https://example.com/hours"
    body = "Open 9am–6pm."
    failed_body = "Closed Monday."
    hooks = {}
    listeners = {}
    frame = MagicMock(url=f"{url}/frame")
    removed = False

    def fail_frame():
        listeners["response"](
            SimpleNamespace(
                status=500,
                request=SimpleNamespace(
                    frame=frame,
                    resource_type="document",
                    is_navigation_request=lambda: True,
                ),
            )
        )

    async def content_frame():
        if not fails_during_merge:
            fail_frame()
        return frame

    async def remove_iframe(script):
        nonlocal removed
        removed = True

    iframe = SimpleNamespace(content_frame=content_frame, evaluate=remove_iframe)
    page = SimpleNamespace(
        url=url,
        main_frame=MagicMock(url=url),
        on=listeners.__setitem__,
        remove_listener=MagicMock(),
        query_selector_all=AsyncMock(return_value=[iframe]),
    )

    async def merge_iframes(page):
        if fails_during_merge:
            fail_frame()

    async def arun(**kwargs):
        await hooks["on_page_context_created"](
            page, context=SimpleNamespace(), config=SimpleNamespace()
        )
        await hooks["before_retrieve_html"](page)
        await hooks["before_return_html"](page)
        return SimpleNamespace(
            status_code=200,
            url=url,
            metadata={},
            success=True,
            markdown=body if removed else f"{body}\n\n{failed_body}",
        )

    crawler = SimpleNamespace(
        crawler_strategy=SimpleNamespace(
            set_hook=hooks.__setitem__, process_iframes=merge_iframes
        ),
        start=AsyncMock(),
        arun=arun,
    )
    monkeypatch.setattr("crawl4ai.AsyncWebCrawler", lambda **kwargs: crawler)
    monkeypatch.setattr(
        service._crawl4ai_strategy, "_validate_redirect_chain", AsyncMock()
    )
    monkeypatch.setattr(service._guard, "validate_final_url", lambda *urls: None)
    monkeypatch.setattr(
        service._policy_resolver,
        "resolve",
        lambda url: ScrapePolicy(fallback_enabled=False),
    )

    result = await service.scrape_url(url, allow_short_content=True)

    assert result.success == (not fails_during_merge)
    assert (result.content or "") == ("" if fails_during_merge else body)


@pytest.mark.parametrize(
    ("path", "success"),
    [("redirect", True), ("script", False), ("failed_frame", False), ("mixed", True)],
)
async def test_crawl4ai_refresh_filters_failed_document_responses(
    monkeypatch, tmp_path, path, success
):
    from functools import partial
    from urllib.parse import urlsplit

    import crawl4ai
    from aiohttp import web
    from aiohttp.test_utils import TestServer
    from playwright.async_api import Error as PlaywrightError

    from app.core.config import settings
    from app.services.web_scraper.security import fetch_domain_admission

    good_body = "Open 9am–6pm."
    error_body = "Closed Monday."

    async def serve(request):
        case = request.match_info["case"]
        if case == "redirect":
            raise web.HTTPFound("/good")
        if case == "script":
            text = (
                "<main>Loading library information.</main>"
                "<script>setTimeout(() => location.assign('/error'), 250)</script>"
            )
        elif case in {"failed_frame", "mixed"}:
            origin = f"http://127.0.0.1:{server.port}"
            frames = f'<iframe src="{origin}/error"></iframe>'
            if case == "mixed":
                frames += f'<iframe src="{origin}/redirect"></iframe>'
            text = f'<main id="arrival">{frames}</main>'
        else:
            body = good_body if case == "good" else error_body
            text = f'<main id="arrival"><p>{body}</p></main>'
        return web.Response(
            text=text,
            content_type="text/html",
            status=500 if case == "error" else 200,
        )

    def local_url(url):
        return urlsplit(url).hostname in {"localhost", "127.0.0.1"}

    async def admit(url):
        assert local_url(url)

    browser_config = crawl4ai.BrowserConfig

    def local_browser_config(**kwargs):
        kwargs.update(use_managed_browser=False, accept_downloads=False, verbose=False)
        return browser_config(**kwargs)

    monkeypatch.setattr(crawl4ai, "BrowserConfig", local_browser_config)
    monkeypatch.setattr(
        crawl4ai,
        "AsyncWebCrawler",
        partial(crawl4ai.AsyncWebCrawler, base_directory=str(tmp_path)),
    )
    monkeypatch.setattr(security_module, "_validate_url_for_ssrf", local_url)
    monkeypatch.setattr(settings, "WEBSCRAPER_PROXY_MODE", "none")
    monkeypatch.setattr(settings, "WEBSCRAPER_PROXY", "")
    app = web.Application()
    app.router.add_get("/{case}", serve)
    service = WebScraperService()
    policy = ScrapePolicy(
        wait_for="css:#arrival",
        page_timeout_ms=5000,
        total_timeout_seconds=15,
        fallback_enabled=False,
    )
    monkeypatch.setattr(service._policy_resolver, "resolve", lambda url: policy)
    token = fetch_domain_admission.set(admit)
    try:
        async with TestServer(app) as server:
            try:
                await service._get_crawler()
            except PlaywrightError as exc:
                if "Executable doesn't exist" in str(exc):
                    pytest.skip("Playwright Chromium is not installed")
                raise
            result = await service.scrape_url(
                f"http://localhost:{server.port}/{path}", allow_short_content=True
            )
    finally:
        fetch_domain_admission.reset(token)
        await service.close()

    assert result.success == success
    assert error_body not in (result.content or "")
    assert (good_body in (result.content or "")) == success
    if path == "script":
        assert result.error_code == "FETCH_FAILED"


async def test_scrape_url_preserves_public_success_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = prepare_service(monkeypatch)
    service._crawl4ai_strategy = FakeCrawlStrategy(
        InternalScrapeResult(
            url="https://example.com",
            final_url="https://example.com/final",
            title="Example",
            description="Description",
            markdown="This is enough markdown content for the scraper to accept.",
        )
    )

    result = await service.scrape_url("https://example.com")

    assert isinstance(result, ScrapedContent)
    assert result.success is True
    assert result.title == "Example"
    assert result.description == "Description"
    assert result.url == "https://example.com/final"
    assert result.content_length == len(result.content)


@pytest.mark.parametrize(
    ("body", "status", "quality_level", "accepted"),
    [
        (
            "营业时间：周一至周五9点至18点，周末及节假日均休息。",
            200,
            "structured",
            True,
        ),
        ("请先登录后查看内容", 200, "structured", False),
        ("Access denied. Please complete captcha.", 200, "structured", False),
        ("   ", 200, "structured", False),
        ("营业时间：周一至周五9点至18点。", 500, "structured", False),
        ("短的未结构化降级内容", 200, "degraded", True),
        ("Access denied", 200, "degraded", False),
    ],
)
async def test_refresh_short_content_uses_real_quality_and_classification(
    monkeypatch, body, status, quality_level, accepted
):
    service = prepare_service(monkeypatch)
    external_result = InternalScrapeResult(
        url="https://example.com/hours",
        markdown=body,
        status_code=status,
        success=status == 200,
        quality_level=quality_level,
    )
    service._crawl4ai_strategy = FakeCrawlStrategy(external_result)
    service._playwright_strategy = FakePlaywrightStrategy(external_result)
    result = await service.scrape_url(external_result.url, allow_short_content=True)
    assert result.success is accepted
    if accepted:
        assert result.content == body
        # Opt-in is per request, not a mutation of the shared site policy.
        normal = await service.scrape_url(external_result.url)
        assert not normal.success
    else:
        assert result.error_code


@pytest.mark.parametrize(
    "body,accepted", [("Open 9am-6pm.", True), ("Access denied", False), ("", False)]
)
async def test_refresh_short_pdf_uses_real_extraction_and_quality(
    monkeypatch, body, accepted
):
    from PyPDF2 import PdfWriter
    from PyPDF2.generic import DecodedStreamObject, DictionaryObject, NameObject

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=100)
    page = writer.pages[0]
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }
    )
    page[NameObject("/Resources")] = DictionaryObject(
        {
            NameObject("/Font"): DictionaryObject(
                {NameObject("/F1"): writer._add_object(font)}
            )
        }
    )
    stream = DecodedStreamObject()
    stream.set_data(f"BT /F1 12 Tf 10 50 Td ({body}) Tj ET".encode("ascii"))
    page[NameObject("/Contents")] = writer._add_object(stream)
    output = BytesIO()
    writer.write(output)
    url = "https://example.com/hours.pdf"
    download = httpx.Response(
        200,
        content=output.getvalue(),
        request=httpx.Request("GET", url),
        headers={"content-type": "application/pdf"},
    )
    service = prepare_service(monkeypatch)
    monkeypatch.setattr(
        service._pdf_extractor, "_download_pdf", AsyncMock(return_value=download)
    )

    result = await service.scrape_url(url, allow_short_content=True)

    assert result.success is accepted
    if accepted:
        assert body in result.content
        assert len(result.content) < 50
        assert not (await service.scrape_url(url)).success
    else:
        assert result.error_code


async def test_pdf_extractor_uses_primary_final_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = prepare_service(monkeypatch)
    service._crawl4ai_strategy = FakeCrawlStrategy(
        InternalScrapeResult(
            url="https://example.com/file",
            final_url="https://cdn.example.com/file.pdf",
            markdown="",
            content_type="application/pdf",
        )
    )
    pdf_extractor = FakePdfExtractor(
        InternalScrapeResult(
            url="https://cdn.example.com/file.pdf",
            final_url="https://cdn.example.com/file.pdf",
            markdown="This is extracted PDF text content with sufficient length.",
            quality_level="degraded",
            extraction_method="pdf",
        )
    )
    service._pdf_extractor = pdf_extractor

    result = await service.scrape_url("https://example.com/file")

    assert result.success is True
    assert pdf_extractor.seen_url == "https://cdn.example.com/file.pdf"


async def test_direct_pdf_url_does_not_require_crawl4ai(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = prepare_service(monkeypatch)
    monkeypatch.setattr(service, "_check_crawl4ai", lambda: False)
    pdf_extractor = FakePdfExtractor(
        InternalScrapeResult(
            url="https://example.com/file.pdf",
            final_url="https://example.com/file.pdf",
            markdown="This is extracted PDF text content with sufficient length.",
            quality_level="degraded",
            extraction_method="pdf",
        )
    )
    service._pdf_extractor = pdf_extractor

    result = await service.scrape_url("https://example.com/file.pdf")

    assert result.success is True
    assert pdf_extractor.seen_url == "https://example.com/file.pdf"


async def test_pdf_extractor_validates_initial_url() -> None:
    result = await PdfExtractor().extract(
        pdf_url="file:///tmp/local.pdf",
        proxy_plan=ProxyPlan(mode=ProxyMode.NONE),
        guard=WebScraperUrlGuard(),
    )

    assert result.success is False
    assert result.security_error_code == ERROR_INVALID_URL


async def test_pdf_download_fallback_tries_direct_first() -> None:
    extractor = RecordingPdfExtractor()

    await extractor._download_pdf(
        pdf_url="https://example.com/file.pdf",
        proxy_plan=ProxyPlan(
            mode=ProxyMode.FALLBACK,
            raw_url="http://proxy.example.com:8080",
        ),
        guard=WebScraperUrlGuard(),
    )

    assert extractor.attempts == [False]


async def test_pdf_download_fallback_retries_proxy_after_direct_failure() -> None:
    extractor = RecordingPdfExtractor(fail_direct=True)

    await extractor._download_pdf(
        pdf_url="https://example.com/file.pdf",
        proxy_plan=ProxyPlan(
            mode=ProxyMode.FALLBACK,
            raw_url="http://proxy.example.com:8080",
        ),
        guard=WebScraperUrlGuard(),
    )

    assert extractor.attempts == [False, True]


async def test_pdf_download_proxy_mode_uses_proxy_first() -> None:
    extractor = RecordingPdfExtractor()

    await extractor._download_pdf(
        pdf_url="https://example.com/file.pdf",
        proxy_plan=ProxyPlan(
            mode=ProxyMode.PROXY,
            raw_url="http://proxy.example.com:8080",
        ),
        guard=WebScraperUrlGuard(),
    )

    assert extractor.attempts == [True]


async def test_pdf_download_validates_redirect_before_following(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(security_module, "_validate_url_for_ssrf", lambda url: True)
    monkeypatch.setattr(
        pdf_extractor_module.httpx,
        "AsyncClient",
        FakeRedirectingAsyncClient,
    )
    guard = RecordingRedirectGuard()

    response = await PdfExtractor()._download_once(
        pdf_url="https://example.com/start.pdf",
        proxy_plan=ProxyPlan(mode=ProxyMode.NONE),
        guard=guard,
        use_proxy=False,
    )

    assert str(response.url) == "https://example.com/final.pdf"
    assert guard.redirects == [
        (
            "https://example.com/start.pdf",
            "https://example.com/start.pdf",
            "/final.pdf",
        )
    ]
    assert guard.final_urls[-1] == (
        "https://example.com/start.pdf",
        "https://example.com/final.pdf",
    )


async def test_pdf_extract_empty_text_is_successful_empty_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(security_module, "_validate_url_for_ssrf", lambda url: True)
    extractor = PdfExtractor()
    response = httpx.Response(
        200,
        request=httpx.Request("GET", "https://example.com/empty.pdf"),
        content=b"%PDF",
    )

    async def download_pdf(*args: Any, **kwargs: Any) -> httpx.Response:
        return response

    monkeypatch.setattr(extractor, "_download_pdf", download_pdf)
    monkeypatch.setattr(extractor, "_extract_pdf_text", lambda response: ("", None))

    result = await extractor.extract(
        pdf_url="https://example.com/empty.pdf",
        proxy_plan=ProxyPlan(mode=ProxyMode.NONE),
        guard=WebScraperUrlGuard(),
    )

    assert result.success is True
    assert result.error_message is None
    assert result.markdown == ""
    assert result.source_parts == []


async def test_low_quality_primary_uses_playwright_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = prepare_service(monkeypatch)
    service._crawl4ai_strategy = FakeCrawlStrategy(
        InternalScrapeResult(url="https://example.com", markdown="short")
    )
    playwright = FakePlaywrightStrategy(
        InternalScrapeResult(
            url="https://example.com",
            final_url="https://example.com",
            markdown="This fallback content is long enough to be accepted.",
        )
    )
    service._playwright_strategy = playwright

    result = await service.scrape_url("https://example.com")

    assert playwright.called is True
    assert result.success is True
    assert result.content == "This fallback content is long enough to be accepted."


async def test_reachable_empty_2xx_primary_uses_playwright_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = prepare_service(monkeypatch)
    service._crawl4ai_strategy = FakeCrawlStrategy(
        InternalScrapeResult(
            url="https://example.com",
            success=False,
            status_code=200,
            error_message="Blocked by anti-bot protection: minimal_text",
        )
    )
    playwright = FakePlaywrightStrategy(
        InternalScrapeResult(
            url="https://example.com",
            final_url="https://example.com",
            markdown="This fallback content is long enough to be accepted.",
        )
    )
    service._playwright_strategy = playwright

    result = await service.scrape_url("https://example.com")

    assert playwright.called is True
    assert result.success is True
    assert result.content == "This fallback content is long enough to be accepted."
