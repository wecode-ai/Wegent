import asyncio
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services.web_scraper.models import InternalScrapeResult, SourcePart
from app.services.web_scraper.policy import ScrapePolicy
from app.services.web_scraper.profiles import BrowserProfile
from app.services.web_scraper.proxy import ProxyMode, ProxyPlan
from app.services.web_scraper.security import (
    WebScraperUrlGuard,
    browser_domain_admission,
    fetch_domain_admission,
    install_page_domain_admission,
)
from app.services.web_scraper.strategies.playwright_frame_strategy import (
    PlaywrightFrameExtractionStrategy,
    PlaywrightResources,
)


class FakeFrame:
    def __init__(
        self,
        html: str,
        text: str,
        title: str = "Frame Title",
        url: str = "https://example.com/frame",
    ) -> None:
        self.html = html
        self.text = text
        self.title = title
        self.url = url

    async def wait_for_load_state(self, *args: Any, **kwargs: Any) -> None:
        return None

    async def evaluate(self, script: str) -> str | None:
        if "innerHTML" in script:
            return self.html
        if "innerText" in script:
            return self.text
        if "document.title" in script:
            return self.title
        return None


class RecordingPlaywrightStrategy(PlaywrightFrameExtractionStrategy):
    def __init__(self, results: list[InternalScrapeResult]) -> None:
        super().__init__()
        self.results = results
        self.attempts: list[bool] = []

    async def _scrape_once(
        self,
        playwright: Any,
        url: str,
        policy: ScrapePolicy,
        profile: BrowserProfile,
        proxy_plan: ProxyPlan,
        guard: WebScraperUrlGuard,
        use_proxy: bool,
    ) -> InternalScrapeResult:
        self.attempts.append(use_proxy)
        return self.results.pop(0)


@pytest.mark.parametrize("structured", [True, False])
async def test_refresh_retains_short_frames_after_quality_checks(structured):
    strategy = PlaywrightFrameExtractionStrategy()
    body = "营业时间：周一至周五9点至18点，周末及节假日均休息。"
    frame = FakeFrame(html=f"<p>{body}</p>" if structured else "", text=body)
    blocked = FakeFrame(html="<p>Access denied</p>", text="Access denied")
    private_body = body + "（私有页面）"
    private = FakeFrame(
        html=f"<p>{private_body}</p>", text=private_body, url="http://127.0.0.1/frame"
    )
    page = SimpleNamespace(frames=[frame, frame, blocked, private])
    guard = WebScraperUrlGuard()
    policy = ScrapePolicy(allow_short_content=True)

    parts = await strategy._extract_source_parts(page, policy, guard)

    assert len(parts) == 1
    assert parts[0].markdown == body
    assert parts[0].quality_level == ("structured" if structured else "degraded")
    assert await strategy._extract_source_parts(page, ScrapePolicy(), guard) == []


@pytest.mark.parametrize("status", [200, 500])
async def test_refresh_requires_successful_playwright_response(status):
    from app.services.web_scraper.classifier import ScrapeResultClassifier
    from app.services.web_scraper.quality import MarkdownQualityEvaluator

    url = "https://example.com/hours"
    body = "Open 9am-6pm."
    main_frame = FakeFrame(f"<p>{body}</p>", body, url=url)
    page = SimpleNamespace(
        url=url,
        on=MagicMock(),
        goto=AsyncMock(return_value=SimpleNamespace(status=status, headers={})),
        main_frame=main_frame,
        frames=[main_frame],
        title=AsyncMock(return_value=""),
        evaluate_handle=AsyncMock(return_value=object()),
        evaluate=AsyncMock(return_value=True),
    )
    context = SimpleNamespace(new_page=AsyncMock(return_value=page), route=AsyncMock())
    browser = SimpleNamespace(new_context=AsyncMock(return_value=context))
    playwright = SimpleNamespace(
        chromium=SimpleNamespace(launch=AsyncMock(return_value=browser))
    )
    policy = ScrapePolicy(allow_short_content=True, delay_before_return_html=0)
    result = await PlaywrightFrameExtractionStrategy()._perform_playwright_scrape(
        playwright,
        PlaywrightResources(),
        url,
        policy,
        BrowserProfile(name="desktop_chrome_cn"),
        ProxyPlan(mode=ProxyMode.NONE),
        MagicMock(spec=WebScraperUrlGuard),
        use_proxy=False,
    )

    quality = MarkdownQualityEvaluator().evaluate(
        result.markdown, policy, result.quality_level
    )
    decision = ScrapeResultClassifier().classify(result, quality)
    assert result.status_code == status
    assert result.success == (status == 200)
    if status == 200:
        assert body in result.markdown
        assert decision.status.value == "ok"
    else:
        assert not result.markdown
        assert decision.error_code == "FETCH_FAILED"


