#!/usr/bin/env python3
"""Enforce Backend API ownership: freeze legacy Python routes so new APIs go to backend-rs/."""

from __future__ import annotations

import argparse
import ast
import io
import json
import re
import subprocess
import sys
import tarfile
import tempfile
from collections import defaultdict
from pathlib import Path
from typing import NamedTuple

HTTP_DECORATOR_METHODS = {
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "options",
    "head",
    "api_route",
    "websocket",
}

DEFAULT_ROOT = Path(__file__).resolve().parents[2]
BASELINE_REL = Path("backend/app/api/.legacy_python_routes.json")


def _const_str(
    node: ast.AST | None, constants: dict[str, str] | None = None
) -> str | None:
    if node is None:
        return None
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if (
        constants
        and isinstance(node, ast.Attribute)
        and isinstance(node.value, ast.Name)
    ):
        key = f"{node.value.id}.{node.attr}"
        if key in constants:
            return constants[key]
    if constants and isinstance(node, ast.Name) and node.id in constants:
        return constants[node.id]
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        recv = _const_str(node.func.value, constants)
        if (
            recv is not None
            and node.func.attr in {"rstrip", "lstrip", "strip"}
            and len(node.args) <= 1
            and not node.keywords
        ):
            arg = _const_str(node.args[0], constants) if node.args else None
            if not node.args or arg is not None:
                return (
                    getattr(recv, node.func.attr)(arg)
                    if node.args
                    else getattr(recv, node.func.attr)()
                )
    if isinstance(node, ast.JoinedStr):
        parts: list[str] = []
        for val in node.values:
            if isinstance(val, ast.FormattedValue):
                if val.conversion != -1 or val.format_spec is not None:
                    return None
                resolved = _const_str(val.value, constants)
            else:
                resolved = _const_str(val, constants)
            if resolved is None:
                return None
            parts.append(resolved)
        return "".join(parts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = _const_str(node.left, constants)
        right = _const_str(node.right, constants)
        if left is not None and right is not None:
            return left + right
    if isinstance(node, ast.IfExp):
        condition = _const_bool(node.test)
        if condition is None:
            condition_str = _const_str(node.test, constants)
            if condition_str is not None:
                condition = bool(condition_str)
        if condition is not None:
            return _const_str(node.body if condition else node.orelse, constants)
    return None


def _path_from_expr(
    node: ast.AST | None, constants: dict[str, str], mod_name: str
) -> str:
    resolved = _const_str(node, constants)
    if resolved is not None:
        return resolved
    if node is None:
        return f"<dynamic:{mod_name}:missing>"
    return f"<dynamic:{mod_name}:{ast.unparse(node)}>"


def _normalize_path(*parts: str) -> str:
    joined = "".join(p for p in parts if p)
    if not joined:
        return "/"
    joined = re.sub(r"/+", "/", joined)
    if not joined.startswith("/"):
        joined = "/" + joined
    return joined


def _extract_methods_from_call(
    method_attr: str,
    call: ast.Call,
    constants: dict[str, str] | None = None,
    list_constants: dict[str, list[str]] | None = None,
    mod_name: str = "<unknown>",
) -> list[str]:
    if method_attr not in {"api_route", "add_route", "Route"}:
        return [method_attr.upper()]
    methods_expr: ast.AST | None = None
    for kw in call.keywords:
        if kw.arg == "methods":
            methods_expr = kw.value
            break
    if methods_expr is None and method_attr == "add_route" and len(call.args) >= 3:
        methods_expr = call.args[2]
    if methods_expr is None:
        return ["GET"]
    parsed = _const_str_list(methods_expr, constants, list_constants)
    if parsed:
        return sorted({v.upper() for v in parsed})
    return [f"<dynamic:{mod_name}:{ast.unparse(methods_expr)}>"]


def _read_api_prefix(repo_root: Path) -> str:
    config_py = repo_root / "backend/app/core/config.py"
    if not config_py.is_file():
        return "/api"
    try:
        tree = ast.parse(config_py.read_text(encoding="utf-8"), filename=str(config_py))
    except SyntaxError:
        return "/api"
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "API_PREFIX"
        ):
            val = _const_str(node.value)
            if val is not None:
                return val
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "API_PREFIX":
                    val = _const_str(node.value)
                    if val is not None:
                        return val
    return "/api"


def _module_name_for(py_file: Path, backend_dir: Path) -> tuple[str, bool]:
    rel = py_file.relative_to(backend_dir)
    is_pkg = rel.name == "__init__.py"
    parts = list(rel.parts[:-1]) if is_pkg else [*rel.parts[:-1], rel.stem]
    return ".".join(parts), is_pkg


def _resolve_relative_module(
    cur_mod: str, is_pkg: bool, level: int, module: str | None
) -> str:
    pkg_parts = cur_mod.split(".") if is_pkg else cur_mod.split(".")[:-1]
    if level > 1:
        pkg_parts = pkg_parts[: -(level - 1)] if level - 1 <= len(pkg_parts) else []
    if module:
        pkg_parts.extend(module.split("."))
    return ".".join(p for p in pkg_parts if p)


def _attr_chain(node: ast.AST) -> list[str] | None:
    if isinstance(node, ast.Name):
        return [node.id]
    if isinstance(node, ast.Attribute):
        base = _attr_chain(node.value)
        if base is not None:
            return [*base, node.attr]
    return None


def _const_bool(node: ast.AST | None) -> bool | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, bool):
        return node.value
    return None


