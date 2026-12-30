# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Classify MCP tool results before adapter conversion drops error metadata."""

import json
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from langchain_core.tools import ToolException
from langchain_mcp_adapters.interceptors import MCPToolCallRequest, MCPToolCallResult
from mcp.types import CallToolResult, TextContent

from shared.utils.connector_tools import split_connector_tool

logger = logging.getLogger(__name__)

_IMAGE_TOOL = "nanoBanana2-generate"
_QUALIFIED_IMAGE_TOOL_SUFFIX = f"__{_IMAGE_TOOL}"
_BUSY_CODES = frozenset({"overloaded", "server_busy"})
_BUSY_MESSAGE_CODES = frozenset({"429", "503", "service_unavailable"})
_QUOTA_CODES = frozenset(
    {"daily_quota_exceeded", "quota_exceeded", "insufficient_quota"}
)
_PARAMETER_CODES = frozenset({"400", "422", "invalid_argument", "invalid_params"})
_UNCONFIRMED_CODES = frozenset({"408", "502", "504"})
_TIMEOUT_MARKERS = ("timeout", "timed out", "超时")
_KNOWN_CODES = _BUSY_CODES | _QUOTA_CODES | _PARAMETER_CODES | {"service_unavailable"}
_MAX_ERROR_LENGTH = 4096
_MAX_RETRY_CONTENT_BLOCKS = 16
_BUSY_MESSAGES = frozenset(
    {
        "temporarily overloaded",
        "server busy",
        "service busy",
        "服务繁忙",
        "系统繁忙",
    }
)
_ACCEPTED_JOB_STATES = frozenset(
    {"accepted", "queued", "pending", "running", "processing", "completed", "succeeded"}
)


class MCPCallError(ToolException):
    """A tool failure with a caller-safe explanation."""


@dataclass(frozen=True)
class ToolFailure:
    reason: str
    code: str = "unknown"
    retryable: bool = False


def _text_error_payload(text: str) -> dict:
    if text.startswith("{"):
        try:
            payload = json.loads(text)
        except (ValueError, RecursionError):
            pass
        else:
            if isinstance(payload, dict):
                return payload
    return {}


def _error_payload(result: CallToolResult) -> tuple[dict, str]:
    block = result.content[0] if result.content else None
    text = (
        block.text[:_MAX_ERROR_LENGTH].lstrip()
        if isinstance(block, TextContent)
        else ""
    )
    return result.structuredContent or _text_error_payload(text), text


def _unconfirmed_failure(code: str) -> ToolFailure:
    return ToolFailure(
        "The provider did not confirm the outcome. Check the original request's status "
        "before submitting a new request.",
        code,
    )


def _indicates_timeout(detail: str) -> bool:
    return any(marker in detail for marker in _TIMEOUT_MARKERS)


def _structured_allows_retry(payload: dict) -> bool:
    remaining = _MAX_ERROR_LENGTH
    for fields in (payload, payload.get("error"), payload.get("data")):
        if not isinstance(fields, dict):
            continue
        if _error_code(fields.get("code")) in _UNCONFIRMED_CODES:
            return False
        for detail in (fields.get("message"), fields.get("error")):
            if not isinstance(detail, str):
                continue
            remaining -= len(detail)
            if remaining < 0 or _indicates_timeout(detail.lower()):
                return False
    return True


def _content_allows_retry(result: CallToolResult) -> bool:
    """Require reviewable error content before replaying an image request."""
    if len(result.content) > _MAX_RETRY_CONTENT_BLOCKS:
        return False
    remaining = _MAX_ERROR_LENGTH
    for index, block in enumerate(result.content):
        if not isinstance(block, TextContent):
            return False
        remaining -= len(block.text)
        if remaining < 0 or _indicates_timeout(block.text.lower()):
            return False
        if index == 0 and not result.structuredContent:
            continue  # The first text block was already classified as the payload.
        payload = _text_error_payload(block.text.lstrip())
        if not _structured_allows_retry(payload) or _has_accepted_job(payload):
            return False
    return True


def _classify_definitive_failure(
    code: str, detail: str, parameter: object
) -> ToolFailure | None:
    if code == "daily_quota_exceeded" or any(
        marker in detail
        for marker in ("请求额度已用完", "每天限制", "daily quota", "daily limit")
    ):
        return ToolFailure("The provider's daily request quota is exhausted.", code)
    if code in _QUOTA_CODES:
        return ToolFailure("The provider's request quota is exhausted.", code)
    if code in _PARAMETER_CODES or any(
        marker in detail
        for marker in (
            "invalid parameter",
            "invalid argument",
            "invalid params",
            "参数错误",
        )
    ):
        if isinstance(parameter, str) and re.fullmatch(r"[a-zA-Z_]\w{0,39}", parameter):
            return ToolFailure(
                f"The provider rejected the '{parameter}' argument.", code
            )
        return ToolFailure("The provider rejected the request arguments.", code)
    if code in _UNCONFIRMED_CODES or _indicates_timeout(detail):
        return _unconfirmed_failure(code)
    return None


