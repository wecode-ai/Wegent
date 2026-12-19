# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import base64
import io
import json
import re
import zipfile
from pathlib import PurePosixPath
from typing import Any, Dict, Iterable

from fastapi import HTTPException
from pydantic import ValidationError

from app.schemas.installed_plugin import (
    InstalledPluginComponents,
    PluginConnectorComponent,
    PluginInterface,
    PluginLocalAuthArtifactDefinition,
    PluginLocalAuthDefinition,
    PluginLocalAuthToolDefinition,
    PluginMCPComponent,
    PluginPathComponent,
    PluginUploadInfo,
    WorkbenchDesktopSidecar,
    WorkbenchFrontendModule,
    WorkbenchPluginComponent,
)
from app.schemas.plugin_account_auth import PluginAccountAuthDefinition
from app.services.plugin_skill_discovery import parse_plugin_skills

MAX_PLUGIN_PACKAGE_SIZE_BYTES = 50 * 1024 * 1024
MAX_INLINE_INTERFACE_ASSET_BYTES = 512 * 1024
INTERFACE_ASSET_MEDIA_TYPES = {
    ".gif": "image/gif",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
}


CLAUDE_PLUGIN_MANIFEST_PATH = ".claude-plugin/plugin.json"
CODEX_PLUGIN_MANIFEST_PATH = ".codex-plugin/plugin.json"
WEWORK_PLUGIN_MANIFEST_PATH = ".wework-plugin/plugin.json"
DSH_PACKAGE_MANIFEST_PATH = "package.json"
PLUGIN_MANIFEST_PATHS = (
    CODEX_PLUGIN_MANIFEST_PATH,
    CLAUDE_PLUGIN_MANIFEST_PATH,
)
CODEX_MANIFEST_FIELDS = {
    "name",
    "version",
    "description",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "skills",
    "mcpServers",
    "connectors",
}
# Claude Code supports displayName only from 2.1.143; Wegent still supports 2.1.140.
CLAUDE_MANIFEST_FIELDS = CODEX_MANIFEST_FIELDS | {
    "commands",
    "agents",
    "hooks",
    "outputStyles",
    "lspServers",
    "experimental",
    "dependencies",
    "userConfig",
    "channels",
    "themes",
    "monitors",
}