def _const_str_list(
    node: ast.AST | None,
    constants: dict[str, str] | None = None,
    list_constants: dict[str, list[str]] | None = None,
) -> list[str] | None:
    if isinstance(node, ast.Name) and list_constants and node.id in list_constants:
        return list(list_constants[node.id])
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        vals = [_const_str(el, constants) for el in node.elts]
        if all(v is not None for v in vals):
            return [v for v in vals if v is not None]
        return None
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id in {"tuple", "list"}
        and len(node.args) == 1
    ):
        return _const_str_list(node.args[0], constants, list_constants)
    return None


def _extract_mcp_app_routes(
    mod_trees: dict[str, ast.Module],
    mod_str_consts: dict[str, dict[str, str]],
    mod_list_consts: dict[str, dict[str, list[str]]],
    constants: dict[str, str],
) -> set[str]:
    """Extract routes and mounts registered via register_mcp_apps() and CustomMcpAppSpec."""
    server_mod = "app.mcp_server.server"
    if server_mod not in mod_trees:
        return set()

    server_tree = mod_trees[server_mod]
    local_consts = {**constants, **mod_str_consts[server_mod]}
    server_list_consts = mod_list_consts[server_mod]

    # Resolve mount prefixes passed to register_mcp_apps(app, ...) in app.main.
    mount_prefixes: list[str] = []
    main_tree = mod_trees.get("app.main")
    if main_tree is not None:
        main_consts = {**constants, **mod_str_consts["app.main"]}
        for node in ast.walk(main_tree):
            if not isinstance(node, ast.Call):
                continue
            fn_name = (
                node.func.id
                if isinstance(node.func, ast.Name)
                else node.func.attr if isinstance(node.func, ast.Attribute) else None
            )
            if fn_name != "register_mcp_apps":
                continue
            prefix_expr = (
                node.args[1]
                if len(node.args) >= 2
                else next(
                    (kw.value for kw in node.keywords if kw.arg == "mount_prefix"),
                    None,
                )
            )
            if prefix_expr is None:
                mount_prefixes.append("")
            else:
                resolved = _const_str(prefix_expr, main_consts)
                if resolved is not None:
                    mount_prefixes.append(resolved.rstrip("/"))
    if not mount_prefixes:
        mount_prefixes = [""]

    default_methods = [
        m.upper()
        for m in server_list_consts.get(
            "MCP_TRANSPORT_METHODS", ["GET", "POST", "DELETE", "OPTIONS"]
        )
    ]

    # Parse _apply_mount_prefix() transport_methods overrides so migrated
    # Rust-owned methods are not falsely retained in the Python route inventory.
    mount_method_overrides: dict[str, list[str]] = {}
    for fn in server_tree.body:
        if isinstance(fn, ast.FunctionDef) and fn.name == "_apply_mount_prefix":
            for stmt in ast.walk(fn):
                if not isinstance(stmt, ast.If):
                    continue
                cond = stmt.test
                if (
                    isinstance(cond, ast.Compare)
                    and len(cond.ops) == 1
                    and isinstance(cond.ops[0], ast.Eq)
                    and len(cond.comparators) == 1
                ):
                    target_mount = _const_str(cond.comparators[0], local_consts)
                    if target_mount is None:
                        continue
                    norm_mount = _normalize_path(target_mount)
                    for sub in ast.walk(stmt):
                        if (
                            isinstance(sub, ast.Call)
                            and isinstance(sub.func, ast.Name)
                            and sub.func.id == "replace"
                        ):
                            for kw in sub.keywords:
                                if kw.arg == "transport_methods":
                                    parsed = _const_str_list(
                                        kw.value, local_consts, server_list_consts
                                    )
                                    if parsed:
                                        mount_method_overrides[norm_mount] = sorted(
                                            {m.upper() for m in parsed}
                                        )

    def parse_mcp_spec_call(
        call: ast.Call, consts: dict[str, str], list_consts: dict[str, list[str]]
    ) -> dict[str, object] | None:
        fn_name = (
            call.func.id
            if isinstance(call.func, ast.Name)
            else call.func.attr if isinstance(call.func, ast.Attribute) else None
        )
        if fn_name not in {"McpAppSpec", "CustomMcpAppSpec"}:
            return None
        kws = {kw.arg: kw.value for kw in call.keywords if kw.arg}
        mount_path = _path_from_expr(kws.get("mount_path"), consts, server_mod)
        transport_path = (
            _const_str(kws.get("transport_path"), consts)
            if "transport_path" in kws
            else "/"
        )
        if transport_path is None:
            transport_path = _path_from_expr(
                kws.get("transport_path"), consts, server_mod
            )
        rust_owned = _const_bool(kws.get("rust_owned_public_path"))
        include_root = _const_bool(kws.get("include_root_metadata"))
        methods = default_methods
        if "transport_methods" in kws:
            parsed_methods = _const_str_list(
                kws["transport_methods"], consts, list_consts
            )
            if parsed_methods:
                methods = [m.upper() for m in parsed_methods]
        return {
            "kind": fn_name,
            "mount_path": mount_path,
            "transport_path": transport_path,
            "rust_owned_public_path": bool(rust_owned),
            "include_root_metadata": True if include_root is None else include_root,
            "transport_methods": sorted(set(methods)),
        }

    spec_vars: dict[str, dict[str, object]] = {}
    specs_list: list[dict[str, object]] = []
    for node in server_tree.body:
        if (
            isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
        ):
            var_name = node.targets[0].id
            if isinstance(node.value, ast.Call):
                spec = parse_mcp_spec_call(node.value, local_consts, server_list_consts)
                if spec is not None:
                    spec_vars[var_name] = spec
            elif var_name == "MCP_APP_SPECS" and isinstance(
                node.value, (ast.Tuple, ast.List)
            ):
                for el in node.value.elts:
                    if isinstance(el, ast.Name) and el.id in spec_vars:
                        specs_list.append(spec_vars[el.id])
                    elif isinstance(el, ast.Call):
                        spec = parse_mcp_spec_call(el, local_consts, server_list_consts)
                        if spec is not None:
                            specs_list.append(spec)

    # Also detect any CustomMcpAppSpec registered anywhere in backend/app/.
    custom_specs: list[dict[str, object]] = []
    for mod_name, tree in mod_trees.items():
        consts = {**constants, **mod_str_consts[mod_name]}
        lconsts = mod_list_consts[mod_name]
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                spec = parse_mcp_spec_call(node, consts, lconsts)
                if spec is not None and spec["kind"] == "CustomMcpAppSpec":
                    custom_specs.append(spec)

    # Extract Starlette Route(...) registrations from external_knowledge_app.
    ext_mod = "app.mcp_server.external_knowledge_app"
    ext_starlette_routes: list[tuple[str, str]] = []
    if ext_mod in mod_trees:
        ext_consts = {**constants, **mod_str_consts[ext_mod]}
        ext_list_consts = mod_list_consts[ext_mod]
        for node in ast.walk(mod_trees[ext_mod]):
            if not isinstance(node, ast.Call):
                continue
            fn_name = (
                node.func.id
                if isinstance(node.func, ast.Name)
                else node.func.attr if isinstance(node.func, ast.Attribute) else None
            )
            if fn_name != "Route":
                continue
            path_expr = (
                node.args[0]
                if node.args
                else next(
                    (kw.value for kw in node.keywords if kw.arg == "path"),
                    None,
                )
            )
            local_path = _path_from_expr(path_expr, ext_consts, ext_mod)
            for method in _extract_methods_from_call(
                "Route", node, ext_consts, ext_list_consts, ext_mod
            ):
                ext_starlette_routes.append((method, local_path))

    # Extract real Starlette Route(...) registrations inside _build_mcp_app
    # rather than hardcoding paths/methods, so any route or method change in the
    # shared builder is immediately reflected in the Python route inventory.
    _SPEC_TRANSPORT_PATH = object()
    _SPEC_TRANSPORT_METHODS = object()

    def _is_spec_attr(expr: ast.AST | None, attr_name: str) -> bool:
        if expr is None:
            return False
        if isinstance(expr, ast.Attribute) and expr.attr == attr_name:
            return True
        if (
            isinstance(expr, ast.Call)
            and isinstance(expr.func, ast.Name)
            and expr.func.id in {"list", "tuple", "set"}
            and len(expr.args) == 1
        ):
            return _is_spec_attr(expr.args[0], attr_name)
        return False

    def _if_guards_root_metadata(test_node: ast.AST) -> bool:
        if isinstance(test_node, ast.UnaryOp) and isinstance(test_node.op, ast.Not):
            return False
        if isinstance(test_node, ast.BoolOp) and isinstance(test_node.op, ast.And):
            return any(_if_guards_root_metadata(value) for value in test_node.values)
        return (
            isinstance(test_node, ast.Attribute)
            and test_node.attr == "include_root_metadata"
        )

    builder_route_templates: list[tuple[object, object, bool]] = []
    for fn in server_tree.body:
        if not (isinstance(fn, ast.FunctionDef) and fn.name == "_build_mcp_app"):
            continue

        def _visit_builder(node: ast.AST, root_metadata_guarded: bool) -> None:
            if isinstance(node, ast.If):
                guarded = root_metadata_guarded or _if_guards_root_metadata(node.test)
                for child in node.body:
                    _visit_builder(child, guarded)
                for child in node.orelse:
                    _visit_builder(child, root_metadata_guarded)
                return
            if isinstance(node, ast.Call):
                fn_name = (
                    node.func.id
                    if isinstance(node.func, ast.Name)
                    else (
                        node.func.attr if isinstance(node.func, ast.Attribute) else None
                    )
                )
                if fn_name in {"Route", "add_route", "Mount", "WebSocketRoute"}:
                    path_expr = (
                        node.args[0]
                        if node.args
                        else next(
                            (kw.value for kw in node.keywords if kw.arg == "path"),
                            None,
                        )
                    )
                    methods_expr = next(
                        (kw.value for kw in node.keywords if kw.arg == "methods"),
                        None,
                    )
                    if _is_spec_attr(path_expr, "transport_path"):
                        path_template: object = _SPEC_TRANSPORT_PATH
                    else:
                        path_template = _path_from_expr(
                            path_expr, local_consts, server_mod
                        )
                    if fn_name == "Mount":
                        methods_template: object = ["MOUNT"]
                    elif fn_name == "WebSocketRoute":
                        methods_template = ["WEBSOCKET"]
                    elif _is_spec_attr(methods_expr, "transport_methods"):
                        methods_template = _SPEC_TRANSPORT_METHODS
                    else:
                        method_kind = "add_route" if fn_name == "add_route" else "Route"
                        methods_template = _extract_methods_from_call(
                            method_kind,
                            node,
                            local_consts,
                            server_list_consts,
                            server_mod,
                        )
                    builder_route_templates.append(
                        (path_template, methods_template, root_metadata_guarded)
                    )
            for child in ast.iter_child_nodes(node):
                _visit_builder(child, root_metadata_guarded)

        for stmt in fn.body:
            _visit_builder(stmt, False)

    def _is_transport_root_guard(test_node: ast.AST) -> bool:
        if (
            isinstance(test_node, ast.Compare)
            and len(test_node.ops) == 1
            and isinstance(test_node.ops[0], ast.Eq)
            and len(test_node.comparators) == 1
        ):
            left, right = test_node.left, test_node.comparators[0]
            if (
                _is_spec_attr(left, "transport_path")
                and isinstance(right, ast.Constant)
                and right.value == "/"
            ):
                return True
            if (
                _is_spec_attr(right, "transport_path")
                and isinstance(left, ast.Constant)
                and left.value == "/"
            ):
                return True
        return False

    class Registration(NamedTuple):
        scope: str
        kind: str
        path: ast.AST | None
        methods: object
        transport_root_guarded: bool
        assignments: tuple[tuple[str, ast.AST], ...]
        loop_var: str | None
        external_app: bool

    def _materialize_register_path(
        registration: Registration, prefix: str, spec_mount: str | None = None
    ) -> str:
        # Evaluate the real assignments in the registration's scope rather than
        # inferring paths from names such as custom_mount_path.
        values = {**local_consts, "mount_prefix": prefix}
        if registration.loop_var and spec_mount is not None:
            values[f"{registration.loop_var}.mount_path"] = spec_mount
        for name, expr in registration.assignments:
            resolved = _const_str(expr, values)
            mount: str | None = None
            if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name):
                if expr.func.id == "_normalize_prefix" and len(expr.args) == 1:
                    raw = _const_str(expr.args[0], values)
                    if raw is not None:
                        resolved = (raw if raw.startswith("/") else f"/{raw}").rstrip(
                            "/"
                        )
                if expr.func.id == "_apply_mount_prefix" and len(expr.args) == 2:
                    spec_name, prefix_expr = expr.args
                    mount_prefix = _const_str(prefix_expr, values)
                    if isinstance(spec_name, ast.Name) and mount_prefix is not None:
                        original_mount = values.get(f"{spec_name.id}.mount_path")
                        if original_mount is not None:
                            mount = mount_prefix + original_mount
            values.pop(name, None)
            values.pop(f"{name}.mount_path", None)
            if resolved is not None:
                values[name] = resolved
            if mount is not None:
                values[f"{name}.mount_path"] = mount
        return _normalize_path(_path_from_expr(registration.path, values, server_mod))

    def _mounts_external_app(
        call: ast.Call, assignments: list[tuple[str, ast.AST]]
    ) -> bool:
        app_expr = (
            call.args[1]
            if len(call.args) >= 2
            else next((kw.value for kw in call.keywords if kw.arg == "app"), None)
        )
        # Follow the mounted app's actual builder, independently of the path's name.
        for name, value in reversed(assignments):
            if isinstance(app_expr, ast.Name) and app_expr.id == name:
                app_expr = value
        return (
            isinstance(app_expr, ast.Call)
            and isinstance(app_expr.func, ast.Name)
            and app_expr.func.id
            in {"_build_external_knowledge_mcp_app", "build_external_knowledge_mcp_app"}
        )

    # Extract actual top-level FastAPI registrations from register_mcp_apps().
    register_calls: list[Registration] = []
    found_register_fn = False
    for fn in server_tree.body:
        if not (isinstance(fn, ast.FunctionDef) and fn.name == "register_mcp_apps"):
            continue
        found_register_fn = True

        def _visit_register(
            node: ast.AST,
            scope: str,
            transport_root_guarded: bool,
            assignments: list[tuple[str, ast.AST]],
            loop_var: str | None,
        ) -> None:
            if isinstance(node, ast.For):
                next_scope = scope
                iter_chain = _attr_chain(node.iter)
                if iter_chain == ["MCP_APP_SPECS"]:
                    next_scope = "spec"
                elif (
                    isinstance(node.iter, ast.Call)
                    and isinstance(node.iter.func, ast.Attribute)
                    and isinstance(node.iter.func.value, ast.Name)
                    and node.iter.func.value.id == "_custom_mcp_app_specs"
                ):
                    next_scope = "custom"
                body_assignments = list(assignments)
                next_loop_var = (
                    node.target.id
                    if next_scope != scope and isinstance(node.target, ast.Name)
                    else loop_var
                )
                for child in node.body:
                    _visit_register(
                        child,
                        next_scope,
                        transport_root_guarded,
                        body_assignments,
                        next_loop_var,
                    )
                else_assignments = list(assignments)
                for child in node.orelse:
                    _visit_register(
                        child, scope, transport_root_guarded, else_assignments, loop_var
                    )
                return
            if isinstance(node, ast.If):
                guarded = transport_root_guarded or _is_transport_root_guard(node.test)
                body_assignments = list(assignments)
                for child in node.body:
                    _visit_register(child, scope, guarded, body_assignments, loop_var)
                else_assignments = list(assignments)
                for child in node.orelse:
                    _visit_register(
                        child, scope, transport_root_guarded, else_assignments, loop_var
                    )
                return
            if (
                isinstance(node, ast.Assign)
                and len(node.targets) == 1
                and isinstance(node.targets[0], ast.Name)
            ):
                assignments.append((node.targets[0].id, node.value))
            elif (
                isinstance(node, ast.AnnAssign)
                and isinstance(node.target, ast.Name)
                and node.value is not None
            ):
                assignments.append((node.target.id, node.value))
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                attr = node.func.attr
                if attr in {"mount", "add_route", "add_api_route"}:
                    path_expr = (
                        node.args[0]
                        if node.args
                        else next(
                            (kw.value for kw in node.keywords if kw.arg == "path"),
                            None,
                        )
                    )
                    if attr == "mount":
                        register_calls.append(
                            Registration(
                                scope,
                                "mount",
                                path_expr,
                                ["MOUNT"],
                                transport_root_guarded,
                                tuple(assignments),
                                loop_var,
                                _mounts_external_app(node, assignments),
                            )
                        )
                    else:
                        methods_expr = next(
                            (kw.value for kw in node.keywords if kw.arg == "methods"),
                            None,
                        )
                        if scope == "spec" and _is_spec_attr(
                            methods_expr, "transport_methods"
                        ):
                            methods_template: object = _SPEC_TRANSPORT_METHODS
                        else:
                            method_kind = (
                                "add_route" if attr == "add_route" else "api_route"
                            )
                            methods_template = _extract_methods_from_call(
                                method_kind,
                                node,
                                local_consts,
                                server_list_consts,
                                server_mod,
                            )
                        register_calls.append(
                            Registration(
                                scope,
                                "route",
                                path_expr,
                                methods_template,
                                transport_root_guarded,
                                tuple(assignments),
                                loop_var,
                                False,
                            )
                        )
            for child in ast.iter_child_nodes(node):
                _visit_register(
                    child, scope, transport_root_guarded, assignments, loop_var
                )

        assignments: list[tuple[str, ast.AST]] = []
        for stmt in fn.body:
            _visit_register(stmt, "top", False, assignments, None)

    mcp_routes: set[str] = set()
    if specs_list and not builder_route_templates:
        mcp_routes.add(f"DYNAMIC <dynamic:{server_mod}:missing-_build_mcp_app>")
    if specs_list and (
        not found_register_fn
        or not any(scope == "spec" for scope, *_ in register_calls)
    ):
        mcp_routes.add(f"DYNAMIC <dynamic:{server_mod}:missing-register_mcp_apps>")
    if custom_specs and (
        not found_register_fn
        or not any(scope == "custom" for scope, *_ in register_calls)
    ):
        mcp_routes.add(
            f"DYNAMIC <dynamic:{server_mod}:missing-custom-mcp-specs-registration>"
        )
    for prefix in mount_prefixes:
        for spec in specs_list:
            if prefix and spec["rust_owned_public_path"]:
                continue
            mount_path = _normalize_path(prefix, str(spec["mount_path"]))
            transport_path = str(spec["transport_path"])
            methods = mount_method_overrides.get(
                mount_path, list(spec["transport_methods"])  # type: ignore[arg-type]
            )
            for registration in register_calls:
                if registration.scope != "spec":
                    continue
                if registration.transport_root_guarded and transport_path != "/":
                    continue
                resolved_path = _materialize_register_path(
                    registration, prefix, str(spec["mount_path"])
                )
                if registration.kind == "mount":
                    mcp_routes.add(f"MOUNT {resolved_path}")
                    for (
                        builder_path_template,
                        builder_methods_template,
                        root_metadata_guarded,
                    ) in builder_route_templates:
                        if root_metadata_guarded and not (
                            spec["include_root_metadata"] and transport_path != "/"
                        ):
                            continue
                        local_path = (
                            transport_path
                            if builder_path_template is _SPEC_TRANSPORT_PATH
                            else str(builder_path_template)
                        )
                        route_methods = (
                            methods
                            if builder_methods_template is _SPEC_TRANSPORT_METHODS
                            else list(builder_methods_template)  # type: ignore[arg-type]
                        )
                        full_path = _normalize_path(resolved_path, local_path)
                        for method in route_methods:
                            mcp_routes.add(f"{method} {full_path}")
                else:
                    route_methods = (
                        methods
                        if registration.methods is _SPEC_TRANSPORT_METHODS
                        else list(registration.methods)  # type: ignore[arg-type]
                    )
                    for method in route_methods:
                        mcp_routes.add(f"{method} {resolved_path}")

        for custom_spec in custom_specs:
            for registration in register_calls:
                if registration.scope != "custom":
                    continue
                resolved_path = _materialize_register_path(
                    registration, prefix, str(custom_spec["mount_path"])
                )
                if registration.kind == "mount":
                    mcp_routes.add(f"MOUNT {resolved_path}")
                else:
                    for method in list(registration.methods):  # type: ignore[arg-type]
                        mcp_routes.add(f"{method} {resolved_path}")

        for registration in register_calls:
            if registration.scope != "top":
                continue
            resolved_path = _materialize_register_path(registration, prefix)
            if registration.kind == "mount":
                mcp_routes.add(f"MOUNT {resolved_path}")
                if registration.external_app:
                    for method, local_path in ext_starlette_routes:
                        mcp_routes.add(
                            f"{method} {_normalize_path(resolved_path, local_path)}"
                        )
            else:
                for method in list(registration.methods):  # type: ignore[arg-type]
                    mcp_routes.add(f"{method} {resolved_path}")

    return mcp_routes


