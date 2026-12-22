# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Create a feedback board in the desktop checkpoint's isolated database."""

import sys
import uuid

from tests.utils.collaboration import authorize_project

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.delivery import CloudProject


def seed(owner_id: int) -> None:
    public_id = str(uuid.uuid4())
    project = CloudProject(
        id=settings.WEWORK_FEEDBACK_PROJECT_ID,
        public_id=public_id,
        project_key="FEEDBACK",
        name="Desktop feedback",
        description="",
        created_by_user_id=owner_id,
        storage_prefix=f"projects/{public_id}",
    )
    with SessionLocal() as db:
        authorize_project(db, project)
        db.commit()


if __name__ == "__main__":
    seed(int(sys.argv[1]))
