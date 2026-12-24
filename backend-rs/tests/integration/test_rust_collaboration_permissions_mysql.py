"""Check Rust collaboration SQL against the explicit access matrix on MySQL."""

import json
from itertools import product
from pathlib import Path

import sqlalchemy as sa
from pymysql.constants import FLAG

ROOT = Path(__file__).resolve().parents[2]
SQL_DIR = ROOT / "project-coordination/src/cloud_projects"
SQL = (SQL_DIR / "collaboration_access.sql").read_text()


def _install_schema(db):
    schema = json.loads((ROOT / "migrations/schema.json").read_text())
    ddl = {table["table"]: table["statements"] for table in schema["tables"]}
    # Include the foreign-key parents of loop_items before installing it.
    for table in (
        "users",
        "kinds",
        "resource_members",
        "projects",
        "tasks",
        "loop_items",
    ):
        for statement in ddl[table]:
            db.exec_driver_sql(statement)


def test_cp01_cp02_cp03_cp04_cp05_cp06_cp07_cp13_cp17_cp18_cp19_rust_catalog_mysql_policy(
    mysql_url,
):
    engine = sa.create_engine(mysql_url)
    try:
        with engine.begin() as db:
            _install_schema(db)
            execute = db.exec_driver_sql
            owner, member, space, device = 1, 2, 10, 11
            execute(
                "INSERT INTO users (id,user_name,password_hash,is_active,`role`,auth_source,preferences) "
                "VALUES (%s,%s,'unused',1,'user','local','{}')",
                [(owner, "space-owner"), (member, "project-guest")],
            )
            expected_public_id = "parent-public"
            execute(
                "INSERT INTO kinds (id,user_id,kind,name,namespace,is_active,json) "
                "VALUES (%s,%s,'CollaborationWorkspace','Parent','default',1,%s)",
                (
                    space,
                    owner,
                    json.dumps({"metadata": {"publicId": expected_public_id}}),
                ),
            )
            execute(
                "INSERT INTO loop_items (id,resource_type,name,project_key,public_id,created_by_user_id,"
                "description,status,metadata,created_at,updated_at) "
                "VALUES ('1001','project','Visible project','CP','project-public',%s,'','active',%s,NOW(),NOW())",
                (member, json.dumps({"membership_mode": "inherit"})),
            )

            def grant(kind, resource_id, entity_type, entity_id, role):
                return execute(
                    "INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,"
                    "`role`,status,requested_at,created_at,updated_at) "
                    "VALUES (%s,%s,%s,%s,%s,'approved',NOW(),NOW(),NOW())",
                    (kind, resource_id, entity_type, str(entity_id), role),
                ).lastrowid

            def set_mode(mode):
                execute(
                    "UPDATE loop_items SET metadata=%s WHERE id='1001'",
                    (json.dumps({"membership_mode": mode}),),
                )

            parent = grant("CloudProject", 1001, "workspace", space, "Owner")

            def priorities(user_id):
                query = SQL.format(
                    columns="loop_items.id AS project_id",
                    user_id=int(user_id),
                    parent_filter="",
                    membership_filter="",
                    candidate_filter="",
                    project_filter="",
                    workspace_filter="",
                )
                result = db.execute(sa.text(query))
                # PyMySQL also decodes binary JSON expressions to Python str.
                # Rust's driver requires a text column on the wire, so values
                # alone do not protect the HTTP catalog from decode failures.
                fields = result.cursor._result.fields
                public_id_field = next(
                    field for field in fields if field.name == "workspace_public_id"
                )
                assert (
                    not public_id_field.flags & FLAG.BINARY
                ), "Parent public ID must be SQL text for Rust decoding"
                rows = result.all()
                assert all(
                    row.workspace_public_id == expected_public_id for row in rows
                )
                # Point lookups decode the same parent and permission-source
                # columns as lists; compare real MySQL rows, including denied
                # and absent projects, for every authorization case below.
                for project_id in ("1001", "9999"):
                    point_query = SQL.format(
                        columns="loop_items.id AS project_id",
                        user_id=int(user_id),
                        parent_filter="",
                        membership_filter="",
                        candidate_filter="",
                        project_filter=f"AND loop_items.id = '{project_id}'",
                        workspace_filter="",
                    )
                    point_rows = db.execute(sa.text(point_query)).all()
                    expected_point_rows = [
                        dict(row._mapping)
                        for row in rows
                        if str(row.project_id) == project_id
                    ]
                    assert [
                        dict(row._mapping) for row in point_rows
                    ] == expected_point_rows
                    bounded_query = SQL.format(
                        columns="loop_items.id AS project_id",
                        user_id=int(user_id),
                        parent_filter=f" AND resource_id IN ({int(project_id)})",
                        membership_filter=(
                            f"AND ((resource_type='CloudProject' AND resource_id IN ({int(project_id)})) "
                            "OR (resource_type='Workspace' AND resource_id IN (SELECT workspace_id FROM parents)))"
                        ),
                        candidate_filter=f" AND loop_items.id IN ('{project_id}')",
                        project_filter="",
                        workspace_filter="",
                    )
                    bounded_rows = db.execute(sa.text(bounded_query)).all()
                    assert [
                        dict(row._mapping) for row in bounded_rows
                    ] == expected_point_rows
                actual = {str(row.project_id): row.anon_1_priority for row in rows}
                return actual

            # A historical creator is not an administrator or even a member.
            assert priorities(member) == {}
            # Space ownership supplies project governance without a member row.
            assert priorities(owner) == {"1001": 1}
            # A creator's explicit administration is Maintainer, never Owner.
            direct_admin = grant("CloudProject", 1001, "user", member, "Maintainer")
            assert priorities(member) == {"1001": 1}
            execute("DELETE FROM resource_members WHERE id=%s", (direct_admin,))
            # Transferring actual ownership moves inherited project authority;
            # historical creator identity cannot preserve or elevate access.
            execute("UPDATE kinds SET user_id=%s WHERE id=%s", (member, space))
            assert priorities(owner) == {}
            assert priorities(member) == {"1001": 1}
            execute("UPDATE kinds SET user_id=%s WHERE id=%s", (owner, space))
            assert priorities(owner) == {"1001": 1}
            assert priorities(member) == {}
            # A direct grant cannot downgrade the space owner's governance.
            owner_override = grant("CloudProject", 1001, "user", owner, "Viewer")
            assert priorities(owner) == {"1001": 1}
            execute("DELETE FROM resource_members WHERE id=%s", (owner_override,))
            for metadata in ({"publicId": "空间-public"}, {"publicId": None}, {}):
                expected_public_id = metadata.get("publicId")
                execute(
                    "UPDATE kinds SET json=%s WHERE id=%s",
                    (json.dumps({"metadata": metadata}), space),
                )
                assert priorities(owner) == {"1001": 1}
            expected_public_id = "parent-public"
            execute(
                "UPDATE kinds SET json=%s WHERE id=%s",
                (json.dumps({"metadata": {"publicId": expected_public_id}}), space),
            )
            # CP17: revoked workspace and direct grants confer no residual access.
            inherited = grant("Workspace", space, "user", member, "Developer")
            direct = grant("CloudProject", 1001, "user", member, "Maintainer")
            assert priorities(member) == {"1001": 1}
            execute(
                "UPDATE resource_members SET status='revoked' WHERE id IN (%s,%s)",
                (inherited, direct),
            )
            assert priorities(member) == {}
            for mode, space_role, direct_role in product(
                ("inherit", "restricted"),
                (None, "Owner", "Maintainer", "Developer", "Reporter", "Viewer"),
                (None, "Viewer", "Developer", "Maintainer"),
            ):
                execute(
                    "DELETE FROM resource_members WHERE entity_type='user' AND entity_id=%s",
                    (str(member),),
                )
                set_mode(mode)
                if space_role:
                    grant("Workspace", space, "user", member, space_role)
                if direct_role:
                    grant("CloudProject", 1001, "user", member, direct_role)
                actual = priorities(member)
                role_priorities = {
                    "Owner": 1,
                    "Maintainer": 1,
                    "Developer": 2,
                    "Reporter": 4,
                    "Viewer": 4,
                }
                if space_role in {"Owner", "Maintainer"}:
                    expected = 1
                elif direct_role:
                    expected = role_priorities[direct_role]
                elif mode == "inherit" and space_role:
                    expected = role_priorities[space_role]
                else:
                    expected = None
                assert actual == ({} if expected is None else {"1001": expected})
                if (
                    mode == "restricted"
                    and space_role == "Developer"
                    and not direct_role
                ):
                    assert actual == {}
                if not space_role and direct_role == "Developer":
                    assert actual == {"1001": 2}

            execute("DELETE FROM resource_members WHERE entity_type='user'")
            set_mode("inherit")
            inherited = grant("Workspace", space, "user", member, "Developer")
            override = grant("CloudProject", 1001, "user", member, "Viewer")
            assert priorities(member) == {"1001": 4}
            for invalid_status in ("pending", "rejected", "revoked"):
                execute(
                    "UPDATE resource_members SET `status`=%s WHERE id=%s",
                    (invalid_status, override),
                )
                assert priorities(member) == {"1001": 2}
            execute(
                "UPDATE resource_members SET `status`=%s WHERE id=%s",
                ("approved", override),
            )
            execute(
                "UPDATE resource_members SET `role`=%s WHERE id=%s",
                ("invalid", override),
            )
            assert priorities(member) == {"1001": 2}
            execute(
                "UPDATE resource_members SET `role`=%s WHERE id=%s",
                ("Viewer", override),
            )
            assert priorities(member) == {"1001": 4}
            execute("DELETE FROM resource_members WHERE id=%s", (override,))
            assert priorities(member) == {"1001": 2}
            execute("DELETE FROM resource_members WHERE id=%s", (inherited,))
            public = grant(
                "CloudProject", 1001, "authenticated_users", "*", "Developer"
            )
            assert priorities(member) == {"1001": 4}
            execute(
                "UPDATE resource_members SET `status`=%s WHERE id=%s",
                ("revoked", public),
            )
            assert priorities(member) == {}
            grant("CloudProject", 1001, "user", member, "Developer")
            assert priorities(member) == {"1001": 2}
            execute("UPDATE kinds SET is_active=%s WHERE id=%s", (False, space))
            assert priorities(member) == {}
            execute("UPDATE kinds SET is_active=%s WHERE id=%s", (True, space))
            execute("UPDATE users SET is_active=%s WHERE id=%s", (False, member))
            assert priorities(member) == {}
            execute("UPDATE users SET is_active=%s WHERE id=%s", (True, member))
            ambiguous = grant("CloudProject", 1001, "workspace", space + 1000, "Owner")
            assert priorities(member) == {}
            execute("DELETE FROM resource_members WHERE id=%s", (ambiguous,))
            execute(
                "UPDATE resource_members SET `status`=%s WHERE id=%s",
                ("revoked", parent),
            )
            assert priorities(member) == {}

            execute(
                "INSERT INTO kinds (id,user_id,kind,name,namespace,is_active,json) "
                "VALUES (%s,%s,'Device','runner','default',1,%s)",
                (device, owner, json.dumps({"spec": {}})),
            )
            grant("Device", device, "workspace", space, "Developer")
            project_grant = grant("Device", device, "project", "1001", "Developer")
            execute(
                "UPDATE resource_members SET `status`=%s WHERE id=%s",
                ("revoked", project_grant),
            )
            grant("Device", device, "project", "2000", "Developer")
            execute(
                "INSERT INTO loop_items (id,resource_type,cloud_project_id,name,created_by_user_id,"
                "device_id,status,description,metadata,created_at,updated_at) "
                "VALUES ('agent','chat_agent','1001','Legacy installation',%s,'runner','active','','{}',NOW(),NOW())",
                (owner,),
            )
            grants_sql = (
                (SQL_DIR / "environment_grants.sql").read_text().replace("?", "%s")
            )
            rows = execute(grants_sql, (str(space), "1001")).mappings().all()
            assert {(r["entity_type"], r["status"]) for r in rows} == {
                ("workspace", "approved"),
                ("project", "revoked"),
            }
            agents_sql = (
                (SQL_DIR / "legacy_environment_agents.sql")
                .read_text()
                .replace("?", "%s")
            )
            assert execute(agents_sql, ("1001",)).one().device_id == "runner"
            execute("UPDATE loop_items SET status='archived' WHERE id='agent'")
            assert execute(agents_sql, ("1001",)).all() == []
    finally:
        engine.dispose()