def _classify(
    code: str, detail: str, parameter: object, *, allow_busy_message: bool
) -> ToolFailure:
    definitive_failure = _classify_definitive_failure(code, detail, parameter)
    if definitive_failure is not None:
        return definitive_failure
    if code in _BUSY_CODES or (
        allow_busy_message and detail.strip().rstrip(".。!") in _BUSY_MESSAGES
    ):
        return ToolFailure("The provider is temporarily busy.", code, True)
    if code in {"503", "service_unavailable"}:
        return ToolFailure(
            "The provider reported service unavailability without confirming the original "
            "request's outcome. Check its status before submitting a new request.",
            code,
        )
    if code == "429":
        return ToolFailure(
            "The provider rejected the request due to rate limiting.", code
        )
    return ToolFailure("The MCP server reported a tool execution error.", code)


def _has_accepted_job(payload: dict) -> bool:
    for fields in (payload, payload.get("data"), payload.get("error")):
        if not isinstance(fields, dict):
            continue
        state = fields.get("status")
        if isinstance(state, str) and len(state) <= 16:
            if state.strip().lower() in _ACCEPTED_JOB_STATES:
                return True
        job_id = fields.get("job_id")
        if (isinstance(job_id, str) and job_id) or (type(job_id) is int and job_id > 0):
            return True
    return False


def _error_code(raw_code: object) -> str:
    if isinstance(raw_code, str) and len(raw_code) <= 32:
        code = raw_code.lower()
    elif type(raw_code) is int and 400 <= raw_code <= 599:
        code = str(raw_code)
    else:
        return "unknown"
    if code in _KNOWN_CODES or re.fullmatch(r"[45][0-9]{2}", code):
        return code
    return "unknown"


def _error_parameter(fields: dict, request: MCPToolCallRequest) -> str | None:
    name = fields.get("param")
    if isinstance(name, str) and len(name) <= 40 and name in request.args:
        return name
    return None


def _is_image_tool(name: str) -> bool:
    if name == _IMAGE_TOOL:
        return True
    if not name.endswith(_QUALIFIED_IMAGE_TOOL_SUFFIX):
        return False
    try:
        _, tool = split_connector_tool(name)
    except ValueError:
        return False
    return tool == _IMAGE_TOOL


def _tool_failure(
    request: MCPToolCallRequest, result: MCPToolCallResult, *, is_image_tool: bool
) -> ToolFailure | None:
    if not isinstance(result, CallToolResult):
        return None
    if not result.isError and not is_image_tool:
        return None
    payload, text = _error_payload(result)
    if not result.isError and (
        payload.get("succ") != 0 or payload.get("type") != "error"
    ):
        return None
    error = payload.get("error")
    fields = error if isinstance(error, dict) else payload
    raw_code = fields.get("code", payload.get("code"))
    code = _error_code(raw_code)
    if is_image_tool and _has_accepted_job(payload):
        return ToolFailure(
            "The provider accepted the job. Check the original request's status "
            "before submitting a new request.",
            code,
        )
    message = fields.get("message")
    if not isinstance(message, str):
        message = payload.get("message")
    if isinstance(message, str):
        detail = message
    elif isinstance(error, str):
        detail = error
    else:
        detail = "" if payload else text
    failure = _classify(
        code,
        detail[:_MAX_ERROR_LENGTH].lower(),
        _error_parameter(fields, request),
        allow_busy_message=raw_code is None or code in _BUSY_MESSAGE_CODES,
    )
    if fields is not payload:
        outer_code = _error_code(payload.get("code"))
        outer_message = payload.get("message")
        outer_detail = (
            outer_message[:_MAX_ERROR_LENGTH].lower()
            if isinstance(outer_message, str)
            else ""
        )
        outer_failure = _classify_definitive_failure(
            outer_code, outer_detail, _error_parameter(payload, request)
        )
        if outer_failure is not None:
            return outer_failure
        if failure.retryable and payload.get("code") is not None:
            outer_failure = _classify(
                outer_code,
                outer_detail,
                _error_parameter(payload, request),
                allow_busy_message=outer_code in _BUSY_MESSAGE_CODES,
            )
            if not outer_failure.retryable:
                return outer_failure
    if (
        is_image_tool
        and failure.retryable
        and not (_structured_allows_retry(payload) and _content_allows_retry(result))
    ):
        return _unconfirmed_failure(code)
    return failure


async def handle_tool_call(
    request: MCPToolCallRequest,
    invoke: Callable[[MCPToolCallRequest], Awaitable[MCPToolCallResult]],
) -> MCPToolCallResult:
    """Retry an explicit transient image-tool rejection once within the call."""
    is_image_tool = _is_image_tool(request.name)
    result = await invoke(request)
    failure = _tool_failure(request, result, is_image_tool=is_image_tool)
    if failure is None:
        return result

    retry = is_image_tool and failure.retryable
    if retry:
        logger.info(
            "[MCP] Retrying transient tool error: tool=%s code=%s",
            request.name,
            failure.code,
        )
        result = await invoke(request)
        failure = _tool_failure(request, result, is_image_tool=is_image_tool)
        if failure is None:
            return result

    logger.warning(
        "[MCP] Tool execution failed: tool=%s code=%s reason=%s",
        request.name,
        failure.code,
        failure.reason,
    )
    reason = failure.reason
    if failure.code != "unknown":
        reason += f" (code: {failure.code})"
    if retry:
        reason += " One automatic retry was already attempted."
    raise MCPCallError(reason)
