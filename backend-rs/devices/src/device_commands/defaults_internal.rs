// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

//! Internal-only default command kept in the registry so a stripped/padded key
//! resolves exactly like the source. The command API rejects the exact
//! `sync_git_credentials` spelling before lookup
//! (`INTERNAL_DEVICE_COMMAND_KEYS`).

use super::DeviceCommandSpec;

pub(super) fn lookup(key: &str) -> Option<DeviceCommandSpec> {
    match key {
        "sync_git_credentials" => Some(DeviceCommandSpec {
            command: r##"python3 -c 'import os
from pathlib import Path


def credential_paths():
    home = Path.home().resolve()
    explicit = os.environ.get("WEGENT_WORKBENCH_HOME", "")
    executor = os.environ.get("WEGENT_EXECUTOR_HOME", "")
    workbench = (
        Path(explicit) if explicit.strip() else
        Path(executor) / "workbench" if executor.strip() else
        home / ".wegent" / "workbench"
    )
    if not workbench.is_absolute() or ".." in workbench.parts:
        raise ValueError("invalid_workbench_home")
    isolated = workbench != home / ".wegent" / "workbench"
    return home, workbench, workbench / "git-auth", isolated
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import time
import uuid
from pathlib import Path


SECRET_ENV = "WEGENT_SECRET_GIT_CREDENTIALS"
MANAGED_START = "# >>> Wegent managed Git authentication >>>"
MANAGED_END = "# <<< Wegent managed Git authentication <<<"
LEGACY_PROFILE_BLOCK = """# Wegent Git token environment
if [ -f "$HOME/.wecode/git-token-env" ]; then
  . "$HOME/.wecode/git-token-env"
fi
export GIT_ASKPASS="$HOME/.wecode/git-askpass.sh"
"""
REWRITE_PROVIDERS = {"github", "gitlab", "gitee", "gitea"}


def emit(payload, exit_code=0):
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    raise SystemExit(exit_code)


def fail(code):
    emit({"error": code}, 1)


class SyncFailure(RuntimeError):
    """A device failure with a safe code for the synchronization response."""


@contextmanager
def report_io_failure(code):
    try:
        yield
    except (OSError, UnicodeError) as exc:
        raise SyncFailure(code) from exc


def ensure_mode(path, mode):
    path.chmod(mode)


def write_file(path, content, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.write_text(content, encoding="utf-8")
    ensure_mode(path, mode)


def config_quote(value):
    value = str(value)
    return '"'"'"'"'"' + value.replace("\\", "\\\\").replace('"'"'"'"'"', '"'"'\\"'"'"') + '"'"'"'"'"'


def credential_helper_source():
    return r"""#!/usr/bin/env python3
import json
import sys
from pathlib import Path


if len(sys.argv) < 2 or sys.argv[1] != "get":
    raise SystemExit(0)

request = {}
for raw_line in sys.stdin:
    line = raw_line.rstrip("\n")
    if not line:
        break
    key, separator, value = line.partition("=")
    if separator:
        request[key] = value

if request.get("protocol") != "https":
    raise SystemExit(0)

base = Path(__file__).resolve().parent
manifest = json.loads((base / "manifest.json").read_text(encoding="utf-8"))
account = manifest.get("credentials", {}).get(request.get("host", "").lower())
if not account:
    raise SystemExit(0)

token_path = base / account["token_file"]
token = token_path.read_text(encoding="utf-8")
sys.stdout.write("username=" + account["username"] + "\n")
sys.stdout.write("password=" + token + "\n\n")
"""


def identity_source(name, email):
    return "[user]\n\tname = %s\n\temail = %s\n" % (
        config_quote(name),
        config_quote(email),
    )


def build_git_config(accounts, identity_paths, root):
    lines = []
    helper = '"'"'!f() { exec %s "$@"; }; f'"'"' % shlex.quote(str(root / "current" / "credential-helper"))
    for account in accounts:
        domain = account["domain"]
        host = account["host"]
        lines.extend(
            [
                '"'"'[credential "https://%s"]'"'"' % domain,
                "\thelper =",
                "\thelper = %s" % config_quote(helper),
                "\tuseHttpPath = false",
                "",
            ]
        )
        if account["provider"] in REWRITE_PROVIDERS:
            lines.extend(
                [
                    '"'"'[url "https://%s/"]'"'"' % domain,
                    "\tinsteadOf = %s" % config_quote("git@%s:" % host),
                    "\tinsteadOf = %s" % config_quote("ssh://git@%s/" % host),
                    "\tinsteadOf = %s" % config_quote("ssh://git@%s:2222/" % host),
                    "",
                ]
            )

    # Git uses the last matching value. Reverse the include order so the user'"'"'s
    # first configured account wins when one repository has multiple remotes.
    for account in reversed(accounts):
        identity_path = identity_paths.get(account["domain"])
        if not identity_path:
            continue
        domain = account["domain"]
        host = account["host"]
        patterns = (
            "https://%s/**" % domain,
            "git@%s:**" % host,
            "ssh://git@%s/**" % host,
            "ssh://git@%s:*/**" % host,
        )
        for pattern in patterns:
            lines.extend(
                [
                    '"'"'[includeIf "hasconfig:remote.*.url:%s"]'"'"' % pattern,
                    "\tpath = %s" % config_quote(str(identity_path)),
                    "",
                ]
            )
    return "\n".join(lines).rstrip() + "\n"


def secure_tree(path):
    if not path.exists():
        return
    for child in path.rglob("*"):
        if child.is_dir():
            ensure_mode(child, 0o700)
        else:
            current_mode = stat.S_IMODE(child.stat().st_mode)
            ensure_mode(child, 0o700 if current_mode & stat.S_IXUSR else 0o600)
    ensure_mode(path, 0o700)


def cli_login_flags(executable):
    # Executor images ship wildly different gh/glab generations: some predate
    # --git-protocol, others predate keyring-backed storage and reject
    # --insecure-storage. Unknown flags make `auth login` exit non-zero, so
    # probe the installed CLI and only pass the flags it advertises.
    try:
        result = subprocess.run(
            [executable, "auth", "login", "--help"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return frozenset()
    return frozenset(re.findall(r"--[a-z][a-z0-9-]+", result.stdout or ""))


def cli_failure_detail(result, token, *, spawn_error=None):
    # Surface a sanitized, token-free tail of the CLI output so sync failures
    # are diagnosable from backend logs and the API response.
    if spawn_error is not None:
        return "spawn_error: %s" % spawn_error
    output = (result.stdout or "") if result else ""
    if token:
        output = output.replace(token, "***")
    output = " ".join(output.split())
    if len(output) > 300:
        output = "..." + output[-300:]
    prefix = "exit=%s" % (result.returncode if result else "?")
    return "%s %s".strip() % (prefix, output) if output else prefix


def configure_cli(account, revision):
    provider = account["provider"]
    tool = "gh" if provider == "github" else "glab" if provider == "gitlab" else None
    if not tool:
        return None
    executable = shutil.which(tool)
    if not executable:
        return {
            "provider": tool,
            "domain": account["domain"],
            "status": "not_installed",
            "reason_code": "cli_not_installed",
        }

    config_dir = revision / tool
    config_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    environment = os.environ.copy()
    if tool == "gh":
        environment["GH_CONFIG_DIR"] = str(config_dir)
        token_flag = "--with-token"
    else:
        environment["GLAB_CONFIG_DIR"] = str(config_dir)
        token_flag = "--stdin"
    command = [
        executable,
        "auth",
        "login",
        "--hostname",
        account["domain"],
    ]
    flags = cli_login_flags(executable)
    if "--git-protocol" in flags:
        command += ["--git-protocol", "https"]
    command.append(token_flag)
    if "--insecure-storage" in flags:
        command.append("--insecure-storage")

    try:
        result = subprocess.run(
            command,
            input=account["token"] + "\n",
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            timeout=30,
            check=False,
            env=environment,
        )
        spawn_error = None
    except (OSError, subprocess.TimeoutExpired) as exc:
        result = None
        spawn_error = type(exc).__name__
    secure_tree(config_dir)
    if result is None or result.returncode != 0:
        return {
            "provider": tool,
            "domain": account["domain"],
            "status": "failed",
            "reason_code": "cli_auth_failed",
            "detail": cli_failure_detail(
                result, account["token"], spawn_error=spawn_error
            ),
        }
    reason_code = None
    if "--git-protocol" not in flags:
        # Legacy CLIs (e.g. glab 1.2x) cannot select the git protocol at login
        # and default to ssh. Git'"'"'s managed URL rewrites cover this case even
        # if the CLI cannot update its stored protocol preference.
        try:
            preference = subprocess.run(
                [executable, "config", "set", "git_protocol", "https",
                 "--host", account["domain"]],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
                check=False,
                env=environment,
            )
        except (OSError, subprocess.TimeoutExpired):
            preference = None
        if preference is None or preference.returncode != 0:
            reason_code = "cli_git_protocol_failed"
        secure_tree(config_dir)
    return {
        "provider": tool,
        "domain": account["domain"],
        "status": "configured",
        "reason_code": reason_code,
    }


def snapshot(path):
    if not path.exists():
        return None
    return (path.read_bytes(), stat.S_IMODE(path.stat().st_mode))


def restore(path, saved):
    if saved is None:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(path.name + ".restore-" + uuid.uuid4().hex)
    try:
        temporary.write_bytes(saved[0])
        temporary.chmod(saved[1])
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def restore_configurations(backups):
    failed = False
    for path, saved in backups.items():
        try:
            restore(path, saved)
        except OSError:
            failed = True
    if failed:
        raise SyncFailure("credential_rollback_failed")


def strip_managed_blocks(content):
    content = content.replace(LEGACY_PROFILE_BLOCK, "")
    while MANAGED_START in content:
        start = content.index(MANAGED_START)
        end = content.find(MANAGED_END, start)
        if end < 0:
            content = content[:start]
            break
        end += len(MANAGED_END)
        if end < len(content) and content[end] == "\n":
            end += 1
        content = content[:start] + content[end:]
    return content


def update_profile(path, enabled, root, backups):
    with report_io_failure("profile_update_failed"):
        target = path.resolve()
        saved = snapshot(target)
        original = saved[0].decode("utf-8") if saved else ""
        content = managed_profile_content(original, enabled, root)
        if content == original:
            return
        backups.setdefault(target, saved)
        write_file(target, content, saved[1] if saved else 0o600)


def managed_profile_content(original, enabled, root):
    content = strip_managed_blocks(original)
    if enabled:
        if content and not content.endswith("\n"):
            content += "\n"
        content += (
            MANAGED_START
            + "\n"
            + ('"'"'if [ -f %s ]; then\n'"'"' % shlex.quote(str(root / "env.sh")))
            + ('"'"'  . %s\n'"'"' % shlex.quote(str(root / "env.sh")))
            + "fi\n"
            + MANAGED_END
            + "\n"
        )
    return content


def git_config(global_config, *arguments, allow_missing=False):
    environment = os.environ.copy()
    environment["GIT_CONFIG_GLOBAL"] = str(global_config)
    with report_io_failure("git_config_failed"):
        result = subprocess.run(
            ["git", "config", "--global", *arguments],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
            env=environment,
        )
    if result.returncode == 0 or (allow_missing and result.returncode in {1, 5}):
        return
    raise SyncFailure("git_config_failed")


def exact_value_pattern(value):
    special = "\\.^$*+?{}[]|()"
    return "^" + "".join("\\" + char if char in special else char for char in value) + "$"


def update_global_git_config(global_config, include_path, enabled, home):
    if global_config is None:
        return
    if not global_config.exists() and not enabled:
        return
    if not global_config.exists():
        with report_io_failure("git_config_failed"):
            write_file(global_config, "", 0o600)
    git_config(
        global_config,
        "--unset-all",
        "include.path",
        exact_value_pattern(str(include_path)),
        allow_missing=True,
    )
    git_config(
        global_config, "--unset-all", "include.path",
        exact_value_pattern(str(home / ".wecode/git-auth/current/gitconfig")),
        allow_missing=True,
    )
    legacy_askpass = str(home / ".wecode" / "git-askpass.sh")
    git_config(
        global_config,
        "--unset-all",
        "core.askPass",
        exact_value_pattern(legacy_askpass),
        allow_missing=True,
    )
    if enabled:
        git_config(global_config, "--add", "include.path", str(include_path))


def read_previous_domains(current, revisions):
    if not current.is_symlink():
        return []
    try:
        target = current.resolve(strict=True)
        target.relative_to(revisions.resolve())
        manifest = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
        return list(manifest.get("domains", []))
    except (OSError, ValueError, json.JSONDecodeError):
        return []


def remove_legacy_files(home, warnings):
    for path in (
        home / ".wecode" / "git-token-env",
        home / ".wecode" / "git-askpass.sh",
    ):
        try:
            path.unlink(missing_ok=True)
        except OSError:
            warnings.append("legacy_cleanup_failed")
    legacy_root = home / ".wecode" / "git-auth"
    try:
        if legacy_root.exists():
            shutil.rmtree(legacy_root)
    except OSError:
        warnings.append("legacy_cleanup_failed")


def configured_cli_exports(cli_results, root):
    providers = {
        result["provider"]
        for result in cli_results
        if result["status"] == "configured"
    }
    lines = ["#!/bin/sh"]
    if "gh" in providers:
        lines.append('"'"'export GH_CONFIG_DIR=%s'"'"' % shlex.quote(str(root / "current" / "gh")))
    if "glab" in providers:
        lines.append('"'"'export GLAB_CONFIG_DIR=%s'"'"' % shlex.quote(str(root / "current" / "glab")))
    return "\n".join(lines) + "\n" if len(lines) > 1 else ""


def clear_managed_state(home, root, current, revisions, global_config, profile_paths):
    previous_domains = previous_account_domains(home, current, revisions, global_config)
    backups = {global_config: snapshot(global_config)} if global_config is not None else {}
    removed_root = None
    try:
        if root.exists():
            removed_root = root.with_name(root.name + ".removed-" + uuid.uuid4().hex)
            os.replace(root, removed_root)
        update_global_git_config(
            global_config,
            root / "current" / "gitconfig",
            False,
            home,
        )
        for path in profile_paths:
            if path.exists():
                update_profile(path, False, root, backups)
        warnings = []
        if removed_root:
            shutil.rmtree(removed_root)
        if global_config is not None:
            remove_legacy_files(home, warnings)
        return previous_domains, warnings
    except Exception:
        try:
            restore_configurations(backups)
        finally:
            if removed_root and removed_root.exists() and not root.exists():
                os.replace(removed_root, root)
        raise


def stage_accounts(home, root, staging, accounts):
    tokens_dir = staging / "tokens"
    identities_dir = staging / "identities"
    tokens_dir.mkdir(mode=0o700)
    identities_dir.mkdir(mode=0o700)

    credentials = {}
    identity_paths = {}
    identity_warnings = []
    for account in accounts:
        key = hashlib.sha256(account["domain"].encode("utf-8")).hexdigest()[:24]
        token_path = tokens_dir / key
        write_file(token_path, account["token"], 0o600)
        credentials[account["domain"]] = {
            "username": account["username"],
            "token_file": "tokens/" + key,
        }
        if account.get("identity_name") and account.get("identity_email"):
            identity_path = identities_dir / (key + ".gitconfig")
            write_file(
                identity_path,
                identity_source(account["identity_name"], account["identity_email"]),
                0o600,
            )
            identity_paths[account["domain"]] = (
                root / "current" / "identities" / (key + ".gitconfig")
            )
        else:
            identity_warnings.append(account["domain"])

    manifest = {
        "version": 1,
        "domains": [account["domain"] for account in accounts],
        "credentials": credentials,
    }
    write_file(staging / "manifest.json", json.dumps(manifest, separators=(",", ":")), 0o600)
    write_file(staging / "credential-helper", credential_helper_source(), 0o700)
    write_file(staging / "gitconfig", build_git_config(accounts, identity_paths, root), 0o600)

    environment = os.environ.copy()
    environment["HOME"] = str(home)
    validation = subprocess.run(
        ["git", "config", "--file", str(staging / "gitconfig"), "--list", "--null"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
        env=environment,
    )
    if validation.returncode != 0:
        raise SyncFailure("managed_git_config_invalid")

    cli_results = []
    for account in accounts:
        cli_result = configure_cli(account, staging)
        if cli_result:
            cli_results.append(cli_result)

    secure_tree(staging)
    return cli_results, identity_warnings


def publish_accounts(home, root, current, revision, global_config, profile_paths, cli_results):
    env_path = root / "env.sh"
    tracked_paths = [path for path in (global_config, env_path) if path is not None]
    backups = {path: snapshot(path) for path in tracked_paths}
    next_link = root / (".current-" + uuid.uuid4().hex)
    try:
        include_path = root / "current" / "gitconfig"
        update_global_git_config(global_config, include_path, True, home)
        env_source = configured_cli_exports(cli_results, root)
        if env_source:
            write_file(env_path, env_source, 0o600)
        else:
            env_path.unlink(missing_ok=True)
        for path in profile_paths:
            if path == home / ".profile" or path.exists():
                update_profile(path, bool(env_source), root, backups)

        next_link.symlink_to(revision.relative_to(root))
        os.replace(next_link, current)
    except Exception:
        try:
            restore_configurations(backups)
        finally:
            next_link.unlink(missing_ok=True)
        raise


def apply_accounts(home, root, current, revisions, global_config, profile_paths, accounts):
    previous_domains = previous_account_domains(home, current, revisions, global_config)
    revision_name = "%d-%s" % (int(time.time()), uuid.uuid4().hex)
    staging = revisions / (".staging-" + revision_name)
    revision = revisions / revision_name
    with ExitStack() as cleanup:
        with report_io_failure("credential_stage_failed"):
            staging.mkdir(parents=True, mode=0o700)
            cleanup.callback(shutil.rmtree, staging, ignore_errors=True)
            cli_results, identity_warnings = stage_accounts(home, root, staging, accounts)
            os.replace(staging, revision)
            cleanup.callback(shutil.rmtree, revision, ignore_errors=True)
        with report_io_failure("credential_publish_failed"):
            publish_accounts(home, root, current, revision, global_config, profile_paths, cli_results)
        cleanup.pop_all()

    warnings = []
    if global_config is not None:
        remove_legacy_files(home, warnings)
    try:
        children = list(revisions.iterdir())
    except OSError:
        warnings.append("stale_cleanup_failed")
        children = []
    for child in children:
        if child == revision:
            continue
        try:
            if child.is_dir():
                shutil.rmtree(child)
            else:
                child.unlink()
        except OSError:
            warnings.append("stale_cleanup_failed")

    return {
        "synced_domains": [account["domain"] for account in accounts],
        "removed_domains": sorted(set(previous_domains) - {account["domain"] for account in accounts}),
        "identity_warning_domains": identity_warnings,
        "cli": cli_results,
        "warnings": sorted(set(warnings)),
    }


def previous_account_domains(home, current, revisions, global_config):
    if global_config is not None and not current.is_symlink():
        legacy = home / ".wecode" / "git-auth"
        return read_previous_domains(legacy / "current", legacy / "revisions")
    return read_previous_domains(current, revisions)


def private_directory(path):
    with report_io_failure("credential_directory_unwritable"):
        if path.is_symlink() or (path.exists() and not path.is_dir()):
            fail("credential_directory_invalid")
        path.mkdir(parents=True, exist_ok=True, mode=0o700)
        ensure_mode(path, 0o700)


def validate_legacy_store(root, error_code="legacy_credentials_unmanaged"):
    if not root.exists():
        return
    current = root / "current"
    try:
        if not current.is_symlink():
            raise ValueError
        current.resolve(strict=True).relative_to((root / "revisions").resolve(strict=True))
        manifest = json.loads((current / "manifest.json").read_text(encoding="utf-8"))
        if manifest.get("version") != 1 or not isinstance(manifest.get("credentials"), dict):
            raise ValueError
        if any(child.name not in {"current", "revisions", "env.sh"} for child in root.iterdir()):
            raise ValueError
    except (OSError, ValueError, TypeError, AttributeError):
        fail(error_code)


def validate_target_store(root):
    if not root.exists():
        return
    if not root.is_dir() or any(
        child.name not in {"current", "revisions", "env.sh"} for child in root.iterdir()
    ):
        fail("credential_directory_invalid")
    if (root / "current").exists() or (root / "current").is_symlink():
        validate_legacy_store(root, "credential_directory_invalid")


def acquire_lock(stack, path):
    with report_io_failure("credential_lock_failed"):
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        lock = stack.enter_context(os.fdopen(descriptor, "r+"))
        if not stat.S_ISREG(os.fstat(lock.fileno()).st_mode):
            fail("credential_lock_invalid")
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fail("sync_in_progress")


def reconcile():
    raw_payload = os.environ.pop(SECRET_ENV, "")
    if not raw_payload:
        fail("credential_payload_missing")
    try:
        payload = json.loads(raw_payload)
        accounts = payload.get("accounts", []) if isinstance(payload, dict) else None
        if not isinstance(accounts, list):
            raise ValueError
    except (TypeError, ValueError):
        fail("credential_payload_invalid")
    raw_payload = None
    if accounts and not shutil.which("git"):
        fail("git_not_found")

    try:
        home, workbench, root, isolated = credential_paths()
    except ValueError:
        fail("invalid_workbench_home")
    private_directory(workbench)
    private_directory(workbench / "runtime")
    private_directory(workbench / "runtime" / "git-auth")
    if root.is_symlink():
        fail("credential_directory_invalid")
    legacy_root = home / ".wecode" / "git-auth"
    if not isolated and (legacy_root.is_symlink() or legacy_root.parent.is_symlink()):
        fail("credential_directory_invalid")
    revisions = root / "revisions"
    current = root / "current"
    global_config = None if isolated else home / ".gitconfig"
    profile_paths = [] if isolated else [
        home / ".profile",
        home / ".bashrc",
        home / ".bash_profile",
        home / ".zshrc",
    ]
    with ExitStack() as stack:
        acquire_lock(stack, workbench / "runtime" / "git-auth" / "sync.lock")
        legacy_lock = home / ".wecode" / "git-auth-sync.lock"
        if not isolated and (legacy_root.exists() or legacy_lock.exists()):
            acquire_lock(stack, legacy_lock)
            validate_legacy_store(legacy_root)
        validate_target_store(root)
        if not accounts:
            with report_io_failure("credential_publish_failed"):
                removed_domains, warnings = clear_managed_state(
                    home,
                    root,
                    current,
                    revisions,
                    global_config,
                    profile_paths,
                )
            return {
                "synced_domains": [],
                "removed_domains": removed_domains,
                "identity_warning_domains": [],
                "cli": [],
                "warnings": warnings,
            }

        private_directory(root)
        private_directory(revisions)
        return apply_accounts(
            home,
            root,
            current,
            revisions,
            global_config,
            profile_paths,
            accounts,
        )


def main():
    os.umask(0o077)
    try:
        result = reconcile()
    except SyncFailure as exc:
        fail(str(exc))
    except Exception:
        fail("credential_apply_failed")
    emit(result)


main()'"##,
            post_processor: Some("json"),
        }),
        _ => None,
    }
}

#[test]
fn credential_sync_keeps_reconciliation_in_one_script_argument() {
    let command = lookup("sync_git_credentials").unwrap().command;
    let argv = super::build_local_device_command_argv(command, &[]).unwrap();
    assert_eq!(argv.len(), 3);
    assert_eq!(&argv[..2], ["python3", "-c"]);
    assert!(argv[2].contains("def reconcile():"));
    assert!(argv[2].contains("def validate_legacy_store("));
    assert!(argv[2].contains("def validate_target_store("));
    assert!(argv[2].ends_with("main()"));
}
