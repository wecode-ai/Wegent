# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
API router module, providing a global API router instance
"""

import os
from collections.abc import Callable
from typing import TypeVar

from fastapi import APIRouter

from app.core.config import settings

_Handler = TypeVar("_Handler", bound=Callable)


def is_python_fallback() -> bool:
    return (
        os.environ.get("WEGENT_PYTHON_FALLBACK") == "1" and not settings.LEGACY_API_ONLY
    )


def standalone_route(
    register: Callable[[_Handler], _Handler],
) -> Callable[[_Handler], _Handler]:
    """Keep the Python handler for standalone/legacy deployments only.

    The hybrid launcher starts Python strictly as the Rust gateway's fallback.
    In that process skip the decorator itself, including FastAPI registration.
    """
    if is_python_fallback():
        return lambda handler: handler
    return register


# Create a global API router instance
api_router = APIRouter()


# Function to get the API router instance
def get_api_router() -> APIRouter:
    """
    Get the global API router instance

    Returns:
        APIRouter: Global API router instance
    """
    return api_router
