import logging

import pytest

from app.services.web_scraper.policy import ScrapePolicy, SitePolicyResolver


def test_resolve_default_policy_for_unknown_site() -> None:
    resolver = SitePolicyResolver(site_configs={})

    policy = resolver.resolve("https://example.com/page")

    assert policy == ScrapePolicy()


def test_invalid_numeric_site_config_is_ignored(
    caplog: pytest.LogCaptureFixture,
) -> None:
    resolver = SitePolicyResolver(
        site_configs={
            "example.com": {
                "page_timeout_ms": -1,
            }
        }
    )

    with caplog.at_level(logging.WARNING):
        policy = resolver.resolve("https://example.com/page")

    assert policy == ScrapePolicy()
    assert "Invalid site config ignored" in caplog.text
