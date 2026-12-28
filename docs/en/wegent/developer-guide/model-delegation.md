---
sidebar_position: 21
---

# Sign in with Wegent and run models

English | [简体中文](../../../zh/wegent/developer-guide/model-delegation.md)

A drafting app can ask a user to sign in and use their model quota. Wegent resolves the provider credential on the server and returns model results. The app never needs the user's password or API key. For sign-in alone, use [identity authorization](./external-oauth-integration.md).

## Approvals

1. Open **Developer center** (`/developer`) from the account menu and apply for developer approval.
2. An administrator approves it under Admin → Key management → OAuth apps → Developer and model access reviews.
3. Create or select an active OAuth client. Under **Permissions** in the selected app, explain the purpose of model access and submit the app for a separate review. Users see that purpose during consent. Reapply after changing the configuration or rotating the secret.
4. Users confirm each sign-in. Settings → Authorized apps (`/settings?tab=authorized-apps`) shows one entry per app with the latest session expiry. Withdrawing access there invalidates all sessions and unredeemed codes for that user and app. Administrators can revoke an app or a developer.

Sign-in and model consent share the redirect URL registered under **Security**. **Call history** shows the latest 25 completed calls for the current grant. The app’s **Usage** tab aggregates the latest 25 calls without exposing user identities, prompts or replies. Only provider-reported tokens count. Missing usage is unknown. Background recording starts at deployment and may omit interrupted responses or writes lost to storage failure or overload. It is unsuitable for billing.

```mermaid
flowchart LR
  A[Developer center] --> B{Administrator reviews developer}
  B -->|Approved| C[Register app and redirect URL]
  C --> D[Basic sign-in]
  C --> E[App permissions]
  E --> F{Administrator reviews model scope}
  F -->|Approved| G{User confirms}
  G -->|Accepted| H[Model call using user quota]
  H --> I[Settings · Authorized apps]
  I --> J[View history or revoke]
```

## Integration

Model delegation uses the same registered clients as identity authorization, with separate OAuth 2.0 authorization code endpoints and tokens. Use HTTPS in production. Paths are relative to the Wegent backend.

| Method and path | Purpose |
| --- | --- |
| GET `/api/external/oauth/delegated/authorize` | Open in a system browser |
| POST `/api/external/oauth/delegated/token` | Exchange a code or rotate tokens |
| GET `/api/external/oauth/delegated/userinfo` | Send a bearer token for `sub`, `id` and `user_name` |
| POST `/api/external/oauth/delegated/revoke` | Submit either token as `token` to revoke just that session’s token pair |

Generate a fresh random state and PKCE verifier using the [identity example](./external-oauth-integration.md). URL-encode the following parameters.

```text
response_type=code
client_id=<client_id>
redirect_uri=<exact registered HTTPS or loopback HTTP callback>
scope=userinfo.read models.invoke
state=<state>
code_challenge=<S256 challenge>
code_challenge_method=S256
```

Check the returned state against the initiating session. Denial returns `error=access_denied`. Consent requests and one-time codes each expire in five minutes. Use form encoding. Confidential clients use HTTP Basic with their client ID and secret and omit the form client ID. For public clients use the following request.

```bash
curl "$WEGENT/api/external/oauth/delegated/token" \
  --data-urlencode grant_type=authorization_code \
  --data-urlencode "client_id=$CLIENT_ID" \
  --data-urlencode "code=$CODE" \
  --data-urlencode "redirect_uri=$CALLBACK" \
  --data-urlencode "code_verifier=$VERIFIER"
```

Respect `expires_in`, at most one hour. Submit `grant_type=refresh_token`, `refresh_token` and the same client authentication to rotate. Both old tokens expire on rotation. Replace them atomically. Token sessions last at most 30 days. Register with `long_lived: true` for consent until withdrawal or approval invalidation. Otherwise consent lasts 30 days. Returning with the same account and approved app version skips confirmation without extending consent. Store tokens separately per user and keep them out of logs. Call userinfo on the server and bind accounts to the Wegent site and `sub`. This flow issues no OIDC ID token.

```bash
curl "$WEGENT/api/runtime-work/llm-responses-proxy/chat/completions" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"draft-model","messages":[{"role":"user","content":"Write an opening paragraph"}]}'
```

Use the Wegent model resource name. For other protocols use `responses` or `messages` under the same prefix. The default selects an accessible public model with per-user credentials. Set `X-Wegent-Model-Type: user` to select the consenting user's own model. Apps cannot select another account, forward custom billing headers or call general business APIs. Delegation does not set a separate per-app spending cap.

Upgrade the Rust backend database and configure MySQL, Redis, `FRONTEND_URL` and the existing OAuth registration service. Public models require a deployment-specific `LlmProxyCredentials` resolver that uses the consenting user's ID and username to resolve a template to a personal credential. Static shared credentials are rejected. The provider enforces quota and accounting. Verify usage records with two test accounts before rollout.
