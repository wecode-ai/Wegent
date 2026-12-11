# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.models.kind import Kind
from app.schemas.bot import BotCreate
from app.schemas.kind import SkillRefMeta
from app.services.adapters.bot_kinds import BotKindsService
from tests.services.test_skill_binding_service import _create_skill


def bot_create(**overrides):
    return BotCreate(
        name="test-bot",
        shell_name="Codex",
        agent_config={},
        **overrides,
    )


def test_create_capability_mode_defaults_to_follow_device_without_capabilities():
    assert (
        BotKindsService._resolve_create_capability_mode(bot_create()) == "follow_device"
    )


def test_create_capability_mode_preserves_legacy_explicit_capabilities():
    assert (
        BotKindsService._resolve_create_capability_mode(
            bot_create(skills=["interactive"])
        )
        == "manual"
    )


def test_create_capability_mode_is_manual_when_inheriting_base_capabilities():
    assert (
        BotKindsService._resolve_create_capability_mode(
            bot_create(inherit_base_capabilities=True)
        )
        == "manual"
    )


@pytest.mark.parametrize("is_active", [True, False])
def test_resolve_default_base_ghost_ref_locks_the_referenced_ghost(mocker, is_active):
    query = mocker.Mock()
    query.filter.return_value = query
    query.first.side_effect = [
        SimpleNamespace(json={"kind": "Team"}),
        SimpleNamespace(json={"kind": "Bot"}),
    ]
    db = mocker.Mock()
    db.query.return_value = query
    mocker.patch(
        "app.services.adapters.bot_kinds.Team.model_validate",
        return_value=SimpleNamespace(
            spec=SimpleNamespace(
                members=[
                    SimpleNamespace(
                        role="leader",
                        botRef=SimpleNamespace(
                            name="chat-bot",
                            namespace="default",
                        ),
                    )
                ]
            )
        ),
    )
    mocker.patch(
        "app.services.adapters.bot_kinds.Bot.model_validate",
        return_value=SimpleNamespace(
            spec=SimpleNamespace(
                ghostRef=SimpleNamespace(
                    name="chat-ghost",
                    namespace="default",
                )
            )
        ),
    )

    lock = mocker.patch(
        "app.services.adapters.bot_kinds.lock_public_ghost",
        return_value=SimpleNamespace(
            name="chat-ghost", namespace="default", is_active=is_active
        ),
    )

    if is_active:
        assert BotKindsService.resolve_default_base_ghost_ref(db) == {
            "name": "chat-ghost",
            "namespace": "default",
            "user_id": 0,
        }
    else:
        with pytest.raises(
            HTTPException, match="Default chat agent Ghost is unavailable"
        ):
            BotKindsService.resolve_default_base_ghost_ref(db)
    assert query.first.call_count == 2
    lock.assert_called_once_with(db, "chat-ghost", "default")


def test_create_capability_mode_respects_explicit_follow_device():
    assert (
        BotKindsService._resolve_create_capability_mode(
            bot_create(
                capability_mode="follow_device",
                skills=["interactive"],
            )
        )
        == "follow_device"
    )


def test_get_skill_refs_handles_duplicate_group_skill_names_without_crash(mocker):
    service = BotKindsService(Kind)

    query = mocker.Mock()
    query.filter.return_value = query
    query.all.side_effect = [
        [],
        [
            SimpleNamespace(
                name="dup-skill",
                id=101,
                namespace="group-a",
                user_id=8,
                json={},
            ),
            SimpleNamespace(
                name="dup-skill",
                id=202,
                namespace="group-a",
                user_id=9,
                json={},
            ),
        ],
        [],
    ]

    db = mocker.Mock()
    db.query.return_value = query

    refs = service._get_skill_refs(
        db=db,
        skill_names=["dup-skill"],
        user_id=7,
        namespace="group-a",
    )

    assert "dup-skill" in refs
    assert refs["dup-skill"].namespace == "group-a"


