import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createNativeAccountFixture } from './native-account-runtime-isolation.mjs'
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const run = promisify(execFile)

export async function seedHistoricalAccountAuth(cloud, mode, id) {
  const { stdout } = await run(
    'uv',
    [
      'run',
      'python',
      join(repository, 'wework/e2e/desktop/fixtures/historical-account-auth.py'),
      mode,
      String(id),
    ],
    { cwd: join(repository, 'backend'), env: cloud.backendEnv }
  )
  const result = JSON.parse(stdout.trim())
  if (mode === 'native-expired') {
    if (result.expired !== true) throw new Error('Historical Native expiry was not seeded')
    return result
  }
  if (!(result.removed > 0)) throw new Error('Historical account-auth fixture was not seeded')
}

export async function createAccountAuthFixture({
  resultDir,
  homePath,
  fixtureRoot,
  slug,
  secret,
  oauthSecret,
  transferSecret,
  recordPythonRuntime = false,
  recordQrScopes = false,
  recordManagedBrowser = false,
  accountConnectorSlugs,
}) {
  await mkdir(join(fixtureRoot, '.codex-plugin'), { recursive: true })
  await mkdir(join(fixtureRoot, 'scripts'), { recursive: true })
  if (recordPythonRuntime) await createNativeAccountFixture(resultDir, fixtureRoot)
  if (recordQrScopes) await createQrScopeFixture(fixtureRoot, homePath, secret)
  if (recordManagedBrowser) await createManagedBrowserFixture(fixtureRoot, homePath)
  await writeFile(
    join(fixtureRoot, 'scripts/legacy-auth.py'),
    `import json, os, sys
from pathlib import Path
source = Path.home() / "account-auth-synthetic.json"
assert os.environ.get("WEGENT_PLUGIN_AUTH_BROKER"), "Local auth did not receive the broker"
if sys.argv[1:] == ["login"]:
    (Path.home() / "account-auth-login-attempted").touch()
    source.write_text(json.dumps({"username":"alice@example.test","password":"${secret}-updated"}))
elif sys.argv[1:] == ["logout"]:
    if (Path.home() / "account-auth-fail-logout").exists():
        print(json.dumps({"status":"error"}))
        sys.exit(0)
    source.unlink(missing_ok=True)
else:
    assert sys.argv[1:] == ["health"]
print(json.dumps({"status":"ok" if sys.argv[1] != "health" or source.exists() else "need_login"}))
`
  )
  await writeFile(
    join(fixtureRoot, 'scripts/conversation-qr.py'),
    `import base64, json, sys
from pathlib import Path
approval = Path.home() / "conversation-qr-approved"
action = sys.argv[1]
with (Path.home() / "conversation-qr-events.jsonl").open("a") as log:
    log.write(json.dumps({"action": action, "revision": sys.argv[2] if len(sys.argv) > 2 else "original"}) + "\\n")
if action == "health":
    if (Path.home() / "conversation-qr-health-fail").exists() and (Path.home() / "conversation-qr-health-fail").read_text() == "throw":
        raise RuntimeError("E2E_QR_HEALTH_FAILED")
    result = {"status": "error", "hint": "E2E_QR_HEALTH_FAILED"} if (Path.home() / "conversation-qr-health-fail").exists() else {"status": "ok" if approval.exists() else "need_login"}
elif action == "logout":
    approval.unlink(missing_ok=True)
    result = {"status": "ok"}
else:
    assert action in ("start", "poll")
    if (Path.home() / "conversation-qr-fail").exists():
        print(json.dumps({"status": "error", "hint": "E2E_QR_START_FAILED"}))
        sys.exit(0)
    qr = Path.home() / "conversation-qr.png"
    qr.write_bytes(base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII="))
    result = {"status": "ok" if approval.exists() else "waiting_scan", "qr_path": str(qr)}
    phase = Path.home() / "conversation-qr-phase"
    if action == "poll" and phase.exists():
        result["status"] = phase.read_text()
print(json.dumps(result))
`
  )
  await writeFile(
    join(fixtureRoot, '.codex-plugin/plugin.json'),
    JSON.stringify({
      name: slug,
      version: '1.0.0',
      description: 'Synthetic account reuse regression',
      interface: {
        displayName: 'Account authentication E2E',
        shortDescription: 'Synthetic provider',
      },
      connectors: [
        ...(recordManagedBrowser
          ? [
              {
                slug: 'isolated',
                authPolicy: 'optional',
                localAuth: {
                  kind: 'browser_oauth',
                  health: ['node', 'scripts/isolated-login.mjs', 'health'],
                  start: ['node', 'scripts/isolated-login.mjs', 'start'],
                  logout: ['node', 'scripts/isolated-login.mjs', 'logout'],
                  managedRecovery: { sourceDirectoryEnvironment: 'AUTH_DIR' },
                },
                accountAuth: {
                  protocolVersion: 1,
                  credentialType: 'oauth2',
                  adapter: 'scripts/isolated-auth.py',
                  oauth2: ['authorize', 'revoke'],
                  exportMode: 'exclusive',
                  localEnvironment: { AUTH_DIR: { type: 'directory' } },
                },
              },
            ]
          : []),
        ...(recordQrScopes
          ? [
              {
                slug: 'scoped-qr',
                authPolicy: 'optional',
                localAuth: {
                  kind: 'local_qr',
                  health: ['node', 'scripts/scoped-qr.mjs', 'health'],
                  start: ['node', 'scripts/scoped-qr.mjs', 'start'],
                  poll: ['node', 'scripts/scoped-qr.mjs', 'poll'],
                  logout: ['node', 'scripts/scoped-qr.mjs', 'logout'],
                },
                accountAuth: {
                  protocolVersion: 1,
                  credentialType: 'password',
                  adapter: 'scripts/scoped-qr-auth.py',
                },
              },
            ]
          : []),
        ...(recordPythonRuntime
          ? [
              {
                slug: 'native',
                displayName: 'Native runtime isolation E2E',
                authPolicy: 'optional',
                localAuth: {
                  kind: 'browser_oauth',
                  health: ['node', 'scripts/native-login.mjs', 'health'],
                  start: ['node', 'scripts/native-login.mjs', 'start'],
                },
                accountAuth: {
                  protocolVersion: 1,
                  credentialType: 'oauth2',
                  adapter: 'scripts/native-auth.mjs',
                  oauth2: ['authorize', 'revoke'],
                },
              },
            ]
          : []),
        {
          slug: 'conversation-qr',
          displayName: 'Conversation QR E2E',
          authPolicy: 'on_use',
          localAuth: {
            kind: 'local_qr',
            health: [
              process.platform === 'win32' ? 'python' : 'python3',
              'scripts/conversation-qr.py',
              'health',
            ],
            start: [
              process.platform === 'win32' ? 'python' : 'python3',
              'scripts/conversation-qr.py',
              'start',
            ],
            poll: [
              process.platform === 'win32' ? 'python' : 'python3',
              'scripts/conversation-qr.py',
              'poll',
            ],
            logout: [
              process.platform === 'win32' ? 'python' : 'python3',
              'scripts/conversation-qr.py',
              'logout',
            ],
            pollIntervalSeconds: 1,
          },
        },
        {
          slug: 'mail',
          displayName: 'git.one.example',
          authorizationGroup: { id: 'sites', displayName: 'Authentication sites' },
          authPolicy: 'on_install',
          localAuth: {
            kind: 'browser_oauth',
            health: [
              process.platform === 'win32' ? 'python' : 'python3',
              'scripts/legacy-auth.py',
              'health',
            ],
            start: [
              process.platform === 'win32' ? 'python' : 'python3',
              'scripts/legacy-auth.py',
              'login',
            ],
            logout: [
              process.platform === 'win32' ? 'python' : 'python3',
              'scripts/legacy-auth.py',
              'logout',
            ],
          },
          accountAuth: {
            protocolVersion: 1,
            credentialType: 'password',
            adapter: 'scripts/account-auth.py',
          },
        },
        {
          slug: 'oauth',
          displayName: 'git.two.example',
          authorizationGroup: { id: 'sites', displayName: 'Authentication sites' },
          authPolicy: 'optional',
          accountAuth: {
            protocolVersion: 1,
            credentialType: 'oauth2',
            adapter: 'scripts/oauth-auth.py',
            oauth2: ['authorize', 'refresh', 'revoke'],
          },
        },
        {
          slug: 'transfer',
          displayName: 'git.three.example',
          authorizationGroup: { id: 'sites', displayName: 'Authentication sites' },
          authPolicy: 'optional',
          accountAuth: {
            protocolVersion: 1,
            credentialType: 'oauth2',
            adapter: 'scripts/transfer-auth.py',
            oauth2: ['revoke'],
            exportMode: 'exclusive',
          },
        },
      ].filter(
        connector =>
          !accountConnectorSlugs ||
          !connector.accountAuth ||
          accountConnectorSlugs.includes(connector.slug)
      ),
    })
  )
  await writeFile(
    join(fixtureRoot, 'scripts/provider.py'),
    `
import json, sys, time
from pathlib import Path
def export_gate_token(gate):
    try:
        return gate.read_text()
    except FileNotFoundError:
        return None
def export():
    ${recordPythonRuntime ? `(Path.home() / "account-auth-python-runtime.json").write_text(json.dumps({"executable": sys.executable, "prefix": sys.base_prefix, "version": sys.version.split()[0]}))` : 'pass'}
    (Path.home() / "account-auth-export-attempted").write_text("attempted")
    credential = json.loads((Path.home() / "account-auth-synthetic.json").read_text())
    gate = Path.home() / "account-auth-export-held"
    token = export_gate_token(gate)
    if token is not None:
        (Path.home() / "account-auth-export-inflight").write_text(token)
        deadline = time.monotonic() + 30
        while export_gate_token(gate) == token:
            if time.monotonic() >= deadline:
                raise TimeoutError("Synthetic credential export was not released")
            time.sleep(0.05)
    if (Path.home() / "account-auth-export-rejected").exists():
        from wegent_plugin_auth import AuthError
        raise AuthError("plugin_auth_source_missing", stage="export", credential_effect="none")
    return credential
def execute(credential, arguments):
    expected = Path(${JSON.stringify(join(resultDir, 'account-provider-current-password'))})
    if (
        credential["username"] == "alice@example.test"
        and expected.exists()
        and credential["password"] != expected.read_text()
    ):
        from wegent_plugin_auth import AuthError
        print("provider rejected the old account", end="")
        raise AuthError("plugin_auth_reconnect_required", stage="run", credential_effect="none")
    assert credential["password"] in ("${secret}", "${secret}-updated")
    print(json.dumps({"account": credential["username"], "result": "cloud-account-updated" if credential["password"].endswith("-updated") else "cloud-account-read"}))
    return 0
`
  )
  await writeFile(
    join(fixtureRoot, 'scripts/account-auth.py'),
    `
import sys
import provider
from wegent_plugin_auth import AccountAuthAdapter
adapter = AccountAuthAdapter(connector_slug="mail", credential_type="password",
    export=provider.export, account_id=lambda value:value["username"],
    execute=provider.execute, allowed_commands=("read",))
raise SystemExit(adapter.main(sys.argv[1:]))
`
  )
  await writeFile(
    join(fixtureRoot, 'scripts/oauth-auth.py'),
    `
import json, os, sys, time
from pathlib import Path
from wegent_plugin_auth import AccountAuthAdapter
def authorize():
    Path(${JSON.stringify(join(resultDir, 'oauth-source-executor.pid'))}).write_text(str(os.getppid()))
    return {"account":"oauth@example.test", "access_token":"synthetic-expired-access",
        "refresh_token":"${oauthSecret}", "expires_at":time.time()-1}
def refresh(credential):
    assert credential["refresh_token"] == "${oauthSecret}"
    Path(${JSON.stringify(join(resultDir, 'oauth-provider-refreshed.marker'))}).write_text(str(os.getppid()))
    return {"access_token":"synthetic-refreshed-access", "refresh_token":"${oauthSecret}-rotated", "expires_at":time.time()+3600}
def revoke(credential):
    assert credential["refresh_token"] == "${oauthSecret}-rotated"
    Path(${JSON.stringify(join(resultDir, 'oauth-provider-revoked.marker'))}).write_text("revoked")
def execute(credential, arguments):
    assert "refresh_token" not in credential
    assert credential["access_token"] == "synthetic-refreshed-access"
    print(json.dumps({"account":credential["account"], "result":"oauth-cloud-read"}))
    return 0
def export_local():
    value = json.loads((Path.home() / "account-oauth-synthetic.json").read_text())
    Path(${JSON.stringify(join(resultDir, 'oauth-source-executor.pid'))}).write_text(str(os.getppid()))
    return value
adapter = AccountAuthAdapter(connector_slug="oauth", credential_type="oauth2", export=export_local,
    account_id=lambda value:value["account"], execute=execute, allowed_commands=("read",),
    authorize=authorize, refresh=refresh, revoke=revoke)
raise SystemExit(adapter.main(sys.argv[1:]))
`
  )
  await writeFile(
    join(fixtureRoot, 'scripts/oauth-cli.py'),
    `
import sys
from pathlib import Path
from wegent_plugin_auth import delegate_cloud_command
result = delegate_cloud_command(Path(__file__).resolve().parents[1], "oauth", sys.argv[1:])
assert result is not None
raise SystemExit(result)
`
  )
  const transferSource = join(homePath, 'account-transfer-synthetic.json')
  const transferReceipt = join(resultDir, 'transfer-detached.marker')
  const transferFence = join(resultDir, 'transfer-aborted.marker')
  await writeFile(
    join(fixtureRoot, 'scripts/transfer-auth.py'),
    `
import json, sys
from pathlib import Path
from wegent_plugin_auth import AccountAuthAdapter, SourceChanged
source = Path(${JSON.stringify(transferSource)})
receipt = Path(${JSON.stringify(transferReceipt)})
fence = Path(${JSON.stringify(transferFence)})
def export():
    return json.loads(source.read_text())
def detach(migration_id, credential):
    if fence.exists() and fence.read_text() == migration_id:
        raise SourceChanged()
    # Inject the source change at the ownership boundary, after escrow exists.
    # Export may legitimately be followed by a rejected staging request.
    if not fence.exists() and source.exists():
        current = json.loads(source.read_text())
        rotated = {**current, "refresh_token":"${transferSecret}-rotated"}
        source.write_text(json.dumps(rotated))
    if source.exists() and json.loads(source.read_text()) != credential:
        fence.write_text(migration_id)
        raise SourceChanged()
    assert credential["refresh_token"] == "${transferSecret}-rotated"
    if receipt.exists():
        assert receipt.read_text() == migration_id
        assert not source.exists()
        return
    assert json.loads(source.read_text()) == credential
    source.unlink()
    receipt.write_text(migration_id)
    raise RuntimeError("synthetic interruption after durable detach")
def execute(credential, arguments):
    assert "refresh_token" not in credential and "provider_private" not in credential
    assert credential["access_token"] == "synthetic-transfer-access"
    print(json.dumps({"account":credential["account"],"result":"transfer-cloud-read"}))
    return 0
adapter = AccountAuthAdapter(connector_slug="transfer", credential_type="oauth2", export=export,
    account_id=lambda value:value["account"], execute=execute, allowed_commands=("read",),
    detach=detach, revoke=lambda credential:None)
raise SystemExit(adapter.main(sys.argv[1:]))
`
  )
  await writeFile(
    join(fixtureRoot, 'scripts/transfer-cli.py'),
    `
import sys
from pathlib import Path
from wegent_plugin_auth import delegate_cloud_command
result = delegate_cloud_command(Path(__file__).resolve().parents[1], "transfer", sys.argv[1:])
assert result is not None
raise SystemExit(result)
`
  )
  await writeFile(
    join(fixtureRoot, 'scripts/cli.py'),
    `
import sys
from pathlib import Path
from wegent_plugin_auth import delegate_cloud_command
import provider
delegated = delegate_cloud_command(Path(__file__).resolve().parents[1], "mail", sys.argv[1:])
raise SystemExit(delegated if delegated is not None else provider.execute(provider.export(), sys.argv[1:]))
`
  )
  await writeFile(
    join(fixtureRoot, 'scripts/native-cli.py'),
    `
import os, sys
from pathlib import Path
from wegent_plugin_auth import delegate_cloud_command
assert os.environ.get("WEGENT_PLUGIN_AUTH_MODE") == "local", "Expected a real local conversation"
result = delegate_cloud_command(Path(__file__).resolve().parents[1], "mail", sys.argv[1:], account_id="alice@example.test")
assert result is not None
raise SystemExit(result)
`
  )
  await run(
    'uv',
    ['run', '--no-project', 'python', 'sdk/plugin-auth/tool.py', 'vendor', fixtureRoot],
    { cwd: repository }
  )
  await mkdir(homePath, { recursive: true })
  await writeFile(
    transferSource,
    JSON.stringify({
      account: 'transfer@example.test',
      access_token: 'synthetic-transfer-access',
      refresh_token: transferSecret,
      provider_private: { persistent_code: transferSecret },
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }),
    { mode: 0o600 }
  )
  const oauthSource = join(homePath, 'account-oauth-synthetic.json')
  await writeFile(
    oauthSource,
    JSON.stringify({
      account: 'oauth@example.test',
      access_token: 'synthetic-expired-access',
      refresh_token: oauthSecret,
      expires_at: 1,
    }),
    { mode: 0o600 }
  )
  const sourceAuth = join(homePath, 'account-auth-synthetic.json')
  await writeFile(
    sourceAuth,
    JSON.stringify({ username: 'alice@example.test', password: secret }),
    { mode: 0o600 }
  )

  return { sourceAuth, oauthSource, transferSource, transferReceipt, transferFence }
}

