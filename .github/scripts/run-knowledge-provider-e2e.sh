#!/usr/bin/env bash

set -euo pipefail

: "${E2E_DOCKER_NETWORK:?Platform E2E container network is required}"
: "${E2E_REPORT_DIR:?Evidence directory is required}"
mkdir -p "$E2E_REPORT_DIR"
containers=()

cleanup() {
  local status=$?
  trap - EXIT
  local container
  for container in "${containers[@]}"; do
    docker inspect --format '{{json .State}}' "$container" \
      > "$E2E_REPORT_DIR/$container-state.json" || status=1
    docker inspect --format '{{json .Config.Healthcheck}}' "$container" \
      > "$E2E_REPORT_DIR/$container-healthcheck.json" || status=1
    docker logs "$container" > "$E2E_REPORT_DIR/$container.log" 2>&1 || status=1
    docker rm -f "$container" > /dev/null || status=1
  done
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

wait_for_url() {
  local name="$1" url="$2" container="${3:-}"
  # Preserve the original 30s start period plus 30 five-second health checks.
  # Begin the budget after image acquisition and container creation.
  local deadline=$((SECONDS + 180))
  while ((SECONDS < deadline)); do
    if [[ -n "$container" ]]; then
      local state
      state="$(docker inspect --format '{{.State.Status}}' "$container")"
      if [[ "$state" != running ]]; then
        printf '%s exited before readiness: %s\n' "$name" "$state" >&2
        return 1
      fi
    fi
    if curl --fail --silent --show-error --connect-timeout 2 --max-time 3 \
      "$url" > "$E2E_REPORT_DIR/$name-readiness.log" 2>&1; then
      return
    fi
    sleep 1
  done
  printf '%s did not become ready within the startup budget\n' "$name" >&2
  cat "$E2E_REPORT_DIR/$name-readiness.log" >&2
  return 1
}

etcd="knowledge-etcd-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
milvus="knowledge-milvus-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
kafka="knowledge-kafka-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
export E2E_KAFKA_CONTAINER="$kafka"
containers+=("$kafka")
docker run -d --name "$kafka" --network "$E2E_DOCKER_NETWORK" --network-alias kafka \
  -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@kafka:9093 \
  -e KAFKA_LISTENERS=PLAINTEXT://:9092,CONTROLLER://:9093 \
  -e KAFKA_ADVERTISED_LISTENERS=PLAINTEXT://kafka:9092 \
  -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
  -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT \
  -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
  -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 \
  -e 'KAFKA_HEAP_OPTS=-Xms128m -Xmx256m' \
  apache/kafka:3.9.1 > /dev/null
containers+=("$etcd")
# The per-job store is disposable. Keep WAL sync off the runner's shared disk
# so storage contention does not consume Milvus's document cleanup deadline.
docker run -d --name "$etcd" --network "$E2E_DOCKER_NETWORK" --network-alias etcd \
  --tmpfs /etcd:rw,size=256m \
  -e ETCD_ADVERTISE_CLIENT_URLS=http://etcd:2379 \
  -e ETCD_LISTEN_CLIENT_URLS=http://0.0.0.0:2379 -e ETCD_DATA_DIR=/etcd \
  gcr.io/etcd-development/etcd:v3.5.16 > /dev/null
wait_for_url etcd http://etcd:2379/health "$etcd"
wait_for_url minio http://minio:9000/minio/health/ready
deadline=$((SECONDS + 90))
until timeout 8s docker exec "$kafka" /opt/kafka/bin/kafka-topics.sh \
  --bootstrap-server kafka:9092 --list > "$E2E_REPORT_DIR/kafka-readiness.log" 2>&1; do
  if ((SECONDS >= deadline)) || [[ "$(docker inspect --format '{{.State.Status}}' "$kafka")" != running ]]; then
    printf '%s did not become ready within the startup budget\n' "$kafka" >&2
    cat "$E2E_REPORT_DIR/kafka-readiness.log" >&2
    exit 1
  fi
  sleep 1
done
containers+=("$milvus")
# Keep RootCoord's fixed Milvus 2.5.4 listener out of the ephemeral port pool.
# Disable producer compression so Kafka enforces the fixture's measured size.
docker run -d --name "$milvus" --network "$E2E_DOCKER_NETWORK" --network-alias milvus \
  --sysctl net.ipv4.ip_local_reserved_ports=53100 \
  -e ETCD_ENDPOINTS=etcd:2379 -e MINIO_ADDRESS=minio:9000 \
  -e MQ_TYPE=kafka -e KAFKA_BROKERLIST=kafka:9092 \
  -e 'kafka.producer.compression.codec=none' \
  -e MINIO_ACCESS_KEY_ID=wegent-e2e -e MINIO_SECRET_ACCESS_KEY=wegent-e2e-secret \
  --health-cmd='curl -f http://localhost:9091/healthz' --health-interval=5s \
  --health-timeout=5s --health-start-period=30s --health-retries=30 \
  milvusdb/milvus:v2.5.4 milvus run standalone > /dev/null
wait_for_url milvus http://milvus:9091/healthz "$milvus"
uv run --no-sync python tests/e2e/knowledge_remote_index.py
uv run --no-sync python tests/e2e/knowledge_milvus_e2e.py