def test_get_skill_refs_includes_skill_content_hash(mocker):
    service = BotKindsService(Kind)

    query = mocker.Mock()
    query.filter.return_value = query
    query.all.side_effect = [
        [
            SimpleNamespace(
                name="test-skill",
                id=259904,
                namespace="default",
                user_id=7,
                json={"status": {"fileHash": "abc123"}},
            )
        ],
    ]

    db = mocker.Mock()
    db.query.return_value = query

    refs = service._get_skill_refs(
        db=db,
        skill_names=["test-skill"],
        user_id=7,
        namespace="default",
    )

    assert refs["test-skill"].content_hash == "sha256:abc123"


def test_resolve_skill_refs_accepts_user_default_binding(
    mocker, test_db, test_user, test_admin_user
):
    service = BotKindsService(Kind)
    skill = _create_skill(test_db, user_id=test_admin_user.id, name="h52wbox-cloud")
    mocker.patch(
        "app.services.adapters.bot_kinds.skill_binding_service.list_user_default_skill_ids",
        return_value={skill.id},
    )
    fallback = mocker.patch.object(service, "_get_skill_refs")

    refs = service._resolve_skill_refs(
        db=test_db,
        skill_names=["h52wbox-cloud"],
        user_id=test_user.id,
        namespace="default",
        provided_refs={
            "h52wbox-cloud": SkillRefMeta(
                skill_id=skill.id,
                namespace="default",
                is_public=False,
            )
        },
    )

    assert refs["h52wbox-cloud"].skill_id == skill.id
    fallback.assert_not_called()


def test_resolve_skill_refs_rejects_group_only_skill_for_personal_bot(
    mocker, test_db, test_user, test_admin_user
):
    service = BotKindsService(Kind)
    skill = _create_skill(test_db, user_id=test_admin_user.id, name="h52wbox-cloud")
    mocker.patch(
        "app.services.adapters.bot_kinds.skill_binding_service.list_user_default_skill_ids",
        return_value=set(),
    )

    with pytest.raises(HTTPException) as exc_info:
        service._resolve_skill_refs(
            db=test_db,
            skill_names=["h52wbox-cloud"],
            user_id=test_user.id,
            namespace="default",
            provided_refs={
                "h52wbox-cloud": SkillRefMeta(
                    skill_id=skill.id,
                    namespace="default",
                    is_public=False,
                )
            },
        )

    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == "Permission denied for skill 'h52wbox-cloud'"


def test_resolve_skill_refs_accepts_skill_available_to_all_target_groups(
    mocker, test_db, test_user, test_admin_user
):
    service = BotKindsService(Kind)
    skill = _create_skill(test_db, user_id=test_admin_user.id, name="h52wbox-cloud")
    mocker.patch(
        "app.services.adapters.bot_kinds.skill_binding_service.list_user_default_skill_ids",
        return_value=set(),
    )
    mocker.patch(
        "app.services.skill_binding_policy.check_group_permission",
        return_value=True,
    )
    group_access = mocker.patch(
        "app.services.adapters.bot_kinds.skill_binding_service.list_group_skill_ids",
        return_value={skill.id},
    )

    refs = service._resolve_skill_refs(
        db=test_db,
        skill_names=["h52wbox-cloud"],
        user_id=test_user.id,
        namespace="default",
        provided_refs={
            "h52wbox-cloud": SkillRefMeta(
                skill_id=skill.id,
                namespace="default",
                is_public=False,
            )
        },
        target_group_names=["engineering", "research"],
    )

    assert refs["h52wbox-cloud"].skill_id == skill.id
    assert [call.args[1] for call in group_access.call_args_list] == [
        "engineering",
        "research",
    ]


def test_resolve_skill_refs_rejects_skill_missing_from_one_target_group(
    mocker, test_db, test_user, test_admin_user
):
    service = BotKindsService(Kind)
    skill = _create_skill(test_db, user_id=test_admin_user.id, name="h52wbox-cloud")
    mocker.patch(
        "app.services.adapters.bot_kinds.skill_binding_service.list_user_default_skill_ids",
        return_value=set(),
    )
    mocker.patch(
        "app.services.skill_binding_policy.check_group_permission",
        return_value=True,
    )
    mocker.patch(
        "app.services.adapters.bot_kinds.skill_binding_service.list_group_skill_ids",
        side_effect=lambda _db, group_namespace, _user_id: (
            {skill.id} if group_namespace == "engineering" else set()
        ),
    )

    with pytest.raises(HTTPException) as exc_info:
        service._resolve_skill_refs(
            db=test_db,
            skill_names=["h52wbox-cloud"],
            user_id=test_user.id,
            namespace="default",
            provided_refs={
                "h52wbox-cloud": SkillRefMeta(
                    skill_id=skill.id,
                    namespace="default",
                    is_public=False,
                )
            },
            target_group_names=["engineering", "research"],
        )

    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == "Permission denied for skill 'h52wbox-cloud'"


