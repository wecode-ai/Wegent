# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""URL safety guard for web scraping."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from contextvars import ContextVar
from urllib.parse import ParseResult, urljoin, urlparse, urlunparse

from app.services.url_metadata import _validate_url_for_ssrf
from app.services.web_scraper.models import ERROR_INVALID_URL, ERROR_SSRF_BLOCKED

logger = logging.getLogger(__name__)

fetch_domain_admission: ContextVar[Callable[[str], Awaitable[None]] | None] = (
    ContextVar("web_fetch_domain_admission", default=None)
)
_browser_admission_stack: ContextVar[AsyncExitStack | None] = ContextVar(
    "browser_admission_stack", default=None
)


@asynccontextmanager
async def browser_domain_admission() -> AsyncIterator[None]:
    """Dispose browser request interception before returning the scrape result."""
    async with AsyncExitStack() as stack:
        token = _browser_admission_stack.set(stack)
        try:
            yield
        finally:
            _browser_admission_stack.reset(token)


async def admit_fetch_domain(url: str) -> None:
    admission = fetch_domain_admission.get()
    if admission is not None:
        await admission(url)


class _FrameSession:
    """Send CDP commands to a child target through Playwright's page session."""

    def __init__(self, parent, session_id: str) -> None:
        self.parent = parent
        self.session_id = session_id
        self.children: dict[str, _FrameSession] = {}
        self.pending: dict[int, asyncio.Future[dict]] = {}
        self.next_id = 0
        self.closed = False

    async def send(self, method: str, params: dict | None = None) -> dict:
        if self.closed:
            raise RuntimeError("Browser frame target detached")
        self.next_id += 1
        request_id = self.next_id
        reply = asyncio.get_running_loop().create_future()
        self.pending[request_id] = reply
        try:
            await self.parent.send(
                "Target.sendMessageToTarget",
                {
                    "sessionId": self.session_id,
                    "message": json.dumps(
                        {"id": request_id, "method": method, "params": params or {}}
                    ),
                },
            )
            return await reply
        finally:
            self.pending.pop(request_id, None)

    def receive_reply(self, message: dict) -> None:
        pending = self.pending.get(message["id"])
        if pending is None or pending.done():
            return
        if error := message.get("error"):
            pending.set_exception(RuntimeError(error["message"]))
        else:
            pending.set_result(message["result"])

    def close(self) -> None:
        self.closed = True
        for child in self.children.values():
            child.close()
        self.children.clear()
        for pending in self.pending.values():
            pending.cancel()


async def install_page_domain_admission(page, context=None, **kwargs):
    """Pause actual Chromium document requests, including every redirect hop."""
    admission = fetch_domain_admission.get()
    if admission is None:
        return page
    stack = _browser_admission_stack.get()
    if stack is None:
        raise RuntimeError("Browser domain admission requires a scrape scope")
    root = await page.context.new_cdp_session(page)
    root_children: dict[str, _FrameSession] = {}
    active: set[asyncio.Task] = set()
    listeners = {}
    closing = False

    async def admit_request(session, event):
        request_id = {"requestId": event["requestId"]}
        url = event["request"]["url"]
        try:
            WebScraperUrlGuard().validate_initial_url(url)
            await admission(url)
        except Exception:
            await session.send(
                "Fetch.failRequest",
                {**request_id, "errorReason": "BlockedByClient"},
            )
        else:
            await session.send("Fetch.continueRequest", request_id)

    async def configure(session):
        await session.send("Network.enable")
        await session.send("Network.setBypassServiceWorker", {"bypass": True})
        await session.send(
            "Fetch.enable",
            {"patterns": [{"resourceType": "Document", "requestStage": "Request"}]},
        )
        # Playwright only exposes send(method, params). Use non-flattened CDP
        # sessions to address iframe targets through the existing connection.
        await session.send(
            "Target.setAutoAttach",
            {
                "autoAttach": True,
                "waitForDebuggerOnStart": True,
                "flatten": False,
                "filter": [{"type": "iframe"}],
            },
        )

    async def handle_event(session, method, event):
        children = root_children if session is root else session.children
        if method == "Fetch.requestPaused":
            await admit_request(session, event)
        elif method == "Target.attachedToTarget":
            child = _FrameSession(session, event["sessionId"])
            children[child.session_id] = child
            await configure(child)
            if event["waitingForDebugger"]:
                await child.send("Runtime.runIfWaitingForDebugger")
        elif method == "Target.detachedFromTarget":
            if child := children.pop(event["sessionId"], None):
                child.close()
        elif method == "Target.receivedMessageFromTarget":
            child = children.get(event["sessionId"])
            if child:
                message = json.loads(event["message"])
                if "id" in message:
                    child.receive_reply(message)
                else:
                    await handle_event(
                        child, message["method"], message.get("params", {})
                    )

    def listen(method):
        async def dispatch(event):
            if closing:
                return
            task = asyncio.current_task()
            assert task is not None
            active.add(task)
            try:
                await handle_event(root, method, event)
            except Exception:
                # A failure to configure a child must not resume that target.
                logger.debug("Browser document interception interrupted", exc_info=True)
            finally:
                active.discard(task)

        listeners[method] = dispatch
        root.on(method, dispatch)

    async def close() -> None:
        nonlocal closing
        closing = True
        # Close this scrape's page before detaching can release paused targets.
        with suppress(Exception):
            await page.close()
        for method, dispatch in listeners.items():
            root.remove_listener(method, dispatch)
        for child in root_children.values():
            child.close()
        pending = tuple(active)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        # The browser can already have closed the page on a failed navigation.
        with suppress(Exception):
            await root.detach()

    for method in (
        "Fetch.requestPaused",
        "Target.attachedToTarget",
        "Target.detachedFromTarget",
        "Target.receivedMessageFromTarget",
    ):
        listen(method)
    stack.push_async_callback(close)
    await configure(root)
    return page


