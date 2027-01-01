---
sidebar_position: 1
---

# Personal browser sessions for Activepieces

[中文操作步骤](README.zh.md)

Each person has a private display, a separate Electron process and an ephemeral browser partition. The HTTPS broker dispatches by an opaque personal read key. The assistant cannot choose a user, URL, script or click target.

## Members

1. Sign in personally in your dedicated window. Open the target page, choose **连接 → 确认账号** and check the displayed account and site before allowing read access.
2. Select **连接 → 查看个人密钥**. Enter this key only in the credential form. Keep passwords, cookies and keys out of chat.
3. In WeWork open **My assistants → Assistant details → Manage assistant → Connections → Connector marketplace**. Find the sample browser approvals connector, select the approval list tool, install it for this assistant and save your own key.
4. In a private assistant chat ask for your first page of pending approvals. Verify IDs, states and timestamps. A watch can track new rows and changed timestamps on that query and page after its initial baseline. It never approves a request.
5. When login expires, select **连接 → 登录或更换会话** and confirm your account again. A live worker and broker connection retain the key across reauthentication. After a restart or key rotation, update the credential in WeWork.

Disconnecting in WeWork revokes that installation. In the browser, **更新个人密钥** invalidates the previous key. **断开连接** destroys the browser session too. Leaving the process also disconnects the session. Never share displays or keys.

## Platform setup

Use Node.js 24, the repository's Electron 43 and a protected Unix socket. The host must provide private graphical sessions and access control. The browser, runtime and assistant executor must all run on always-on hosts to keep monitoring while the user's computer is off.

Start each command block at the repository root. Electron has its own pnpm workspace. Install its dependencies before the first build, then build the browser scripts.

```sh
pnpm --dir wework/electron install --frozen-lockfile
pnpm --dir wework/electron run build
```

1. Prepare a broker-owned directory with mode 0750. Restrict group access to authorized workers. Protect all parent directories and allow only the broker to read its TLS key. Forward TCP port 443 on the trusted private DNS name to port 8443 on loopback. Allow inbound connections only from the Piece Runtime. Disable logging of credentials, pages and response bodies.

```sh
export PIECE_BROWSER_SOCKET=/run/wegent-reader/session.sock
export PIECE_BROWSER_TLS_CERT=/secure/reader.crt
export PIECE_BROWSER_TLS_KEY=/secure/reader.key
node packages/activepieces/browser/broker.mjs
```

2. Provision a non-root OS account and private display for each person. Inject these settings into that session. Use exact origins without trailing slashes. Login and optional static asset origins (`PIECE_BROWSER_ASSET_ORIGINS`) accept comma-separated HTTPS origins. For an HTTP-only intranet site, set `PIECE_BROWSER_TRUSTED_HTTP_ORIGIN` equal to the exact site origin only after accepting the cleartext risk. Login origins always require HTTPS. The display name is a consistency check. Isolation and authorization must remain in place.

```sh
export PIECE_BROWSER_SOCKET=/run/wegent-reader/session.sock
export PIECE_BROWSER_ORIGIN=https://work.example.internal
export PIECE_BROWSER_LOGIN_ORIGINS=https://sso.example.internal
export PIECE_BROWSER_OWNER_LABEL='Your display name'
pnpm --dir wework/electron exec electron ../../packages/activepieces/browser/main.mjs
```

3. Build in a trusted environment. Start at the repository root. Use a host whose TLS certificate and DNS name the runtime can verify. Review the code, host, version, read-only operation and selected outputs before publishing.

```sh
cd packages/activepieces/examples/browser-approvals
npm ci --include=dev --ignore-scripts
npm run build -- reader.example.internal
cat dist/review.json changes.json
node ../../runtime/import.mjs publish dist dist/review.json \
  ../../runtime/library ../../runtime/directory/private changes.json
```

The runtime reads the library. The installer reads the directory including the private descriptors or a separate directory specified by `PIECE_PERSONAL_DIR`. Both mounts are read-only. Members can now search and install independently. Withdrawing a descriptor blocks new installations. Existing installations remain pinned. Revoke the service grants as well if emergency suspension is necessary.

## Other sites

Set `PIECE_BROWSER_PROFILE` on both sides to the absolute path of a local module reviewed by the operator. The [default reader](profiles/approvals.mjs) targets a synthetic approvals page. Keep site routes, selectors and account checks in the private deployment module outside the repository. Export a default object with a display name, fixed path, sign-in route, verification parameters, query parser, read operation, refresh checks and field extraction. Give each site a distinct service address and socket. Supply a corresponding Activepieces action. No assistant or authorization code changes are necessary.

The synthetic approvals example accepts up to 128 rows per page, matching the watch limit. It rejects an oversized page in full without truncating the data. It also rejects unsupported request methods, unexpected origins, unrecognized layouts and ambiguous refreshes. An unsuccessful read never counts as an empty page.

Each session serves one read at a time. An invalid key returns 401, an identity mismatch returns 403, a session replaced or disconnected during a read returns 409, and overload returns 429. An expired login returns `login_required` and leaves the watch checkpoint intact. Validate the actual site and sign-in flow before deployment.
