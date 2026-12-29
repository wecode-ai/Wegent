# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Index alternate slash candidates without changing Starlette dispatch order."""

from __future__ import annotations

from starlette.convertors import PathConvertor
from starlette.routing import BaseRoute, Match, Mount, Route, get_route_path
from starlette.types import Scope


class _PathNode:
    def __init__(self) -> None:
        self.children: dict[str | None, _PathNode] = {}
        self.endpoints: list[BaseRoute] = []
        self.span: _PathNode | None = None
        self.mounts: list[Mount] = []

    def add(self, route: Route | Mount) -> None:
        node = self
        for part in route.path.split("/"):
            # Keep suffixes indexed even after a multi-segment parameter.
            if "{" in part and any(
                isinstance(convertor, PathConvertor) and f"{{{name}:" in part
                for name, convertor in route.param_convertors.items()
            ):
                if node.span is None:
                    node.span = _PathNode()
                node = node.span
                continue
            key = None if "{" in part else part
            if key not in node.children:
                node.children[key] = _PathNode()
            node = node.children[key]
        if isinstance(route, Mount):
            node.mounts.append(route)
        else:
            node.endpoints.append(route)

    def matches(self, scope: Scope, parts: list[str], offset: int) -> bool:
        if any(mount.matches(scope)[0] == Match.FULL for mount in self.mounts):
            return True
        if offset == len(parts):
            return any(
                route.matches(scope)[0] == Match.FULL for route in self.endpoints
            )
        for key in (parts[offset], None):
            child = self.children.get(key)
            if child is not None and child.matches(scope, parts, offset + 1):
                return True
        if self.span is not None:
            for end in range(len(parts), offset, -1):
                if self.span.matches(scope, parts, end):
                    return True
        return False


class SlashRouteIndex:
    """Look up only the requested method and matching literal/parameter branches."""

    def __init__(self, routes: list[BaseRoute]) -> None:
        self._roots: dict[str | None, _PathNode] = {}
        for route in routes:
            if isinstance(route, (Route, Mount)):
                methods = route.methods if isinstance(route, Route) else None
                for method in methods or (None,):
                    if method not in self._roots:
                        self._roots[method] = _PathNode()
                    self._roots[method].add(route)
        self.size = len(routes)

    def matches(self, scope: Scope) -> bool:
        parts = get_route_path(scope).split("/")
        for method in (scope["method"], None):
            root = self._roots.get(method)
            if root is not None and root.matches(scope, parts, 0):
                return True
        return False
