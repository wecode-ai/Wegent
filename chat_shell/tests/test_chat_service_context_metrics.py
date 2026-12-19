# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for final context-metrics message source resolution in ChatService."""

from types import SimpleNamespace

import pytest
from markdown_it import MarkdownIt

from chat_shell.services.chat_service import (
    _connector_authorization_message,
    _resolve_final_context_metric_messages,
)
from chat_shell.services.context import ChatContextResult
from chat_shell.tools.builtin.load_skill import LoadSkillTool
from shared.models.execution import ExecutionRequest


@pytest.mark.parametrize("skill_source", ["preload", "history"])
def test_connector_action_survives_failed_personal_tool_discovery(skill_source: str):
    request = ExecutionRequest(
        prompt="构建一个测试用的钉钉文档",
        connector_authorization=[
            {
                "slug": "dingtalk_docs",
                "name": "钉钉文档",
                "preflight": True,
                "requested": True,
                "provider_skills": ["dingtalk-docs"],
                "personal_skills": ["dingtalk-docs"],
            }
        ],
    )
    skill_name = "dingtalk-docs"
    skill_config = {"description": "DingTalk Docs", "prompt": "Work with documents."}
    loader = LoadSkillTool(
        user_id=1,
        skill_names=[skill_name],
        skill_metadata={skill_name: skill_config},
    )
    context = ChatContextResult(extra_tools=[loader])

    assert "[授权钉钉文档](wegent://modal/connector-oauth?slug=dingtalk_docs)" in (
        _connector_authorization_message(request, context)
    )
    request.connector_authorization[0]["preflight"] = False
    assert _connector_authorization_message(request, context) == ""
    assert not context.loaded_skill_names()
    if skill_source == "preload":
        loader.preload_skill_prompt(skill_name, skill_config)
    else:
        loader.restore_from_history(
            [{"role": "assistant", "content": "Loaded.", "loaded_skills": [skill_name]}]
        )
    assert _connector_authorization_message(request, context, loaded_skills=[])
    request.connector_authorization[0]["requested"] = False
    assert _connector_authorization_message(request, context, loaded_skills=[]) == ""
    assert _connector_authorization_message(
        request, context, loaded_skills=[skill_name]
    )
    request.connector_authorization[0]["requested"] = True
    assert (
        _connector_authorization_message(
            request,
            context,
            loaded_skills=["dingtalk-docs"],
            existing_answer="[授权](wegent://modal/connector-oauth?slug=dingtalk_docs)",
        )
        == "connector_auth_required connectorSlug=dingtalk_docs"
    )
    href = "wegent://modal/connector-oauth?slug=dingtalk_docs"
    hidden_link = f"[]({href})"
    assert f"[授权钉钉文档]({href})" in _connector_authorization_message(
        request, context, loaded_skills=[skill_name], existing_answer=hidden_link
    )
    for delimiter, newline in (("```", "\n"), ("~~~~", "\r"), ("```", "\r\n")):
        answer = f"{delimiter}markdown{newline}[授权示例]({href})"
        guidance = _connector_authorization_message(
            request, context, loaded_skills=["dingtalk-docs"], existing_answer=answer
        )
        tokens = MarkdownIt("commonmark").parse(f"{answer}\n\n{guidance}")
        assert [
            child.attrGet("href")
            for token in tokens
            for child in token.children or ()
            if child.type == "link_open"
        ] == [href]
        assert tokens[0].type == "fence"
        assert "connector_auth_required" not in tokens[0].content

    answer = f"<!-- unfinished [example]({href})"
    guidance = _connector_authorization_message(
        request,
        context,
        loaded_skills=[],
        existing_answer=answer,
    )
    tokens = MarkdownIt("commonmark").parse(f"{answer}\n\n{guidance}")
    assert tokens[0].type == "html_block"
    assert "connector_auth_required" not in tokens[0].content
    assert [
        child.attrGet("href")
        for token in tokens
        for child in token.children or ()
        if child.type == "link_open"
    ] == [href]

    loader.register_skill_tools(
        skill_name,
        [
            SimpleNamespace(
                name="get_document",
                _wegent_mcp_server_label="dingtalk-docs_dingtalk_docs",
            )
        ],
    )
    assert (
        _connector_authorization_message(
            request, context, loaded_skills=["dingtalk-docs"]
        )
        == ""
    )


def test_connector_authorization_label_preserves_the_published_name():
    request = ExecutionRequest(
        prompt="Read from the connector",
        connector_authorization=[
            {"slug": "docs", "name": "Docs（_EU_） [Read]", "preflight": True}
        ],
    )

    message = _connector_authorization_message(request, ChatContextResult())

    rendered = MarkdownIt("commonmark").render(message)
    assert ">Authorize Docs（_EU_） [Read]</a>" in rendered


def test_prefers_final_live_state_messages_when_available():
    initial_messages = [{"role": "user", "content": "start"}]
    messages_chain = [{"role": "assistant", "content": "approx"}]
    live_state_messages = [
        {"role": "user", "content": "start"},
        {"role": "assistant", "content": "guarded final"},
    ]

    resolved = _resolve_final_context_metric_messages(
        initial_messages=initial_messages,
        messages_chain=messages_chain,
        live_state_messages=live_state_messages,
    )

    assert resolved == live_state_messages
    assert resolved is not live_state_messages


def test_falls_back_to_initial_plus_messages_chain_without_live_state():
    initial_messages = [{"role": "user", "content": "start"}]
    messages_chain = [{"role": "assistant", "content": "approx"}]

    resolved = _resolve_final_context_metric_messages(
        initial_messages=initial_messages,
        messages_chain=messages_chain,
        live_state_messages=None,
    )

    assert resolved == initial_messages + messages_chain