def _collect_ast_parent_functions(tree: ast.Module) -> dict[int, str]:
    """Map AST node id to enclosing function name."""
    enclosing: dict[int, str] = {}

    def visit(node: ast.AST, fn_name: str | None) -> None:
        current_fn = (
            node.name
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            else fn_name
        )
        if current_fn is not None:
            enclosing[id(node)] = current_fn
        for child in ast.iter_child_nodes(node):
            visit(child, current_fn)

    visit(tree, None)
    return enclosing


def extract_python_routes(repo_root: Path) -> list[str]:
    """Return sorted unique mounted route/mount signatures '<METHOD> <full_path>'."""
    backend_dir = repo_root / "backend"
    app_root = backend_dir / "app"
    targets: list[tuple[Path, Path]] = []
    if app_root.is_dir():
        for py_file in sorted(app_root.rglob("*.py")):
            if "__pycache__" in py_file.parts:
                continue
            targets.append((py_file, backend_dir))
    chat_shell_api = repo_root / "chat_shell/chat_shell/api/v1/response.py"
    if chat_shell_api.is_file():
        targets.append((chat_shell_api, repo_root / "chat_shell"))

    constants = {"settings.API_PREFIX": _read_api_prefix(repo_root)}

    # Per-module AST metadata
    known_modules: set[str] = set()
    mod_is_pkg: dict[str, bool] = {}
    mod_trees: dict[str, ast.Module] = {}
    for py_file, import_root in targets:
        mod_name, is_pkg = _module_name_for(py_file, import_root)
        known_modules.add(mod_name)
        mod_is_pkg[mod_name] = is_pkg
        mod_trees[mod_name] = ast.parse(
            py_file.read_text(encoding="utf-8"),
            filename=py_file.relative_to(repo_root).as_posix(),
        )

    # imports[mod][local_name] = (target_mod, target_attr_or_None_if_module)
    imports: dict[str, dict[str, tuple[str, str | None]]] = defaultdict(dict)
    # aliases[mod][local_name] = target_name_chain
    aliases: dict[str, dict[str, list[str]]] = defaultdict(dict)
    # router_prefixes[(mod, var)] = prefix
    router_prefixes: dict[tuple[str, str], str] = {}
    # module-level string constants and string-list constants
    mod_str_consts: dict[str, dict[str, str]] = defaultdict(dict)
    mod_list_consts: dict[str, dict[str, list[str]]] = defaultdict(dict)

    for mod_name, tree in mod_trees.items():
        is_pkg = mod_is_pkg[mod_name]
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    local = alias.asname or alias.name.split(".")[0]
                    imports[mod_name][local] = (alias.name, None)
            elif isinstance(node, ast.ImportFrom):
                base_mod = (
                    _resolve_relative_module(mod_name, is_pkg, node.level, node.module)
                    if node.level > 0
                    else (node.module or "")
                )
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    local = alias.asname or alias.name
                    candidate_submod = (
                        f"{base_mod}.{alias.name}" if base_mod else alias.name
                    )
                    if candidate_submod in known_modules:
                        imports[mod_name][local] = (candidate_submod, None)
                    else:
                        imports[mod_name][local] = (base_mod, alias.name)

        # Collect top-level string constants, router definitions, and simple aliases (Assign + AnnAssign)
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Assign)
                and len(node.targets) == 1
                and isinstance(node.targets[0], ast.Name)
            ):
                target_var = node.targets[0].id
                val = node.value
            elif (
                isinstance(node, ast.AnnAssign)
                and isinstance(node.target, ast.Name)
                and node.value is not None
            ):
                target_var = node.target.id
                val = node.value
            else:
                continue
            local_consts = {**constants, **mod_str_consts[mod_name]}
            local_list_consts = mod_list_consts[mod_name]
            resolved_str = _const_str(val, local_consts)
            if resolved_str is not None:
                mod_str_consts[mod_name][target_var] = resolved_str
                continue
            resolved_list = _const_str_list(val, local_consts, local_list_consts)
            if resolved_list is not None:
                mod_list_consts[mod_name][target_var] = resolved_list
            elif isinstance(val, ast.Call):
                fn_name = (
                    val.func.id
                    if isinstance(val.func, ast.Name)
                    else val.func.attr if isinstance(val.func, ast.Attribute) else None
                )
                if fn_name in {"APIRouter", "FastAPI"}:
                    prefix = ""
                    for kw in val.keywords:
                        if kw.arg == "prefix":
                            prefix = _path_from_expr(kw.value, local_consts, mod_name)
                    router_prefixes[(mod_name, target_var)] = prefix
            else:
                chain = _attr_chain(val)
                if chain:
                    aliases[mod_name][target_var] = chain

    # Propagate imported string and string-list constants across known modules.
    for mod_name, mod_imports in imports.items():
        for local_name, (target_mod, target_attr) in mod_imports.items():
            if target_attr is None or target_mod not in known_modules:
                continue
            if (
                target_attr in mod_str_consts[target_mod]
                and local_name not in mod_str_consts[mod_name]
            ):
                mod_str_consts[mod_name][local_name] = mod_str_consts[target_mod][
                    target_attr
                ]
            if (
                target_attr in mod_list_consts[target_mod]
                and local_name not in mod_list_consts[mod_name]
            ):
                mod_list_consts[mod_name][local_name] = list(
                    mod_list_consts[target_mod][target_attr]
                )

    def resolve_symbol(
        mod: str, chain: list[str], seen: set[tuple[str, tuple[str, ...]]] | None = None
    ) -> tuple[str, str]:
        """Resolve an expression like `foo.router` or `api_router` to canonical `(module, var)`."""
        if seen is None:
            seen = set()
        state = (mod, tuple(chain))
        if state in seen:
            return (mod, ".".join(chain))
        seen.add(state)

        head, *rest = chain
        if head in imports[mod]:
            target_mod, target_attr = imports[mod][head]
            if target_attr is None:
                # Imported module (e.g., `from app.api.endpoints import auth` -> `auth.router`)
                if rest:
                    return resolve_symbol(target_mod, rest, seen)
                return (target_mod, "router")
            # Imported attribute (e.g., `from app.api.endpoints.internal import callback_router`)
            new_chain = [target_attr, *rest]
            if target_mod in known_modules:
                return resolve_symbol(target_mod, new_chain, seen)
            return (target_mod, ".".join(new_chain))

        if not rest and head in aliases[mod]:
            return resolve_symbol(mod, aliases[mod][head], seen)

        return (mod, ".".join(chain))

    # Direct routes per router: router_routes[(mod, var)] = [(method, local_path)]
    router_routes: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
    # Include edges: include_edges[parent_router] = [(child_router, edge_prefix)]
    include_edges: dict[tuple[str, str], list[tuple[tuple[str, str], str]]] = (
        defaultdict(list)
    )
    in_degree: dict[tuple[str, str], int] = defaultdict(int)
    all_routers: set[tuple[str, str]] = set(router_prefixes.keys())

    routes: set[str] = set()

    for mod_name, tree in mod_trees.items():
        local_consts = {**constants, **mod_str_consts[mod_name]}
        local_list_consts = mod_list_consts[mod_name]
        enclosing_fns = _collect_ast_parent_functions(tree)
        starlette_route_names = {
            local
            for local, (tmod, tattr) in imports[mod_name].items()
            if tmod == "starlette.routing" and tattr == "Route"
        }
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in node.decorator_list:
                    if not isinstance(dec, ast.Call) or not isinstance(
                        dec.func, ast.Attribute
                    ):
                        continue
                    attr = dec.func.attr
                    if attr not in HTTP_DECORATOR_METHODS:
                        continue
                    owner_chain = _attr_chain(dec.func.value)
                    if not owner_chain:
                        continue
                    owner = resolve_symbol(mod_name, owner_chain)
                    all_routers.add(owner)
                    path_expr = (
                        dec.args[0]
                        if dec.args
                        else next(
                            (kw.value for kw in dec.keywords if kw.arg == "path"),
                            None,
                        )
                    )
                    local_path = _path_from_expr(path_expr, local_consts, mod_name)
                    for m in _extract_methods_from_call(
                        attr, dec, local_consts, local_list_consts, mod_name
                    ):
                        router_routes[owner].append((m, local_path))
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                attr = node.func.attr
                if (
                    mod_name == "app.mcp_server.server"
                    and enclosing_fns.get(id(node)) == "register_mcp_apps"
                    and attr in {"add_route", "add_api_route", "mount"}
                ):
                    continue
                if attr in {"add_api_route", "add_route"}:
                    owner_chain = _attr_chain(node.func.value)
                    if not owner_chain:
                        continue
                    owner = resolve_symbol(mod_name, owner_chain)
                    all_routers.add(owner)
                    path_expr = (
                        node.args[0]
                        if node.args
                        else next(
                            (kw.value for kw in node.keywords if kw.arg == "path"),
                            None,
                        )
                    )
                    local_path = _path_from_expr(path_expr, local_consts, mod_name)
                    method_kind = "add_route" if attr == "add_route" else "api_route"
                    for m in _extract_methods_from_call(
                        method_kind, node, local_consts, local_list_consts, mod_name
                    ):
                        router_routes[owner].append((m, local_path))
                elif attr == "include_router":
                    parent_chain = _attr_chain(node.func.value)
                    router_arg = (
                        node.args[0]
                        if node.args
                        else next(
                            (kw.value for kw in node.keywords if kw.arg == "router"),
                            None,
                        )
                    )
                    child_chain = _attr_chain(router_arg) if router_arg else None
                    if not parent_chain or not child_chain:
                        continue
                    parent = resolve_symbol(mod_name, parent_chain)
                    child = resolve_symbol(mod_name, child_chain)
                    edge_prefix = ""
                    for kw in node.keywords:
                        if kw.arg == "prefix":
                            edge_prefix = _path_from_expr(
                                kw.value, local_consts, mod_name
                            )
                    include_edges[parent].append((child, edge_prefix))
                    in_degree[child] += 1
                    all_routers.add(parent)
                    all_routers.add(child)
                elif attr == "mount":
                    parent_chain = _attr_chain(node.func.value)
                    path_expr = (
                        node.args[0]
                        if node.args
                        else next(
                            (kw.value for kw in node.keywords if kw.arg == "path"),
                            None,
                        )
                    )
                    if not parent_chain or path_expr is None:
                        continue
                    parent = resolve_symbol(mod_name, parent_chain)
                    mount_path = _path_from_expr(path_expr, local_consts, mod_name)
                    all_routers.add(parent)
                    router_routes[parent].append(("MOUNT", mount_path))
                    app_expr = (
                        node.args[1]
                        if len(node.args) >= 2
                        else next(
                            (kw.value for kw in node.keywords if kw.arg == "app"),
                            None,
                        )
                    )
                    if app_expr is not None:
                        child_chain = _attr_chain(app_expr)
                        if child_chain:
                            child = resolve_symbol(mod_name, child_chain)
                            if child in router_prefixes:
                                include_edges[parent].append((child, mount_path))
                                in_degree[child] += 1
                                all_routers.add(child)
            elif (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id in starlette_route_names
            ):
                if (
                    mod_name == "app.mcp_server.server"
                    and enclosing_fns.get(id(node)) == "_build_mcp_app"
                ) or mod_name == "app.mcp_server.external_knowledge_app":
                    continue
                path_expr = (
                    node.args[0]
                    if node.args
                    else next(
                        (kw.value for kw in node.keywords if kw.arg == "path"),
                        None,
                    )
                )
                local_path = _path_from_expr(path_expr, local_consts, mod_name)
                for m in _extract_methods_from_call(
                    "Route", node, local_consts, local_list_consts, mod_name
                ):
                    routes.add(f"{m} {_normalize_path(local_path)}")

    def walk_router(
        router: tuple[str, str], prefix_so_far: str, stack: set[tuple[str, str]]
    ) -> None:
        if router in stack:
            return
        stack.add(router)
        own_prefix = router_prefixes.get(router, "")
        effective_prefix = prefix_so_far + own_prefix
        for method, local_path in router_routes.get(router, []):
            full_path = _normalize_path(effective_prefix, local_path)
            routes.add(f"{method} {full_path}")
        for child, edge_prefix in include_edges.get(router, []):
            walk_router(child, effective_prefix + edge_prefix, stack)
        stack.remove(router)

    roots = [r for r in all_routers if in_degree[r] == 0]
    for root in sorted(roots):
        walk_router(root, "", set())

    routes.update(
        _extract_mcp_app_routes(mod_trees, mod_str_consts, mod_list_consts, constants)
    )

    return sorted(routes)


