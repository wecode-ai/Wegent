#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

# Exercise the exact candidate against a disposable schema, never an existing DB.
set -euo pipefail
image=${1:?Provide the candidate image}
network="legacy-$(openssl rand -hex 6)"
db="$network-mysql"
redis="$network-redis"
api="$network-api"

cleanup() {
  docker rm -fv "$api" "$redis" "$db" >/dev/null
  docker network rm "$network" >/dev/null
}
docker network create --internal "$network" >/dev/null
trap cleanup EXIT

MYSQL_ROOT_PASSWORD=$(openssl rand -hex 18)
export MYSQL_ROOT_PASSWORD
docker run -d --name "$db" --network "$network" -e MYSQL_ROOT_PASSWORD \
  -e MYSQL_ROOT_HOST=% -e MYSQL_DATABASE=legacy "${MYSQL_IMAGE:-mysql:9.4}" >/dev/null
docker run -d --name "$redis" --network "$network" "${REDIS_IMAGE:-redis:7}" >/dev/null
export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
deadline=$((SECONDS + 120))
until docker exec -e MYSQL_PWD "$db" mysql -h127.0.0.1 -uroot legacy -e 'SELECT 1' &>/dev/null; do
  if (( SECONDS > deadline )); then echo "MySQL did not start" >&2; exit 1; fi
  sleep 2
done

export DATABASE_URL="mysql+pymysql://root:$MYSQL_ROOT_PASSWORD@$db:3306/legacy"
export REDIS_URL="redis://$redis:6379/0"
SECRET_KEY=$(openssl rand -hex 32)
INTERNAL_SERVICE_TOKEN=$(openssl rand -hex 32)
export SECRET_KEY INTERNAL_SERVICE_TOKEN
args=(--network "$network" -e DATABASE_URL -e REDIS_URL -e SECRET_KEY -e INTERNAL_SERVICE_TOKEN)
docker run --rm "${args[@]}" "$image" alembic upgrade head
# Production skips YAML seeding. Initialize only the empty test database.
docker run --rm -i "${args[@]}" -e ENVIRONMENT=development "$image" uv run --offline --no-project python - <<'PY'
from app.core.yaml_init import run_yaml_initialization
from app.db.session import SessionLocal

with SessionLocal() as db:
    result = run_yaml_initialization(db)
    if (
        result["status"] != "completed"
        or result["resources_failed"]
        or not result["resources_applied"]
    ):
        raise SystemExit("Failed to seed the disposable database")
PY

docker run -d --name "$api" "${args[@]}" "$image" >/dev/null

deadline=$((SECONDS + 180))
until docker exec "$api" curl -fsS http://127.0.0.1:8000/api/ready 2>/dev/null | jq -e '.status == "ready"' >/dev/null; do
  if (( SECONDS > deadline )) || [[ $(docker inspect -f '{{.State.Running}}' "$api") != true ]]; then
    echo "Python Backend failed readiness" >&2
    docker logs "$api" 2>&1 | grep -E "^(Traceback|  File |[A-Za-z.]+(Error|Exception):)" | tail -25 >&2 || true
    exit 1
  fi
  sleep 2
done
docker exec "$api" curl -fsS http://127.0.0.1:8000/api/health |
  jq -e '.status == "healthy" and .shutting_down == false'

# Exercise a route missing on the calling side over a real HTTP connection.
docker exec -i "$api" uv run --offline --no-project python - <<'PY'
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.legacy_backend import install_legacy_backend

assert settings.LEGACY_API_ONLY
assert not settings.SCHEDULED_TASKS_ENABLED
assert not settings.EMBEDDED_CELERY_ENABLED
assert not Path("/app/shared/rust").exists()
assert not Path("/usr/local/bin/wegent-backend-rs").exists()

caller = FastAPI()
install_legacy_backend(caller, "http://127.0.0.1:8000", "/api")
with TestClient(caller) as client:
    assert client.get("/api/ready").json() == {"status": "ready"}
    assert client.post("/api/auth/login", json={}).status_code == 422
    assert client.get("/api/not-in-either-backend").status_code == 404
PY

# Check password hashing and login without exposing the password or bearer tokens.
password=$(openssl rand -hex 18)
for route in admin-password/setup login; do
  printf '{"user_name":"admin","password":"%s"}' "$password" |
    docker exec -i "$api" curl -fsS -H 'Content-Type: application/json' \
      --data-binary @- "http://127.0.0.1:8000/api/auth/$route" |
    jq -e '.token_type == "bearer" and (.access_token | length > 0)' >/dev/null
done

# Only single-provider availability should leave the active skill-market router.
export LEGACY_TEST_PASSWORD="$password"
docker exec -i -e LEGACY_TEST_PASSWORD -e LEGACY_API_ONLY=false \
  -e LEGACY_BACKEND_URL=http://127.0.0.1:8000 "$api" uv run --offline --no-project python - <<'PY'
import os

from fastapi.testclient import TestClient

from app.main import _fastapi_app

path = "/api/skill-market/available"
local = {route.path for route in _fastapi_app.routes}
assert path not in local
assert "/api/skill-market/providers" in local
client = TestClient(_fastapi_app)
assert client.get(path).status_code == 401
login = client.post("/api/auth/login", json={
    "user_name": "admin", "password": os.environ["LEGACY_TEST_PASSWORD"],
})
login.raise_for_status()
token = login.json()["access_token"]
response = client.get(path, headers={"Authorization": f"Bearer {token}"})
assert response.status_code == 200
assert response.json() == {"available": False, "market_name": None, "market_url": None}
PY

docker exec -e MYSQL_PWD "$db" mysql -uroot legacy -N -e 'SELECT version_num FROM alembic_version'
docker stop -t 60 "$api" >/dev/null
[[ $(docker inspect -f '{{.State.ExitCode}}' "$api") == 0 ]]
