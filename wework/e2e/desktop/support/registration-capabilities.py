"""Seed real downloadable Skills and MCP installations in isolated E2E MySQL."""

import hashlib
import io
import json
import os
from zipfile import ZipFile

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url


def insert_kind(db, *, kind, name, payload):
    return db.execute(
        text(
            """
        INSERT INTO kinds (user_id,kind,namespace,name,json,is_active,created_at,updated_at)
        VALUES (1,:kind,'default',:name,:payload,1,NOW(),NOW())
    """
        ),
        dict(kind=kind, name=name, payload=json.dumps(payload)),
    ).lastrowid


def main() -> None:
    url = make_url(os.environ["WEWORK_E2E_DATABASE_URL"])
    if url.host != "127.0.0.1" or not (url.database or "").startswith("wework_e2e_"):
        raise ValueError("Capability fixtures require isolated E2E MySQL")
    generation = os.environ["WEWORK_E2E_CAPABILITY_GENERATION"]
    if generation not in {"old", "new"}:
        raise ValueError("Unknown capability generation")
    name = f"registration-coordination-{generation}"
    archive = io.BytesIO()
    with ZipFile(archive, "w") as package:
        package.writestr(
            f"{name}/SKILL.md",
            f"---\nname: {name}\ndescription: Real reconnect regression\n---\n\n{name}\n",
        )
    content = archive.getvalue()
    digest = hashlib.sha256(content).hexdigest()
    engine = create_engine(url)
    try:
        with engine.begin() as db:
            skill = insert_kind(
                db,
                kind="Skill",
                name=name,
                payload={
                    "metadata": {"name": name, "namespace": "default"},
                    "spec": {"description": name},
                    "status": {"fileHash": digest},
                },
            )
            db.execute(
                text(
                    """
                INSERT INTO skill_binaries (kind_id,binary_data,file_size,file_hash,type,file_name,created_at)
                VALUES (:id,:content,:size,:digest,'','',NOW())
            """
                ),
                dict(id=skill, content=content, size=len(content), digest=digest),
            )
            installed_skill = insert_kind(
                db,
                kind="InstalledSkill",
                name=name,
                payload={
                    "spec": {
                        "skillRef": {
                            "kind": "Skill",
                            "name": name,
                            "namespace": "default",
                            "user_id": 1,
                        },
                        "source": {
                            "type": "system",
                            "providerKey": "builtin",
                            "skillKey": name,
                        },
                        "enabled": True,
                        "installState": "installed",
                    }
                },
            )
            mcp = insert_kind(
                db,
                kind="InstalledMCP",
                name=name,
                payload={
                    "spec": {
                        "source": {"type": "custom", "serverKey": name},
                        "server": {
                            "type": "stdio",
                            "command": "node",
                            "args": ["--version"],
                        },
                        "enabled": True,
                        "installState": "installed",
                    }
                },
            )
            result = {
                "name": name,
                "skillId": skill,
                "installedSkillId": installed_skill,
                "mcpId": mcp,
            }
        print(json.dumps(result))
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
