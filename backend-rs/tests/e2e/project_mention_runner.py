"""Arrange an assigned robot with unavailable runners for mention regression."""

import argparse
import json
import os

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection


def seed_agent(db: Connection, params: dict) -> None:
    # Seed an unavailable model and its four project-local definitions together.
    # Public creation validates model availability.
    policy = {"mode": "project_pool"}
    model = {
        "mode": "fixed",
        "model": {
            "runtime": "codex",
            "provider": "openai",
            "model_id": "unavailable-mention-model",
        },
    }
    ref = {"namespace": params["namespace"], "name": params["name"]}
    specs = {
        "Ghost": {"systemPrompt": "", "plugins": [], "mcpServers": {}, "skills": []},
        "Shell": {"shellType": "Codex"},
        "Bot": {
            "ghostRef": ref,
            "shellRef": ref,
            "execution_policy": policy,
            "model_policy": model,
        },
        "Team": {"members": [{"botRef": ref}], "collaborationModel": "solo"},
    }
    metadata = {"runtime": "codex", "execution_policy": policy, "model_policy": model}
    for kind, spec in specs.items():
        definition = {
            "apiVersion": "agent.wecode.io/v1",
            "kind": kind,
            "metadata": {
                **ref,
                "displayName": "Unavailable mention runner",
                "migrationSource": params["agent"],
            },
            "spec": spec,
        }
        result = db.execute(
            text(
                """
            INSERT INTO kinds (user_id, namespace, name, kind, json, is_active,created_at,updated_at)
            VALUES (:owner,:namespace,:name,:kind,:definition,1,NOW(),NOW())
        """
            ),
            {**params, "kind": kind, "definition": json.dumps(definition)},
        )
        if kind == "Team":
            metadata["teamRef"] = result.lastrowid
    db.execute(
        text(
            """
        INSERT INTO loop_items (id,resource_type,cloud_project_id,name,description,status,created_by_user_id,metadata,created_at,updated_at)
        VALUES (:agent,'chat_agent',:project,'Unavailable mention runner','','active',:owner,:metadata,NOW(),NOW())
    """
        ),
        {**params, "metadata": json.dumps(metadata)},
    )
    db.execute(
        text("UPDATE loop_items SET assignee_agent_id=:agent WHERE id=:id"), params
    )


def manage_runner(db: Connection, item_id: str, action: str) -> None:
    item = db.execute(
        text(
            """
        SELECT cloud_project_id,created_by_user_id,assignee_agent_id FROM loop_items
        WHERE id=:id AND resource_type='task' FOR UPDATE
    """
        ),
        {"id": item_id},
    ).one()
    agent_id = f"mention-e2e-{item_id}"
    params = {
        "id": item_id,
        "agent": agent_id,
        "project": item.cloud_project_id,
        "owner": item.created_by_user_id,
        "namespace": f"projects/{item.cloud_project_id}",
        "name": f"agent-{agent_id}",
    }
    agent = db.execute(
        text(
            "SELECT cloud_project_id FROM loop_items WHERE id=:agent AND resource_type='chat_agent'"
        ),
        params,
    ).one_or_none()
    if action == "seed":
        if agent or item.assignee_agent_id:
            raise ValueError("Expected an unassigned mention E2E Issue")
        seed_agent(db, params)
        return
    if not agent or agent.cloud_project_id != item.cloud_project_id:
        raise ValueError("Expected the seeded mention E2E robot")
    if action == "cleanup":
        db.execute(
            text(
                "UPDATE loop_items SET assignee_agent_id='' WHERE id=:id AND assignee_agent_id=:agent"
            ),
            params,
        )
        db.execute(
            text(
                "DELETE FROM loop_items WHERE id=:agent AND cloud_project_id=:project"
            ),
            params,
        )
        db.execute(
            text(
                """DELETE FROM kinds WHERE namespace=:namespace AND name=:name AND user_id=:owner
                           AND json->>'$.metadata.migrationSource'=:agent"""
            ),
            params,
        )
        return
    if item.assignee_agent_id != agent_id:
        raise ValueError("Mention changed the Issue assignee")
    executions = db.execute(
        text("SELECT agent_id,status FROM loop_item_executions WHERE loop_item_id=:id"),
        params,
    ).all()
    messages = db.execute(
        text("SELECT sender_type,status FROM project_chat_messages WHERE task_id=:id"),
        params,
    ).all()
    responses = [m.status for m in messages if m.sender_type == "agent"]
    if action == "check":
        if executions or responses:
            raise ValueError("Member mention created an execution or AI response")
    elif action == "check-agent":
        if executions != [(agent_id, "failed")]:
            raise ValueError("Unavailable agent must have one failed execution")
        if [m.status for m in messages if m.sender_type == "user"] != ["completed"]:
            raise ValueError("Agent mention must preserve the saved comment")
        if responses != ["failed"]:
            raise ValueError("Execution failure must be projected to one AI activity")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["seed", "check", "check-agent", "cleanup"])
    parser.add_argument("item_id")
    args = parser.parse_args()
    if not os.environ.get("DATABASE_URL"):
        parser.error("DATABASE_URL must explicitly select the running E2E database")
    with create_engine(os.environ["DATABASE_URL"]).begin() as db:
        manage_runner(db, args.item_id, args.action)