async function createManagedBrowserFixture(root, home) {
  // A previous transfer left an account receipt, but this device has no grant.
  await writeFile(join(home, 'isolated-receipt'), 'isolated@example.test')
  await writeFile(
    join(root, 'scripts/isolated-probe.py'),
    `import json
from pathlib import Path
from wegent_plugin_auth import AuthError, error_result, run_account_command
account = (Path.home() / "isolated-receipt").read_text()
try:
    run_account_command(Path(__file__).resolve().parents[1], "isolated", ["health"], account_id=account)
except AuthError as error:
    result = error_result(error, stage="source_probe")
    assert result["code"] == "plugin_auth_device_not_granted", result["code"]
    result.update(localAvailable=None, managedState="unavailable", probeOutcome="confirmed")
    print(json.dumps(result))
    (Path.home() / "isolated-denied").touch()
else:
    raise AssertionError("Unbound device unexpectedly executed a managed command")
`
  )
  await writeFile(
    join(root, 'scripts/isolated-login.mjs'),
    `import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const home = ${JSON.stringify(home)}
const context = JSON.parse(process.env.WEGENT_PLUGIN_AUTH_CONTEXT ?? '{}')
const directory = context.source_configuration?.AUTH_DIR
const source = directory && join(directory, 'credential.json')
const action = process.argv[2]
if (action === 'health' && !source && existsSync(join(home, 'isolated-receipt'))) {
  execFileSync(process.platform === 'win32' ? 'python' : 'python3',
    [join(import.meta.dirname, 'isolated-probe.py')], { stdio: 'inherit' })
  process.exit(1)
}
const save = (path, origin) => writeFileSync(path, JSON.stringify({
  account: 'isolated@example.test',
  access_token: 'synthetic-' + origin + '-access',
  refresh_token: 'synthetic-' + origin + '-refresh',
  expires_at: Date.now() / 1000 + 3600,
}), { mode: 0o600 })
// Only a separately provisioned local profile supports ordinary CLI login.
const profile = join(home, 'isolated-local')
const local = !source && !context.attempt_id && context.action_scope !== 'managed' && existsSync(profile)
if (local) {
  const session = join(profile, 'credential.json')
  if (action === 'start') {
    appendFileSync(join(profile, 'starts'), 'start\\n')
    save(session, 'local')
  }
  if (action === 'logout') rmSync(session, { force: true })
  const ready = existsSync(session)
  console.log(JSON.stringify(action === 'health' ? {
    status: ready ? 'ok' : 'need_login', actionScope: 'local', localAvailable: ready,
    probeOutcome: ready ? 'confirmed' : 'reauth_required',
  } : { status: 'ok' }))
} else if (action === 'start') {
  if (!source || context.purpose !== 'managed_recovery') throw new Error('Missing isolated authorization context')
  mkdirSync(directory, { recursive: true })
  save(source, 'isolated')
  appendFileSync(join(home, 'isolated-browser-events.jsonl'), JSON.stringify({ attemptId: context.attempt_id, source }) + '\\n')
  const gate = join(home, 'isolated-browser-held')
  const deadline = Date.now() + 10_000
  while (existsSync(gate)) {
    if (Date.now() > deadline) throw new Error('Isolated browser was not released')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
if (action === 'logout' && source) rmSync(source, { force: true })
const ready = source && existsSync(source) && JSON.parse(readFileSync(source, 'utf8')).expires_at > Date.now() / 1000
if (!local) console.log(JSON.stringify({ status: ready || action === 'logout' ? 'ok' : 'need_login', oauth_ready: !!ready, account_id: 'isolated@example.test', attempt_id: context.attempt_id }))
`
  )
  await writeFile(
    join(root, 'scripts/isolated-auth.py'),
    `import json, sys, time
from pathlib import Path
from wegent_plugin_auth import AccountAuthAdapter, AuthError, authorization_context
def source():
    context = authorization_context()
    if not context:
        return Path.home() / "isolated-local" / "credential.json"
    directory = context.get("source_configuration", {}).get("AUTH_DIR")
    if not directory:
        raise AuthError("plugin_auth_source_missing", credential_effect="none")
    return Path(directory) / "credential.json"
def export():
    path = source()
    if not path.exists():
        raise AuthError("plugin_auth_source_missing", credential_effect="none")
    value = json.loads(path.read_text())
    if value["expires_at"] <= time.time():
        raise AuthError("plugin_auth_invalid_expiry", credential_effect="none")
    gate = Path(${JSON.stringify(join(home, 'isolated-export-held'))})
    if gate.exists():
        Path(${JSON.stringify(join(home, 'isolated-export-inflight'))}).write_text(authorization_context()["attempt_id"])
        deadline = time.monotonic() + 10
        while gate.exists():
            if time.monotonic() > deadline:
                raise TimeoutError("Isolated export was not released")
            time.sleep(0.025)
    return value
def detach(migration_id, credential):
    path = source()
    if path.exists():
        assert json.loads(path.read_text()) == credential
        path.unlink()
        if not authorization_context():
            path.with_suffix(".detached").write_text(migration_id)
def revoke(credential):
    assert credential["account"] == "isolated@example.test"
    Path(${JSON.stringify(join(home, 'isolated-revoked'))}).write_text("revoked")
adapter = AccountAuthAdapter(connector_slug="isolated", credential_type="oauth2", export=export,
    account_id=lambda value:value["account"], execute=lambda value,args:0, allowed_commands=("read",),
    authorize=export, revoke=revoke, detach=detach)
raise SystemExit(adapter.main(sys.argv[1:]))
`
  )
}