def test_resolve_skill_refs_rejects_unreadable_target_group(mocker):
    service = BotKindsService(Kind)
    group_permission = mocker.patch(
        "app.services.skill_binding_policy.check_group_permission",
        side_effect=lambda _db, _user_id, group_name, _role: (
            group_name == "engineering"
        ),
    )

    with pytest.raises(HTTPException) as exc_info:
        service._resolve_skill_refs(
            db=mocker.Mock(),
            skill_names=["system-skill"],
            user_id=1,
            namespace="default",
            provided_refs={
                "system-skill": SkillRefMeta(
                    skill_id=92,
                    namespace="default",
                    is_public=True,
                )
            },
            target_group_names=["engineering", "private-team"],
        )

    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == "Group access denied: private-team"
    assert group_permission.call_count == 2


def test_resolve_skill_refs_rejects_unresolved_legacy_skill_names(mocker):
    service = BotKindsService(Kind)
    db = mocker.Mock()
    mocker.patch.object(service, "_get_skill_refs", return_value={})

    with pytest.raises(HTTPException) as exc_info:
        service._resolve_skill_refs(
            db=db,
            skill_names=["missing-skill"],
            user_id=1,
            namespace="default",
            provided_refs=None,
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == ("The following Skills do not exist: missing-skill")


def test_create_with_user_resolves_explicit_skill_refs_before_persisting(mocker):
    service = BotKindsService(Kind)
    db = mocker.Mock()
    added_objects = []
    db.add.side_effect = added_objects.append
    query = mocker.Mock()
    query.filter.return_value = query
    query.first.return_value = None
    db.query.return_value = query
    skill_ref = SkillRefMeta(
        skill_id=92,
        namespace="default",
        is_public=False,
    )
    resolve_refs = mocker.patch.object(
        service,
        "_resolve_skill_refs",
        return_value={"h52wbox-cloud": skill_ref},
    )
    legacy_validation = mocker.patch.object(service, "_validate_skills")
    mocker.patch.object(service, "_encrypt_agent_config", return_value={})
    mocker.patch.object(service, "_get_model_by_name", return_value=None)
    mocker.patch.object(service, "_convert_to_bot_dict", return_value={"id": 1})
    mocker.patch(
        "app.services.adapters.bot_kinds.get_shell_info_by_name",
        return_value={
            "shell_type": "Chat",
            "execution_type": "local_engine",
            "base_image": "python:3.11",
            "is_custom": False,
            "namespace": "default",
        },
    )
    mocker.patch(
        "app.services.adapters.bot_kinds.get_shell_by_name",
        return_value=None,
    )

    service.create_with_user(
        db,
        obj_in=BotCreate(
            name="personal-skill-bot",
            shell_name="Chat",
            agent_config={},
            skills=["h52wbox-cloud"],
            skill_refs={"h52wbox-cloud": skill_ref},
            plugins=[
                {
                    "id": "quality-gate@team-market",
                    "pluginName": "quality-gate",
                    "marketplaceId": "team-market",
                    "displayName": "Quality Gate",
                }
            ],
        ),
        user_id=1,
    )

    ghost = next(
        obj for obj in added_objects if isinstance(obj, Kind) and obj.kind == "Ghost"
    )
    assert ghost.json["spec"]["skill_refs"]["h52wbox-cloud"]["skill_id"] == 92
    assert ghost.json["spec"]["plugins"][0]["id"] == "quality-gate@team-market"
    resolve_refs.assert_called_once()
    legacy_validation.assert_not_called()
