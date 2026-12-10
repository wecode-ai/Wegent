# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Contracts for stable Remote Docker device identity and storage."""

import os
import stat
import subprocess
from pathlib import Path

from app.core.config import settings
from app.services.device.remote_device_startup import (
    DefaultRemoteDeviceCommandProvider,
    RemoteDeviceCommandContext,
)


def _context() -> RemoteDeviceCommandContext:
    return RemoteDeviceCommandContext(
        container_name="remote-device-1",
        request_scheme="https",
        request_netloc="backend.example.com",
        request_headers={"host": "backend.example.com"},
        device_id="device-stable-1",
        device_name="Remote Device",
        auth_token="wg-test-token",
    )


def test_remote_docker_command_binds_device_identity_to_stable_home(monkeypatch):
    monkeypatch.delenv("REMOTE_DEVICE_BACKEND_URL", raising=False)
    monkeypatch.delenv("REMOTE_DEVICE_DOCKER_IMAGE", raising=False)
    monkeypatch.delenv("REMOTE_DEVICE_EXECUTOR_INSTALL_URL", raising=False)
    monkeypatch.setattr(settings, "WEGENT_BACKEND_PUBLIC_URL", "")
    monkeypatch.setattr(settings, "WEGENT_SOCKET_URL", "")
    provider = DefaultRemoteDeviceCommandProvider()

    first = provider.build(_context())
    rebuilt = provider.build(_context())

    assert first.command == rebuilt.command
    assert (
        "https://raw.githubusercontent.com/wecode-ai/Wegent/main/"
        "executor/scripts/local_executor_install.sh"
    ) in first.commands[1].command
    assert first.env["DEVICE_ID"] == "device-stable-1"
    assert first.env["DEVICE_CODE_SERVER_ENABLED"] == "true"
    assert first.env["DEVICE_TERMINAL_ENABLED"] == "true"
    assert first.env["WEGENT_EXECUTOR_HOME_ID"] == "device-stable-1"
    assert "-e WEGENT_WORKBENCH_HOME=/home/wegent/.wegent/workbench" in first.command
    assert first.env["WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED"] == "true"
    assert (
        "-v remote-device-1-home:/home/wegent/.wecode/wegent-executor" in first.command
    )
    assert "-e WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED=true" in first.command
    assert "-v remote-device-1-data:/home/wegent/.wegent" in first.command
    assert "-e DEVICE_CODE_SERVER_ENABLED=true" in first.command
    assert "-e DEVICE_TERMINAL_ENABLED=true" in first.command
    # Only cloud devices support the desktop, and the published device image
    # installs no VNC server, so a Remote device must not be started with it.
    assert "DEVICE_VNC" not in first.command
    assert "DEVICE_VNC" not in first.commands[1].command
    assert "WEGENT_EXECUTOR_HOME_ID" not in first.commands[1].command
    assert "WEGENT_WORKBENCH_HOME" not in first.commands[1].command
    assert (
        "WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED=true" in first.commands[1].command
    )
    assert (
        "$EXECUTOR_HOME/bin/connection-runtime/connection-runtime.json"
        in first.commands[1].command
    )
    assert "$EXECUTOR_HOME/bin/dws" in first.commands[1].command


