from fastapi import APIRouter

from app.api.endpoints.admin import public_retrievers, system_config

router = APIRouter()
router.include_router(public_retrievers.router, tags=["admin-public-retrievers"])
router.include_router(system_config.router, tags=["admin-system-config"])
