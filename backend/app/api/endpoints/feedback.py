# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Wework feedback endpoint."""

import json

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.config import settings
from app.core.rate_limit import get_limiter
from app.core.security import get_current_user_optional
from app.models.user import User
from app.schemas.feedback import FeedbackCreate, FeedbackResponse
from app.services.feedback_service import feedback_service

router = APIRouter()
limiter = get_limiter()


def _feedback_user(
    request: Request,
    preview: bool = False,
    current_user: User | None = Depends(get_current_user_optional),
) -> User | None:
    if "authorization" in request.headers and current_user is None:
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED, "Invalid feedback credentials"
        )
    host = request.client.host if request.client else "unknown"
    # FastAPI resolves the same boolean for the limiter and the operation.
    request.state.feedback_key = f"{'preview' if preview else 'submit'}:{host}"
    return current_user


def _feedback_key(request: Request) -> str:
    return request.state.feedback_key


def _feedback_limit(key: str) -> str:
    return (
        "60/minute"
        if key.startswith("preview:")
        else settings.WEWORK_FEEDBACK_RATE_LIMIT
    )


# @router.post(
#     "",
#     response_model=FeedbackResponse,
#     response_model_exclude_none=True,
#     status_code=status.HTTP_201_CREATED,
# )
@limiter.limit(_feedback_limit, key_func=_feedback_key)
def submit_feedback(
    request: Request,
    preview: bool = False,
    report_id: str = Form("", max_length=64),
    receipt_token: str | None = Form(None, pattern=r"^[a-f0-9]{64}$"),
    title: str = Form(""),
    description: str = Form(""),
    context: str = Form("{}"),
    bundle: UploadFile | None = File(None),
    expected_project_id: str | None = Form(None),
    db: Session = Depends(get_db),
    current_user: User | None = Depends(_feedback_user),
) -> FeedbackResponse | Response:
    if preview:
        return JSONResponse(
            feedback_service.destination(
                db, current_user, expected_project_id, report_id, receipt_token
            )
        )
    if bundle is None and expected_project_id is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "bundle is required")
    try:
        parsed_context = json.loads(context)
        values = FeedbackCreate(
            report_id=report_id,
            title=title,
            description=description,
            context=parsed_context,
        )
    except (json.JSONDecodeError, ValidationError) as error:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(error)) from error
    if not isinstance(parsed_context, dict):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "context must be an object"
        )
    return feedback_service.submit(
        db,
        values,
        bundle,
        expected_project_id,
        reporter=current_user,
        receipt_token=receipt_token,
    )
