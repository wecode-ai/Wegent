# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for the publish gate.

The gate refuses versions that have no pages, lack required section overview pages, or
contain definite Mermaid errors. Content-size and removal measurements remain advisory.

The two measures below say different things and are kept apart on purpose. A rebuild
is judged on how much came back, because its version starts empty and its paths carry
no intent. An incremental version is seeded with every published page, so it is judged
on which of them it dropped: a count would miss a version that renamed all of them,
which deletes every document id and breaks every citation pointing at one.
"""

from app.services.knowledge.code_wiki.projection_plan import PageSource
from app.services.knowledge.code_wiki.publish_gate import (
    PublishPolicy,
    evaluate_publish_gate,
)


def _pages(count: int, content: str = "flowchart TD\n  A --> B") -> list[PageSource]:
    return [
        PageSource(path=f"page-{index}", title=f"Page {index}", content=content)
        for index in range(count)
    ]


def _published(count: int) -> list[str]:
    """The paths a previously published version left in the knowledge base."""
    return [f"page-{index}" for index in range(count)]


def test_a_version_of_similar_size_passes():
    verdict = evaluate_publish_gate(_pages(10), published_paths=_published(10))

    assert verdict.passed


def test_a_version_that_produced_nothing_is_rejected():
    """An empty repository still yields an overview page; zero means a failed run."""
    verdict = evaluate_publish_gate([], published_paths=_published(0))

    assert not verdict.passed
    assert "nothing usable" in verdict.reason


def test_a_broken_diagram_is_rejected_with_the_page_and_error() -> None:
    """Readers never see a version whose declared diagram cannot render."""
    pages = [
        PageSource(path="index", title="Index", content="```mermaid\nflowchat TD\n```")
    ]

    verdict = evaluate_publish_gate(pages, published_paths=["index"])

    assert not verdict.passed
    assert len(verdict.warnings) == 1
    assert "index:" in verdict.warnings[0]


def test_a_rejection_still_carries_its_warnings():
    """The verdict is stored to explain the rejection, so it must be complete.

    A minimum above one is the only way to provoke a refusal that still has warnings
    to carry: the empty version that normally trips it has no pages to warn about.
    """
    pages = [
        PageSource(path="index", title="Index", content="```mermaid\nflowchat TD\n```")
    ]

    verdict = evaluate_publish_gate(
        pages,
        published_paths=_published(10),
        rebuilt=True,
        policy=PublishPolicy(min_pages=2),
    )

    assert not verdict.passed
    assert verdict.warnings


# --- removal is about paths, not counts -------------------------------------


# --- sections that hold pages but are not pages ------------------------------


# --- how loss is measured depends on how the version was made ----------------


def _page(path: str):
    from app.services.knowledge.code_wiki.projection_plan import PageSource

    return PageSource(path=path, title=path, content="body")