@pytest.mark.parametrize("include_successful_frame", [True, False])
async def test_refresh_excludes_failed_frame_after_redirect(
    monkeypatch, include_successful_frame
):
    from urllib.parse import urlsplit

    from aiohttp import web
    from aiohttp.test_utils import TestServer
    from playwright.async_api import Error as PlaywrightError
    from playwright.async_api import async_playwright

    success_body = "Open 9am–6pm."
    error_body = "Closed Monday."

    async def root(request):
        origin = f"http://127.0.0.1:{server.port}"
        html = f'<iframe src="{origin}/redirect/500"></iframe>'
        if include_successful_frame:
            html += f'<iframe src="{origin}/redirect/200"></iframe>'
        return web.Response(text=html, content_type="text/html")

    async def redirect(request):
        raise web.HTTPFound(f"/content/{request.match_info['status']}")

    async def content(request):
        status = int(request.match_info["status"])
        body = success_body if status == 200 else error_body
        return web.Response(
            text=f"<p>{body}</p>", content_type="text/html", status=status
        )

    app = web.Application()
    app.router.add_get("/root", root)
    app.router.add_get("/redirect/{status}", redirect)
    app.router.add_get("/content/{status}", content)
    monkeypatch.setattr(
        "app.services.web_scraper.security._validate_url_for_ssrf",
        lambda url: urlsplit(url).hostname in {"localhost", "127.0.0.1"},
    )
    async with TestServer(app) as server, async_playwright() as playwright:
        successful_url = str(server.make_url("/content/200"))
        try:
            result = await PlaywrightFrameExtractionStrategy()._scrape_once(
                playwright=playwright,
                url=f"http://localhost:{server.port}/root",
                policy=ScrapePolicy(
                    allow_short_content=True, delay_before_return_html=0
                ),
                profile=BrowserProfile(name="desktop_chrome_cn"),
                proxy_plan=ProxyPlan(mode=ProxyMode.NONE),
                guard=WebScraperUrlGuard(),
                use_proxy=False,
            )
        except PlaywrightError as exc:
            if "Executable doesn't exist" in str(exc):
                pytest.skip("Playwright Chromium is not installed")
            raise

    assert result.status_code == 200
    assert result.success == include_successful_frame
    assert error_body not in result.markdown
    assert (success_body in result.markdown) == include_successful_frame
    assert [part.url for part in result.source_parts] == (
        [successful_url] if include_successful_frame else []
    )


@pytest.mark.parametrize("script_navigation", [False, True])
async def test_refresh_uses_the_main_document_response(monkeypatch, script_navigation):
    from urllib.parse import urlsplit

    from aiohttp import web
    from aiohttp.test_utils import TestServer
    from playwright.async_api import Error as PlaywrightError
    from playwright.async_api import Page, async_playwright

    body = "Open 9am–6pm."
    waiting_for_content = asyncio.Event()
    wait_for_selector = Page.wait_for_selector

    async def wait_for_content(page, selector, **kwargs):
        waiting_for_content.set()
        return await wait_for_selector(page, selector, **kwargs)

    async def serve(request):
        if request.path == "/redirect":
            raise web.HTTPFound("/hours")
        if request.path == "/script":
            html = "<script>fetch('/ready').then(() => location.assign('/failed'))</script>"
        elif request.path == "/ready":
            await waiting_for_content.wait()
            return web.Response()
        elif request.path == "/failed":
            return web.Response(
                text='<iframe src="/hours" onload="this.id=\'arrival\'"></iframe>',
                content_type="text/html",
                status=500,
            )
        else:
            html = f'<p id="arrival">{body}</p>'
        return web.Response(text=html, content_type="text/html")

    monkeypatch.setattr(Page, "wait_for_selector", wait_for_content)
    monkeypatch.setattr(
        "app.services.web_scraper.security._validate_url_for_ssrf",
        lambda url: urlsplit(url).hostname == "127.0.0.1",
    )
    app = web.Application()
    app.router.add_get("/{path}", serve)
    async with TestServer(app) as server, async_playwright() as playwright:
        start = "/script" if script_navigation else "/redirect"
        final = "/failed" if script_navigation else "/hours"
        try:
            result = await PlaywrightFrameExtractionStrategy()._scrape_once(
                playwright=playwright,
                url=str(server.make_url(start)),
                policy=ScrapePolicy(
                    allow_short_content=True, wait_for="#arrival", page_timeout_ms=5000
                ),
                profile=BrowserProfile(name="desktop_chrome_cn"),
                proxy_plan=ProxyPlan(mode=ProxyMode.NONE),
                guard=WebScraperUrlGuard(),
                use_proxy=False,
            )
        except PlaywrightError as exc:
            if "Executable doesn't exist" in str(exc):
                pytest.skip("Playwright Chromium is not installed")
            raise

        assert result.final_url == str(server.make_url(final))
    assert result.status_code == (500 if script_navigation else 200)
    assert result.success == (not script_navigation)
    assert (body in result.markdown) == (not script_navigation)


