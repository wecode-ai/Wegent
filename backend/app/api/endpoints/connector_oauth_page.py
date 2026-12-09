# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Standalone browser result page for connector authorization."""

from pathlib import Path
from string import Template

from fastapi.responses import HTMLResponse

from app.services.connector_oauth import ConnectorOAuthOutcome

_PAGE = Template(Path(__file__).with_suffix(".html").read_text(encoding="utf-8"))
_LANGUAGE_TAGS = {"en": "en", "zh": "zh-CN"}
_COPY = {
    "en": {
        "success": "Connector is connected",
        "declined": "Authorization declined",
        "return": "You can close this window and return to Wegent.",
        "retry": "Close this window and return to Wegent to try again.",
        "close": "Close window",
        "desktop_countdown": "Trying to close this tab in {seconds} s. Return to Wework.",
        "desktop_manual": "Close this browser tab manually and return to Wework.",
    },
    "zh-CN": {
        "success": "连接器已连接",
        "declined": "授权已拒绝",
        "return": "你可以关闭此窗口，返回 Wegent 继续使用。",
        "retry": "请关闭此窗口，返回 Wegent 后重新授权。",
        "close": "关闭窗口",
        "desktop_countdown": "将在 {seconds} 秒后尝试关闭此标签页，请返回 Wework。",
        "desktop_manual": "请手动关闭此浏览器标签页，然后返回 Wework。",
    },
}


def _preferred_language(accept_language: str) -> str:
    candidates = []
    for item in accept_language.lower().split(","):
        tag, _, weight = item.partition(";")
        language = _LANGUAGE_TAGS.get(tag.strip().partition("-")[0])
        if not language:
            continue
        weight = weight.strip()
        try:
            quality = float(weight[2:]) if weight.startswith("q=") else 1
        except ValueError:
            continue
        if 0 < quality <= 1:
            candidates.append((quality, language))
    return max(candidates, key=lambda candidate: candidate[0], default=(0, "en"))[1]


def connector_oauth_result_page(
    outcome: ConnectorOAuthOutcome, accept_language: str
) -> HTMLResponse:
    language = _preferred_language(accept_language)
    copy = _COPY[language]
    desktop_success = outcome == "wework_desktop_success"
    result = "declined" if outcome == "declined" else "success"
    instruction = copy["return" if result == "success" else "retry"]
    if desktop_success:
        instruction = copy["desktop_manual"]
    return HTMLResponse(
        _PAGE.substitute(
            language=language,
            outcome=result,
            symbol="✓" if result == "success" else "!",
            title=copy[result],
            product="Wework" if desktop_success else "Wegent",
            instruction=instruction,
            close_countdown=copy["desktop_countdown"] if desktop_success else "",
            close_label=copy["close"],
        ),
        headers={
            "Cache-Control": "no-store",
            "Content-Language": language,
            "Referrer-Policy": "no-referrer",
        },
    )
