# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Contracts for stable Remote Docker device identity and storage."""

import hashlib
import http.server
import json
import os
import platform
import shutil
import stat
import subprocess
import tarfile
import threading
import time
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

    # Leading-zero decimal values like 08 must normalize cleanly (never octal error),
    # and oversized digit strings must clamp to a bounded decimal timeout instead of untimed.
    for raw_timeout, expected_connect, expected_max in [
        ("08", "8", "8"),
        ("9999999999999999999999", "10", "3600"),
    ]:
        probe_args_log = tmp_path / f"curl-args-{raw_timeout[:4]}.log"
        curl_stub.write_text(
            "#!/usr/bin/env bash\n"
            f'printf "%s\\n" "$*" > "{probe_args_log}"\n'
            "exit 7\n",
            encoding="utf-8",
        )
        curl_stub.chmod(curl_stub.stat().st_mode | stat.S_IXUSR)
        norm_run = subprocess.run(
            ["bash", "-c", command],
            env={
                **standalone_env,
                "WEGENT_STANDALONE_UPGRADE_TIMEOUT_SECONDS": raw_timeout,
            },
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert norm_run.returncode == 0, f"{raw_timeout}: {norm_run.stderr}"
        assert "value too great for base" not in norm_run.stderr
        assert "continuing with existing binary" in norm_run.stderr
        probe_args = probe_args_log.read_text(encoding="utf-8")
        assert f"--connect-timeout {expected_connect}" in probe_args
        assert f"--max-time {expected_max}" in probe_args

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


def test_remote_process_command_real_installer_timeout_cleanup_and_recovery(
    monkeypatch,
    tmp_path: Path,
):
    """Run the real local_executor_install.sh through build_process_start_command to prove
    stalled nested lookups/downloads kill the full process tree, clean up TMPDIR/locks,
    actually launch the existing standalone executor, stay non-interactive, and upgrade
    cleanly once the network recovers."""
    real_curl = shutil.which("curl")
    assert real_curl, "curl is required for real installer integration test"

    repo_root = Path(__file__).resolve().parents[3]
    installer_script = (
        repo_root / "executor" / "scripts" / "local_executor_install.sh"
    ).read_text(encoding="utf-8")
    machine = platform.machine().lower()
    arch_tag = "arm64" if machine in ("arm64", "aarch64") else "amd64"
    runtime_asset = f"wegent-executor-runtime-linux-{arch_tag}.tar.gz"
    checksum_asset = f"{runtime_asset}.sha256"

    # Build a real runtime archive containing a runnable executor, dws, and connection-runtime.
    executor_started_log = tmp_path / "executor-started.log"
    bundle_stage = tmp_path / "bundle-stage"
    (bundle_stage / "connection-runtime").mkdir(parents=True)
    new_executor = bundle_stage / "wegent-executor"
    new_executor.write_text(
        "#!/usr/bin/env bash\n"
        f'printf "runtime-v2:%s\\n" "$$" >> "{executor_started_log}"\n',
        encoding="utf-8",
    )
    new_executor.chmod(0o755)
    new_dws = bundle_stage / "dws"
    new_dws.write_text(
        '#!/usr/bin/env bash\necho \'{"version":"1.0.58"}\'\n', encoding="utf-8"
    )
    new_dws.chmod(0o755)
    (bundle_stage / "connection-runtime" / "connection-runtime.json").write_text(
        '{"schemaVersion":1}\n', encoding="utf-8"
    )
    (bundle_stage / "release.json").write_text(
        '{"version":"v2.0.99"}\n', encoding="utf-8"
    )
    archive_path = tmp_path / runtime_asset
    with tarfile.open(archive_path, "w:gz") as tar:
        for name in ("wegent-executor", "dws", "connection-runtime", "release.json"):
            tar.add(bundle_stage / name, arcname=name)
    archive_bytes = archive_path.read_bytes()
    archive_sha256 = hashlib.sha256(archive_bytes).hexdigest()
    checksum_bytes = f"{archive_sha256}  {runtime_asset}\n".encode("utf-8")
    releases_bytes = json.dumps(
        [
            {
                "tag_name": "v2.0.99",
                "draft": False,
                "prerelease": False,
                "assets": [
                    {"name": runtime_asset},
                    {"name": checksum_asset},
                ],
            }
        ]
    ).encode("utf-8")

    server_mode = {"mode": "stall-releases"}
    release_stalls = threading.Event()

    class FixtureHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            if self.path == "/install.sh":
                payload = installer_script.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if self.path.startswith("/repos/wecode-ai/Wegent/releases"):
                if server_mode["mode"] == "stall-releases":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    release_stalls.wait(timeout=15)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(releases_bytes)))
                self.end_headers()
                self.wfile.write(releases_bytes)
                return

            if (
                self.path
                == f"/wecode-ai/Wegent/releases/download/v2.0.99/{runtime_asset}"
            ):
                if server_mode["mode"] == "stall-archive":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", str(len(archive_bytes) + 65536))
                    self.end_headers()
                    try:
                        self.wfile.write(b"partial-runtime-archive-bytes" * 256)
                        self.wfile.flush()
                        release_stalls.wait(timeout=15)
                    except OSError:
                        pass
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(archive_bytes)))
                self.end_headers()
                self.wfile.write(archive_bytes)
                return

            if (
                self.path
                == f"/wecode-ai/Wegent/releases/download/v2.0.99/{checksum_asset}"
            ):
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(checksum_bytes)))
                self.end_headers()
                self.wfile.write(checksum_bytes)
                return

            self.send_response(404)
            self.end_headers()

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
    port = server.server_address[1]
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    try:
        monkeypatch.delenv("REMOTE_DEVICE_BACKEND_URL", raising=False)
        monkeypatch.delenv("REMOTE_DEVICE_DOCKER_IMAGE", raising=False)
        monkeypatch.setenv(
            "REMOTE_DEVICE_EXECUTOR_INSTALL_URL", f"http://127.0.0.1:{port}/install.sh"
        )
        monkeypatch.setattr(settings, "WEGENT_BACKEND_PUBLIC_URL", "")
        monkeypatch.setattr(settings, "WEGENT_SOCKET_URL", "")
        command = (
            DefaultRemoteDeviceCommandProvider().build(_context()).commands[1].command
        )

        executor_home = tmp_path / "real-standalone-home"
        bin_dir = executor_home / "bin"
        bin_dir.mkdir(parents=True)
        old_executor = bin_dir / "wegent-executor"
        old_executor.write_text(
            "#!/usr/bin/env bash\n"
            f'printf "standalone-v1:%s\\n" "$$" >> "{executor_started_log}"\n',
            encoding="utf-8",
        )
        old_executor.chmod(0o755)
        (bin_dir / ".install-mode").write_text("standalone\n", encoding="utf-8")

        stub_bin = tmp_path / "real-stub-bin"
        stub_bin.mkdir()
        curl_pids_log = tmp_path / "curl-pids.log"
        curl_wrapper = stub_bin / "curl"
        curl_wrapper.write_text(
            "#!/usr/bin/env bash\n"
            f'printf "%s\\n" "$$" >> "{curl_pids_log}"\n'
            "args=()\n"
            'for arg in "$@"; do\n'
            f'  arg="${{arg/https:\\/\\/api.github.com/http://127.0.0.1:{port}}}"\n'
            f'  arg="${{arg/https:\\/\\/github.com/http://127.0.0.1:{port}}}"\n'
            '  args+=("$arg")\n'
            "done\n"
            f'exec "{real_curl}" "${{args[@]}}"\n',
            encoding="utf-8",
        )
        curl_wrapper.chmod(0o755)
        codex_stub = stub_bin / "codex"
        codex_stub.write_text(
            "#!/usr/bin/env bash\necho 'codex-cli 0.171.0'\n", encoding="utf-8"
        )
        codex_stub.chmod(0o755)
        uname_stub = stub_bin / "uname"
        uname_stub.write_text(
            "#!/usr/bin/env bash\n"
            'if [ "${1:-}" = "-m" ]; then\n'
            f'  echo "{platform.machine()}"\n'
            "else\n"
            '  echo "Linux"\n'
            "fi\n",
            encoding="utf-8",
        )
        uname_stub.chmod(0o755)
        # Hide timeout in a second PATH variant so Linux CI exercises BOTH GNU timeout
        # and the fallback process-group watchdog.
        no_timeout_bin = tmp_path / "no-timeout-bin"
        no_timeout_bin.mkdir()
        fake_timeout = no_timeout_bin / "timeout"
        fake_timeout.write_text("#!/usr/bin/env bash\nexit 127\n", encoding="utf-8")
        fake_timeout.chmod(0o755)

        isolated_tmpdir = tmp_path / "isolated-tmp"
        isolated_tmpdir.mkdir()

        def wait_for_executor_entries(expected_count: int) -> list[str]:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                if executor_started_log.exists():
                    lines = executor_started_log.read_text(
                        encoding="utf-8"
                    ).splitlines()
                    if len(lines) >= expected_count:
                        return lines
                time.sleep(0.05)
            return (
                executor_started_log.read_text(encoding="utf-8").splitlines()
                if executor_started_log.exists()
                else []
            )

        def assert_no_live_curl_pids() -> None:
            if not curl_pids_log.exists():
                return
            for raw_pid in curl_pids_log.read_text(encoding="utf-8").splitlines():
                pid = int(raw_pid.strip())
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    continue
                raise AssertionError(
                    f"Stalled curl process {pid} survived upgrade timeout"
                )

        # Phase 1: Stalled nested release lookup under fallback process-group watchdog.
        server_mode["mode"] = "stall-releases"
        fallback_env = {
            "PATH": f"{no_timeout_bin}:{stub_bin}:{os.environ['PATH']}",
            "HOME": str(tmp_path),
            "TMPDIR": str(isolated_tmpdir),
            "WEGENT_EXECUTOR_HOME": str(executor_home),
            "WEGENT_STANDALONE_UPGRADE_TIMEOUT_SECONDS": "2",
        }
        phase1 = subprocess.run(
            ["bash", "-c", command],
            env=fallback_env,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert phase1.returncode == 0, phase1.stderr
        assert "continuing with existing binary" in phase1.stderr
        assert wait_for_executor_entries(1)[0].startswith("standalone-v1:")
        assert_no_live_curl_pids()
        assert list(isolated_tmpdir.iterdir()) == []
        assert not (bin_dir / ".install.lock").exists()
        assert (bin_dir / ".install-mode").read_text(
            encoding="utf-8"
        ).strip() == "standalone"

        # Phase 2: Stalled partial runtime archive download (uses system timeout on Linux CI).
        server_mode["mode"] = "stall-archive"
        curl_pids_log.unlink(missing_ok=True)
        linux_ci_env = {
            "PATH": f"{stub_bin}:{os.environ['PATH']}",
            "HOME": str(tmp_path),
            "TMPDIR": str(isolated_tmpdir),
            "WEGENT_EXECUTOR_HOME": str(executor_home),
            "WEGENT_STANDALONE_UPGRADE_TIMEOUT_SECONDS": "2",
        }
        phase2 = subprocess.run(
            ["bash", "-c", command],
            env=linux_ci_env,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        assert phase2.returncode == 0, phase2.stderr
        assert "continuing with existing binary" in phase2.stderr
        entries = wait_for_executor_entries(2)
        assert len(entries) == 2 and entries[1].startswith("standalone-v1:")
        assert_no_live_curl_pids()
        assert list(isolated_tmpdir.iterdir()) == []
        assert not (bin_dir / ".install.lock").exists()
        assert (bin_dir / ".install-mode").read_text(
            encoding="utf-8"
        ).strip() == "standalone"

        # Phase 3: Network recovers -> real installer upgrades to runtime-archive non-interactively
        # and launches the upgraded runtime-v2 executor.
        server_mode["mode"] = "healthy"
        curl_pids_log.unlink(missing_ok=True)
        phase3 = subprocess.run(
            ["bash", "-c", command],
            env={**linux_ci_env, "WEGENT_STANDALONE_UPGRADE_TIMEOUT_SECONDS": "15"},
            input="y\n",
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        assert phase3.returncode == 0, phase3.stderr
        assert "Non-interactive mode detected" in phase3.stdout
        entries = wait_for_executor_entries(3)
        assert len(entries) == 3 and entries[2].startswith("runtime-v2:")
        assert (bin_dir / ".install-mode").read_text(
            encoding="utf-8"
        ).strip() == "runtime-archive"
        assert (bin_dir / "dws").exists()
        assert (bin_dir / "connection-runtime" / "connection-runtime.json").exists()
        assert list(isolated_tmpdir.iterdir()) == []
        assert not (bin_dir / ".install.lock").exists()
    finally:
        release_stalls.set()
        server.shutdown()
        server.server_close()