@pytest.mark.parametrize("action", ["replace-state", "history-url-change", "reload"])
async def test_refresh_distinguishes_history_updates_and_reload(monkeypatch, action):
    from urllib.parse import urlsplit

    from aiohttp import web
    from aiohttp.test_utils import TestServer
    from playwright.async_api import Error as PlaywrightError
    from playwright.async_api import async_playwright

    body = "Open 9am–6pm."
    history_suffix = "?view=hours" if action == "history-url-change" else ""
    strategy = PlaywrightFrameExtractionStrategy()
    extract = strategy._extract_source_parts

    async def extract_then_navigate(page, *args, **kwargs):
        url = page.url
        parts = await extract(page, *args, **kwargs)
        assert [part.markdown for part in parts] == [body]
        if action == "reload":
            response = await page.reload(wait_until="domcontentloaded")
            assert response.status == 200
        else:
            await page.evaluate(
                "(url) => history.replaceState({ ready: true }, '', url)",
                url + history_suffix,
            )
        assert page.url == url + history_suffix
        return parts

    async def serve(request):
        html = (
            '<iframe src="/hours"></iframe>'
            if request.path == "/main"
            else f"<p>{body}</p>"
        )
        return web.Response(text=html, content_type="text/html")

    monkeypatch.setattr(strategy, "_extract_source_parts", extract_then_navigate)
    monkeypatch.setattr(
        "app.services.web_scraper.security._validate_url_for_ssrf",
        lambda url: urlsplit(url).hostname == "127.0.0.1",
    )
    app = web.Application()
    app.router.add_get("/{path}", serve)
    async with TestServer(app) as server, async_playwright() as playwright:
        url = str(server.make_url("/main"))
        try:
            result = await strategy._scrape_once(
                playwright=playwright,
                url=url,
                policy=ScrapePolicy(allow_short_content=True, wait_until="load"),
                profile=BrowserProfile(name="desktop_chrome_cn"),
                proxy_plan=ProxyPlan(mode=ProxyMode.NONE),
                guard=WebScraperUrlGuard(),
                use_proxy=False,
            )
        except PlaywrightError as exc:
            if "Executable doesn't exist" in str(exc):
                pytest.skip("Playwright Chromium is not installed")
            raise

    assert result.success == (action != "reload")
    if action == "reload":
        assert not result.markdown
        assert result.error_message == "The main web document changed during extraction"
    else:
        assert result.final_url == url + history_suffix
        assert result.status_code == 200
        assert body in result.markdown


async def test_playwright_frame_prefers_html_markdown() -> None:
    strategy = PlaywrightFrameExtractionStrategy()
    frame = FakeFrame(
        html=(
            "<h1>Frame Heading</h1>"
            "<p>Structured content for indexing with enough body detail to pass "
            "the markdown quality threshold.</p>"
        ),
        text="Plain text fallback should not be used.",
    )

    part = await strategy._extract_frame_part(frame, ScrapePolicy())

    assert part is not None
    assert part.method == "playwright_html"
    assert part.quality_level == "structured"
    assert "# Frame Heading" in part.markdown