class PluginPackageParser:
    """Parse and normalize Codex and Claude Code plugin ZIP packages."""

    def parse_package(self, package_bytes: bytes) -> PluginUploadInfo:
        self._validate_package_size(package_bytes)

        try:
            with zipfile.ZipFile(self._bytes_reader(package_bytes)) as archive:
                self._validate_archive_paths(archive)
                root, manifest_relative_path = self._detect_plugin_root(archive)
                manifest = self._read_json(archive, f"{root}{manifest_relative_path}")
                workbench_manifest = self._read_optional_json(
                    archive,
                    f"{root}{WEWORK_PLUGIN_MANIFEST_PATH}",
                )
                components = (
                    InstalledPluginComponents()
                    if manifest_relative_path == DSH_PACKAGE_MANIFEST_PATH
                    else self._parse_components(
                        archive, root, manifest, workbench_manifest
                    )
                )
                for connector in components.connectors:
                    if connector.accountAuth is not None:
                        adapter = str(PurePosixPath(connector.accountAuth.adapter))
                        if f"{root}{adapter}" not in archive.namelist():
                            raise HTTPException(
                                status_code=400,
                                detail="Account auth adapter is missing from plugin package",
                            )
                interface = self._inline_interface_assets(
                    archive,
                    root,
                    self._parse_interface(manifest),
                )
        except zipfile.BadZipFile as exc:
            raise HTTPException(status_code=400, detail="Invalid plugin ZIP") from exc

        name = str(manifest.get("name") or "").strip()
        if not name:
            raise HTTPException(
                status_code=400,
                detail="Plugin manifest must include a non-empty name",
            )

        return PluginUploadInfo(
            name=name,
            displayName=self._display_name(manifest, name),
            description=self._description(manifest),
            version=str(manifest.get("version")) if manifest.get("version") else None,
            author=self._format_author(manifest.get("author")),
            connectionBundle=manifest_relative_path == DSH_PACKAGE_MANIFEST_PATH,
            manifest=manifest,
            components=components,
            interface=interface,
        )

    def resolve_interface_assets(
        self,
        package_bytes: bytes,
        interface_values: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Inline the exact interface asset paths selected by catalog metadata."""
        if len(package_bytes) > MAX_PLUGIN_PACKAGE_SIZE_BYTES:
            raise HTTPException(status_code=413, detail="Plugin package is too large")
        interface = PluginInterface.model_validate(interface_values)
        try:
            with zipfile.ZipFile(self._bytes_reader(package_bytes)) as archive:
                self._validate_archive_paths(archive)
                root, _ = self._detect_plugin_root(archive)
                resolved_interface = self._inline_interface_assets(
                    archive,
                    root,
                    interface,
                )
        except zipfile.BadZipFile as exc:
            raise HTTPException(status_code=400, detail="Invalid plugin ZIP") from exc
        resolved = dict(interface_values)
        if resolved_interface:
            for field in ("composerIcon", "logo", "logoDark"):
                value = getattr(resolved_interface, field)
                if value:
                    resolved[field] = value
        return resolved

    def normalize_and_parse(
        self, package_bytes: bytes
    ) -> tuple[PluginUploadInfo, bytes]:
        normalized = self.normalize_package(package_bytes)
        return self.parse_package(normalized), normalized

    def normalize_package(self, package_bytes: bytes) -> bytes:
        """Ensure the package contains compatible manifests for both runtimes."""
        self._validate_package_size(package_bytes)
        try:
            with zipfile.ZipFile(self._bytes_reader(package_bytes)) as archive:
                self._validate_archive_paths(archive)
                root, source_manifest_path = self._detect_plugin_root(archive)
                if source_manifest_path == DSH_PACKAGE_MANIFEST_PATH:
                    return package_bytes
                manifests = self._read_root_manifests(archive, root)
                self._validate_manifest_names(manifests)
                source_manifest = manifests[source_manifest_path]
                codex_manifest = manifests.get(CODEX_PLUGIN_MANIFEST_PATH)
                if codex_manifest is None:
                    codex_manifest = self._convert_manifest(
                        source_manifest,
                        CODEX_PLUGIN_MANIFEST_PATH,
                    )
                claude_source = manifests.get(CLAUDE_PLUGIN_MANIFEST_PATH)
                if claude_source is None:
                    claude_source = self._convert_manifest(
                        source_manifest,
                        CLAUDE_PLUGIN_MANIFEST_PATH,
                    )
                claude_manifest = self._convert_manifest(
                    claude_source,
                    CLAUDE_PLUGIN_MANIFEST_PATH,
                )
                return self._rewrite_manifests(
                    archive,
                    root,
                    codex_manifest,
                    claude_manifest,
                )
        except zipfile.BadZipFile as exc:
            raise HTTPException(status_code=400, detail="Invalid plugin ZIP") from exc

    @staticmethod
    def _validate_package_size(package_bytes: bytes) -> None:
        if len(package_bytes) > MAX_PLUGIN_PACKAGE_SIZE_BYTES:
            raise HTTPException(status_code=413, detail="Plugin package is too large")

    @staticmethod
    def _bytes_reader(package_bytes: bytes):
        return io.BytesIO(package_bytes)

    @staticmethod
    def _format_author(author: Any) -> str | None:
        if not author:
            return None
        if isinstance(author, str):
            return author
        if isinstance(author, dict):
            name = str(author.get("name") or "").strip()
            email = str(author.get("email") or "").strip()
            if name and email:
                return f"{name} <{email}>"
            return name or email or None
        return None

    def _validate_archive_paths(self, archive: zipfile.ZipFile) -> None:
        for member in archive.infolist():
            path = PurePosixPath(member.filename)
            if path.is_absolute() or ".." in path.parts:
                raise HTTPException(
                    status_code=400,
                    detail=f"Unsafe path in plugin ZIP: {member.filename}",
                )

    def _detect_plugin_root(self, archive: zipfile.ZipFile) -> tuple[str, str]:
        names = set(archive.namelist())
        candidates = [
            (name, manifest_path)
            for name in names
            for manifest_path in PLUGIN_MANIFEST_PATHS
            if name.endswith(manifest_path)
        ]
        if DSH_PACKAGE_MANIFEST_PATH in names and names.isdisjoint(
            PLUGIN_MANIFEST_PATHS
        ):
            try:
                manifest = self._read_json(archive, DSH_PACKAGE_MANIFEST_PATH)
            except HTTPException as exc:
                if not candidates or exc.status_code != 400:
                    raise
                manifest = {}
            wework = manifest.get("wework")
            if isinstance(wework, dict) and "connections" in wework:
                self._validate_connection_package(
                    wework["connections"], manifest, names
                )
                return "", DSH_PACKAGE_MANIFEST_PATH
        if not candidates:
            raise HTTPException(
                status_code=400,
                detail=(
                    "Plugin must include .codex-plugin/plugin.json or "
                    ".claude-plugin/plugin.json"
                ),
            )
        manifest_path, manifest_relative_path = min(
            candidates,
            key=lambda candidate: (
                len(PurePosixPath(candidate[0][: -len(candidate[1])]).parts),
                0 if candidate[1] == CODEX_PLUGIN_MANIFEST_PATH else 1,
                len(candidate[0]),
            ),
        )
        return (
            manifest_path[: -len(manifest_relative_path)],
            manifest_relative_path,
        )

    def _validate_connection_package(
        self,
        connections: Any,
        manifest: Dict[str, Any],
        names: set[str],
    ) -> None:
        if (
            not isinstance(connections, dict)
            or connections.get("apiVersion") != 1
            or not isinstance(connections.get("providers"), list)
            or not connections["providers"]
        ):
            raise HTTPException(400, "Invalid DSH connection declaration")
        dsh = manifest.get("dsh")
        bundle = dsh.get("bundle") if isinstance(dsh, dict) else None
        patch = bundle.get("patch") if isinstance(bundle, dict) else None
        for path in (manifest.get("main"), patch):
            if (
                not isinstance(path, str)
                or "\\" in path
                or PurePosixPath(path).is_absolute()
                or ".." in PurePosixPath(path).parts
                or PurePosixPath(path).as_posix() not in names
                or path.endswith("/")
            ):
                raise HTTPException(
                    400, "DSH connection entry or bundle patch is missing"
                )
        if any(name in names for name in PLUGIN_MANIFEST_PATHS):
            raise HTTPException(
                400, "Use wework.codexPlugin for nested harness plugins"
            )

    def _read_json(self, archive: zipfile.ZipFile, path: str) -> Dict[str, Any]:
        try:
            with archive.open(path) as file:
                data = json.loads(file.read().decode("utf-8"))
        except KeyError as exc:
            raise HTTPException(status_code=400, detail=f"Missing {path}") from exc
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise HTTPException(
                status_code=400, detail=f"Invalid JSON in {path}"
            ) from exc
        if not isinstance(data, dict):
            raise HTTPException(status_code=400, detail=f"{path} must be a JSON object")
        return data

    def _read_root_manifests(
        self,
        archive: zipfile.ZipFile,
        root: str,
    ) -> dict[str, Dict[str, Any]]:
        names = set(archive.namelist())
        return {
            manifest_path: self._read_json(archive, f"{root}{manifest_path}")
            for manifest_path in PLUGIN_MANIFEST_PATHS
            if f"{root}{manifest_path}" in names
        }

    def _validate_manifest_names(
        self,
        manifests: dict[str, Dict[str, Any]],
    ) -> None:
        names = {
            manifest_path: str(manifest.get("name") or "").strip()
            for manifest_path, manifest in manifests.items()
        }
        for manifest_path, name in names.items():
            if not name:
                raise HTTPException(
                    status_code=400,
                    detail=f"{manifest_path} must include a non-empty name",
                )
        if len(set(names.values())) > 1:
            raise HTTPException(
                status_code=400,
                detail="Codex and Claude Code plugin manifest names must match",
            )

    @staticmethod
    def _convert_manifest(
        manifest: Dict[str, Any],
        target_manifest_path: str,
    ) -> Dict[str, Any]:
        fields = (
            CLAUDE_MANIFEST_FIELDS
            if target_manifest_path == CLAUDE_PLUGIN_MANIFEST_PATH
            else CODEX_MANIFEST_FIELDS
        )
        converted = {key: value for key, value in manifest.items() if key in fields}
        if target_manifest_path == CLAUDE_PLUGIN_MANIFEST_PATH:
            interface = manifest.get("interface")
            if isinstance(interface, dict):
                description = interface.get("shortDescription") or interface.get(
                    "longDescription"
                )
                if description and not converted.get("description"):
                    converted["description"] = description
        else:
            interface = {}
            if manifest.get("displayName"):
                interface["displayName"] = manifest["displayName"]
            if manifest.get("description"):
                interface["shortDescription"] = manifest["description"]
            if interface:
                converted["interface"] = interface
        return converted

    @staticmethod
    def _rewrite_manifests(
        archive: zipfile.ZipFile,
        root: str,
        codex_manifest: Dict[str, Any],
        claude_manifest: Dict[str, Any],
    ) -> bytes:
        manifests = {
            f"{root}{CODEX_PLUGIN_MANIFEST_PATH}": codex_manifest,
            f"{root}{CLAUDE_PLUGIN_MANIFEST_PATH}": claude_manifest,
        }
        written_manifests: set[str] = set()
        buffer = io.BytesIO()
        with zipfile.ZipFile(
            buffer,
            mode="w",
            compression=zipfile.ZIP_DEFLATED,
        ) as normalized:
            for member in archive.infolist():
                manifest = manifests.get(member.filename)
                if manifest is None:
                    normalized.writestr(member, archive.read(member))
                    continue
                normalized.writestr(
                    member,
                    PluginPackageParser._manifest_bytes(manifest),
                )
                written_manifests.add(member.filename)
            for path, manifest in manifests.items():
                if path in written_manifests:
                    continue
                info = zipfile.ZipInfo(path, date_time=(1980, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = 0o644 << 16
                info.compress_type = zipfile.ZIP_DEFLATED
                normalized.writestr(
                    info,
                    PluginPackageParser._manifest_bytes(manifest),
                )
        return buffer.getvalue()

    @staticmethod
    def _manifest_bytes(manifest: Dict[str, Any]) -> bytes:
        return json.dumps(
            manifest,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")

    def _parse_components(
        self,
        archive: zipfile.ZipFile,
        root: str,
        manifest: Dict[str, Any],
        workbench_manifest: Dict[str, Any] | None = None,
    ) -> InstalledPluginComponents:
        names = [name for name in archive.namelist() if not name.endswith("/")]
        return InstalledPluginComponents(
            skills=parse_plugin_skills(archive, root, manifest),
            commands=self._parse_markdown_files(root, names, "commands"),
            agents=self._parse_markdown_files(root, names, "agents"),
            hooks=self._parse_json_file_components(root, names, "hooks"),
            mcps=self._parse_mcps(archive, root, manifest),
            connectors=self._parse_connectors(manifest),
            lsps=self._parse_json_file_components(root, names, ".lsp.json"),
            monitors=self._parse_json_file_components(root, names, "monitors"),
            bins=self._parse_bin_files(root, names),
            settings=self._read_optional_json(archive, f"{root}settings.json"),
            workbench=self._parse_workbench_component(
                archive,
                root,
                workbench_manifest,
            ),
        )

    def _parse_workbench_component(
        self,
        archive: zipfile.ZipFile,
        root: str,
        manifest: Dict[str, Any] | None,
    ) -> WorkbenchPluginComponent | None:
        if manifest is None:
            return None
        if str(manifest.get("apiVersion") or "1") != "1":
            raise HTTPException(
                status_code=400,
                detail='.wework-plugin/plugin.json apiVersion must be "1"',
            )
        frontend = self._parse_workbench_frontend(
            archive, root, manifest.get("frontend")
        )
        desktop = self._parse_workbench_desktop(archive, root, manifest.get("desktop"))
        if frontend is None and desktop is None:
            raise HTTPException(
                status_code=400,
                detail=".wework-plugin/plugin.json must declare frontend or desktop",
            )
        required = bool(manifest.get("required", False))
        pinned_to_client_version = bool(manifest.get("pinnedToClientVersion", False))
        client_version = self._optional_string(manifest.get("clientVersion"))
        if required and not pinned_to_client_version:
            raise HTTPException(
                status_code=400,
                detail=(
                    ".wework-plugin/plugin.json required plugins must set "
                    "pinnedToClientVersion"
                ),
            )
        if pinned_to_client_version and client_version is None:
            raise HTTPException(
                status_code=400,
                detail=(
                    ".wework-plugin/plugin.json pinned plugins must declare "
                    "clientVersion"
                ),
            )
        return WorkbenchPluginComponent(
            apiVersion="1",
            required=required,
            pinnedToClientVersion=pinned_to_client_version,
            clientVersion=client_version,
            frontend=frontend,
            desktop=desktop,
        )

    def _parse_workbench_frontend(
        self,
        archive: zipfile.ZipFile,
        root: str,
        value: Any,
    ) -> WorkbenchFrontendModule | None:
        if value is None:
            return None
        if not isinstance(value, dict):
            raise HTTPException(
                status_code=400,
                detail=".wework-plugin/plugin.json frontend must be an object",
            )
        entry = self._workbench_package_path(value.get("entry"), "frontend.entry")
        self._require_archive_file(archive, root, entry, "frontend.entry")
        return WorkbenchFrontendModule(
            entry=entry,
            export=str(value.get("export") or "default").strip() or "default",
            sha256=self._workbench_sha256(value.get("sha256"), "frontend.sha256"),
        )

    def _parse_workbench_desktop(
        self,
        archive: zipfile.ZipFile,
        root: str,
        value: Any,
    ) -> WorkbenchDesktopSidecar | None:
        if value is None:
            return None
        if not isinstance(value, dict):
            raise HTTPException(
                status_code=400,
                detail=".wework-plugin/plugin.json desktop must be an object",
            )
        command = self._workbench_package_path(value.get("command"), "desktop.command")
        self._require_archive_file(archive, root, command, "desktop.command")
        raw_args = value.get("args") or []
        raw_capabilities = value.get("capabilities") or []
        if not isinstance(raw_args, list) or not all(
            isinstance(item, str) for item in raw_args
        ):
            raise HTTPException(
                status_code=400,
                detail=".wework-plugin/plugin.json desktop.args must be a string array",
            )
        if not isinstance(raw_capabilities, list) or not all(
            isinstance(item, str) for item in raw_capabilities
        ):
            raise HTTPException(
                status_code=400,
                detail=(
                    ".wework-plugin/plugin.json desktop.capabilities "
                    "must be a string array"
                ),
            )
        return WorkbenchDesktopSidecar(
            command=command,
            args=raw_args,
            sha256=self._workbench_sha256(value.get("sha256"), "desktop.sha256"),
            capabilities=[item.strip() for item in raw_capabilities if item.strip()],
        )

    @staticmethod
    def _workbench_package_path(value: Any, field: str) -> str:
        path = str(value or "").strip()
        normalized = PurePosixPath(path)
        if (
            not path
            or normalized.is_absolute()
            or ".." in normalized.parts
            or path.endswith("/")
        ):
            raise HTTPException(
                status_code=400,
                detail=(
                    f".wework-plugin/plugin.json {field} "
                    "must be a package-relative file"
                ),
            )
        return normalized.as_posix().removeprefix("./")

    @staticmethod
    def _workbench_sha256(value: Any, field: str) -> str:
        digest = str(value or "").strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise HTTPException(
                status_code=400,
                detail=(
                    f".wework-plugin/plugin.json {field} "
                    "must be a SHA-256 hex digest"
                ),
            )
        return digest

    @staticmethod
    def _require_archive_file(
        archive: zipfile.ZipFile,
        root: str,
        relative_path: str,
        field: str,
    ) -> None:
        if f"{root}{relative_path}" not in archive.namelist():
            raise HTTPException(
                status_code=400,
                detail=(
                    f".wework-plugin/plugin.json {field} " "points to a missing file"
                ),
            )

    def _display_name(self, manifest: Dict[str, Any], fallback: str) -> str:
        direct = str(manifest.get("displayName") or "").strip()
        if direct:
            return direct
        interface = manifest.get("interface")
        if isinstance(interface, dict):
            display_name = str(interface.get("displayName") or "").strip()
            if display_name:
                return display_name
        return fallback

    def _description(self, manifest: Dict[str, Any]) -> str:
        direct = str(manifest.get("description") or "").strip()
        if direct:
            return direct
        interface = manifest.get("interface")
        if isinstance(interface, dict):
            return str(
                interface.get("shortDescription")
                or interface.get("longDescription")
                or ""
            )
        return ""

    def _parse_interface(self, manifest: Dict[str, Any]) -> PluginInterface | None:
        raw = manifest.get("interface")
        if not isinstance(raw, dict):
            return None

        return PluginInterface(
            displayName=self._optional_string(raw.get("displayName")),
            shortDescription=self._optional_string(raw.get("shortDescription")),
            longDescription=self._optional_string(raw.get("longDescription")),
            developerName=self._optional_string(raw.get("developerName")),
            category=self._optional_string(raw.get("category")),
            capabilities=[
                str(item).strip()
                for item in raw.get("capabilities") or []
                if str(item).strip()
            ],
            websiteUrl=self._optional_string(
                raw.get("websiteUrl") or raw.get("websiteURL")
            ),
            privacyPolicyUrl=self._optional_string(
                raw.get("privacyPolicyUrl") or raw.get("privacyPolicyURL")
            ),
            termsOfServiceUrl=self._optional_string(
                raw.get("termsOfServiceUrl") or raw.get("termsOfServiceURL")
            ),
            defaultPrompt=self._default_prompts(raw.get("defaultPrompt")),
            brandColor=self._optional_string(raw.get("brandColor")),
            composerIcon=self._optional_string(raw.get("composerIcon")),
            logo=self._optional_string(raw.get("logo")),
            logoDark=self._optional_string(raw.get("logoDark")),
            screenshots=[
                str(item).strip()
                for item in raw.get("screenshots") or []
                if str(item).strip()
            ],
        )

    def _inline_interface_assets(
        self,
        archive: zipfile.ZipFile,
        root: str,
        interface: PluginInterface | None,
    ) -> PluginInterface | None:
        if interface is None:
            return None
        updates = {
            field: self._interface_asset_data_url(
                archive,
                root,
                getattr(interface, field),
            )
            for field in ("composerIcon", "logo", "logoDark")
        }
        return interface.model_copy(update=updates)

    def _interface_asset_data_url(
        self,
        archive: zipfile.ZipFile,
        root: str,
        value: str | None,
    ) -> str | None:
        if not value or re.match(r"^(?:data:|https?://|file://|/)", value, re.I):
            return value
        relative = PurePosixPath(value.removeprefix("./"))
        if relative.is_absolute() or ".." in relative.parts:
            return value
        media_type = INTERFACE_ASSET_MEDIA_TYPES.get(relative.suffix.lower())
        if media_type is None:
            return value
        member_name = f"{root}{relative.as_posix()}"
        try:
            member = archive.getinfo(member_name)
        except KeyError:
            return value
        if member.file_size > MAX_INLINE_INTERFACE_ASSET_BYTES:
            return value
        encoded = base64.b64encode(archive.read(member)).decode("ascii")
        return f"data:{media_type};base64,{encoded}"

    @staticmethod
    def _optional_string(value: Any) -> str | None:
        if value is None:
            return None
        normalized = str(value).strip()
        return normalized or None

    def _default_prompts(self, value: Any) -> list[str] | None:
        if isinstance(value, str):
            prompt = value.strip()
            return [prompt] if prompt else None
        if isinstance(value, list):
            prompts = [
                str(item).strip()
                for item in value
                if isinstance(item, str) and item.strip()
            ]
            return prompts[:3] or None
        return None

    def _parse_markdown_files(
        self, root: str, names: Iterable[str], folder: str
    ) -> list[PluginPathComponent]:
        prefix = f"{root}{folder}/"
        return [
            PluginPathComponent(name=PurePosixPath(name).stem, path=name[len(root) :])
            for name in sorted(names)
            if name.startswith(prefix) and name.endswith(".md")
        ]

    def _parse_json_file_components(
        self, root: str, names: Iterable[str], marker: str
    ) -> list[PluginPathComponent]:
        if marker.startswith("."):
            path = f"{root}{marker}"
            return (
                [PluginPathComponent(name=marker, path=marker)] if path in names else []
            )
        prefix = f"{root}{marker}/"
        return [
            PluginPathComponent(name=PurePosixPath(name).stem, path=name[len(root) :])
            for name in sorted(names)
            if name.startswith(prefix) and name.endswith(".json")
        ]

    def _parse_bin_files(
        self, root: str, names: Iterable[str]
    ) -> list[PluginPathComponent]:
        prefix = f"{root}bin/"
        return [
            PluginPathComponent(name=PurePosixPath(name).name, path=name[len(root) :])
            for name in sorted(names)
            if name.startswith(prefix)
        ]

    def _parse_mcps(
        self, archive: zipfile.ZipFile, root: str, manifest: Dict[str, Any]
    ) -> list[PluginMCPComponent]:
        raw = manifest.get("mcpServers")
        if isinstance(raw, dict):
            data = raw
        elif isinstance(raw, str) and raw.strip():
            data = self._read_optional_json(
                archive, self._join_root_path(root, raw.strip())
            )
        else:
            data = self._read_optional_json(archive, f"{root}.mcp.json")
        if not data:
            return []
        servers = self._mcp_server_map(data)
        if not isinstance(servers, dict):
            return []
        return [
            PluginMCPComponent(
                name=str(name),
                server=server if isinstance(server, dict) else {},
            )
            for name, server in sorted(servers.items())
        ]

    @staticmethod
    def _mcp_server_map(data: Dict[str, Any]) -> Dict[str, Any] | None:
        for wrapper in ("mcp_servers", "mcpServers"):
            if wrapper in data:
                servers = data[wrapper]
                return servers if isinstance(servers, dict) else None
        return data

    def _parse_connectors(
        self, manifest: Dict[str, Any]
    ) -> list[PluginConnectorComponent]:
        raw_connectors = manifest.get("connectors")
        if not isinstance(raw_connectors, list):
            return []
        connectors: list[PluginConnectorComponent] = []
        seen: set[str] = set()
        for item in raw_connectors:
            if not isinstance(item, dict):
                continue
            slug = str(item.get("slug") or "").strip()
            if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,99}", slug) or slug in seen:
                continue
            auth_policy = str(item.get("authPolicy") or "optional")
            if auth_policy not in {"on_install", "on_use", "optional"}:
                continue
            local_auth = self._parse_local_auth(item.get("localAuth"))
            account_auth = None
            if "accountAuth" in item:
                try:
                    account_auth = PluginAccountAuthDefinition.model_validate(
                        item["accountAuth"]
                    )
                except ValidationError:
                    raise HTTPException(
                        status_code=400, detail="Invalid plugin accountAuth declaration"
                    ) from None
            seen.add(slug)
            try:
                connectors.append(
                    PluginConnectorComponent(
                        slug=slug,
                        displayName=item.get("displayName"),
                        description=item.get("description"),
                        authorizationGroup=item.get("authorizationGroup"),
                        authPolicy=auth_policy,
                        localAuth=local_auth,
                        accountAuth=account_auth,
                    )
                )
            except ValidationError:
                raise HTTPException(
                    status_code=400, detail="Invalid plugin connector declaration"
                ) from None
        return connectors

    def _parse_local_auth(self, raw: Any) -> PluginLocalAuthDefinition | None:
        if not isinstance(raw, dict):
            return None
        kind = str(raw.get("kind") or "local_qr").strip()
        if kind not in {"local_qr", "browser_oauth"}:
            return None

        def command_list(value: Any) -> list[str]:
            if not isinstance(value, list):
                return []
            commands: list[str] = []
            for item in value:
                text = str(item or "").strip()
                if not text:
                    continue
                # Only allow relative plugin-root paths / simple CLI args.
                if (
                    text.startswith("/")
                    or text.startswith("~")
                    or ".." in PurePosixPath(text).parts
                    or re.search(r"^[A-Za-z]:[\\/]", text)
                ):
                    continue
                commands.append(text)
            return commands

        health = command_list(raw.get("health"))
        start = command_list(raw.get("start"))
        poll = command_list(raw.get("poll"))
        logout = command_list(raw.get("logout"))
        if not health or not start or (kind == "local_qr" and not poll):
            return None
        tool = self._parse_local_auth_tool(raw.get("tool"))
        if raw.get("tool") is not None and tool is None:
            return None
        poll_interval = raw.get("pollIntervalSeconds", 2)
        try:
            poll_interval_seconds = max(1, min(int(poll_interval), 30))
        except (TypeError, ValueError):
            poll_interval_seconds = 2
        default_timeout = 300 if kind == "browser_oauth" else 45
        try:
            timeout_seconds = max(
                15, min(int(raw.get("timeoutSeconds", default_timeout)), 600)
            )
        except (TypeError, ValueError):
            timeout_seconds = default_timeout
        ok_values = [
            str(item).strip()
            for item in (raw.get("okValues") or ["ok"])
            if str(item).strip()
        ] or ["ok"]
        logout_on_uninstall = raw.get("logoutOnUninstall")
        if not isinstance(logout_on_uninstall, bool):
            logout_on_uninstall = kind == "local_qr"
        try:
            return PluginLocalAuthDefinition(
                kind=kind,
                health=health,
                start=start,
                poll=poll,
                logout=logout,
                tool=tool,
                qrField=str(raw.get("qrField") or "qr_path").strip() or "qr_path",
                statusField=str(raw.get("statusField") or "status").strip() or "status",
                okValues=ok_values,
                pollIntervalSeconds=poll_interval_seconds,
                timeoutSeconds=timeout_seconds,
                logoutOnUninstall=logout_on_uninstall,
                managedRecovery=raw.get("managedRecovery"),
            )
        except ValidationError:
            raise HTTPException(
                status_code=400,
                detail="Invalid plugin local authentication declaration",
            ) from None

    def _parse_local_auth_tool(self, raw: Any) -> PluginLocalAuthToolDefinition | None:
        if not isinstance(raw, dict):
            return None
        tool_id = str(raw.get("id") or "").strip()
        source = str(raw.get("source") or "").strip()
        version = str(raw.get("version") or "").strip() or None
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", tool_id):
            return None
        if source not in {"bundled", "managed"}:
            return None
        if source == "bundled":
            return PluginLocalAuthToolDefinition(id=tool_id, source=source)
        if not version or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", version):
            return None
        raw_artifacts = raw.get("artifacts")
        if not isinstance(raw_artifacts, dict) or not raw_artifacts:
            return None
        artifacts: dict[str, PluginLocalAuthArtifactDefinition] = {}
        for target, artifact in raw_artifacts.items():
            parsed = self._parse_local_auth_artifact(target, artifact)
            if parsed is None:
                return None
            artifacts[str(target)] = parsed
        return PluginLocalAuthToolDefinition(
            id=tool_id,
            source=source,
            version=version,
            artifacts=artifacts,
        )

    def _parse_local_auth_artifact(
        self, target: Any, raw: Any
    ) -> PluginLocalAuthArtifactDefinition | None:
        if not isinstance(target, str) or not re.fullmatch(
            r"(?:darwin|linux|windows)-(?:x64|arm64)", target
        ):
            return None
        if not isinstance(raw, dict):
            return None
        url = str(raw.get("url") or "").strip()
        sha256 = str(raw.get("sha256") or "").strip().lower()
        archive = str(raw.get("archive") or "").strip()
        binary_path = str(raw.get("binaryPath") or "").strip()
        if not url.startswith("https://") or not re.fullmatch(r"[a-f0-9]{64}", sha256):
            return None
        if archive not in {"tar_gz", "zip"}:
            return None
        binary_parts = PurePosixPath(binary_path).parts
        if (
            not binary_path
            or binary_path.startswith(("/", "~"))
            or "\\" in binary_path
            or ".." in binary_parts
            or re.search(r"^[A-Za-z]:[\\/]", binary_path)
        ):
            return None
        return PluginLocalAuthArtifactDefinition(
            url=url,
            sha256=sha256,
            archive=archive,
            binaryPath=binary_path,
        )

    def _join_root_path(self, root: str, path: str) -> str:
        normalized = path[2:] if path.startswith("./") else path
        return f"{root}{normalized}"

    def _read_optional_json(
        self, archive: zipfile.ZipFile, path: str
    ) -> Dict[str, Any] | None:
        try:
            return self._read_json(archive, path)
        except HTTPException as exc:
            if exc.status_code == 400 and str(exc.detail).startswith("Missing"):
                return None
            raise


plugin_package_parser = PluginPackageParser()