def test_remote_process_command_repairs_missing_connection_runtime_or_dws(
    monkeypatch,
    tmp_path: Path,
):
    monkeypatch.delenv("REMOTE_DEVICE_BACKEND_URL", raising=False)
    monkeypatch.delenv("REMOTE_DEVICE_DOCKER_IMAGE", raising=False)
    monkeypatch.delenv("REMOTE_DEVICE_EXECUTOR_INSTALL_URL", raising=False)
    monkeypatch.setattr(settings, "WEGENT_BACKEND_PUBLIC_URL", "")
    monkeypatch.setattr(settings, "WEGENT_SOCKET_URL", "")

    command = DefaultRemoteDeviceCommandProvider().build(_context()).commands[1].command
    stub_bin = tmp_path / "stub-bin"
    stub_bin.mkdir()
    install_marker = tmp_path / "installer-ran"
    executor_home = tmp_path / "executor-home"
    (executor_home / "bin").mkdir(parents=True)

    # Seed an older bare-binary install without connection-runtime or dws.
    bare_executor = executor_home / "bin" / "wegent-executor"
    bare_executor.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
    bare_executor.chmod(bare_executor.stat().st_mode | stat.S_IXUSR)

    curl_stub = stub_bin / "curl"
    curl_stub.write_text(
        "#!/usr/bin/env bash\n"
        f"printf '%s\\n' 'touch {install_marker}; "
        'mkdir -p "$WEGENT_EXECUTOR_HOME/bin/connection-runtime"; '
        'echo "{"schemaVersion":1}" > "$WEGENT_EXECUTOR_HOME/bin/connection-runtime/connection-runtime.json"; '
        'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$WEGENT_EXECUTOR_HOME/bin/dws"; '
        'chmod +x "$WEGENT_EXECUTOR_HOME/bin/dws"; '
        'printf "runtime-archive\\n" > "$WEGENT_EXECUTOR_HOME/bin/.install-mode"\'\n',
        encoding="utf-8",
    )
    curl_stub.chmod(curl_stub.stat().st_mode | stat.S_IXUSR)

    env = {
        "PATH": f"{stub_bin}:{os.environ['PATH']}",
        "HOME": str(tmp_path),
        "WEGENT_EXECUTOR_HOME": str(executor_home),
    }

    first_run = subprocess.run(
        ["bash", "-c", command],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert first_run.returncode == 0, first_run.stderr
    assert install_marker.exists()
    assert (executor_home / "bin" / "dws").exists()

    # Once wegent-executor, connection-runtime, and dws are present, startup skips reinstall.
    install_marker.unlink()
    second_run = subprocess.run(
        ["bash", "-c", command],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert second_run.returncode == 0, second_run.stderr
    assert not install_marker.exists()

    # A standalone fallback stays operational offline on both Linux and non-Linux hosts,
    # while on Linux it automatically upgrades once a full runtime bundle becomes available.
    standalone_home = tmp_path / "standalone-home"
    (standalone_home / "bin").mkdir(parents=True)
    standalone_executor = standalone_home / "bin" / "wegent-executor"
    standalone_executor.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
    standalone_executor.chmod(standalone_executor.stat().st_mode | stat.S_IXUSR)
    (standalone_home / "bin" / ".install-mode").write_text(
        "standalone\n", encoding="utf-8"
    )
    uname_stub = stub_bin / "uname"
    uname_stub.write_text("#!/usr/bin/env bash\necho Darwin\n", encoding="utf-8")
    uname_stub.chmod(uname_stub.stat().st_mode | stat.S_IXUSR)
    curl_stub.write_text("#!/usr/bin/env bash\nexit 7\n", encoding="utf-8")
    curl_stub.chmod(curl_stub.stat().st_mode | stat.S_IXUSR)

    darwin_standalone_run = subprocess.run(
        ["bash", "-c", command],
        env={
            "PATH": f"{stub_bin}:{os.environ['PATH']}",
            "HOME": str(tmp_path),
            "WEGENT_EXECUTOR_HOME": str(standalone_home),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert darwin_standalone_run.returncode == 0, darwin_standalone_run.stderr

    # On Linux, an offline or hung standalone upgrade must bound its wait time,
    # pass explicit connect/max-time flags to curl, continue launching the existing
    # binary, and remain launchable across repeated restarts until upgrade succeeds.
    uname_stub.write_text("#!/usr/bin/env bash\necho Linux\n", encoding="utf-8")
    curl_args_log = tmp_path / "curl-args.log"
    curl_stub.write_text(
        "#!/usr/bin/env bash\n"
        f'printf "%s\\n" "$*" >> "{curl_args_log}"\n'
        "sleep 30\n",
        encoding="utf-8",
    )
    curl_stub.chmod(curl_stub.stat().st_mode | stat.S_IXUSR)
    standalone_env = {
        "PATH": f"{stub_bin}:{os.environ['PATH']}",
        "HOME": str(tmp_path),
        "WEGENT_EXECUTOR_HOME": str(standalone_home),
        "WEGENT_STANDALONE_UPGRADE_TIMEOUT_SECONDS": "1",
    }
    linux_hung_download_run = subprocess.run(
        ["bash", "-c", command],
        env=standalone_env,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert linux_hung_download_run.returncode == 0, linux_hung_download_run.stderr
    assert "wegent-executor started with PID" in linux_hung_download_run.stdout
    assert "continuing with existing binary" in linux_hung_download_run.stderr
    assert (standalone_home / "bin" / ".install-mode").read_text(
        encoding="utf-8"
    ).strip() == "standalone"
    logged_args = curl_args_log.read_text(encoding="utf-8")
    assert "--connect-timeout 1" in logged_args
    assert "--max-time 1" in logged_args

    # Restarting after a failed/timed-out upgrade (including when the downloaded
    # installer script itself hangs) must still time out cleanly and launch the existing binary.
    curl_stub.write_text(
        "#!/usr/bin/env bash\n" "printf '%s\\n' 'sleep 30'\n",
        encoding="utf-8",
    )
    curl_stub.chmod(curl_stub.stat().st_mode | stat.S_IXUSR)
    linux_hung_script_restart = subprocess.run(
        ["bash", "-c", command],
        env=standalone_env,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert linux_hung_script_restart.returncode == 0, linux_hung_script_restart.stderr
    assert "wegent-executor started with PID" in linux_hung_script_restart.stdout
    assert "continuing with existing binary" in linux_hung_script_restart.stderr
    assert (standalone_home / "bin" / ".install-mode").read_text(
        encoding="utf-8"
    ).strip() == "standalone"

    # Restarting again when the network fails immediately must still launch the existing binary.
    curl_stub.write_text("#!/usr/bin/env bash\nexit 7\n", encoding="utf-8")
    curl_stub.chmod(curl_stub.stat().st_mode | stat.S_IXUSR)
    linux_offline_restart = subprocess.run(
        ["bash", "-c", command],
        env=standalone_env,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert linux_offline_restart.returncode == 0, linux_offline_restart.stderr
    assert "wegent-executor started with PID" in linux_offline_restart.stdout
    assert "continuing with existing binary" in linux_offline_restart.stderr
    assert (standalone_home / "bin" / ".install-mode").read_text(
        encoding="utf-8"
    ).strip() == "standalone"

    # Once a Linux runtime bundle is published, startup upgrades the old standalone install
    # to runtime-archive with connection-runtime and dws, and future warm starts skip reinstall.
    upgrade_marker = tmp_path / "standalone-upgraded"
    curl_stub.write_text(
        "#!/usr/bin/env bash\n"
        f"printf '%s\\n' 'touch {upgrade_marker}; "
        'mkdir -p "$WEGENT_EXECUTOR_HOME/bin/connection-runtime"; '
        'echo "{"schemaVersion":1}" > "$WEGENT_EXECUTOR_HOME/bin/connection-runtime/connection-runtime.json"; '
        'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$WEGENT_EXECUTOR_HOME/bin/dws"; '
        'chmod +x "$WEGENT_EXECUTOR_HOME/bin/dws"; '
        'printf "runtime-archive\\n" > "$WEGENT_EXECUTOR_HOME/bin/.install-mode"\'\n',
        encoding="utf-8",
    )
    curl_stub.chmod(curl_stub.stat().st_mode | stat.S_IXUSR)
    linux_upgrade_run = subprocess.run(
        ["bash", "-c", command],
        env={
            "PATH": f"{stub_bin}:{os.environ['PATH']}",
            "HOME": str(tmp_path),
            "WEGENT_EXECUTOR_HOME": str(standalone_home),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert linux_upgrade_run.returncode == 0, linux_upgrade_run.stderr
    assert upgrade_marker.exists()
    assert (standalone_home / "bin" / "dws").exists()
    assert (
        standalone_home / "bin" / "connection-runtime" / "connection-runtime.json"
    ).exists()
    assert (standalone_home / "bin" / ".install-mode").read_text(
        encoding="utf-8"
    ).strip() == "runtime-archive"

    upgrade_marker.unlink()
    linux_warm_run = subprocess.run(
        ["bash", "-c", command],
        env={
            "PATH": f"{stub_bin}:{os.environ['PATH']}",
            "HOME": str(tmp_path),
            "WEGENT_EXECUTOR_HOME": str(standalone_home),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert linux_warm_run.returncode == 0, linux_warm_run.stderr
    assert not upgrade_marker.exists()

    # An interrupted installation (.install-mode=installing) must trigger repair
    # even if wegent-executor, dws, and connection-runtime all appear present.
    (executor_home / "bin" / ".install-mode").write_text(
        "installing\n", encoding="utf-8"
    )
    curl_stub.write_text(
        "#!/usr/bin/env bash\n"
        f"printf '%s\\n' 'touch {install_marker}; "
        'printf "runtime-archive\\n" > "$WEGENT_EXECUTOR_HOME/bin/.install-mode"\'\n',
        encoding="utf-8",
    )
    curl_stub.chmod(curl_stub.stat().st_mode | stat.S_IXUSR)
    repair_run = subprocess.run(
        ["bash", "-c", command],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert repair_run.returncode == 0, repair_run.stderr
    assert install_marker.exists()
    assert (executor_home / "bin" / ".install-mode").read_text(
        encoding="utf-8"
    ).strip() == "runtime-archive"