async def test_playwright_frame_uses_inner_text_as_degraded_fallback() -> None:
    strategy = PlaywrightFrameExtractionStrategy()
    frame = FakeFrame(
        html="<nav>Home</nav>",
        text="This degraded fallback text contains useful content for indexing.",
    )

    part = await strategy._extract_frame_part(frame, ScrapePolicy())

    assert part is not None
    assert part.method == "playwright_text"
    assert part.quality_level == "degraded"
    assert "degraded fallback text" in part.markdown


def test_combine_source_parts_includes_frame_source() -> None:
    strategy = PlaywrightFrameExtractionStrategy()
    part = strategy._combine_source_parts(
        page_title="Page",
        page_url="https://example.com/page",
        source_parts=[
            SourcePart(
                title="Frame",
                url="https://example.com/frame",
                markdown="Frame body",
                method="playwright_html",
            )
        ],
        max_total_chars=1000,
    )

    assert "# Page" in part
    assert "Source: https://example.com/page" in part
    assert "## Frame" in part
    assert "Source: https://example.com/frame" in part


async def test_playwright_fallback_mode_tries_direct_first() -> None:
    strategy = RecordingPlaywrightStrategy(
        [InternalScrapeResult(url="https://example.com", markdown="accepted content")]
    )

    await strategy._scrape_with_proxy_plan(
        playwright=object(),
        url="https://example.com",
        policy=ScrapePolicy(),
        profile=BrowserProfile(name="desktop_chrome_cn"),
        proxy_plan=ProxyPlan(
            mode=ProxyMode.FALLBACK,
            raw_url="http://proxy.example.com:8080",
        ),
        guard=WebScraperUrlGuard(),
    )

    assert strategy.attempts == [False]


async def test_playwright_fallback_retries_proxy_after_direct_failure() -> None:
    strategy = RecordingPlaywrightStrategy(
        [
            InternalScrapeResult(
                url="https://example.com",
                success=False,
                error_message="direct failed",
            ),
            InternalScrapeResult(url="https://example.com", markdown="proxy content"),
        ]
    )

    await strategy._scrape_with_proxy_plan(
        playwright=object(),
        url="https://example.com",
        policy=ScrapePolicy(),
        profile=BrowserProfile(name="desktop_chrome_cn"),
        proxy_plan=ProxyPlan(
            mode=ProxyMode.FALLBACK,
            raw_url="http://proxy.example.com:8080",
        ),
        guard=WebScraperUrlGuard(),
    )

    assert strategy.attempts == [False, True]


async def test_playwright_proxy_mode_uses_proxy_first() -> None:
    strategy = RecordingPlaywrightStrategy(
        [InternalScrapeResult(url="https://example.com", markdown="proxy content")]
    )

    await strategy._scrape_with_proxy_plan(
        playwright=object(),
        url="https://example.com",
        policy=ScrapePolicy(),
        profile=BrowserProfile(name="desktop_chrome_cn"),
        proxy_plan=ProxyPlan(
            mode=ProxyMode.PROXY,
            raw_url="http://proxy.example.com:8080",
        ),
        guard=WebScraperUrlGuard(),
    )

    assert strategy.attempts == [True]


async def test_browser_admission_checks_each_paused_document_before_continuing(
    monkeypatch,
):
    events = []

    async def send(command, params=None):
        events.append((command, (params or {}).get("requestId")))

    async def admit(url):
        events.append(("admitted", url))

    session = MagicMock()
    session.send = AsyncMock(side_effect=send)
    session.detach = AsyncMock()
    page = SimpleNamespace(
        context=SimpleNamespace(new_cdp_session=AsyncMock(return_value=session)),
        close=AsyncMock(),
    )
    admission = AsyncMock(side_effect=admit)
    guard = MagicMock()
    monkeypatch.setattr(
        "app.services.web_scraper.security.WebScraperUrlGuard", lambda: guard
    )
    token = fetch_domain_admission.set(admission)
    try:
        async with browser_domain_admission():
            await install_page_domain_admission(page)
            handler = dict(call.args for call in session.on.call_args_list)[
                "Fetch.requestPaused"
            ]
            session.send.reset_mock()
            for request_id, url in [
                ("initial", "https://a.example/start"),
                ("redirect", "https://b.example/end"),
            ]:
                events.clear()
                await handler({"requestId": request_id, "request": {"url": url}})
                assert events == [
                    ("admitted", url),
                    ("Fetch.continueRequest", request_id),
                ]
            admission.side_effect = RuntimeError("domain busy")
            events.clear()
            await handler(
                {"requestId": "busy", "request": {"url": "https://c.example"}}
            )
            session.send.assert_awaited_with(
                "Fetch.failRequest",
                {"requestId": "busy", "errorReason": "BlockedByClient"},
            )
            assert events == [("Fetch.failRequest", "busy")]
            admission.reset_mock()
            guard.validate_initial_url.side_effect = ValueError("unsafe URL")
            events.clear()
            await handler(
                {"requestId": "unsafe", "request": {"url": "http://127.0.0.1"}}
            )
            admission.assert_not_awaited()
            session.send.assert_awaited_with(
                "Fetch.failRequest",
                {"requestId": "unsafe", "errorReason": "BlockedByClient"},
            )
            assert events == [("Fetch.failRequest", "unsafe")]
    finally:
        fetch_domain_admission.reset(token)
    assert session.remove_listener.call_args_list == session.on.call_args_list
    page.close.assert_awaited_once()
    session.detach.assert_awaited_once()
    await install_page_domain_admission(page)
    page.context.new_cdp_session.assert_awaited_once()


