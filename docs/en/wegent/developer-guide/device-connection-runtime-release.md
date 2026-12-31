---
sidebar_position: 16
---

# Device connection runtime releases

The Remote Docker image builds the Executor and Node/DSH connection runtime from the same revision. Connection services and runtime permission checks share account discovery: device credentials (`wg-`) use `/devices/runtime-owner`, while desktop sessions use `/users/me`. Before release, confirm that the test Backend supports device identity and connection events, and check the four `runtime-observations` routes in its active Rust route table.

The GitHub `Wegent Release` workflow builds amd64 and arm64 device images, verifies their version, source revision and architecture, and checks the connection runtime manifest and delivered Node executable. Record the candidate image digest and set the test environment's `REMOTE_DEVICE_DOCKER_IMAGE` to that digest.

## Remote Docker

### Upgrade Executor in the existing container

On a Linux amd64 or arm64 device, run `wegent-device-upgrade --check` and then `wegent-device-upgrade`. The script selects the latest stable Wegent platform release (`vX.Y.Z`) from GitHub Releases, skipping desktop releases, drafts and prereleases. It verifies the runtime bundle against the SHA-256 file for that version and architecture.

On an older image, run these commands inside the container as `wegent`.

```bash
curl -fsSL https://raw.githubusercontent.com/wecode-ai/Wegent/main/docker/device/wegent-device-upgrade.sh -o /tmp/wegent-device-upgrade.sh
bash /tmp/wegent-device-upgrade.sh
```

- The first upgrade saves the original executable and installs a launcher in the writable container layer. Once idle, confirm the prompt or use `--restart-container` only with Docker auto-restart enabled. This interrupts all container processes and terminals. If unsure, decline and run `docker restart <container>` from the host when idle. Keep the container and its mounts.
- Non-interactive runs default to `--no-restart`. With the supervisor installed, `--restart` restarts only Executor. Check for active work before activation because older versions cannot reliably expose task status.
- Reconnect and check `wegent-device-upgrade --status`, device registration and previous sessions. An exit before registration during the first 60 seconds restores the previous release. A network outage alone does not trigger rollback. Use `wegent-device-upgrade --rollback` to restore the previous executable and runtime.
- Use `--version X.Y.Z` for a specific version or `--force` to reinstall. For offline devices, run `WEGENT_DEVICE_ARCH=amd64 bash wegent-device-upgrade.sh --pack /tmp/device-upgrade.run` on a machine with Bash and Node.js. Choose arm64 if needed. Copy the resulting single file to the device and run it with Bash.
- Recreating a container with an older image requires reinstalling the launcher. New images read the persisted selection. Use the rebuild instructions below for whole-image changes.

### Replace the device image

Use the generated command for new devices. Before upgrading, record the previous image digest, launch arguments and both volume mounts. Let active work finish and stop the old container. Recreate it with the candidate digest and the original device ID, credentials, network and mounts. Use the previous digest to roll back. Run one writer per volume.

For a legacy single-volume device, retain the volume at `/home/wegent/.wecode/wegent-executor` and add a persistent volume at `/home/wegent/.wegent`. After stopping the old container, copy any existing data at that path into the new volume, preserving paths and ownership. Keep separately mounted workspaces and Codex homes. The entrypoint preserves existing Codex home settings and refreshes only the Executor binary and connection runtime link.

If both Executor homes contain data, use the old process's launch arguments, environment and resolved paths to verify the active home. Stop the container, back up each home separately, and recreate it with the corresponding configuration:

- For an active legacy home, explicitly set `WEGENT_EXECUTOR_HOME=/home/wegent/.wecode/wegent-executor` and retain its original volume mount and the `/home/wegent/.wegent` data volume.
- For an active unified home, set `WEGENT_EXECUTOR_HOME=/home/wegent/.wegent/workbench/executor` and retain its containing `/home/wegent/.wegent` data volume and any original nested mounts. Remove the inactive legacy volume mount at `/home/wegent/.wecode/wegent-executor` from the new container's launch arguments, keeping that volume and the original arguments for rollback. If the unified path resolves to the legacy home, follow the legacy configuration instead.

Both configurations must retain the verified device identity, separately mounted workspaces, and Codex home configuration and mounts. Do not merge the two homes or delete the inactive volume; verify the active home before recreating the container. Selecting an existing unified home while retaining the legacy volume mount triggers `Both legacy and unified Executor Homes exist`, and the entrypoint refuses to start.

Run persistence acceptance in an isolated Docker environment with separate previous, candidate and rollback image references. The optional `WEGENT_REMOTE_DEVICE_ACCEPTANCE_PLATFORM` selects `linux/amd64` or `linux/arm64`.

```bash
WEGENT_REMOTE_DEVICE_ACCEPTANCE_PLATFORM=linux/amd64 \
WEGENT_REMOTE_DEVICE_ACCEPTANCE_IMAGE='<previous-image-digest>' \
WEGENT_REMOTE_DEVICE_REBUILD_IMAGE='<candidate-image-digest>' \
WEGENT_REMOTE_DEVICE_ROLLBACK_IMAGE='<previous-image-digest>' \
bash scripts/acceptance/remote-device-worktree-persistence.sh
```

Acceptance reuses the device identity and both volumes through initial startup, candidate recreation and rollback recreation. It checks mounts, the current image binary, existing sessions and workspace data, and rejects device rebinding and concurrent writers. Without image overrides, recreation and rollback use the initial image; this verifies same-image recreation rather than a cross-version upgrade.

## Rollout

Check a fresh install, direct upgrade and rollback. Confirm existing sessions still work, and exercise real connection event delivery, reconnection, deduplication and cancellation. The existing desktop CI `conversation-event-remote-docker` scenario verifies event recovery with a real Backend, DSH and Docker device, using a model-service test double. Promote the default image after persistence and event acceptance pass.