async function createQrScopeFixture(root, home, secret) {
  await writeFile(
    join(root, 'scripts/scoped-qr.mjs'),
    `import { existsSync, writeFileSync, rmSync, watchFile, unwatchFile } from 'node:fs'
const approved = ${JSON.stringify(join(home, 'scoped-qr-approved'))}
const action = process.argv[2]
if (action === 'start' || (action === 'poll' && existsSync(approved + '.pending'))) {
  console.log(JSON.stringify({ status: 'waiting_scan' }))
} else {
  if (action === 'poll') {
    writeFileSync(approved, process.env.WEGENT_PLUGIN_AUTH_CONTEXT ?? 'local')
    if (existsSync(approved + '.renew')) writeFileSync(approved + '.rotated', 'renewed')
  }
  if (action === 'logout') rmSync(approved, { force: true })
  const status = existsSync(approved) || action === 'logout' ? 'ok' : 'need_login'
  const gate = approved + '.hold'
  if (action === 'poll' && existsSync(gate)) {
    await new Promise(resolve => {
      watchFile(gate, { interval: 25 }, stats => {
        if (stats.nlink) return
        unwatchFile(gate)
        resolve()
      })
      writeFileSync(gate, 'ready', { flag: 'r+' })
    })
  }
  console.log(JSON.stringify({ status }))
}
`
  )
  await writeFile(
    join(root, 'scripts/scoped-qr-auth.py'),
    `import sys
from pathlib import Path
import provider
from wegent_plugin_auth import AccountAuthAdapter, AuthError, require_login
password = ${JSON.stringify(secret)}
def export():
    if not (Path.home() / "scoped-qr-approved").exists():
        raise AuthError("plugin_auth_source_missing", stage="export", credential_effect="none")
    (Path.home() / "scoped-qr-export-attempted").write_text("attempted")
    if (Path.home() / "scoped-qr-export-rejected").exists():
        raise AuthError("plugin_auth_provider_unavailable", stage="export", credential_effect="none")
    (Path.home() / "scoped-qr-exported").write_text("exported")
    rotated = (Path.home() / "scoped-qr-approved.rotated").exists()
    return {"username":"qr@example.test","password":password + ("-updated" if rotated else "")}
def execute(credential, arguments):
    first = Path.home() / "scoped-qr-approved.first"
    if arguments[0] == "retry-read" and first.exists():
        first.unlink()
        require_login(reason_code="synthetic_first_refusal")
    if arguments[0] == "renew-read" and credential["password"] == password:
        require_login(reason_code="synthetic_session_expired", message="private-provider-detail")
    return provider.execute(credential, arguments)
adapter = AccountAuthAdapter(connector_slug="scoped-qr", credential_type="password", export=export,
    account_id=lambda value:value["username"], execute=execute, allowed_commands=("read","renew-read","retry-read"))
raise SystemExit(adapter.main(sys.argv[1:]))
`
  )
}
