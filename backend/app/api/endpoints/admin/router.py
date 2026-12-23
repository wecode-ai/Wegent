# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin router that aggregates all admin sub-routers."""

from fastapi import APIRouter

from app.api.endpoints.admin import (
    connector_apps,
    device_monitor,
    im_channels,
    marketplace,
    oauth_clients,
    plugin_publications,
    plugins,
    public_bots,
    public_models,
    public_retrievers,
    public_shells,
    public_teams,
    system_config,
    templates,
    token_issuers,
    users,
)

router = APIRouter()

# Include all sub-routers
router.include_router(users.router, tags=["admin-users"])
router.include_router(public_models.router, tags=["admin-public-models"])
router.include_router(public_teams.router, tags=["admin-public-teams"])
router.include_router(public_bots.router, tags=["admin-public-bots"])
router.include_router(public_shells.router, tags=["admin-public-shells"])
router.include_router(public_retrievers.router, tags=["admin-public-retrievers"])
router.include_router(system_config.router, tags=["admin-system-config"])
router.include_router(connector_apps.router, tags=["admin-connector-apps"])
router.include_router(token_issuers.router, tags=["admin-token-issuers"])
router.include_router(oauth_clients.router, tags=["admin-oauth-clients"])
router.include_router(marketplace.router, tags=["admin-marketplace"])
router.include_router(im_channels.router, tags=["admin-im-channels"])
router.include_router(device_monitor.router, tags=["admin-device-monitor"])
router.include_router(templates.router, tags=["admin-templates"])
router.include_router(plugins.router, tags=["admin-plugins"])
router.include_router(plugin_publications.router, tags=["admin-plugin-publications"])