class WebScraperSecurityError(Exception):
    """Controlled web scraper security exception."""

    def __init__(self, error_code: str, message: str) -> None:
        self.error_code = error_code
        self.message = message
        super().__init__(message)


class WebScraperUrlGuard:
    """Validate URLs and request targets used by scraper strategies."""

    def validate_initial_url(self, url: str) -> None:
        """Validate user-provided URL."""
        parsed = urlparse(url)
        if not parsed.scheme or not parsed.netloc:
            raise WebScraperSecurityError(ERROR_INVALID_URL, "Invalid URL format")
        if parsed.scheme not in {"http", "https"}:
            raise WebScraperSecurityError(ERROR_INVALID_URL, "Invalid URL format")
        if not _validate_url_for_ssrf(url):
            raise WebScraperSecurityError(
                ERROR_SSRF_BLOCKED,
                "URL blocked by security policy (private/internal address)",
            )

    def validate_final_url(self, original_url: str, final_url: str) -> None:
        """Validate redirect target URL."""
        if not self.is_allowed_fetch_url(final_url):
            raise WebScraperSecurityError(
                ERROR_SSRF_BLOCKED,
                (
                    "Redirect blocked by security policy: "
                    f"{redact_url_for_logging(original_url)} -> "
                    f"{redact_url_for_logging(final_url)}"
                ),
            )

    def validate_redirect_target(
        self, original_url: str, current_url: str, location: str
    ) -> str:
        """Resolve and validate one redirect target before following it."""
        next_url = urljoin(current_url, location)
        self.validate_final_url(original_url, next_url)
        return next_url

    def validate_frame_url(self, frame_url: str) -> None:
        """Validate iframe URL."""
        if not self.is_allowed_frame_url(frame_url):
            raise WebScraperSecurityError(
                ERROR_SSRF_BLOCKED,
                (
                    "Frame URL blocked by security policy: "
                    f"{redact_url_for_logging(frame_url)}"
                ),
            )

    def is_allowed_fetch_url(self, url: str) -> bool:
        """Return whether a subrequest URL is safe to fetch."""
        parsed = urlparse(url)
        if parsed.scheme in {"data", "blob", "about"}:
            return True
        if parsed.scheme in {"ws", "wss"}:
            return self._is_allowed_websocket_url(parsed)
        if parsed.scheme not in {"http", "https"}:
            return False
        return _validate_url_for_ssrf(url)

    def is_allowed_frame_url(self, url: str) -> bool:
        """Return whether an iframe URL is safe to inspect."""
        parsed = urlparse(url)
        if parsed.scheme in {"about", "data", "blob"}:
            return True
        return self.is_allowed_fetch_url(url)

    def _is_allowed_websocket_url(self, parsed: ParseResult) -> bool:
        if not parsed.netloc:
            return False
        mapped_scheme = "https" if parsed.scheme == "wss" else "http"
        mapped_url = urlunparse((mapped_scheme, parsed.netloc, "/", "", "", ""))
        return _validate_url_for_ssrf(mapped_url)


def redact_url_for_logging(url: str) -> str:
    """Return a URL safe for logs and trace attributes."""
    parsed = urlparse(url)
    if not parsed.scheme or not parsed.netloc:
        return "<invalid-url>"

    hostname = parsed.hostname or ""
    netloc = hostname
    try:
        if parsed.port:
            netloc = f"{hostname}:{parsed.port}"
    except ValueError:
        return "<invalid-url>"

    query = "<redacted>" if parsed.query else ""
    fragment = "<redacted>" if parsed.fragment else ""
    return urlunparse((parsed.scheme, netloc, parsed.path, "", query, fragment))