def _load_protected_baseline(
    repo_root: Path, base_ref: str
) -> tuple[set[str] | None, str | None]:
    """Load the immutable route baseline from base_ref, or extract it if new."""
    verify = subprocess.run(
        ["git", "rev-parse", "--verify", "--quiet", f"{base_ref}^{{commit}}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    if verify.returncode != 0:
        return None, f"Cannot resolve protected base ref '{base_ref}' in git."

    show = subprocess.run(
        ["git", "show", f"{base_ref}:{BASELINE_REL.as_posix()}"],
        cwd=repo_root,
        capture_output=True,
        text=True,
        check=False,
    )
    if show.returncode == 0:
        try:
            return set(json.loads(show.stdout)["legacy_routes"]), None
        except (json.JSONDecodeError, KeyError, TypeError) as exc:
            return (
                None,
                f"Invalid protected baseline at {base_ref}:{BASELINE_REL}: {exc}",
            )

    # When introducing the baseline file for the first time, derive the
    # protected baseline directly from base_ref's own Python source tree.
    archive_paths = ["backend/app"]
    has_chat_shell = subprocess.run(
        [
            "git",
            "cat-file",
            "-e",
            f"{base_ref}:chat_shell/chat_shell/api/v1/response.py",
        ],
        cwd=repo_root,
        capture_output=True,
        check=False,
    )
    if has_chat_shell.returncode == 0:
        archive_paths.append("chat_shell/chat_shell/api")

    archive = subprocess.run(
        ["git", "archive", base_ref, "--", *archive_paths],
        cwd=repo_root,
        capture_output=True,
        check=False,
    )
    if archive.returncode != 0:
        stderr = archive.stderr.decode("utf-8", errors="replace").strip()
        return None, f"Failed to archive base ref '{base_ref}': {stderr}"

    with tempfile.TemporaryDirectory(prefix="route-ownership-base-") as tmp:
        tmp_root = Path(tmp)
        with tarfile.open(fileobj=io.BytesIO(archive.stdout), mode="r:") as tf:
            if hasattr(tarfile, "data_filter"):
                tf.extractall(tmp_root, filter="data")
            else:
                tf.extractall(tmp_root)
        return set(extract_python_routes(tmp_root)), None


def check_python_route_freeze(
    repo_root: Path = DEFAULT_ROOT,
    baseline_path: Path | None = None,
    base_ref: str | None = None,
) -> list[str]:
    bp = baseline_path or (repo_root / BASELINE_REL)
    if not bp.is_file():
        return [f"Missing legacy Python route baseline: {bp}"]
    local_allowed = set(json.loads(bp.read_text(encoding="utf-8"))["legacy_routes"])
    current = set(extract_python_routes(repo_root))
    errors: list[str] = []

    if base_ref:
        protected_allowed, base_error = _load_protected_baseline(repo_root, base_ref)
        if base_error is not None or protected_allowed is None:
            return [base_error or f"Failed to load protected baseline from {base_ref}"]
        baseline_additions = sorted(local_allowed - protected_allowed)
        for sig in baseline_additions:
            errors.append(
                f"Cannot add route ({sig}) to {BASELINE_REL} relative to {base_ref}. "
                "Only removing migrated routes from the frozen baseline is allowed."
            )
        effective_allowed = local_allowed & protected_allowed
    else:
        effective_allowed = local_allowed

    added = sorted(current - effective_allowed)
    for sig in added:
        errors.append(
            f"New Python Backend API route forbidden ({sig}). "
            "Implement new Backend APIs in backend-rs/ and select them in backend-rs/config/routes.toml."
        )
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="Write frozen baseline from current Python routes.",
    )
    parser.add_argument(
        "--base-ref",
        default=None,
        help="Protected git base ref used to prevent PR baseline expansion.",
    )
    args = parser.parse_args()
    if args.write_baseline:
        routes = extract_python_routes(DEFAULT_ROOT)
        out = DEFAULT_ROOT / BASELINE_REL
        out.write_text(
            json.dumps(
                {
                    "comment": "Frozen legacy Python FastAPI routes ('<METHOD> <full_path>'). Refactoring filenames/handlers or deleting migrated routes is allowed; adding new Backend API routes or changing prefixes here is forbidden (implement in backend-rs/ instead).",
                    "legacy_routes": routes,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        print(f"Wrote {len(routes)} legacy Python route signatures to {BASELINE_REL}")
        return 0

    errors = check_python_route_freeze(DEFAULT_ROOT, base_ref=args.base_ref)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    print("Backend route ownership check passed (no new Python API endpoints added).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
