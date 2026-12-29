"""Seed historical auth snapshots in the isolated desktop E2E database."""

import base64
import json
import os
import sys

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fixture_db import fixture_engine
from sqlalchemy import text


def expire_native(spec: dict) -> None:
    assert spec["pluginKey"] == "desktop-account-auth"
    assert spec["connectorSlug"] == "native"
    assert spec["status"] == "connected" and spec["credentialType"] == "oauth2"
    assert any(spec.get("localGrants", {}).values())
    # Reproduce a legacy encrypted snapshot with no separate expiry hint.
    envelope = spec["credential"]
    assert envelope["version"] == 1
    kid = envelope["keyId"]
    key = json.loads(os.environ["WEWORK_PLUGIN_CREDENTIAL_KEYS"])[kid]
    cipher = AESGCM(base64.b64decode(key, validate=True))
    context = json.dumps(
        [
            1,
            spec["sourceIdentity"],
            spec["connectorSlug"],
            spec["accountId"],
            spec["credentialType"],
            spec["authDefinition"],
        ],
        sort_keys=True,
        separators=(",", ":"),
    )
    aad = json.dumps(
        ["wegent-plugin-credential", 1, kid, context], separators=(",", ":")
    ).encode()
    credential = json.loads(
        cipher.decrypt(
            base64.b64decode(envelope["nonce"]),
            base64.b64decode(envelope["ciphertext"]),
            aad,
        )
    )
    credential["expires_at"] = 1
    nonce = os.urandom(12)
    envelope["nonce"] = base64.b64encode(nonce).decode()
    envelope["ciphertext"] = base64.b64encode(
        cipher.encrypt(nonce, json.dumps(credential).encode(), aad)
    ).decode()
    spec.pop("credentialExpiresAt", None)


def seed(mode: str, row_id: int) -> None:
    with fixture_engine().begin() as db:
        if mode == "scan":
            row = db.execute(
                text(
                    "SELECT manifest_json, scan_report_json FROM plugin_releases WHERE id=:id FOR UPDATE"
                ),
                {"id": row_id},
            ).one()
            assert json.loads(row.manifest_json)["name"] == "desktop-account-auth"
            payload = json.loads(row.scan_report_json)
            components = payload["components"]
            query = "UPDATE plugin_releases SET scan_report_json=:payload WHERE id=:id"
        else:
            row = db.execute(
                text(
                    "SELECT user_id, kind, namespace, json FROM kinds WHERE id=:id FOR UPDATE"
                ),
                {"id": row_id},
            ).one()
            payload = json.loads(row.json)
            spec = payload["spec"]
            query = "UPDATE kinds SET json=:payload, updated_at=NOW() WHERE id=:id"
            if mode == "native-expired":
                assert (
                    row.user_id == 1
                    and row.kind == "ConnectorConnection"
                    and row.namespace == "plugin-auth"
                )
                expire_native(spec)
            else:
                assert mode == "installed" and row.kind == "InstalledPlugin"
                assert spec["source"]["pluginKey"] == "desktop-account-auth"
                components = spec["components"]
        if mode == "native-expired":
            result = {"expired": True}
        else:
            removed = sum(
                c.pop("accountAuth", None) is not None for c in components["connectors"]
            )
            assert removed > 0
            result = {"removed": removed}
        db.execute(text(query), dict(id=row_id, payload=json.dumps(payload)))
    print(json.dumps(result))


if __name__ == "__main__":
    seed(sys.argv[1], int(sys.argv[2]))