@pytest.mark.parametrize("interruption", [RuntimeError, asyncio.CancelledError])
async def test_browser_admission_detaches_on_interrupted_navigation(interruption):
    session = MagicMock(send=AsyncMock(), detach=AsyncMock())
    page = SimpleNamespace(
        context=SimpleNamespace(new_cdp_session=AsyncMock(return_value=session)),
        close=AsyncMock(),
    )
    token = fetch_domain_admission.set(AsyncMock())
    try:
        with pytest.raises(interruption):
            async with browser_domain_admission():
                await install_page_domain_admission(page)
                raise interruption()
        assert session.remove_listener.call_args_list == session.on.call_args_list
        page.close.assert_awaited_once()
        session.detach.assert_awaited_once()
    finally:
        fetch_domain_admission.reset(token)


async def test_browser_admission_checks_cross_site_frame_and_redirect(monkeypatch):
    from aiohttp import web
    from aiohttp.test_utils import TestServer
    from playwright.async_api import Error as PlaywrightError
    from playwright.async_api import async_playwright

    events = []

    async def serve(request):
        events.append(("request", request.path))
        if request.path == "/root":
            return web.Response(
                content_type="text/html",
                text=f'<iframe src="http://127.0.0.1:{server.port}/frame"></iframe>',
            )
        if request.path == "/redirect":
            raise web.HTTPFound("/frame-content")
        return web.Response(text="Frame content")

    def validate(guard, url):
        events.append(("validate", url.rsplit("/", 1)[-1]))

    async def admit(url):
        path = url.rsplit("/", 1)[-1]
        events.append(("admit", path))
        if path == "blocked":
            raise RuntimeError("Domain is not admitted")

    app = web.Application()
    app.router.add_get("/{path}", serve)
    monkeypatch.setattr(WebScraperUrlGuard, "validate_initial_url", validate)
    async with TestServer(app) as server, async_playwright() as playwright:
        try:
            browser = await playwright.chromium.launch(
                args=["--site-per-process", "--no-proxy-server"]
            )
        except PlaywrightError as exc:
            if "Executable doesn't exist" in str(exc):
                pytest.skip("Playwright Chromium is not installed")
            raise
        page = await browser.new_page()
        token = fetch_domain_admission.set(admit)
        try:
            async with browser_domain_admission():
                await install_page_domain_admission(page)
                await page.goto(f"http://localhost:{server.port}/root", timeout=5000)
                frame = page.frame(url=str(server.make_url("/frame")))
                assert frame is not None
                frame_session = await page.context.new_cdp_session(frame)
                await frame_session.detach()
                await frame.goto(str(server.make_url("/redirect")), timeout=5000)
                with pytest.raises(PlaywrightError, match="ERR_BLOCKED_BY_CLIENT"):
                    await frame.goto(str(server.make_url("/blocked")), timeout=5000)
            assert page.is_closed()
        finally:
            fetch_domain_admission.reset(token)
            await browser.close()

    for path in ("frame", "redirect", "frame-content"):
        assert events.index(("validate", path)) < events.index(("admit", path))
        assert events.index(("admit", path)) < events.index(("request", f"/{path}"))
    assert ("admit", "blocked") in events
    assert ("request", "/blocked") not in events
